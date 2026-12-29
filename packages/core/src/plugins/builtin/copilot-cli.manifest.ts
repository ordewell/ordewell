import type { RunnerManifest } from '../types';
import { parseCopilotModels, readCopilotAccountModels } from './copilotModels';

/** How Copilot is started as an ACP agent; the profile runs it and discovery asks it with the same words. */
export const COPILOT_ACP_ARGS = ['--acp', '--stdio'];

/** How Copilot is started on a model; the profile starts a task so and discovery checks the account runs one so. */
export const copilotModelArgs = (model: string): string[] => ['--model', model];

export const COPILOT_CLI_MANIFEST: RunnerManifest = {
  name: 'copilot-cli',
  displayName: 'GitHub Copilot CLI',

  runner: { command: 'copilot' },

  features: {},

  modelDiscovery: {
    // Copilot 1.0.105 offers no model over ACP, so this reads nothing today
    // and `help config` below answers; a build that lists models over ACP is
    // taken up without a change here (ADR-0040: discovery never gates a pick).
    method: 'acp',
    // Copilot's headless server, the one its SDK drives, names the account's
    // own models, and from 1.0.112 whether `auto` runs (1.0.105 to 1.0.129
    // tried). A start cannot say which models a plan leaves out, and before
    // 1.0.120 one opens on any id at all, a made-up one too.
    //
    // `help config` lists the build's whole catalog, whatever the plan
    // includes, and a session offers no model even signed in, so only a start
    // says what the account runs. A plan with the automatic choice alone
    // (Student, Free) has every listed model refused in `refused`'s words and
    // `auto` opened; signed out, 1.0.115, 1.0.121 and 1.0.129 refuse any
    // start, `auto` too, with ACP's auth-required error (#940).
    acp: {
      args: COPILOT_ACP_ARGS,
      fallbackNeedsSession: true,
      modelStart: { args: copilotModelArgs, refused: /Model "[^"]*" is not available/, automatic: 'auto' },
      accountModels: {
        args: ['--headless', '--stdio'],
        method: 'models.list',
        read: readCopilotAccountModels,
        unreached: /"kind":"network"/,
        unlessEnv: ['COPILOT_PROVIDER_BASE_URL'],
      },
    },
    discoveryCommands: [{ command: 'copilot', args: ['help', 'config'], parser: parseCopilotModels }],
    // `auto` lets Copilot route the task itself; the help text names it only
    // in prose, so it is added rather than discovered.
    canonicalAliases: [{ modelId: 'auto', modelLabel: 'Auto' }],
  },

  contextFile: 'AGENTS.md',
  contextFileAltPath: '.github/copilot-instructions.md',

  // Copilot has `copilot login` but no status command, so there are no
  // `statusArgs`: a signed-out agent is learned from ACP's auth-required error,
  // which the adapter words as "not signed in" (its -32000 message).
  auth: { loginArgs: ['login'], signedOut: /Authentication required|not signed in/i },
  modes: [
    { id: 'default', label: 'Ask before actions', description: 'Edits and commands wait for your approval', safe: true },
    // Copilot's own read-only controls are its profile's restricted start
    // (ADR-0046), so this mode adds no flag of its own.
    { id: 'plan', label: 'Read-only', description: 'Native reads and Ordewell commands; lands nothing', readOnly: true },
    { id: 'allowAll', label: 'Allow all', description: 'Copilot runs edits and commands without asking (--allow-all)', autonomous: true },
  ],
};
