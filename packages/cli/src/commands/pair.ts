import { DaemonRefusal, IPHONE_APP_URL, REMOTE_ACCESS_REFUSAL, REMOTE_ACCESS_WORDS, RUNNER_MARKER_VARIABLE, globalEnvFile, groupTypedCode, lastSeenWords, remoteAccessWords, type PairPhoneResponse, type PairedPhoneEntry, type PhonesResponse } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { DEFAULT_PORT, resolvePort } from '../daemon';
import { terminalQr, terminalQrColumns } from '../terminalQr';
import { positionals } from '../utils';
import { askYesNo, connect, fail } from './shared';

const USAGE = [
  'Usage: ordewell pair',
  '       ordewell pair list',
  '       ordewell pair remove <phone>',
  '       ordewell pair on|off',
].join('\n');

const LOOK_MS = 1_000;
/** A daemon that was just started is still dialling. */
const RELAY_WAIT_MS = 15_000;
/** Longer than the daemon gives a phone that took a code to say its name. */
const NAME_WAIT_MS = 20_000;

/** Ctrl+C, or the terminal closing, heard once: a second one ends the command as it would any. */
interface Stopped {
  asked: Promise<void>;
  forget(): void;
}

export interface PairDeps {
  /** Injected so a test waits out a code's five minutes at once. */
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** The terminal's size; undefined where the output is no terminal, which is given the text alone. */
  terminal?(): { columns: number; rows: number } | undefined;
  stopped?(): Stopped;
  /** A terminal to ask in. */
  interactive?: boolean;
  /** This process is a task's or a planner's (ADR-0083 S4). The daemon looks for itself too. */
  insideRun?: boolean;
  ask?(question: string): Promise<boolean>;
}

const stdoutTerminal = (): { columns: number; rows: number } | undefined => (
  process.stdout.isTTY ? { columns: process.stdout.columns, rows: process.stdout.rows } : undefined
);

function stoppedBySignal(): Stopped {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  let heard = (): void => undefined;
  const asked = new Promise<void>((resolve) => { heard = resolve; });
  for (const signal of signals) process.once(signal, heard);
  return { asked, forget: () => { for (const signal of signals) process.off(signal, heard); } };
}

/**
 * `ordewell pair`: pair an iPhone with this computer, and list and remove the
 * paired ones (ADR-0088). The daemon makes the code and pairs the phone; this
 * shows the one and watches its list for the other.
 */
export async function handlePair(subArgs: string[], injectedApi?: ApiClient, given: PairDeps = {}): Promise<void> {
  const deps: Required<PairDeps> = {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: Date.now, terminal: stdoutTerminal, stopped: stoppedBySignal,
    interactive: process.stdin.isTTY === true, ask: askYesNo, ...given, insideRun: given.insideRun ?? Boolean(process.env[RUNNER_MARKER_VARIABLE]),
  };
  const [action, ...rest] = positionals(subArgs);
  if (action !== undefined && !['list', 'remove', 'on', 'off'].includes(action)) fail(`Unknown pair action: "${action}"`, USAGE);
  if (action === 'remove' && subArgs.length < 2) fail(USAGE);
  if (action === 'on' || action === 'off') {
    if (deps.insideRun) fail(REMOTE_ACCESS_REFUSAL);
    if (!deps.interactive) fail('Only a person at this computer can turn remote access on or off: run this in a terminal.');
  }
  const api = await connect(subArgs, injectedApi);
  if (action === 'list') return list(await api.listPhones());
  if (action === 'remove') return remove(api, subArgs, rest.join(' '));
  if (action === 'on' || action === 'off') return turn(api, action === 'on');
  await pair(api, subArgs, deps);
}

/** Turns remote access on or off, for a person who said which (ADR-0088). */
async function turn(api: ApiClient, on: boolean): Promise<void> {
  const phones = await api.listPhones();
  if (!phones.remote) return failOlder();
  if (phones.remote.setIn !== undefined) fail(`${remoteAccessWords(phones)} Change it there and restart Ordewell.`);
  await api.turnRemoteAccess(on);
  console.log(on
    ? `Remote access is on. ${REMOTE_ACCESS_WORDS} Pair a phone with \`ordewell pair\`.`
    : 'Remote access is off. Paired phones stay listed and cannot connect.');
}

const failOlder = (): never => fail('The running Ordewell server is older than this command. Run `ordewell stop --server`, then try again.');

