const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Ledger } = require('../app/ledger.cjs');
const { prepareOrRecoverPayout, reportPayoutCheckpoint } = require('../app/payout-attempt.cjs');
const { PayoutCheckError } = require('../app/phone.cjs');

const PHONE = 'TEST-WAVE-PHONE';
const account = {
  phoneSerial: PHONE,
  baseUrl: 'https://example.test/api',
  paymentAccountId: 'account-w1',
  accountLabel: 'W1 · Test Shop',
};
const job = {
  id: 'attempt-1',
  withdrawalId: 'withdrawal-1',
  recipientName: 'Test Customer',
  phoneNumber: '09770001234',
  amount: '500.00',
  notes: 'Payment 12',
};
const paid = { txCode: '5550009999', occurredAt: '2026-12-29T06:39:00.000Z', evidence: 'a'.repeat(64) };
// The part of the list that comes from the request and the phone's account.
const line = {
  id: job.withdrawalId,
  baseUrl: account.baseUrl,
  paymentAccountId: account.paymentAccountId,
  accountLabel: account.accountLabel,
  wallet: 'wavepay',
  phoneSerial: PHONE,
  recipientName: job.recipientName,
  phoneNumber: job.phoneNumber,
  amount: job.amount,
};

function newLedger(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'test-withdrawals-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledger = new Ledger(directory);
  ledger.pairWaveAccount(account);
  return ledger;
}

// The list as the next start of Bank Monitor finds it, without empty fields.
const listOf = ledger => JSON.parse(JSON.stringify(new Ledger(ledger.directory).withdrawals()));

const open = (fields = {}) => ({
  ...job,
  baseUrl: account.baseUrl,
  paymentAccountId: account.paymentAccountId,
  startedAt: 100,
  ...fields,
});

test('a paid withdrawal stays in the list with its receipt', t => {
  const ledger = newLedger(t);
  assert.deepEqual(listOf(ledger), []);
  ledger.setPayout(PHONE, open({ ...paid, receiptAmount: 500, receiptDevice: PHONE, reason: undefined }));
  assert.deepEqual(listOf(ledger), [{ ...line, ...paid, startedAt: 100, needsPerson: false }]);
  ledger.finishPayout(PHONE, 'RECEIPT_SAVED');
  assert.equal(ledger.payoutFor(PHONE), undefined);
  const list = listOf(ledger);
  assert.deepEqual(list, [{ ...line, ...paid, startedAt: 100, outcome: 'RECEIPT_SAVED' }]);

  // The phone gets another account. The list still says who paid.
  ledger.pairWaveAccount({ ...account, paymentAccountId: 'account-w2', accountLabel: 'W2' });
  assert.deepEqual(listOf(ledger), list);
});

test('a withdrawal that is tried again keeps one line, with the last try', async t => {
  const ledger = newLedger(t);
  const reason = 'The WavePay balance is too low for this withdrawal.';
  let attempt = job;
  const payout = stage =>
    prepareOrRecoverPayout({
      ledger,
      serial: PHONE,
      account,
      active: () => true,
      stage,
      api: { claimPayout: async () => attempt, authorizePayout: async () => ({ authorized: true }) },
    });
  const stopped = await payout(async () => {
    throw new PayoutCheckError(reason);
  });
  await reportPayoutCheckpoint(
    { reportPayout: async () => ({ recorded: true, state: 'BLOCKED' }) },
    ledger,
    PHONE,
    stopped,
  );
  const [first, ...others] = listOf(ledger);
  assert.deepEqual(others, []);
  assert.deepEqual(first, { ...line, startedAt: stopped.startedAt, outcome: 'BLOCKED', reason });

  attempt = { ...job, id: 'attempt-2' };
  await payout((_, authorize) => authorize());
  assert.deepEqual(
    listOf(ledger).map(({ id, outcome, reason: why }) => [id, outcome, why]),
    [[job.withdrawalId, undefined, undefined]],
    'The new try is open, so the old reason is gone.',
  );
  ledger.setPayout(PHONE, { ...ledger.payoutFor(PHONE), ...paid });
  ledger.finishPayout(PHONE, 'RECEIPT_SAVED');
  const list = listOf(ledger);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].outcome, list[0].reason, list[0].txCode], ['RECEIPT_SAVED', undefined, paid.txCode]);
});

test('open payouts come first, and the list says which ones need a person', t => {
  const ledger = newLedger(t);
  ledger.setPayout(PHONE, open({ ...paid }));
  ledger.finishPayout(PHONE, 'RECEIPT_SAVED');
  // Staff chose the receipt of another withdrawal while one had no receipt yet.
  ledger.setPayout(PHONE, open({ id: 'attempt-2', withdrawalId: 'withdrawal-2', receiptNeedsReview: true }));
  const chosen = { ...job, id: 'attempt-3', withdrawalId: 'withdrawal-3', expectedTxCode: '5550008888', readyAt: 300 };
  ledger.selectReceiptRecovery(PHONE, open({ ...chosen, startedAt: undefined }));
  const short = () => listOf(ledger).map(row => [row.id, row.outcome, row.needsPerson, row.parked, row.startedAt]);
  assert.deepEqual(short(), [
    ['withdrawal-3', undefined, false, undefined, 300],
    ['withdrawal-2', undefined, true, true, 100],
    ['withdrawal-1', 'RECEIPT_SAVED', undefined, undefined, 100],
  ]);
  ledger.finishPayout(PHONE, 'RECEIPT_SAVED');
  assert.equal(ledger.payoutFor(PHONE).withdrawalId, 'withdrawal-2', 'The other one has its turn again.');
  ledger.setPayout(PHONE, { ...ledger.payoutFor(PHONE), ...paid, receiptNeedsReview: false, evidenceConflict: true });
  assert.deepEqual(short()[0], ['withdrawal-2', undefined, true, undefined, 100]);
});

test('what staff finish themselves has no reason of Bank Monitor beside it', async t => {
  for (const state of ['SETTLED', 'CLOSED', 'RECEIPT_SAVED']) {
    const ledger = newLedger(t);
    const pending = open({ reportPending: true, reason: 'Bank Monitor could not verify the result.' });
    ledger.setPayout(PHONE, pending);
    await reportPayoutCheckpoint({ reportPayout: async () => ({ state }) }, ledger, PHONE, pending);
    assert.deepEqual(listOf(ledger), [{ ...line, startedAt: 100, outcome: state }]);
  }
});

test('a payment that MyanFlix never allowed is not sent, whatever the payout feared', async t => {
  const ledger = newLedger(t);
  const lost = await prepareOrRecoverPayout({
    ledger,
    serial: PHONE,
    account,
    active: () => true,
    stage: (_, authorize) => authorize(),
    api: { claimPayout: async () => job, authorizePayout: async () => assert.fail('no connection') },
  });
  assert.match(lost.reason, /Check the bank receipt/);
  await reportPayoutCheckpoint({ reportPayout: async () => ({ state: 'BLOCKED' }) }, ledger, PHONE, lost);
  assert.deepEqual(listOf(ledger), [{ ...line, startedAt: lost.startedAt, outcome: 'BLOCKED' }]);
});

test('a payout without its phone or with missing fields never breaks the list', t => {
  const ledger = newLedger(t);
  ledger.setPayout('UNPAIRED-PHONE', { id: 'old-attempt', readyAt: 50 });
  assert.deepEqual(listOf(ledger), [
    { id: 'old-attempt', phoneSerial: 'UNPAIRED-PHONE', startedAt: 50, needsPerson: false },
  ]);
});
