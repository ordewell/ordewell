import { spawn } from 'child_process';
import { augmentedPath, childEnv, loginEndOf, planDirectLaunch, workspaceEnvOf } from '@ordewell/core';
import { signInWord } from '../accountWords';
import type { ApiClient } from '../apiClient';
import { flag, positionals, workspaceOf } from '../utils';
import { connect, fail } from './shared';

const USAGE = [
  'Usage: ordewell accounts [list]',
  '       ordewell accounts add <runner> <name> [--id <id>] [--home <folder>]',
  '       ordewell accounts rename <runner:id> <name>',
  '       ordewell accounts remove <runner:id>',
  '       ordewell accounts login <runner:id>',
].join('\n');

export interface AccountsDeps {
  /** Injected so a test drives the login without starting a real coding agent. */
  spawn?: typeof spawn;
}

/**
 * `ordewell accounts`: several sign-ins for one coding agent, each its own
 * runner (ADR-0082). The daemon keeps the list; a login runs here, on this
 * terminal, as the agent's own command under the account's folder.
 */
export async function handleAccounts(subArgs: string[], injectedApi?: ApiClient, deps: AccountsDeps = {}): Promise<void> {
  const [action = 'list', ...rest] = positionals(subArgs);
  if (!['list', 'add', 'rename', 'remove', 'login'].includes(action)) fail(`Unknown accounts action: "${action}"`, USAGE);
  const api = await connect(subArgs, injectedApi);

  if (action === 'list') {
    const { accounts, agents } = await api.listAccounts();
    if (accounts.length === 0) {
      console.log(`No runner accounts. Add one with \`ordewell accounts add <runner> <name>\`, for ${agents.map((agent) => `${agent.runner} (${agent.label})`).join(' or ')}.`);
      return;
    }
    console.log('\nRunner accounts\n');
    for (const account of accounts) {
      console.log(`  ${account.enabled ? '✓' : ' '} ${account.runnerId.padEnd(28)} ${account.name.padEnd(30)} ${signInWord(account)}`);
      console.log(`    ${''.padEnd(28)} ${account.homeVariable}=${account.home}`);
      if (account.byHand) console.log(`    ${''.padEnd(28)} ${account.byHand}`);
    }
    // Only an agent Ordewell runs a login for has one to offer (ADR-0082).
    const login = accounts.some((account) => !account.byHand) ? ' Sign one in with `ordewell accounts login <runner:id>`.' : '';
    // The listing answers for the default, with no session named (ADR-0086).
    console.log(`\n  ✓ = enabled for new sessions.${login}`);
    return;
  }

  if (action === 'add') {
    const [runner, ...name] = rest;
    const label = name.join(' ').trim();
    if (!runner || !label) fail(USAGE);
    const id = flag(subArgs, '--id');
    const home = flag(subArgs, '--home');
    const { account } = await api.addAccount({ runner, label, ...(id ? { id } : {}), ...(home ? { home } : {}) });
    console.log(`Added ${account.name} as ${account.runnerId}, signing in under ${account.home}.`);
    console.log(account.byHand ? `Sign it in by hand: ${account.byHand}` : `Sign it in with \`ordewell accounts login ${account.runnerId}\`.`);
    return;
  }

  const [runnerId, ...name] = rest;
  if (!runnerId) fail(USAGE);

  if (action === 'rename') {
    const label = name.join(' ').trim();
    if (!label) fail(USAGE);
    const { account } = await api.renameAccount(runnerId, label);
    console.log(`${account.runnerId} is now ${account.name}.`);
    return;
  }

  if (action === 'remove') {
    const { account } = await api.removeAccount(runnerId);
    console.log(`Removed ${account.name}. Its folder ${account.home} and the sign-in in it are left as they are.`);
    return;
  }

  const login = await api.accountLogin(runnerId);
  const cwd = workspaceOf(subArgs);
  // The same PATH and workspace variables the daemon's probes and spawns use, then the account's folder over them,
  // and no more of this process than a probe gets: a key Ordewell saved would sign the agent in to another account.
  const env = childEnv('login terminal', { host: process.env, workspace: await workspaceEnvOf(cwd), launch: login.env, path: await augmentedPath() });
  const plan = await planDirectLaunch(login.argv[0], login.argv.slice(1));
  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const child = (deps.spawn ?? spawn)(plan.file, plan.args, { stdio: 'inherit', cwd, env, ...(plan.verbatim ? { windowsVerbatimArguments: true } : {}) });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  }).catch((err: unknown) => fail(`Could not run ${login.argv[0]}: ${err instanceof Error ? err.message : String(err)}`));
  const end = loginEndOf(ended.code, ended.signal);
  const runners = await api.getRunners(undefined, { recheck: runnerId });
  const state = runners.runners.find((runner) => runner.id === runnerId)?.auth?.state;
  if (state === 'signed-in') {
    console.log(`${login.label} is signed in.`);
    return;
  }
  fail(`${login.label} ${state === 'signed-out' ? 'still reports not signed in' : 'could not be checked'}${end.kind === 'exited' && end.code !== 0 ? ` (its login exited with ${end.code})` : ''}.`);
}
