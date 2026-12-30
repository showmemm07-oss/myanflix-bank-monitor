const { setTimeout: delay } = require('node:timers/promises');
const {
  PayoutCheckError,
  ReceiptScreenError,
  kyatMinor,
  normalizedName,
  sameRecipient,
  screenshot,
} = require('./phone.cjs');
const {
  back,
  isPayment,
  middle,
  openHistory,
  openedPage,
  paymentDetails,
  press,
  readPage,
  tap,
  wake,
} = require('./wavepay.cjs');

// Pays a withdrawal with WavePay's Send Money.
//
// WavePay shows everything once more before the PIN: the name, the number, the
// amount, the fee and the note. All of it must be right, or the phone goes back
// to Home and nothing is paid. Then a saved PIN is typed, or a person types it.
// The receipt comes from the page after the PIN, or else from History.

const MINUTE = 60_000;
const SETTLE = 700;
const PAGE_READS = 8;
// WavePay leaves the PIN page open until its server answers. One read takes
// about four seconds on a phone.
const PIN_ASKS = 4;
const SENT_READS = 12;
const SENDING = ['number', 'form', 'check'];
const HISTORY = ['history', 'details'];
// The payment can be missing in History for a moment, or a person has stopped it
// at the PIN. So the search comes back less and less often.
const SEARCH_WAITS = [5_000, 10_000, 20_000, 40_000, 60_000];
const searches = new Map();

const single = found => (found.length === 1 ? found[0] : undefined);
const same = found => (new Set(found).size === 1 ? found[0] : undefined);

// WavePay writes a field's name behind its value and then the value again, for
// example "Test Customer, title" with "Test Customer" on the next line.
function namedValue(items, name) {
  const mark = `, ${name}\n`;
  return same(
    items
      .filter(({ label }) => label.includes(mark))
      .map(({ label }) => [label, label.slice(0, label.indexOf(mark))])
      .filter(([label, value]) => label === value + mark + value)
      .map(([, value]) => value),
  );
}

// The number keys that WavePay draws itself, with the button that closes them.
function numberKeys(items) {
  const digits = new Map();
  for (const item of items) {
    const [, digit] = /^(\d), MerchantKeyItem\1\n\1$/.exec(item.label) ?? [];
    if (digit) digits.set(digit, item);
  }
  const others = items.filter(({ label }) => label === 'key_pad_item').sort((a, b) => a.bounds[1] - b.bounds[1]);
  return digits.size === 10 && others.length === 2 ? { digits, done: others[1] } : undefined;
}

// One of the three pages of Send Money, or nothing for any other page.
function sendMoneyPage(items) {
  const next = single(items.filter(({ label }) => label === 'continue_btn'));
  if (!next || !items.some(({ label }) => label === 'Send Money')) return;
  const field = hint => single(items.filter(item => item.hint === hint));
  const recipient = {
    name: namedValue(items, 'title'),
    number: namedValue(items, 'subtitle'),
    status: namedValue(items, 'acc_status'),
  };
  if (items.some(({ label }) => label === 'edit_btn')) {
    const lines = items.map(({ label }) => label.split('\n'));
    const value = name => single(lines.filter(([first]) => first === name))?.[1];
    return {
      kind: 'check',
      next,
      recipient,
      amount: value('Amount'),
      fee: value('Fees'),
      type: value('Type'),
      note: value('Note'),
    };
  }
  const number = field('msisdn_input');
  if (number) return { kind: 'number', next, number, keys: numberKeys(items) };
  const account = single(items.filter(({ label }) => label === 'account'));
  if (!account) return;
  const [, note = ''] = items.map(({ label }) => /^(?:(.*), )?note_input\n\d+\/\d+$/.exec(label)).find(Boolean) ?? [];
  return { kind: 'form', next, recipient, amount: field('amount_input'), keys: numberKeys(items), account, note };
}

// The page after the PIN, once WavePay has sent the money. It has every value
// twice: the second time for the picture that people can share.
function sentPage(items) {
  if (!items.some(({ label }) => label === 'true, transaction_success')) return;
  const amounts = items.map(({ label }) => /^Amount\n(\d[\d,]*(?:\.\d{1,2})?) Ks$/.exec(label)?.[1]).filter(Boolean);
  return {
    kind: 'sent',
    home: single(items.filter(({ label }) => label === 'success, go_home_btn')),
    payment: {
      ...paymentDetails(items),
      status: 'Success',
      sentAmount: same(amounts),
      receiver: `${namedValue(items, 'title')} (${namedValue(items, 'subtitle')})`,
    },
  };
}

