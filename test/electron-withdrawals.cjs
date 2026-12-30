const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');
const { Ledger } = require('../app/ledger.cjs');
const { pretendPhones } = require('./android-bank-app-fixture.cjs');
const wavepay = require('./android-wavepay-fixture.cjs');

const baseUrl = 'http://127.0.0.1:9/api';
const wave = {
  baseUrl,
  phoneSerial: 'TEST-WAVE-PHONE',
  paymentAccountId: 'account-w1',
  accountLabel: 'W1 · Test Shop',
};
const kbz = { baseUrl, phoneSerial: 'TEST-KBZ-PHONE', paymentAccountId: 'account-k1', accountLabel: 'K1 · Test Shop' };
const reason = 'The WavePay balance is too low for this withdrawal.';
const picture = 'a'.repeat(64);
const day = 24 * 60 * 60_000;

test('the list of withdrawals', { timeout: 60_000 }, async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'myanflix-withdrawals-'));
  const profile = path.join(temporary, 'profile');
  fs.mkdirSync(profile);
  const ledger = new Ledger(profile);
  ledger.updateSettings({ baseUrl });
  ledger.pairWaveAccount(wave);
  ledger.pairAccount(kbz);
  const start = Date.parse('2026-12-29T06:39:00.000Z');
  let number = 0;
  // Starts a payout on this account's phone, and ends it when it has an outcome.
  const payout = ({ phoneSerial, paymentAccountId }, outcome, fields) => {
    number += 1;
    ledger.setPayout(phoneSerial, {
      id: `attempt-${number}`,
      withdrawalId: `withdrawal-${number}`,
      baseUrl,
      paymentAccountId,
      recipientName: 'Test Customer',
      phoneNumber: '09770001234',
      amount: '500.00',
      startedAt: start - number * day,
      ...fields,
    });
    if (outcome) ledger.finishPayout(phoneSerial, outcome);
  };
  const paid = (txCode, fields) => ({ txCode, occurredAt: new Date(start - number * day).toISOString(), ...fields });
  payout(wave, 'RECEIPT_SAVED', paid('5550009999', { evidence: picture }));
  payout(wave, 'BLOCKED', { reason, recipientName: 'Second Customer', amount: '1250000.00' });
  payout(kbz, 'RECEIPT_SAVED', paid('01000000000000001234', { evidence: 'b'.repeat(64) }));
  payout(kbz, 'SETTLED');
  payout(kbz, 'CLOSED');
  for (let more = 0; more < 40; more += 1) payout(wave, 'RECEIPT_SAVED', paid(String(5550000100 + more)));
  payout(wave, undefined, { startedAt: start });
  const success = { page: 'success', sent: { txCode: '5550009999' } };
  ledger.saveEvidence(picture, wavepay.screenPicture({ wave: success }));

  const app = await _electron.launch({
    args: [path.join(__dirname, '..'), '--user-data-dir=' + profile],
    env: { ...process.env, BANK_MONITOR_ADB: pretendPhones(temporary, []).adb, BANK_MONITOR_API_URL: baseUrl },
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const screenshot = async name => {
    const file = process.env.BANK_MONITOR_TEST_SCREENSHOT;
    if (file) await page.screenshot({ path: file.replace(/(\.\w+)?$/, `-withdrawals-${name}$1`) });
  };
  const payments = page.getByRole('button', { name: 'Incoming payments' });
  const withdrawals = page.getByRole('button', { name: 'Withdrawals · 1 needs attention' });
  const paste = page.getByRole('button', { name: 'Paste receipts' });
  const rows = page.locator('#withdrawal-rows tr');
  const counts = async () => (await page.locator('#withdrawal-list .filter:visible').allInnerTexts()).join(', ');

  // The window opens on the incoming payments, as before. The tab of the other
  // list already says that something waits there.
  await withdrawals.waitFor();
  assert.deepEqual([await payments.getAttribute('aria-pressed'), await paste.isVisible()], ['true', true]);
  assert.equal(await rows.first().isVisible(), false);
  await page.getByLabel('Search payments').fill('nothing');
  await withdrawals.click();
  assert.deepEqual([await payments.getAttribute('aria-pressed'), await paste.isVisible()], ['false', false]);
  assert.equal(await page.locator('#withdrawal-count').innerText(), '46 withdrawals');
  assert.equal(await counts(), 'All 46, Needs attention 1, Not sent 1, Approved 43');
  const sent = JSON.stringify(await page.evaluate(() => window.monitor.snapshot()));
  assert.ok(sent.includes('5550009999') && !sent.includes(picture), 'The window never gets the names of files.');
  await screenshot('list');

  // The newest is first: a payout that cannot go on without its phone.
  assert.match(await rows.first().innerText(), /Needs a person\s+This phone is not connected\./);
  assert.equal(await rows.count(), 40);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('41–46 of 46', { exact: true }).waitFor();
  assert.equal(await rows.count(), 6);

  // A filter starts on its first page.
  await page.getByRole('button', { name: 'Approved 43' }).click();
  await page.getByText('1–40 of 43', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Not sent 1' }).click();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.innerText(), new RegExp(`Second Customer.*1,250,000 MMK.*Not sent\\s+${reason}`, 's'));
  await rows.getByRole('button', { name: /^View withdrawal/ }).click();
  const details = page.locator('#payment-dialog');
  await details.getByText('Withdrawal details', { exact: true }).waitFor();
  await details.getByText(/No money was sent/).waitFor();
  assert.equal(await details.getByText(reason, { exact: true }).count(), 1);
  assert.equal(await details.locator('.receipt-picture').count(), 0);
  await screenshot('not-sent');
  await details.getByRole('button', { name: 'Close details' }).click();

  await page.getByRole('button', { name: /^All 46/ }).click();
  await page.getByLabel('Filter withdrawals by paying account').selectOption({ label: kbz.accountLabel });
  assert.equal(await counts(), 'All 3, Needs attention 0, Not sent 0, Approved 2');
  const texts = await rows.allInnerTexts();
  assert.match(texts[0], /01000000000000001234\s+Last six · 001234/);
  assert.match(texts[1], /Started.*Approved\s+Finished in MyanFlix admin\./s);
  assert.match(texts[2], /Closed\s+Closed in MyanFlix admin\./);
  await page.getByLabel('Search withdrawals').fill('5550009999');
  await page.getByText('No withdrawals found', { exact: true }).waitFor();
  await page.getByLabel('Filter withdrawals by paying account').selectOption('');
  assert.equal(await rows.count(), 1);

  // The receipt picture comes from this computer, small first.
  await page.getByRole('button', { name: 'View withdrawal 5550009999' }).click();
  const receipt = details.getByRole('button', { name: 'Receipt 5550009999' });
  const image = await receipt.locator('img').elementHandle();
  await page.waitForFunction(({ naturalWidth }) => naturalWidth > 0, image);
  const shown = Buffer.from((await image.getAttribute('src')).split(',')[1], 'base64');
  assert.equal(wavepay.pictureOf(shown), '5550009999');
  const small = (await receipt.boundingBox()).width;
  await screenshot('details');
  await receipt.click();
  assert.ok((await receipt.boundingBox()).width > 2 * small);
  await screenshot('receipt');
  await receipt.click();
  assert.equal((await receipt.boundingBox()).width, small);
  await details.getByRole('button', { name: 'Close details' }).click();

  // Its picture is gone from this computer.
  await page.getByLabel('Search withdrawals').fill('001234');
  await page.getByRole('button', { name: 'View withdrawal 01000000000000001234' }).click();
  await details.getByText('The picture is not on this computer. See it in MyanFlix admin.', { exact: true }).waitFor();
  await details.getByRole('button', { name: 'Close details' }).click();

  // Each list keeps its own search.
  await payments.click();
  assert.equal(await page.getByLabel('Search payments').inputValue(), 'nothing');
  assert.deepEqual([await paste.isVisible(), await rows.first().isVisible()], [true, false]);
  assert.deepEqual(errors, []);
});
