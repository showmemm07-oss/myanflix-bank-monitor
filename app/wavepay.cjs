const { setTimeout: delay } = require('node:timers/promises');
const { SaxesParser } = require('saxes');
const { RECORD, getExtras } = require('./notifications.cjs');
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
const MAX_WRONG_ROWS = 4;
const MAX_SWIPES = 4;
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
  let unread = 0;
  for (const [index, match] of records.entries()) {
    if (match[2] !== WAVEPAY.packageName) continue;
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
  return { events: [...payments.values()].sort((a, b) => a.postedAt - b.postedAt), unread };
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
    const [, person, money, clock] = label.split('\n');
    const [, sign, amount] = /^([+-]) ?(\d[\d,]*(?:\.\d{1,2})?)$/.exec(money ?? '') ?? [];
    if (!amount || !/^\d{1,2}:\d{2} [AP]M$/i.test(clock ?? '')) continue;
    const [, top, , bottom] = bounds;
    const date = dates.findLast(line => line.bounds[1] <= top);
    const time = Date.parse(date && historyTime(`${date.label} ${clock}`));
    if (time) times.push(time);
    lines.push(label);
    // Two equal payments in one minute look the same. Numbered from the top,
    // each keeps its number when the list moves up.
    const name = `${date?.label} ${label}`;
    equal.set(name, (equal.get(name) ?? 0) + 1);
    // The date stays on top of the list while its payments move under it. A row
    // that it covers, or that is cut off at the edge, is not safe to press.
    const start = date ? date.bounds[3] : list[1];
    if (top < start || bottom > list[3] || bottom - top < 80) continue;
    (sign === '+' ? rows : sent).push({
      name: `${name} ${equal.get(name)}`,
      digits: /\*(\d+)\)$/.exec(person)?.[1],
      amount: kyat(amount),
      time,
      ...middle(bounds),
    });
  }
  return { rows, sent, lines, oldest: Math.min(...times) };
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

async function readPage(serial) {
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
  await delay(SETTLE);
}

const tap = (serial, active, { x, y }) => press(serial, active, 'tap', x, y);
const back = (serial, active) => press(serial, active, 'keyevent', 'KEYCODE_BACK');

const isHome = page => page.kind === 'home';
const isHistory = page => page.kind === 'history' && page.lines.length > 0;
const isPayment = page => page.kind === 'details' && Boolean(page.payment.txCode);

// Reads the screen until the page that was just opened is there. WavePay fills
// in its pages a moment after they open.
async function openedPage(serial, active, isOpen) {
  let page;
  for (let read = 0; read < PAGE_READS && active() && page?.kind !== 'sign-in'; read++) {
    if (read) await delay(SETTLE);
    page = await readPage(serial);
    if (isOpen(page)) return page;
  }
  if (['sign-in', 'other'].includes(page?.kind)) throw notReady(page);
  throw new ReceiptScreenError('Waiting for WavePay to load');
}

// Always goes in from Home. A list that was left open does not show payments
// that came in later.
async function openHistory(serial, active, page) {
  page ??= await readPage(serial);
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
  return openedPage(serial, active, isHistory);
}

// The row most likely to be one of these payments. Its own page decides.
function nextRow(rows, payments, opened) {
  let best;
  for (const payment of payments) {
    for (const row of rows) {
      if (opened.has(row.name) || row.amount !== payment.amount) continue;
      if (row.digits && payment.sender && !payment.sender.endsWith(row.digits)) continue;
      const gap = row.time ? Math.abs(payment.postedAt - row.time) : DAY;
      if (gap <= DAY && (!best || gap < best.gap)) best = { ...row, gap };
    }
  }
  return best;
}

// Reads the page of the payment that was just opened. A page only counts when
// it shows the full Transaction ID from an alert. Returns false when it turns
// out to be another payment.
async function readReceipt(serial, payments, { active, save, refuse }) {
  const { payment } = await openedPage(serial, active, isPayment);
  const { txCode, status, amount } = payment;
  const expected = payments.find(item => item.txCode === txCode);
  if (!expected) return false;
  if ((status && !/^success(?:ful)?$/i.test(status)) || (amount !== undefined && amount !== expected.amount)) {
    refuse(txCode, `WavePay shows other details for this payment. Status: ${status ?? 'not shown'}.`);
    return true;
  }
  // WavePay may change this page one day. What cannot be checked gets no
  // picture, so that a person looks at it.
  if (!status || !amount || !payment.occurredAt) {
    save(payment);
    return true;
  }
  const png = await screenshot(serial);
  // The picture counts only when the same payment is still on the screen.
  const after = await readPage(serial);
  if (isPayment(after) && after.payment.txCode === txCode) save(payment, png);
  return true;
}

// Finds waiting payments in History and hands over the details and a picture
// of each. `waiting` lists them as { txCode, amount, sender, postedAt }.
async function readReceipts(serial, work) {
  const { waiting, active, now } = work;
  await wake(serial, active);
  let page = await openHistory(serial, active);
  const opened = new Set();
  let wrongRows = 0;
  let swipes = 0;
  while (active()) {
    const payments = waiting();
    const row = wrongRows < MAX_WRONG_ROWS && nextRow(page.rows, payments, opened);
    if (row) {
      opened.add(row.name);
      await tap(serial, active, row);
      if (!(await readReceipt(serial, payments, work))) wrongRows += 1;
      await back(serial, active);
      page = await openedPage(serial, active, isHistory);
      continue;
    }
    // A payment that is not on this part of the list is further down, unless
    // its alert has only just come in.
    const { list, lines, oldest } = page;
    const furtherDown = ({ postedAt }) => postedAt < oldest + CLOCK_GAP || postedAt < now() - CLOCK_GAP;
    if (wrongRows === MAX_WRONG_ROWS || swipes === MAX_SWIPES || !payments.some(furtherDown)) break;
    const [left, top, right, bottom] = list;
    const x = Math.round((left + right) / 2);
    const [from, to] = [0.8, 0.25].map(part => Math.round(top + (bottom - top) * part));
    swipes += 1;
    await press(serial, active, 'swipe', x, from, x, to, 500);
    page = await openedPage(serial, active, isHistory);
    if (page.lines.join() === lines.join()) break;
  }
  if (active()) await back(serial, active);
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
  readPage,
  readReceipts,
  tap,
  wake,
  waveAlerts,
};
