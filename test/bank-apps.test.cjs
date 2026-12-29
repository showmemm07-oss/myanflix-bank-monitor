const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { appState, bankAppState, openBankApp } = require('../app/bank-apps.cjs');
const { Ledger } = require('../app/ledger.cjs');
const { Server } = require('../app/server.cjs');
const { KBZPAY, WAVEPAY, walletOf } = require('../app/wallets.cjs');
const { activities, kbzpayApp, kbzpayHome, pretendPhones, wavepayApp } = require('./android-bank-app-fixture.cjs');

const kbzpayAccount = {
  phoneSerial: 'KBZ-PHONE',
  paymentAccountId: '84c79ee2-026b-4218-8595-fc8c4aefcf06',
  baseUrl: 'https://example.test/api',
  accountLabel: 'KBZPay account',
};
const waveAccount = {
  ...kbzpayAccount,
  phoneSerial: 'WAVE-PHONE',
  paymentAccountId: '4f5d1828-22ec-496b-ab4b-0c7774864d0a',
  accountLabel: 'WavePay account',
};

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-apps-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Runs the real phone commands against pretend phones.
function connect(t, ...phones) {
  const pretend = pretendPhones(temporaryDirectory(t), phones);
  const before = process.env.BANK_MONITOR_ADB;
  process.env.BANK_MONITOR_ADB = pretend.adb;
  t.after(() => {
    if (before === undefined) delete process.env.BANK_MONITOR_ADB;
    else process.env.BANK_MONITOR_ADB = before;
  });
  return pretend;
}

const always = () => true;
const changesPhone = command => /^(?:input|am|monkey|settings|svc|pm)\b/.test(command);

test('the account type in the admin decides which bank app a phone uses', () => {
  for (const type of ['KBZPay', 'KBZ Pay', 'kpay', ' K Pay ']) assert.equal(walletOf(type), KBZPAY, type);
  for (const type of ['WavePay', 'Wave Pay', 'wave', 'Wave Money']) assert.equal(walletOf(type), WAVEPAY, type);
  for (const type of ['AYA Pay', 'CB Pay', 'Microwave', '', undefined]) assert.equal(walletOf(type), undefined, type);
});

test('the server list keeps KBZPay and WavePay accounts and names their app', async () => {
  const server = new Server('https://example.test/api', 'MAC', 'token');
  server.request = async () => [
    { id: '1', type: 'KBZPay' },
    { id: '2', type: 'AYA Pay' },
    { id: '3', type: 'WavePay' },
    { id: '4' },
  ];
  assert.deepEqual(
    (await server.accounts()).map(account => [account.id, account.wallet]),
    [
      ['1', 'kbzpay'],
      ['3', 'wavepay'],
    ],
  );
});

test('a bank app is open only while its page is really running', () => {
  const page = (app, wallet) => appState(activities(app, wallet.packageName), wallet);
  assert.equal(page(kbzpayHome, KBZPAY), 'open');
  assert.equal(page({ ...kbzpayHome, page: kbzpayApp.opens }, KBZPAY), 'attention', 'The sign-in page needs a person.');
  assert.equal(page(kbzpayApp, KBZPAY), 'closed');
  assert.equal(page({ ...kbzpayHome, running: false }, KBZPAY), 'closed', 'Android shut the app down.');
  assert.equal(page({ ...wavepayApp, page: wavepayApp.opens }, WAVEPAY), 'open');
  assert.equal(page(kbzpayHome, WAVEPAY), 'closed', 'Another bank app does not count.');
  assert.throws(() => appState('error: device offline', KBZPAY), /did not list/);
});

test('opening brings the app forward once and never types or taps', async t => {
  const phones = connect(
    t,
    { serial: 'KBZ-PHONE', transport: 1, app: kbzpayHome },
    { serial: 'WAVE-PHONE', transport: 2, app: wavepayApp },
  );
  assert.equal(await bankAppState('WAVE-PHONE', WAVEPAY), 'closed');
  assert.equal(phones.sentTo('WAVE-PHONE').some(changesPhone), false, 'A check changes nothing on the phone.');

  assert.equal(await openBankApp('WAVE-PHONE', WAVEPAY, always), 'open');
  const changes = phones.sentTo('WAVE-PHONE').filter(changesPhone);
  assert.equal(changes.length, 1);
  assert.match(changes[0], /^am start .*-n 'mm\.com\.wavemoney\.wavepay\/\.ui\.view\.MainActivity'$/);

  assert.equal(await openBankApp('KBZ-PHONE', KBZPAY, always), 'open');
  assert.equal(phones.sentTo('KBZ-PHONE').some(changesPhone), false, 'KBZPay was already in front.');
});

