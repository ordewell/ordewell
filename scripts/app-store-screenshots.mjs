#!/usr/bin/env node
// Takes the App Store's pictures (ios/README.md, "The App Store page"):
//
//   node scripts/app-store-screenshots.mjs             builds the app, walks its demo on three simulators, writes ios/store/screenshots
//   node scripts/app-store-screenshots.mjs --frame     only draws the headlines and frames again, over the screens of the last walk
//   node scripts/app-store-screenshots.mjs --no-build  walks the app as it was last built
//   node scripts/app-store-screenshots.mjs --light     the app in light, not in dark; goes with either of the others
//
// macOS with Xcode alone. It makes three simulators of its own and keeps their
// ids beside the build, so no other is ever started, changed or named. The
// demo touches no network, and the app is built with no server to ask.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ios = join(root, 'ios');
const work = join(ios, 'DerivedData', 'store');
const run = promisify(execFile);

/** Apple's sizes, by the folder each goes in. The device's name is what the app calls it on the pairing screen. */
const SETS = [
  { folder: 'iphone-6.3', device: 'iPhone 17', name: 'iPhone', kind: 'phone', width: 1206, height: 2622 },
  { folder: 'iphone-6.9', device: 'iPhone 17 Pro Max', name: 'iPhone', kind: 'phone', width: 1320, height: 2868 },
  { folder: 'ipad-13', device: 'iPad Pro 13-inch (M5)', name: 'iPad', kind: 'pad', width: 2064, height: 2752 },
];
const headlines = Object.entries(JSON.parse(readFileSync(join(ios, 'store', 'headlines.json'), 'utf8')));

const flags = process.argv.slice(2);
const unknown = flags.filter((flag) => !['--frame', '--no-build', '--light'].includes(flag));
if (unknown.length > 0) throw new Error(`I do not know ${unknown.join(' ')}: only --frame, --no-build and --light`);
const look = flags.includes('--light') ? 'light' : 'dark';
if (process.platform !== 'darwin') throw new Error('The pictures are taken on simulators, which need a Mac with Xcode.');

const npm = (script) => run('npm', ['run', script], { cwd: root, maxBuffer: 1 << 26 });
const simctl = async (...args) => (await run('xcrun', ['simctl', ...args], { maxBuffer: 1 << 26 })).stdout.trim();
const xcodebuild = (cwd, args) => run('xcodebuild', ['-quiet', ...args], { cwd, maxBuffer: 1 << 26 });
const raw = (set) => join(work, 'screens', look, set.folder);

function xcodegen(cwd) {
  const own = join(ios, '.tools', 'xcodegen', 'xcodegen', 'bin', 'xcodegen');
  execFileSync(existsSync(own) ? own : 'xcodegen', ['generate', '--quiet'], { cwd });
}

async function build() {
  await npm('build:core');
  await npm('build:phone');
  xcodegen(ios);
  await xcodebuild(ios, [
    'build', '-project', 'Ordewell.xcodeproj', '-scheme', 'Ordewell', '-destination', 'generic/platform=iOS Simulator',
    '-derivedDataPath', 'DerivedData', 'ONLY_ACTIVE_ARCH=YES', `ARCHS=${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`,
    // Nowhere: a picture must never reach Ordewell's own server. The empty $() keeps // from starting a comment.
    'ORDEWELL_PUSH_URL=http:/$()/127.0.0.1:9',
  ]);
}

/** Our own simulator for each set, made once. */
async function simulators() {
  const file = join(work, 'simulators.json');
  const known = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const there = await simctl('list', 'devices', '-j');
  for (const set of SETS) {
    if (known[set.folder] && there.includes(known[set.folder])) continue;
    const udid = await simctl('create', set.name, set.device);
    // The clock and the date as in the page's language, whatever the Mac's own: read when it starts, so it starts twice.
    await simctl('bootstatus', udid, '-b');
    await simctl('spawn', udid, 'defaults', 'write', 'NSGlobalDomain', 'AppleLocale', 'en_US');
    await simctl('spawn', udid, 'defaults', 'write', 'NSGlobalDomain', 'AppleLanguages', '-array', 'en-US');
    await simctl('shutdown', udid);
    known[set.folder] = udid;
  }
  writeFileSync(file, `${JSON.stringify(known, null, 2)}\n`);
  return known;
}

