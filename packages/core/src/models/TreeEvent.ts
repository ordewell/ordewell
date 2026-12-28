import type { BoardEntry } from './Board';
import type { ScriptBody } from './ScriptTask';
import type { TokenLimit } from './TokenLimit';

/**
 * The floor of a live session's allowance for what it has in flight (ADR-0056
 * M5): what a node holds per session before it has seen a call, and never less.
 * A node that has seen calls holds twice its largest, as a call's usage arrives
 * with the next already sent, up to {@link SESSION_RESERVE_CAP_TOKENS}. A call is
 * a long context's prompt, its cache reads included, and a reply: an estimate,
 * as a runner's own subagents add requests nobody sees until their usage arrives.
 */
export const SESSION_RESERVE_TOKENS = 200_000;

/** The most a node holds per live session, however large its calls (ADR-0056 M5): twice a p99 call fits under it. */
export const SESSION_RESERVE_CAP_TOKENS = 5 * SESSION_RESERVE_TOKENS;

/*
 * What a tree's log holds (ADR-0058 S3). State is a fold of these, so an event
 * says what was decided, amounts included, and a replay decides nothing. A new
 * kind is a new member of the union: a fold passes over what it does not read.
 */

/** A node's place among its parent's children, counted from 1 and never reused or moved. */
export type NodeId = string;

/** `root/3/2`: the ids from the root down. A node's parent never changes, so neither does this. */
export type NodePath = string;

export const ROOT_NODE: NodePath = 'root';

export function childPath(parent: NodePath, id: NodeId): NodePath {
  return `${parent}/${id}`;
}

/** The parent of `node`, or null for the root. */
export function parentPath(node: NodePath): NodePath | null {
  const at = node.lastIndexOf('/');
  return at === -1 ? null : node.slice(0, at);
}

/** Whether `node` is `ancestor` or under it. */
export function isWithin(node: NodePath, ancestor: NodePath): boolean {
  return node === ancestor || node.startsWith(`${ancestor}/`);
}

/**
 * The nodes a written path may name to a reader at `here` (ADR-0057 R1): a
 * report shows a path from the root and an author writes one from its own plan,
 * so below the root one text can be both. The caller keeps those that exist,
 * and refuses more than one. `root/1/2` is from the root and nothing else.
 */
export function nodesNamed(written: string, here: NodePath): NodePath[] {
  const below = (node: NodePath) => node !== here && isWithin(node, here);
  if (isWithin(written, ROOT_NODE)) return below(written) ? [written] : [];
  return [...new Set([childPath(ROOT_NODE, written), childPath(here, written)])].filter(below);
}

/** What a path that names more than one plan is refused with. */
export function ambiguousPath(written: string, nodes: readonly NodePath[]): string {
  return `${JSON.stringify(written)} names more than one plan here, ${nodes.map((node) => `"${node}"`).join(' and ')}: write the one you mean from the root, as "${nodes[0]}".`;
}

interface OfNode {
  /** When it was written: for a reader, and never read by a fold. */
  at: string;
  node: NodePath;
}

export type TreeFact = OfNode & (
  /** A node joined the tree. Its `limit` is what is left of a budget its planner wrote for it, null where it shares what is above it (ADR-0056 M5); the root's is read by nothing. */
  | { kind: 'node_opened'; sessionId: string; taskId?: string; limit: TokenLimit }
  /** `node` confirmed closed: its parent is charged what it spent. */
  | { kind: 'node_closed' }
  /** Tokens as a runner or planner reported them, `estimated` of them Ordewell's own estimate where it reported none; both below zero as a late report replaces one. `turn`: its subplanner's. `call`: one model call of `node`'s own sessions, not a sum, which sizes its reserve. */
  | { kind: 'tokens_spent'; tokens: number; estimated?: number; turn?: true; call?: true; taskId?: string; attempt?: number }
  /** A raise: `tokens` more on the budget `node`'s planner was given. */
  | { kind: 'budget_raised'; tokens: number }
  /** `node`, a main subplanner, reached the person's limit: everything under it waits for their answer. */
  | { kind: 'limit_reached' }
  /** The person let it go on, with `tokens` more than their limit, after a wait of `waitedMs`. */
  | { kind: 'limit_continued'; tokens: number; waitedMs?: number }
  /** The person stopped it there: its report is all that is left to it. */
  | { kind: 'limit_stopped'; waitedMs?: number }
  /** Only in a log from before each main subplanner had a limit of its own, when one budget was shared out down the tree. Written no more, and a fold passes over them. */
  | { kind: 'budget_taken'; tokens: number }
  | { kind: 'reserve_kept'; tokens: number }
  | { kind: 'limit_set'; limit: number }
  /** A script of `node`'s plan started unsealed, so it may act outside the repository: what ran, and which plan at which depth asked, kept past the plan itself (ADR-0056 M9). */
  | { kind: 'effect_started'; taskId: string; title: string; depth: number; body: ScriptBody }
  /** An entry on `node`'s board, whole: a board is a fold of these (ADR-0057 R8). */
  | { kind: 'board_posted'; entry: BoardEntry }
  /** `node`'s planner read these pins of the boards above it, by reference (ADR-0057 R12). */
  | { kind: 'pins_told'; refs: readonly string[] }
);

/** A fact as the log holds it: `seq` is its place in the tree's one order, from 1. */
export type TreeEvent = TreeFact & { seq: number };
