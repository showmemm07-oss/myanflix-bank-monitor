const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, test } = require('node:test');
const { captureReceipt, dismissReceipt, stage } = require('../app/wavepay-payout.cjs');
const { pretendPhones, wavepayHome } = require('./android-bank-app-fixture.cjs');
const wavepay = require('./android-wavepay-fixture.cjs');

const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;
const request = {
  id: 'attempt-1',
  phoneNumber: '09770001234',
  recipientName: 'Test Customer',
  amount: '500.00',
  notes: 'Payment 12',
};
const NOT_ON_HOME = 'Unlock the phone, open WavePay on Home, and prepare this payout again.';
const CONTINUE = 'input tap 540 2097';
const GO_HOME = 'input tap 616 2096';
// A made-up PIN, and the places of its four digits on the PIN page.
const PIN = '2580';
const PIN_TAPS = ['541 1298', '541 1544', '541 1790', '541 2036'].map(place => `input tap ${place}`);

// Every test has a pretend phone of its own, and all of them run at once.
describe('a WavePay payout', { concurrency: true }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wavepay-payout-test-'));
  const phones = pretendPhones(folder, []);
  const before = process.env.BANK_MONITOR_ADB;
  process.env.BANK_MONITOR_ADB = phones.adb;
  after(() => {
    if (before === undefined) delete process.env.BANK_MONITOR_ADB;
    else process.env.BANK_MONITOR_ADB = before;
    const quick = serials.filter(serial => phones.sentTo(serial).some(command => command.endsWith('.PageReader')));
    fs.rmSync(folder, { recursive: true, force: true });
    assert.deepEqual(quick, [], 'Payouts keep to Android’s own reader, which waits longer.');
  });
  const serials = [];

  function phoneOf(serial, state) {
    serials.push(serial);
    phones.add({ serial, transport: 1, app: wavepayHome, ...state });
    const phone = {
      permissions: 0,
      wave: () => phones.phone(serial).wave ?? wavepay.home,
      change: changes => phones.change(serial, changes),
      presses: () => phones.sentTo(serial).filter(command => command.startsWith('input ')),
      // `asked` runs while the server is asked for permission to confirm.
      prepare: (changes, { active = () => true, asked, pin } = {}) => {
        const authorize = async () => {
          phone.permissions += 1;
          assert.equal(phone.wave().page, 'check', 'Only the last page before the PIN asks for permission.');
          await asked?.();
        };
        return stage(serial, '1', { ...request, ...changes }, active, authorize, pin && (async () => pin));
      },
      // A PIN that is saved in Bank Monitor. `steps` tells what became of it.
      savedPin: (digits, forget = () => true) => {
        const steps = [];
        return {
          steps,
          digits,
          forget: () => {
            assert.equal(phone.wave().send.pin, '', 'It is forgotten before the first digit is typed.');
            steps.push('forgotten');
            return forget();
          },
          restore: () => steps.push('restored'),
        };
      },
      typed: () => phone.presses().slice(phone.presses().indexOf(CONTINUE) + 1),
      typePin: (txCode, at = Date.now(), other) =>
        phone.change(wavepay.typePin(phones.phone(serial), txCode, new Date(at).toISOString(), other)),
      goHome: () => phone.change({ wave: { ...phone.wave(), page: 'home' } }),
      receipt: (payout, now) => captureReceipt(serial, payout, () => true, WINDOW, now),
      dismiss: payout => dismissReceipt(serial, '1', payout, () => true),
    };
    return phone;
  }

  const payoutNow = (at = Date.now(), other) => ({ ...request, startedAt: at, readyAt: at, ...other });
  const sentPayment = (txCode, at, other) =>
    wavepay.payment(txCode, 500, { at: new Date(at).toISOString(), kind: 'Send Money', sign: '-', ...other }).row;

  test('is filled in, checked, and left at the PIN for a person', async () => {
    const phone = phoneOf('GOOD', { asleep: true });
    const upToCheck = [
      'input keyevent KEYCODE_WAKEUP',
      'input tap 148 662',
      'input tap 540 460',
      'input text 09770001234',
      'input tap 540 1224',
      ...['395 1604', '395 1994', '395 1994'].map(key => `input tap ${key}`),
      'input tap 920 1799',
      'input tap 540 1496',
      'input text Payment%s12',
      'input tap 540 1224',
    ];
    const result = await phone.prepare({}, { asked: () => assert.deepEqual(phone.presses(), upToCheck) });
    assert.deepEqual(result, { pinPromptVisible: true });
    assert.equal(phone.permissions, 1);
    assert.deepEqual(phone.presses(), [...upToCheck, CONTINUE]);
    assert.equal(phone.wave().page, 'pin');

    const payout = payoutNow();
    assert.deepEqual(await phone.receipt(payout), { pinPromptVisible: true });
    phone.typePin('5550001111');
    await savesReceipt(phone, payout);
    assert.deepEqual(phone.typed(), [GO_HOME], 'The receipt comes from the page after the PIN.');
  });

  // Takes the receipt of a payout, and leaves WavePay on Home.
  async function savesReceipt(phone, payout) {
    const { png, ...receipt } = await phone.receipt(payout);
    // WavePay shows the minute only, and that can begin before the payout did.
    const minute = Math.floor(phone.wave().sent.time / MINUTE) * MINUTE;
    assert.deepEqual(receipt, {
      txCode: '5550001111',
      amount: 500,
      occurredAt: new Date(Math.max(minute, payout.readyAt)).toJSON(),
    });
    assert.equal(wavepay.pictureOf(png), '5550001111', 'The picture shows this payment.');
    assert.ok(await phone.dismiss({ ...payout, txCode: '5550001111' }));
    assert.equal(phone.wave().page, 'home');
    assert.deepEqual(phone.wave().mistakes, []);
  }

  test('gets its receipt from History when a person was faster', async () => {
    const phone = phoneOf('HISTORY');
    await phone.prepare();
    const payout = payoutNow();
    phone.typePin('5550001111');
    phone.goHome();
    await savesReceipt(phone, payout);
    assert.ok(phone.typed().includes('input tap 933 630'), 'History was opened.');
  });

  test('types a saved PIN, and takes the receipt from the next page', async () => {
    const [phone, slow] = ['TYPED', 'TYPED-SLOW'].map((serial, slowPages) =>
      phoneOf(serial, { pin: PIN, sendsAs: '5550001111', slowPages: slowPages * 2 }),
    );
    await Promise.all(
      [phone, slow].map(async used => {
        const pin = used.savedPin(PIN);
        const payout = payoutNow();
        assert.deepEqual(await used.prepare({}, { pin }), { pinPromptVisible: false });
        assert.deepEqual(pin.steps, ['forgotten', 'restored']);
        await savesReceipt(used, payout);
        assert.deepEqual(used.typed(), [...PIN_TAPS, GO_HOME]);
        assert.equal(used.permissions, 1);
      }),
    );
  });

  test('never types a PIN again that did not work', async () => {
    const wrong = phoneOf('PIN-WRONG', { pin: '1379' });
    const failed = phoneOf('PIN-FAILED', { pin: PIN, afterPin: 'failed' });
    const [wrongPin, failedPin] = [wrong.savedPin(PIN), failed.savedPin(PIN)];
    const results = await Promise.all([wrong.prepare({}, { pin: wrongPin }), failed.prepare({}, { pin: failedPin })]);
    assert.deepEqual(results, [{ pinPromptVisible: true }, { pinPromptVisible: false }]);
    assert.deepEqual([wrongPin.steps, failedPin.steps], [['forgotten'], ['forgotten']]);
    assert.equal(wrong.wave().send.wrongPins, 1);
    assert.deepEqual(await wrong.receipt(payoutNow()), { pinPromptVisible: true });
    assert.deepEqual(await failed.receipt(payoutNow()), {
      waitingFor: 'After the PIN, go to Home in WavePay on this phone',
    });
    for (const phone of [wrong, failed]) {
      assert.deepEqual(phone.typed(), PIN_TAPS);
      assert.deepEqual(phone.wave().mistakes, []);
    }
  });

  test('types no PIN on any page but its own', async () => {
    const pages = {
      'a sign-in': [{ afterCheck: 'sign-in' }, true],
      'a page of a person': [{ afterCheck: 'form' }, false],
      'a PIN that was just changed': [{}, true, () => false],
    };
    await Promise.all(
      Object.entries(pages).map(async ([name, [state, pinPromptVisible, forget]]) => {
        const phone = phoneOf(`NO-PIN-${name.replaceAll(' ', '-')}`, { pin: PIN, ...state });
        const pin = phone.savedPin(PIN, forget);
        assert.deepEqual(await phone.prepare({}, { pin }), { pinPromptVisible }, name);
        assert.deepEqual(phone.typed(), [], name);
        assert.deepEqual(pin.steps, forget ? ['forgotten'] : [], name);
      }),
    );
  });

  test('keeps the PIN out of its errors', async () => {
    const phone = phoneOf('PIN-ERROR', { pin: PIN });
    const pin = phone.savedPin(PIN, () => {
      phone.change({ refuses: 'input tap' });
      return true;
    });
    await assert.rejects(phone.prepare({}, { pin }), error => {
      assert.equal(error.message, 'The PIN could not be typed on this phone.');
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(pin.steps, ['forgotten']);
    assert.deepEqual(phone.typed(), PIN_TAPS.slice(0, 1));
  });

  test('leaves the page of a payment that a person has made', async () => {
    const phone = phoneOf('BY-HAND');
    await phone.prepare({ amount: '700' });
    phone.typePin('5550007777');
    const pressed = phone.presses().length;
    assert.deepEqual(await phone.receipt(payoutNow()), {
      waitingFor: 'After the PIN, go to Home in WavePay on this phone',
    });
    assert.equal(await phone.dismiss({ ...payoutNow(), txCode: '5550001111' }), undefined);
    assert.equal(phone.presses().length, pressed);
  });

  test('also works from an open payment, with slow pages and other number keys', async () => {
    const listed = [sentPayment('5550000001', Date.now() - 60 * MINUTE)];
    const phone = phoneOf('SLOW', {
      wave: { ...wavepay.home, page: 'details', listed, opened: 0 },
      slowPages: 1,
      waveKeysForNumber: true,
    });
    const name = '  test   CUSTOMER ';
    assert.deepEqual(await phone.prepare({ recipientName: name, notes: '', amount: '1700' }), {
      pinPromptVisible: true,
    });
    const { number, amount, note } = phone.wave().send;
    assert.deepEqual([number, amount, note], ['09770001234', '1700', 'Payment']);
    assert.deepEqual(phone.wave().mistakes, []);
  });

  const wrong = {
    'another name': [{ people: { '09770001234': { name: 'Other Customer', status: 'active' } } }, /name or number/],
    'an account that is not active': [
      { people: { '09770001234': { name: 'Test Customer', status: 'suspended' } } },
      /as active/,
    ],
    'a number without an account': [{ people: {} }, /did not find an account/],
    'too little money': [{ sendMoney: { balance: 499 } }, /balance is too low/],
    'a fee': [{ sendMoney: { fee: 100 } }, /asks a fee/],
    'a transfer to an agent': [{ sendMoney: { type: 'Agent' } }, /not send this to a WavePay account/],
  };
  for (const [name, [state, reason]] of Object.entries(wrong)) {
    test(`stops before the payment and goes back to Home: ${name}`, async () => {
      const phone = phoneOf(`WRONG-${name.replaceAll(' ', '-')}`, state);
      await assert.rejects(phone.prepare(), reason);
      assert.equal(phone.permissions, 0);
      assert.equal(phone.wave().page, 'home');
      assert.deepEqual(phone.wave().mistakes, []);
    });
  }

  test('is not confirmed when something changes at the last moment', async () => {
    const changed = phoneOf('CHANGED');
    const asked = () => {
      const wave = changed.wave();
      changed.change({ wave: { ...wave, send: { ...wave.send, amount: '5000' } } });
    };
    const refused = phoneOf('REFUSED');
    const refuse = () => Promise.reject(new Error('Not allowed.'));
    const unplugged = phoneOf('UNPLUGGED');
    let connected = true;
    const unplug = () => {
      connected = false;
    };
    await Promise.all([
      assert.rejects(changed.prepare({}, { asked }), /amount in WavePay does not match/),
      assert.rejects(refused.prepare({}, { asked: refuse }), /Not allowed/),
      assert.rejects(unplugged.prepare({}, { asked: unplug, active: () => connected }), /was disconnected/),
    ]);
    assert.deepEqual(
      [changed, refused, unplugged].map(phone => phone.wave().page),
      ['home', 'home', 'check'],
    );
    for (const phone of [changed, refused, unplugged]) {
      assert.equal(phone.permissions, 1);
      assert.ok(!phone.presses().includes(CONTINUE), '“Continue” to the PIN was never pressed.');
      assert.deepEqual(phone.wave().mistakes, []);
    }
  });

  test('never starts on a page that belongs to a person', async () => {
    const transfer = phoneOf('TRANSFER', { wave: { ...wavepay.home, page: 'transfer' } });
    const started = phoneOf('STARTED', {
      wave: { ...wavepay.home, page: 'number', send: { number: '0977', amount: '', note: '', balance: 0 } },
    });
    const signedOut = phoneOf('SIGNED-OUT', { wave: { ...wavepay.home, page: 'sign-in' } });
    const locked = phoneOf('LOCKED', { locked: true });
    for (const phone of [transfer, started, signedOut, locked]) {
      await assert.rejects(phone.prepare(), { message: NOT_ON_HOME });
      assert.deepEqual([phone.presses(), phone.permissions], [[], 0]);
    }
  });

  test('needs a request that WavePay can pay', async () => {
    const phone = phoneOf('REQUEST');
    const incomplete = /incomplete or invalid/;
    await assert.rejects(phone.prepare({ amount: '500.50' }), /whole kyats only/);
    await assert.rejects(phone.prepare({ amount: '0.00' }), incomplete);
    await assert.rejects(phone.prepare({ phoneNumber: '9770001234' }), incomplete);
    await assert.rejects(phone.prepare({ recipientName: ' ' }), incomplete);
    await assert.rejects(phone.prepare({ notes: 'a; reboot' }), incomplete);
    assert.deepEqual(phones.sentTo('REQUEST'), []);
  });

  test('that a person stops at the PIN is never taken for another payment', async () => {
    const now = Date.now();
    const others = [
      sentPayment('5550000004', now, { sender: '9770005555' }),
      wavepay.payment('5550000003', 500, { at: new Date(now).toISOString() }).row,
      { ...sentPayment('5550000002', now), amount: '5,000.00' },
      sentPayment('5550000001', now - 2 * MINUTE),
    ];
    const phone = phoneOf('STOPPED', { payments: others });
    const payout = payoutNow(now);
    let later = 0;
    const results = [];
    for (const wait of [0, 4, 2, 11, 21, 41, 61]) {
      later += wait * 1_000;
      results.push(await phone.receipt(payout, () => now + later));
    }
    const review = { needsReview: true };
    assert.deepEqual(results, [undefined, undefined, undefined, undefined, undefined, review, review]);
    const searches = () => phone.presses().filter(command => command === 'input tap 933 630').length;
    assert.equal(searches(), 6, 'Not when it looked only four seconds ago.');
    assert.equal(phone.presses().length, 12, 'It opens History and goes back, and opens none of the payments.');
    assert.equal(await phone.receipt(payout, () => now + WINDOW + 1), undefined);
    assert.equal(searches(), 6, 'After half an hour a person has to open the receipt.');
    assert.equal(phone.wave().page, 'home');
    assert.deepEqual(phone.wave().mistakes, []);
  });

  test('whose result is not certain goes to a person', async () => {
    const now = Date.now();
    const two = phoneOf('TWO', { payments: [sentPayment('5550000002', now), sentPayment('5550000001', now)] });
    const failed = phoneOf('FAILED', { payments: [sentPayment('5550000001', now, { status: 'PENDING' })] });
    const renamed = phoneOf('RENAMED', { payments: [sentPayment('5550000001', now, { name: 'Other Customer' })] });
    assert.deepEqual(await two.receipt(payoutNow(now)), { needsReview: true });
    assert.deepEqual(await failed.receipt(payoutNow(now)), { needsReview: true });
    assert.equal(await renamed.receipt(payoutNow(now)), undefined);
    for (const phone of [two, failed, renamed]) assert.equal(phone.wave().page, 'home');
  });

  test('can get the receipt that staff chose in MyanFlix', async () => {
    const now = Date.now();
    const listed = [sentPayment('5550000002', now - 5 * MINUTE), sentPayment('5550000001', now - 5 * MINUTE)];
    const phone = phoneOf('CHOSEN', { payments: listed });
    // The request is ten minutes old, and the payout was confirmed a minute ago.
    const payout = payoutNow(now - MINUTE, { startedAt: now - 10 * MINUTE, expectedTxCode: '5550000001' });
    const open = opened => phone.change({ wave: { ...wavepay.home, page: 'details', listed, opened } });
    assert.equal(await phone.receipt(payout), undefined, 'A person opens it. Nothing is searched.');
    open(0);
    assert.equal(await phone.receipt(payout), undefined, 'An equal payment is not the chosen one.');
    assert.deepEqual(phone.presses(), []);
    open(1);
    const { png, ...receipt } = await phone.receipt(payout);
    assert.equal(wavepay.pictureOf(png), '5550000001');
    assert.deepEqual(receipt, {
      txCode: '5550000001',
      amount: 500,
      occurredAt: new Date(Math.floor((now - 5 * MINUTE) / MINUTE) * MINUTE).toJSON(),
    });
  });
});
