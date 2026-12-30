const { setTimeout: delay } = require('node:timers/promises');
const { SaxesParser } = require('saxes');
const { RECORD, getExtras } = require('./notifications.cjs');
const { openReader } = require('./page-reader.cjs');
const { digest, historyTime } = require('./payments.cjs');
const { ReceiptScreenError, adb, blankPoint, screenAwake, screenshot, unlockedFocus } = require('./phone.cjs');
const { WAVEPAY } = require('./wallets.cjs');

// Reads WavePay payments on a phone: first the "Money Received" alert, then the
// payment's own page for the bank time, the sender's name and a picture.
//
// The only things it presses inside WavePay are History, a received payment,
// Back and an empty spot on Home, and only right after it has read the screen
// and knows the page. It types nothing.

const SETTLE = 700;
const PAGE_READS = 4;
// The quick reader sees pages while they still move or fill in. A page counts
// when it has stood still for a moment, and what looks unusual on it gets some
// more time.
const READ_AGAIN = 100;
const STANDS_STILL = 250;
const FILLED_IN = 3_000;
const PAGE_TIME = 12_000;
// WavePay fades its pages in, and their text does not show that. On the real
// phone a page was complete 840 ms after the press. So a page stands still
// longer before a picture is taken.
const STILL_FOR_PICTURE = 750;
// After a problem with the quick reader, a phone is read the slow way for now.
const READER_PAUSE = 2 * 60_000;
const MAX_WRONG_ROWS = 4;
// How far to look below the part of History that is read anyway.
const MAX_EXTRA_SWIPES = 4;
// After this time a list makes way for a new one, when payments wait for it.
const LIST_TIME = 60_000;
const DAY = 24 * 60 * 60_000;
// History shows minutes only, and the phone's clock can differ a little.
const CLOCK_GAP = 2 * 60_000;

// WavePay's words with its app set to English. The sender is matched greedily,
// so the Transaction ID is always the one WavePay writes at the very end.
const RECEIVED = /^You have received (\d[\d,]*(?:\.\d{1,2})?) Ks from (.{1,200})\. Transaction ID: (\d{6,20})\.?$/;
const HIDDEN = /android\.(?:bigText|text)=\S+ \[length=\d+\]/;

const kyat = value => Number(value.replaceAll(',', ''));

// What one alert says, or nothing when it is no payment from a customer.
function paymentAlert(text) {
  const [, amount, sender, txCode] = RECEIVED.exec(text?.trim() ?? '') ?? [];
  if (!txCode || !(kyat(amount) > 0)) return;
  const phone = /^(?:\+?95|0)?(9\d{7,9})$/.exec(sender.replace(/[ -]/g, ''))?.[1];
  return {
    txCode,
    amount: kyat(amount),
    ...(phone && { counterpartyAccount: `0${phone}` }),
    ...(!phone && /\p{L}/u.test(sender) && { counterparty: sender }),
  };
}

function parseWaveAlerts(output, now = Date.now()) {
  if (!/^\s*(?:Current Notification Manager state\b|Notification List:|NotificationRecord\()/im.test(output)) {
    throw new Error('Android did not provide its active notification list.');
  }
  const records = [...output.matchAll(RECORD)];
  const payments = new Map();
  let shown = 0;
  let unread = 0;
  for (const [index, match] of records.entries()) {
    if (match[2] !== WAVEPAY.packageName) continue;
    shown += 1;
    const record = output.slice(match.index + match[0].length, records[index + 1]?.index);
    const { title, text, bigText } = getExtras(record);
    const alert = [bigText, text].find(paymentAlert);
    if (!alert) {
      if (HIDDEN.test(record) || /^money received$/i.test(title ?? '')) unread += 1;
      continue;
    }
    const fields = paymentAlert(alert);
    const postedAt = Number(record.match(/^\s*(?:mCreationTimeMs|mUpdateTimeMs|postTime)=(\d{13})\b/m)?.[1]) || now;
    // The Transaction ID names the payment, so an alert that is shown again is
    // still the same payment.
    payments.set(fields.txCode, { id: digest('wavepay-alert', fields.txCode), postedAt, text: alert, fields });
  }
  return { events: [...payments.values()].sort((a, b) => a.postedAt - b.postedAt), shown, unread };
}

async function waveAlerts(serial) {
  const command = ['dumpsys', 'notification', '--noredact', '--package', WAVEPAY.packageName];
  return parseWaveAlerts(await adb(['-s', serial, 'shell', ...command], { timeout: 5_000 }));
}

function screenItems(xml) {
  const items = [];
  const above = [];
  const parser = new SaxesParser();
  parser.on('opentag', ({ name, attributes }) => {
    if (name !== 'node') return;
    const type = attributes.class ?? '';
    const item = {
      app: attributes.package,
      id: attributes['resource-id']?.split('/')[1],
      type,
      label: attributes['content-desc'] || attributes.text || '',
      text: attributes.text ?? '',
      hint: attributes.hint ?? '',
      enabled: attributes.enabled !== 'false',
      secret: attributes.password === 'true',
      clickable: attributes.clickable === 'true' || attributes['long-clickable'] === 'true' || /Button/.test(type),
      bounds: /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attributes.bounds)?.slice(1).map(Number) ?? [0, 0, 0, 0],
      parent: above.at(-1),
    };
    items.push(item);
    above.push(item);
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'node') above.pop();
  });
  parser.write(xml.trim()).close();
  return items;
}