function list({ phones, remote }: PhonesResponse): void {
  if (phones.length === 0) {
    console.log('No phones are paired with this computer. Pair one with `ordewell pair`.');
    return;
  }
  console.log('\nPhones paired with this computer\n');
  for (const phone of phones) {
    console.log(`  ${phone.id}  ${phone.name} · ${lastSeenWords(phone)} · Paired ${new Date(phone.pairedAt).toLocaleDateString()}`);
    if (phone.notices) console.log(`  ${' '.repeat(phone.id.length)}  ${phone.notices}`);
  }
  console.log('\n  Remove one with `ordewell pair remove <id>`.');
  if (remote && !remote.on && remote.setIn === undefined) console.log('  Remote access is off, so none can connect. Turn it on with `ordewell pair on`.');
}

async function remove(api: ApiClient, subArgs: string[], named: string): Promise<void> {
  const { phones } = await api.listPhones();
  // Looked for among the arguments as typed: an id may begin with dashes, as a flag does.
  const byId = phones.filter((phone) => subArgs.includes(phone.id));
  const found = byId.length > 0 ? byId : phones.filter((phone) => phone.name === named);
  const [phone] = found;
  if (!phone) fail(`No phone "${named}" is paired with this computer. \`ordewell pair list\` shows the ones that are.`);
  if (found.length > 1) fail(`${found.length} phones are called "${named}". Remove one by its id:`, ...found.map(({ id, pairedAt }) => `  ${id}  paired ${new Date(pairedAt).toLocaleString()}`));
  await api.removePhone(phone.id);
  console.log(`Removed ${phone.name}. It can no longer reach this computer.`);
}

async function pair(api: ApiClient, subArgs: string[], deps: Required<PairDeps>): Promise<void> {
  const before = await phonesOfRelay(api, subArgs, deps);
  if (!before) return;
  const { sleep, now, terminal, stopped } = deps;
  const known = new Set(before.phones.map((phone) => phone.id));
  const stop = stopped();
  let stopping = false;
  void stop.asked.then(() => { stopping = true; });
  try {
    const invite = await api.pairPhone();
    const next = async (): Promise<boolean> => {
      await Promise.race([sleep(LOOK_MS), stop.asked]);
      return !stopping;
    };
    // Only now: a computer with no phone connects once there is a code to use (ADR-0088).
    if (!await reachRelay(api, invite.id, now, next)) return await putAway(api, invite, known, sleep, now);
    const screen = terminal();
    const tall = showScan(invite.uri, screen);
    // Stopping does not wait for the relay either.
    const typed = await Promise.race([typedLines(api, invite.id), stop.asked.then(() => [])]);
    for (const line of typed) console.log(line);
    showTerms(invite.expires, screen, tall && tall + typed.length);
    const paired = await watch(api, known, invite.expires, now, next).catch(async (error: unknown) => {
      // No longer watching, whatever the reason.
      await api.endInvite(invite.id).catch(() => undefined);
      throw error;
    });
    if (!paired) await putAway(api, invite, known, sleep, now);
  } finally {
    stop.forget();
  }
}

/** True once a phone took the code, which it names; false when `next` says to stop. */
async function watch(api: ApiClient, known: ReadonlySet<string>, expires: number, now: () => number, next: () => Promise<boolean>): Promise<boolean> {
  let connected = true;
  while (await next()) {
    // Read before the clock is: a phone may take the code in its last second.
    const late = now() >= expires * 1000;
    const { phones, link, problem } = await api.listPhones();
    const paired = phones.find((phone) => !known.has(phone.id));
    if (paired) {
      welcome(paired);
      return true;
    }
    if (late) fail('The code expired and no phone was paired. Run `ordewell pair` again for a new one.');
    if (connected !== (link === 'connected')) {
      connected = link === 'connected';
      console.log(connected ? 'Connected to the relay again.' : `${problem ?? 'The connection to the relay was lost.'} Trying again; no phone can pair until it is back.`);
    }
  }
  return false;
}

/**
 * Ends the code of a command that waits no more: nobody would be told which
 * phone took it (ADR-0088). One that has taken it already is still named.
 */
async function putAway(api: ApiClient, { id, expires }: PairPhoneResponse, known: ReadonlySet<string>, sleep: (ms: number) => Promise<void>, now: () => number): Promise<void> {
  process.exitCode = 130;
  const ended = await api.endInvite(id).then((answer) => answer.ended, () => undefined);
  if (ended === undefined) fail(`\nThe code could not be put away. It works until ${clock(expires)}. After that, \`ordewell pair list\` shows whether a phone took it.`);
  if (ended) {
    console.log('\nStopped. The code no longer works.');
    return;
  }
  console.log('\nA phone may just have used the code. Looking for it; Ctrl+C again leaves.');
  for (const until = now() + NAME_WAIT_MS; ; await sleep(LOOK_MS)) {
    const paired = (await api.listPhones()).phones.find((phone) => !known.has(phone.id));
    if (paired) return welcome(paired);
    if (now() >= until) break;
  }
  console.log('No phone was paired.');
}

