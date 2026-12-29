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

const escape = text => String(text).replace(/[&<>"'\n]/g, character => `&#${character.charCodeAt(0)};`);

function node(type, [left, top, right, bottom], options = {}, ...children) {
  const { id, text = '', label = '', clickable = false, password = false, app = PACKAGE } = options;
  return `<node index="0" text="${escape(text)}" resource-id="${id ? `${app}:id/${id}` : ''}" class="android.${type}" package="${app}" content-desc="${escape(label)}" checkable="false" checked="false" clickable="${clickable}" enabled="true" focusable="${clickable}" focused="false" scrollable="false" long-clickable="false" password="${password}" selected="false" bounds="[${left},${top}][${right},${bottom}]">${children.join('')}</node>`;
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
    node('widget.FrameLayout', [298, 1032, 1041, 1448], { id: 'cardView', clickable: true }),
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
  } = payment;
  const line = (top, label, options) => node('view.View', [45, top, 1035, top + 104], { label, ...options });
  return flutterPage(
    node('view.View', [450, 137, 630, 221], { label: 'Details' }),
    node('widget.Button', [923, 100, 1080, 258], { clickable: true }),
    line(325, `${kind}\nTotal\n${sign} ${payment.shownAmount ?? amount} Ks`),
    ...(status ? [line(657, `Status\n${status}`)] : []),
    line(747, `${sign === '+' ? 'Sender' : 'Receiver'}\n${name} (****${digits})`),
    line(851, `Transaction ID\n${txCode}`, { clickable: true }),
    line(963, `Date & Time\n${date} • ${time.padStart(8, '0')}`),
    line(1068, `Amount\n${amount} Ks`),
    line(1172, 'Fees\n0.00 Ks'),
    line(1276, `Total\n${amount} Ks`),
    ...(note ? [line(1380, `Note\n${note}`)] : []),
  );
}

const PAGES = {
  home: homePage,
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
  const page = wave.loading > 0 ? 'loading' : wave.page;
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node('widget.FrameLayout', SCREEN, {}, PAGES[page](wave))}</hierarchy>`;
}

// A pretend finger. Anything it presses that Bank Monitor must leave alone is
// written down as a mistake.
function press(phone, command) {
  const wave = phone.wave ?? home;
  const { page } = wave;
  const mistake = () => ({ ...wave, mistakes: [...wave.mistakes, `${command} on ${page}`] });
  if (command === 'input keyevent KEYCODE_BACK') {
    const next = { details: 'history', history: 'home' }[page];
    return next ? { ...wave, page: next } : mistake();
  }
  const [, action, ...numbers] = command.split(' ');
  const [x, y, , endY] = numbers.map(Number);
  if (action === 'swipe') {
    if (page !== 'history') return mistake();
    const most = Math.max(0, historyLines(wave).height - (LIST[3] - LIST[1]));
    // The real list rolls on for a moment: 1190 pixels for a swipe of 947.
    const moved = Math.round((y - endY) * 1.257);
    return { ...wave, scroll: Math.min(most, Math.max(0, wave.scroll + moved)) };
  }
  if (action !== 'tap') return mistake();
  const inside = ([left, top, right, bottom]) => x >= left && x < right && y >= top && y < bottom;
  if (page === 'home') {
    if (inside(TILES.History)) {
      return { ...wave, page: 'history', scroll: 0, listed: phone.payments ?? [], loading: phone.slowPages };
    }
    // The empty strip between the logo and "My QR" is the only place to touch.
    return inside([326, 100, 787, 221]) ? wave : mistake();
  }
  const touched = page === 'history' ? historyLines(wave).lines.filter(({ bounds }) => inside(bounds)) : [];
  if (!touched.length || touched.some(({ isDate }) => isDate)) return mistake();
  return { ...wave, page: 'details', opened: touched[0].index, loading: phone.slowPages };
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
function screenPicture({ wave = home, blankPictures }) {
  const [width, height] = blankPictures ? [1080, 2340] : [120, 120];
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const line = () => Buffer.concat([Buffer.alloc(1), blankPictures ? Buffer.alloc(width * 3) : randomBytes(width * 3)]);
  const shown = wave.page === 'details' ? wave.listed[wave.opened].txCode : wave.page;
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

module.exports = { PACKAGE, alertList, home, node, pageXml, payment, pictureOf, press, screenPicture };
