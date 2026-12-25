import { flattenTasksWithParents, type ConversationMessage, type Task } from '../models/Task';
import type { AssignmentScope } from './AssignmentScope';
import type { AboveHeld, BoundFromAbove } from './BoundFromAbove';
import { AUTORUN_OFF, AUTORUN_ON } from './PlanPrompts';
import { flaggedTasks, runnersChangedBlock, scopeChange } from './RunnerChange';
import type { WakeBrief } from './PlannerConversation';
import { adviceOnce } from './wakeAdvice';

/** What the briefing reads as it stands now. */
export interface BriefingSource {
  /** Whether autorun is on (ADR-0030). */
  autorun(): boolean;
  /** The enabled runners and allowlist. */
  scope(): AssignmentScope;
  tasks(): readonly Task[];
  /** Whether the planner reads its catalog through Ordewell's tools (ADR-0022). */
  plannerTools(): boolean;
  /** The compactions the backend has counted (`IAiService.compactions`). */
  compactions(): number;
  /** The SURFACE AND SETTINGS block as it stands now; null for a planner with no user to name controls to. */
  surfaceFacts(): string | null;
  /** What binds a subplanner from above; undefined at the root. */
  above?(): BoundFromAbove | undefined;
}

/** One turn's briefing: the blocks it carries, and what makes them told. */
export interface TurnBriefing {
  readonly blocks: readonly string[];
  /** The same for a native session taken up again, which holds what it was told from above; absent with none. */
  readonly takenUp?: readonly string[];
  /** What a wake-up turn is told of its level, after its run update: nothing when its context holds that already. */
  readonly wakeBrief?: string;
  /** The turn's wake-up digests, their advice whole only where its context does not hold it. */
  readonly wakeUps: readonly string[];
  /** The turn landed an answer the planner gave having read them: the next turn is told only what changes after. */
  heard(): void;
}

/** What the live context holds of the wake-up briefs. */
interface HeldBriefs {
  /** The briefs it was sent whole. */
  whole: ReadonlySet<string>;
  /** The line of the last one it was told, which says all that may differ between two wake-ups of one brief. */
  line: string;
  /** The backend's count as it was told: a compaction since may have taken them out. */
  compactions: number;
}

/**
 * What the planner is told once rather than in every turn: that autorun was
 * switched (ADR-0030), that the user changed the runners or allowlist it may
 * assign, run updates no turn has carried yet (ADR-0029) — each in the next
 * turn, whoever opens it — and a wake-up's level brief: whole the first time a
 * context needs it, as ADR-0012 T10 sends the plan block, and after that a line
 * when it changes (ADR-0057 R5). A context gets the whole of a brief it never
 * held, a change of level included: a line cannot carry a level's rules, an
 * escalation rule among them, to a model that was never told them.
 *
 * The advice a wake-up digest carries goes whole once to a context too, and in
 * a line after that ({@link adviceOnce}).
 *
 * A turn's briefing is told only when the turn lands an answer the planner
 * gave: one that fails or is stopped may not have read it, so the next one
 * says it again. An opening — the first turn, or a replay from the transcript —
 * states autorun and the runners in its own prompt, so that is what the
 * planner was told by it; its briefing is built after the opening, and says
 * neither again. The SURFACE AND SETTINGS facts are in no prompt, which stays
 * the same whatever the surface (ADR-0030): every new live context is told
 * them in its first turn, and again in the turn after any of them changes or a
 * compaction may have taken them out. All of it belongs to the plan scope, and
 * goes with it.
 */
export class PlannerBriefing {
  private toldAutorun = false;
  /** Null until a conversation opens in this scope. */
  private toldScope: AssignmentScope | null = null;
  private untold: string[] = [];
  private briefs: HeldBriefs | null = null;
  /** The facts block the live context holds, and the backend's count when it was told: a compaction since may have taken it out. */
  private toldFacts: { text: string; compactions: number } | null = null;
  /** The digests' advice the live context holds whole, and the backend's count as it was told. */
  private toldAdvice: { whole: ReadonlySet<string>; compactions: number } | null = null;

  constructor(private readonly source: BriefingSource) {}

