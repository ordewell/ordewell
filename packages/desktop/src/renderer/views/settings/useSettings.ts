import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountsResponse, GlobalRunSettings, ModelsResponse, RunnersResponse, SettingsResponse,
} from '@ordewell/core';
import { isAccountRunnerId, RUNNER_IDS, RUNNER_LABELS } from '@ordewell/core/plan-utils';
import type { PlannerBackend } from '@ordewell/ui/protocol';
import type { Prefs } from '../../../shared/bridge';
import type { RouteParams } from '../../../shared/routes';
import type { DaemonHost } from '../../session/DaemonHost';
import { onThemePref, setThemePref, type ThemePref } from '../../frame/themePref';
import { plannerBackendsFor } from '../../session/plannerBackends';
import { callDaemon, messageOf } from '../../session/daemon';

export type RunnerSetting = RunnersResponse['runners'][number];

/** One row in Settings, whether or not this machine has the runner. */
export interface RunnerRow {
  id: string;
  name: string;
  enabled: boolean;
  /** The daemon found the binary: a missing one is listed with why, never toggleable. */
  installed: boolean;
  auth?: RunnerSetting['auth'];
  /** The daemon's readiness for it, which marks a key it lacks where the verdict alone may not (ADR-0052). */
  readiness?: RunnerSetting['readiness'];
  /** Why it cannot be used, as core's planner list words it; absent when it can. */
  reason?: string;
}

/** Long enough for the daemon to probe eight agents and their catalogs on a loaded machine (the Welcome's bound is 15 s, the chat's 20 s). */
export const SETTINGS_TIMEOUT_MS = 15_000;

