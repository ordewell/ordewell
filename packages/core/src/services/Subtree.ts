import { flattenTasks, type Task } from '../models/Task';
import { checkHandoff, DROPPED_LIMITS, handoffReferenceText, nodeText, pinReference, type BelowPlan, type DroppedTask, type FindingSeverity, type Handoff, type HandoffCheck, type HandoffDigest, type HandoffEvidence, type HandoffFinding, type HandoffPins, type ReportItem, type SubtreeReport, type TaskEvidence } from '../models/Handoff';
import { onOneLine } from '../models/lineBreaks';
import { ambiguousPath, nodesNamed, parentPath, type NodePath } from '../models/TreeEvent';
import { textHead } from '../utils/textCut';
import { handoffAttempt, handoffLogs, loggedHandoff, type TaskLogReader } from './readTask';
import type { TaskNumbers } from './TaskNumbers';
import { taskRefOf } from './TaskRefs';

/** One node as a tree's log names it (ADR-0058 S3). */
export interface SubtreeNode {
  path: NodePath;
  sessionId: string;
  /** The delegated task of the plan above it. */
  taskId?: string;
}

/** A plan of the tree, read afresh: its tasks, and the logs of its attempts. */
export interface NodePlan {
  node: NodePath;
  tasks: readonly Task[];
  logs: TaskLogReader;
  /** The numbers it gave, read when a reference names no task of it. */
  numbers?: () => TaskNumbers | undefined;
  /** It hangs from a task that something else made good or that was not needed, so what failed in it is nobody's to decide. */
  superseded?: true;
}

/** A skip that gave nothing up: a loop's own, a resolver's, or a task another one redid. */
const gaveNothingUp = ({ status, skipOrigin }: Task): boolean =>
  status === 'skipped' && skipOrigin !== undefined && skipOrigin !== 'user' && skipOrigin !== 'supervisor';

export interface SubtreeSource {
  /** The node reading: what is below it is what this reads. */
  here: NodePath;
  /** The plan of `here`: its delegated tasks name the children that stand. */
  tasks(): readonly Task[];
  /** Every node ever opened below `here`, closed ones too: a reference outlives the child it names (ADR-0057 R1). */
  nodes(): readonly SubtreeNode[];
  /** What a node's session file holds of its plan, which is read only when asked for (ADR-0055 D17). */
  plan(node: SubtreeNode): readonly Task[] | undefined;
  /** The numbers that plan gave. */
  numbers?(node: SubtreeNode): TaskNumbers | undefined;
  logs(node: SubtreeNode): TaskLogReader;
}

/** The first segment below `here`: the child a deeper node hangs from. */
function topChild(path: NodePath, here: NodePath): NodePath {
  return path.split('/').slice(0, here.split('/').length + 1).join('/');
}

/**
 * The plans below one node, as a reference reads them (ADR-0057 R1): a
 * reader's reach goes down and never up, or sideways, so a child's tools see
 * nothing of the plan that holds its check (ADR-0055 D8).
 */
export class Subtree {
  constructor(private readonly source: SubtreeSource, private readonly reach?: ReadonlySet<string>) {}

  /** What a task reads: only what hangs from a delegated task its readable set holds. */
  reachedBy(readable: ReadonlySet<string>): Subtree {
    return new Subtree(this.source, readable);
  }

  private nodes(): readonly SubtreeNode[] {
    const { reach } = this;
    const nodes = this.source.nodes();
    if (!reach) return nodes;
    const here = this.source.here;
    const roots = new Map(nodes.map((node) => [node.path, node]));
    return nodes.filter(({ path }) => {
      const top = roots.get(topChild(path, here));
      return top?.taskId !== undefined && reach.has(top.taskId);
    });
  }

  private planOf(node: SubtreeNode): NodePlan | undefined {
    const tasks = this.source.plan(node);
    return tasks && { node: node.path, tasks, logs: this.source.logs(node), numbers: () => this.source.numbers?.(node) };
  }

  /**
   * Whether a node is of the tree as it stands: its delegated task names its
   * session, as does each task above it, up to `session` or to here. A discard
   * clears that name and leaves the node, for the references that outlive it
   * (ADR-0055 D15). A plan that cannot be read says nothing against a child.
   */
  private stands(node: SubtreeNode, nodes: ReadonlyMap<NodePath, SubtreeNode>, session?: string): boolean {
    if (node.sessionId === session) return true;
    const above = nodes.get(parentPath(node.path) ?? '');
    if (!above && session !== undefined) return false;
    const tasks = above ? this.source.plan(above) : this.source.tasks();
    const named = !tasks || node.taskId === undefined || flattenTasks(tasks).some((task) => task.id === node.taskId && task.runnerSessionId === node.sessionId);
    return named && (!above || this.stands(above, nodes, session));
  }

