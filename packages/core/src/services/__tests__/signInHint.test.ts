import { afterEach, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import { addRunnerAccount, runnerAccountsFile } from '../RunnerAccounts';
import { describeLoginStillBlocked, describeRunnerSignIn, describeSignIn, describeSignInWays, signInAction, signInOfVerdict } from '../signInHint';
import { rewordSignIn, runnerSignIn, signedOutFromFailure } from '../runnerAuth';
import { HEADLESS_CLI_COMMANDS, TERMINAL_UI_COMMANDS } from '../plannerReadiness';
import { CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';

// The literal sentences a person reads when an agent is signed out, per
// runner: one source builds them, so these pin every surface's wording.
const TERMINAL: Record<string, string> = {
  'claude-code': 'Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login.',
  codex: 'Codex is not signed in. Sign in with /login codex, or run codex login.',
  opencode: 'OpenCode is not signed in. Run opencode auth login and choose a provider.',
  'copilot-cli': 'GitHub Copilot CLI is not signed in. Sign in with /login copilot-cli, or run copilot login.',
  'cursor-agent': 'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.',
  cline: 'Cline is not signed in. Sign in with /login cline, or run cline auth.',
  'qwen-code': 'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.',
  // goose's login sets up a provider, and Ordewell runs it: named once, as what is missing. Ordewell's OpenRouter key stands in for one.
  goose: 'goose has no provider set up. Set it up with /login goose, or run goose configure, or run /key-set and choose OpenRouter to hand it a key.',
  'gemini-cli': 'Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a paid key, or run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there).',
};

const HEADLESS: Record<string, string> = {
  'claude-code': 'Claude Code is not signed in. Run claude auth login to sign in.',
  codex: 'Codex is not signed in. Run codex login to sign in.',
  opencode: 'OpenCode is not signed in. Run opencode auth login and choose a provider.',
  'copilot-cli': 'GitHub Copilot CLI is not signed in. Run copilot login to sign in.',
  'cursor-agent': 'Cursor is not signed in. Run cursor-agent login to sign in.',
  cline: 'Cline is not signed in. Run cline auth to sign in.',
  'qwen-code': 'Qwen Code is not signed in. Run ordewell key set openrouter <key> (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.',
  goose: 'goose has no provider set up. Run goose configure to set it up, or run ordewell key set openrouter <key> to hand it a key.',
  'gemini-cli': 'Gemini CLI is not signed in. Run ordewell key set google <key> to hand it a paid key, or run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there).',
};

describe('the sign-in hint', () => {
  describe('for a runner account (ADR-0082)', () => {
    // The agent's bare command signs in its default folder, never the account's.
    const signIn = () => {
      addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      return runnerSignIn('claude-code:work')!;
    };
    afterEach(() => { fs.rmSync(runnerAccountsFile(), { force: true }); });

    it('names only the terminal UI\'s account-aware login', () => {
      expect(describeSignIn(signIn(), TERMINAL_UI_COMMANDS)).toBe('Claude Code · Work is not signed in. Sign in with /login claude-code:work.');
    });

    it('names the headless CLI\'s account login, not the agent\'s own command', () => {
      expect(describeSignIn(signIn(), HEADLESS_CLI_COMMANDS)).toBe('Claude Code · Work is not signed in. Sign in with ordewell accounts login claude-code:work.');
    });
  });

  it.each(Object.keys(TERMINAL))('names the way in from the terminal UI for %s', (runner) => {
    const signIn = runnerSignIn(runner);
    expect(signIn && describeSignIn(signIn, TERMINAL_UI_COMMANDS)).toBe(TERMINAL[runner]);
  });

  it.each(Object.keys(HEADLESS))('names the agent\'s own command from the headless CLI for %s', (runner) => {
    const signIn = runnerSignIn(runner);
    expect(signIn && describeSignIn(signIn, HEADLESS_CLI_COMMANDS)).toBe(HEADLESS[runner]);
  });

  it('offers the login Ordewell can run, else the key entry, else nothing to press', () => {
    expect(signInAction(runnerSignIn('cursor-agent'))).toBe('login');
    expect(signInAction(runnerSignIn('claude-code'))).toBe('login');
    expect(signInAction(runnerSignIn('qwen-code'))).toBe('key');
    expect(signInAction(runnerSignIn('gemini-cli'))).toBe('key');
    expect(signInAction(runnerSignIn('opencode'))).toBeNull();
    expect(signInAction(undefined)).toBeNull();
  });

  it('rides on the verdict a failed turn leaves, so every surface that reads the verdict can word it', () => {
    const auth = signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Cursor is not signed in.');
    expect(auth?.signIn && describeSignIn(auth.signIn, TERMINAL_UI_COMMANDS)).toBe(TERMINAL['cursor-agent']);
    expect(auth?.loginCommand).toEqual(['cursor-agent', 'login']);
  });

  it.each(Object.keys(TERMINAL))('rewords %s\'s terminal hint for the headless CLI inside a longer message', (runner) => {
    const said = `${TERMINAL[runner]} Then try again.\n\nNot logged in`;
    expect(rewordSignIn(said, TERMINAL_UI_COMMANDS, HEADLESS_CLI_COMMANDS)).toBe(`${HEADLESS[runner]} Then try again.\n\nNot logged in`);
  });

  // A window whose ways in are buttons, as the desktop app's welcome is: no composer takes /login there.
  it('words a surface whose ways in are buttons it names, with its own verb for the key entry', () => {
    const buttons = { login: () => 'the Log in button', chooseKey: (_provider: string, label: string) => `the Set API key… button and choose ${label}`, keyVerb: 'use' };
    expect(describeSignInWays(runnerSignIn('codex')!, buttons)).toBe('Sign in with the Log in button, or run codex login.');
    expect(describeSignInWays(runnerSignIn('gemini-cli')!, buttons)).toBe('Use the Set API key… button and choose Google Gemini to hand it a paid key, or run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there).');
  });

  it('names only the ways in where the agent may be signed in already', () => {
    expect(describeSignInWays(runnerSignIn('cursor-agent')!, TERMINAL_UI_COMMANDS)).toBe('Sign in with /login cursor-agent, or run cursor-agent login.');
    expect(describeSignInWays(runnerSignIn('gemini-cli')!, TERMINAL_UI_COMMANDS)).toBe('Run /key-set and choose Google Gemini to hand it a paid key, or run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there).');
    expect(describeSignInWays({ runner: 'x', label: 'X' }, TERMINAL_UI_COMMANDS)).toBe('');
  });

  it('says what a runner row carries: the hint when signed out, the login when unknown, else nothing', () => {
    const cursor = runnerSignIn('cursor-agent')!;
    const qwen = runnerSignIn('qwen-code')!;
    expect(describeRunnerSignIn({ state: 'signed-out', signIn: cursor }, TERMINAL_UI_COMMANDS)).toBe(TERMINAL['cursor-agent']);
    expect(describeRunnerSignIn({ state: 'signed-out', signIn: qwen }, TERMINAL_UI_COMMANDS)).toBe(TERMINAL['qwen-code']);
    expect(describeRunnerSignIn({ state: 'unknown', signIn: cursor }, TERMINAL_UI_COMMANDS)).toBe('Sign in with /login cursor-agent, or run cursor-agent login.');
    // A key or a by-hand route is no news for an agent that may be signed in already.
    expect(describeRunnerSignIn({ state: 'unknown', signIn: qwen }, TERMINAL_UI_COMMANDS)).toBeNull();
    expect(describeRunnerSignIn({ state: 'signed-in', signIn: cursor }, TERMINAL_UI_COMMANDS)).toBeNull();
    // Signed out with no way in: an alarm with nowhere to send the person is noise.
    expect(describeRunnerSignIn({ state: 'signed-out', signIn: { runner: 'x', label: 'X' } }, TERMINAL_UI_COMMANDS)).toBeNull();
    expect(describeRunnerSignIn({ state: 'signed-out' }, TERMINAL_UI_COMMANDS)).toBeNull();
    expect(describeRunnerSignIn(undefined, TERMINAL_UI_COMMANDS)).toBeNull();
  });

  it('reads the ways in off a verdict, or its bare login command where it carries none', () => {
    const cursor = runnerSignIn('cursor-agent')!;
    expect(signInOfVerdict('cursor-agent', 'Cursor', { signIn: cursor, loginCommand: ['other'] })).toBe(cursor);
    expect(signInOfVerdict('codex', 'Codex', { loginCommand: ['codex', 'login'] })).toEqual({ runner: 'codex', label: 'Codex', login: ['codex', 'login'] });
    expect(signInOfVerdict('codex', 'Codex', { loginCommand: [] })).toEqual({ runner: 'codex', label: 'Codex' });
    expect(signInOfVerdict('codex', 'Codex', undefined)).toBeUndefined();
  });

  it('re-words a keyless Cline\'s setup for the headless CLI, as it does a sign-out', () => {
    const said = 'Cline has no provider API key Ordewell can hand it. Set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough. Then try again.';
    expect(rewordSignIn(said, TERMINAL_UI_COMMANDS, HEADLESS_CLI_COMMANDS)).toBe(
      'Cline has no provider API key Ordewell can hand it. Run cline auth and choose an API provider and enter its key; an account sign-in alone is not enough. Then try again.',
    );
  });

  it('words a finished setup that still left no key as Ordewell\'s, and a real sign-out as the agent\'s', () => {
    const cline = { runner: 'cline', label: 'Cline', login: ['cline', 'auth'] };
    expect(describeLoginStillBlocked('Cline', { ...cline, needsKey: true }, TERMINAL_UI_COMMANDS)).toBe(
      'The Cline setup finished, but Ordewell still has no provider API key it can hand Cline. Set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough.',
    );
    expect(describeLoginStillBlocked('Cline', cline, TERMINAL_UI_COMMANDS)).toBe('Cline still reports not logged in.');
    expect(describeLoginStillBlocked('Cursor', undefined, TERMINAL_UI_COMMANDS)).toBe('Cursor still reports not logged in.');
    expect(describeLoginStillBlocked('goose', runnerSignIn('goose'), TERMINAL_UI_COMMANDS)).toBe('goose still has no provider set up.');
  });

  it('leaves a message that names no sign-in as it was', () => {
    expect(rewordSignIn('The tests are red.', TERMINAL_UI_COMMANDS, HEADLESS_CLI_COMMANDS)).toBe('The tests are red.');
  });

  it('knows no way in for a runner it does not ship', () => {
    expect(runnerSignIn('no-such-agent')).toBeUndefined();
  });
});
