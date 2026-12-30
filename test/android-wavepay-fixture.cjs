// A pretend WavePay app. Its pages and alerts copy what the real app (2.7.1,
// Android 16) showed on 29 December 2026: the same ids, labels and places.
// Names, numbers and Transaction IDs are made up.
const { randomBytes } = require('node:crypto');
const { crc32, deflateSync } = require('node:zlib');

const PACKAGE = 'mm.com.wavemoney.wavepay';
const SCREEN = [0, 0, 1080, 2340];
const LIST = [0, 483, 1080, 2205];
const DATE_HEIGHT = 157;
const ROW_HEIGHT = 197;
const TILES = {
  'Send Money': [17, 485, 279, 838],
  Topup: [279, 485, 541, 775],
  'Cash In/Out': [541, 485, 802, 838],
  History: [802, 485, 1063, 775],
};
const home = { page: 'home', scroll: 0, listed: [], mistakes: [] };
// For a moment after a press there is no page. Then the real phone still shows the
// old one, and then the new one, which slides to its place. It also fades in, and
// a picture is only complete after that.
const NO_PAGE = 60;
const OLD_PAGE = 150;
const SLIDES = 300;
const FADES_IN = 750;
// Send Money. The keyboard of the phone pushes "Continue" up.
const NUMBER_FIELD = [73, 426, 1007, 494];
const AMOUNT_FIELD = [73, 859, 1007, 969];
const NOTE_BOX = [0, 1177, 1080, 1951];
const CONTINUE = [45, 2033, 1035, 2160];
const CONTINUE_ABOVE_KEYBOARD = [45, 1160, 1035, 1287];
const NOTE_SCROLL = 756;
const ACCOUNT = [45, 1200, 540, 1391];
const AGENT = [540, 1200, 1035, 1391];
const DELETE_KEY = [797, 1320, 1043, 1498];
const DONE_KEY = [797, 1515, 1043, 2083];
const DIGIT_KEYS = Object.fromEntries(
  [...'1234567890'].map((digit, index) => {
    const [left, top] = [3 + 263 * (digit === '0' ? 1 : index % 3), 1314 + 195 * Math.floor(index / 3)];
    return [digit, [left, top, left + 257, top + 189]];
  }),
);
// The page that asks for the PIN lies over the page before it, and Android then
// tells nothing about that one.
const PIN_KEYS = Object.fromEntries(
  [...'1234567890'].map((digit, index) => {
    const [left, top] = [11 + 353 * (digit === '0' ? 1 : index % 3), 1175 + 246 * Math.floor(index / 3)];
    return [digit, [left, top, left + 353, top + 246]];
  }),
);
const GO_HOME = [197, 2032, 1035, 2159];
// Who has a WavePay account, unless a test says something else.
const people = { '09770001234': { name: 'Test Customer', status: 'active' } };

