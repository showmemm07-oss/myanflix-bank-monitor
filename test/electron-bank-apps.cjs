const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');
const { Ledger } = require('../app/ledger.cjs');
const { kbzpayApp, kbzpayHome, pretendPhones, wavepayApp } = require('./android-bank-app-fixture.cjs');
const pretendKeychain = require('./pretend-keychain.cjs');

const KBZ_PHONE = 'TEST-KBZ-PHONE';
const WAVE_PHONE = 'TEST-WAVE-PHONE';
// The same owner has both accounts, so only the bank's name tells them apart.
const kbzpayAccount = {
  id: '84c79ee2-026b-4218-8595-fc8c4aefcf06',
  type: 'KBZPay',
  subname: 'Shop',
  accountName: 'Test Owner',
};
const waveAccount = { ...kbzpayAccount, id: '4f5d1828-22ec-496b-ab4b-0c7774864d0a', type: 'WavePay' };

const opens = command => command.startsWith('am start ');
// Everything a WavePay phone may be sent without a payment: look, wake up, open
// WavePay, and tap the empty spot on its Home page.
const allowedOnWavePhone = [
  /^dumpsys activity -p mm\.com\.wavemoney\.wavepay activities$/,
  /^dumpsys notification --noredact --package mm\.com\.wavemoney\.wavepay$/,
  /^dumpsys (?:trust|power|window)$/,
  /^uiautomator dump \/dev\/tty$/,
  /^input tap 540 164$/,
  /^cmd package query-activities --brief .* mm\.com\.wavemoney\.wavepay$/,
  /^input keyevent KEYCODE_WAKEUP$/,
  /^am start .* -n 'mm\.com\.wavemoney\.wavepay\/\.ui\.view\.MainActivity'$/,
];

