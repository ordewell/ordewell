import { existsSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { claimSubplannerNote } from '../claimSubplannerNote';
import { mayBillPerToken } from '../runnerBilling';
import { RUN_SETTINGS_DEFAULTS } from '../runSettingsDefaults';
import { runSettingsOf } from '../SettingsService';
import { perTokenLine, subplannerNoteAbout, subplannerNoteText } from '../subplannerNote';

describe('the note on subplanners for who may pay per token (ADR-0055 D22)', () => {
  it('says what may cost, on which agent, and where each one stops', () => {
    expect(subplannerNoteText(['OpenRouter'], 200_000_000)).toBe('They can use many tokens, and OpenRouter may be billed per token. Each one stops and asks you at 200M tokens.');
    expect(subplannerNoteText(['OpenRouter', 'Codex'], null)).toBe('They can use many tokens, and OpenRouter and Codex may be billed per token. They have no limit.');
    expect(perTokenLine(['OpenRouter'])).toBe('OpenRouter may be billed per token.');
  });

  const router = { id: 'openrouter', name: 'OpenRouter', enabled: true, perToken: true };
  const claude = { id: 'claude-code', name: 'Claude Code', enabled: true };

  it('is about the agents that are on and may be billed per token, and nobody else', () => {
    expect(subplannerNoteAbout(RUN_SETTINGS_DEFAULTS, true, [claude, router])).toEqual([router]);
    expect(subplannerNoteAbout(RUN_SETTINGS_DEFAULTS, true, [claude, { ...router, enabled: false }])).toEqual([]);
  });

  it('says nothing while subplanners are off or not offered', () => {
    expect(subplannerNoteAbout({ ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0 }, true, [router])).toEqual([]);
    expect(subplannerNoteAbout(RUN_SETTINGS_DEFAULTS, false, [router])).toEqual([]);
  });

  it('says nothing to who switched them off after choosing no limit: that choice is kept beside the off', () => {
    expect(subplannerNoteAbout(runSettingsOf({ delegationTokens: 0, delegationUnlimited: true }), true, [router])).toEqual([]);
  });

  it('says it with no limit too, though an older number is kept beside it', () => {
    expect(subplannerNoteAbout(runSettingsOf({ delegationTokens: 5, delegationUnlimited: true }), true, [router])).toEqual([router]);
  });
});

describe('claimSubplannerNote', () => {
  const fresh = () => mkdtempSync(join(tmpdir(), 'subplanner-note-'));

  it('is shown once on a computer, whoever asks again', () => {
    const stateDir = fresh();
    expect(claimSubplannerNote(['openrouter'], { stateDir })).toBe(true);
    expect(claimSubplannerNote(['openrouter'], { stateDir })).toBe(false);
  });

  it('comes again only for an agent it was never about', () => {
    const stateDir = fresh();
    claimSubplannerNote(['openrouter', 'codex:work'], { stateDir });
    expect(claimSubplannerNote(['codex:work'], { stateDir })).toBe(false);
    expect(claimSubplannerNote(['openrouter', 'openai'], { stateDir })).toBe(true);
    expect(claimSubplannerNote(['openrouter', 'openai'], { stateDir })).toBe(false);
  });

  it('is one step under a lock, so two processes that ask at once never win an agent each', () => {
    const stateDir = fresh();
    const lock = join(stateDir, 'subplanner-notes', 'claim.lock');
    const held: boolean[] = [];
    const now = () => { held.push(existsSync(lock)); return 0; };
    expect(claimSubplannerNote(['openrouter', 'openai'], { stateDir, now })).toBe(true);
    expect(held).toEqual([true, true]);
    expect(existsSync(lock)).toBe(false);
  });

  it('claims nothing for nobody', () => {
    expect(claimSubplannerNote([], { stateDir: fresh() })).toBe(false);
  });

  it('is not shown where it cannot be recorded, and does not throw', () => {
    const stateDir = join(fresh(), 'a-file');
    writeFileSync(stateDir, '');
    expect(claimSubplannerNote(['openrouter'], { stateDir })).toBe(false);
  });
});

describe('mayBillPerToken', () => {
  it('is so for a provider runner on a key, wherever its vendor is', () => {
    expect(mayBillPerToken('openrouter', { OPENROUTER_API_KEY: 'k' })).toBe(true);
    expect(mayBillPerToken('google', { GEMINI_API_KEY: 'k' })).toBe(true);
    expect(mayBillPerToken('openai_compatible', { OPENAI_COMPATIBLE_BASE_URL: 'https://gateway.example:4000/v1', OPENAI_COMPATIBLE_API_KEY: 'k' })).toBe(true);
    expect(mayBillPerToken('openai_compatible', { OPENAI_COMPATIBLE_BASE_URL: 'https://gateway.example/v1', OPENAI_COMPATIBLE_API_KEY: 'k' })).toBe(true);
  });

  it.each(['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:1234/v1', 'http://192.168.1.20:8000/v1', 'http://studio.local:1234/v1', 'http://gpubox:8000/v1'])('is not so for a model on this machine or network: %s', (url) => {
    expect(mayBillPerToken('openai_compatible', { OPENAI_COMPATIBLE_BASE_URL: url, OPENAI_COMPATIBLE_API_KEY: 'k' })).toBe(false);
  });

  it('is not so for an endpoint with no key, or a vendor\'s coding plan', () => {
    expect(mayBillPerToken('openai_compatible', { OPENAI_COMPATIBLE_BASE_URL: 'https://gateway.example/v1' })).toBe(false);
    expect(mayBillPerToken('zhipu', { ZHIPU_API_KEY: 'k', ORDEWELL_LENT_ZHIPU_BASE_URL: 'https://api.z.ai/api/coding/paas/v4' })).toBe(false);
  });

  it('is so for an agent Ordewell hands a key, and not for the same agent on its own sign-in', () => {
    expect(mayBillPerToken('grok-build', { OPENROUTER_API_KEY: 'k' })).toBe(true);
    expect(mayBillPerToken('grok-build', {}, { state: 'signed-in' })).toBe(false);
  });

  it('is what a signed-in agent says of itself, and nothing where it does not say', () => {
    expect(mayBillPerToken('codex', {}, { state: 'signed-in', billing: 'per-token' })).toBe(true);
    expect(mayBillPerToken('codex', {}, { state: 'signed-in', billing: 'subscription' })).toBe(false);
    expect(mayBillPerToken('codex', { OPENAI_API_KEY: 'k' }, { state: 'signed-in' })).toBe(false);
    expect(mayBillPerToken('opencode', {}, { state: 'unknown' })).toBe(false);
  });
});