// The number keys of the page that asks for the PIN of a payment, or nothing
// for any other page with a PIN on it.
function pinKeys(items) {
  const withId = id => single(items.filter(item => item.id === id));
  const keys = new Map([...'0123456789'].map(digit => [digit, withId(`tvDialPad${digit}`)]));
  const boxes = items.filter(({ id }) => /^text_pin_digit_\d+$/.test(id ?? ''));
  if (withId('tvEnterPIN')?.text !== 'Enter PIN' || boxes.length !== 4) return;
  if ([...keys].every(([digit, key]) => key?.text === digit && key.clickable && key.enabled)) return keys;
}

async function readScreen(serial) {
  const page = await readPage(serial);
  return { ...page, ...sendMoneyPage(page.items), ...sentPage(page.items) };
}

// Nothing when the screen cannot be read at this moment.
function tryScreen(serial) {
  return readScreen(serial).catch(error => {
    if (!(error instanceof ReceiptScreenError)) throw error;
  });
}

// Reads the screen until it shows what the last step should have brought.
async function waitFor(serial, active, arrived, problem) {
  for (let read = 0; read < PAGE_READS; read++) {
    if (read) await delay(SETTLE);
    if (!active()) throw new PayoutCheckError('The phone was disconnected or monitoring was paused.');
    const page = await tryScreen(serial);
    if (page && arrived(page)) return page;
  }
  throw new PayoutCheckError(problem);
}

// Goes back to Home and returns that page, but only from the kinds of page
// named here. Any other page can be a transfer that a person is making.
async function goHome(serial, active, kinds) {
  let waits = 0;
  for (let step = 0; step < PAGE_READS && active(); step++) {
    const page = await tryScreen(serial);
    if (page?.kind === 'home') return page;
    if (kinds.includes(page?.kind)) {
      waits = 0;
      await back(serial, active);
    } else if ((!page || page.kind === 'other') && waits < 2) {
      // The next page can still be on its way.
      waits += 1;
      await delay(SETTLE);
    } else return;
  }
}

// WavePay leaves out the 0 at the start of a phone number.
function sameNumber(shown, phoneNumber) {
  const number = (shown ?? '').replace(/[ -]/g, '');
  return ['', '0', '95', '+95'].some(start => number === start + phoneNumber.slice(1));
}

function payoutOf({ recipientName, phoneNumber, amount, notes }) {
  const minor = kyatMinor(amount);
  const note = (typeof notes === 'string' && notes.trim().replace(/ +/g, ' ')) || 'Payment';
  if (
    !/^09\d{7,10}$/.test(phoneNumber) ||
    !minor ||
    typeof recipientName !== 'string' ||
    !recipientName.trim() ||
    !/^[A-Za-z0-9 .,\-_]{1,80}$/.test(note)
  ) {
    throw new PayoutCheckError('The withdrawal details are incomplete or invalid.');
  }
  if (minor % 100) throw new PayoutCheckError('WavePay sends whole kyats only. Pay this withdrawal by hand.');
  return { name: recipientName, number: phoneNumber, minor, note };
}

function checkRecipient({ recipient }, payout) {
  const { name, number, status } = recipient;
  if (normalizedName(name ?? '') !== normalizedName(payout.name) || !sameNumber(number, payout.number)) {
    throw new PayoutCheckError('The name or number in WavePay does not match the withdrawal request.');
  }
  if (status !== 'active') throw new PayoutCheckError('WavePay does not show this customer’s account as active.');
}

// The last page before the PIN. What it shows is what WavePay will send.
function checkPayment(page, payout) {
  checkRecipient(page, payout);
  if (kyatMinor(page.amount) !== payout.minor) {
    throw new PayoutCheckError('The amount in WavePay does not match the withdrawal request.');
  }
  if (kyatMinor(page.fee) !== 0) throw new PayoutCheckError('WavePay asks a fee for this payout. Pay it by hand.');
  if (page.type !== 'Account') throw new PayoutCheckError('WavePay would not send this to a WavePay account.');
  if (page.note !== payout.note) throw new PayoutCheckError('The note in WavePay is not the note of this payout.');
  if (!page.next.enabled) throw new PayoutCheckError('WavePay does not let this payout continue.');
}

const pressItem = (serial, active, item) => tap(serial, active, middle(item.bounds));