  /** Each session's plan once, from its latest node: a Continue opens a new node for the same child and its one plan (ADR-0055 D17). */
  private plansOf(nodes: readonly SubtreeNode[]): NodePlan[] {
    const latest = new Map(nodes.map((node) => [node.sessionId, node]));
    return [...latest.values()].flatMap((node) => this.planOf(node) ?? []);
  }

  private indexed(): ReadonlyMap<NodePath, SubtreeNode> {
    return new Map(this.source.nodes().map((node) => [node.path, node]));
  }

  /** Every plan the tree stands on that has been saved, nearest first. */
  plans(): NodePlan[] {
    const nodes = this.indexed();
    return this.plansOf(this.nodes().filter((node) => this.stands(node, nodes)))
      .map((plan) => (this.superseded(nodes.get(plan.node), nodes) ? { ...plan, superseded: true } : plan));
  }

  private superseded(node: SubtreeNode | undefined, nodes: ReadonlyMap<NodePath, SubtreeNode>): boolean {
    if (!node) return false;
    const above = nodes.get(parentPath(node.path) ?? '');
    const tasks = above ? this.source.plan(above) : this.source.tasks();
    return flattenTasks(tasks ?? []).some((task) => task.id === node.taskId && gaveNothingUp(task)) || this.superseded(above, nodes);
  }

  /** The plans a report from `node` stood on, whether or not that child still stands: a reference to the report means what it meant (ADR-0057 R1). */
  plansFrom(node: NodePath): NodePlan[] {
    const nodes = this.indexed();
    const session = nodes.get(node)?.sessionId;
    return session === undefined ? [] : this.plansOf(this.nodes().filter((one) => this.stands(one, nodes, session)));
  }

  /** The plan a pinned reference names, whichever of a child's nodes it was pinned against. */
  planAt(path: NodePath): NodePlan | undefined {
    const node = this.nodes().find((one) => one.path === path);
    return node && this.planOf(node);
  }

  /**
   * The plan a written path names. A report shows a path from the root and an
   * author writes one from its own plan, so a path that starts at this node
   * and goes on is read as shown; anything else is read from here. One that
   * names a plan both ways names neither ({@link unclear}).
   */
  at(path: string): NodePlan | undefined {
    const found = this.named(path);
    return found.length === 1 ? this.planOf(found[0]) : undefined;
  }

  /** Why a path that names more than one plan is not read, or null. */
  unclear(path: string): string | null {
    const found = this.named(path);
    return found.length > 1 ? ambiguousPath(path, found.map((node) => node.path)) : null;
  }

  private named(path: string): SubtreeNode[] {
    const nodes = this.nodes();
    return nodesNamed(path, this.source.here).flatMap((at) => nodes.find((node) => node.path === at) ?? []);
  }

  /** The same as a reference is pinned against it. */
  readonly below = (path: string): BelowPlan | undefined => {
    const plan = this.at(path);
    return plan && { node: plan.node, tasks: plan.tasks, logs: handoffLogs(plan.logs), ...(plan.numbers ? { numbers: plan.numbers } : {}) };
  };
}

/** The handoff `attempt` of a task ended with: its log's, or the plan's digest for the attempt that digest is from. */
function handoffOf(plan: NodePlan, taskId: string, attempt: number | undefined): HandoffDigest | undefined {
  const task = flattenTasks(plan.tasks).find((t) => t.id === taskId);
  const reached = attempt ?? handoffAttempt(task, plan.logs.attempts(taskId));
  const logged = reached === undefined ? undefined : loggedHandoff(plan.logs.events(taskId, reached));
  return logged ?? (task?.handoff && (attempt === undefined || task.handoff.attempt === attempt) ? task.handoff : undefined);
}

/** A finding as it leaves its plan: what its evidence cites keeps the name that plan gave it, since no reader above has that plan to name it from. */
function crossed(finding: HandoffFinding, plan: NodePlan): HandoffFinding {
  const cross = (ref: HandoffEvidence): HandoffEvidence => (ref.kind === 'task' && ref.label === undefined
    ? { ...ref, node: ref.node ?? plan.node, label: taskRefOf(plan.tasks, ref.task) ?? ref.task } : ref);
  return { ...finding, ...(finding.evidence ? { evidence: finding.evidence.map(cross) } : {}) };
}

