const { digest } = require('./payments.cjs');
const { ReceiptScreenError } = require('./phone.cjs');
const { WAVEPAY } = require('./wallets.cjs');
const { keepWavePayAwake, readReceipts, waveAlerts } = require('./wavepay.cjs');

const TAP_INTERVAL = 4 * 60_000;
const PROBLEM_RETRY = 15_000;
const RECENT = 2 * 60_000;
const RECENT_RETRY = 4_000;
const OLDER_RETRY = 5 * 60_000;
// A payment waits this long for its receipt, and then goes to MyanFlix with
// what its alert says. While receipts are being read, a payment waits its turn.
const RECEIPT_WAIT = 60_000;
const RECEIPT_WAIT_IN_LINE = 3 * 60_000;
// MyanFlix compares a payment with deposits for one day. After that a picture
// has no more use, so the phone is left alone.
const PICTURE_WINDOW = 24 * 60 * 60_000;

// Watches the phones that hold a WavePay account. Everything KBZPay does stays
// in main.cjs and never runs for these phones.
function createWaveMonitor({
  ledger,
  withPhone,
  connectedDevice,
  isMonitoring,
  payoutOwnsScreen,
  pictureShows,
  sync,
  now = Date.now,
}) {
  const phones = new Map();

  // What is known about a phone while it stays connected and keeps its account.
  function stateOf({ serial, transportId }, { paymentAccountId, baseUrl }) {
    const known = phones.get(serial);
    if (
      known?.transportId === transportId &&
      known.paymentAccountId === paymentAccountId &&
      known.baseUrl === baseUrl
    ) {
      return known;
    }
    const state = { transportId, paymentAccountId, baseUrl, receiptsAt: 0, tapAt: 0 };
    phones.set(serial, state);
    return state;
  }

  function isActive(serial, state) {
    const account = ledger.wavePairingFor(serial);
    return (
      isMonitoring() &&
      phones.get(serial) === state &&
      Boolean(connectedDevice(serial, state.transportId)) &&
      account?.paymentAccountId === state.paymentAccountId &&
      account.baseUrl === state.baseUrl
    );
  }

  function rowsWithoutReceipt(account) {
    return ledger.state.rows.filter(
      row =>
        row.wallet === WAVEPAY.id &&
        row.phoneSerial === account.phoneSerial &&
        row.paymentAccountId === account.paymentAccountId &&
        row.baseUrl === account.baseUrl &&
        row.source === 'Phone alert' &&
        !row.refused &&
        !row.evidence &&
        !row.evidenceUploaded &&
        row.screenshotWanted !== false &&
        row.status !== 'rejected' &&
        now() - Date.parse(row.postedAt) < PICTURE_WINDOW,
    );
  }

  async function readAlerts(serial, state, account) {
    if (state.readingAlerts) return;
    state.readingAlerts = true;
    try {
      const { events, unread } = await waveAlerts(serial);
      if (!isActive(serial, state)) return;
      if (ledger.ingestAlerts({ ...account, wallet: WAVEPAY.id }, events)) state.receiptsAt = 0;
      state.listening = !unread;
      state.label = unread
        ? 'A WavePay alert could not be read · check History in WavePay'
        : 'Reading WavePay alerts over USB';
    } catch {
      state.listening = false;
      state.label = 'Cannot read WavePay alerts · retrying';
    } finally {
      state.readingAlerts = false;
    }
  }

  function save(state, account, payment, png) {
    const row = rowsWithoutReceipt(account).find(({ txCode }) => txCode === payment.txCode);
    if (!row) return;
    const usable = png && pictureShows(png);
    const evidence = usable ? digest(account.phoneSerial, row.txCode, png.toString('base64')) : undefined;
    if (evidence) ledger.saveEvidence(evidence, png);
    const fields = {
      txCode: row.txCode,
      amount: row.amount,
      // A payment that was already sent keeps the time it was sent with.
      occurredAt: row.occurredAt ?? payment.occurredAt ?? row.postedAt,
      counterparty: payment.counterparty ?? row.counterparty,
      counterpartyAccount: row.counterpartyAccount,
    };
    const id =
      row.status === 'needs-receipt'
        ? ledger.complete(row.id, fields, evidence)
        : ledger.addReceipts(account, [{ fields, evidence, source: 'Phone receipt' }])[0];
    state.receiptLabel = evidence ? 'Receipt captured' : 'A payment has no picture · open its details here';
    // The payment is sent all the same. Without a picture MyanFlix asks a person
    // to check the deposit, so do not open the same page again and again.
    if (!evidence) {
      const reason = 'No receipt picture. Check this payment in WavePay.';
      ledger.updateRows(new Map([[id, { refused: true, reason }]]));
    }
    void sync();
  }

  function refuse(state, account, txCode, reason) {
    const row = rowsWithoutReceipt(account).find(item => item.txCode === txCode);
    if (!row) return;
    state.receiptLabel = 'A payment needs a check · open its details here';
    ledger.updateRows(new Map([[row.id, { refused: true, reason }]]));
  }

  function checkReceipts(serial, state, account) {
    return readReceipts(serial, {
      active: () => isActive(serial, state),
      now,
      waiting: () =>
        rowsWithoutReceipt(account)
          .map(({ txCode, amount, counterpartyAccount, postedAt }) => ({
            txCode,
            amount,
            sender: counterpartyAccount,
            postedAt: Date.parse(postedAt),
          }))
          .sort((a, b) => b.postedAt - a.postedAt),
      save: (payment, png) => save(state, account, payment, png),
      refuse: (txCode, reason) => refuse(state, account, txCode, reason),
    });
  }

  // One thing at a time on the screen: receipts first, then the tap that keeps
  // the phone awake.
  function useScreen(serial, state, account) {
    if (state.busy || payoutOwnsScreen(serial)) return;
    const receipts = now() >= state.receiptsAt && rowsWithoutReceipt(account).length > 0;
    if (!receipts && now() < state.tapAt) return;
    state.busy = receipts ? 'receipts' : 'tap';
    void withPhone(serial, async () => {
      try {
        if (!isActive(serial, state)) return;
        if (receipts) await checkReceipts(serial, state, account);
        else state.tapLabel = await keepWavePayAwake(serial, () => isActive(serial, state));
        state.problem = undefined;
        state.needsPerson = false;
        state.tapAt = now() + TAP_INTERVAL;
      } catch (error) {
        state.problem = error instanceof ReceiptScreenError ? error.message : 'Waiting for a readable WavePay screen';
        state.needsPerson = Boolean(error.needsPerson);
        state.tapAt = now() + PROBLEM_RETRY;
      } finally {
        if (receipts) {
          const left = rowsWithoutReceipt(account);
          const recent = left.some(row => now() - Date.parse(row.postedAt) < RECENT);
          if (left.length) state.receiptLabel = 'Waiting for a matching WavePay receipt';
          state.receiptsAt = now() + (state.problem ? PROBLEM_RETRY : recent ? RECENT_RETRY : OLDER_RETRY);
        }
        state.busy = undefined;
      }
    });
  }

  return {
    // Called for every connected WavePay phone, about once a second.
    check(device) {
      const { serial } = device;
      const account = ledger.wavePairingFor(serial);
      const state = stateOf(device, account);
      if (state.label) device.label = state.label;
      device.listening = state.listening;
      void readAlerts(serial, state, account);
      useScreen(serial, state, account);
    },

    // A payment must reach MyanFlix even when its page cannot be opened, for
    // example on a locked phone. The alert has all that is needed to find the
    // deposit. The picture follows when the phone is ready again.
    sendOverdue() {
      for (const row of ledger.state.rows) {
        if (row.wallet !== WAVEPAY.id || row.status !== 'needs-receipt' || row.refused || row.conflictingKey) continue;
        const inLine = phones.get(row.phoneSerial)?.busy === 'receipts';
        if (now() - Date.parse(row.capturedAt) < (inLine ? RECEIPT_WAIT_IN_LINE : RECEIPT_WAIT)) continue;
        const { txCode, amount, counterparty, counterpartyAccount } = row;
        try {
          ledger.complete(row.id, { txCode, amount, occurredAt: row.postedAt, counterparty, counterpartyAccount });
        } catch {
          // It stays under "Needs attention". One payment must not hold up the
          // others, on this phone or on any other.
        }
      }
    },

    // Looks at the phone again now, because someone has just opened WavePay.
    lookAgain(serial) {
      const state = phones.get(serial);
      if (state) Object.assign(state, { receiptsAt: 0, tapAt: 0 });
    },

    statusOf({ serial, transportId }) {
      const state = phones.get(serial);
      if (state?.transportId !== transportId) return {};
      return {
        needsPerson: state.needsPerson,
        tap: state.tapLabel && !state.problem ? { label: state.tapLabel, nextAt: state.tapAt } : undefined,
        receiptStatus: state.problem ?? (state.busy === 'receipts' ? 'Checking WavePay receipts' : state.receiptLabel),
      };
    },
  };
}

module.exports = { createWaveMonitor };
