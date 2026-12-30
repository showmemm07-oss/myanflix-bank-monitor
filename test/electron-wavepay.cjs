const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const { _electron } = require('playwright');
const { Ledger } = require('../app/ledger.cjs');
const { pretendPhones, wavepayHome } = require('./android-bank-app-fixture.cjs');
const wavepay = require('./android-wavepay-fixture.cjs');
const pretendKeychain = require('./pretend-keychain.cjs');

const PHONE = 'TEST-WAVE-PHONE';
const TRANSACTION = '0d9a3a54-6f0b-4c39-9d0b-1f6b1f0a7c11';
const account = {
  id: '4f5d1828-22ec-496b-ab4b-0c7774864d0a',
  type: 'Wave Pay',
  subname: 'W1',
  accountName: 'Test Shop',
};
// All a WavePay phone may be sent to read payments. The three taps are the empty
// spot on Home, the History button and the newest payment in the list.
const reading = [
  /^dumpsys activity -p mm\.com\.wavemoney\.wavepay activities$/,
  /^dumpsys notification --noredact --package mm\.com\.wavemoney\.wavepay$/,
  /^dumpsys (?:trust|power|window)$/,
  /^uiautomator dump \/dev\/tty$/,
  /^screencap -p$/,
  /^input tap (?:540 164|933 630|540 739)$/,
  /^input keyevent KEYCODE_BACK$/,
  // The quick reader: copied to the phone's temporary folder, and started there.
  /^.*\/app\/page-reader\.jar \/data\/local\/tmp\/myanflix-page-reader\.jar$/,
  /^-T CLASSPATH=\/data\/local\/tmp\/myanflix-page-reader\.jar exec app_process \/system\/bin com\.myanflix\.bankmonitor\.PageReader$/,
];

// A withdrawal that staff sent to Bank Monitor, and the taps that prepare it.
const payout = {
  id: 'test-attempt',
  withdrawalId: 'test-withdrawal',
  phoneNumber: '09770001234',
  recipientName: 'Test Customer',
  amount: '500.00',
  notes: 'Payment 12',
};
const paying = [
  'input tap 148 662',
  'input tap 540 460',
  'input text 09770001234',
  'input tap 540 1224',
  'input tap 395 1604',
  'input tap 395 1994',
  'input tap 395 1994',
  'input tap 920 1799',
  'input tap 540 1496',
  'input text Payment%s12',
  'input tap 540 1224',
  'input tap 540 2097',
];
// A made-up PIN, and the places of its four digits on the PIN page.
const PIN = '2580';
const typing = ['541 1298', '541 1544', '541 1790', '541 2036'].map(place => `input tap ${place}`);
const goHome = 'input tap 616 2096';