const middle = ([left, top, right, bottom]) => ({
  x: Math.round((left + right) / 2),
  y: Math.round((top + bottom) / 2),
});

// Money that came in (`rows`) and money that was sent, as History lists them
// under their date. People are shown with the last digits of their number only.
function historyRows(items, list) {
  const dates = items.filter(({ label }) => /^\d{1,2} \p{L}{3,9} \d{4}$/u.test(label));
  const rows = [];
  const sent = [];
  const times = [];
  const lines = [];
  const equal = new Map();
  for (const { label, bounds } of items) {
    const [kind, person, money, clock] = label.split('\n');
    const [, sign, amount] = /^([+-]) ?(\d[\d,]*(?:\.\d{1,2})?)$/.exec(money ?? '') ?? [];
    if (!amount || !/^\d{1,2}:\d{2} [AP]M$/i.test(clock ?? '')) continue;
    const [, top, , bottom] = bounds;
    const date = dates.findLast(line => line.bounds[1] <= top);
    const time = Date.parse(date && historyTime(`${date.label} ${clock}`));
    if (time) times.push(time);
    // Two equal payments in one minute look the same. Numbered from the top,
    // each keeps its number when the list moves up.
    const line = `${date?.label} ${label}`;
    lines.push({ line, top });
    equal.set(line, (equal.get(line) ?? 0) + 1);
    // The date stays on top of the list while its payments move under it. A row
    // that it covers, or that is cut off at the edge, is not safe to press.
    const start = date ? date.bounds[3] : list[1];
    if (top < start || bottom > list[3] || bottom - top < 80) continue;
    (sign === '+' ? rows : sent).push({
      name: `${line} ${equal.get(line)}`,
      line,
      kind,
      digits: /\*(\d+)\)$/.exec(person)?.[1],
      amount: kyat(amount),
      time,
      ...middle(bounds),
    });
  }
  return { rows, sent, lines, oldest: Math.min(...times), newest: Math.max(...times) };
}

// The values on a payment's own page, of money that came in or was sent. The
// sender writes the note, so that line is never read.
function paymentDetails(items) {
  const lines = items
    .map(({ label }) => label.split('\n').map(line => line.trim()))
    .filter(([name]) => name !== 'Note');
  const value = name => lines.find(line => line.length === 2 && line[0] === name)?.[1];
  const total = lines.find(line => line.length === 3 && line[1] === 'Total')?.[2];
  const [, received] = /^\+ ?(\d[\d,]*(?:\.\d{1,2})?) Ks$/.exec(total ?? '') ?? [];
  const sender = value('Sender') ?? value('From');
  const txCode = value('Transaction ID');
  return {
    txCode: /^\d{6,20}$/.test(txCode ?? '') ? txCode : undefined,
    status: value('Status'),
    amount: received && kyat(received),
    sentAmount: /^- ?(\d[\d,]*(?:\.\d{1,2})?) Ks$/.exec(value('Amount') ?? '')?.[1],
    receiver: value('Receiver'),
    occurredAt: historyTime(value('Date & Time')?.replace('•', ' ')),
    counterparty: sender?.replace(/ ?\([^()]*\)$/, '').slice(0, 200) || undefined,
  };
}

