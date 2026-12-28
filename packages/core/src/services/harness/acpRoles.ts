import type { ApprovalDecision } from '../../interfaces/IApproval';
import type { PlannerAsk, TaskStartOptions } from './AgentAdapter';
import type { AcpToolCall } from './acpSchema';
import type { AcpAskedCall, AcpProfile, AcpRestriction, AcpRoles } from './acpProfiles';
import { existsSync } from 'fs';
import { resolveWithin } from '../pathScope';
import { acpMcpAsk, readMcpCall } from './acpMcpCall';
import { decideReadOnlyTaskPermission } from './plannerPermissions';

/** The roles a profile claims, refused when they cannot hold (ADR-0060, R3): the connector table is built at load, so a bad profile never ships. */
export function acpRoles(profile: Pick<AcpProfile, 'manifest' | 'roles' | 'restricted' | 'mcpTool'>): AcpRoles {
  const roles = profile.roles ?? { plans: false, readOnly: false };
  const name = profile.manifest.displayName;
  const readOnlyMode = profile.manifest.modes?.some((mode) => mode.readOnly) ?? false;
  if (roles.readOnly !== readOnlyMode) {
    throw new Error(roles.readOnly
      ? `${name} claims the read-only role, but its manifest has no mode tagged readOnly.`
      : `${name}'s manifest tags a read-only mode its profile does not claim.`);
  }
  if ((roles.plans || roles.readOnly) && !hasControls(profile.restricted)) {
    throw new Error(`${name} claims a planner or read-only role without the controls that take its own write and shell tools away.`);
  }
  if (roles.plans && typeof profile.mcpTool !== 'function' && !profile.mcpTool?.none.trim()) {
    throw new Error(`${name} claims the planner role, but its profile does not say how it names a call of the user's own MCP servers, or why it reads none (mcpTool).`);
  }
  return roles;
}

/**
 * Whether a restriction holds anything that takes the agent's own tools away
 * or makes it ask: flags, variables, a config home, files, or a mode it is
 * held in. A private start directory alone keeps the repository's config out
 * and nothing else.
 */
function hasControls(restricted: AcpRestriction | undefined): boolean {
  if (!restricted) return false;
  return restricted.args.length > 0 || Object.keys(restricted.env ?? {}).length > 0 || (restricted.configDirs?.length ?? 0) > 0
    || (restricted.files?.length ?? 0) > 0 || restricted.mode !== undefined;
}

const MISSING_PATH = 'This path is not on disk, and the agent would read a near match in its place, so it was not read. Name a file or directory that exists.';

/**
 * A request in the envelope's terms. A read or a search is a path only when it
 * names exactly one: several cannot be put to the envelope as one ask, and
 * none says nothing it could judge. The paths are its locations and, for an
 * agent that leaves those out, what the profile reads from its arguments,
 * resolved where the agent runs: it reads a relative path from there, not
 * from the workspace (ADR-0008). Both are counted together, so a derived path
 * never stands in for a location it disagrees with.
 *
 * A derived path must be on disk: an agent that names its files only in its
 * arguments may open a near match in place of a missing one (Cline tries
 * Unicode-whitespace, NFD and apostrophe variants), and that entry can be a
 * link out of the workspace, so the path as written proves nothing.
 */
export function acpAsk(
  call: AcpToolCall,
  site: { profile: Pick<AcpProfile, 'askedPaths' | 'mcpTool'>; cwd: string; report?: AcpToolCall },
): PlannerAsk {
  const mcp = acpMcpAsk(call, readMcpCall(site.profile, call, site.report));
  if (mcp) return mcp;
  if (call.kind === 'read' || call.kind === 'search') {
    const derived = (site.profile.askedPaths?.(call) ?? []).map((path) => resolveWithin(site.cwd, path).abs);
    if (derived.some((path) => !existsSync(path))) return { kind: 'other', note: MISSING_PATH };
    const paths = [...(call.locations ?? []).map((location) => location.path), ...derived];
    if (paths.length === 1) return { kind: 'path', path: paths[0], directory: call.kind === 'search' };
  }
  const input = call.rawInput;
  const url = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>).url : undefined;
  if (call.kind === 'fetch' && typeof url === 'string') return { kind: 'fetch', url };
  return { kind: 'other' };
}

const deny = (note: string): ApprovalDecision => ({ decision: 'deny', note });

/**
 * What a planner or a read-only task is never allowed, whatever the agent's
 * own controls let through: no change to the worktree, no command outside
 * Ordewell's `run_command` (ADR-0046), and no leaving the mode it was started
 * in. ACP's kind is the agent's own word for what a call does.
 */
const REFUSED: Readonly<Record<string, string>> = {
  edit: 'Nothing may be written here: this session is read-only.',
  delete: 'Nothing may be deleted here: this session is read-only.',
  move: 'Nothing may be moved here: this session is read-only.',
  execute: 'Your own shell is off here. Run commands with Ordewell\'s run_command.',
  switch_mode: 'This session stays in the mode it was started in.',
};

export const DELEGATION_REFUSED = 'No other agent may be started here: its work would run outside this session\'s rules. Do the work yourself, or plan a research task for it.';

/**
 * The answer to a request on a restricted start, or undefined to hold it for
 * the planner's envelope, which `CliAgentAiService` applies to every held
 * request with its `ask` (ADR-0026). A read-only task has nobody to ask, so
 * everything is answered here (ADR-0046). A request may ask only for the path
 * its call needs, as a read, where the turn reported the call as a write or a
 * command: Copilot asks so for a file it would create, so the call is refused
 * for what either says it does. A call of the agent's own delegation tool is
 * refused by its name, before its kind is read: an agent may call a spawn
 * `think` or `read` (ADR-0026). The profile's own reading of a call's kind,
 * for an agent that calls every one `other`, is one more kind to refuse by,
 * never one to allow by.
 */
export function decideRestricted(
  { request, report }: AcpAskedCall,
  ask: PlannerAsk,
  start: { kind: 'planner' } | Pick<TaskStartOptions, 'kind' | 'cwd' | 'workspaceRoot'>,
  profile: Pick<AcpProfile, 'delegation' | 'kindOf'>,
): ApprovalDecision | undefined {
  const asked = report ? { request, report } : { request };
  const delegation = profile.delegation;
  const tool = delegation?.toolOf(asked);
  if (tool && delegation?.tools.includes(tool)) return deny(DELEGATION_REFUSED);
  // The kind is the agent's guess at what an MCP tool does: the call is decided as the MCP request it is.
  if (ask.kind === 'mcp') return start.kind === 'task' ? decideReadOnlyTaskPermission(ask, start) : undefined;
  const refused = [request.kind, report?.kind, profile.kindOf?.(asked)].map((kind) => (kind ? REFUSED[kind] : undefined)).find((note) => note !== undefined);
  // A note is a refusal already, and says why better than a kind the agent guessed: an MCP call it takes for a command is no use of its shell.
  const note = ask.kind === 'other' ? ask.note : undefined;
  if (refused) return deny((start.kind === 'planner' ? note : undefined) ?? refused);
  if (request.kind === 'think' && note === undefined) return { decision: 'allow' };
  return start.kind === 'task' ? decideReadOnlyTaskPermission(ask, start) : undefined;
}