function countsOf(plans: readonly NodePlan[], { tokens, estimated }: Pick<ReportInput, 'tokens' | 'estimated'>): Pick<SubtreeReport, 'counts' | 'findings'> {
  const counts = { done: 0, failed: 0, blocked: 0, skipped: 0, commits: 0, tokens, ...(estimated ? { estimatedTokens: estimated } : {}) };
  const findings: Record<FindingSeverity, number> = { blocker: 0, major: 0, minor: 0, info: 0 };
  for (const plan of plans) {
    for (const task of flattenTasks(plan.tasks)) {
      if (task.status === 'completed') {
        counts.done += 1;
        if (task.handoff?.commit) counts.commits += 1;
      } else if (task.status === 'failed') counts.failed += 1;
      else if (task.status === 'skipped') counts.skipped += 1;
      else counts.blocked += 1;
      for (const finding of handoffOf(plan, task.id, undefined)?.findings ?? []) findings[finding.severity] += 1;
    }
  }
  return { counts, findings };
}

/** One line of an author's reason, as a report quotes it. */
const reasonHead = (text: string | undefined): string | undefined => {
  const line = onOneLine(text ?? '').trim();
  return line.length > DROPPED_LIMITS.reason ? `${textHead(line, DROPPED_LIMITS.reason - 1)}…` : line || undefined;
};

/** What the plans ended without, nearest first: a loop's own skips, a resolver's and a replaced task's gave nothing up. */
function droppedOf(plans: readonly NodePlan[]): Pick<SubtreeReport, 'dropped' | 'droppedMore'> {
  const dropped: DroppedTask[] = plans.filter((plan) => !plan.superseded).flatMap(({ node, tasks }) => flattenTasks(tasks).flatMap((task): DroppedTask[] => {
    const { status, verdict } = task;
    if ((status !== 'failed' && status !== 'skipped') || gaveNothingUp(task)) return [];
    const failure = reasonHead(verdict?.outcome === 'fail' ? verdict.reason : undefined);
    const failed = status === 'failed' || verdict?.outcome === 'fail';
    const reason = status === 'failed' ? failure ?? reasonHead(task.outputSummary?.reviewReason) : reasonHead(task.skipReason);
    return [{ ref: `${nodeText(node)}:${taskRefOf(tasks, task.id) ?? task.id}`, title: reasonHead(task.title) ?? '', status, failed, ...(reason ? { reason } : {}), ...(status === 'skipped' && failure ? { failure } : {}) }];
  }));
  if (dropped.length === 0) return {};
  const more = dropped.length - DROPPED_LIMITS.named;
  return { dropped: dropped.slice(0, DROPPED_LIMITS.named), ...(more > 0 ? { droppedMore: more } : {}) };
}

/** How many findings a report Ordewell wrote names. */
const SERIOUS_NAMED = 10;

/** The blockers and then the majors below, by title and pinned reference: what nobody was left to promote. */
function seriousBelow(plans: readonly NodePlan[]): ReportItem[] {
  const all = plans.filter((plan) => !plan.superseded).flatMap((plan) => flattenTasks(plan.tasks).flatMap((task) => {
    const handoff = handoffOf(plan, task.id, undefined);
    return (handoff?.findings ?? []).filter(({ severity }) => severity === 'blocker' || severity === 'major').map(({ id, severity, title }): ReportItem => ({
      ref: { kind: 'task', node: plan.node, task: task.id, label: taskRefOf(plan.tasks, task.id) ?? task.id, ...(handoff?.attempt !== undefined ? { attempt: handoff.attempt } : {}), finding: id },
      finding: { id, severity, title },
    }));
  }));
  return [...all.filter((one) => one.finding.severity === 'blocker'), ...all.filter((one) => one.finding.severity === 'major')].slice(0, SERIOUS_NAMED);
}

export interface ReportInput {
  /** The subplanner's own plan. */
  plan: NodePlan;
  /** The plans below it; null with nothing delegated. */
  subtree: Subtree | null;
  /** What Ordewell counts as spent, the subtree's included. */
  tokens: number;
  /** Of them, those no agent reported. */
  estimated?: number;
}

const OWN_FINDING = /^F[1-9][0-9]*$/;

/**
 * A subplanner's report, held to its own plan and subtree (ADR-0057 R1, R2):
 * its references pinned, and each it passes up read verbatim, so what its
 * parent reads is what the author wrote. The producer, the delegated task, is
 * in none of these plans, so nothing here names it.
 */
