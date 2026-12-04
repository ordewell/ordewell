import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, setEnv } from '../../testEnv';
import { runnerSignIn } from '../runnerAuth';
import { describeSignIn, HEADLESS_CLI_SIGN_IN } from '../signInHint';
import {
  accountEnv,
  accountManifest,
  accountSignIn,
  addRunnerAccount,
  findRunnerAccount,
  listRunnerAccounts,
  removeRunnerAccount,
  renameRunnerAccount,
  type RunnerAccount,
  RunnerAccountError,
  runnerAccountSupport,
} from '../RunnerAccounts';

let home: string;
let restore: () => void;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-accounts-'));
  restore = setEnv(homeEnv(home));
});
afterEach(() => restore());

describe('the runner account store', () => {
  it('starts empty, with no file written', () => {
    expect(listRunnerAccounts()).toEqual([]);
    expect(existsSync(join(home, '.ordewell', 'accounts.json'))).toBe(false);
  });

  it('adds an account under its own id, in a folder Ordewell creates under ~/.ordewell/accounts', () => {
    const account = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const folder = join(home, '.ordewell', 'accounts', 'claude-code', 'work');
    expect(account).toEqual({ runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work', home: folder });
    expect(statSync(folder).isDirectory()).toBe(true);
    expect(listRunnerAccounts()).toEqual([account]);
    expect(findRunnerAccount('claude-code:work')).toEqual(account);
    expect(findRunnerAccount('claude-code')).toBeUndefined();
  });

  it('keeps what it holds in ~/.ordewell/accounts.json, read back by a later process', () => {
    addRunnerAccount({ runner: 'codex', label: 'Personal login' });
    const saved = JSON.parse(readFileSync(join(home, '.ordewell', 'accounts.json'), 'utf8')) as unknown;
    expect(saved).toEqual({
      version: 1,
      accounts: [{ runner: 'codex', id: 'personal-login', label: 'Personal login', home: join(home, '.ordewell', 'accounts', 'codex', 'personal-login') }],
    });
  });

  it('points an account at an existing folder, with ~ read as the home', () => {
    mkdirSync(join(home, '.claude-personal'));
    const account = addRunnerAccount({ runner: 'claude-code', label: 'Personal', home: '~/.claude-personal' });
    expect(account.home).toBe(join(home, '.claude-personal'));
    expect(account.id).toBe('personal');
  });

  it('gives a second account whose label makes the same id an id of its own', () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    expect(addRunnerAccount({ runner: 'claude-code', label: 'Work!' }).id).toBe('work-2');
    // Another agent's account may share the id: the runner id tells them apart.
    expect(addRunnerAccount({ runner: 'codex', label: 'Work' }).runnerId).toBe('codex:work');
  });

  it('takes an id the caller chose, and refuses one already taken or not a plain lowercase name', () => {
    expect(addRunnerAccount({ runner: 'claude-code', label: 'Day job', id: 'job' }).runnerId).toBe('claude-code:job');
    expect(() => addRunnerAccount({ runner: 'claude-code', label: 'Other', id: 'job' })).toThrow(/already has an account "job"/);
    expect(() => addRunnerAccount({ runner: 'claude-code', label: 'Other', id: 'Has Space' })).toThrow(RunnerAccountError);
  });

  it('refuses an agent with no proven account support, and names the ones that have it', () => {
    expect(runnerAccountSupport('claude-code')).toEqual({ homeVariable: 'CLAUDE_CONFIG_DIR', defaultHome: '~/.claude' });
    expect(runnerAccountSupport('codex')).toEqual({ homeVariable: 'CODEX_HOME', defaultHome: '~/.codex' });
    expect(runnerAccountSupport('pi')).toEqual({ homeVariable: 'PI_CODING_AGENT_DIR', defaultHome: '~/.pi/agent' });
    expect(runnerAccountSupport('qwen-code')).toEqual({ homeVariable: 'QWEN_HOME', defaultHome: '~/.qwen' });
    expect(runnerAccountSupport('kimi-code')).toEqual({ homeVariable: 'KIMI_CODE_HOME', defaultHome: '~/.kimi-code' });
    for (const unproven of ['opencode', 'copilot-cli', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build']) {
      expect(runnerAccountSupport(unproven)).toBeUndefined();
    }
    expect(() => addRunnerAccount({ runner: 'opencode', label: 'Work' })).toThrow(/OpenCode has no accounts in Ordewell: only Claude Code, Codex, Pi, Qwen Code and Kimi Code do/);
  });

  it("refuses the agent's own default folder, which is the plain runner's sign-in", () => {
    expect(() => addRunnerAccount({ runner: 'claude-code', label: 'Main', home: '~/.claude' })).toThrow("~/.claude is Claude Code's default sign-in, which the plain Claude Code runner already uses: choose another folder.");
    expect(() => addRunnerAccount({ runner: 'pi', label: 'Main', home: '~/.pi/agent' })).toThrow(/default sign-in/);
    expect(() => addRunnerAccount({ runner: 'qwen-code', label: 'Main', home: '~/.qwen' })).toThrow(/default sign-in/);
    expect(() => addRunnerAccount({ runner: 'kimi-code', label: 'Main', home: '~/.kimi-code' })).toThrow(/default sign-in/);
  });

  it("refuses a link that leads to the agent's default folder, made or not yet made", () => {
    mkdirSync(join(home, '.claude'));
    symlinkSync(join(home, '.claude'), join(home, 'alias'));
    expect(() => addRunnerAccount({ runner: 'claude-code', label: 'Main', home: '~/alias' })).toThrow(/default sign-in/);
    // A link to ~/.codex, which this home has not made yet.
    symlinkSync(join(home, '.codex'), join(home, 'codex-alias'));
    expect(() => addRunnerAccount({ runner: 'codex', label: 'Main', home: '~/codex-alias' })).toThrow(/default sign-in/);
    expect(() => addRunnerAccount({ runner: 'claude-code', label: 'Sub', home: '~/alias/sub/..' })).toThrow(/default sign-in/);
    expect(listRunnerAccounts()).toEqual([]);
  });

  it('refuses a link that leads to a folder another account already uses', () => {
    const first = addRunnerAccount({ runner: 'codex', label: 'A', home: '~/codex-a' });
    symlinkSync(first.home, join(home, 'codex-b'));
    expect(() => addRunnerAccount({ runner: 'codex', label: 'B', home: '~/codex-b' })).toThrow(/already uses/);
  });

  it('refuses a folder another account of the same agent already uses', () => {
    addRunnerAccount({ runner: 'codex', label: 'A', home: '~/codex-a' });
    expect(() => addRunnerAccount({ runner: 'codex', label: 'B', home: '~/codex-a' })).toThrow(/already uses/);
  });

  it('refuses an empty label and a relative folder', () => {
    expect(() => addRunnerAccount({ runner: 'codex', label: '  ' })).toThrow(/needs a name/);
    expect(() => addRunnerAccount({ runner: 'codex', label: 'Rel', home: 'relative/dir' })).toThrow(/absolute/);
  });

  it('renames an account without changing its id, so plans that name it keep working', () => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const renamed = renameRunnerAccount('claude-code:work', 'Acme');
    expect(renamed).toMatchObject({ runnerId: 'claude-code:work', label: 'Acme' });
    expect(findRunnerAccount('claude-code:work')?.label).toBe('Acme');
    expect(() => renameRunnerAccount('claude-code:gone', 'X')).toThrow(/No account/);
  });

  it('forgets a removed account and never deletes its folder', () => {
    const account = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    writeFileSync(join(account.home, '.claude.json'), '{}');
    expect(removeRunnerAccount('claude-code:work')).toEqual(account);
    expect(listRunnerAccounts()).toEqual([]);
    expect(existsSync(join(account.home, '.claude.json'))).toBe(true);
    expect(() => removeRunnerAccount('claude-code:work')).toThrow(/No account/);
  });

  it("is the variable that moves the agent's sign-in, set to the account's folder", () => {
    const account = addRunnerAccount({ runner: 'codex', label: 'Work' });
    expect(accountEnv('codex:work')).toEqual({ CODEX_HOME: account.home });
    // The plain id is the default sign-in: nothing is added.
    expect(accountEnv('codex')).toEqual({});
  });

  it("runs the agent's own login where it has one, under the account's folder", () => {
    const kimi = addRunnerAccount({ runner: 'kimi-code', label: 'Work' });
    expect(accountSignIn(kimi)).toEqual({ login: ['kimi', 'login'] });
  });

  // The folders are literal, so each platform's rule is checked on any host.
  const held = (runner: string, folder: string): RunnerAccount => ({ runner, id: 'work', runnerId: `${runner}:work`, label: 'Work', home: folder });

  it('names the sign-in by hand, with the folder set as a POSIX shell sets it, for an agent Ordewell runs no login for', () => {
    expect(accountSignIn(held('pi', '/home/ana/pi work'), 'linux')).toEqual({
      byHand: "With PI_CODING_AGENT_DIR='/home/ana/pi work' set, run pi auth login <provider>, or set the provider's API key.",
    });
    expect(accountSignIn(held('qwen-code', '/home/ana/.qwen-work'), 'darwin')).toEqual({ byHand: 'With QWEN_HOME=/home/ana/.qwen-work set, run qwen and sign in there.' });
  });

  it('shows the folder plainly on Windows, apart from any shell syntax, since cmd and PowerShell read quotes and variables apart', () => {
    expect(accountSignIn(held('pi', 'C:\\Users\\Ana\\pi work'), 'win32')).toEqual({
      byHand: "With PI_CODING_AGENT_DIR set to C:\\Users\\Ana\\pi work, run pi auth login <provider>, or set the provider's API key.",
    });
    const qwen = held('qwen-code', "C:\\Users\\Ana's\\qwen");
    expect(accountSignIn(qwen, 'win32')).toEqual({ byHand: "With QWEN_HOME set to C:\\Users\\Ana's\\qwen, run qwen and sign in there." });
    expect(describeSignIn(runnerSignIn(accountManifest(qwen, 'win32')!), HEADLESS_CLI_SIGN_IN)).toBe(
      "Qwen Code · Work is not signed in. Run ordewell key set openrouter <key> (or any OpenAI-compatible provider) to hand it a key, or with QWEN_HOME set to C:\\Users\\Ana's\\qwen, run qwen and sign in there.",
    );
  });

  it("names the account's folder in its runner row's hint, never the bare command that signs in the default folder", () => {
    expect(describeSignIn(runnerSignIn(accountManifest(held('qwen-code', '/home/ana/.qwen-work'), 'linux')!), HEADLESS_CLI_SIGN_IN)).toBe(
      'Qwen Code · Work is not signed in. Run ordewell key set openrouter <key> (or any OpenAI-compatible provider) to hand it a key, or with QWEN_HOME=/home/ana/.qwen-work set, run qwen and sign in there.',
    );
    expect(describeSignIn(runnerSignIn(accountManifest(held('pi', '/home/ana/pi work'), 'linux')!), HEADLESS_CLI_SIGN_IN)).toBe(
      "Pi · Work is not signed in. With PI_CODING_AGENT_DIR='/home/ana/pi work' set, run pi auth login <provider>, or set the provider's API key.",
    );
  });

  it('refuses the env of an account this machine does not hold, rather than run on the default sign-in', () => {
    expect(() => accountEnv('codex:gone')).toThrow(/No account "gone" for Codex on this machine/);
  });

  it('reads a file another process changed', () => {
    addRunnerAccount({ runner: 'codex', label: 'Work' });
    const file = join(home, '.ordewell', 'accounts.json');
    writeFileSync(file, JSON.stringify({ version: 1, accounts: [] }));
    expect(listRunnerAccounts()).toEqual([]);
  });

  it('skips an entry it cannot read, and an unreadable file reads as none', () => {
    const file = join(home, '.ordewell', 'accounts.json');
    mkdirSync(join(home, '.ordewell'), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, accounts: [{ runner: 'codex', id: 'ok', label: 'Ok', home: join(home, 'ok') }, { runner: 'codex', id: 'BAD id' }, { runner: 'opencode', id: 'x', label: 'X', home: join(home, 'x') }] }));
    expect(listRunnerAccounts().map((account) => account.runnerId)).toEqual(['codex:ok']);
    writeFileSync(file, '{not json');
    expect(listRunnerAccounts()).toEqual([]);
  });

  it('never writes over a file it could not read, which would drop every account in it', () => {
    const file = join(home, '.ordewell', 'accounts.json');
    mkdirSync(join(home, '.ordewell'), { recursive: true });
    const handEdited = '{"version":1,"accounts":[{"runner":"claude-code","id":"work","label":"Work","home":"/w"},{"runner":"codex","id":"personal","label":"Personal","home":"/p"},]}';
    writeFileSync(file, handEdited);
    expect(() => addRunnerAccount({ runner: 'pi', label: 'Lab' })).toThrow(/could not be read, so it will not be overwritten/);
    expect(readFileSync(file, 'utf8')).toBe(handEdited);
  });

  it('keeps the entries it cannot use when it saves, such as another version\'s agent', () => {
    const file = join(home, '.ordewell', 'accounts.json');
    mkdirSync(join(home, '.ordewell'), { recursive: true });
    const newer = { runner: 'future-agent', id: 'work', label: 'Work', home: join(home, 'future') };
    writeFileSync(file, JSON.stringify({ version: 1, accounts: [newer] }));
    addRunnerAccount({ runner: 'codex', label: 'Lab' });
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { accounts: unknown[] };
    expect(saved.accounts).toContainEqual(newer);
    expect(listRunnerAccounts().map((account) => account.runnerId)).toEqual(['codex:lab']);
  });

  it("refuses a name another account of the same agent holds, in any case, so pickers never show two equal rows", () => {
    addRunnerAccount({ runner: 'codex', label: 'Work' });
    expect(() => addRunnerAccount({ runner: 'codex', label: ' work ' })).toThrow(/Codex already has an account named "Work"/);
    addRunnerAccount({ runner: 'codex', label: 'Personal' });
    expect(() => renameRunnerAccount('codex:personal', 'WORK')).toThrow(/Codex already has an account named "Work"/);
    expect(renameRunnerAccount('codex:work', 'work').label).toBe('work');
    expect(addRunnerAccount({ runner: 'claude-code', label: 'Work' }).runnerId).toBe('claude-code:work');
    expect(listRunnerAccounts().map((account) => account.label)).toEqual(['work', 'Personal', 'Work']);
  });
});
