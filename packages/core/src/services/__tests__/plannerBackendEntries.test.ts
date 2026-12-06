import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { ALL_PROVIDERS, CLI_PROVIDERS, getProviderMeta, isCliProvider, plannerBackendEntries, runnerForProvider, HARNESS_PLANNER_REASON, HARNESS_PLANNER_UNAVAILABLE_REASON, type PlannerUsability } from '../ProviderRegistry';
import { VENDORS } from '../apiProviders';
import { CONNECTORS } from '../harness/connectors';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { builtinPlannerBackends } from '../plannerBackends';
import { addRunnerAccount } from '../RunnerAccounts';
import { homeEnv, setEnv } from '../../testEnv';

describe('plannerBackendEntries', () => {
  it('lists harness planners first, then configured vendors in PROVIDER_PRIORITY order', () => {
    const entries = plannerBackendEntries({}, ['anthropic', 'openrouter']);
    expect(entries.map((e) => e.id)).toEqual([
      'claude-code', 'codex', 'opencode', 'pi', 'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code', 'openrouter', 'anthropic',
    ]);
    expect(entries.map((e) => e.kind)).toEqual([
      ...CLI_PROVIDERS.map(() => 'harness'), 'vendor', 'vendor',
    ]);
  });

  it('labels harness planners with the no-key reason and their runner when usable', () => {
    const usable = (): PlannerUsability => ({ usable: true });
    const entries = plannerBackendEntries(
      { 'claude-code': usable(), codex: usable(), opencode: usable() },
      [],
    );
    const claude = entries[0];
    expect(claude).toMatchObject({
      id: 'claude-code', label: 'Claude Code', kind: 'harness',
      runner: 'claude-code', usable: true, reason: HARNESS_PLANNER_REASON,
    });
    expect(entries.map((e) => e.runner)).toEqual(['claude-code', 'codex', 'opencode', 'pi', 'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code']);
  });

  it('keeps an unusable harness planner listed with the reason it was given', () => {
    const entries = plannerBackendEntries(
      { codex: { usable: false, reason: 'codex is not installed or is not on PATH.' } },
      [],
    );
    const codex = entries.find((e) => e.id === 'codex')!;
    expect(codex).toMatchObject({ usable: false, reason: 'codex is not installed or is not on PATH.' });
  });

  it('treats a runner absent from the usability map as unusable, with an accurate reason', () => {
    const codex = plannerBackendEntries({}, []).find((e) => e.id === 'codex')!;
    expect(codex.usable).toBe(false);
    expect(codex.reason).toBe(HARNESS_PLANNER_UNAVAILABLE_REASON);
  });

  it('keeps a signed-out harness planner offered, carrying the verdict and its login as the reason', () => {
    const auth = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
    const claude = plannerBackendEntries({ 'claude-code': { usable: true, auth } }, [])
      .find((e) => e.id === 'claude-code')!;

    expect(claude.usable).toBe(true);
    expect(claude.auth).toEqual(auth);
    expect(claude.reason).toBe('not logged in');
  });

  it('says in words that a signed-in agent is signed in', () => {
    const auth = { state: 'signed-in' as const, loginCommand: ['claude', 'auth', 'login'] };
    const claude = plannerBackendEntries({ 'claude-code': { usable: true, auth } }, [])
      .find((e) => e.id === 'claude-code')!;

    expect(claude.auth).toEqual(auth);
    expect(claude.reason).toBe('signed in · no API key needed');
  });

  it('says in words that an agent with no status command was not checked', () => {
    const codex = plannerBackendEntries({ codex: { usable: true, auth: { state: 'unknown' } } }, [])
      .find((e) => e.id === 'codex')!;
    expect(codex.reason).toBe('sign-in not checked · no API key needed');
  });

  it('says Grok Build plans on an OpenRouter key, never that it needs none', () => {
    // Its planner starts in a home of its own, where its grok.com sign-in is not (ADR-0060).
    for (const auth of [undefined, { state: 'unknown' as const }, { state: 'signed-in' as const, loginCommand: ['grok', 'login'] }]) {
      const grok = plannerBackendEntries({ 'grok-build': { usable: true, ...(auth ? { auth } : {}) } }, [])
        .find((e) => e.id === 'grok-build')!;
      expect(grok.reason).toBe('coding agent · needs an OpenRouter key');
    }
  });

  it('names the keys Kimi Code and DeepSeek Harness plan on, as their key routes reach them', () => {
    const entries = plannerBackendEntries({ 'kimi-code': { usable: true }, 'deepseek-harness': { usable: true, auth: { state: 'unknown' } } }, []);
    const reason = (id: string) => entries.find((e) => e.id === id)!.reason;
    expect(reason('kimi-code')).toBe('coding agent · needs an OpenAI-compatible provider key');
    expect(reason('deepseek-harness')).toBe('coding agent · needs a DeepSeek or OpenRouter key');
  });

  it('offers vendors with their API-key variable as the reason, always usable', () => {
    const vendors = plannerBackendEntries({}, ['openrouter', 'google'])
      .filter((e) => e.kind === 'vendor');
    expect(vendors).toEqual([
      { id: 'openrouter', label: 'OpenRouter', kind: 'vendor', usable: true, reason: 'OPENROUTER_API_KEY' },
      { id: 'google', label: 'Google Gemini', kind: 'vendor', usable: true, reason: 'GEMINI_API_KEY' },
    ]);
  });

  it('lists only the harness planners when nothing is configured', () => {
    const entries = plannerBackendEntries({}, []);
    expect(entries.every((e) => e.kind === 'harness')).toBe(true);
    expect(entries).toHaveLength(CLI_PROVIDERS.length);
  });
});

