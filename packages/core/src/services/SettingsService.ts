import * as fs from 'fs';
import * as path from 'path';
import { getSettingsPath, migrateOldConfigDir } from '../utils/globalDataDir';
import { withFileLock } from '../utils/fileLock';
import type { SupervisorLevel } from '../models/Execution';
import { DEFAULT_AUTONOMOUS_MODE, MAX_LOG_CLEANUP_DAYS, MAX_SESSION_DELETION_DAYS, MIN_LOG_CLEANUP_DAYS, MIN_SESSION_DELETION_DAYS, RETIRED_RUN_SETTINGS, RUN_SETTINGS_DEFAULTS, DEPTH_LIMIT, type GlobalRunSettings } from './runSettingsDefaults';
import { parseAutonomyFlag } from './ModeResolver';
import { containersOffered, rememberDelegationBudget } from './runSettingsText';
import type { SessionDeletion } from './sessionDeletion';
import { deletionClockFile } from '../utils/deletionClock';
import type { TaskRunnerConfig } from './harness/AgentAdapter';
import { readLimitSetting } from './plannerReadLimit';
import { configuredProviderRunners, moveOffLegacyBuiltinSettings } from './providerRunners';
import { withHostCredentials } from './hostCredentials';
import { defaultTelemetrySettings, validateTelemetrySettings, type TelemetrySettings } from '../telemetry/contract';

export { getSettingsPath, RUN_SETTINGS_DEFAULTS, type GlobalRunSettings };

export class RunSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunSettingsError';
  }
}

const SUPERVISOR_LEVELS: readonly SupervisorLevel[] = ['off', 'watch', 'act'];

/** Each value's own check, so a hand-edited file and a refused update agree on what is usable. */
const RUN_SETTING_CHECKS: { [K in keyof GlobalRunSettings]: { valid: (v: unknown) => v is GlobalRunSettings[K]; refusal: string } } = {
  supervisorLevel: {
    valid: (v): v is SupervisorLevel => typeof v === 'string' && (SUPERVISOR_LEVELS as readonly string[]).includes(v),
    refusal: 'The supervisor level must be off, watch or act.',
  },
  mergeAtGatesAutomatically: {
    valid: (v): v is boolean => typeof v === 'boolean',
    refusal: 'Merge at gates automatically must be on or off.',
  },
  plannedWithTrailer: {
    valid: (v): v is boolean => typeof v === 'boolean',
    refusal: 'The Planned-with line must be on or off.',
  },
  tasksUseClaudeAiConnectors: {
    valid: (v): v is boolean => typeof v === 'boolean',
    refusal: 'Letting tasks use your claude.ai connectors must be on or off.',
  },
  logCleanupDays: {
    valid: (v): v is number => Number.isInteger(v) && ((v as number) === 0 || ((v as number) >= MIN_LOG_CLEANUP_DAYS && (v as number) <= MAX_LOG_CLEANUP_DAYS)),
    refusal: `The log cleanup days must be 0 (off), or a whole number from ${MIN_LOG_CLEANUP_DAYS} to ${MAX_LOG_CLEANUP_DAYS}.`,
  },
  sessionDeletionDays: {
    valid: (v): v is number => Number.isInteger(v) && ((v as number) === 0 || ((v as number) >= MIN_SESSION_DELETION_DAYS && (v as number) <= MAX_SESSION_DELETION_DAYS)),
    refusal: `The session deletion days must be 0 (off), or a whole number from ${MIN_SESSION_DELETION_DAYS} to ${MAX_SESSION_DELETION_DAYS}.`,
  },
  autorun: {
    valid: (v): v is boolean => typeof v === 'boolean',
    refusal: 'Autorun must be on or off.',
  },
  supervisorRetryLimit: {
    valid: (v): v is number => Number.isInteger(v) && (v as number) >= 0,
    refusal: 'The retry limit must be a whole number of retries, 0 or more.',
  },
  wakeUpReadBudget: {
    valid: (v): v is number => Number.isInteger(v) && (v as number) >= 1,
    refusal: 'The wake-up read budget must be a whole number of reads, 1 or more.',
  },
  delegationTokens: {
    valid: (v): v is number => Number.isSafeInteger(v) && (v as number) >= 0,
    refusal: 'The delegation budget must be a whole number of tokens; 0 turns delegation off.',
  },
  delegationBudget: {
    valid: (v): v is number => Number.isSafeInteger(v) && (v as number) >= 0,
    refusal: 'The kept delegation budget must be a whole number of tokens.',
  },
  // Never past the cap a node is refused at (ADR-0055 D19).
  delegationDepth: {
    valid: (v): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= DEPTH_LIMIT.hard,
    refusal: `The tree's depth must be a whole number of levels, 1 to ${DEPTH_LIMIT.hard}.`,
  },
};