test('a locked phone, a missing app and a phone that got other work are left alone', async t => {
  const phones = connect(
    t,
    { serial: 'LOCKED', transport: 1, app: wavepayApp, locked: true },
    { serial: 'NO-APP', transport: 2 },
    { serial: 'BUSY', transport: 3, app: kbzpayApp },
  );
  assert.equal(await bankAppState('LOCKED', WAVEPAY), 'locked');
  assert.equal(await openBankApp('LOCKED', WAVEPAY, always), 'locked');
  assert.equal(await bankAppState('NO-APP', WAVEPAY), 'missing');
  assert.equal(await openBankApp('NO-APP', WAVEPAY, always), 'missing');
  assert.equal(await openBankApp('BUSY', KBZPAY, () => false), undefined);
  for (const serial of ['LOCKED', 'NO-APP', 'BUSY'])
    assert.equal(phones.sentTo(serial).some(changesPhone), false, serial);
});

test('a sleeping phone is woken before its app opens, and the sign-in page is reported', async t => {
  const phones = connect(t, { serial: 'KBZ-PHONE', transport: 1, app: kbzpayApp, asleep: true });
  assert.equal(await openBankApp('KBZ-PHONE', KBZPAY, always), 'attention');
  const changes = phones.sentTo('KBZ-PHONE').filter(changesPhone);
  assert.equal(changes[0], 'input keyevent KEYCODE_WAKEUP');
  assert.match(changes[1], /^am start /);
  assert.equal(changes.length, 2);
});

test('a phone holds one bank account and KBZPay work never sees a WavePay phone', t => {
  const directory = temporaryDirectory(t);
  let ledger = new Ledger(directory);
  ledger.pairAccount(kbzpayAccount);
  ledger.pairWaveAccount(waveAccount);
  ledger = new Ledger(directory);
  assert.equal(ledger.pairingFor('WAVE-PHONE'), undefined);
  assert.equal(ledger.accountOn('WAVE-PHONE').wallet, 'wavepay');
  assert.equal(ledger.accountOn('KBZ-PHONE').wallet, 'kbzpay');
  assert.deepEqual(
    ledger.pairedAccounts().map(account => account.phoneSerial),
    ['KBZ-PHONE', 'WAVE-PHONE'],
  );
  assert.deepEqual(ledger.state.settings.pairings, [kbzpayAccount], 'KBZPay keeps its own list.');

  ledger.pairWaveAccount({ ...waveAccount, phoneSerial: 'KBZ-PHONE' });
  assert.equal(ledger.pairingFor('KBZ-PHONE'), undefined, 'The phone moved to WavePay.');
  assert.equal(ledger.accountOn('KBZ-PHONE').wallet, 'wavepay');
  ledger.pairAccount(kbzpayAccount);
  assert.equal(ledger.wavePairingFor('KBZ-PHONE'), undefined, 'The phone moved back to KBZPay.');
  assert.equal(ledger.pairedAccounts().length, 2);
});

test('WavePay notes are never saved between the KBZPay notes', t => {
  const directory = temporaryDirectory(t);
  let ledger = new Ledger(directory);
  const wave = { ...waveAccount, wallet: 'wavepay' };
  const kbzpay = { ...kbzpayAccount, wallet: 'kbzpay' };
  ledger.setAccountNote(wave, 'Second drawer');
  assert.equal(ledger.state.settings.accountNotes, undefined);
  ledger.setAccountNote(kbzpay, 'First drawer');
  ledger = new Ledger(directory);
  assert.deepEqual(Object.values(ledger.state.settings.accountNotes), ['First drawer']);
  assert.equal(ledger.accountNote(wave), 'Second drawer');
  assert.equal(ledger.accountNote(kbzpay), 'First drawer');
  ledger.setAccountNote(wave, '');
  assert.equal(ledger.accountNote(wave), '');
  assert.equal(ledger.accountNote(kbzpay), 'First drawer');
});
