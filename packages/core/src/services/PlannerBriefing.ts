import { flattenTasksWithParents, type ConversationMessage, type Task } from '../models/Task';
import type { TookIn } from '../interfaces/IWorktreeIsolation';
import type { AssignmentScope } from './AssignmentScope';
import type { AboveHeld, BoundFromAbove } from './BoundFromAbove';
import { tookInLine } from './mergeWording';
import { AUTORUN_OFF, AUTORUN_ON } from './PlanPrompts';
import { flaggedTasks, runnersChangedBlock, scopeChange } from './RunnerChange';
import { landedLine, type LandedFates } from './landedFates';
import type { WakeBrief } from './PlannerConversation';
import { adviceOnce } from './wakeAdvice';
import type { LostContext, RestatedBlocks } from './PromptBlocks';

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
  /** What became of the work the plan's tasks landed, and the branch a merge puts it in. */
  landed?(): { fates: LandedFates; into: string };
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

/** What one turn's message said whole, as it stood then. */
interface InMessage {
  facts?: string;
  autorun?: boolean;
  scope?: AssignmentScope;
  brief?: true;
  landed?: LandedFates;
}

/** One turn: what makes its briefing told, and apart from it what came from above, and whether it landed. */
interface OpenBriefing {
  tell: () => void;
  above?: () => void;
  /** The landed work its context knows of once it is told. */
  landed: LandedFates;
  heard: boolean;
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
 * assign, run updates no turn has carried yet (ADR-0029), what the run took in
 * from the user's branch and what became of the work it landed (ADR-0013) — each
 * in the next turn, whoever opens it — and a wake-up's level brief: whole the first time a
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
  /** What the opening's own prompt states of both, which no compaction takes out: where one may have taken out a change told since, that change is judged against this as well. */
  private prompted: { autorun: boolean; scope: AssignmentScope | null } = { autorun: false, scope: null };
  /** The backend's count as the changes above were told. */
  private toldAt = 0;
  /** What the newest turn's own message carries, which a compaction of what came before it leaves. */
  private inMessage: InMessage = {};
  private openWake: WakeBrief | undefined;
  /** The newest turn: what makes it told, which a note said within it replaces, and whether it landed. */
  private open: OpenBriefing | null = null;
  private untold: string[] = [];
  private untoldTookIn: readonly TookIn[] = [];
  private briefs: HeldBriefs | null = null;
  /** The landed work the live context was told of; empty for a new one, whose transcript never says how it left. */
  private toldLanded: LandedFates = {};
  /** The facts block the live context holds, and the backend's count when it was told: a compaction since may have taken it out. */
  private toldFacts: { text: string; compactions: number } | null = null;
  /** The digests' advice the live context holds whole, and the backend's count as it was told. */
  private toldAdvice: { whole: ReadonlySet<string>; compactions: number } | null = null;

  constructor(private readonly source: BriefingSource) {}

  /** Tell the planner's next turn, whoever opens it. */
  runUpdate(text: string): void {
    this.untold.push(text);
  }

  /** The run took in new commits of the user's: the next turn is told in one line, however often it did by then. */
  tookIn(took: readonly TookIn[]): void {
    this.untoldTookIn = [...this.untoldTookIn, ...took];
  }

  /** The planner itself moved landed work in the open turn, so its call's answer told it how that stands now. */
  landedKnown(): void {
    if (!this.open) return;
    this.open.landed = this.landedNow().fates;
    if (this.open.heard) this.toldLanded = this.open.landed;
  }

  private landedNow(): { fates: LandedFates; into: string } {
    return this.source.landed?.() ?? { fates: {}, into: '' };
  }