describe('the planner backend id space', () => {
  // A runner that can plan is a backend under its runner id, beside the
  // vendors: one sharing a vendor's id would replace it in ALL_PROVIDERS, and a
  // runner that cannot plan yet would on the day it can. So only the built-in
  // runner's, which never plan, take a vendor's id, each its own provider's (ADR-0009).
  it('gives a vendor\'s id to no runner but the built-in runner on that vendor', () => {
    const runners = new Set([...BUILTIN_MANIFESTS.map((manifest) => manifest.name), ...Object.keys(CONNECTORS)]);
    const byName = new Map(BUILTIN_MANIFESTS.map((manifest) => [manifest.name, manifest]));

    expect(runners).toContain('copilot-cli');
    for (const vendor of Object.keys(VENDORS).filter((id) => runners.has(id))) {
      expect(byName.get(vendor)?.runner, vendor).toEqual({ inProcess: true, provider: vendor });
      expect(CONNECTORS[vendor]?.plans, vendor).toBe(false);
      expect(ALL_PROVIDERS[vendor as keyof typeof VENDORS], vendor).toBe(VENDORS[vendor as keyof typeof VENDORS]);
    }
    for (const manifest of BUILTIN_MANIFESTS.filter((m) => !m.runner.inProcess)) expect(Object.keys(VENDORS), manifest.name).not.toContain(manifest.name);
  });
});

describe("an account's planner (ADR-0082)", () => {
  it("is offered right after its agent's, labelled with the account, from the user's accounts", () => {
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-planner-accounts-'))));
    try {
      addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      const entries = plannerBackendEntries({ 'claude-code:work': { usable: true } }, []);
      expect(entries.slice(0, 3).map((e) => [e.id, e.label, e.runner, e.usable])).toEqual([
        ['claude-code', 'Claude Code', 'claude-code', false],
        ['claude-code:work', 'Claude Code · Work', 'claude-code:work', true],
        ['codex', 'Codex', 'codex', false],
      ]);
      expect(getProviderMeta('claude-code:work')).toMatchObject({ label: 'Claude Code · Work', runnerId: 'claude-code:work' });
      expect(isCliProvider('claude-code:work')).toBe(true);
      expect(runnerForProvider('claude-code:work')).toBe('claude-code:work');
    } finally {
      restore();
    }
  });

  it('is a planner only for an agent that plans and takes accounts', () => {
    expect(getProviderMeta('opencode:work')).toBeUndefined();
    expect(getProviderMeta('anthropic:work')).toBeUndefined();
  });

  it('leaves no planner chosen meaning no planner, as before accounts', () => {
    expect(getProviderMeta(undefined)).toBeUndefined();
    expect(runnerForProvider(undefined)).toBeNull();
    expect(isCliProvider(undefined)).toBe(false);
  });

  it("is listed by a renderer from the accounts the daemon sent, with no store of its own", () => {
    const entries = builtinPlannerBackends({}, [], [{ runner: 'codex', id: 'home', runnerId: 'codex:home', label: 'Home' }]);
    expect(entries.map((e) => e.id).slice(0, 4)).toEqual(['claude-code', 'codex', 'codex:home', 'opencode']);
    expect(entries[2].label).toBe('Codex · Home');
  });
});