/** A window focus often follows another within a moment; one re-read per this long is enough. */
export const FOCUS_REFRESH_MS = 5_000;

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the daemon did not answer with ${what} within ${Math.round(ms / 1000)} seconds`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A write that changes who plans, or with what, so the chat's catalog must be read again. */
function touchesPlanner(body: Record<string, unknown>): boolean {
  const env = body.env;
  if (typeof env === 'object' && env !== null && !Array.isArray(env) && 'AI_PROVIDER' in env) return true;
  return 'orchestratorModel' in body || 'plannerThinkingEffort' in body || 'modelAllowlist' in body;
}

/**
 * Every runner with a row: core's eight first, then one a workspace's manifest
 * adds. A runner account's runner has none: it is listed under its agent (ADR-0082).
 */
export function runnerRowsFor(
  runners: readonly RunnerSetting[],
  backends: readonly PlannerBackend[],
): RunnerRow[] {
  const installed = new Map(runners.map((runner) => [runner.id, runner]));
  const rows = RUNNER_IDS.map((id): RunnerRow => {
    const found = installed.get(id);
    const backend = backends.find((candidate) => candidate.runner === id || candidate.id === id);
    return {
      id,
      name: found?.name || backend?.label || RUNNER_LABELS[id] || id,
      enabled: found?.enabled ?? false,
      installed: found !== undefined,
      ...(found?.auth ? { auth: found.auth } : {}),
      ...(found?.readiness ? { readiness: found.readiness } : {}),
      ...(backend && !backend.usable ? { reason: backend.reason } : {}),
    };
  });
  for (const runner of runners) {
    if (RUNNER_IDS.includes(runner.id) || isAccountRunnerId(runner.id)) continue;
    rows.push({
      id: runner.id,
      name: runner.name || RUNNER_LABELS[runner.id] || runner.id,
      enabled: runner.enabled,
      installed: true,
      ...(runner.auth ? { auth: runner.auth } : {}),
      ...(runner.readiness ? { readiness: runner.readiness } : {}),
    });
  }
  return rows;
}

export interface SettingsView {
  loading: boolean;
  error: string | undefined;
  busy: boolean;
  settings: SettingsResponse | undefined;
  runners: readonly RunnerSetting[];
  models: ModelsResponse | undefined;
  modelsLoading: boolean;
  modelsError: string | undefined;
  prefs: Prefs | undefined;
  /** The planner list the chat offers, from core's one list (ADR-0009). */
  backends: readonly PlannerBackend[];
  /** The runner accounts and the agents that take them (ADR-0082); absent until read, or when the read failed. */
  accounts: AccountsResponse | undefined;
  accountsError: string | undefined;
  /**
   * An account change is out. Its own flag, not `busy`: the page's "Saving…"
   * line would push every section down and back for each one.
   */
  accountsBusy: boolean;
}

/** What an account change answers: nothing when it was made, else why not, for the form that asked. */
export type AccountChange = Promise<string | undefined>;

function isAccounts(answer: unknown): answer is AccountsResponse {
  return typeof answer === 'object' && answer !== null
    && Array.isArray(Reflect.get(answer, 'accounts')) && Array.isArray(Reflect.get(answer, 'agents'));
}

/** The planners for these runners, catalog and accounts, each account's right after its agent's. */
function backendsOf(runners: readonly RunnerSetting[], models: ModelsResponse | undefined, accounts: AccountsResponse | undefined): PlannerBackend[] {
  return plannerBackendsFor(runners, models?.providers ?? [], accounts?.accounts);
}

const EMPTY_PREFS: Prefs = {
  theme: 'dark',
  layouts: {},
  notifications: true,
  keepRunningInTray: false,
  reopenProjects: true,
  openProjects: [],
  versionCheck: true,
  settingsAdvancedOpen: false,
  editorCommand: '',
};

/**
 * The settings the daemon's `SettingsService` exposes, over the routes that
 * already answer for them (GET/PATCH `/api/settings`, `/api/runners`), plus
 * the desktop's own preferences. Every write answers with the settings as they
 * now stand, so a refused change puts its old value back at once.
 *
 * A read is bounded, so a daemon that never answers ends in the error and
 * Retry state rather than "Loading settings…" for ever.
 */
export function useSettings(host: DaemonHost, sessionId: string): {
  view: SettingsView;
  refresh(): Promise<void>;
  rescan(): Promise<void>;
  update(body: Record<string, unknown>): Promise<void>;
  updateRun(change: Partial<GlobalRunSettings>): Promise<void>;
  setRunner(id: string, enabled: boolean): Promise<void>;
  addAccount(runner: string, label: string, home?: string): AccountChange;
  renameAccount(runnerId: string, label: string): AccountChange;
  removeAccount(runnerId: string): AccountChange;
  savePref<K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<void>;
  setTheme(theme: ThemePref): Promise<void>;
} {
  const [view, setView] = useState<SettingsView>({
    loading: true,
    error: undefined,
    busy: false,
    settings: undefined,
    runners: [],
    models: undefined,
    modelsLoading: true,
    modelsError: undefined,
    prefs: undefined,
    backends: [],
    accounts: undefined,
    accountsError: undefined,
    accountsBusy: false,
  });
  const lastFocusRefresh = useRef(0);
  const readSequence = useRef(0);

  const sessionParam = useCallback((): RouteParams => (sessionId ? { sessionId } : {}), [sessionId]);

  const read = useCallback(async (mode: 'load' | 'refresh' | 'quiet'): Promise<void> => {
    const sequence = ++readSequence.current;
    const current = (): boolean => sequence === readSequence.current;
    if (mode === 'load') setView((current) => ({ ...current, loading: true, error: undefined }));
    if (mode === 'refresh') setView((current) => ({ ...current, busy: true, error: undefined }));
    setView((current) => ({ ...current, modelsLoading: true, modelsError: undefined }));
    // The catalog can outlive the settings read: each region settles on its own answer.
    const catalog = within(callDaemon('models.list', { workspace: host.workspace }), SETTINGS_TIMEOUT_MS, 'its models').then(
      (models) => {
        if (current()) setView((value) => ({ ...value, models, modelsLoading: false, backends: backendsOf(value.runners, models, value.accounts) }));
      },
      (error: unknown) => {
        if (current()) setView((value) => ({ ...value, modelsLoading: false, modelsError: messageOf(error) }));
      },
    );
    // Settled with the rest, so the accounts under each agent are drawn with
    // it rather than pushing the page down a moment later; a failure is the
    // accounts' own, said where they would be.
    const accounts = within(callDaemon('accounts.list', { workspace: host.workspace }), SETTINGS_TIMEOUT_MS, 'its accounts').then(
      (answer) => (isAccounts(answer)
        ? { answer, error: undefined }
        : { answer: undefined, error: 'the daemon answered without an accounts list' }),
      (error: unknown) => ({ answer: undefined, error: messageOf(error) }),
    );
    try {
      const [settings, runners, prefs, listed] = await Promise.all([
        within(callDaemon('settings.get', { workspace: host.workspace, ...sessionParam() }), SETTINGS_TIMEOUT_MS, 'its settings'),
        within(callDaemon('runners.list', { workspace: host.workspace }), SETTINGS_TIMEOUT_MS, 'its coding agents'),
        within(window.ordewell.prefs?.get() ?? Promise.resolve(EMPTY_PREFS), SETTINGS_TIMEOUT_MS, 'its preferences'),
        accounts,
      ]);
      if (!current()) return;
      const list = runners.runners ?? [];
      setView((value) => ({
        ...value,
        loading: false,
        error: undefined,
        busy: false,
        settings,
        runners: list,
        prefs,
        // A failed re-read keeps the accounts already drawn, under its error.
        accounts: listed.answer ?? value.accounts,
        accountsError: listed.error,
        backends: backendsOf(list, value.models, listed.answer ?? value.accounts),
      }));
    } catch (error) {
      if (current()) setView((value) => ({ ...value, loading: false, busy: false, error: messageOf(error) }));
    }
    await catalog;
  }, [host.workspace, sessionParam]);

  const refresh = useCallback(() => read('load'), [read]);
  const rescan = useCallback(() => read('refresh'), [read]);

  useEffect(() => { void refresh(); return () => { readSequence.current++; }; }, [refresh]);
  // A sign-in or a saved key changed the daemon's catalog: re-read it without
  // blanking the page, so the row that asked shows the answer where it stands.
  useEffect(() => host.onCatalogChange(() => { void read('quiet'); }), [host, read]);
  // A window that comes back is the moment a CLI the user just installed (or
  // signed in to) should show. Throttled: alt-tabbing must not spawn eight
  // agents' status commands over and over.
  useEffect(() => {
    const onFocus = (): void => {
      const now = Date.now();
      if (now - lastFocusRefresh.current < FOCUS_REFRESH_MS) return;
      lastFocusRefresh.current = now;
      void rescan();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [rescan]);
  // The palette can change the theme while this tab is open.
  useEffect(() => onThemePref((theme) => {
    setView((current) => (current.prefs ? { ...current, prefs: { ...current.prefs, theme } } : current));
  }), []);

  const update = useCallback(async (body: Record<string, unknown>): Promise<void> => {
    setView((current) => ({ ...current, busy: true, error: undefined }));
    try {
      const next = await host.saveSettings({ ...body, ...sessionParam() });
      if (next === null) {
        setView((current) => ({ ...current, busy: false }));
        return;
      }
      setView((current) => ({ ...current, busy: false, settings: next }));
      // Settings is not the chat's own picker: the chat only learns the new
      // planner, model or allowlist from a detection, as the pills' picks do.
      if (touchesPlanner(body)) void host.handle({ type: 'refreshModels' });
    } catch (error) {
      setView((current) => ({ ...current, busy: false, error: messageOf(error) }));
    }
  }, [host, host.workspace, sessionParam]);

  const updateRun = useCallback(async (change: Partial<GlobalRunSettings>): Promise<void> => {
    await update({ run: change });
  }, [update]);

  const setRunner = useCallback(async (id: string, enabled: boolean): Promise<void> => {
    setView((current) => ({ ...current, busy: true, error: undefined }));
    try {
      // The rows show this workspace's sign-in, so switching one on is judged
      // there too: a runner signed out here is a pick the daemon refuses (ADR-0052).
      await callDaemon('runners.setEnabled', { id, workspace: host.workspace }, { enabled });
      const runners = await within(callDaemon('runners.list', { workspace: host.workspace }), SETTINGS_TIMEOUT_MS, 'its coding agents');
      setView((current) => {
        const list = runners.runners ?? [];
        return { ...current, busy: false, runners: list, backends: backendsOf(list, current.models, current.accounts) };
      });
    } catch (error) {
      setView((current) => ({ ...current, busy: false, error: messageOf(error) }));
    }
  }, [host.workspace]);

  /**
   * One account change (ADR-0082). Its answer is the whole list after it, drawn
   * at once, planners included, so nothing flashes; then every catalog this
   * window holds is read again, the chat's picker and this view's runners
   * alike, for the account's own sign-in and models. A refusal is the
   * daemon's sentence, handed back to the form or confirmation that asked.
   */
  const changeAccount = useCallback(async (change: () => Promise<AccountsResponse>): AccountChange => {
    setView((current) => ({ ...current, accountsBusy: true, error: undefined }));
    try {
      const answer = await change();
      const accounts: AccountsResponse = { accounts: answer.accounts, agents: answer.agents };
      setView((current) => ({
        ...current,
        accountsBusy: false,
        accounts,
        accountsError: undefined,
        backends: backendsOf(current.runners, current.models, accounts),
      }));
      host.accountsChanged();
      return undefined;
    } catch (error) {
      setView((current) => ({ ...current, accountsBusy: false }));
      return messageOf(error);
    }
  }, [host]);

  const addAccount = useCallback((runner: string, label: string, home?: string): AccountChange => changeAccount(
    () => callDaemon('accounts.add', { workspace: host.workspace }, { runner, label, ...(home ? { home } : {}) }),
  ), [changeAccount, host.workspace]);

  const renameAccount = useCallback((runnerId: string, label: string): AccountChange => changeAccount(
    () => callDaemon('accounts.rename', { id: runnerId, workspace: host.workspace }, { label }),
  ), [changeAccount, host.workspace]);

  // Asked in a confirmation already closed, so a refusal is the page's error.
  const removeAccount = useCallback(async (runnerId: string): AccountChange => {
    const refused = await changeAccount(() => callDaemon('accounts.remove', { id: runnerId, workspace: host.workspace }));
    if (refused) setView((current) => ({ ...current, error: refused }));
    return refused;
  }, [changeAccount, host.workspace]);

  const savePref = useCallback(async <K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<void> => {
    try {
      const prefs = await window.ordewell.prefs?.set(key, value);
      if (prefs) setView((current) => ({ ...current, prefs }));
    } catch (error) {
      setView((current) => ({ ...current, error: messageOf(error) }));
    }
  }, []);

  const setTheme = useCallback(async (theme: ThemePref): Promise<void> => {
    try {
      await setThemePref(theme);
    } catch (error) {
      setView((current) => ({ ...current, error: messageOf(error) }));
    }
  }, []);

  return { view, refresh, rescan, update, updateRun, setRunner, addAccount, renameAccount, removeAccount, savePref, setTheme };
}
