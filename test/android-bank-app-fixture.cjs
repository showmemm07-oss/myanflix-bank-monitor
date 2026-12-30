// A pretend `adb` for phones with one bank app each. Every phone has its own
// JSON file, so commands to two phones at once cannot undo each other, and
// every command sent to a phone is written to a log, so a test can prove what
// was and was not sent. The replies copy Android 15's output.
const fs = require('node:fs');
const path = require('node:path');
const wavepay = require('./android-wavepay-fixture.cjs');

const KBZPAY_PACKAGE = 'com.kbzbank.kpaycustomer';
const WAVEPAY_PACKAGE = wavepay.PACKAGE;
const kbzpayApp = {
  package: KBZPAY_PACKAGE,
  start: 'com.huawei.kbz.ui.SplashActivity',
  opens: 'com.huawei.kbz.ui.LoginActivity',
};
const kbzpayHome = { ...kbzpayApp, page: 'com.huawei.kbz.ui.MainActivityNew', running: true, front: true };
const wavepayApp = { package: WAVEPAY_PACKAGE, start: '.ui.view.MainActivity', opens: '.ui.view.MainActivity' };
const wavepayHome = { ...wavepayApp, page: '.ui.view.MainActivity', running: true, front: true };

const fileOf = (directory, serial) => path.join(directory, `${serial}.json`);

function readPhone(directory, serial) {
  return JSON.parse(fs.readFileSync(fileOf(directory, serial), 'utf8'));
}

function savePhone(directory, phone) {
  const temporary = path.join(directory, `${phone.serial}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(phone));
  fs.renameSync(temporary, fileOf(directory, phone.serial));
}

function readPhones(directory) {
  return fs
    .readdirSync(directory)
    .filter(name => name.endsWith('.json'))
    .map(name => readPhone(directory, name.slice(0, -'.json'.length)));
}

function activities({ package: name, page, running = true }, asked) {
  const header =
    'ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\nDisplay #0 (activities from top to bottom):\n';
  if (!page || name !== asked) return `${header}  (nothing)`;
  return `${header}  * Task{2b647df #8 type=standard A=10148:${name} U=0 visible=true mode=fullscreen translucent=false sz=1}
    * Hist  #0: ActivityRecord{9f05c45 u0 ${name}/${page} t8}
      packageName=${name} processName=${name}
      app=${running ? `ProcessRecord{e07bb2e 2497:${name}/u0a148}` : 'null'}
      state=${running ? 'RESUMED' : 'DESTROYED'} delayedResume=false finishing=false`;
}

// What only WavePay answers: its alerts, its pages, and a finger on them.
function waveReply(phone, command, save) {
  const { app = {}, alerts, wave = wavepay.home, locked, asleep } = phone;
  if (command === `dumpsys notification --noredact --package ${WAVEPAY_PACKAGE}`) return wavepay.alertList(alerts);
  if (app.package !== WAVEPAY_PACKAGE || !app.front || locked || asleep) return;
  if (command === 'uiautomator dump /dev/tty') {
    if (wave.loading > 0) save({ wave: { ...wave, loading: wave.loading - 1 } });
    return `${wavepay.pageXml(wave)}UI hierchary dumped to: /dev/tty`;
  }
  if (command === 'screencap -p') return wavepay.screenPicture(phone);
  if (/^input (?:tap|swipe|text|keyevent KEYCODE_BACK)\b/.test(command)) return save(wavepay.press(phone, command));
}

function reply(phone, command, save) {
  const { app = {}, locked, asleep } = phone;
  // A cable that comes loose: from now on this command does not reach the phone.
  if (phone.refuses && command.startsWith(phone.refuses)) return;
  const answer = waveReply(phone, command, save);
  if (answer !== undefined) return answer;
  if (command.startsWith('dumpsys activity -p ')) return activities(app, command.split(' ')[3]);
  if (command.startsWith('dumpsys notification ')) return 'Current Notification Manager state:\n  Notification List:\n';
  if (command === 'dumpsys trust') {
    return ` User "Owner" (id=0, flags=0x4c13) (current): trustManaged=0, deviceLocked=${locked ? 1 : 0}`;
  }
  if (command === 'dumpsys power') return `mWakefulness=${asleep ? 'Asleep' : 'Awake'}`;
  if (command === 'dumpsys window') {
    const front = app.front ? `${app.package}/${app.page}` : 'com.sec.android.app.launcher/.Launcher';
    return `mCurrentFocus=Window{fake u0 ${front}}`;
  }
  if (command === 'input keyevent KEYCODE_WAKEUP') return save({ asleep: false });
  if (command.startsWith('cmd package query-activities --brief ')) {
    const asked = command.split(' ').at(-1);
    if (app.package !== asked) return 'No activities found';
    return `1 activities found:\n  Activity #0:\n    priority=0 match=0x108000 isDefault=false\n    ${asked}/${app.start}`;
  }
  if (command.startsWith('am start ') && command.endsWith(` -n '${app.package}/${app.start}'`) && !locked) {
    // An app that is already running returns to the page where it was left.
    const page = app.page && app.running !== false ? app.page : app.opens;
    return save({ app: { ...app, page, running: true, front: true } });
  }
}

// What the pretend `adb` program does when Bank Monitor runs it.
function run(directory) {
  const [option, id, , ...words] = process.argv.slice(2);
  const phones = readPhones(directory);
  if (option === 'devices') {
    const lines = phones.map(phone => `${phone.serial} device usb:1X model:Galaxy_A transport_id:${phone.transport}`);
    console.log(['List of devices attached', ...lines].join('\n'));
    return;
  }
  const phone = phones.find(item => (option === '-t' ? String(item.transport) : item.serial) === id);
  const command = words.join(' ');
  fs.appendFileSync(path.join(directory, 'commands.log'), `${JSON.stringify([phone?.serial, command])}\n`);
  const save = changes => {
    savePhone(directory, { ...readPhone(directory, phone.serial), ...changes });
    return 'Status: ok';
  };
  const answer = phone && reply(phone, command, save);
  if (answer === undefined) process.exitCode = 1;
  else process.stdout.write(Buffer.isBuffer(answer) ? answer : `${answer}\n`);
}

// Puts the pretend `adb` in a folder and returns ways to change and check it.
function pretendPhones(folder, phones) {
  const directory = path.join(folder, 'bank-phones');
  const adb = path.join(folder, 'adb');
  const log = path.join(directory, 'commands.log');
  const program = `require(${JSON.stringify(__filename)}).run(${JSON.stringify(directory)});`;
  fs.mkdirSync(directory);
  fs.writeFileSync(adb, `#!${process.execPath}\n${program}\n`, { mode: 0o700 });
  for (const phone of phones) savePhone(directory, phone);
  return {
    adb,
    add: phone => savePhone(directory, phone),
    phone: serial => readPhone(directory, serial),
    change: (serial, changes) => savePhone(directory, { ...readPhone(directory, serial), ...changes }),
    sentTo(serial) {
      if (!fs.existsSync(log)) return [];
      const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      return lines
        .map(line => JSON.parse(line))
        .filter(([to]) => to === serial)
        .map(([, command]) => command);
    },
    forgetCommands: () => fs.rmSync(log, { force: true }),
  };
}

module.exports = {
  activities,
  kbzpayApp,
  kbzpayHome,
  pretendPhones,
  run,
  wavepayApp,
  wavepayHome,
  KBZPAY_PACKAGE,
  WAVEPAY_PACKAGE,
};