async function startMonitor(t, phones, prepare) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-bank-apps-'));
  const profile = path.join(temporary, 'profile');
  const pretend = pretendPhones(temporary, phones);
  const server = http.createServer((request, response) => {
    request.resume();
    let data = { results: [] };
    if (request.url.endsWith('/accounts')) data = [kbzpayAccount, waveAccount];
    else if (request.url.includes('/payout-preparations/')) data = { job: null };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ success: true, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  if (prepare) {
    fs.mkdirSync(profile);
    prepare(new Ledger(profile), baseUrl);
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
      BANK_MONITOR_ADB: pretend.adb,
      BANK_MONITOR_TOKEN: 'test-token'.repeat(4),
      BANK_MONITOR_API_URL: baseUrl,
    },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(12_000);
  await pretendKeychain(app);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cards = page.getByRole('list', { name: 'Phone connections' }).locator('li');
  return {
    page,
    errors,
    phones: pretend,
    settings: () => JSON.parse(fs.readFileSync(path.join(profile, 'monitor.json'), 'utf8')).settings,
    card: serial => cards.filter({ hasText: serial }),
    openAll: page.getByRole('banner').getByRole('button', { name: 'Open all bank apps' }),
    warning: page.locator('#app-warning'),
    toast: page.locator('#toast'),
    async picture(name) {
      const file = process.env.BANK_MONITOR_TEST_SCREENSHOT;
      if (file) await page.screenshot({ path: file.replace(/(\.\w+)?$/, `-${name}$1`) });
    },
  };
}

test('one button opens every bank app and closed ones are named', { timeout: 75_000 }, async t => {
  const { page, errors, phones, settings, card, openAll, warning, toast, picture } = await startMonitor(t, [
    { serial: KBZ_PHONE, transport: 1, app: kbzpayHome },
    { serial: WAVE_PHONE, transport: 2, app: wavepayApp },
  ]);
  await page.getByText('2 phones connected', { exact: true }).waitFor();
  await page
    .locator('#server-status')
    .filter({ hasText: /^Connected$/ })
    .waitFor();
  await card(WAVE_PHONE).getByText('No bank account chosen for this phone yet.').waitFor();
  assert.equal(await openAll.isDisabled(), true, 'No phone has a bank account yet.');
  assert.equal(await warning.isVisible(), false);

  const pair = async (serial, account) => {
    await page.getByRole('combobox', { name: /^USB phone/ }).selectOption(serial);
    await page.getByRole('combobox', { name: /^Receiving account/ }).selectOption({ label: account });
    await page.getByRole('button', { name: 'Pair connected phone' }).click();
    await card(serial).getByText(account.split(' · ')[0], { exact: true }).waitFor();
  };
  await card(WAVE_PHONE)
    .getByRole('button', { name: /^Choose account/ })
    .click();
  assert.equal(await page.getByRole('combobox', { name: /^USB phone/ }).inputValue(), WAVE_PHONE);
  await pair(WAVE_PHONE, 'WavePay · Shop · Test Owner');
  await page
    .locator('#phone-list li')
    .filter({ hasText: WAVE_PHONE })
    .getByText('WavePay · Shop · Test Owner')
    .waitFor();
  await pair(KBZ_PHONE, 'KBZPay · Shop · Test Owner');
  await page.getByText('2 phones paired', { exact: true }).waitFor();
  await page.waitForTimeout(1_500);
  phones.forgetCommands();

  await card(KBZ_PHONE).getByText('Monitoring', { exact: true }).waitFor();
  await card(WAVE_PHONE).getByText('Not open', { exact: true }).waitFor();

  // Each bank app has a PIN of its own. Only WavePay's has an amount.
  const pinForm = page.locator('#account-pin-form');
  const openPin = async (serial, button) => {
    await card(serial).getByRole('button', { name: button }).click();
    assert.equal(await pinForm.getByLabel(/^Highest amount/).isVisible(), serial === WAVE_PHONE);
    await page.locator('#cancel-account-pin').waitFor();
  };
  const pinIsNow = async (serial, text) => {
    await card(serial).getByText(text, { exact: true }).waitFor();
    await page.locator('#settings-dialog [data-close]').first().click();
  };
  await openPin(KBZ_PHONE, 'PIN not saved · Add');
  await pinForm.getByLabel('KBZPay PIN').fill('246810');
  await pinForm.getByRole('button', { name: 'Save PIN' }).click();
  await pinIsNow(KBZ_PHONE, 'PIN saved · Manage');
  assert.equal(await card(WAVE_PHONE).getByText('PIN not saved · Add', { exact: true }).count(), 1);
  const kbzpayPins = settings().accountPins;
  assert.equal(Object.keys(kbzpayPins).length, 1);

  await openPin(WAVE_PHONE, 'PIN not saved · Add');
  await pinForm.getByLabel('WavePay PIN').fill('258');
  await pinForm.getByRole('button', { name: 'Save PIN' }).click();
  assert.equal(await pinForm.isVisible(), true, 'WavePay has four digits.');
  await pinForm.getByLabel('WavePay PIN').fill('2580');
  await pinForm.getByLabel(/^Highest amount/).fill('20000');
  await pinForm.getByRole('button', { name: 'Save PIN' }).click();
  await pinIsNow(WAVE_PHONE, 'PIN saved · pays up to 20,000 Ks · Manage');
  assert.deepEqual(settings().accountPins, kbzpayPins, 'WavePay’s PIN is kept apart.');
  assert.deepEqual(
    Object.values(settings().wavePins).map(({ upTo }) => upTo),
    [20_000],
  );

  await openPin(KBZ_PHONE, 'PIN saved · Manage');
  await pinForm.getByRole('button', { name: 'Remove saved PIN' }).click();
  await pinIsNow(KBZ_PHONE, 'PIN not saved · Add');
  assert.deepEqual([settings().accountPins, Object.keys(settings().wavePins).length], [{}, 1]);
  assert.equal(await page.locator('#tap-status').textContent(), 'Automatic on 2 phones');
  await warning.getByText('This phone’s bank account is not open yet').waitFor();
  assert.deepEqual(await warning.locator('li').allTextContents(), [`Galaxy A · ${WAVE_PHONE} · WavePay is not open.`]);

  phones.change(KBZ_PHONE, { app: kbzpayApp });
  await warning.getByText('These phones’ bank accounts are not open yet').waitFor();
  assert.equal(await warning.locator('li').count(), 2);
  await picture('warning');

  // KBZPay asks for a sign-in after it opens. WavePay is ready at once.
  await openAll.click();
  await toast.filter({ hasText: `Galaxy A · ${KBZ_PHONE}: please finish on the phone.` }).waitFor();
  await card(WAVE_PHONE).getByText('Monitoring', { exact: true }).waitFor();
  await card(KBZ_PHONE).getByText('Not ready', { exact: true }).waitFor();
  assert.deepEqual(await warning.locator('li').allTextContents(), [
    `Galaxy A · ${KBZ_PHONE} · KBZPay is open, but not ready. Sign in or go to Home on the phone.`,
  ]);
  assert.equal(phones.phone(WAVE_PHONE).app.front, true);
  assert.equal(phones.sentTo(WAVE_PHONE).filter(opens).length, 1);
  assert.equal(phones.sentTo(KBZ_PHONE).filter(opens).length, 1);
  assert.match(phones.sentTo(KBZ_PHONE).find(opens), / -n 'com\.kbzbank\.kpaycustomer\//);

  phones.change(KBZ_PHONE, { app: kbzpayHome });
  await warning.waitFor({ state: 'hidden' });
  await openAll.click();
  await toast.filter({ hasText: 'All bank apps are open.' }).waitFor();
  assert.equal(phones.sentTo(WAVE_PHONE).filter(opens).length, 1, 'An open app is not opened again.');
  assert.equal(phones.sentTo(KBZ_PHONE).filter(opens).length, 1);
  await picture('open');

  phones.change(WAVE_PHONE, { app: wavepayApp, locked: true });
  await warning.getByText('The phone is locked. Unlock it.').waitFor();
  await warning.getByRole('button', { name: 'Open all bank apps' }).click();
  await toast.filter({ hasText: `Galaxy A · ${WAVE_PHONE}: please finish on the phone.` }).waitFor();
  assert.equal(phones.sentTo(WAVE_PHONE).filter(opens).length, 1, 'A locked phone is left alone.');

  phones.change(WAVE_PHONE, { locked: false });
  await warning.getByText('WavePay is not open.').waitFor();
  await page.getByRole('button', { name: 'Pause monitoring' }).click();
  await warning.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Resume monitoring' }).click();
  await warning.waitFor();
  await card(WAVE_PHONE)
    .getByRole('button', { name: /^Open WavePay/ })
    .click();
  await toast.filter({ hasText: 'WavePay is open.' }).waitFor();
  await warning.waitFor({ state: 'hidden' });
  assert.equal(phones.sentTo(KBZ_PHONE).filter(opens).length, 1, 'The other phone was not touched.');

  const unexpected = phones.sentTo(WAVE_PHONE).filter(command => !allowedOnWavePhone.some(rule => rule.test(command)));
  assert.deepEqual(unexpected, [], 'No KBZPay step ever reaches a WavePay phone.');
  assert.deepEqual(errors, []);
});

test('a phone with a running withdrawal is left alone', { timeout: 45_000 }, async t => {
  const { errors, phones, card, openAll, toast, warning } = await startMonitor(
    t,
    [
      { serial: KBZ_PHONE, transport: 1, app: kbzpayApp },
      { serial: WAVE_PHONE, transport: 2, app: wavepayApp },
    ],
    (ledger, baseUrl) => {
      const account = { baseUrl, paymentAccountId: kbzpayAccount.id, accountLabel: 'Shop' };
      ledger.updateSettings({ baseUrl });
      ledger.pairAccount({ ...account, phoneSerial: KBZ_PHONE });
      ledger.pairWaveAccount({ ...account, phoneSerial: WAVE_PHONE, paymentAccountId: waveAccount.id });
      ledger.setPayout(KBZ_PHONE, {
        id: 'test-withdrawal',
        baseUrl,
        paymentAccountId: kbzpayAccount.id,
        readyAt: Date.now(),
      });
    },
  );
  await warning.getByText('This phone’s bank account is not open yet').waitFor();
  assert.deepEqual(await warning.locator('li').allTextContents(), [`Galaxy A · ${WAVE_PHONE} · WavePay is not open.`]);
  await openAll.click();
  await toast.filter({ hasText: `Galaxy A · ${KBZ_PHONE}: a withdrawal is running, so nothing was opened.` }).waitFor();
  await card(WAVE_PHONE).getByText('Monitoring', { exact: true }).waitFor();
  const sent = phones.sentTo(KBZ_PHONE);
  assert.deepEqual(
    sent.filter(command => opens(command) || command.startsWith('dumpsys activity ') || command.startsWith('input ')),
    [],
  );
  assert.deepEqual(errors, []);
});