function pageOf(xml) {
  const items = screenItems(xml);
  if (!items.some(item => item.app === WAVEPAY.packageName)) throw new ReceiptScreenError('Open WavePay on this phone');
  if (items.some(item => item.secret)) return { kind: 'sign-in', items };
  const shows = label => items.some(item => item.label === label);
  const tile = items.find(item => item.id === 'tvMiniApp' && item.label === 'History')?.parent;
  if (tile?.clickable && items.some(item => item.id === 'tvAmount')) {
    const sendMoney = items.find(item => item.id === 'tvMiniApp' && item.label === 'Send Money')?.parent;
    return {
      kind: 'home',
      items,
      history: middle(tile.bounds),
      sendMoney: sendMoney?.clickable ? middle(sendMoney.bounds) : undefined,
    };
  }
  const list = items.find(item => item.type.endsWith('ScrollView'))?.bounds;
  if (list && shows('History') && items.some(item => item.type.endsWith('EditText'))) {
    return { kind: 'history', list, items, ...historyRows(items, list) };
  }
  if (shows('Details') && items.some(item => item.label.startsWith('Transaction ID\n'))) {
    return { kind: 'details', items, payment: paymentDetails(items) };
  }
  return { kind: items.some(item => /\b(?:PIN|passcode|password)\b/i.test(item.label)) ? 'sign-in' : 'other', items };
}

// A page only a person can leave: a sign-in, an advert or a transfer someone is
// making. It is never touched.
function notReady(page) {
  const message = page?.kind === 'sign-in' ? 'Sign in to WavePay on this phone' : 'Go to Home in WavePay on this phone';
  return Object.assign(new ReceiptScreenError(message), { needsPerson: true });
}

async function assertInFront(serial) {
  const focus = await unlockedFocus(serial);
  if (!focus.startsWith(WAVEPAY.packageName + '/')) throw new ReceiptScreenError('Open WavePay on this phone');
}

// The phones that are read with the quick reader at this moment.
const readers = new Map();
const readerProblems = new Map();

async function closeReader(serial) {
  const reader = readers.get(serial);
  readers.delete(serial);
  await reader?.close();
}

const readsSlowly = serial => Date.now() - readerProblems.get(serial) < READER_PAUSE;

// Reads the phone with the quick reader for as long as `work` takes. When that
// does not work, everything goes on with Android's own reader, only slower.
async function withReader(serial, work) {
  await assertInFront(serial);
  if (!readsSlowly(serial)) {
    try {
      readers.set(serial, await openReader(serial));
    } catch {
      readerProblems.set(serial, Date.now());
    }
  }
  try {
    return await work();
  } finally {
    await closeReader(serial);
  }
}

async function readPage(serial) {
  const reader = readers.get(serial);
  if (!reader) return readSlowly(serial);
  try {
    const xml = await reader.page();
    return xml ? pageOf(xml) : { kind: 'other', items: [] };
  } catch (error) {
    if (error instanceof ReceiptScreenError) throw error;
    readerProblems.set(serial, Date.now());
    await closeReader(serial);
    return readSlowly(serial);
  }
}