  /** A conversation opened under a prompt stating autorun as given and the runners as they are now. */
  opened(autorun: boolean): void {
    this.toldAutorun = autorun;
    this.toldScope = this.source.scope();
    this.prompted = { autorun, scope: this.toldScope };
    this.toldAt = this.source.compactions();
    this.briefs = null;
    this.toldFacts = null;
    this.toldAdvice = null;
    this.toldLanded = {};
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
    const tookIn = this.untoldTookIn;
    const compactions = this.source.compactions();
    const facts = this.source.surfaceFacts();
    const factsHeld = facts !== null && this.toldFacts?.text === facts && this.toldFacts.compactions === compactions;
    const counted = this.toldAt === compactions;
    const autorunSaid = autorun !== this.toldAutorun || (!counted && autorun !== this.prompted.autorun);
    const runners = this.runnersChanged(this.toldScope, scope) ?? (counted ? null : this.runnersChanged(this.prompted.scope, scope));
    const landed = this.landedNow();
    const landedSaid = landedLine(counted ? this.toldLanded : {}, landed.fates, landed.into);
    const bound = this.source.above?.();
    const takenUp = saved && bound ? { above: bound.news(saved)?.text ?? null } : undefined;
    const above = bound?.news();
    const own = [
      facts === null || factsHeld ? null : facts,
      !autorunSaid ? null : autorun ? AUTORUN_ON : AUTORUN_OFF,
      runners,
      updates.length > 0 ? ['Run update:', ...updates.map((update) => `- ${update}`)].join('\n') : null,
      tookIn.length > 0 ? `${tookInLine(tookIn)}.` : null,
      landedSaid,
    ];
    const said = (from: string | null) => [from, ...own].filter((block): block is string => block !== null);
    const blocks = said(above?.text ?? null);
    const held = this.briefs?.compactions === compactions ? this.briefs : null;
    const wakeBrief = !wake ? undefined : !held?.whole.has(wake.key) ? wake.whole : held.line === wake.line ? undefined : wake.line;
    const advised = adviceOnce(wakeUps, this.adviceHeld(compactions));
    this.openWake = wake;
    this.inMessage = {
      ...(facts !== null && !factsHeld ? { facts } : {}), ...(autorunSaid ? { autorun } : {}),
      ...(runners !== null ? { scope } : {}), ...(wake && wakeBrief === wake.whole ? { brief: true } : {}),
      ...(landedSaid === null ? {} : { landed: landed.fates }),
    };
    const open: OpenBriefing = {
      heard: false,
      landed: landed.fates,
      above: above?.told,
      tell: () => this.told({ autorun, scope, facts, compactions }, wake && { whole: new Set([...(held?.whole ?? []), wake.key]), line: wake.line, compactions }),
    };
    this.open = open;
    return {
      blocks,
      ...(takenUp ? { takenUp: said(takenUp.above) } : {}),
      wakeUps: advised.digests,
      ...(wakeBrief ? { wakeBrief } : {}),
      heard: () => {
        open.heard = true;
        open.above?.();
        open.tell();
        this.toldLanded = open.landed;
        // Updates only ever join at the end, and one turn lands at a time.
        this.untold = this.untold.slice(updates.length);
        this.untoldTookIn = this.untoldTookIn.slice(tookIn.length);
        this.toldAdvice = { whole: advised.whole, compactions };
      },
    };
  }

  /**
   * What the open turn's context lost of its briefing to a compaction: what
   * binds it from above, which a change to its plan is judged against, the
   * facts, the changes no prompt states, and the rules of the wake-up it
   * answers. Of what stayed, the turn's own message is all that is known.
   */
  restate(lost: LostContext): RestatedBlocks {
    const open = this.open;
    const above = this.source.above?.()?.restate(lost);
    const own = lost !== 'all' && !lost.landed ? { blocks: [], sent: () => undefined } : this.restateOwn(lost, open);
    return {
      blocks: [...(above?.text ? [above.text] : []), ...own.blocks],
      binding: Boolean(above?.text),
      sent: () => {
        own.sent();
        above?.sent();
        if (!open || !above) return;
        open.above = above.told;
        if (open.heard) open.above();
      },
    };
  }

  private restateOwn(lost: LostContext, open: OpenBriefing | null): Omit<RestatedBlocks, 'binding'> {
    const kept: InMessage = lost === 'all' ? {} : this.inMessage;
    const [facts, autorun, scope, compactions, wake] = [this.source.surfaceFacts(), this.source.autorun(), this.source.scope(), this.source.compactions(), this.openWake];
    const landed = this.landedNow();
    const blocks = [
      facts === kept.facts ? null : facts,
      autorun === (kept.autorun ?? this.prompted.autorun) && (kept.autorun !== undefined || autorun === this.toldAutorun) ? null : autorun ? AUTORUN_ON : AUTORUN_OFF,
      this.runnersChanged(kept.scope ?? this.prompted.scope, scope) ?? (kept.scope ? null : this.runnersChanged(this.toldScope, scope)),
      !wake || kept.brief ? null : wake.whole,
      landedLine(kept.landed ?? {}, landed.fates, landed.into),
    ].filter((block): block is string => block !== null);
    return {
      blocks,
      sent: () => {
        if (!open) return;
        open.tell = () => this.told({ autorun, scope, facts, compactions }, wake && { whole: new Set([wake.key]), line: wake.line, compactions });
        open.landed = landed.fates;
        if (!open.heard) return;
        open.tell();
        this.toldLanded = open.landed;
      },
    };
  }

  private told({ autorun, scope, facts, compactions }: { autorun: boolean; scope: AssignmentScope; facts: string | null; compactions: number }, briefs: HeldBriefs | undefined): void {
    this.toldAutorun = autorun;
    this.toldScope = scope;
    this.toldAt = compactions;
    if (facts !== null) this.toldFacts = { text: facts, compactions };
    if (briefs) this.briefs = briefs;
  }

  /** The plan scope is gone: nothing told in it carries to the next. */
  clear(): void {
    this.toldAutorun = false;
    this.toldScope = null;
    this.prompted = { autorun: false, scope: null };
    this.openWake = undefined;
    this.open = null;
    this.inMessage = {};
    this.untold = [];
    this.untoldTookIn = [];
    this.briefs = null;
    this.toldFacts = null;
    this.toldAdvice = null;
    this.toldLanded = {};
  }

  /**
   * The same once-per-change rule as autorun, for API and harness planners
   * alike. Tasks the change puts outside the scope are named, not touched.
   */
  private runnersChanged(told: AssignmentScope | null, now: AssignmentScope): string | null {
    const change = told && scopeChange(told, now);
    if (!told || !change) return null;
    const flagged = flaggedTasks(flattenTasksWithParents(this.source.tasks()), now, told);
    return runnersChangedBlock(change, flagged, this.source.plannerTools());
  }
}
