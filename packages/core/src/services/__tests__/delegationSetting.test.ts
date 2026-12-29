import { describe, expect, it } from 'vitest';
import { DELEGATION_NETWORK_RISK, DELEGATION_RISK, delegationDepthSummary, delegationSummary, limitHint, limitLine, limitWarning, parseDelegation, readLimit, SUBPLANNER_CHILD, SUBPLANNER_SCOPE, turnSubplannersOn } from '../runSettingsText';
import { RUN_SETTINGS_DEFAULTS, RunSettingsError, SettingsService, runSettingsOf } from '../SettingsService';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sessionRuntimeSettings } from '../createSession';
import { subplannerLimit } from '../runSettingsDefaults';
import { makeSession, testWorkspace } from './sessionTestKit';
import { task } from './supervisorTestKit';

/**
 * Delegation is a run setting, on by default at the limit every surface
 * offers, and a saved 0 is the person's own off (ADR-0055 D21).
 */

describe('the delegation setting (ADR-0055 D21)', () => {
  it('is on by default, at 200 million tokens for each subplanner', () => {
    expect(RUN_SETTINGS_DEFAULTS.delegationTokens).toBe(200_000_000);
    expect(subplannerLimit(runSettingsOf({}))).toBe(200_000_000);
    const session = makeSession({ settings: () => sessionRuntimeSettings({}) });
    expect(session.mandate().grants.has('delegate')).toBe(true);
    session.destroy();
  });

  it('stays off for who switched it off, whatever else they save and however often it is read', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    new SettingsService(file).updateRunSettings({ delegationTokens: 0 });
    new SettingsService(file).updateRunSettings({ autorun: true, delegationDepth: 3 });
    expect(new SettingsService(file).getRunSettings().delegationTokens).toBe(0);
    const session = makeSession({ settings: () => sessionRuntimeSettings(new SettingsService(file).getAll()) });
    expect(session.mandate().grants.has('delegate')).toBe(false);
    session.destroy();
  });

  it('writes nothing of itself into a file that never named it, so the file still tells untouched from off', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    new SettingsService(file).updateRunSettings({ autorun: true });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ autorun: true });
    expect(new SettingsService(file).getRunSettings().delegationTokens).toBe(200_000_000);
  });

  it('saves a budget, reads it back, and takes 0 for off', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    const service = new SettingsService(file);

    expect(service.updateRunSettings({ delegationTokens: 5_000_000 }).delegationTokens).toBe(5_000_000);
    expect(new SettingsService(file).getRunSettings().delegationTokens).toBe(5_000_000);
    expect(service.updateRunSettings({ delegationTokens: 0 }).delegationTokens).toBe(0);
  });

  it.each([-1, 1.5])('refuses %s and saves nothing', (delegationTokens) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    const service = new SettingsService(file);

    expect(() => service.updateRunSettings({ delegationTokens })).toThrow(RunSettingsError);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reads a hand-edited value it cannot use as off: somebody meant something by it, and it may be off', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ delegationTokens: 'lots' }));

    expect(new SettingsService(file).getRunSettings().delegationTokens).toBe(0);
  });

  describe('no limit (ADR-0056 M5)', () => {
    const service = () => new SettingsService(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json'));

    it('is a choice of its own: on, with a number beside it that only tells an older client so', () => {
      const settings = service();
      const run = settings.updateRunSettings({ delegationUnlimited: true });
      expect(run).toMatchObject({ delegationUnlimited: true, delegationTokens: 200_000_000, delegationBudget: 200_000_000 });
      expect(subplannerLimit(run)).toBeNull();
    });

    it('keeps the number the person had, for when they take it back', () => {
      const settings = service();
      settings.updateRunSettings({ delegationTokens: 30_000_000 });
      const run = settings.updateRunSettings({ delegationUnlimited: true });
      expect(run).toMatchObject({ delegationUnlimited: true, delegationTokens: 30_000_000, delegationBudget: 30_000_000 });
      const back = settings.updateRunSettings({ delegationUnlimited: false });
      expect(subplannerLimit(back)).toBe(30_000_000);
    });

    it('ends as an older client types a number, and stays as it changes anything else', () => {
      const settings = service();
      settings.updateRunSettings({ delegationUnlimited: true });
      expect(subplannerLimit(settings.updateRunSettings({ delegationDepth: 3, autorun: true }))).toBeNull();
      const run = settings.updateRunSettings({ delegationTokens: 40_000_000 });
      expect(run).toMatchObject({ delegationUnlimited: false, delegationTokens: 40_000_000, delegationBudget: 40_000_000 });
    });

    it('is never read as off, and off is never read as it', () => {
      const settings = service();
      settings.updateRunSettings({ delegationUnlimited: true });
      const on = makeSession({ settings: () => ({ run: settings.getRunSettings() }) });
      expect([on.mandate().grants.has('delegate'), on.mandate().limits.tokens]).toEqual([true, null]);
      on.destroy();
      expect(settings.updateRunSettings({ delegationTokens: 0 }).delegationTokens).toBe(0);
      const off = makeSession({ settings: () => ({ run: settings.getRunSettings() }) });
      expect(off.mandate().grants.has('delegate')).toBe(false);
      off.destroy();
    });

    it('is kept where it was written in by hand, as a number is', () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
      fs.writeFileSync(file, JSON.stringify({ delegationUnlimited: true, delegationTokens: 5_000_000 }));
      expect(subplannerLimit(new SettingsService(file).getRunSettings())).toBeNull();
    });

    it('is taken by an open session as by the file', () => {
      const session = makeSession({ settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS } }) });
      session.applyRunSettings({ delegationUnlimited: true });
      expect([session.mandate().grants.has('delegate'), session.mandate().limits.tokens]).toEqual([true, null]);
      session.applyRunSettings({ delegationTokens: 7_000_000 });
      expect(session.mandate().limits.tokens).toBe(7_000_000);
      session.destroy();
    });
  });

  it('keeps a saved number as it is, now the limit of each subplanner', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ delegationTokens: 25_000_000, delegationBudget: 25_000_000, delegationConfirmed: true }));
    const run = new SettingsService(file).getRunSettings();
    expect(run).toMatchObject({ delegationTokens: 25_000_000, delegationBudget: 25_000_000, delegationUnlimited: false });
    expect(subplannerLimit(run)).toBe(25_000_000);
  });

  describe('the kept budget', () => {
    const fresh = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');

    it('is the default limit until the user enters one', () => {
      expect(new SettingsService(fresh()).getRunSettings().delegationBudget).toBe(200_000_000);
    });

    it('survives off, on and a restart, and is never replaced by a default', () => {
      const file = fresh();
      const service = new SettingsService(file);

      expect(service.updateRunSettings({ delegationTokens: 750_000 })).toMatchObject({ delegationTokens: 750_000, delegationBudget: 750_000 });
      expect(service.updateRunSettings({ delegationTokens: 0 })).toMatchObject({ delegationTokens: 0, delegationBudget: 750_000 });
      expect(new SettingsService(file).getRunSettings()).toMatchObject({ delegationTokens: 0, delegationBudget: 750_000 });
      expect(new SettingsService(file).updateRunSettings({ delegationTokens: 750_000 })).toMatchObject({ delegationTokens: 750_000 });
    });

    it('follows a new budget typed while on, and reads a file written before it existed as the budget it keeps', () => {
      const file = fresh();
      fs.writeFileSync(file, JSON.stringify({ delegationTokens: 4_000_000 }));
      const service = new SettingsService(file);
      expect(service.getRunSettings()).toMatchObject({ delegationTokens: 4_000_000, delegationBudget: 4_000_000 });

      expect(service.updateRunSettings({ delegationTokens: 900 }).delegationBudget).toBe(900);
      service.updateRunSettings({ delegationTokens: 0 });
      expect(new SettingsService(file).getRunSettings().delegationBudget).toBe(900);
    });

    it('is not a way to turn delegation on', () => {
      const service = new SettingsService(fresh());
      service.updateRunSettings({ delegationTokens: 0 });
      expect(service.updateRunSettings({ delegationBudget: 5000 })).toMatchObject({ delegationTokens: 0, delegationBudget: 5000 });
      expect(() => service.updateRunSettings({ delegationBudget: -1 })).toThrow(RunSettingsError);
    });

    it('is kept in a session\'s copy too, so the Run block shows the same budget as the file', () => {
      const session = makeSession({});
      session.applyRunSettings({ delegationTokens: 1000 });
      session.applyRunSettings({ delegationTokens: 0 });
      expect(session.runSettings()).toMatchObject({ delegationTokens: 0, delegationBudget: 1000 });
    });
  });

  /**
   * A budget saved where delegation was inert (the desktop's Subplanners
   * before every build offered it) was never confirmed. Nobody switched it off,
   * so it is as untouched as no value: on, at the number they chose.
   */
  describe('a budget saved before every build offered delegation', () => {
    const saved = (settings: Record<string, unknown>): string => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-delegation-')), 'settings.json');
      fs.writeFileSync(file, JSON.stringify(settings));
      return file;
    };
    const onDisk = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;

    it('is on at that number', () => {
      const file = saved({ delegationTokens: 5_000_000, delegationDepth: 3 });
      expect(new SettingsService(file).getRunSettings()).toMatchObject({ delegationTokens: 5_000_000, delegationBudget: 5_000_000, delegationDepth: 3 });
      const session = makeSession({ settings: () => sessionRuntimeSettings(new SettingsService(file).getAll()) });
      expect([session.mandate().grants.has('delegate'), session.mandate().limits.tokens]).toEqual([true, 5_000_000]);
      session.destroy();
    });

    it('is on at the default where the number is too small to plan with, which nobody was ever told', () => {
      expect(new SettingsService(saved({ delegationTokens: 9_000 })).getRunSettings()).toMatchObject({ delegationTokens: 200_000_000, delegationBudget: 200_000_000 });
    });

    it('keeps such a small number where it was confirmed: that one was in force', () => {
      expect(new SettingsService(saved({ delegationTokens: 9_000, delegationConfirmed: true })).getRunSettings().delegationTokens).toBe(9_000);
    });

    it('is off, with the number kept, once switched off', () => {
      const file = saved({ delegationTokens: 5_000_000 });
      new SettingsService(file).updateRunSettings({ delegationTokens: 0 });
      expect(onDisk(file)).toMatchObject({ delegationTokens: 0 });
      expect(new SettingsService(file).getRunSettings()).toMatchObject({ delegationTokens: 0, delegationBudget: 5_000_000 });
    });

    // A build before this default reads an unconfirmed number as off, so turning on still records it.
    it('records the confirmation an older Ordewell on the same file asks for', () => {
      const file = saved({ delegationTokens: 0 });
      new SettingsService(file).updateRunSettings({ delegationTokens: 5_000_000 });
      expect(onDisk(file)).toMatchObject({ delegationTokens: 5_000_000, delegationConfirmed: true });
    });
  });

  it('is read as typed: `off`, or a positive whole number', () => {
    expect(parseDelegation('off')).toEqual({ delegationTokens: 0 });
    expect(parseDelegation('5000000')).toEqual({ delegationTokens: 5_000_000 });
    expect(parseDelegation('0')).toBeNull();
    expect(parseDelegation('on')).toBeNull();
    expect(parseDelegation('1.5')).toBeNull();
  });

  it('is summarised on or off, and its depth in levels below the plan', () => {
    expect(delegationSummary({ ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0 })).toBe('Subplanners: off');
    expect(delegationSummary({ ...RUN_SETTINGS_DEFAULTS, delegationTokens: 200_000_000 })).toBe('Subplanners: on');
    expect(delegationDepthSummary({ ...RUN_SETTINGS_DEFAULTS })).toBe('Depth: up to 2 levels below your plan');
    expect(delegationDepthSummary({ ...RUN_SETTINGS_DEFAULTS, delegationDepth: 1 })).toBe('Depth: up to 1 level below your plan');
  });

  it('is turned on at 200 million the first time, at the number kept from before, or again with no limit', () => {
    expect(turnSubplannersOn({ ...RUN_SETTINGS_DEFAULTS })).toEqual({ delegationTokens: 200_000_000 });
    expect(turnSubplannersOn({ ...RUN_SETTINGS_DEFAULTS, delegationBudget: 10_000_000 })).toEqual({ delegationTokens: 10_000_000 });
    expect(turnSubplannersOn({ ...RUN_SETTINGS_DEFAULTS, delegationBudget: 10_000_000, delegationUnlimited: true })).toEqual({ delegationUnlimited: true });
  });

  it('words the scope and the child\'s Act and autorun for every surface', () => {
    expect(SUBPLANNER_SCOPE).toMatch(/separable part/);
    expect(SUBPLANNER_SCOPE).toMatch(/mandate/);
    expect(SUBPLANNER_CHILD).toMatch(/Act/);
    expect(SUBPLANNER_CHILD).toMatch(/autorun/);
    expect(`${SUBPLANNER_SCOPE}${SUBPLANNER_CHILD}`).not.toMatch(/\d+\s?%|\bsaves?\b|\bfaster\b/i);
  });

  it('says the limit and what it means in the same words on every surface', () => {
    expect(limitLine(200_000_000)).toBe('Limit for each subplanner: 200M tokens');
    expect(limitHint(200_000_000)).toBe("Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.");
    expect(limitLine(null)).toBe('Limit for each subplanner: none');
    expect(limitHint(null)).toBe('With a paid API key, this can get expensive.');
  });

  it('warns of a limit a subplanner may meet before it gets much done, after what the limit means', () => {
    const warning = 'Under 30M tokens, a subplanner may stop to ask you before it gets much done.';
    expect(limitHint(29_999_999)).toBe(`Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you. ${warning}`);
    expect(limitWarning(29_999_999)).toBe(warning);
    expect(limitWarning(30_000_000)).toBeNull();
    expect(limitWarning(null)).toBeNull();
  });

  it('refuses a typed limit a subplanner could not plan with, and text that is no number', () => {
    expect(readLimit('2.9')).toEqual({ tokens: null, error: 'At least 3M tokens: with less, a subplanner cannot plan.' });
    expect(readLimit('3')).toEqual({ tokens: 3_000_000, error: null });
    expect(readLimit('lots')).toEqual({ tokens: null, error: 'A number of millions, such as 200 or 7.5.' });
  });

  it('says what M9 says its confirmation must: no person reads the plan, and it runs with the network', () => {
    expect(DELEGATION_RISK).toMatch(/no person reads it/);
    expect(DELEGATION_RISK).toContain(SUBPLANNER_CHILD);
    expect(DELEGATION_RISK).toMatch(/keep their usual network access/);
    expect(DELEGATION_RISK).toMatch(/instruction injected/);
  });

  it('says the network risk on its own, for a surface that names no container', () => {
    expect(DELEGATION_NETWORK_RISK).toMatch(/keep their usual network access/);
    expect(DELEGATION_NETWORK_RISK).toMatch(/instruction injected/);
    expect(DELEGATION_NETWORK_RISK).not.toMatch(/container/i);
    expect(DELEGATION_RISK).toContain(DELEGATION_NETWORK_RISK);
  });

  it('does not let a container stand in for a boundary: delegation starts none, and one is opt-in', () => {
    // A container is a separate, opt-in choice (ADR-0059): the warning may not read as if turning delegation on held a subplanner's tasks.
    expect(DELEGATION_RISK).toMatch(/run in a container only with the containers setting/);
    expect(DELEGATION_RISK).toMatch(/opt-in/);
    expect(DELEGATION_RISK).not.toMatch(/sandbox|isolated|contained|protected by/i);
  });
});