// A pretend MyanFlix server with one waiting deposit. `queued` is a withdrawal
// that Bank Monitor can fetch once.
async function startServer(deposit) {
  const seen = { payments: [], pictures: [], payouts: [] };
  const state = { queued: undefined };
  let matched = false;
  const server = http.createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = Buffer.concat(parts);
    let data = { results: [] };
    const [, payoutStep] = /\/payout-preparations\/(.+)$/.exec(request.url) ?? [];
    if (payoutStep) {
      const field = name => new RegExp(`name="${name}"\r\n\r\n(.*)\r\n`).exec(body.toString('latin1'))?.[1];
      if (payoutStep === 'claim') {
        data = { job: state.queued ?? null };
        state.queued = undefined;
      } else if (payoutStep === 'waiting-for-receipt') data = { job: null };
      else {
        const receipt = payoutStep.endsWith('/receipt') && {
          ...Object.fromEntries(
            ['txCode', 'occurredAt', 'receiptAmount', 'deviceSerial'].map(name => [name, field(name)]),
          ),
          picture: wavepay.pictureOf(body.subarray(body.indexOf('89504e470d0a1a0a', 'hex'))),
        };
        seen.payouts.push([payoutStep, receipt || JSON.parse(body.toString() || '{}')]);
        data = { authorized: true, recorded: true };
      }
    } else if (request.url.endsWith('/accounts')) data = [account];
    else if (request.url.endsWith('/match')) {
      data.results = JSON.parse(body).events.map(event => {
        seen.payments.push(event);
        matched ||= event.txCodeLast6 === deposit.code && event.amount === deposit.amount;
        return {
          idempotencyKey: event.idempotencyKey,
          outcome: matched ? 'matched' : 'stored_unmatched',
          state: matched ? 'MATCHED' : 'UNMATCHED',
          transactionId: TRANSACTION,
          matchStatus: matched ? 'PENDING_REVIEW' : undefined,
          screenshotWanted: true,
        };
      });
    } else if (request.url.endsWith(`/transactions/${TRANSACTION}/screenshot`)) {
      seen.pictures.push(body.subarray(body.indexOf('89504e470d0a1a0a', 'hex')));
    } else if (request.url.endsWith('/status')) {
      data.results = JSON.parse(body).transactions.map(transaction => ({
        ...transaction,
        state: matched ? 'MATCHED' : 'UNMATCHED',
        depositId: null,
        matchStatus: matched ? (seen.pictures.length ? 'MATCHED' : 'PENDING_REVIEW') : null,
        screenshotWanted: !seen.pictures.length,
      }));
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ success: true, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { seen, state, close: () => server.close(), baseUrl: `http://127.0.0.1:${server.address().port}/api` };
}

// Opens Bank Monitor with one pretend WavePay phone and a pretend server. When a
// payment is `known`, it looks in History first instead of tapping the screen.
async function openMonitor(t, state, known) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-wavepay-'));
  const profile = path.join(temporary, 'profile');
  const phones = pretendPhones(temporary, [{ serial: PHONE, transport: 2, app: wavepayHome, ...state }]);
  const server = await startServer({ code: '001111', amount: 500 });
  const { baseUrl } = server;
  fs.mkdirSync(profile);
  const ledger = new Ledger(profile);
  ledger.updateSettings({ baseUrl });
  const paired = { baseUrl, phoneSerial: PHONE, paymentAccountId: account.id, accountLabel: 'W1 · Test Shop' };
  ledger.pairWaveAccount(paired);
  if (known) {
    const fields = { txCode: known.row.txCode, amount: Number(known.row.amount), occurredAt: new Date().toISOString() };
    const [id] = ledger.addReceipts({ ...paired, wallet: 'wavepay' }, [{ fields, evidence: 'a'.repeat(64) }]);
    ledger.updateRows(new Map([[id, { status: 'matched', evidenceUploaded: true }]]));
    ledger.setHistoryReadTo(paired, Date.now() - 60 * 60_000);
  }
  let app;
  t.after(async () => {
    await app?.close();
    server.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  app = await _electron.launch({
    args: [path.join(__dirname, '..'), '--user-data-dir=' + profile],
    env: {
      ...process.env,
      BANK_MONITOR_ADB: phones.adb,
      BANK_MONITOR_TOKEN: 'test-token'.repeat(4),
      BANK_MONITOR_API_URL: baseUrl,
    },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20_000);
  await pretendKeychain(app);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const picture = async name => {
    const file = process.env.BANK_MONITOR_TEST_SCREENSHOT;
    if (file) await page.screenshot({ path: file.replace(/(\.\w+)?$/, `-wavepay-${name}$1`) });
  };
  const card = page.getByRole('list', { name: 'Phone connections' }).locator('li').filter({ hasText: PHONE });
  await card.getByText('Monitoring', { exact: true }).waitFor();
  if (!known) await card.getByText('Screen tapped', { exact: true }).waitFor();
  const pressed = () => phones.sentTo(PHONE).filter(command => command.startsWith('input '));
  const wavePins = () =>
    Object.values(JSON.parse(fs.readFileSync(path.join(profile, 'monitor.json'), 'utf8')).settings.wavePins);
  // Saves a PIN the way a person does.
  const savePin = async (pin, upTo) => {
    await card.getByRole('button', { name: /^PIN (?:not )?saved/ }).click();
    const form = page.locator('#account-pin-form');
    await form.getByLabel('WavePay PIN').fill(pin);
    if (upTo) await form.getByLabel(/^Highest amount/).fill(upTo);
    await picture('pin-form');
    await form.getByRole('button', { name: /^(?:Save|Replace) PIN$/ }).click();
    await form.waitFor({ state: 'hidden' });
    await page.locator('#settings-dialog [data-close]').first().click();
  };
  return { page, card, phones, server, errors, picture, pressed, wavePins, savePin };
}

// All windows at the same time, each with its own phone and server.
describe('WavePay in Bank Monitor', { concurrency: true }, () => {
  test('a WavePay payment reaches its deposit with a picture', { timeout: 75_000 }, async t => {
    const { page, card, phones, server, errors, picture } = await openMonitor(t);
    const { seen } = server;
    assert.equal(await page.locator('#tap-status').textContent(), 'Automatic on 1 phone');

    const { row, alert } = wavepay.payment('5550001111', 500, { at: new Date(Date.now() - 2_000).toISOString() });
    phones.change(PHONE, { payments: [row], alerts: [alert] });
    await page.locator('#payment-rows').getByText('Needs receipt', { exact: true }).waitFor();
    await card.getByText('Checking WavePay History', { exact: true }).waitFor();
    await card.getByText('Receipt captured', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('#payment-rows').getByText('Matched', { exact: true }).waitFor();
    const line = await page.locator('#payment-rows tr').innerText();
    for (const text of ['5550001111', 'Last six · 001111', 'W1 · Test Shop', 'Test Customer', '09770001234', '500']) {
      assert.ok(line.includes(text), `${text} in ${line}`);
    }
    await picture('matched');

    assert.equal(seen.payments.length, 1, 'Sent once, with everything in it.');
    const { idempotencyKey, ...sent } = seen.payments[0];
    assert.match(idempotencyKey, /^[a-f0-9]{64}$/);
    assert.deepEqual(sent, {
      deviceSerial: PHONE,
      paymentAccountId: account.id,
      direction: 'received',
      amount: 500,
      currency: 'MMK',
      txCode: '5550001111',
      txCodeLast6: '001111',
      occurredAt: new Date(Math.floor(alert.time / 60_000) * 60_000).toISOString(),
      postedAt: new Date(alert.time).toISOString(),
      counterparty: 'Test Customer',
      counterpartyAccount: '09770001234',
      detailStatus: 'ok',
    });
    assert.equal(seen.pictures.length, 1);
    assert.equal(wavepay.pictureOf(seen.pictures[0]), '5550001111', 'The picture shows this payment.');

    await page.getByRole('button', { name: 'View payment 5550001111' }).click();
    const details = page.locator('#payment-dialog');
    await details.getByText('Original phone alert').click();
    await details.getByText(alert.text).waitFor();
    assert.equal(await details.getByText('On file in MyanFlix').count(), 1);
    await details.locator('[data-close]').first().click();

    // WavePay signed itself out: the warning asks for a person and nothing is pressed.
    const pressed = phones.sentTo(PHONE).filter(command => command.startsWith('input ')).length;
    phones.change(PHONE, { wave: { ...wavepay.home, page: 'sign-in' } });
    await card.getByRole('button', { name: /^Open WavePay/ }).click();
    await page
      .locator('#app-warning')
      .getByText('WavePay is open, but not ready. Sign in or go to Home on the phone.')
      .waitFor();
    await card.getByText('Sign in to WavePay on this phone', { exact: true }).waitFor();
    await picture('sign-in');
    phones.change(PHONE, { wave: wavepay.home });
    await page.locator('#app-warning').waitFor({ state: 'hidden' });

    // A payment can have come in meanwhile, so it looks in History once.
    const commands = phones.sentTo(PHONE);
    assert.deepEqual(
      commands.filter(command => !reading.some(rule => rule.test(command))),
      [],
    );
    assert.deepEqual(commands.filter(command => command.startsWith('input ')).slice(pressed), [
      'input tap 933 630',
      'input keyevent KEYCODE_BACK',
    ]);
    assert.deepEqual(phones.phone(PHONE).wave.mistakes, []);
    assert.deepEqual(errors, []);
  });

  test(
    'a payment without an alert reaches its deposit, and the card asks to clear the alerts',
    { timeout: 75_000 },
    async t => {
      const minutesAgo = minutes => ({ at: new Date(Date.now() - minutes * 60_000).toISOString() });
      const known = wavepay.payment('5550000001', 700, minutesAgo(90));
      const { row } = wavepay.payment('5550001111', 500, minutesAgo(5));
      const adverts = Array.from({ length: 39 }, (_, id) => ({
        id,
        title: 'New',
        text: 'Offer',
        channel: 'Insider',
        time: 1,
      }));
      const { page, card, phones, server, errors, picture } = await openMonitor(
        t,
        { payments: [row, known.row], alerts: adverts },
        known,
      );
      const warning = card.getByText('40 WavePay alerts on this phone · clear them, or Android hides new ones', {
        exact: true,
      });
      await warning.waitFor();
      assert.match(await warning.getAttribute('class'), /wallet-warning/);
      const view = page.getByRole('button', { name: 'View payment 5550001111' });
      await view.waitFor();
      await card.getByText('Receipt captured', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Sync now' }).click();
      await page.locator('#payment-rows tr').filter({ has: view }).getByText('Matched', { exact: true }).waitFor();
      await picture('without-alert');

      const { payments, pictures } = server.seen;
      const { idempotencyKey, occurredAt, ...sent } = payments[0];
      assert.equal(payments.length, 1);
      assert.equal(Date.parse(occurredAt) % 60_000, 0, 'The bank time from WavePay’s own page.');
      assert.deepEqual(sent, {
        deviceSerial: PHONE,
        paymentAccountId: account.id,
        direction: 'received',
        amount: 500,
        currency: 'MMK',
        txCode: '5550001111',
        txCodeLast6: '001111',
        counterparty: 'Test Customer',
        detailStatus: 'ok',
      });
      assert.deepEqual(pictures.map(wavepay.pictureOf), ['5550001111']);
      await view.click();
      await page.locator('#payment-dialog').getByText('WavePay History', { exact: true }).waitFor();
      await picture('without-alert-details');
      assert.deepEqual(
        phones.sentTo(PHONE).filter(command => !reading.some(rule => rule.test(command))),
        [],
      );
      assert.deepEqual(errors, []);
    },
  );

  test('a WavePay withdrawal is prepared up to the PIN, and its receipt is saved', { timeout: 75_000 }, async t => {
    const { page, card, phones, server, errors, picture, pressed } = await openMonitor(t);
    const { payouts } = server.seen;
    phones.forgetCommands();
    server.state.queued = payout;
    await card.getByText('Checking a WavePay payout', { exact: true }).waitFor();
    const waiting = card.getByText('WavePay is waiting for PIN entry on this phone', { exact: true });
    await waiting.waitFor({ timeout: 40_000 });
    assert.match(await waiting.getAttribute('class'), /wallet-warning/);
    await picture('waiting-for-pin');
    assert.deepEqual(pressed(), paying);
    assert.deepEqual(payouts, [['test-attempt/dispatch', { paymentAccountId: account.id }]]);

    // The list of withdrawals shows it from its first second on.
    await page.getByRole('button', { name: 'Withdrawals · 1 needs attention' }).click();
    const withdrawal = page.locator('#withdrawal-rows tr');
    const waitingLine =
      /W1 · Test Shop\s+Test Customer\s+09770001234\s+500 MMK\s+Needs a person\s+WavePay is waiting for PIN entry on this phone/;
    assert.match(await withdrawal.innerText(), waitingLine);
    await picture('withdrawal-waiting');

    // A customer pays while the PIN page is open. That has to wait for its turn.
    const deposit = wavepay.payment('5550001111', 500, { at: new Date(Date.now() - 2_000).toISOString() });
    phones.change(PHONE, { payments: [deposit.row], alerts: [deposit.alert] });
    await page.getByRole('button', { name: 'Incoming payments · 1 needs attention' }).click();
    await page.locator('#payment-rows').getByText('Needs receipt', { exact: true }).waitFor();

    // A person types the PIN, and WavePay sends the money.
    assert.deepEqual(pressed(), paying, 'Nothing is pressed on the PIN page.');
    const paidAt = new Date();
    phones.change(PHONE, wavepay.typePin(phones.phone(PHONE), '5550009999', paidAt.toISOString()));
    await card.getByText('Payout receipt saved', { exact: true }).waitFor();
    assert.equal(pressed()[paying.length], goHome, 'The first thing after the receipt.');
    await card.getByText('Receipt captured', { exact: true }).waitFor();
    await picture('payout-saved');

    const [, [step, { occurredAt, ...receipt }]] = payouts;
    assert.equal(payouts.length, 2);
    assert.equal(step, 'test-attempt/receipt');
    assert.deepEqual(receipt, {
      txCode: '5550009999',
      receiptAmount: '500',
      deviceSerial: PHONE,
      picture: '5550009999',
    });
    const minute = Math.floor(paidAt / 60_000) * 60_000;
    assert.ok(Date.parse(occurredAt) >= minute && Date.parse(occurredAt) <= paidAt, 'The bank time of the payment.');
    assert.equal(wavepay.pictureOf(server.seen.pictures[0]), '5550001111', 'The deposit has its own picture.');

    // Now the list has the bank's time and Txn ID, and the picture that was sent.
    await page.getByRole('button', { name: 'Withdrawals', exact: true }).click();
    assert.match(
      await withdrawal.innerText(),
      /5550009999\s+Last six · 009999.*Test Customer.*500 MMK\s+Approved\s+View/s,
    );
    await withdrawal.getByRole('button', { name: 'View withdrawal 5550009999' }).click();
    const image = await page.getByRole('img', { name: 'Receipt 5550009999' }).elementHandle();
    await page.waitForFunction(({ naturalWidth }) => naturalWidth > 0, image);
    const shown = Buffer.from((await image.getAttribute('src')).split(',')[1], 'base64');
    assert.equal(wavepay.pictureOf(shown), '5550009999');
    await picture('withdrawal-details');
    assert.deepEqual(phones.phone(PHONE).wave.mistakes, []);
    assert.deepEqual(errors, []);
  });

  test('a saved PIN pays withdrawals up to its amount', { timeout: 110_000 }, async t => {
    const monitor = await openMonitor(t, { pin: PIN, sendsAs: '5550009999' });
    const { page, card, phones, server, errors, picture, pressed, wavePins, savePin } = monitor;
    const { payouts } = server.seen;
    await savePin(PIN);
    await card.getByText('PIN saved · pays up to 50,000 Ks · Manage', { exact: true }).waitFor();
    const saved = wavePins();
    assert.equal(saved.length, 1);
    assert.deepEqual({ ...saved[0], encrypted: undefined }, { upTo: 50_000, encrypted: undefined });
    assert.ok(!JSON.stringify(await page.evaluate(() => window.monitor.snapshot())).includes(saved[0].encrypted));

    // Everything the phone's card says from here on.
    await page.evaluate(() => {
      const list = document.querySelector('#dashboard-phones');
      window.shown = [];
      new MutationObserver(() => window.shown.push(list.innerText)).observe(list, { childList: true, subtree: true });
    });
    phones.forgetCommands();
    server.state.queued = payout;
    await card.getByText('Payout receipt saved', { exact: true }).waitFor({ timeout: 50_000 });
    assert.deepEqual(pressed(), [...paying, ...typing, goHome]);
    assert.deepEqual(
      payouts.map(([step, { txCode }]) => [step, txCode]),
      [
        ['test-attempt/dispatch', undefined],
        ['test-attempt/receipt', '5550009999'],
      ],
    );
    assert.deepEqual(wavePins(), saved, 'WavePay has paid, so the PIN is there again.');
    const shown = (await page.evaluate(() => window.shown)).join('\n');
    assert.match(shown, /Checking a WavePay payout/);
    assert.doesNotMatch(shown, /waiting for PIN|did not confirm|PIN not saved/, 'Nobody is asked for anything.');
    await picture('paid-by-itself');

    // The same withdrawal is now above the amount.
    await savePin(PIN, '499');
    await card.getByText('PIN saved · pays up to 499 Ks · Manage', { exact: true }).waitFor();
    phones.forgetCommands();
    server.state.queued = { ...payout, id: 'second-attempt' };
    await card
      .getByText('WavePay is waiting for PIN entry on this phone', { exact: true })
      .waitFor({ timeout: 50_000 });
    assert.deepEqual(pressed(), paying);
    assert.equal(await card.getByText(/^PIN saved/).count(), 1);
    assert.deepEqual(phones.phone(PHONE).wave.mistakes, []);
    assert.deepEqual(errors, []);
  });

  test('a PIN that WavePay does not take is typed once, and then a person is asked', { timeout: 75_000 }, async t => {
    const monitor = await openMonitor(t, { pin: '1379' });
    const { card, phones, server, errors, picture, pressed, wavePins, savePin } = monitor;
    await savePin(PIN, '1000');
    phones.forgetCommands();
    server.state.queued = payout;
    const warning = card.getByText(
      'WavePay did not confirm the payment after the saved PIN. Check the phone, then add the PIN again.',
      { exact: true },
    );
    await warning.waitFor({ timeout: 50_000 });
    await card.getByText('WavePay is waiting for PIN entry on this phone', { exact: true }).waitFor();
    await card.getByText('PIN not saved · Add', { exact: true }).waitFor();
    await picture('pin-not-taken');
    assert.deepEqual(wavePins(), [{ upTo: 1_000 }]);

    // A person types the right PIN on the phone, and later saves it here.
    phones.change(PHONE, wavepay.typePin(phones.phone(PHONE), '5550009999', new Date().toISOString()));
    await card.getByText('Payout receipt saved', { exact: true }).waitFor();
    assert.deepEqual(pressed(), [...paying, ...typing, goHome]);
    assert.equal(phones.phone(PHONE).wave.send.wrongPins, 1);
    await savePin('1379');
    await card.getByText('PIN saved · pays up to 1,000 Ks · Manage', { exact: true }).waitFor();
    await warning.waitFor({ state: 'hidden' });
    assert.deepEqual(phones.phone(PHONE).wave.mistakes, []);
    assert.deepEqual(errors, []);
  });
});