// Fills in the pages of Send Money and returns the page that shows it all.
async function fillIn(serial, active, payout) {
  const wait = (arrived, problem) =>
    waitFor(
      serial,
      active,
      page => {
        if (page.items.some(({ label }) => /insufficient/i.test(label))) {
          throw new PayoutCheckError('The WavePay balance is too low for this payout.');
        }
        return arrived(page);
      },
      problem,
    );

  // Some fields use WavePay's own number keys, others the phone's keyboard. The
  // keys lie over the rest of the page, so they are closed again.
  async function typeDigits(page, field, digits, isRight, problem) {
    const { kind } = page;
    const shows = shown => shown.kind === kind && shown[field];
    if (/\d/.test(page[field].text)) throw new PayoutCheckError('A field in WavePay was not empty.');
    if (!page.keys) {
      await pressItem(serial, active, page[field]);
      page = await wait(shows, 'A field in WavePay could not be opened.');
    }
    if (page.keys) for (const digit of digits) await pressItem(serial, active, page.keys.digits.get(digit));
    else await press(serial, active, 'text', digits);
    page = await wait(shown => shows(shown) && isRight(shown), problem);
    if (!page.keys) return page;
    await pressItem(serial, active, page.keys.done);
    return wait(shown => shown.kind === kind && !shown.keys, 'The number keys in WavePay did not close.');
  }

  let page = await wait(({ kind }) => kind === 'number', 'WavePay did not open Send Money.');
  page = await typeDigits(
    page,
    'number',
    payout.number,
    ({ number, next }) => sameNumber(number.text, payout.number) && next.enabled,
    'WavePay did not take the phone number.',
  );
  await pressItem(serial, active, page.next);

  page = await wait(
    ({ kind, amount, recipient }) => kind === 'form' && amount && Object.values(recipient).every(Boolean),
    'WavePay did not find an account for this phone number.',
  );
  checkRecipient(page, payout);
  page = await typeDigits(
    page,
    'amount',
    String(payout.minor / 100),
    ({ amount }) => kyatMinor(amount.text) === payout.minor,
    'WavePay did not take the amount.',
  );

  // The note has no field of its own on the screen. Its first line is always
  // the same way below the choice between Account and Agent.
  const [, top, , bottom] = page.account.bounds;
  const { x } = middle(page.next.bounds);
  await tap(serial, active, { x, y: Math.round(bottom + (bottom - top) * 0.55) });
  await press(serial, active, 'text', payout.note.replaceAll(' ', '%s'));
  page = await wait(
    ({ kind, note, next }) => kind === 'form' && note === payout.note && next.enabled,
    'WavePay did not take the note.',
  );
  await pressItem(serial, active, page.next);
  return wait(({ kind }) => kind === 'check', 'WavePay did not open the page to check the payout.');
}

// WavePay now asks for the PIN. A saved one is typed here and nowhere else:
// after the checks in `stage`, on the page that "Continue" opened, and once.
// After a wrong PIN a person has to look, or WavePay would lock the account.
async function enterPin(serial, active, pin) {
  // On any other page than these, a person is using the phone.
  const onItsWay = ({ kind = 'other' }) => kind === 'check' || kind === 'other';
  const page = await waitFor(serial, active, shown => !onItsWay(shown)).catch(() => undefined);
  if (page?.kind !== 'sign-in') return { pinPromptVisible: false };
  const keys = pinKeys(page.items);
  if (!pin || !keys || !active() || !pin.forget()) return { pinPromptVisible: true };
  try {
    for (const digit of pin.digits) await pressItem(serial, active, keys.get(digit));
  } catch {
    // The error itself is dropped, because it tells which keys were pressed.
    throw new PayoutCheckError('The PIN could not be typed on this phone.');
  }
  let asks = 0;
  for (let read = 0; read < SENT_READS && asks < PIN_ASKS && active(); read++) {
    const shown = await readScreen(serial).catch(() => ({}));
    if (shown.kind === 'sent') pin.restore();
    if (shown.kind === 'sign-in') asks += 1;
    else if (!onItsWay(shown)) break;
    await delay(SETTLE);
  }
  return { pinPromptVisible: asks === PIN_ASKS };
}

// `savedPin` gives the PIN for this payout, or nothing when a person types it.
async function stage(serial, _transportId, request, active, authorizeDispatch, savedPin) {
  const payout = payoutOf(request);
  await wake(serial, active);
  const home = await goHome(serial, active, HISTORY);
  if (!home?.sendMoney) {
    throw new PayoutCheckError('Unlock the phone, open WavePay on Home, and prepare this payout again.');
  }
  let confirmed = false;
  let pin;
  try {
    await tap(serial, active, home.sendMoney);
    checkPayment(await fillIn(serial, active, payout), payout);
    // The computer can take a while to unlock it, so not on the PIN page.
    pin = await savedPin?.();
    await authorizeDispatch();
    // Read it again: the page could have changed while the server answered.
    const page = await waitFor(serial, active, ({ kind }) => kind === 'check', 'WavePay left the page to check.');
    checkPayment(page, payout);
    confirmed = true;
    await pressItem(serial, active, page.next);
  } catch (error) {
    if (!confirmed) await goHome(serial, active, [...SENDING, ...HISTORY]).catch(() => {});
    throw error;
  }
  return enterPin(serial, active, pin);
}