const clock = (seconds: number): string => new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function welcome({ id, name }: PairedPhoneEntry): void {
  console.log(`\nPaired ${name}.`);
  console.log(`Not your phone? Remove it now: ordewell pair remove ${id}`);
}

/** The phones paired so far, once remote access is on: where it is off a person is asked first. Undefined for a no. */
async function phonesOfRelay(api: ApiClient, subArgs: string[], { interactive, insideRun, ask }: Required<PairDeps>): Promise<PhonesResponse | undefined> {
  const phones = await api.listPhones();
  if (phones.relay !== null) return phones;
  if (phones.problem) {
    const port = resolvePort(subArgs);
    const restart = `ordewell stop --server${port === DEFAULT_PORT ? '' : ` --port ${port}`}`;
    fail(
      phones.problem,
      `Put ORDEWELL_RELAY_URL=wss://<your relay> in ${globalEnvFile()}, then run \`${restart}\` and \`ordewell pair\` again.`,
    );
  }
  if (!phones.remote) failOlder();
  if (insideRun) fail(REMOTE_ACCESS_REFUSAL);
  if (!interactive) fail('Remote access is off. Turn it on with `ordewell pair on`, in a terminal.');
  console.log(`Remote access is off. ${REMOTE_ACCESS_WORDS}`);
  if (await ask('Turn it on?')) return api.turnRemoteAccess(true);
  console.log('Nothing was changed.');
  return undefined;
}

/** True once this computer is connected to its relay, before which no phone can use the code `id`; false when `next` says to stop. */
async function reachRelay(api: ApiClient, id: string, now: () => number, next: () => Promise<boolean>): Promise<boolean> {
  const until = now() + RELAY_WAIT_MS;
  try {
    for (let said = false; ; said = true) {
      const phones = await api.listPhones();
      if (phones.link === 'connected') return true;
      if (now() >= until) fail(`This computer cannot reach its relay, ${phones.relay}, so no phone could use a code. ${phones.problem ?? 'It did not answer.'}`);
      if (!said) console.log('Connecting to the relay...');
      if (!await next()) return false;
    }
  } catch (error) {
    await api.endInvite(id).catch(() => undefined);
    throw error;
  }
}

/**
 * The code to type, under the one to scan. Plain ASCII, which every console
 * draws. A relay that takes no typed codes is said in a line; a daemon that
 * makes none, being older, is not worth one.
 */
async function typedLines(api: ApiClient, id: string): Promise<string[]> {
  try {
    const { code, relay } = await api.typedCode(id);
    return [
      'No camera? Type this code in the app:', '', `    ${groupTypedCode(code).join('  ')}`, '',
      ...(relay === undefined ? [] : [`The app also needs your relay's address: ${relay}`, '']),
    ];
  } catch (error) {
    return error instanceof DaemonRefusal && error.code === 'typed_code_unavailable' ? [error.message, ''] : [];
  }
}

/** The code to scan, or its text alone. Answers how many lines of the screen it takes, if it was drawn. */
function showScan(uri: string, terminal: { columns: number; rows: number } | undefined): number | undefined {
  const code = terminal && terminalQr(uri, terminal.columns);
  console.log(`\nGet the iPhone app: ${IPHONE_APP_URL}`);
  console.log(`\nIn Ordewell on your iPhone, choose Pair a computer. ${code ? 'Scan the code or paste this' : 'Paste this'}:\n`);
  // On a line of its own and unbroken, however the terminal wraps it: that is how it is copied whole.
  console.log(`${uri}\n`);
  if (code) console.log(code.join('\n'));
  else if (terminal) console.log(`The code to scan needs a window ${terminalQrColumns(uri)} columns wide; this one has ${terminal.columns}. Widen it and run \`ordewell pair\` again to scan.`);
  return code?.length;
}

function showTerms(expires: number, terminal: { rows: number } | undefined, tall: number | undefined): void {
  // The three lines printed under it are on the screen with it.
  if (terminal && tall && tall + 3 > terminal.rows) console.log(`If the code does not fit on the screen, make the window ${tall + 3} lines tall or its text smaller.`);
  console.log(`It works once, until ${clock(expires)}. The phone gets full control of your sessions.`);
  console.log('Waiting for a phone. Ctrl+C stops waiting and ends the code.');
}