export function takeReport<H extends Handoff & { promote?: string[]; open?: string[] }>(report: H, { plan, subtree, ...spend }: ReportInput): HandoffCheck<H> {
  const all = new Set(flattenTasks(plan.tasks).map((t) => t.id));
  const pins: HandoffPins = { logs: handoffLogs(plan.logs), node: plan.node, readable: all, crossing: true, ...(plan.numbers ? { numbers: plan.numbers } : {}), ...(subtree ? { below: subtree.below } : {}) };
  const checked = checkHandoff(report, '', plan.tasks, pins);
  if (!checked.ok) return checked;
  const below = subtree?.plans() ?? [];
  const refusals: string[] = [];
  const pin = (written: string, field: string): ReportItem | undefined => {
    const ref = pinReference(plan.tasks, '', pins, { kind: 'task', task: written }, field, 0, (why) => refusals.push(why));
    if (!ref) return undefined;
    if (ref.finding === undefined) {
      refusals.push(`${field}: ${JSON.stringify(written)} names no finding: give one, as "#4/F3".`);
      return undefined;
    }
    const from = ref.node === plan.node ? plan : below.find((one) => one.node === ref.node) ?? (ref.node ? subtree?.planAt(ref.node) : undefined);
    const finding = from && handoffOf(from, ref.task, ref.attempt)?.findings.find((f) => f.id === ref.finding);
    if (!from || !finding) {
      refusals.push(`${field}: ${JSON.stringify(written)} cannot be read: neither its attempt's log nor the plan keeps that finding's words.`);
      return undefined;
    }
    return { ref: ref as TaskEvidence, finding: crossed(finding, from) };
  };
  const own = (written: string, field: string): ReportItem | undefined => {
    const index = Number(written.slice(1)) - 1;
    const finding = checked.handoff.findings?.[index];
    if (!finding) refusals.push(`${field}: ${JSON.stringify(written)} is not a finding of this handoff: it has ${checked.handoff.findings?.length ?? 0}.`);
    return finding && { finding: { id: written, ...finding } };
  };
  const promoted = (report.promote ?? []).flatMap((written, i) => pin(written, `promote[${i}]`) ?? []);
  const open = (report.open ?? []).flatMap((written, i) => (OWN_FINDING.test(written) ? own(written, `open[${i}]`) : pin(written, `open[${i}]`)) ?? []);
  if (refusals.length > 0) return { ok: false, refusal: [...refusals, 'Fix or drop each reference named, then call task_complete again; nothing was recorded.'].join('\n') };
  const plans = [plan, ...below];
  return { ok: true, handoff: { ...checked.handoff, subtree: { node: plan.node, ...countsOf(plans, spend), open, promoted: report.byOrdewell ? seriousBelow(plans) : promoted, ...droppedOf(plans) } } };
}

/** How many findings one page of a listing holds. */
const LISTED_MAX = 100;

/**
 * What a report left out, each by its reference (ADR-0057 R2): every finding
 * of the subtree it did not show, so a reader can pull the one it wants. One
 * page of it, from entry `from`; `at` is the report as this reader names it,
 * which is how the next page is asked for.
 */
export function subtreeListing(report: SubtreeReport, tree: Subtree | null, at: string, from: number): string[] {
  const shown = new Set([...report.open, ...report.promoted].flatMap((item) => (item.ref ? [handoffReferenceText(item.ref)] : [])));
  const listed: string[] = [];
  for (const plan of tree?.plansFrom(report.node) ?? []) {
    for (const task of flattenTasks(plan.tasks)) {
      const handoff = handoffOf(plan, task.id, undefined);
      const label = taskRefOf(plan.tasks, task.id) ?? task.id;
      for (const finding of handoff?.findings ?? []) {
        const ref = handoffReferenceText({ kind: 'task', node: plan.node, task: task.id, label, ...(handoff?.attempt !== undefined ? { attempt: handoff.attempt } : {}), finding: finding.id });
        if (!shown.has(ref)) listed.push(`- ${ref} [${finding.severity}] ${onOneLine(finding.title)}`);
      }
    }
  }
  if (listed.length === 0) return [];
  const page = listed.slice(from - 1, from - 1 + LISTED_MAX);
  const next = from + page.length;
  const more = listed.length - next + 1;
  return [
    '',
    'The rest of its subtree (each in its author\'s words):',
    ...(page.length > 0 ? page : [`(nothing past entry ${listed.length})`]),
    ...(page.length > 0 && more > 0 ? [`+${more} more: read ${JSON.stringify(`${at}/from:${next}`)}.`] : []),
  ];
}
