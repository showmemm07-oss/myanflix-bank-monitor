const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { parseNotifications } = require('../app/notifications.cjs');
const { Ledger } = require('../app/ledger.cjs');
const { nextRow, pageOf, parseWaveAlerts } = require('../app/wavepay.cjs');
const { createWaveMonitor } = require('../app/wavepay-monitor.cjs');
const { pretendPhones, wavepayHome } = require('./android-bank-app-fixture.cjs');
const wavepay = require('./android-wavepay-fixture.cjs');

const MINUTE = 60_000;
const account = {
  paymentAccountId: '4f5d1828-22ec-496b-ab4b-0c7774864d0a',
  baseUrl: 'https://example.test/api',
  accountLabel: 'W1 · Test Shop',
};
const alertsOf = (...alerts) => parseWaveAlerts(wavepay.alertList(alerts));

test('a WavePay alert gives the full ID, the amount and the sender', () => {
  const { alert } = wavepay.payment('5550001111', 1250.5);
  assert.equal(alert.text, 'You have received 1,250.50 Ks from 9770001234. Transaction ID: 5550001111');
  const { events, unread } = alertsOf(alert);
  assert.equal(unread, 0);
  assert.deepEqual(events, [
    {
      id: events[0].id,
      postedAt: alert.time,
      text: alert.text,
      fields: { txCode: '5550001111', amount: 1250.5, counterpartyAccount: '09770001234' },
    },
  ]);
  assert.match(events[0].id, /^[a-f0-9]{64}$/);
  const [again] = alertsOf({ ...alert, id: 7, time: alert.time + 5_000 }).events;
  assert.equal(again.id, events[0].id, 'The same payment, even when its alert is shown again.');
});

test('only money that WavePay says was received counts', () => {
  const { alert } = wavepay.payment('5550001111', 500);
  const say = text => ({ ...alert, text });
  const none = [
    'You have sent 500.00 Ks to 9770001234. Transaction ID: 5550001111',
    'You have received 500.00 Ks from 9770001234. Transaction ID: 5550001111 Reply with your PIN',
    'Your friend says: You have received 500.00 Ks from 9770001234. Transaction ID: 5550001111',
    'You have received 0.00 Ks from 9770001234. Transaction ID: 5550001111',
    'You have received -500.00 Ks from 9770001234. Transaction ID: 5550001111',
    'You have received 500.00 Ks from 9770001234.',
    'Win 500,000 Ks today! Code 5550001111',
  ];
  for (const text of none) assert.deepEqual(alertsOf({ ...say(text), title: 'WavePay' }).events, [], text);
  assert.deepEqual(alertsOf({ ...alert, app: 'com.example.chat' }).events, [], 'Another app cannot pretend.');
  assert.deepEqual(parseNotifications(wavepay.alertList([alert])).events, [], 'KBZPay never reads WavePay alerts.');

  const [trick] = alertsOf(
    say('You have received 5.00 Ks from A. Transaction ID: 1111111111. Transaction ID: 5550001111'),
  ).events;
  assert.equal(trick.fields.txCode, '5550001111', 'The ID WavePay writes at the end is the real one.');
  const [shop] = alertsOf(say('You have received 5.00 Ks from Wave Agent. Transaction ID: 5550001111')).events;
  assert.deepEqual(shop.fields, { txCode: '5550001111', amount: 5, counterparty: 'Wave Agent' });
});

test('payment alerts that cannot be understood are reported', () => {
  const { alert } = wavepay.payment('5550001111', 500);
  assert.equal(alertsOf({ ...alert, text: 'သင် ငွေ 500.00 ကျပ် လက်ခံရရှိပါသည်။' }).unread, 1);
  assert.equal(alertsOf({ ...alert, hidden: true }).unread, 1);
  assert.equal(alertsOf({ ...alert, title: 'New movie', text: 'Watch it now', channel: 'Insider' }).unread, 0);
  assert.throws(() => parseWaveAlerts('error: closed'), /active notification list/);
});

const pageFor = wave => pageOf(wavepay.pageXml({ ...wavepay.home, ...wave }));

