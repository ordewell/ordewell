import type { IsolationPreview, PreviewRepo } from '../interfaces/IWorktreeIsolation';
import { actsForUser } from './autonomy';
import type { SupervisorLevel } from '../models/Execution';

/**
 * What a session's first screen says before its first message, for every
 * surface: as few words as will do, since the plan's own card says the rest
 * before anything runs.
 */

/** Over the goals to try. It continues from nothing, so it reads the same whatever stands above it. */
export const EXAMPLES_LEAD = 'For example';

const NAMED = 3;

function namesOf(repos: readonly PreviewRepo[]): string {
  const paths = repos.map((repo) => repo.path);
  const parts = paths.length > NAMED ? [...paths.slice(0, NAMED - 1), `${paths.length - NAMED + 1} more`] : paths;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function where(repos: readonly PreviewRepo[]): string {
  if (repos.some((repo) => repo.path !== '.')) return ` in ${namesOf(repos)}`;
  const head = repos[0]?.head;
  return head?.kind === 'branch' ? ` on ${head.branch}` : '';
}

/**
 * That something is uncommitted, where, and what a run does about it at the
 * supervisor's level (ADR-0013). `level` is undefined until the settings are
 * known, and then nothing is said of a run. Null where there is nothing to know.
 */
export function uncommittedNotice(preview: IsolationPreview | null | undefined, level: SupervisorLevel | undefined): string | null {
  if (preview?.status !== 'dirty') return null;
  const found = `Uncommitted changes${where(preview.repos.filter((repo) => repo.dirty))}.`;
  if (level === undefined) return found;
  return `${found} ${actsForUser(level) ? 'A run starts from your last commit, without them.' : 'A run will ask you how to start.'}`;
}

/** What goes ahead without asking once a goal is sent (ADR-0030); null where everything asks. */
export function unaskedNotice({ autorun, autonomous }: { autorun?: boolean; autonomous?: boolean }): string | null {
  if (autorun && autonomous) return 'Autorun and Full autonomy are on: plans start and agents work without asking.';
  if (autorun) return 'Autorun is on: plans start without asking.';
  return autonomous ? 'Full autonomy is on: agents work without asking.' : null;
}
