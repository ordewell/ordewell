import type { ReportedModel, UsageRecord } from '../models/Usage';
import type { AiProvider } from '../interfaces/IConfig';
import type { ImageMemory } from './model';
import type { IRunner, IRunnerSession, StructuredEvent } from '../interfaces/IRunner';

/**
 * A model's context window from a catalog Ordewell already holds — a runner's
 * own model listing or a provider's own models endpoint, never a table kept in
 * Ordewell. `source` is the record's reporter: a runner id or a vendor id.
 */
export type CatalogWindow = (source: string, model: string) => number | undefined;

/** The model a stream's own calls last ran on, and the window known for it. */
export interface StreamModel {
  source?: string;
  model?: string;
  contextWindow?: number;
}

/**
 * The windows runners and providers reported over one Ordewell session, by
 * reporter and exact model id, shared by every stream of it: the planner's,
 * each task attempt's and each continue's. Claude Code states a window only on
 * a turn's last line, and a task is often one long turn, so without the
 * planner's or an earlier attempt's report on the same model the task would
 * have none for its whole run. Saved with the plan, so a reload knows them too.
 * Each model's record also keeps whether its provider refused it an image.
 *
 * Holds only what a reporter stated — never a catalog's window, which the
 * catalog serves again, and never a table kept in Ordewell (ADR-0017 U1).
 */
export class SessionWindows {
  private readonly reported = new Map<string, ReportedModel>();

  constructor(readonly catalog: CatalogWindow = () => undefined) {}

  /**
   * The models whose provider refused an image over the session, which a
   * client sends the note in place of one: kept in the same record as the
   * model's window, so a reload knows them too.
   */
  readonly images: ImageMemory = {
    refused: (provider, model) => this.reported.get(modelKey(provider, model))?.readsImages === false,
    refuse: (provider, model) => { this.record(provider, model).readsImages = false; },
  };

  report(source: string, model: string, contextWindow: number): void {
    // 0 is a reporter saying it does not know, not a window.
    if (contextWindow > 0) this.record(source, model).contextWindow = contextWindow;
  }

  get(source: string, model: string): number | undefined {
    return this.reported.get(modelKey(source, model))?.contextWindow;
  }

  snapshot(): ReportedModel[] {
    return [...this.reported.values()].map((r) => ({ ...r }));
  }

  restore(saved: readonly ReportedModel[] | undefined): void {
    this.reported.clear();
    for (const { source, model, contextWindow, readsImages } of saved ?? []) {
      if (contextWindow !== undefined) this.report(source, model, contextWindow);
      if (readsImages === false) this.images.refuse(source as AiProvider, model);
    }
  }

  private record(source: string, model: string): ReportedModel {
    const key = modelKey(source, model);
    let record = this.reported.get(key);
    if (!record) {
      record = { source, model };
      this.reported.set(key, record);
    }
    return record;
  }

  clear(): void {
    this.reported.clear();
  }
}

/**
 * The window each record of one usage stream (a planner's, or one task
 * attempt's) is measured against. A window the reporter states wins, and the
 * session keeps it for that model. A record that states none takes the window
 * already known for its model — one the session was told by any stream, else
 * one this stream already used — so a window reported once is not replaced by
 * the catalog's; a model with none known reads its window from the catalog.
 * Neither known: the record stays without one, and the context stays unknown.
 *
 * Looked up per record, not once per stream, because the model can change
 * mid-stream — a planner switched within its provider keeps its conversation.
 */
export class ContextWindowFill {
  /** The window this stream used for each of its models, by reporter and model. */
  private readonly known = new Map<string, number>();

  constructor(private readonly windows: SessionWindows, last: StreamModel = {}) {
    if (last.contextWindow !== undefined) this.known.set(modelKey(last.source, last.model), last.contextWindow);
  }

  fill(record: UsageRecord): UsageRecord {
    // A subagent runs its own model, and a breakdown names no current one:
    // neither says anything about the stream's own context.
    if (record.subagentId || record.aggregate) return record;
    const key = modelKey(record.source, record.model);
    // A reset measures no call, so it reports no window; but when it names the
    // model the new context belongs to (a turn with no call before it, as
    // /compact or /clear has), the size it left is shown against that model's
    // known window.
    if (record.compacted) {
      if (!record.model) return record;
      const known = this.windows.get(record.source, record.model)
        ?? this.known.get(key)
        ?? positive(this.windows.catalog(record.source, record.model));
      if (known === undefined) return record;
      this.known.set(key, known);
      return { ...record, contextWindow: known };
    }
    const reported = record.contextWindow !== undefined && record.contextWindow > 0 ? record.contextWindow : undefined;
    if (reported !== undefined && record.model) this.windows.report(record.source, record.model, reported);
    const window = reported
      ?? (record.model ? this.windows.get(record.source, record.model) : undefined)
      ?? this.known.get(key)
      ?? (record.model ? positive(this.windows.catalog(record.source, record.model)) : undefined);
    if (window !== undefined) this.known.set(key, window);
    return window === undefined || window === record.contextWindow ? record : { ...record, contextWindow: window };
  }
}

function modelKey(source: string | undefined, model: string | undefined): string {
  return JSON.stringify([source ?? null, model ?? null]);
}

/**
 * A runner whose attempts' usage records carry their model's window, each
 * attempt its own stream over the session's windows; a continue carries on
 * from the window its session was last measured against. It sits innermost, so the attempt's usage and the
 * task log a surface folds into the task's meter read the same window.
 */
export function withContextWindows(runner: IRunner, windows: SessionWindows): IRunner {
  return {
    spawn: async (opts) => {
      const fill = new ContextWindowFill(windows, opts.resumeWindow);
      return filledSession(await runner.spawn(opts), (record) => fill.fill(record));
    },
    stop: (sessionId) => runner.stop(sessionId),
    stopAll: () => runner.stopAll(),
    get activeCount() { return runner.activeCount; },
  };
}

/** `session`, with each usage event filled once, before any of its listeners sees it. */
export function filledSession(session: IRunnerSession, fill: (record: UsageRecord) => UsageRecord): IRunnerSession {
  const listeners: Array<(event: StructuredEvent) => void> = [];
  session.onEvent((event) => {
    const filled = event.type === 'usage' ? { ...event, record: fill(event.record) } : event;
    for (const listener of listeners) listener(filled);
  });
  const onEvent: IRunnerSession['onEvent'] = (listener) => { listeners.push(listener); };
  return new Proxy(session, {
    get: (target, prop) => {
      if (prop === 'onEvent') return onEvent;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function positive(n: number | undefined): number | undefined {
  return n !== undefined && n > 0 ? n : undefined;
}