const money = value => Number(value).toLocaleString('en-US', { minimumFractionDigits: 2 });
const escape = text => String(text).replace(/[&<>"'\n]/g, character => `&#${character.charCodeAt(0)};`);

function node(type, [left, top, right, bottom], options = {}, ...children) {
  const { id, text = '', label = '', hint = '', enabled = true } = options;
  const { clickable = false, password = false, app = PACKAGE } = options;
  return `<node index="0" text="${escape(text)}" resource-id="${id ? `${app}:id/${id}` : ''}" class="android.${type}" package="${app}" content-desc="${escape(label)}" hint="${escape(hint)}" checkable="false" checked="false" clickable="${clickable}" enabled="${enabled}" focusable="${clickable}" focused="false" scrollable="false" long-clickable="false" password="${password}" selected="false" bounds="[${left},${top}][${right},${bottom}]">${children.join('')}</node>`;
}

function homePage() {
  const tiles = Object.entries(TILES).map(([text, bounds], index) => {
    const [left, top] = bounds;
    return node(
      'view.ViewGroup',
      bounds,
      { id: `miniAppCore${index + 1}`, clickable: true },
      node('widget.ImageView', [left + 52, top + 23, left + 210, top + 181], { id: 'imgMiniApp' }),
      node('widget.TextView', [left + 52, top + 204, left + 210, top + 267], { id: 'tvMiniApp', text }),
    );
  });
  return node(
    'widget.ScrollView',
    [0, 0, 1080, 2008],
    { id: 'rootView' },
    node('widget.ImageView', [45, 122, 326, 215], { id: 'imgWavePayLogo' }),
    node('widget.Button', [787, 122, 1035, 218], { id: 'viewMyQr', text: 'My QR', clickable: true }),
    node('widget.ImageView', [45, 271, 203, 429], { id: 'imgProfile', clickable: true }),
    node('widget.TextView', [259, 282, 1056, 351], { id: 'tvUserName', text: 'Test Shop' }),
    node('widget.TextView', [350, 360, 591, 456], { id: 'tvAmount', text: '***' }),
    node('widget.ImageView', [670, 377, 738, 445], { id: 'imgEyeHome', clickable: true }),
    ...tiles,
    // An advert, with a character that some programs take for the end of a line.
    node('widget.FrameLayout', [298, 1032, 1041, 1448], { id: 'cardView', label: 'More\u2028data', clickable: true }),
  );
}

const rowLabel = ({ kind = 'Receive Money', name, digits, sign = '+', amount, time }) =>
  `${kind}\n${sign === '+' ? 'from' : 'to'} ${name}(****${digits})\n${sign} ${amount}\n${time}`;

// Dates and rows below each other, cut off at the edges of the list. A date
// stays on top of the list, over its own payments, until the next date comes.
function historyLines({ listed, scroll }) {
  const all = [];
  let end = LIST[1] - scroll;
  const add = (height, line) => {
    all.push({ ...line, top: end, height });
    end += height;
  };
  listed.forEach((payment, index) => {
    if (payment.date !== listed[index - 1]?.date) add(DATE_HEIGHT, { label: payment.date, isDate: true });
    add(ROW_HEIGHT, { label: rowLabel(payment), index });
  });
  all.forEach((line, position) => {
    if (!line.isDate) return;
    const next = all.find(({ isDate }, later) => isDate && later > position)?.top ?? end;
    line.top = Math.max(line.top, Math.min(LIST[1], next - DATE_HEIGHT));
  });
  const lines = all
    .map(line => ({
      ...line,
      bounds: [0, Math.max(line.top, LIST[1]), 1080, Math.min(line.top + line.height, LIST[3])],
    }))
    .filter(({ bounds }) => bounds[3] > bounds[1]);
  return { lines, height: end + scroll - LIST[1] };
}

function flutterPage(...children) {
  return node(
    'view.View',
    SCREEN,
    { clickable: true },
    node('widget.Button', [0, 100, 158, 258], { clickable: true }),
    ...children,
  );
}

function historyPage(wave) {
  const lines = historyLines(wave).lines.map(({ label, bounds, index }) =>
    node(index === undefined ? 'view.View' : 'widget.ImageView', bounds, { label, clickable: index !== undefined }),
  );
  return flutterPage(
    node('view.View', [447, 137, 633, 221], { label: 'History' }),
    node('widget.EditText', [45, 303, 889, 438], { clickable: true }),
    node('widget.ImageView', [934, 319, 1035, 421], { clickable: true }),
    node('widget.ScrollView', LIST, {}, ...lines),
  );
}

function detailsPage({ listed, opened }) {
  const payment = listed[opened];
  const {
    kind = 'Receive Money',
    name,
    digits,
    sign = '+',
    amount,
    date,
    time,
    txCode,
    status = 'SUCCESS',
    note,
    fillsIn,
  } = payment;
  const line = (top, label, options) => node('view.View', [45, top, 1035, top + 104], { label, ...options });
  const minus = sign === '-' ? '-' : '';
  return flutterPage(
    node('view.View', [450, 137, 630, 221], { label: 'Details' }),
    node('widget.Button', [923, 100, 1080, 258], { clickable: true }),
    line(325, `${kind}\nTotal\n${sign} ${payment.shownAmount ?? amount} Ks`),
    ...(status ? [line(657, `Status\n${status}`)] : []),
    line(747, `${sign === '+' ? 'Sender' : 'Receiver'}\n${name} (****${digits})`),
    line(851, `Transaction ID\n${txCode}`, { clickable: true }),
    ...(fillsIn ? [] : [line(963, `Date & Time\n${date} • ${time.padStart(8, '0')}`)]),
    line(1068, `Amount\n${minus}${amount} Ks`),
    line(1172, 'Fees\n0.00 Ks'),
    line(1276, `Total\n${minus}${amount} Ks`),
    ...(note ? [line(1380, `Note\n${note}`)] : []),
  );
}

// What Send Money shows after the number: whose account it is.
const recipientLines = ({ number, person }) => [
  node('view.View', [253, 522, 588, 581], { label: `${person.name}, title\n${person.name}` }),
  node('view.View', [253, 592, 485, 648], { label: `${number.slice(1)}, subtitle\n${number.slice(1)}` }),
  node('widget.ImageView', [588, 522, 784, 578], { label: `${person.status}, acc_status\n${person.status}` }),
];

const sendMoneyPage = ({ send }, enabled, ...children) =>
  node(
    'view.View',
    SCREEN,
    { clickable: true },
    node('view.View', [769, 120, 915, 187], { label: 'balance_text' }),
    node('view.View', [101, 128, 225, 179], { label: 'Balance' }),
    node('view.View', [915, 131, 956, 165], { label: ' ks' }),
    node('view.View', [0, 218, 158, 376], { label: 'back_btn', clickable: true }),
    node('view.View', [158, 259, 478, 335], { label: 'Send Money' }),
    node('view.View', [968, 120, 1035, 187], { label: 'balance_visible', clickable: true }),
    ...children,
    node('widget.Button', continueButton(send), { label: 'continue_btn', enabled }),
  );

const continueButton = ({ focus }) => (focus ? CONTINUE_ABOVE_KEYBOARD : CONTINUE);

const waveKeys = () => [
  ...Object.entries(DIGIT_KEYS).map(([digit, bounds]) =>
    node('view.View', bounds, { label: `${digit}, MerchantKeyItem${digit}\n${digit}` }),
  ),
  ...[DELETE_KEY, DONE_KEY].map(bounds => node('view.View', bounds, { label: 'key_pad_item' })),
];

function numberPage(wave) {
  const { number, shown = number, keys, problem } = wave.send;
  return sendMoneyPage(
    wave,
    /^09\d{7,9}$/.test(number),
    node('widget.EditText', NUMBER_FIELD, { text: shown, hint: 'msisdn_input', clickable: true }),
    node('view.View', [45, 567, 358, 663], { label: 'contact_btn' }),
    node('view.View', [381, 567, 677, 663], { label: 'scan_btn' }),
    ...(problem ? [node('view.View', [73, 505, 1007, 540], { label: problem })] : []),
    node('widget.Button', [45, 814, 1035, 1003], { label: 'recent_list_item_0' }),
    ...(keys ? waveKeys() : []),
  );
}

const canContinue = ({ amount, note, balance }) => Number(amount) > 0 && Number(amount) <= balance && note !== '';

function formPage(wave) {
  const { amount, note, focus, keys, balance } = wave.send;
  const up = focus === 'note' ? NOTE_SCROLL : 0;
  const moved = ([left, top, right, bottom]) => [left, top - up, right, bottom - up];
  const noteLabel = `${note && `${note}, `}note_input\n${note.length}/140`;
  return sendMoneyPage(
    wave,
    canContinue(wave.send),
    node('widget.Button', up ? [0, 398, 1080, 421] : [0, 398, 1080, 1177], { label: 'To\nnext_btn\nAmount' }),
    ...(up
      ? []
      : [
          ...recipientLines(wave.send),
          node('widget.EditText', AMOUNT_FIELD, { text: amount, hint: 'amount_input', clickable: true }),
          ...(Number(amount) > balance
            ? [node('view.View', [73, 975, 500, 1015], { label: 'Insufficient balance' })]
            : []),
        ]),
    node('widget.ImageView', moved(NOTE_BOX), { label: noteLabel }),
    node('widget.Button', moved(ACCOUNT), { label: 'account' }),
    node('widget.Button', moved(AGENT), { label: 'agent' }),
    ...(keys ? waveKeys() : []),
  );
}

function checkPage(wave) {
  const { amount, note, type, fee } = wave.send;
  return sendMoneyPage(
    wave,
    true,
    node('view.View', [45, 398, 1035, 702], { label: 'To' }),
    ...recipientLines(wave.send),
    node('view.View', [45, 747, 1035, 843], { label: `Amount\n${money(amount)}\n ks` }),
    node('view.View', [45, 888, 1035, 961], { label: `Fees\n${money(fee)}\n ks` }),
    node('widget.ImageView', [45, 1006, 1035, 1065], { label: `Type\n${type}` }),
    node('view.View', [45, 1065, 1035, 1169], { label: `Note\n${note}` }),
    node('widget.Button', [45, 1862, 1035, 1988], { label: 'edit_btn' }),
  );
}

const pinPage = () =>
  node(
    'widget.FrameLayout',
    SCREEN,
    { id: 'container' },
    node('view.View', [0, 100, 1080, 2205], { id: 'touch_outside', clickable: true }),
    node('widget.TextView', [401, 582, 678, 668], { id: 'tvEnterPIN', text: 'Enter PIN' }),
    ...[1, 2, 3, 4].map(box =>
      node('widget.FrameLayout', [83 + 152 * box, 737, 235 + 152 * box, 872], { id: `text_pin_digit_${box}` }),
    ),
    node('widget.TextView', [200, 900, 880, 960], { id: 'tvEnterPINDes', text: 'Please enter your PIN to proceed.' }),
    node('widget.TextView', [285, 992, 795, 1093], { id: 'txtForgotPIN', text: 'FORGOT YOUR PIN?', clickable: true }),
    ...Object.entries(PIN_KEYS).map(([digit, bounds]) =>
      node('widget.TextView', bounds, { id: `tvDialPad${digit}`, text: digit, clickable: true }),
    ),
    node('widget.ImageButton', [717, 1913, 1070, 2159], { id: 'btnDelete', clickable: true }),
  );

// The page after the PIN. It has everything twice: the second time for the
// picture that people can share.
function successPage({ send, sent }) {
  const { number, amount, note, type, fee, person } = send;
  const time = options => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Yangon', ...options }).format(sent.time);
  const date = time({ day: 'numeric', month: 'long', year: 'numeric' });
  const clock = time({ hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
  const lines = [
    `Type\n${type}`,
    `Fees\n${money(fee)} Ks`,
    `Amount\n${money(amount)} Ks`,
    `Transaction ID\n${sent.txCode}`,
    `Date & Time\n${date} • ${clock}`,
    `Note\n${note}`,
  ];
  const copy = up => [
    node('widget.ImageView', [45, 145 - up, 1035, 761 - up], { label: `Successful\n${money(amount)}\nKs\nTo` }),
    node('view.View', [253, 860 - up, 588, 919 - up], { label: `${person.name}, title\n${person.name}` }),
    node('view.View', [253, 930 - up, 509, 986 - up], { label: `${number}, subtitle\n${number}` }),
    node('widget.ImageView', [588, 860 - up, 784, 916 - up], {
      label: `${person.status}, acc_status\n${person.status}`,
    }),
    ...lines.map((label, index) =>
      node('view.View', [45, 1079 + 99 * index - up, 1035, 1138 + 99 * index - up], { label }),
    ),
  ];
  return node(
    'view.View',
    SCREEN,
    { clickable: true },
    node('view.View', SCREEN, { label: 'true, transaction_success' }, ...copy(0)),
    node('view.View', SCREEN, {}, ...copy(50)),
    node('view.View', [45, 2031, 174, 2160], { label: 'share_btn', clickable: true }),
    node('view.View', GO_HOME, { label: 'success, go_home_btn' }),
  );
}

const PAGES = {
  home: homePage,
  number: numberPage,
  form: formPage,
  check: checkPage,
  pin: pinPage,
  success: successPage,
  // Nobody has seen how WavePay shows that it did not send the money.
  failed: () => flutterPage(node('view.View', SCREEN, { label: 'false, transaction_success' })),
  history: historyPage,
  details: detailsPage,
  loading: () => flutterPage(),
  'sign-in': () =>
    node(
      'widget.LinearLayout',
      SCREEN,
      {},
      node('widget.EditText', [45, 900, 1035, 1040], { id: 'etPin', password: true, clickable: true }),
      node('widget.Button', [45, 1200, 1035, 1340], { text: 'Continue', clickable: true }),
    ),
  transfer: () =>
    flutterPage(
      node('view.View', [450, 137, 630, 221], { label: 'Send Money' }),
      node('widget.EditText', [45, 500, 1035, 640], { clickable: true }),
      node('widget.Button', [45, 2000, 1035, 2140], { label: 'Next', clickable: true }),
    ),
};

function pageXml(wave) {
  const page = wave.loading > 0 ? (wave.busyOn ?? 'loading') : wave.page;
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node('widget.FrameLayout', SCREEN, {}, PAGES[page](wave))}</hierarchy>`;
}

// What the phone shows at this moment. `down` is how far a new page still is from
// its place. `oldListFor` and `fillsInAfter` are the times until the newest payment
// is on the list and until a payment has all its lines.
function shownNow({ wave = home, before = wave, pressedAt = 0, ...phone }) {
  const { oldPageFor = OLD_PAGE, slidesFor = SLIDES, oldListFor = 0, fillsInAfter = 0 } = phone;
  const time = Date.now() - pressedAt;
  if (time < oldPageFor) return { time, wave: before, down: 0 };
  let { listed } = wave;
  if (wave.page === 'history' && before.page === 'home' && time < oldListFor) listed = listed.slice(1);
  if (wave.page === 'details' && time < fillsInAfter) {
    listed = listed.map(line => ({ ...line, status: '', fillsIn: true }));
  }
  const down = Math.round(ROW_HEIGHT * Math.max(0, 1 - (time - oldPageFor) / slidesFor));
  return { time, wave: { ...wave, listed }, down };
}

// The page as a fast reader sees it.
function movingPageXml(phone) {
  const { time, wave, down } = shownNow(phone);
  if (time < NO_PAGE) return 'none';
  return pageXml(wave).replace(
    /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g,
    (_, left, top, right, bottom) => `bounds="[${left},${Number(top) + down}][${right},${Number(bottom) + down}]"`,
  );
}

// A finger on Send Money, or nothing when it hits something that Bank Monitor
// must not press.
function pressSendMoney(phone, wave, inside) {
  const { page, send } = wave;
  const change = changes => ({ ...wave, send: { ...send, ...changes } });
  const open = (next, changes) => ({
    ...change({ focus: undefined, ...changes }),
    page: next,
    loading: phone.slowPages,
  });
  const field = { number: 'number', form: 'amount' }[page];
  if (send.keys) {
    // The keys lie over the page, also over "Continue".
    const digit = Object.keys(DIGIT_KEYS).find(key => inside(DIGIT_KEYS[key]));
    if (digit) return change({ [field]: send[field] + digit });
    return inside(DONE_KEY) ? change({ keys: false }) : undefined;
  }
  if (page === 'number') {
    if (inside(NUMBER_FIELD)) return change(phone.waveKeysForNumber ? { keys: true } : { focus: 'number' });
    if (!inside(continueButton(send)) || !/^09\d{7,9}$/.test(send.number)) return;
    const person = (phone.people ?? people)[send.number];
    return person ? open('form', { person, keys: true }) : change({ problem: 'This number has no WavePay account.' });
  }
  if (page === 'check') return inside(CONTINUE) ? open(phone.afterCheck ?? 'pin', { pin: '' }) : undefined;
  if (inside(continueButton(send))) return canContinue(send) ? open('check') : undefined;
  if (!send.focus && inside([45, 1416, 1035, 1790])) return change({ focus: 'note' });
}

// The right PIN was typed. WavePay sends the money and then shows that.
function typePin(phone, txCode, at, other) {
  const { number, amount, note, person } = phone.wave.send;
  const sent = { sender: number, name: person.name, at, kind: 'Send Money', sign: '-', note, ...other };
  return {
    wave: { ...phone.wave, page: 'success', sent: { txCode, time: Date.parse(at) } },
    payments: [payment(txCode, Number(amount), sent).row, ...(phone.payments ?? [])],
  };
}

// What a pretend finger changes on the phone. There is no button after the PIN:
// the fourth digit sends it. `pin` is the right one and `sendsAs` the
// Transaction ID of the next payment.
function press(phone, command) {
  const wave = touch(phone, command);
  const { page, send } = wave;
  if (page !== 'pin' || send.pin.length < 4) return { wave };
  if (send.pin !== phone.pin) {
    return { wave: { ...wave, send: { ...send, pin: '', wrongPins: (send.wrongPins ?? 0) + 1 } } };
  }
  if (phone.afterPin) return { wave: { ...wave, page: phone.afterPin } };
  const paid = typePin({ ...phone, wave }, phone.sendsAs, new Date().toISOString());
  return { ...paid, wave: { ...paid.wave, loading: phone.slowPages, busyOn: 'pin' } };
}

// Anything it presses that Bank Monitor must leave alone is written down as a
// mistake.
function touch(phone, command) {
  const wave = phone.wave ?? home;
  const { page, send } = wave;
  const mistake = () => ({ ...wave, mistakes: [...wave.mistakes, `${command} on ${page}`] });
  if (command === 'input keyevent KEYCODE_BACK') {
    if (send?.focus && ['number', 'form'].includes(page)) return { ...wave, send: { ...send, focus: undefined } };
    const next = { details: 'history', history: 'home', number: 'home', form: 'number', check: 'form' }[page];
    return next ? { ...wave, page: next } : mistake();
  }
  const [, action, ...numbers] = command.split(' ');
  if (action === 'text') {
    if (!['number', 'form'].includes(page) || !send.focus) return mistake();
    const typed = numbers.join(' ').replaceAll('%s', ' ');
    return { ...wave, send: { ...send, [send.focus]: send[send.focus] + typed } };
  }
  const [x, y, , endY] = numbers.map(Number);
  if (action === 'swipe') {
    if (page !== 'history') return mistake();
    // At its end, a list that comes in parts starts to load the next one. A swipe
    // after that goes on into it.
    const { later = [] } = wave;
    const isLoaded = wave.nextPartAt <= Date.now();
    const parts = isLoaded ? phone.listParts : 0;
    const listed = [...wave.listed, ...later.slice(0, parts)];
    const most = Math.max(0, historyLines({ ...wave, listed }).height - (LIST[3] - LIST[1]));
    // The real list rolls on for a moment: 1190 pixels for a swipe of 947.
    const scroll = Math.min(most, Math.max(0, wave.scroll + Math.round((y - endY) * 1.257)));
    const startsNow = scroll === most && (isLoaded || !wave.nextPartAt);
    const nextPartAt = startsNow ? Date.now() + (phone.partsAfter ?? 0) : isLoaded ? undefined : wave.nextPartAt;
    return { ...wave, scroll, listed, later: later.slice(parts), nextPartAt };
  }
  if (action !== 'tap') return mistake();
  const inside = ([left, top, right, bottom]) => x >= left && x < right && y >= top && y < bottom;
  if (page === 'home') {
    if (inside(TILES.History)) {
      const { payments = [], listParts = payments.length } = phone;
      const [listed, later] = [payments.slice(0, listParts), payments.slice(listParts)];
      return { ...wave, page: 'history', scroll: 0, listed, later, loading: phone.slowPages };
    }
    if (inside(TILES['Send Money'])) {
      const empty = { number: '', amount: '', note: '', type: 'Account', fee: 0, balance: 1_000_000 };
      return { ...wave, page: 'number', send: { ...empty, ...phone.sendMoney }, loading: phone.slowPages };
    }
    // The empty strip between the logo and "My QR" is the only place to touch.
    return inside([326, 100, 787, 221]) ? wave : mistake();
  }
  if (['number', 'form', 'check'].includes(page)) return pressSendMoney(phone, wave, inside) ?? mistake();
  if (page === 'pin') {
    const digit = Object.keys(PIN_KEYS).find(key => inside(PIN_KEYS[key]));
    return digit ? { ...wave, send: { ...send, pin: send.pin + digit } } : mistake();
  }
  if (page === 'success') return inside(GO_HOME) ? { ...wave, page: 'home' } : mistake();
  if (page !== 'history') return mistake();
  // The finger hits what is there at that moment, also while the page moves.
  const { wave: shown, down } = shownNow(phone);
  const isHit = ({ bounds: [left, top, right, bottom] }) => inside([left, top + down, right, bottom + down]);
  const touched = historyLines(shown).lines.filter(isHit);
  if (!touched.length || touched.some(({ isDate }) => isDate)) return mistake();
  const { txCode } = shown.listed[touched[0].index];
  const opened = wave.listed.findIndex(payment => payment.txCode === txCode);
  return { ...wave, page: 'details', opened, loading: phone.slowPages };
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  size.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
}

// A real PNG that carries the page it shows, so a test can tell which payment
// a saved picture belongs to.
function screenPicture({ wave = home, blankPictures, pressedAt = 0, oldPageFor = OLD_PAGE, fillsInAfter = 0 }) {
  const [width, height] = blankPictures ? [1080, 2340] : [120, 120];
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const line = () => Buffer.concat([Buffer.alloc(1), blankPictures ? Buffer.alloc(width * 3) : randomBytes(width * 3)]);
  const payments = { details: wave.listed?.[wave.opened], success: wave.sent };
  const completeAfter = Math.max(oldPageFor, fillsInAfter) + FADES_IN;
  const early = Date.now() - pressedAt < completeAfter ? ' before it was complete' : '';
  const shown = `${payments[wave.page]?.txCode ?? wave.page}${early}`;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from(`Screen\0${shown}`)),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, line)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function pictureOf(png) {
  const start = png.indexOf('tEXtScreen\0');
  return png.toString('latin1', start + 11, start + 4 + png.readUInt32BE(start - 4));
}

function alertRecord({ id, title, text, channel = 'general', time, hidden, app = PACKAGE }) {
  const words = hidden ? `String [length=${text.length}]` : `String (${text})`;
  return `    NotificationRecord(0x0f3a1b22: pkg=${app} user=UserHandle{0} id=${id} tag=null importance=4 key=0|${app}|${id}|null|10316: Notification(channel=${channel} shortcut=null contentView=null vibrate=null sound=null tick defaults=0 flags=ONLY_ALERT_ONCE|AUTO_CANCEL color=0x00000000 groupKey=Money vis=PRIVATE))
      uid=10316 userId=0
      flags=ONLY_ALERT_ONCE|AUTO_CANCEL
      key=0|${app}|${id}|null|10316
      groupKey=0|${app}|g:Aggregate_NormalNotificationSection
      notification=
            when=${time}/${time}
            tickerText=${hidden ? '...' : `${title}: ${text}`}
            extras={
                android.title=String (${title})
                android.reduced.images=Boolean (true)
                android.subText=null
                android.template=String (android.app.Notification$BigTextStyle)
                android.text=${words}
                android.progress=Integer (0)
                android.bigText=${words}
                android.infoText=null
                pde_noti_id=Integer (${id})
                android.shortCriticalText=null
            }
      publicNotification=
            None
      mRankingTimeMs=${time}(2026-12-29 09:35:05.508+0630)
      mCreationTimeMs=${time}(2026-12-29 09:35:05.533+0630)
      mUpdateTimeMs=${time}(2026-12-29 09:35:05.533+0630)
`;
}

const GROUP = `    NotificationRecord(0x04c1d2e3: pkg=${PACKAGE} user=UserHandle{0} id=0 tag=0|${PACKAGE}|g:Aggregate_NormalNotificationSection importance=4 key=0|${PACKAGE}|0|0|${PACKAGE}|g:Aggregate_NormalNotificationSection|10316: Notification(channel=general))
      flags=AUTO_CANCEL|LOCAL_ONLY|GROUP_SUMMARY|AUTOGROUP_SUMMARY
      notification=
            extras={
                android.reduced.images=Boolean (true)
                android.showWhen=Boolean (true)
            }
      publicNotification=
            None
`;

function alertList(alerts = []) {
  const records = alerts.length ? GROUP + alerts.map(alertRecord).join('') : '';
  return `Current Notification Manager state (filtered to '${PACKAGE}'):\n  Notification List:\n${records}\n  mArchive=Archive (0 notifications)\n`;
}

// One payment as History, its details and its alert show it.
function payment(
  txCode,
  amount,
  { sender = '9770001234', name = 'Test Customer', at = '2026-12-29T09:35:05+06:30', ...other } = {},
) {
  const time = Date.parse(at);
  const part = options => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Yangon', ...options }).format(time);
  const shown = amount.toLocaleString('en-US', { minimumFractionDigits: 2 });
  return {
    row: {
      txCode,
      name,
      digits: sender.slice(-4),
      amount: shown,
      date: part({ day: 'numeric', month: 'short', year: 'numeric' }),
      time: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Yangon', hour: 'numeric', minute: '2-digit' })
        .format(time)
        .replace(/\s/u, ' '),
      ...other,
    },
    alert: {
      id: Number(txCode.slice(-9)),
      title: 'Money Received',
      text: `You have received ${shown} Ks from ${sender}. Transaction ID: ${txCode}`,
      time,
    },
  };
}

module.exports = {
  PACKAGE,
  alertList,
  home,
  movingPageXml,
  node,
  pageXml,
  payment,
  pictureOf,
  press,
  screenPicture,
  typePin,
};
