const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');
const { Ledger } = require('../app/ledger.cjs');
const { pretendPhones, wavepayHome } = require('./android-bank-app-fixture.cjs');
const wavepay = require('./android-wavepay-fixture.cjs');

const PHONE = 'TEST-WAVE-PHONE';
const TRANSACTION = '0d9a3a54-6f0b-4c39-9d0b-1f6b1f0a7c11';
const account = {
  id: '4f5d1828-22ec-496b-ab4b-0c7774864d0a',
  type: 'Wave Pay',
  subname: 'W1',
  accountName: 'Test Shop',
};
// All a WavePay phone may ever be sent. The three taps are the empty spot on
// Home, the History button and the newest payment in the list.
const allowed = [
  /^dumpsys activity -p mm\.com\.wavemoney\.wavepay activities$/,
  /^dumpsys notification --noredact --package mm\.com\.wavemoney\.wavepay$/,
  /^dumpsys (?:trust|power|window)$/,
  /^uiautomator dump \/dev\/tty$/,
  /^screencap -p$/,
  /^input tap (?:540 164|933 630|540 739)$/,
  /^input keyevent KEYCODE_BACK$/,
];

// A pretend MyanFlix server with one waiting deposit.
async function startServer(deposit) {
  const seen = { payments: [], pictures: [] };
  let matched = false;
  const server = http.createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = Buffer.concat(parts);
    let data = { results: [] };
    if (request.url.endsWith('/accounts')) data = [account];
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
  return { seen, close: () => server.close(), baseUrl: `http://127.0.0.1:${server.address().port}/api` };
}

test('a WavePay payment reaches its deposit with a picture', { timeout: 75_000 }, async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-wavepay-'));
  const profile = path.join(temporary, 'profile');
  const phones = pretendPhones(temporary, [{ serial: PHONE, transport: 2, app: wavepayHome }]);
  const server = await startServer({ code: '001111', amount: 500 });
  const { baseUrl, seen } = server;
  fs.mkdirSync(profile);
  const ledger = new Ledger(profile);
  ledger.updateSettings({ baseUrl });
  ledger.pairWaveAccount({ baseUrl, phoneSerial: PHONE, paymentAccountId: account.id, accountLabel: 'W1 · Test Shop' });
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
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const picture = async name => {
    const file = process.env.BANK_MONITOR_TEST_SCREENSHOT;
    if (file) await page.screenshot({ path: file.replace(/(\.\w+)?$/, `-wavepay-${name}$1`) });
  };
  const card = page.getByRole('list', { name: 'Phone connections' }).locator('li').filter({ hasText: PHONE });
  await card.getByText('Monitoring', { exact: true }).waitFor();
  await card.getByText('Screen tapped', { exact: true }).waitFor();
  assert.equal(await page.locator('#tap-status').textContent(), 'Automatic on 1 phone');

  const { row, alert } = wavepay.payment('5550001111', 500, { at: new Date(Date.now() - 2_000).toISOString() });
  phones.change(PHONE, { payments: [row], alerts: [alert] });
  await page.locator('#payment-rows').getByText('Needs receipt', { exact: true }).waitFor();
  await card.getByText('Checking WavePay receipts', { exact: true }).waitFor();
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

  const commands = phones.sentTo(PHONE);
  assert.deepEqual(
    commands.filter(command => !allowed.some(rule => rule.test(command))),
    [],
  );
  assert.equal(commands.filter(command => command.startsWith('input ')).length, pressed + 1, 'One tap to stay awake.');
  assert.deepEqual(phones.phone(PHONE).wave.mistakes, []);
  assert.deepEqual(errors, []);
});
