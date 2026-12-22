import { typedRunnerModelId } from '@ordewell/core/plan-utils';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { positionals, workspaceOf } from '../utils';
import { fail } from './shared';

const USAGE = `Usage:
  ordewell allowlist set <runner> <id1,id2,…>    Set allowlist for a runner
  ordewell allowlist clear <runner>              Clear allowlist for a runner
  ordewell allowlist show [<runner>]             Show allowlists (default)
  ordewell allowlist                             Same as "show"`;

export async function handleAllowlist(subArgs: string[], _api?: ApiClient): Promise<void> {
  const api = _api ?? new ApiClient(await ensureDaemon(resolvePort(subArgs)), workspaceOf(subArgs));
  const [sub, ...words] = positionals(subArgs);

  if (!sub || sub === 'show') {
    await handleShow(words, api);
    return;
  }

  if (sub === 'set') {
    return handleSet(words, api);
  }

  if (sub === 'clear') {
    return handleClear(words, api);
  }

  console.error(`Unknown subcommand: ${sub}`);
  console.error(USAGE);
  process.exit(1);
}

/**
 * Any id may be allowed, one the runner lists or not (#483): the allowlist
 * binds what the planner writes, never what the user picks, and the runner
 * validates a typed id last (ADR-0043). A Doubao `ep-` endpoint id is one;
 * a provider runner starts only `<provider>:<model>`, so a bare id is joined to its runner's.
 */
async function handleSet(args: string[], api: ApiClient): Promise<void> {
  const runner = args[0];
  const idsRaw = args[1];
  if (!runner || !idsRaw) {
    console.error('Usage: ordewell allowlist set <runner> <id1,id2,…>');
    process.exit(1);
  }
  const ids = idsRaw.split(',').map((s) => typedRunnerModelId(runner, s)).filter(Boolean);
  if (ids.length === 0) {
    console.error('Usage: ordewell allowlist set <runner> <id1,id2,…>');
    process.exit(1);
  }
  // A list saved under a name no runner has restricts nothing. `clear` stays
  // unchecked, so such a list can still be removed.
  const { runners } = await api.getRunners();
  if (!runners.some((r) => r.id === runner)) {
    fail(`Unknown runner: ${runner}`, `Enabled or not, this daemon knows: ${runners.map((r) => r.id).join(', ')}`);
  }
  const result = await api.updateSettings({ modelAllowlist: { [runner]: ids } });
  const allowlist = (result.modelAllowlist as Record<string, string[] | undefined>)?.[runner];
  console.log(`Allowlist set for ${runner}: ${(allowlist ?? ids).join(', ')}`);
}

async function handleClear(args: string[], api: ApiClient): Promise<void> {
  const runner = args[0];
  if (!runner) {
    console.error('Usage: ordewell allowlist clear <runner>');
    process.exit(1);
  }
  await api.updateSettings({ modelAllowlist: { [runner]: [] } });
  console.log(`Allowlist cleared for ${runner}`);
}

async function handleShow(args: string[], api: ApiClient): Promise<void> {
  const settings = await api.getSettings();
  const allowlist = settings.modelAllowlist as Record<string, string[] | undefined> | undefined;
  const filterRunner = args[0];

  if (!allowlist || Object.keys(allowlist).length === 0) {
    console.log('No allowlists configured.');
    return;
  }

  const entries: Array<[string, string[] | undefined]> = filterRunner
    ? (allowlist[filterRunner] !== undefined ? [[filterRunner, allowlist[filterRunner]]] : [])
    : Object.entries(allowlist);

  if (entries.length === 0) {
    console.log(`No allowlist configured for ${filterRunner}.`);
    return;
  }

  for (const [runner, ids] of entries) {
    if (!ids || ids.length === 0) {
      console.log(`${runner}: no restriction`);
    } else {
      console.log(`${runner}: ${ids.join(', ')}`);
    }
  }
}
