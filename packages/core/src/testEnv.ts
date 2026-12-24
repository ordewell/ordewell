import { randomInt } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

/**
 * How many times longer a test may take on this host: a Windows runner starts
 * a process and runs git several times slower than a Linux one, and a real-git
 * e2e test does little else, so on CI's Windows jobs many take twenty to thirty
 * seconds that take a few on Linux. vitest.shared.ts scales the default limits
 * by it and vitest.setup.ts every `vi.waitFor`'s.
 */
export const PACE = process.platform === 'win32' ? 3 : 1;

/** A test's own limit, `ms` on Linux and macOS, as much longer as {@link PACE} says here. */
export function patient(ms: number): number {
  return ms * PACE;
}

/**
 * Remove a test's scratch directory, waiting out whatever still holds it.
 * Windows removes no directory a process works in, and a process tree it was
 * told to end takes a moment to go. The retries back off linearly, about five
 * seconds in all, and only a held directory waits. Async, so the event loop is
 * free to run the kill that lets it go.
 */
export async function removeDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    // A run's read-only repo snapshots (ADR-0014) left by a test that ended no run: a directory without write permission keeps what is in it.
    if ((err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
    giveWriteBack(dir);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Owner write back on `target` and all below it; whatever went meanwhile, a process still at work there, is passed over. */
function giveWriteBack(target: string): void {
  let names: string[] = [];
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    fs.chmodSync(target, stat.mode | 0o200);
    if (stat.isDirectory()) names = fs.readdirSync(target);
  } catch {
    return;
  }
  for (const name of names) giveWriteBack(path.join(target, name));
}

/**
 * The variables that make `home` the user's home, for a test that gives this
 * process, or a child, a home of its own.
 *
 * HOME alone is a POSIX home. Node's `os.homedir()` reads USERPROFILE on
 * Windows, so a test that set only HOME there read and wrote the real
 * `~/.ordewell`. The per-user folders the runner probe searches on Windows
 * (`wellKnownBinDirs`: npm's prefix under APPDATA, WinGet's links under
 * LOCALAPPDATA, Chocolatey's under ProgramData, Scoop's own) hang off variables
 * of their own, so those move too, or a CLI really installed there is found.
 */
export function homeEnv(home: string, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  if (platform !== 'win32') return { HOME: home };
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.win32.join(home, 'AppData', 'Local'),
    ProgramData: path.win32.join(home, 'ProgramData'),
    SCOOP: undefined,
    SCOOP_GLOBAL: undefined,
  };
}

/**
 * Set `vars` on this process's environment, and return what puts back the
 * values they replaced. A key given as undefined is deleted: assigning
 * undefined to `process.env` stores the string "undefined".
 */
export function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  applyEnv(vars);
  return () => applyEnv(saved);
}

function applyEnv(vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** What a test run is launched with on purpose: a tool or engine it must not skip, a live agent, a container image, a recording. */
const TEST_SWITCH = /^ORDEWELL_(REQUIRE_|TEST_|LIVE_|E2E_|WRITE_NOISE_VECTORS$)/i;

/**
 * Take the host's own Ordewell out of `env`. A task's shell inherits what its
 * daemon runs with, and a test must not: with ORDEWELL_RELAY_URL there, one
 * that starts the phone link dialled the live relay, and the approval, runner
 * and parallel settings decide what others see. All but the switches above go,
 * so a variable added later cannot leak either.
 */
export function clearHostOrdewell(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) {
    if (/^ORDEWELL_/i.test(name) && !TEST_SWITCH.test(name)) delete env[name];
  }
}

/** Below every platform's ephemeral ports: Linux's start at 32768, macOS's and Windows's at 49152. */
const FIRST_PORT = 20_000;
const PORTS = 12_000;
// From a random one on, so two test processes at work at once do not ask for the same.
let nextPort = randomInt(PORTS);

/**
 * A port nothing listens on, for a test that must name one before what listens
 * there starts, or that needs one to stay closed.
 *
 * Asking the system for port 0 and closing it again hands the port straight
 * back: any other test's server or connection may be given it before the
 * daemon under test binds, and that daemon then ends with EADDRINUSE. The
 * system never gives out these ports by itself.
 */
export async function unusedPort(): Promise<number> {
  for (let tries = 0; tries < PORTS; tries++) {
    const port = FIRST_PORT + nextPort++ % PORTS;
    if (await bindable(port) && !(await answers(port))) return port;
  }
  throw new Error('No port is free for a test.');
}

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Whether a service listens there on every interface, which leaves the loopback address free to bind on macOS. */
function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const end = (answered: boolean) => { socket.destroy(); resolve(answered); };
    // The system answers for a listener at once; Windows takes two seconds to say there is none.
    socket.setTimeout(250, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/**
 * A file `name` resolves to on PATH from `bin`, for a test whose spawn is
 * faked: it is never run. Windows starts a native executable ahead of anything
 * else on PATH (ADR-0010), so there it is a `.exe`.
 */
export function writeStandIn(bin: string, name: string): string {
  const file = path.join(bin, process.platform === 'win32' ? `${name}.exe` : name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(file, 0o755);
  return file;
}

/**
 * A PATH on which `command` starts the fake in `dir`.
 *
 * First on PATH is enough on POSIX. A fake is a batch shim on Windows, and
 * `planDirectLaunch` prefers a native executable anywhere on PATH to a batch
 * shim ahead of it (ADR-0010), so every directory holding a native `command`
 * is left out as well. With {@link homeEnv}, nothing installed on the machine
 * answers in the fake's place.
 */
export function pathWithFake(
  dir: string,
  command: string,
  PATH: string = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const native = platform === 'win32' ? ['.exe', '.com'] : [];
  const holdsNative = (entry: string) => native.some((ext) => fs.existsSync(paths.join(entry.replace(/^"|"$/g, ''), `${command}${ext}`)));
  return [dir, ...PATH.split(paths.delimiter).filter((entry) => entry && !holdsNative(entry))].join(paths.delimiter);
}
