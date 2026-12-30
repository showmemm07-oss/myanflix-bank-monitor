const { digest } = require('./payments.cjs');
const { ReceiptScreenError } = require('./phone.cjs');
const { WAVEPAY } = require('./wallets.cjs');
const { keepWavePayAwake, readHistory, readsSlowly, waveAlerts } = require('./wavepay.cjs');

const TAP_INTERVAL = 4 * 60_000;
const PROBLEM_RETRY = 15_000;
const RECENT = 2 * 60_000;
const RECENT_RETRY = 4_000;
const OLDER_RETRY = 5 * 60_000;
// A payment whose alert never came is still in History. Bank Monitor looks there
// when a phone connects, with every payment, and this often. While alerts fail,
// it looks more often.
const LOOK_INTERVAL = 10 * 60_000;
const LOOK_WITHOUT_ALERTS = 2 * 60_000;
// A payment can show up in History a little late.
const HISTORY_DELAY = 15 * 60_000;
// Android shows at most 50 alerts of one app, adverts included, and drops the
// ones that come after that.
const MANY_ALERTS = 40;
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
    const state = { transportId, paymentAccountId, baseUrl, receiptsAt: 0, lookAt: 0, tapAt: 0 };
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

  // Every payment of this account that has a Transaction ID.
  function rowsOf({ paymentAccountId, baseUrl }) {
    return ledger.state.rows.filter(
      row => row.key && row.paymentAccountId === paymentAccountId && row.baseUrl === baseUrl,
    );
  }

  function waitsForReceipt(row) {
    return (
      row.source === 'Phone alert' &&
      !row.refused &&
      !row.evidence &&
      !row.evidenceUploaded &&
      row.screenshotWanted !== false &&
      row.status !== 'rejected' &&
      now() - Date.parse(row.postedAt) < PICTURE_WINDOW
    );
  }

  const rowsWithoutReceipt = account => rowsOf(account).filter(waitsForReceipt);

  function lookInterval({ listening, alerts, withoutAlert }) {
    const alertsFail = listening === false || alerts >= MANY_ALERTS || withoutAlert;
    return alertsFail ? LOOK_WITHOUT_ALERTS : LOOK_INTERVAL;
  }

  const checking = serial => (readsSlowly(serial) ? 'Checking WavePay History slowly' : 'Checking WavePay History');

  function warningOf({ alerts, withoutAlert }) {
    if (alerts >= MANY_ALERTS) {
      return `${alerts} WavePay alerts on this phone · clear them, or Android hides new ones`;
    }
    if (withoutAlert) return 'The last payment came without an alert · check WavePay’s notifications on this phone';
  }

  async function readAlerts(serial, state, account) {
    if (state.readingAlerts) return;
    state.readingAlerts = true;
    try {
      const { events, shown, unread } = await waveAlerts(serial);
      if (!isActive(serial, state)) return;
      const added = ledger.ingestAlerts({ ...account, wallet: WAVEPAY.id }, events);
      if (added) state.receiptsAt = 0;
      if (added || events.some(({ fields }) => fields.txCode === state.withoutAlert)) state.withoutAlert = undefined;
      state.alerts = shown;
      state.listening = !unread;
      state.label = unread
        ? 'A WavePay alert could not be read · looking in History instead'
        : 'Reading WavePay alerts over USB';
      // A new payment does not wait for the next round.
      if (added) useScreen(serial, state, account);
    } catch {
      state.listening = false;
      state.label = 'Cannot read WavePay alerts · retrying';
    } finally {
      state.readingAlerts = false;
    }
  }

  const rowWith = (account, txCode) => rowsOf(account).find(row => row.txCode === txCode);

  // Keeps what was read from a payment's page. `line` is its line in History, so
  // that the same payment is not opened again.
  function save(state, account, payment, line, png) {
    const row = rowWith(account, payment.txCode);
    if (row && !waitsForReceipt(row)) return;
    const usable = png && pictureShows(png);
    const evidence = usable ? digest(account.phoneSerial, payment.txCode, png.toString('base64')) : undefined;
    if (evidence) ledger.saveEvidence(evidence, png);
    const fields = {
      txCode: payment.txCode,
      amount: row?.amount ?? payment.amount,
      // A payment that was already sent keeps the time it was sent with.
      occurredAt: row?.occurredAt ?? payment.occurredAt ?? row.postedAt,
      counterparty: payment.counterparty ?? row?.counterparty,
      counterpartyAccount: row?.counterpartyAccount,
    };
    const source = row ? 'Phone receipt' : 'WavePay History';
    const id =
      row?.status === 'needs-receipt'
        ? ledger.complete(row.id, fields, evidence)
        : ledger.addReceipts({ ...account, wallet: WAVEPAY.id }, [{ fields, evidence, source }])[0];
    state.receiptLabel = evidence ? 'Receipt captured' : 'A payment has no picture · open its details here';
    // The payment is sent all the same. Without a picture MyanFlix asks a person
    // to check the deposit, so do not open the same page again and again.
    const reason = 'No receipt picture. Check this payment in WavePay.';
    ledger.updateRows(new Map([[id, { historyLine: line, ...(!evidence && { refused: true, reason }) }]]));
    // The alert of a payment that has only just come in can still follow.
    if (!row && now() - Date.parse(fields.occurredAt) > RECENT) state.withoutAlert = payment.txCode;
    void sync();
  }

  function refuse(state, account, txCode, reason, line) {
    const row = rowWith(account, txCode);
    if (!row || !waitsForReceipt(row)) return;
    state.receiptLabel = 'A payment needs a check · open its details here';
    ledger.updateRows(new Map([[row.id, { refused: true, reason, historyLine: line }]]));
  }

  async function checkHistory(serial, state, account) {
    const since = Math.max(ledger.historyReadTo(account), now() - PICTURE_WINDOW);
    const { readTo, again, newer } = await readHistory(serial, {
      since,
      active: () => isActive(serial, state),
      screenWanted: () => payoutOwnsScreen(serial),
      now,
      payments: () =>
        rowsOf(account).map(row => ({
          txCode: row.txCode,
          amount: row.amount,
          sender: row.counterpartyAccount,
          postedAt: Date.parse(row.postedAt),
          // The phone's clock can be ahead of this computer's.
          arrivedAt: Math.min(Date.parse(row.postedAt), Date.parse(row.capturedAt)),
          line: row.historyLine,
          waiting: waitsForReceipt(row),
        })),
      save: (...page) => save(state, account, ...page),
      refuse: (...page) => refuse(state, account, ...page),
      remember: (txCode, historyLine) => ledger.updateRows(new Map([[rowWith(account, txCode).id, { historyLine }]])),
    });
    if (readTo) ledger.setHistoryReadTo(account, Math.max(since, readTo - HISTORY_DELAY));
    state.lookAt = now() + (again ? PROBLEM_RETRY : lookInterval(state));
    return newer;
  }

  // One thing at a time on the screen: History first, then the tap that keeps
  // the phone awake. An account without any payment has no History to look at.
  function useScreen(serial, state, account) {
    if (state.busy || payoutOwnsScreen(serial)) return;
    // Alerts can start to fail after the last look.
    state.lookAt = Math.min(state.lookAt, now() + lookInterval(state));
    const receipts = now() >= state.receiptsAt && rowsWithoutReceipt(account).length > 0;
    const history = receipts || (now() >= state.lookAt && rowsOf(account).length > 0);
    if (!history && now() < state.tapAt) return;
    state.busy = history ? 'history' : 'tap';
    void withPhone(serial, async () => {
      let newer = false;
      try {
        if (!isActive(serial, state)) return;
        if (history) newer = await checkHistory(serial, state, account);
        else state.tapLabel = await keepWavePayAwake(serial, () => isActive(serial, state));
        state.problem = undefined;
        state.needsPerson = false;
        state.tapAt = now() + TAP_INTERVAL;
      } catch (error) {
        state.problem = error instanceof ReceiptScreenError ? error.message : 'Waiting for a readable WavePay screen';
        state.needsPerson = Boolean(error.needsPerson);
        state.tapAt = now() + PROBLEM_RETRY;
        state.lookAt = Math.max(state.lookAt, state.tapAt);
      } finally {
        if (history) {
          const left = rowsWithoutReceipt(account);
          const recent = left.some(row => now() - Date.parse(row.postedAt) < RECENT);
          if (left.length) state.receiptLabel = 'Waiting for a matching WavePay receipt';
          state.receiptsAt = now() + (state.problem ? PROBLEM_RETRY : recent ? RECENT_RETRY : OLDER_RETRY);
          if (newer) state.receiptsAt = 0;
        }
        state.busy = undefined;
        if (newer) useScreen(serial, state, account);
      }
    });
  }

  return {
    // Called for every connected WavePay phone, about once a second.
    check(device) {
      const { serial } = device;
      const account = ledger.wavePairingFor(serial);
      const state = stateOf(device, account);
      // What came in before the account had its phone here is not for MyanFlix.
      if (!ledger.historyReadTo(account)) ledger.setHistoryReadTo(account, now());
      if (state.label) device.label = state.label;
      device.listening = state.listening;
      device.warning = warningOf(state);
      void readAlerts(serial, state, account);
      useScreen(serial, state, account);
    },

    // A payment must reach MyanFlix even when its page cannot be opened, for
    // example on a locked phone. The alert has all that is needed to find the
    // deposit. The picture follows when the phone is ready again.
    sendOverdue() {
      for (const row of ledger.state.rows) {
        if (row.wallet !== WAVEPAY.id || row.status !== 'needs-receipt' || row.refused || row.conflictingKey) continue;
        const inLine = phones.get(row.phoneSerial)?.busy === 'history';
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
      if (state) Object.assign(state, { receiptsAt: 0, lookAt: 0, tapAt: 0 });
    },

    statusOf({ serial, transportId }) {
      const state = phones.get(serial);
      if (state?.transportId !== transportId) return {};
      return {
        needsPerson: state.needsPerson,
        tap: state.tapLabel && !state.problem ? { label: state.tapLabel, nextAt: state.tapAt } : undefined,
        receiptStatus: state.problem ?? (state.busy === 'history' ? checking(serial) : state.receiptLabel),
      };
    },
  };
}

module.exports = { createWaveMonitor };