const RUN_SETTING_KEYS = Object.keys(RUN_SETTING_CHECKS) as (keyof GlobalRunSettings)[];

export interface UserSettings {
  modelAllowlist?: Record<string, string[]>;
  /** Last model (and its thinking effort) the user chose for each planner backend, keyed by planner backend id. */
  plannerModels?: Record<string, { model: string; effort?: string }>;
  /**
   * Runners the user picked for planning. Absent — not empty — is what falls
   * back to the environment's defaults; `[]` is a deliberate "none of them".
   */
  enabledRunners?: string[];
  /** Full (true) or Guarded (false), ADR-0001; Guarded until the user chooses. */
  autonomousMode?: boolean;
  supervisorLevel?: SupervisorLevel;
  mergeAtGatesAutomatically?: boolean;
  plannedWithTrailer?: boolean;
  tasksUseClaudeAiConnectors?: boolean;
  logCleanupDays?: number;
  sessionDeletionDays?: number;
  /**
   * When the user chose the number `sessionDeletionDays` holds: a session's
   * days count from it at the earliest, so turning deletion on, or changing
   * the number, deletes nothing at once. Without it a saved number reads as
   * off, since nothing then says from when to count. Written by the write that
   * changes the number, removed by the one that turns it off; no run setting,
   * so a session never reads it.
   */
  sessionDeletionSince?: string;
  autorun?: boolean;
  supervisorRetryLimit?: number;
  wakeUpReadBudget?: number;
  delegationTokens?: number;
  /**
   * That the user confirmed the budget `delegationTokens` holds, as turning
   * delegation on asks (ADR-0056 M9). Without it a saved budget reads as
   * delegation off with that budget kept: one saved where delegation was
   * inert, or written in by hand, was never confirmed (ADR-0055 D21).
   * Written by the write that turns delegation on, removed by the one that
   * turns it off; no run setting, so a session never reads it.
   */
  delegationConfirmed?: boolean;
  delegationBudget?: number;
  delegationDepth?: number;
  /**
   * Whether an API planner prunes its own context ahead of a call that would
   * pass 90% of its model's window. Absent means on. Set in the file only:
   * no surface offers it.
   */
  plannerAutoCompaction?: boolean;
  /**
   * The limit on the planner's own reads in one turn (ADR-0068): `true` for
   * the defaults, `false` for none, or either number. Absent means on
   * with the defaults, unless `ORDEWELL_PLANNER_READ_LIMIT` says otherwise.
   * Set in the file only: no surface offers it.
   */
  plannerReadLimit?: boolean | { calls?: number; kb?: number };
  /**
   * The model calls one attempt of the built-in runner may make, the
   * last forced to a report (ADR-0070). Absent means the runner's default.
   * Set in the file only: no surface offers it.
   */
  ordewellStepLimit?: number;
  /**
   * How long, in seconds, a stream of the built-in runner may send
   * nothing before its request is abandoned and sent again (ADR-0070): before
   * its first event, and between events. Absent means the runner's defaults.
   * Set in the file only: no surface offers it.
   */
  ordewellStreamTimeouts?: { firstEventSeconds?: number; idleSeconds?: number };
  /**
   * The context window, in tokens, of a model the built-in runner runs,
   * keyed by its plan id (`<provider>:<model>`). It wins over the catalog and
   * the provider's listing (ADR-0070). Set in the file only: no surface offers it.
   */
  ordewellContextWindows?: Record<string, number>;
  /**
   * What a task runner loads of the user's own setup: all of it (`user`) or
   * what a task needs (`minimal`). Absent means `user`. Set in the file only:
   * no surface offers it.
   */
  taskRunnerConfig?: TaskRunnerConfig;
  /**
   * Where a task's context compacts, on any harness: `auto`, `off` or the
   * context size in tokens at which compaction starts (`taskCompactAtOf`).
   * Absent means `auto`, unless `ORDEWELL_TASK_COMPACT_AT` says otherwise.
   * Kept as written, since a value no harness can use must refuse a task, not
   * fall back to another point.
   * Set in the file only: no surface offers it.
   */
  taskCompactAt?: string | number;
  /**
   * How many of a built-in runner task's latest calls send their reasoning back
   * (`taskReasoningKeptOf`, ADR-0070): `all` or a whole number. Absent means
   * `all`, unless `ORDEWELL_TASK_REASONING_KEPT` says otherwise. Kept as written,
   * so a value it cannot use refuses the task. Set in the file only: no surface
   * offers it.
   */
  taskReasoningKept?: string | number;
  /**
   * Run tasks in containers (ADR-0059 L5), as `containerSettings` reads it:
   * absent means local worktrees. Kept as written, since one it cannot use must
   * refuse a task, not fall back to the host. Only a checkout's surfaces offer
   * it, through `changeContainers`.
   */
  containers?: unknown;
  /**
   * The export of Ordewell's own traces, metrics and logs. Absent, or not one
   * this build can use, means off. No key is in it: those have a file of their
   * own (`telemetryKeysFile`).
   */
  telemetry?: TelemetrySettings;
}

