// Boots a simulator with only the services OrdewellKit's tests can use.
//
//   node ios/OrdewellKit/scripts/boot-quiet-simulator.mjs <udid>
//
// A simulator's first boot starts its home screen, widgets, wallpapers, Siri,
// Health, News and hundreds more. On a GitHub runner's three processors that
// takes about ten minutes to settle, and WebKit, whose pages are processes of
// their own that ask the simulator's services for their setup, waits it out:
// the first web view test took 10 to 15 minutes there and 2 seconds on a
// settled simulator. The tests need none of what is left out here.
//
// It is for a throwaway simulator: what it turns off stays off in that one,
// home screen included, until `xcrun simctl delete`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What WebKit, the keychain, the network and the test runner ask for, less `com.apple.`; a trailing dot keeps the family. */
const KEPT = [
  'CoreSimulator.', 'FileCoordination', 'UserEventAgent-System', 'accessibility.', 'audio.', 'backboardd', 'cfnetwork.', 'cfprefsd.',
  'configd_sim', 'containermanagerd', 'containermanagerd.', 'coresymbolicationd', 'diagnosticd', 'distnoted.', 'dt.', 'fontservicesd',
  'gputoolsserviced', 'instruments.', 'iokitsimd', 'logd', 'logd_helper', 'logd_reporter', 'lsd', 'mediaremoted', 'mobile.installd',
  'mobilegestalt.', 'notifyd', 'nsurlsessiond', 'pluginkit.', 'runningboardd', 'securityd', 'syslogd', 'tccd', 'testmanagerd',
  'trustd', 'trustdFileHelper', 'webinspectord', 'webprivacyd',
];

const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 5 * 60_000 });
const simctl = (...args) => run('xcrun', 'simctl', ...args);
const kept = (label) => KEPT.some((name) => (name.endsWith('.') ? label.startsWith(`com.apple.${name}`) : label === `com.apple.${name}`));

const udid = process.argv[2];
const [runtime, devices] = Object.entries(JSON.parse(simctl('list', 'devices', '-j')).devices).find(([, list]) => list.some((device) => device.udid === udid)) ?? [];
if (!runtime) throw new Error(`no simulator ${udid}: see \`xcrun simctl list devices\``);
if (devices.find((device) => device.udid === udid).state !== 'Shutdown') throw new Error(`simulator ${udid} is running: shut it down first`);

const { runtimeRoot } = JSON.parse(simctl('list', 'runtimes', '-j')).runtimes.find(({ identifier }) => identifier === runtime);
const folder = join(runtimeRoot, 'System/Library/LaunchDaemons');
// By the label inside: a few files are named otherwise, and launchd goes by the label.
const services = [...new Set(readdirSync(folder).filter((name) => name.endsWith('.plist')).map((name) => run('plutil', '-extract', 'Label', 'raw', '-o', '-', join(folder, name)).trim()))];
const off = services.filter((label) => !kept(label));
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${off.map((label) => `<key>${label}</key><true/>`).join('\n')}
</dict></plist>
`;
// Where the simulator's launchd keeps what `launchctl disable` turned off. `simctl boot --disabledJob` is
// meant to write it, but writes to /private/tmp, which launchd no longer reads (Xcode 27.3): so both are written.
for (const root of ['/private/var/tmp', '/private/tmp']) {
  const state = join(root, `com.apple.CoreSimulator.SimDevice.${udid}`);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'disabled.plist'), plist);
}
simctl('boot', udid);

// Slow, not wrong, if it did not take: the tests still say what they always do.
let heeded = 0;
try {
  heeded = simctl('spawn', udid, 'launchctl', 'print-disabled', 'user/foreground').split('=> disabled').length - 1;
} catch (error) {
  console.log(`Could not ask the simulator what is off: ${error.message}`);
}
console.log(`Booted ${udid} with ${heeded} of its ${services.length} services off.`);
if (heeded < off.length) console.log(`::warning title=The simulator is not quiet::${off.length} services were to be off and ${heeded} are, so the web view tests may take over ten minutes (ios/OrdewellKit/scripts/boot-quiet-simulator.mjs).`);