describe('the root\'s mandate reads it where it lives (ADR-0030, ADR-0056 M1)', () => {
  const plan = () => ({ tasks: [task('t1', 1)], generatedAt: '2026-10-11T00:00:00Z', lastUpdated: '2026-10-11T00:00:00Z', status: 'approved' as const, runners: ['claude-code'] });

  it('takes a change at once, in the session it is made in, and leaves the plan out of it', () => {
    const session = makeSession({ settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 0 } }) });
    session.loadPlan(plan(), 'goal', testWorkspace, { persist: false });
    expect(session.mandate().grants.has('delegate')).toBe(false);
    expect(session.mandate().limits.tokens).toBe(0);

    session.applyRunSettings({ delegationTokens: 1000 });

    expect(session.mandate().grants.has('delegate')).toBe(true);
    expect(session.mandate().limits.tokens).toBe(1000);
    expect(session.planState!.runSettings).toBeUndefined();

    session.applyRunSettings({ delegationTokens: 0 });
    expect(session.mandate().grantable.size).toBe(0);
    session.destroy();
  });

  it('starts from the file, as a new session does', () => {
    const session = makeSession({ settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 1000 } }) });
    expect(session.mandate().limits.tokens).toBe(1000);
    session.destroy();
  });

  it('takes the depth the user set, and keeps it while delegation is off', () => {
    const session = makeSession();
    expect(session.mandate().limits).toMatchObject({ depth: 2 });
    session.applyRunSettings({ delegationTokens: 1000, delegationDepth: 3 });
    expect(session.mandate().limits).toMatchObject({ depth: 3 });
    session.applyRunSettings({ delegationTokens: 0 });
    expect(session.runSettings()).toMatchObject({ delegationDepth: 3 });
    session.destroy();
  });

  it('keeps it out of what is saved with the plan', () => {
    const session = makeSession();
    session.loadPlan(plan(), 'goal', testWorkspace, { persist: false });
    session.applyRunSettings({ delegationTokens: 1000 });
    expect(JSON.stringify(session.planState)).not.toContain('delegationTokens');
    session.destroy();
  });
});