/**
 * A remembered planner model is spawned verbatim by whichever agent becomes the
 * planner, so a hand-edited or older file is read entry by entry rather than
 * trusted: an entry without a real id would restore a planner that cannot start.
 * An unusable *effort* only loses the level, never the model that carried it.
 */
function readPlannerModels(raw: unknown): Record<string, { model: string; effort?: string }> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, { model: string; effort?: string }> = {};
  for (const [provider, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const { model, effort } = entry as { model?: unknown; effort?: unknown };
    if (typeof model !== 'string' || !model.trim()) continue;
    out[provider] = typeof effort === 'string' && effort.trim()
      ? { model: model.trim(), effort: effort.trim() }
      : { model: model.trim() };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The allowlist is read entry by entry like the planner models above: the
 * obvious single-model hand edit is `{"claude-code": "opus"}`, and handing
 * that string on makes every planner turn throw on `allowlist.filter` (or, where
 * the catalog is not filtered, match model ids by substring). A runner whose
 * entry is not a list of real ids is left out, so no restriction stands.
 */
function readModelAllowlist(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [runner, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(ids)) continue;
    const usable = ids
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      .map((id) => id.trim());
    if (usable.length > 0) out[runner] = usable;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The run settings `settings` holds, each one it leaves out at its default. */
export function runSettingsOf(settings: UserSettings): GlobalRunSettings {
  const out = { ...RUN_SETTINGS_DEFAULTS };
  for (const key of RUN_SETTING_KEYS) {
    if (settings[key] !== undefined) (out as Record<keyof GlobalRunSettings, unknown>)[key] = settings[key];
  }
  // A file from before the budget was kept holds the one in force.
  if (out.delegationBudget === 0) out.delegationBudget = out.delegationTokens;
  // Off until confirmed, its budget kept, so turning on asks as it always does.
  if (settings.delegationConfirmed !== true) out.delegationTokens = 0;
  if (settings.sessionDeletionSince === undefined) out.sessionDeletionDays = 0;
  return out;
}

/** A time exactly as a save writes one: `Date.parse` alone reads "1" as a day in 2001, and an early time deletes sooner. */
function isSavedTime(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const at = new Date(raw);
  return !Number.isNaN(at.getTime()) && at.toISOString() === raw;
}

/** How many times a save is made afresh when another process keeps saving under it. */
const SAVE_TRIES = 5;

/**
 * When a new watch looks at the file without being told to. macOS arms a
 * directory watch in the background, tens of milliseconds after `fs.watch`
 * returns and past a second on a loaded machine, and never reports a save made
 * before that: a window that had just opened showed the old value until the
 * next save.
 */
const WATCH_CATCH_UP_MS = [500, 2_000, 10_000];

/** A file that cannot be read is reported once per process, not on every look. */
const warnedSettingsProblems = new Set<string>();

/** Settings older builds wrote that this project removed; a save drops them rather than keeping them for a newer build. */
const RETIRED_SETTINGS = new Set(['tdd', 'verification', 'runnerTransport', ...RETIRED_RUN_SETTINGS]);

export class SettingsService {
  private filePath: string;
  private cache: UserSettings | null = null;
  private cachedStamp: string | null = null;
  /** A read failed for a reason other than a missing file; saving would overwrite bytes we never saw. */
  private unreadable = false;
  /**
   * What the last read found and did not lift whole into the cache: a key this
   * build does not know, a value it cannot use, or a known object setting
   * whose value it could only partly parse. A newer build may have written any
   * of them, so a save keeps them as they were unless this build sets that key
   * itself (#454). Entries, not an object keyed by name, so a key such as
   * `__proto__` is held as data.
   */
  private kept: Array<{ key: string; value: unknown; lifted?: string }> = [];

  constructor(filePath: string = getSettingsPath()) {
    this.filePath = filePath;
  }

  // Several processes share the settings file (VS Code extension host, web
  // server, CLI), so the cache is keyed on the file's identity: a write from any
  // other process invalidates it. A stale cache here previously meant an
  // allowlist set in one surface never reached another's planner.
  getAll(): UserSettings {
    const stamp = this.fileStamp();
    if (!this.cache || stamp !== this.cachedStamp) {
      this.cache = this.load();
      this.cachedStamp = stamp;
    }
    // The built-in runner's old entries move once a provider runner they can
    // move onto is configured, which a key set since the read can make so
    // (ADR-0070); what they move to is saved with the next change.
    moveOffLegacyBuiltinSettings(this.cache, () => configuredProviderRunners(withHostCredentials(process.env)));
    return this.cache;
  }

  /**
   * Every write replaces the file, so its inode changes with it; the mtime
   * alone cannot tell two writes apart on a filesystem whose timestamps are
   * coarse, and a write that shares the last one's tick stayed unseen.
   */
  private fileStamp(file: string = this.filePath): string | null {
    try {
      const stat = fs.statSync(file);
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  /**
   * What a change is applied to: the file as it is now, never a copy held since
   * an earlier read. Another process may have saved in between, and writing
   * the whole file back would silently undo it.
   */
  private current(): UserSettings {
    this.cache = null;
    return this.getAll();
  }

  /**
   * Calls `listener` when another process (or this one) saves the file. The
   * directory is watched, not the file: a write that swaps the file in leaves
   * a watch on the old one pointing at nothing. The file is also looked at a
   * few times by the clock at first ({@link WATCH_CATCH_UP_MS}), for a save the
   * watch was not listening for yet.
   */
  watch(listener: (changedKeys: string[]) => void): { dispose(): void } {
    const dir = path.dirname(this.filePath);
    const name = path.basename(this.filePath);
    const snapshot = (settings: UserSettings): Map<string, string | undefined> => new Map(
      Object.entries(settings).map(([key, value]) => [key, JSON.stringify(value)]),
    );
    let previous = snapshot(this.getAll());
    let seen = this.fileStamp();
    let timer: NodeJS.Timeout | undefined;
    let dead = false;
    let watcher: fs.FSWatcher;
    // One save is several events; the stamp tells whether the file really moved.
    const look = (): void => {
      const stamp = this.fileStamp();
      if (stamp === seen) return;
      seen = stamp;
      const current = snapshot(this.current());
      const changedKeys = [...new Set([...previous.keys(), ...current.keys()])]
        .filter((key) => previous.get(key) !== current.get(key));
      previous = current;
      listener(changedKeys);
    };
    let catchUps: NodeJS.Timeout[] = [];
    const stopTimers = (): void => {
      clearTimeout(timer);
      for (const catchUp of catchUps) clearTimeout(catchUp);
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      watcher = fs.watch(dir, (_event, changed) => {
        if (dead) return;
        // macOS can name the watched directory rather than the replaced file.
        if (changed && changed !== name && changed !== path.basename(dir)) return;
        clearTimeout(timer);
        timer = setTimeout(look, 50);
      });
    } catch {
      return { dispose() {} };
    }
    catchUps = WATCH_CATCH_UP_MS.map((ms) => setTimeout(look, ms));
    // A look at the file is no reason to keep a process alive.
    for (const catchUp of catchUps) catchUp.unref?.();
    // fs.watch reports a watch it can no longer keep asynchronously (ENOSPC,
    // EMFILE, the directory being removed), and an 'error' with no listener
    // takes the whole process down. A lost notification channel is not worth
    // the user's terminal or extension host: say so once and stop watching.
    const die = (reason: unknown): void => {
      if (dead) return;
      dead = true;
      stopTimers();
      try {
        watcher.close();
      } catch {
        // Already unusable; the failure above is the one worth reporting.
      }
      console.warn(`[SettingsService] stopped watching ${dir} for settings changes: ${String(reason)}`);
    };
    watcher.on('error', die);
    return { dispose: () => { dead = true; stopTimers(); watcher.close(); } };
  }

  getModelAllowlist(runner: string): string[] | undefined {
    return this.getAll().modelAllowlist?.[runner];
  }

  setModelAllowlist(runner: string, ids: string[] | undefined): void {
    this.save(() => {
      if (ids === undefined) {
        if (this.cache!.modelAllowlist) {
          delete this.cache!.modelAllowlist[runner];
          if (Object.keys(this.cache!.modelAllowlist).length === 0) {
            this.cache!.modelAllowlist = undefined;
          }
        }
      } else {
        if (!this.cache!.modelAllowlist) {
          this.cache!.modelAllowlist = {};
        }
        this.cache!.modelAllowlist[runner] = ids;
      }
    });
  }

  getPlannerModel(provider: string): { model: string; effort?: string } | undefined {
    return this.getAll().plannerModels?.[provider];
  }

  setPlannerModel(provider: string, entry: { model: string; effort?: string } | undefined): void {
    this.save(() => {
      if (entry === undefined) {
        if (this.cache!.plannerModels) {
          delete this.cache!.plannerModels[provider];
          if (Object.keys(this.cache!.plannerModels).length === 0) {
            this.cache!.plannerModels = undefined;
          }
        }
      } else {
        if (!this.cache!.plannerModels) {
          this.cache!.plannerModels = {};
        }
        this.cache!.plannerModels[provider] = entry.effort
          ? { model: entry.model, effort: entry.effort }
          : { model: entry.model };
      }
    });
  }

  getEnabledRunners(): string[] | undefined {
    return this.getAll().enabledRunners;
  }

  /** From what the file holds at this moment, as {@link updateEnabledRunners}; undefined takes it off the file. */
  updateContainers(change: (saved: unknown) => unknown): void {
    this.save(() => {
      const next = change(this.cache!.containers);
      if (next === undefined) delete this.cache!.containers;
      else this.cache!.containers = next;
    });
  }

  getTelemetry(): TelemetrySettings {
    return this.getAll().telemetry ?? defaultTelemetrySettings();
  }

  /** Throws a `TelemetryInputError`, saving nothing, for settings that are not valid. */
  setTelemetry(settings: TelemetrySettings): void {
    const next = validateTelemetrySettings(settings);
    this.save(() => {
      this.cache!.telemetry = next;
    });
  }

  setEnabledRunners(ids: string[]): void {
    this.save(() => {
      this.cache!.enabledRunners = [...ids];
    });
  }

  /**
   * Change the list from what the file holds at this moment: the change is
   * handed the saved list (undefined when the user never chose) and its result
   * is saved in the same call. A list worked out from an earlier read would
   * save over what another surface set since. It may be handed the list again,
   * when another process saved before this one could (see {@link save}).
   */
  updateEnabledRunners(change: (saved: string[] | undefined) => string[]): string[] {
    return this.save(() => {
      const next = [...change(this.cache!.enabledRunners)];
      this.cache!.enabledRunners = next;
      return next;
    });
  }

  /** Save `ids` as the user's choice unless one is saved already, judged on the file as it is now. */
  setEnabledRunnersIfUnset(ids: string[]): boolean {
    return this.save(() => {
      if (this.cache!.enabledRunners !== undefined) return false;
      this.cache!.enabledRunners = [...ids];
      return true;
    });
  }

  /**
   * Full or Guarded (ADR-0001), as saved here (ADR-0030). A value set in the
   * environment wins, so a script or CI run can fix its own without touching
   * the user's file. A fresh install starts Guarded: its first plan runs each
   * runner's safe mode and asks before risky effects.
   */
  autonomousMode(): boolean {
    const override = this.autonomyOverride();
    return override ?? this.getAll().autonomousMode ?? DEFAULT_AUTONOMOUS_MODE;
  }

  /** Whether `ORDEWELL_AUTONOMOUS_MODE` decides the level, whatever this file says. */
  autonomousModeOverridden(): boolean {
    return this.autonomyOverride() !== undefined;
  }

  /**
   * The level `ORDEWELL_AUTONOMOUS_MODE` names, or undefined when it names
   * none. It shares {@link parseAutonomyFlag} with the `.env` migration, so a
   * value is read the same way whether it is still in `.env` or set in the
   * shell. Anything else is not an override at all rather than Full: a typo,
   * `off` in a shell that spells Guarded that way, or a lower-case `false`
   * must never raise the user's autonomy.
   */
  private autonomyOverride(): boolean | undefined {
    return parseAutonomyFlag(process.env.ORDEWELL_AUTONOMOUS_MODE);
  }

  setAutonomousMode(enabled: boolean): void {
    this.save(() => {
      this.cache!.autonomousMode = enabled;
    });
  }

  getRunSettings(): GlobalRunSettings {
    return runSettingsOf(this.getAll());
  }

  /**
   * The user's choice to delete unused sessions, or null for off, which is
   * what a file that is missing, damaged or unreadable means. Read from the
   * file as it is now, never from the copy held here: one that can no longer
   * be read keeps the stamp that copy was taken at.
   */
  sessionDeletion(): SessionDeletion | null {
    const settings = new SettingsService(this.filePath).getAll();
    const { sessionDeletionDays: days } = runSettingsOf(settings);
    return days > 0 ? { days, since: new Date(settings.sessionDeletionSince!), clock: deletionClockFile(this.filePath) } : null;
  }

  /** Checks every value before writing any, so a refused change saves nothing. */
  updateRunSettings(given: Partial<GlobalRunSettings>): GlobalRunSettings {
    const changes = rememberDelegationBudget(given);
    for (const key of RUN_SETTING_KEYS) {
      if (changes[key] !== undefined && !RUN_SETTING_CHECKS[key].valid(changes[key])) {
        throw new RunSettingsError(RUN_SETTING_CHECKS[key].refusal);
      }
    }
    this.save(() => {
      const deletionDays = runSettingsOf(this.cache!).sessionDeletionDays;
      for (const key of RUN_SETTING_KEYS) {
        if (changes[key] !== undefined) (this.cache as Record<keyof GlobalRunSettings, unknown>)[key] = changes[key];
      }
      // Every surface confirms before it sends a budget that turns delegation on (ADR-0056 M9), and an unconfirmed one reads as off, so this write is that confirmation.
      if (changes.delegationTokens !== undefined) {
        if (changes.delegationTokens > 0) this.cache!.delegationConfirmed = true;
        else delete this.cache!.delegationConfirmed;
      }
      // Against the number in force, not the one written: a number that read as off starts its days now.
      if (changes.sessionDeletionDays === 0) delete this.cache!.sessionDeletionSince;
      else if (changes.sessionDeletionDays !== undefined && changes.sessionDeletionDays !== deletionDays) this.cache!.sessionDeletionSince = new Date().toISOString();
    });
    return this.getRunSettings();
  }

  private load(): UserSettings {
    // A pre-`.ordewell` install keeps its settings in the old config dir; lift
    // them once before reading so the first read already sees the moved file.
    migrateOldConfigDir();
    this.unreadable = false;
    this.kept = [];
    let text: string;
    try {
      text = fs.readFileSync(this.filePath, 'utf-8');
    } catch (err: unknown) {
      // A missing file is simply defaults. Any other read failure (EACCES,
      // EMFILE, EISDIR) says nothing about the content, so the next save must
      // refuse rather than replace what was never read.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.unreadable = true;
        this.warnProblem(`could not be read; changes will not be saved over it: ${String(err)}`);
      }
      return {};
    }
    let raw: Record<string, unknown>;
    try {
      // Notepad and Windows PowerShell may save a UTF-8 file with a byte-order mark, which JSON.parse refuses.
      const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      raw = parsed as Record<string, unknown>;
    } catch {
      this.moveAsideCorrupt();
      return {};
    }
    const settings: UserSettings = {};
    const modelAllowlist = readModelAllowlist(raw.modelAllowlist);
    if (modelAllowlist) {
      settings.modelAllowlist = modelAllowlist;
    }
    const plannerModels = readPlannerModels(raw.plannerModels);
    if (plannerModels) {
      settings.plannerModels = plannerModels;
    }
    if (Array.isArray(raw.enabledRunners)) {
      settings.enabledRunners = raw.enabledRunners.map(String);
    }
    if (typeof raw.autonomousMode === 'boolean') {
      settings.autonomousMode = raw.autonomousMode;
    } else if (typeof raw.autonomousMode === 'string') {
      // A hand-typed level name is read the way the flag and `.env` read it;
      // "guarded" must not fall through to Full. An unknown word still does.
      const level = parseAutonomyFlag(raw.autonomousMode);
      if (level !== undefined) settings.autonomousMode = level;
    }
    if (raw.delegationConfirmed === true) {
      settings.delegationConfirmed = true;
    }
    if (isSavedTime(raw.sessionDeletionSince)) {
      settings.sessionDeletionSince = raw.sessionDeletionSince;
    }
    if (typeof raw.plannerAutoCompaction === 'boolean') {
      settings.plannerAutoCompaction = raw.plannerAutoCompaction;
    }
    const readLimit = readLimitSetting(raw.plannerReadLimit);
    if (readLimit !== undefined) settings.plannerReadLimit = readLimit;
    if (Number.isInteger(raw.ordewellStepLimit) && (raw.ordewellStepLimit as number) >= 1) {
      settings.ordewellStepLimit = raw.ordewellStepLimit as number;
    }
    const streamTimeouts = streamTimeoutsSetting(raw.ordewellStreamTimeouts);
    if (streamTimeouts !== undefined) settings.ordewellStreamTimeouts = streamTimeouts;
    const contextWindows = contextWindowsSetting(raw.ordewellContextWindows);
    if (contextWindows !== undefined) settings.ordewellContextWindows = contextWindows;
    if (raw.taskRunnerConfig === 'user' || raw.taskRunnerConfig === 'minimal') {
      settings.taskRunnerConfig = raw.taskRunnerConfig;
    }
    if (typeof raw.taskCompactAt === 'string' || typeof raw.taskCompactAt === 'number') {
      settings.taskCompactAt = raw.taskCompactAt;
    }
    if (typeof raw.taskReasoningKept === 'string' || typeof raw.taskReasoningKept === 'number') {
      settings.taskReasoningKept = raw.taskReasoningKept;
    }
    if (raw.containers !== undefined) {
      // Ignored, not refused, in a published build (ADR-0059 L5): the user hears it once, so nobody thinks tasks are isolated when they run on the host.
      if (containersOffered()) settings.containers = raw.containers;
      else this.warnProblem('has a containers setting, and this build does not offer containers: tasks run in local worktrees on this machine, not in containers');
    }
    if (raw.telemetry !== undefined) {
      try {
        settings.telemetry = validateTelemetrySettings(raw.telemetry);
      } catch {
        // Left out whole, and so off: part of a destination or of the content switches could send what the user did not allow.
      }
    }
    // A value it cannot use is left out, so its default stands.
    for (const key of RUN_SETTING_KEYS) {
      if (RUN_SETTING_CHECKS[key].valid(raw[key])) (settings as Record<keyof GlobalRunSettings, unknown>)[key] = raw[key];
    }
    // Whatever was not lifted is kept for the next write, except the settings
    // this project retired: the `tdd` (now a task skill) and `verification`
    // toggles and the `runnerTransport` setting of older files. A known
    // object setting the read could only partly parse keeps its raw value too,
    // with the normalized value it lifted, so save leaves the fields it could
    // not read in place unless this build sets that key itself.
    // Own keys only: `in` would also match `constructor` and the other names
    // every object inherits.
    for (const [key, value] of Object.entries(raw)) {
      if (RETIRED_SETTINGS.has(key)) continue;
      if (!Object.hasOwn(settings, key)) {
        this.kept.push({ key, value });
        continue;
      }
      const lifted = JSON.stringify((settings as Record<string, unknown>)[key]);
      if (lifted !== JSON.stringify(value)) this.kept.push({ key, value, lifted });
    }
    return settings;
  }

  /** Keep the bytes of a hand-edited file we cannot parse, and say so, instead of resetting it on the next save. */
  private moveAsideCorrupt(): void {
    const aside = `${this.filePath}.${Date.now()}.corrupt`;
    try {
      fs.renameSync(this.filePath, aside);
      this.warnProblem(`is not valid JSON; kept it as ${aside} and started from defaults`);
    } catch (err: unknown) {
      this.unreadable = true;
      this.warnProblem(`is not valid JSON and could not be moved aside; changes will not be saved over it: ${String(err)}`);
    }
  }

  private warnProblem(problem: string): void {
    if (warnedSettingsProblems.has(this.filePath)) return;
    warnedSettingsProblems.add(this.filePath);
    console.warn(`[SettingsService] ${this.filePath} ${problem}`);
  }

  /**
   * Makes `change` to the file as it is now, and saves it. Another process can
   * save between that read and this write; the file is looked at again just
   * before ours replaces it, and when it moved the change is made afresh from
   * what that process saved, so neither save undoes the other. A file that
   * keeps moving is written over after {@link SAVE_TRIES} tries rather than
   * never. The look and the swap are one step under the file's lock
   * ({@link withFileLock}). A change that changes nothing writes nothing.
   */
  private save<T>(change: () => T): T {
    for (let tries = 1; ; tries++) {
      const before = JSON.stringify(this.current());
      const read = this.cachedStamp;
      const result = change();
      if (JSON.stringify(this.cache) === before || this.persist(tries < SAVE_TRIES ? read : undefined)) return result;
    }
  }

  /** False, saving nothing, when the file is no longer the one stamped `expected`. */
  private persist(expected?: string | null): boolean {
    // The bytes on disk were never read, so replacing them would be a silent
    // reset to whatever defaults this process happens to hold.
    if (this.unreadable) {
      throw new Error(`Cannot save settings: ${this.filePath} could not be read, so it will not be overwritten. Fix or remove it and try again.`);
    }
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Written beside the file and renamed over it, so a process reading at that
    // moment sees the old file or the new one, never an empty one.
    const staging = `${this.filePath}.${process.pid}.tmp`;
    // A key this build has set since the read is its own; any other the read
    // kept goes back as it was. That includes a known object setting it could
    // only partly parse, whose lifted value goes back over the raw one only
    // while this build has not changed it.
    const cache = this.cache as Record<string, unknown> | null;
    const kept = this.kept.filter(({ key, lifted }) => {
      if (!Object.hasOwn(cache ?? {}, key)) return lifted === undefined;
      return lifted !== undefined && JSON.stringify(cache?.[key]) === lifted;
    });
    fs.writeFileSync(
      staging,
      JSON.stringify({ ...this.cache, ...Object.fromEntries(kept.map(({ key, value }) => [key, value])) }, null, 2),
    );
    // Stamped before the swap, which keeps all three: a save by another process
    // right after ours is then a different stamp, not mistaken for our own.
    const stamp = this.fileStamp(staging);
    const swapped = withFileLock(this.filePath, () => {
      if (expected !== undefined && this.fileStamp() !== expected) return false;
      fs.renameSync(staging, this.filePath);
      return true;
    }, 'save the settings file');
    if (!swapped) {
      fs.rmSync(staging, { force: true });
      return false;
    }
    this.cachedStamp = stamp;
    return true;
  }
}

/** The settings file's `ordewellStreamTimeouts`, each a whole number of seconds of at least 1; a value it cannot use is left out. */
function streamTimeoutsSetting(raw: unknown): { firstEventSeconds?: number; idleSeconds?: number } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const { firstEventSeconds, idleSeconds } = raw as Record<string, unknown>;
  const seconds = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;
  return {
    ...(seconds(firstEventSeconds) ? { firstEventSeconds } : {}),
    ...(seconds(idleSeconds) ? { idleSeconds } : {}),
  };
}

/** The settings file's `ordewellContextWindows`, each a whole number of tokens of at least 1; an entry it cannot use is left out, and a map left empty is none. */
function contextWindowsSetting(raw: unknown): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const kept = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 1);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}
