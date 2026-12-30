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
import { followPendingModels, modelsQuery, plannerBackendsFor, withinDaemonTime } from '@ordewell/ui/host';
import { callDaemon, messageOf } from '../../session/daemon';
import { electronTransport } from '../../session/electronTransport';
import { useDaemonReturns } from '../../useDaemonReturns';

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

/** `promise`, or a failure once the daemon, or main, has had `ms` to answer. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return withinDaemonTime(electronTransport, promise, ms, `the daemon did not answer with ${what} within ${Math.round(ms / 1000)} seconds`);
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
  /**
   * The first runner list is being read; the page itself waits only on the
   * settings. A re-read keeps the rows already drawn, which are the daemon's
   * word even when it listed no agent at all.
   */
  runnersLoading: boolean;
  runnersError: string | undefined;
  /** The runners whose switch is being saved: each row is held still until its write answers. */
  savingRunners: readonly string[];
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

/**
 * The view with runner `id` switched as the user set it, its write `saving`
 * or not. The switch shows at once: the write is all that can refuse it.
 */
function withRunner(view: SettingsView, id: string, enabled: boolean, saving: boolean): SettingsView {
  const runners = view.runners.map((runner) => (runner.id === id ? { ...runner, enabled } : runner));
  const others = view.savingRunners.filter((runner) => runner !== id);
  return {
    ...view,
    runners,
    savingRunners: saving ? [...others, id] : others,
    backends: backendsOf(runners, view.models, view.accounts),
  };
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
  editor: '',
  otherEditor: '',
  sessionPins: {},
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
  /** Whether it was saved. */
  update(body: Record<string, unknown>): Promise<boolean>;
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
    runnersLoading: true,
    runnersError: undefined,
    savingRunners: [],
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
  /** A clock the runner switches tick, and the tick of each runner's last click or answer. */
  const toggleClock = useRef(0);
  const toggledAt = useRef(new Map<string, number>());
  /** Whether a runner list has answered: until one has, no row can say what is installed. */
  const runnersListed = useRef(false);
  /** The session the switches' clicks were made in: another session's rows owe them nothing (ADR-0086). */
  const toggledIn = useRef(sessionId);

  const sessionParam = useCallback((): RouteParams => (sessionId ? { sessionId } : {}), [sessionId]);
  /** The session the tab shows now, which a write's answer must still be for to be drawn (ADR-0085). */
  const shownSession = useRef(sessionId);
  shownSession.current = sessionId;

  // `unseen` is a quiet read with no loading line either, which would move the rows under the pointer.
  const read = useCallback(async (mode: 'load' | 'refresh' | 'quiet' | 'unseen'): Promise<void> => {
    const sequence = ++readSequence.current;
    const current = (): boolean => sequence === readSequence.current;
    if (toggledIn.current !== sessionId) {
      // Each session holds its own list: a click made in the one left, or its write still out, is not this one's.
      toggledIn.current = sessionId;
      toggledAt.current.clear();
      setView((current) => ({ ...current, savingRunners: [] }));
    }
    const startedAt = toggleClock.current;
    if (mode === 'load') setView((current) => ({ ...current, loading: true, error: undefined }));
    if (mode === 'refresh') setView((current) => ({ ...current, busy: true, error: undefined }));
    // A quiet re-read (a sign-in, the window's focus) keeps the catalog drawn
    // until the new one lands: its "Refreshing models…" line would push every
    // row under the planner down and back up. An unseen one touches nothing.
    if (mode !== 'unseen') {
      setView((current) => ({
        ...current,
        modelsLoading: mode !== 'quiet' || current.models === undefined,
        modelsError: undefined,
        runnersLoading: !runnersListed.current,
        runnersError: undefined,
      }));
    }
    // The catalog can outlive the settings read: each region settles on its own answer.
    // The daemon answers it without waiting for a slow runner, which is read for until it answers.
    const readModels = (again: boolean) => within(callDaemon('models.list', modelsQuery(host.workspace, again, sessionId)), SETTINGS_TIMEOUT_MS, 'its models');
    const showModels = (models: ModelsResponse): void => {
      setView((value) => ({ ...value, models, modelsLoading: Boolean(models.pendingRunners?.length), backends: backendsOf(value.runners, models, value.accounts) }));
      // The chat's pickers must not go on offering what the Refresh replaced.
      if (mode === 'refresh') host.showModels(models);
    };
    const catalog = readModels(mode === 'refresh').then(async (models) => {
      if (!current()) return;
      showModels(models);
      if (!models.pendingRunners?.length) return;
      // The runners' readiness was read while one was still being asked.
      if (await followPendingModels(models, { read: () => readModels(false), current, apply: showModels })) void read('quiet');
    }).catch((error: unknown) => {
      if (current()) setView((value) => ({ ...value, modelsLoading: false, modelsError: messageOf(error) }));
    });
    // Settled with the runners, so the accounts under each agent are drawn
    // with them rather than pushing the page down a moment later; a failure
    // is the accounts' own, said where they would be.
    const accounts = within(callDaemon('accounts.list', { workspace: host.workspace }), SETTINGS_TIMEOUT_MS, 'its accounts').then(
      (answer) => (isAccounts(answer)
        ? { answer, error: undefined }
        : { answer: undefined, error: 'the daemon answered without an accounts list' }),
      (error: unknown) => ({ answer: undefined, error: messageOf(error) }),
    );
    // Only Refresh asks every agent again, which takes seconds on a real host;
    // otherwise the daemon answers from what its probes hold, which expire by
    // themselves (a sign-in, a new install), so opening and focus stay quick.
    const fresh = mode === 'refresh';
    // Read for the open session, whose own list says which are on (ADR-0086).
    const runnerList = within(
      callDaemon('runners.list', { workspace: host.workspace, ...sessionParam(), ...(fresh ? {} : { cached: '1' }) }),
      SETTINGS_TIMEOUT_MS,
      'its coding agents',
    );
    // The runners settle their own region: the page waits only on the settings.
    const runnersRead = Promise.all([runnerList, accounts]).then(
      ([runners, listed]) => {
        if (!current()) return;
        runnersListed.current = true;
        setView((value) => {
          // A switch made since this read began is newer than its answer, and
          // so is one whose write is still out: the daemon may not have made it
          // when it answered.
          // A new session's list, held until its first message, is what the chat's pills show too.
          const list = host.runnersShown(runners.runners ?? [], sessionId).map((runner) => {
            const shown = value.runners.find((row) => row.id === runner.id);
            const newer = (toggledAt.current.get(runner.id) ?? 0) > startedAt || value.savingRunners.includes(runner.id);
            return shown && newer ? { ...runner, enabled: shown.enabled } : runner;
          });
          // A failed re-read keeps the accounts already drawn, under its error.
          const accountsNow = listed.answer ?? value.accounts;
          return {
            ...value,
            runnersLoading: false,
            runners: list,
            accounts: accountsNow,
            accountsError: listed.error,
            backends: backendsOf(list, value.models, accountsNow),
          };
        });
      },
      (error: unknown) => {
        if (current()) setView((value) => ({ ...value, runnersLoading: false, runnersError: messageOf(error) }));
      },
    );
    try {
      const [settings, prefs] = await Promise.all([
        within(callDaemon('settings.get', { workspace: host.workspace, ...sessionParam() }), SETTINGS_TIMEOUT_MS, 'its settings'),
        within(window.ordewell.prefs?.get() ?? Promise.resolve(EMPTY_PREFS), SETTINGS_TIMEOUT_MS, 'its preferences'),
      ]);
      // A new session's pick, held until its first message, is what the chat shows too (ADR-0085).
      if (current()) setView((value) => ({ ...value, loading: false, error: undefined, settings: host.plannerShown(settings, sessionId), prefs }));
    } catch (error) {
      if (current()) setView((value) => ({ ...value, loading: false, error: messageOf(error) }));
    }
    await runnersRead;
    if (current()) setView((value) => ({ ...value, busy: false }));
    await catalog;
  }, [host, sessionId, sessionParam]);

  const refresh = useCallback(() => read('load'), [read]);
  const rescan = useCallback(() => read('refresh'), [read]);
  const reread = useCallback(() => read('quiet'), [read]);

  useEffect(() => { void refresh(); return () => { readSequence.current++; }; }, [refresh]);
  // Any part that failed while the daemon was away is read again when it is back; the page stays drawn where it was.
  const returns = useDaemonReturns((view.error ?? view.modelsError ?? view.runnersError ?? view.accountsError) !== undefined);
  const drawn = useRef(false);
  drawn.current = view.settings !== undefined;
  useEffect(() => { if (returns > 0) void read(drawn.current ? 'quiet' : 'load'); }, [returns, read]);
  // A sign-in or a saved key changed the daemon's catalog: re-read it without
  // blanking the page, so the row that asked shows the answer where it stands.
  // A settings or account change is read with no loading line at all: the
  // planner's would push every runner row down and back up again.
  useEffect(() => host.onCatalogChange((why) => { void read(why === undefined ? 'quiet' : 'unseen'); }), [host, read]);
  // A window that comes back is the moment a CLI the user just installed (or
  // signed in to) should show, once the daemon's probes have let it go.
  // Throttled: alt-tabbing must not re-read over and over.
  useEffect(() => {
    const onFocus = (): void => {
      const now = Date.now();
      if (now - lastFocusRefresh.current < FOCUS_REFRESH_MS) return;
      lastFocusRefresh.current = now;
      void reread();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [reread]);
  // The palette can change the theme while this tab is open.
  useEffect(() => onThemePref((theme) => {
    setView((current) => (current.prefs ? { ...current, prefs: { ...current.prefs, theme } } : current));
  }), []);

  const update = useCallback(async (body: Record<string, unknown>): Promise<boolean> => {
    setView((current) => ({ ...current, busy: true, error: undefined }));
    try {
      const next = await host.saveSettings({ ...body, ...sessionParam() });
      // A planner is each session's own: an answer for the session the window
      // has left since is not the one shown, whose own read draws it.
      if (next === null || shownSession.current !== sessionId) {
        setView((current) => ({ ...current, busy: false }));
        return next !== null;
      }
      setView((current) => ({ ...current, busy: false, settings: next }));
      // Settings is not the chat's own picker: the chat only learns the new
      // planner, model or allowlist from a detection, as the pills' picks do.
      if (touchesPlanner(body)) void host.handle({ type: 'refreshModels' });
      return true;
    } catch (error) {
      setView((current) => ({ ...current, busy: false, error: messageOf(error) }));
      return false;
    }
  }, [host, host.workspace, sessionId, sessionParam]);

  const updateRun = useCallback(async (change: Partial<GlobalRunSettings>): Promise<void> => {
    await update({ run: change });
  }, [update]);

  /**
   * Switch one runner in the open session's list (ADR-0086), as the chat's
   * pills do: the row shows it at once and is held still while its write is
   * out. The write's answer is all there is to wait for: a refusal puts the
   * row back with the daemon's sentence. An answer for a session the window
   * has left since is not drawn; that session's rows are not the ones shown.
   */
  const setRunner = useCallback(async (id: string, enabled: boolean): Promise<void> => {
    const tick = (): void => { toggledAt.current.set(id, ++toggleClock.current); };
    tick();
    setView((current) => ({ ...withRunner(current, id, enabled, true), error: undefined }));
    try {
      // The rows show this workspace's sign-in, so switching one on is judged
      // there too: a runner signed out here is a pick the daemon refuses (ADR-0052).
      const saved = await host.chooseRunner(sessionId, id, enabled);
      if (shownSession.current !== sessionId) return;
      tick();
      setView((current) => withRunner(current, id, saved, false));
    } catch (error) {
      if (shownSession.current !== sessionId) return;
      tick();
      setView((current) => ({ ...withRunner(current, id, !enabled, false), error: messageOf(error) }));
    }
  }, [host, sessionId]);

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
    // The open session's own list switches the new account on, and the default follows (ADR-0086).
    () => host.addAccount(sessionId, { runner, label, ...(home ? { home } : {}) }),
  ), [changeAccount, host, sessionId]);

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