  /** Tell the planner's next turn, whoever opens it. */
  runUpdate(text: string): void {
    this.untold.push(text);
  }

  /** A conversation opened under a prompt stating autorun as given and the runners as they are now. */
  opened(autorun: boolean): void {
    this.toldAutorun = autorun;
    this.toldScope = this.source.scope();
    this.briefs = null;
    this.toldFacts = null;
    this.toldAdvice = null;
    this.source.above?.()?.opened();
  }

  /**
   * A transcript about to be replayed into a context just opened: each advice
   * its wake-ups carry stays whole where it comes first, and the context holds
   * that from then on.
   */
  replayed(history: readonly ConversationMessage[]): ConversationMessage[] {
    const compactions = this.source.compactions();
    let whole = this.adviceHeld(compactions);
    const sent = history.map((entry) => {
      if (entry.kind !== 'wake_up') return entry;
      const said = adviceOnce([entry.content], whole);
      whole = said.whole;
      return { ...entry, content: said.digests[0] };
    });
    this.toldAdvice = { whole, compactions };
    return sent;
  }

  private adviceHeld(compactions: number): ReadonlySet<string> {
    return this.toldAdvice?.compactions === compactions ? this.toldAdvice.whole : new Set();
  }

  /**
   * The next turn's briefing, with `wake` if the supervisor's rules hold it and
   * the `wakeUps` it carries. Build it after the turn has opened, or chosen not
   * to.
   */
  brief(wake?: WakeBrief, wakeUps: readonly string[] = [], saved?: AboveHeld): TurnBriefing {
    const autorun = this.source.autorun();
    const scope = this.source.scope();
    const updates = [...this.untold];
    const compactions = this.source.compactions();
    const facts = this.source.surfaceFacts();
    const factsHeld = facts !== null && this.toldFacts?.text === facts && this.toldFacts.compactions === compactions;
    const bound = this.source.above?.();
    const takenUp = saved && bound ? { above: bound.news(saved)?.text ?? null } : undefined;
    const above = bound?.news();
    const own = [
      facts === null || factsHeld ? null : facts,
      autorun === this.toldAutorun ? null : autorun ? AUTORUN_ON : AUTORUN_OFF,
      this.runnersChanged(scope),
      updates.length > 0 ? ['Run update:', ...updates.map((update) => `- ${update}`)].join('\n') : null,
    ];
    const said = (from: string | null) => [from, ...own].filter((block): block is string => block !== null);
    const blocks = said(above?.text ?? null);
    const held = this.briefs?.compactions === compactions ? this.briefs : null;
    const wakeBrief = !wake ? undefined : !held?.whole.has(wake.key) ? wake.whole : held.line === wake.line ? undefined : wake.line;
    const advised = adviceOnce(wakeUps, this.adviceHeld(compactions));
    return {
      blocks,
      ...(takenUp ? { takenUp: said(takenUp.above) } : {}),
      wakeUps: advised.digests,
      ...(wakeBrief ? { wakeBrief } : {}),
      heard: () => {
        above?.told();
        this.toldAutorun = autorun;
        this.toldScope = scope;
        if (facts !== null) this.toldFacts = { text: facts, compactions };
        // Updates only ever join at the end, and one turn lands at a time.
        this.untold = this.untold.slice(updates.length);
        if (wake) this.briefs = { whole: new Set([...(held?.whole ?? []), wake.key]), line: wake.line, compactions };
        this.toldAdvice = { whole: advised.whole, compactions };
      },
    };
  }

  /** The plan scope is gone: nothing told in it carries to the next. */
  clear(): void {
    this.toldAutorun = false;
    this.toldScope = null;
    this.untold = [];
    this.briefs = null;
    this.toldFacts = null;
    this.toldAdvice = null;
  }

  /**
   * The same once-per-change rule as autorun, for API and harness planners
   * alike. Tasks the change puts outside the scope are named, not touched.
   */
  private runnersChanged(now: AssignmentScope): string | null {
    const told = this.toldScope;
    const change = told && scopeChange(told, now);
    if (!told || !change) return null;
    const flagged = flaggedTasks(flattenTasksWithParents(this.source.tasks()), now, told);
    return runnersChangedBlock(change, flagged, this.source.plannerTools());
  }
}