// With Android's own reader, which waits by itself until the page stands still.
async function readSlowly(serial) {
  await assertInFront(serial);
  const output = await adb(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty']);
  await assertInFront(serial);
  const start = output.indexOf('<?xml');
  const end = output.lastIndexOf('</hierarchy>');
  if (start < 0 || end < start) throw new ReceiptScreenError('Waiting for WavePay to load');
  return pageOf(output.slice(start, end + '</hierarchy>'.length));
}

async function press(serial, active, ...input) {
  await assertInFront(serial);
  if (!active()) throw new ReceiptScreenError('Receipt check stopped');
  await adb(['-s', serial, 'shell', 'input', ...input.map(String)]);
  if (!readers.has(serial)) await delay(SETTLE);
}

const tap = (serial, active, { x, y }) => press(serial, active, 'tap', x, y);
const back = (serial, active) => press(serial, active, 'keyevent', 'KEYCODE_BACK');

const isHome = page => page.kind === 'home';
const isHistory = page => page.kind === 'history' && page.lines.length > 0;
const isPayment = page => page.kind === 'details' && Boolean(page.payment.txCode);

// What must not change while a page stands still. On Home that is the button:
// its adverts always move.
const lookOf = ({ kind, items, history }) =>
  JSON.stringify([kind, history ?? items.map(({ label, bounds }) => [label, bounds])]);

// Reads the screen until the page that was just opened is there. WavePay fills
// in its pages a moment after they open.
//
// The quick reader sees all of that, so with it a page also has to stand `still`
// for a while. `usual` tells whether the page shows what it normally shows. If
// not, it gets more time first.
async function openedPage(serial, active, isOpen, { usual = () => true, still = STANDS_STILL } = {}) {
  const start = performance.now();
  let page;
  let slowReads = 0;
  let look;
  let since;
  while (active()) {
    page = await readPage(serial);
    if (!readers.has(serial)) {
      slowReads += 1;
      if (isOpen(page)) return page;
      if (page.kind === 'sign-in' || slowReads === PAGE_READS) break;
      await delay(SETTLE);
      continue;
    }
    const now = performance.now();
    if (lookOf(page) !== look) [look, since] = [lookOf(page), now];
    const time = now - start;
    const isStill = now - since >= still;
    if (isStill && isOpen(page) && (usual(page) || time >= FILLED_IN)) return page;
    if ((isStill && page.kind === 'sign-in') || time >= PAGE_TIME) break;
    await delay(READ_AGAIN);
  }
  if (['sign-in', 'other'].includes(page?.kind)) throw notReady(page);
  throw new ReceiptScreenError('Waiting for WavePay to load');
}

// Always goes in from Home. A list that was left open does not show payments
// that came in later. The phone is normally on Home already. Another page can
// also be one that is just closing.
async function openHistory(serial, active, page, usual) {
  page ??= await openedPage(serial, active, () => true, { usual: isHome });
  if (page.kind === 'details') {
    await back(serial, active);
    page = await openedPage(serial, active, opened => opened.kind === 'history' || isHome(opened));
  }
  if (page.kind === 'history') {
    await back(serial, active);
    page = await openedPage(serial, active, isHome);
  }
  if (!isHome(page)) throw notReady(page);
  await tap(serial, active, page.history);
  return openedPage(serial, active, isHistory, { usual });
}

// The payment in History to open next: the row most likely to be the first of the
// waiting payments, or else one that came in after `since` and is not known here.
function nextRow({ rows, lines }, { known, waiting, opened, since }) {
  const times = (list, line) => list.filter(item => item.line === line).length;
  const unread = rows.filter(({ name, line }) => !opened.has(name) && times(lines, line) > times(known, line));
  for (const payment of waiting) {
    let best;
    for (const row of unread) {
      if (row.amount !== payment.amount) continue;
      if (row.digits && payment.sender && !payment.sender.endsWith(row.digits)) continue;
      const gap = row.time ? Math.abs(payment.postedAt - row.time) : DAY;
      if (gap <= DAY && (!best || gap < best.gap)) best = { ...row, gap };
    }
    if (best) return best;
  }
  return unread.find(({ kind, time }) => kind === 'Receive Money' && time >= since);
}

// Reads the page of the payment that was just opened. The full Transaction ID on
// it tells which payment it is. Returns 'read', 'other' when the page is of no
// use, or 'changed' when it did not stay open for its picture.
async function readReceipt(serial, row, known, { active, since, save, refuse, remember }) {
  const isSuccess = ({ status }) => /^success(?:ful)?$/i.test(status ?? '');
  const alertOf = ({ txCode }) => known.find(item => item.txCode === txCode);
  const { payment } = await openedPage(serial, active, isPayment, {
    usual: ({ payment }) =>
      isSuccess(payment) &&
      Boolean(payment.amount && payment.occurredAt) &&
      payment.amount === (alertOf(payment)?.amount ?? payment.amount),
    still: STILL_FOR_PICTURE,
  });
  const { txCode, status, amount, occurredAt } = payment;
  const success = isSuccess(payment);
  // The list can move just before the tap. Then this is the page of another row.
  const gap = occurredAt ? Math.abs(Date.parse(occurredAt) - row.time) : 0;
  const line = (amount ?? row.amount) === row.amount && gap <= CLOCK_GAP ? row.line : undefined;
  const expected = alertOf(payment);
  if (expected && !expected.waiting) {
    if (line) remember(txCode, line);
    return 'other';
  }
  // Without an alert, only a page with all details proves a payment.
  if (!expected && !(success && amount && Date.parse(occurredAt) >= since)) return 'other';
  if (expected && ((status && !success) || (amount !== undefined && amount !== expected.amount))) {
    refuse(txCode, `WavePay shows other details for this payment. Status: ${status ?? 'not shown'}.`, line);
    return 'read';
  }
  // WavePay may change this page one day. What cannot be checked gets no
  // picture, so that a person looks at it.
  if (!status || !amount || !occurredAt) {
    save(payment, line);
    return 'read';
  }
  const png = await screenshot(serial);
  // The picture counts only when the same payment is still on the screen.
  const after = await readPage(serial);
  if (!isPayment(after) || after.payment.txCode !== txCode) return 'changed';
  save(payment, line, png);
  return 'read';
}

// Reads payments in History and hands over the details and a picture of each:
// those that wait for their receipt, and those after `since` that are not known
// because no alert came. `payments` lists what is known, as { txCode, amount,
// sender, postedAt, arrivedAt, line, waiting }.
//
// Returns `readTo` when every payment up to that time is known now, `again` when
// it has to look again soon: a payout or a newer payment had to go first, or a
// page did not stay open. And `newer` when that newer payment waits now.
async function readHistory(serial, work) {
  await wake(serial, work.active);
  return withReader(serial, () => readPayments(serial, work));
}

const newestWaiting = known => known.filter(payment => payment.waiting).sort((a, b) => b.postedAt - a.postedAt);

async function readPayments(serial, work) {
  const { payments, since, active, screenWanted, now } = work;
  // The list of last time can show for a moment before WavePay has the new one.
  const showsNewest = list => {
    const known = payments();
    const [newest] = newestWaiting(known);
    return !newest || Boolean(nextRow(list, { known, waiting: [newest], opened: new Set(), since: Infinity }));
  };
  let page = await openHistory(serial, active, undefined, showsNewest);
  const openedAt = now();
  // Without internet, WavePay can show an old list. That is why its own newest
  // payment counts here, and not the clock.
  const { newest } = page;
  const opened = new Set();
  let wrongRows = 0;
  let extraSwipes = 0;
  let sameLines = 0;
  let readTo;
  let again = false;
  let newer = false;
  while (active()) {
    const known = payments();
    const newestFirst = newestWaiting(known);
    // This list stays as it was. A payment that came in later is on a new one.
    const waiting = newestFirst.filter(({ arrivedAt }) => arrivedAt <= openedAt);
    const onNewList = waiting.length < newestFirst.length;
    newer = onNewList && (!waiting.length || now() - openedAt > LIST_TIME);
    if (newer || screenWanted()) {
      again = !readTo;
      break;
    }
    if (wrongRows >= MAX_WRONG_ROWS) waiting.length = 0;
    const row = nextRow(page, { known, waiting, opened, since });
    if (row) {
      opened.add(row.name);
      await tap(serial, active, row);
      const outcome = await readReceipt(serial, row, known, work);
      if (outcome === 'other') wrongRows += 1;
      if (outcome === 'changed') again = true;
      await back(serial, active);
      page = await openedPage(serial, active, isHistory);
      continue;
    }
    const { list, lines, oldest } = page;
    if (!Number.isFinite(oldest)) break;
    if (oldest < since) {
      if (!again) readTo = newest;
      // A payment that is not on this part of the list is further down, unless
      // its alert has only just come in.
      const furtherDown = ({ postedAt }) => postedAt < oldest + CLOCK_GAP || postedAt < now() - CLOCK_GAP;
      if (extraSwipes === MAX_EXTRA_SWIPES || !waiting.some(furtherDown)) break;
      extraSwipes += 1;
    }
    const [left, top, right, bottom] = list;
    const x = Math.round((left + right) / 2);
    const [from, to] = [0.8, 0.25].map(part => Math.round(top + (bottom - top) * part));
    await press(serial, active, 'swipe', x, from, x, to, 500);
    // The list stops at its end, and also while WavePay loads more of it.
    const hasMoved = moved => JSON.stringify(moved.lines) !== JSON.stringify(lines);
    page = await openedPage(serial, active, isHistory, { usual: hasMoved });
    sameLines = hasMoved(page) ? 0 : sameLines + 1;
    if (sameLines === 2) break;
  }
  if (active()) await back(serial, active);
  return { readTo, again, newer };
}

async function wake(serial, active) {
  if (screenAwake(await adb(['-s', serial, 'shell', 'dumpsys', 'power'])) || !active()) return;
  await adb(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  await delay(SETTLE);
}

// Keeps the screen on, and notices when WavePay needs a person.
async function keepWavePayAwake(serial, active) {
  await wake(serial, active);
  const page = await readPage(serial);
  if (page.kind === 'history' || page.kind === 'details') {
    await back(serial, active);
    return 'Back to WavePay Home';
  }
  if (page.kind !== 'home') throw notReady(page);
  const width = Math.max(...page.items.map(item => item.bounds[2]));
  const height = Math.max(...page.items.map(item => item.bounds[3]));
  const controls = page.items.filter(item => item.clickable).map(item => item.bounds);
  const spot = blankPoint({ width, height, controls });
  if (!spot) return 'Waiting for a clear WavePay screen';
  await tap(serial, active, spot);
  return 'Screen tapped';
}

module.exports = {
  back,
  isPayment,
  keepWavePayAwake,
  middle,
  nextRow,
  openHistory,
  openedPage,
  pageOf,
  parseWaveAlerts,
  paymentDetails,
  press,
  readHistory,
  readPage,
  readsSlowly,
  tap,
  wake,
  waveAlerts,
};