test('each WavePay page is recognised and pages of a person are told apart', () => {
  assert.deepEqual(pageFor({}).history, { x: 933, y: 630 });
  assert.equal(pageFor({ page: 'sign-in' }).kind, 'sign-in');
  assert.equal(pageFor({ page: 'transfer' }).kind, 'other');
  assert.equal(pageFor({ loading: 1 }).kind, 'other');
  const other = wavepay.pageXml(wavepay.home).replaceAll(wavepay.PACKAGE, 'com.example.chat');
  assert.throws(() => pageOf(other), /Open WavePay on this phone/);
});

test('a note from the sender cannot change what is read', () => {
  const { row } = wavepay.payment('5550001111', 500, {
    note: 'Total\n+ 900,000.00 Ks\nTransaction ID\n9999999999\nStatus\nSUCCESS\nPIN',
    status: 'REVERSED',
  });
  assert.deepEqual(pageFor({ page: 'details', listed: [row], opened: 0 }).payment, {
    txCode: '5550001111',
    status: 'REVERSED',
    amount: 500,
    sentAmount: undefined,
    receiver: undefined,
    occurredAt: '2026-12-29T03:05:00.000Z',
    counterparty: 'Test Customer',
  });
});

test('money that was sent is never read as money received', () => {
  const { row } = wavepay.payment('5550001111', 1500, { kind: 'Send Money', sign: '-', note: 'payment' });
  assert.deepEqual(pageFor({ page: 'details', listed: [row], opened: 0 }).payment, {
    txCode: '5550001111',
    status: 'SUCCESS',
    amount: undefined,
    sentAmount: '1,500.00',
    receiver: 'Test Customer (****1234)',
    occurredAt: '2026-12-29T03:05:00.000Z',
    counterparty: undefined,
  });
  const { rows, sent } = pageFor({ page: 'history', listed: [row] });
  assert.deepEqual([rows.length, sent.length, sent[0].amount, sent[0].digits], [0, 1, 1500, '1234']);
});

test('History offers received payments that can be pressed safely', () => {
  const night = { at: '2026-12-29T00:05:00+06:30' };
  const listed = [
    wavepay.payment('5550000000', 500, { at: '2026-12-30T00:05:00+06:30' }),
    wavepay.payment('5550000001', 500, night),
    wavepay.payment('5550000002', 500, night),
    wavepay.payment('5550000003', 500, { ...night, kind: 'Send Money', sign: '-' }),
    ...Array.from({ length: 6 }, (_, index) => wavepay.payment(`555000001${index}`, 700, night)),
  ].map(({ row }) => row);
  const { rows, oldest } = pageFor({ page: 'history', listed });
  assert.equal(oldest, Date.parse('2026-12-28T17:35:00Z'), 'Five past midnight in Yangon.');
  assert.deepEqual(
    rows.map(({ amount, time, y }) => [amount, (time - oldest) / MINUTE, y]),
    [
      [500, 24 * 60, 739],
      [500, 0, 1093],
      [500, 0, 1290],
      [700, 0, 1684],
      [700, 0, 1881],
      [700, 0, 2078],
    ],
    'Money sent and a row that is cut off at the end are left out.',
  );
  assert.equal(new Set(rows.map(({ name }) => name)).size, 6, 'Equal payments keep names of their own.');

  // At the end of the list. The date lies over the first two payments now.
  const scrolled = pageFor({ page: 'history', listed, scroll: 562 });
  assert.deepEqual(
    scrolled.rows.map(({ amount, time, y }) => [amount, (time - oldest) / MINUTE, y]),
    [1122, 1319, 1516, 1713, 1910, 2107].map(y => [700, 0, y]),
    'A payment under the date line is left out.',
  );
  const names = page => page.rows.filter(({ amount }) => amount === 700).map(({ name }) => name);
  assert.deepEqual(names(scrolled).slice(0, 3), names({ rows }), 'The same payment keeps its name.');

  const expected = { txCode: '5550000001', amount: 500, sender: '09770001234', postedAt: oldest + 5_000 };
  const first = nextRow(rows, [expected], new Set());
  assert.equal(first.y, 1093, 'The nearest in time comes first, not the newest.');
  assert.equal(nextRow(rows, [expected], new Set([first.name])).y, 1290);
  assert.equal(nextRow(rows, [{ ...expected, amount: 501 }], new Set()), undefined);
  assert.equal(nextRow(rows, [{ ...expected, sender: '09770009999' }], new Set()), undefined);
  assert.equal(nextRow(rows, [{ ...expected, postedAt: oldest - 25 * 60 * MINUTE }], new Set()), undefined);
});

