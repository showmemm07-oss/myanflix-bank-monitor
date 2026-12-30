// Builds app/page-reader.jar, the program that reads the pages of a phone. This
// is only needed after a change in tools/page-reader/PageReader.java. It takes a
// JDK (JAVA_HOME) and the Android SDK (ANDROID_HOME) with a platform and
// build-tools.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { JAVA_HOME, ANDROID_HOME } = process.env;
if (!JAVA_HOME || !ANDROID_HOME) throw new Error('Set JAVA_HOME and ANDROID_HOME first.');

const newest = folder => {
  const names = fs.readdirSync(path.join(ANDROID_HOME, folder)).filter(name => /\d/.test(name));
  return path.join(ANDROID_HOME, folder, names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1));
};
const java = (tool, ...args) => execFileSync(path.join(JAVA_HOME, 'bin', tool), args, { stdio: 'inherit' });

const source = path.join(__dirname, 'page-reader', 'PageReader.java');
const result = path.resolve(__dirname, '../app/page-reader.jar');
const android = path.join(newest('platforms'), 'android.jar');
const d8 = path.join(newest('build-tools'), 'lib', 'd8.jar');
const classes = fs.mkdtempSync(path.join(os.tmpdir(), 'page-reader-'));
try {
  java('javac', '-Xlint:-options', '--release', '8', '-classpath', android, '-d', classes, source);
  const files = fs.readdirSync(classes, { recursive: true }).filter(name => name.endsWith('.class'));
  const inputs = files.map(name => path.join(classes, name)).sort();
  const options = ['--release', '--min-api', '26', '--lib', android, '--output', result];
  java('java', '-cp', d8, 'com.android.tools.r8.D8', ...options, ...inputs);
  console.log(`${result} · ${fs.statSync(result).size} bytes`);
} finally {
  fs.rmSync(classes, { recursive: true, force: true });
}
