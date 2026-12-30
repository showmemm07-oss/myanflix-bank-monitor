const { spawn } = require('node:child_process');
const path = require('node:path');
const { adb, program } = require('./phone.cjs');

// Reads the pages of a phone quickly.
//
// Android's own `uiautomator dump` starts new for every page, which takes about
// three seconds. page-reader.jar reads the same way and gives the same text, but
// it stays open on the phone while Bank Monitor goes from page to page. It is
// not installed, it presses nothing, and it runs on the phone, so it does not
// matter which computer the phone is connected to. Its source is in
// tools/page-reader.
//
// Android lets only one program read the screen at a time. `uiautomator dump`
// works again when this one is closed.
const FILE = path.join(__dirname, 'page-reader.jar');
const FILE_ON_PHONE = '/data/local/tmp/myanflix-page-reader.jar';
const START = `CLASSPATH=${FILE_ON_PHONE} exec app_process /system/bin com.myanflix.bankmonitor.PageReader`;
const ANSWER_TIME = 6_000;
const END_TIME = 1_500;

async function openReader(serial) {
  await adb(['-s', serial, 'push', FILE, FILE_ON_PHONE], { timeout: ANSWER_TIME });
  const reader = spawn(program(), ['-s', serial, 'shell', '-T', START], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const gone = new Promise(resolve => {
    reader.once('error', () => resolve());
    reader.once('close', () => resolve());
  });
  // The cable can be pulled out in the middle of a request.
  reader.stdin.on('error', () => {});
  // Every answer is one line. A page can hold characters that other programs
  // also take for the end of a line.
  let heard = () => {};
  let unfinished = '';
  reader.stdout.setEncoding('utf8').on('data', text => {
    const lines = (unfinished + text).split('\n');
    unfinished = lines.pop();
    for (const line of lines) heard(line.trimEnd());
  });
  let number = 0;

  // The rest of the line that starts with these words. A reader that does not
  // answer is of no use any more.
  async function answer(start) {
    let timer;
    const line = await Promise.race([
      new Promise(resolve => {
        heard = text => text.startsWith(start) && resolve(text.slice(start.length));
      }),
      gone,
      new Promise(resolve => {
        timer = setTimeout(resolve, ANSWER_TIME);
      }),
    ]);
    clearTimeout(timer);
    if (line !== undefined && !line.startsWith('error')) return line;
    await close();
    throw new Error('The quick reader stopped.');
  }

  // Waits until the program on the phone has let go of the screen.
  async function close() {
    reader.stdin.end();
    const timer = setTimeout(() => reader.kill(), END_TIME);
    await gone;
    clearTimeout(timer);
  }

  await answer('ready');
  return {
    close,
    // The text of the open page, or nothing while there is none.
    async page() {
      number += 1;
      reader.stdin.write(`${number} page\n`);
      const text = await answer(`${number} `);
      return text === 'none' ? undefined : text;
    },
  };
}

module.exports = { openReader };