const minuteOf = time => Math.floor(time / MINUTE) * MINUTE;

// Whether a payment's own page shows the money that this payout sent.
function isPayout({ txCode, sentAmount, receiver, occurredAt }, payout, receiptWindow) {
  const minute = Date.parse(occurredAt);
  return (
    Boolean(txCode) &&
    kyatMinor(sentAmount) === kyatMinor(payout.amount) &&
    sameRecipient(receiver, payout.recipientName, payout.phoneNumber) &&
    minute >= minuteOf(payout.startedAt ?? payout.readyAt) &&
    // Staff can choose one transaction in MyanFlix. Then only that one counts.
    (payout.expectedTxCode ? txCode === payout.expectedTxCode : minute <= payout.readyAt + receiptWindow)
  );
}

// Takes the picture of the payment that is open on the screen.
async function takeReceipt(serial, { payment }, payout, active, receiptWindow) {
  if (!isPayout(payment, payout, receiptWindow)) return;
  if (!/^success(?:ful)?$/i.test(payment.status ?? '')) return { needsReview: true };
  const png = await screenshot(serial);
  // The picture counts only when the same payment is still on the screen.
  const after = await readScreen(serial);
  if (!active() || after.payment?.txCode !== payment.txCode) return;
  // WavePay shows no seconds. The payment was made after the payout began, and
  // MyanFlix must not take it for an earlier one.
  const paidAt = Math.max(Date.parse(payment.occurredAt), payout.startedAt ?? payout.readyAt);
  return {
    txCode: payment.txCode,
    amount: kyatMinor(payment.sentAmount) / 100,
    occurredAt: new Date(paidAt).toJSON(),
    png,
  };
}

// Looks for the payment in History and opens its page.
async function findReceipt(serial, page, payout, active, receiptWindow) {
  const { sent } = await openHistory(serial, active, page);
  const rows = sent.filter(
    ({ amount, digits, time }) =>
      amount * 100 === kyatMinor(payout.amount) &&
      digits &&
      payout.phoneNumber.endsWith(digits) &&
      time >= minuteOf(payout.readyAt) &&
      time <= payout.readyAt + receiptWindow,
  );
  let result;
  if (rows.length === 1) {
    await tap(serial, active, rows[0]);
    result = await takeReceipt(serial, await openedPage(serial, active, isPayment), payout, active, receiptWindow);
  } else if (rows.length > 1) result = { needsReview: true };
  if (!result?.png) await goHome(serial, active, HISTORY);
  return result;
}

async function captureReceipt(serial, payout, active, receiptWindow, now = Date.now) {
  await wake(serial, active);
  const page = await readScreen(serial);
  if (page.kind === 'sign-in') return { pinPromptVisible: true };
  const open = page.payment && (await takeReceipt(serial, page, payout, active, receiptWindow));
  if (open) return open;
  // From here on a person has to open the receipt: staff chose a transaction in
  // MyanFlix, or it took too long.
  if (payout.expectedTxCode || now() > payout.readyAt + receiptWindow) return;
  if (page.kind !== 'home' && !HISTORY.includes(page.kind)) {
    return { waitingFor: 'After the PIN, go to Home in WavePay on this phone' };
  }

  const last = searches.get(serial);
  const tries = last?.id === payout.id ? last.tries : 0;
  if (tries && now() < last.nextAt) return;
  let result;
  try {
    result = await findReceipt(serial, page, payout, active, receiptWindow);
  } finally {
    const wait = SEARCH_WAITS[Math.min(tries, SEARCH_WAITS.length - 1)];
    searches.set(serial, { id: payout.id, tries: tries + 1, nextAt: now() + wait });
  }
  // No payment after about two minutes on Home: staff should look at it. The
  // search still goes on.
  return result ?? (tries + 1 >= SEARCH_WAITS.length ? { needsReview: true } : undefined);
}

async function dismissReceipt(serial, _transportId, payout, active) {
  if (!payout.txCode) return;
  const page = await tryScreen(serial);
  // Another payment on this page is one that a person has just made.
  if (page?.kind === 'sent' && page.home && page.payment.txCode === payout.txCode) {
    await pressItem(serial, active, page.home);
  }
  return goHome(serial, active, HISTORY);
}

module.exports = { stage, captureReceipt, dismissReceipt, sendMoneyPage };