/** A pairing link as a computer makes it, for keys that are nobody's: the app shows its question and nothing answers. */
function invite() {
  const bytes = (length, first) => Buffer.from(Array.from({ length }, (_, index) => first + index)).toString('base64url');
  const expires = Math.floor(Date.now() / 1000) + 290;
  return `ordewell://pair?v=1&relay=${encodeURIComponent('wss://relay.ordewell.ai')}&room=${bytes(32, 1)}&noise=${bytes(32, 65)}`
    + `&id=${bytes(16, 129)}&secret=${bytes(32, 161)}&exp=${expires}&name=${encodeURIComponent('Home computer')}`;
}

async function walk(set, udid) {
  await simctl('bootstatus', udid, '-b');
  await simctl('ui', udid, 'appearance', look);
  await simctl('status_bar', udid, 'override', '--time', '9:41', '--dataNetwork', 'wifi', '--wifiBars', '3', '--cellularMode', 'active', '--cellularBars', '4', '--batteryState', 'discharging', '--batteryLevel', '100');
  await simctl('install', udid, join(ios, 'DerivedData', 'Build', 'Products', 'Debug-iphonesimulator', 'Ordewell.app'));
  mkdirSync(raw(set), { recursive: true });
  await run('xcodebuild', [
    'test-without-building', '-quiet', '-project', 'Shots.xcodeproj', '-scheme', 'Shots', '-destination', `id=${udid}`, '-derivedDataPath', join(work, 'shots'),
  ], { cwd: join(ios, 'screenshots'), maxBuffer: 1 << 26, env: { ...process.env, TEST_RUNNER_SHOTS_DIR: raw(set), TEST_RUNNER_SHOTS_INVITE: invite() } });
  await simctl('shutdown', udid);
}

async function frame() {
  const tool = join(work, 'frame');
  await run('swiftc', ['-O', '-o', tool, join(ios, 'screenshots', 'Frame.swift')]);
  await Promise.all(SETS.map(async (set) => {
    const folder = join(ios, 'store', 'screenshots', set.folder);
    mkdirSync(folder, { recursive: true });
    const files = headlines.map(([name], index) => `${index + 1}-${name}.png`);
    // One of another order or name would be sent to the store too.
    for (const old of readdirSync(folder).filter((name) => name.endsWith('.png') && !files.includes(name))) rmSync(join(folder, old));
    for (const [index, [name, words]] of headlines.entries()) {
      await run(tool, [join(folder, files[index]), `${set.width}`, `${set.height}`, set.kind, look, words, join(raw(set), `${name}.png`)]);
    }
    console.log(`ios/store/screenshots/${set.folder}: ${headlines.length} pictures, ${set.width} x ${set.height}`);
  }));
}

try {
  mkdirSync(work, { recursive: true });
  if (!flags.includes('--frame')) {
    if (!flags.includes('--no-build')) await build();
    xcodegen(join(ios, 'screenshots'));
    await xcodebuild(join(ios, 'screenshots'), ['build-for-testing', '-project', 'Shots.xcodeproj', '-scheme', 'Shots', '-destination', 'generic/platform=iOS Simulator', '-derivedDataPath', join(work, 'shots')]);
    const udids = await simulators();
    // One at a time: three starting at once bring a Mac to its knees, and each walk then waits for the others.
    for (const set of SETS) {
      await walk(set, udids[set.folder]);
      console.log(`${set.device}: walked`);
    }
  }
  await frame();
} catch (error) {
  // The tool's own last words say what went wrong; the command line alone does not.
  console.error([error.message.split('\n')[0], ...`${error.stdout ?? ''}\n${error.stderr ?? ''}`.trim().split('\n').slice(-25)].join('\n'));
  process.exitCode = 1;
}
