const { setTimeout: delay } = require('node:timers/promises');
const { ReceiptScreenError, adb, screenAwake, unlockedFocus } = require('./phone.cjs');

// Opens a phone's bank app and checks that it is open. Nothing in this file
// taps, types or reads anything inside a bank app.
const LAUNCHER = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER'];
// The flags Android itself uses for a tap on the app's icon: an app that is
// already open comes back on the page where it was left.
const LIKE_ICON_TAP = '0x10200000';
const START_CHECKS = 10;
const START_CHECK_DELAY = 400;

const onPhone = (serial, args, options) => adb(['-s', serial, 'shell', ...args], { timeout: 6_000, ...options });

// 'open', 'attention' (open, but on a page where a person has to act) or
// 'closed'. Android keeps listing an app it has shut down in the background,
// so a page only counts while its process is running.
function appState(output, { packageName, signedInPages }) {
  if (!/^ACTIVITY MANAGER ACTIVITIES/m.test(output)) throw new Error('The phone did not list its open apps.');
  const top = output
    .split(/^\s*\* Hist\s+#\d+:\s*/m)
    .slice(1)
    .map(record => ({
      page: record.match(/^ActivityRecord\{\S+ u\d+ ([^\s}]+)/)?.[1] ?? '',
      running: /^\s*app=ProcessRecord\{/m.test(record) && !/\bfinishing=true\b/.test(record),
    }))
    .find(({ page, running }) => running && page.startsWith(packageName + '/'));
  if (!top) return 'closed';
  return !signedInPages || signedInPages.some(page => top.page.endsWith(page)) ? 'open' : 'attention';
}

// The page behind the app's icon, or nothing when the app is not installed.
async function startPage(serial, { packageName }) {
  const output = await onPhone(serial, ['cmd', 'package', 'query-activities', '--brief', ...LAUNCHER, packageName]);
  if (!/activities found/i.test(output)) throw new Error('The phone did not list its apps.');
  return output
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.startsWith(packageName + '/') && /^[\w.$/]+$/.test(line));
}

function phoneLocked(trust) {
  const currentUser = trust.split(/\r?\n/).find(line => /\(current\)/i.test(line));
  return /\bdeviceLocked\s*[:=]\s*(?:1|true)\b/i.test(currentUser ?? '');
}

// One of appState's answers, 'missing' (not installed) or 'locked' (a person
// has to unlock the phone before its bank app can be used).
async function bankAppState(serial, wallet) {
  const [activities, trust] = await Promise.all([
    onPhone(serial, ['dumpsys', 'activity', '-p', wallet.packageName, 'activities']),
    onPhone(serial, ['dumpsys', 'trust']),
  ]);
  const state = appState(activities, wallet);
  if (state === 'closed' && !(await startPage(serial, wallet))) return 'missing';
  return phoneLocked(trust) ? 'locked' : state;
}

// Returns the app's state afterwards. `active` is asked again right before
// the app is opened, because the phone may have been given other work by then.
async function openBankApp(serial, wallet, active) {
  if (!screenAwake(await onPhone(serial, ['dumpsys', 'power']))) {
    if (!active()) return;
    await onPhone(serial, ['input', 'keyevent', 'KEYCODE_WAKEUP']);
    await delay(600);
  }
  let focus;
  try {
    focus = await unlockedFocus(serial, true);
  } catch (error) {
    if (error instanceof ReceiptScreenError) return 'locked';
    throw error;
  }
  if (!focus?.startsWith(wallet.packageName + '/')) {
    const page = await startPage(serial, wallet);
    if (!page) return 'missing';
    if (!active()) return;
    await onPhone(serial, ['am', 'start', '-W', ...LAUNCHER, '-f', LIKE_ICON_TAP, '-n', `'${page}'`], {
      timeout: 14_000,
    });
  }
  let state;
  for (let check = 0; check < START_CHECKS && active(); check++) {
    if (check) await delay(START_CHECK_DELAY);
    state = await bankAppState(serial, wallet);
    if (state !== 'closed' && state !== 'attention') break;
  }
  return state;
}

module.exports = { appState, bankAppState, openBankApp, phoneLocked };