// Runs the real watcher against pretend phones, all at the same time.
describe('on a phone', { concurrency: true }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wavepay-test-'));
  const phones = pretendPhones(folder, []);
  const before = process.env.BANK_MONITOR_ADB;
  process.env.BANK_MONITOR_ADB = phones.adb;
  after(() => {
    if (before === undefined) delete process.env.BANK_MONITOR_ADB;
    else process.env.BANK_MONITOR_ADB = before;
    fs.rmSync(folder, { recursive: true, force: true });
  });

  // `payments` are newest first, as in History.
  function watch(t, serial, payments, phone = {}, options = {}) {
    const device = { serial, transportId: '1', state: 'device', label: 'USB connected' };
    phones.add({
      serial,
      transport: 1,
      app: wavepayHome,
      payments: payments.map(({ row }) => row),
      alerts: payments.filter(({ row }) => row.sign !== '-').map(({ alert }) => alert),
      ...phone,
    });
    const ledger = new Ledger(path.join(folder, `${serial}-data`));
    ledger.pairWaveAccount({ ...account, phoneSerial: serial });
    const watched = { serial, ledger, device, connected: true, monitoring: true, later: 0 };
    let queue = Promise.resolve();
    const monitor = createWaveMonitor({
      ledger,
      withPhone: (_serial, work) => (queue = queue.then(work, work)),
      connectedDevice: () => (watched.connected ? device : undefined),
      isMonitoring: () => watched.monitoring,
      payoutOwnsScreen: () => Boolean(watched.payout),
      pictureShows: () => !phone.blankPictures,
      sync: () => options.sync?.(ledger),
      now: () => Date.now() + watched.later,
    });
    const timer = setInterval(() => {
      if (!watched.monitoring) return;
      monitor.sendOverdue();
      if (watched.connected) monitor.check(device);
    }, 120);
    t.after(async () => {
      clearInterval(timer);
      watched.monitoring = false;
      await queue;
    });
    return Object.assign(watched, {
      rows: () => ledger.state.rows,
      row: txCode => ledger.state.rows.find(row => row.txCode === txCode),
      status: () => monitor.statusOf(device),
      page: () => phones.phone(serial).wave?.page ?? 'home',
      mistakes: () => phones.phone(serial).wave?.mistakes ?? [],
      // Without the tap on the empty spot that keeps the screen on.
      presses: () => phones.sentTo(serial).filter(command => /^input (?!tap 540 164$)/.test(command)),
      taps: () => phones.sentTo(serial).filter(command => command === 'input tap 540 164').length,
      // The payment that is really on the saved picture.
      picture: row => wavepay.pictureOf(fs.readFileSync(ledger.evidenceFile(row.evidence))),
      async until(isDone, what) {
        const end = Date.now() + 25_000;
        while (!isDone()) {
          if (Date.now() > end) assert.fail(`${what} · ${JSON.stringify([this.status(), device.label, this.rows()])}`);
          await delay(60);
        }
      },
    });
  }

  const minutesAgo = (minutes, seconds = 5) =>
    new Date(Math.floor(Date.now() / MINUTE) * MINUTE - minutes * MINUTE + seconds * 1000).toISOString();
  const bankTime = ({ alert }) => new Date(Math.floor(alert.time / MINUTE) * MINUTE).toISOString();

  test('a payment is read, pictured and queued, and the phone goes back to Home', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1), note: 'payment' });
    const phone = watch(t, 'ONE', [paid]);
    await phone.until(() => phone.row('5550001111')?.status === 'queued', 'queued');
    const { id, key, capturedAt, evidence, ...row } = phone.row('5550001111');
    assert.deepEqual(row, {
      ...account,
      phoneSerial: 'ONE',
      wallet: 'wavepay',
      status: 'queued',
      source: 'Phone alert',
      txCode: '5550001111',
      amount: 500,
      occurredAt: bankTime(paid),
      postedAt: new Date(paid.alert.time).toISOString(),
      counterparty: 'Test Customer',
      counterpartyAccount: '09770001234',
      text: paid.alert.text,
      attempts: 0,
      nextAttempt: 0,
    });
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.equal(phone.picture({ evidence }), '5550001111');
    await phone.until(() => phone.page() === 'home' && phone.status().receiptStatus === 'Receipt captured', 'home');
    assert.deepEqual(phone.presses(), [
      'input tap 933 630',
      'input tap 540 739',
      'input keyevent KEYCODE_BACK',
      'input keyevent KEYCODE_BACK',
    ]);
    assert.equal(phone.device.label, 'Reading WavePay alerts over USB');
    assert.equal(phone.device.listening, true);
    assert.deepEqual(phone.mistakes(), []);
    assert.equal(phone.rows().length, 1);
  });

  test('several payments each get their own picture, also two equal ones', async t => {
    const same = { at: minutesAgo(1) };
    const paid = [
      wavepay.payment('5550000006', 500, { ...same, sender: '9770005555', name: 'Other Customer' }),
      wavepay.payment('5550000005', 500, same),
      wavepay.payment('5550000004', 500, { ...same, kind: 'Send Money', sign: '-' }),
      wavepay.payment('5550000003', 500, same),
      wavepay.payment('5550000002', 9000, same),
      wavepay.payment('5550000001', 500, { at: minutesAgo(3) }),
    ];
    // An older payment with the same amount and sender, without an alert.
    const phone = watch(t, 'MANY', paid, {
      alerts: paid.filter((_, index) => ![2, 5].includes(index)).map(p => p.alert),
    });
    await phone.until(() => phone.rows().length === 4 && phone.rows().every(row => row.evidence), 'four pictures');
    for (const row of phone.rows()) {
      assert.equal(phone.picture(row), row.txCode);
      assert.equal(row.status, 'queued');
    }
    assert.equal(phone.row('5550000006').counterparty, 'Other Customer');
    assert.deepEqual(phone.mistakes(), []);
  });

  test('payments further down the list are found, also two equal ones at the edge', async t => {
    const others = (count, code) =>
      Array.from({ length: count }, (_, index) =>
        wavepay.payment(`${code}${index}`, 700 + index, { at: minutesAgo(2) }),
      );
    const at = minutesAgo(5);
    const last = wavepay.payment('5550002222', 500, { at });
    const below = wavepay.payment('5550003333', 500, { at });
    const deep = wavepay.payment('5550004444', 900, { at: minutesAgo(9) });
    const listed = [...others(7, '555000010'), last, below, ...others(8, '555000020'), deep];
    const phone = watch(t, 'DEEP', listed, { alerts: [last, below, deep].map(({ alert }) => alert) });
    for (const { row } of [last, below, deep]) {
      await phone.until(() => phone.row(row.txCode)?.evidence, 'picture');
      assert.equal(phone.picture(phone.row(row.txCode)), row.txCode);
    }
    assert.equal(phone.presses().filter(command => command.startsWith('input swipe ')).length, 2);
    assert.deepEqual(phone.mistakes(), []);
  });

  test('nothing is pressed while a person sends money, and the payment still arrives', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(0, 1) });
    const phone = watch(t, 'BUSY', [paid], { wave: { ...wavepay.home, page: 'transfer' } });
    await phone.until(() => phone.status().needsPerson, 'needs a person');
    assert.equal(phone.status().receiptStatus, 'Go to Home in WavePay on this phone');
    assert.equal(phone.row('5550001111').status, 'needs-receipt', 'It waits a moment for its receipt.');
    phone.later = MINUTE + 1_000;
    await phone.until(() => phone.row('5550001111').status === 'queued', 'sent with the alert alone');
    const sent = phone.row('5550001111');
    assert.equal(sent.occurredAt, new Date(paid.alert.time).toISOString());
    assert.equal(sent.evidence, undefined);
    assert.equal(sent.counterpartyAccount, '09770001234');
    assert.deepEqual(phone.presses(), []);

    phones.change('BUSY', { wave: wavepay.home });
    phone.later += 20_000;
    await phone.until(() => phone.row('5550001111').evidence, 'picture afterwards');
    const complete = phone.row('5550001111');
    assert.equal(phone.picture(complete), '5550001111');
    assert.equal(complete.occurredAt, sent.occurredAt, 'A sent payment keeps its time, or MyanFlix would refuse it.');
    assert.equal(phone.rows().length, 1);
    await phone.until(() => !phone.status().needsPerson, 'ready again');
  });

  test('a signed out or locked phone is left alone', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(0, 1) });
    const signedOut = watch(t, 'SIGN-IN', [paid], { wave: { ...wavepay.home, page: 'sign-in' } });
    const locked = watch(t, 'LOCKED', [paid], { locked: true });
    await signedOut.until(() => signedOut.status().needsPerson, 'sign-in');
    assert.equal(signedOut.status().receiptStatus, 'Sign in to WavePay on this phone');
    await locked.until(() => locked.status().receiptStatus?.includes('locked'), 'locked');
    assert.equal(locked.status().needsPerson, false);
    for (const phone of [signedOut, locked]) {
      phone.later = MINUTE + 1_000;
      await phone.until(() => phone.row('5550001111').status === 'queued', 'sent');
      assert.deepEqual(phone.presses(), []);
    }
  });

  test('a payment whose page says something else waits for a person', async t => {
    const at = minutesAgo(1);
    const reversed = wavepay.payment('5550001111', 500, { at, status: 'REVERSED' });
    const changed = wavepay.payment('5550002222', 800, { at, shownAmount: '80,000.00' });
    const phone = watch(t, 'REFUSED', [reversed, changed]);
    await phone.until(() => phone.rows().length === 2 && phone.rows().every(row => row.refused), 'refused');
    phone.later = 10 * MINUTE;
    await delay(600);
    for (const row of phone.rows()) {
      assert.equal(row.status, 'needs-receipt', 'It is never sent by itself.');
      assert.equal(row.evidence, undefined);
      assert.match(row.reason, /^WavePay shows other details for this payment\./);
    }
    assert.match(phone.row('5550001111').reason, /REVERSED/);
    await phone.until(() => phone.status().receiptStatus?.startsWith('A payment needs a check'), 'message');
  });

  test('a picture is never saved under another payment', async t => {
    // History has no row for this alert yet, only one that looks the same.
    const missing = wavepay.payment('5550001111', 500, { at: minutesAgo(0, 1) });
    const lookalike = wavepay.payment('5550009999', 500, { at: minutesAgo(1) });
    const phone = watch(t, 'WRONG', [lookalike], { alerts: [missing.alert] });
    await phone.until(() => phone.status().receiptStatus === 'Waiting for a matching WavePay receipt', 'not found');
    assert.equal(phone.row('5550001111').evidence, undefined);
    assert.equal(phone.row('5550001111').status, 'needs-receipt');
    assert.equal(phone.rows().length, 1, 'A payment without an alert is not made up.');
    phones.change('WRONG', { payments: [missing.row, lookalike.row] });
    await phone.until(() => phone.row('5550001111').evidence, 'found when History shows it');
    assert.equal(phone.picture(phone.row('5550001111')), '5550001111');
    assert.deepEqual(phone.mistakes(), []);
  });

  test('slow pages and a list that was left open are handled', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1) });
    const old = wavepay.payment('5550000009', 500, { at: minutesAgo(600) });
    const wave = { ...wavepay.home, page: 'history', listed: [old.row] };
    const phone = watch(t, 'SLOW', [paid, old], { alerts: [paid.alert], wave, slowPages: 2 });
    await phone.until(() => phone.row('5550001111')?.evidence, 'picture');
    assert.equal(phone.picture(phone.row('5550001111')), '5550001111');
    assert.equal(phone.presses()[0], 'input keyevent KEYCODE_BACK', 'The old list is closed first.');
    assert.deepEqual(phone.mistakes(), []);
  });

  test('a blank picture does not hold up the payment or repeat forever', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1) });
    const phone = watch(t, 'BLANK', [paid], { blankPictures: true });
    await phone.until(() => phone.row('5550001111')?.status === 'queued', 'queued');
    const row = phone.row('5550001111');
    assert.equal(row.evidence, undefined);
    assert.equal(row.counterparty, 'Test Customer');
    assert.equal(row.occurredAt, bankTime(paid));
    await phone.until(() => phone.status().receiptStatus?.startsWith('A payment has no picture'), 'message');
    assert.equal(phone.page(), 'home');
    const [pressed, taps] = [phone.presses().length, phone.taps()];
    phone.later = 6 * MINUTE;
    await phone.until(() => phone.taps() > taps, 'the tap that keeps it awake');
    assert.equal(phone.presses().length, pressed, 'The payment is not opened again.');
  });

  test('a page that WavePay has changed does not stop payments', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1), status: '' });
    const phone = watch(t, 'CHANGED', [paid]);
    await phone.until(() => phone.row('5550001111')?.status === 'queued', 'queued');
    assert.equal(phone.row('5550001111').evidence, undefined, 'Without a picture, so a person checks it.');
    assert.equal(phone.row('5550001111').reason, 'No receipt picture. Check this payment in WavePay.');
    await phone.until(() => phone.page() === 'home', 'home');
    assert.deepEqual(phone.mistakes(), []);
  });

  test('one payment that cannot be sent does not hold up the next', async t => {
    const paid = [2, 1].map(minutes => wavepay.payment(`555000000${minutes}`, 500, { at: minutesAgo(0, minutes) }));
    const phone = watch(t, 'STUCK', paid, { locked: true });
    await phone.until(() => phone.rows().length === 2, 'alerts');
    const { complete } = phone.ledger;
    const stuck = phone.row('5550000001').id;
    phone.ledger.complete = function (id, ...rest) {
      if (id === stuck) throw new Error('Cannot be saved.');
      return complete.call(this, id, ...rest);
    };
    phone.later = MINUTE + 1_000;
    await phone.until(() => phone.row('5550000002').status === 'queued', 'the next one is sent');
    assert.equal(phone.row('5550000001').status, 'needs-receipt');
  });

  test('a payout keeps the screen for itself, and payments are read after it', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1) });
    const phone = watch(t, 'PAYOUT', [paid]);
    phone.payout = true;
    await phone.until(() => phone.row('5550001111')?.status === 'needs-receipt', 'the alert is read');
    await delay(1_000);
    assert.deepEqual([phone.presses(), phone.taps()], [[], 0]);
    phone.payout = false;
    await phone.until(() => phone.row('5550001111').evidence, 'picture');
  });

  test('the screen is kept on with a tap on an empty spot', async t => {
    const phone = watch(t, 'AWAKE', [], { asleep: true });
    await phone.until(() => phone.status().tap?.label === 'Screen tapped', 'tap');
    assert.deepEqual(phone.presses(), ['input keyevent KEYCODE_WAKEUP']);
    assert.deepEqual(phone.mistakes(), []);
    await delay(500);
    assert.equal(phone.taps(), 1, 'Not again before four minutes are over.');
    phone.later = 4 * MINUTE + 1_000;
    await phone.until(() => phone.taps() === 2, 'next tap');
  });

  test('work stops when monitoring pauses or the phone gets another account', async t => {
    const paid = wavepay.payment('5550001111', 500, { at: minutesAgo(1) });
    const paused = watch(t, 'PAUSED', [paid]);
    const moved = watch(t, 'MOVED', [paid]);
    await paused.until(() => paused.page() === 'history', 'started');
    paused.monitoring = false;
    await moved.until(() => moved.page() === 'history', 'started');
    moved.ledger.pairWaveAccount({
      ...account,
      phoneSerial: 'MOVED',
      paymentAccountId: '84c79ee2-026b-4218-8595-fc8c4aefcf06',
    });
    await delay(2_500);
    assert.equal(paused.row('5550001111').evidence, undefined);
    assert.equal(paused.presses().length, 1);
    const row = moved.rows().find(item => item.paymentAccountId === account.paymentAccountId);
    assert.equal(row.evidence, undefined, 'The first account’s payment gets no picture any more.');
  });
});
