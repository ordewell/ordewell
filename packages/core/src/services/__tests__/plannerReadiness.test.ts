import { afterEach, describe, it, expect } from 'vitest';
import { plannerNotReady, plannerNotReadyFor, describePlannerNotReady, TERMINAL_UI_COMMANDS, CHAT_COMMANDS, HEADLESS_CLI_COMMANDS, type PlannerNotReady, type PlannerReadinessConfig } from '../plannerReadiness';
import { recordRunnerAuth, resetRunnerAuth, runnerSignIn, type RunnerAuth } from '../runnerAuth';
import { describeUnusedPlanningKey } from '../plannerNotices';
import { detectInstalledPlanner, resetInstalledPlanner } from '../InstalledPlanner';

function config(over: Partial<PlannerReadinessConfig> & { key?: string }): PlannerReadinessConfig {
  const { key = '', ...rest } = over;
  return {
    aiProvider: 'openrouter',
    planningModel: 'openai/gpt-5',
    openaiCompatibleBaseUrl: '',
    getProviderApiKey: () => key,
    ...rest,
  };
}

/** The same choices as a host hands the preflight: it adds the orchestrator model the vendor transports read. */
function hostConfig(over: Partial<PlannerReadinessConfig> & { key?: string }) {
  return { ...config(over), orchestratorModel: '' };
}

const signedOutClaude: RunnerAuth = {
  state: 'signed-out',
  loginCommand: ['claude', 'auth', 'login'],
  detail: 'not logged in',
};

afterEach(() => resetRunnerAuth());

describe('plannerNotReady', () => {
  for (const provider of ['claude-code', 'codex', 'opencode']) {
    it(`lets ${provider} plan with no key and no model — its subscription is the credential`, () => {
      expect(plannerNotReady(config({ aiProvider: provider, planningModel: '' }))).toBeNull();
    });
  }

  it('refuses a vendor with no key, naming the provider and its key variable', () => {
    expect(plannerNotReady(config({ aiProvider: 'openrouter' }))).toEqual({
      code: 'no_key',
      provider: 'openrouter',
      label: 'OpenRouter',
      keyEnvVar: 'OPENROUTER_API_KEY',
    });
  });

  it('refuses openai_compatible with no base URL even when a key is set', () => {
    expect(plannerNotReady(config({ aiProvider: 'openai_compatible', key: 'k' }))).toMatchObject({
      code: 'no_base_url',
      provider: 'openai_compatible',
      baseUrlEnvVar: 'OPENAI_COMPATIBLE_BASE_URL',
    });
  });

  it('lets a keyless openai_compatible endpoint plan once it has a base URL and a model', () => {
    expect(plannerNotReady(config({ aiProvider: 'openai_compatible', openaiCompatibleBaseUrl: 'http://localhost:11434/v1' }))).toBeNull();
  });

  it('refuses a keyed vendor with no model', () => {
    expect(plannerNotReady(config({ key: 'sk', planningModel: '' }))).toMatchObject({ code: 'no_model', provider: 'openrouter' });
  });

  it('passes a fully configured vendor', () => {
    expect(plannerNotReady(config({ key: 'sk' }))).toBeNull();
  });
});

describe('plannerNotReady — a signed-out coding agent', () => {
  it('refuses a harness planner whose recorded verdict is signed out, with its own login command', () => {
    recordRunnerAuth('claude-code', signedOutClaude);

    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).toEqual({
      code: 'signed_out',
      provider: 'claude-code',
      label: 'Claude Code',
      runner: 'claude-code',
      signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] },
    });
  });

  it('asks the lookup it is given rather than the recorded verdict', () => {
    recordRunnerAuth('codex', { state: 'signed-in', loginCommand: ['codex', 'login'] });
    const asked: string[] = [];
    expect(plannerNotReady(config({ aiProvider: 'codex' }), (runner) => {
      asked.push(runner);
      return { state: 'signed-out', loginCommand: ['codex', 'login'] };
    })).toMatchObject({ code: 'signed_out', runner: 'codex', signIn: { login: ['codex', 'login'] } });
    expect(asked).toEqual(['codex']);
  });

  it('lets a signed-in or unknown agent plan — only the runner can say the user is out', () => {
    recordRunnerAuth('claude-code', { state: 'signed-in', loginCommand: ['claude', 'auth', 'login'] });
    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).toBeNull();

    recordRunnerAuth('claude-code', { state: 'unknown', loginCommand: ['claude', 'auth', 'login'] });
    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).toBeNull();

    resetRunnerAuth();
    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).toBeNull();
  });

  it('leaves a vendor planner judged by its key, whatever the agent verdict says', () => {
    recordRunnerAuth('claude-code', signedOutClaude);

    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'openrouter' }))).toMatchObject({ code: 'no_key' });
    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'openrouter', key: 'sk' }))).toBeNull();
  });
});

describe('describePlannerNotReady', () => {
  const noKey = plannerNotReady(config({ aiProvider: 'openrouter' }))!;

  it('leads a terminal user to /planner, naming the agents from the registry, and offers /key-set for the vendor', () => {
    expect(describePlannerNotReady(noKey, TERMINAL_UI_COMMANDS)).toBe(
      'No planner is ready. Pick one with /planner: Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose and Antigravity CLI plan with no API key, and DeepSeek Harness on a DeepSeek or OpenRouter key, Grok Build on an OpenRouter key and Kimi Code on an OpenAI-compatible provider key. ' +
      'To plan with OpenRouter instead, add OPENROUTER_API_KEY with /key-set.',
    );
  });

  it('spells the same message with the headless CLI commands', () => {
    expect(describePlannerNotReady(noKey, HEADLESS_CLI_COMMANDS)).toBe(
      'No planner is ready. Pick one with ordewell planner <id>: Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose and Antigravity CLI plan with no API key, and DeepSeek Harness on a DeepSeek or OpenRouter key, Grok Build on an OpenRouter key and Kimi Code on an OpenAI-compatible provider key. ' +
      'To plan with OpenRouter instead, add OPENROUTER_API_KEY with ordewell key set openrouter.',
    );
  });

  // Bug: the hint had the key typed as an argument, which leaves it in the shell's history.
  it('never tells the shell to type the key as an argument', () => {
    expect(HEADLESS_CLI_COMMANDS.setKey('openrouter')).not.toContain('<key>');
  });

  it('points a missing base URL at the same escape hatch', () => {
    const reason = plannerNotReady(config({ aiProvider: 'openai_compatible' }))!;
    const text = describePlannerNotReady(reason, TERMINAL_UI_COMMANDS);
    expect(text).toContain('/planner');
    expect(text).toContain('OPENAI_COMPATIBLE_BASE_URL');
  });

  // An API planner has no default model on purpose, so the refusal stays and names the one next step.
  it('tells a model-less vendor exactly where to pick its model, in the surface\'s spelling', () => {
    const reason = plannerNotReady(config({ key: 'sk', planningModel: '' }))!;
    expect(describePlannerNotReady(reason, TERMINAL_UI_COMMANDS)).toBe('No planner model selected for OpenRouter. Run /planner and pick a model for OpenRouter.');
    expect(describePlannerNotReady(reason, CHAT_COMMANDS)).toBe('No planner model selected for OpenRouter. Run /planner and pick a model for OpenRouter.');
    expect(describePlannerNotReady(reason, HEADLESS_CLI_COMMANDS)).toBe(
      'No planner model selected for OpenRouter. List its models with ordewell models, then pick one with ordewell model set <id>, or switch planner with ordewell planner <id>.',
    );
  });

  // The planner path: every built-in's hint, as the readiness gate words it.
  const PLANNER_TERMINAL: Record<string, string> = {
    'claude-code': 'Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.',
    codex: 'Codex is not signed in. Sign in with /login codex, or run codex login. Then try again.',
    opencode: 'OpenCode is not signed in. Run opencode auth login and choose a provider. Then try again.',
    'copilot-cli': 'GitHub Copilot CLI is not signed in. Sign in with /login copilot-cli, or run copilot login. Then try again.',
    'cursor-agent': 'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login. Then try again.',
    cline: 'Cline is not signed in. Sign in with /login cline, or run cline auth. Then try again.',
    'qwen-code': 'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there. Then try again.',
    'gemini-cli': 'Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a paid key, or run gemini and choose an API key, Vertex AI or a Code Assist licence (personal Google sign-in ended 2026-06-18; where Gemini\'s settings already save a sign-in in security.auth.selectedType, an API key choice included, Ordewell hands it no key of its own, so run /auth inside gemini and enter the API key there). Then try again.',
  };

  it.each(Object.keys(PLANNER_TERMINAL))('gives signed-out %s every way back in, in the chat\'s spelling', (runner) => {
    const signIn = runnerSignIn(runner)!;
    const reason: PlannerNotReady = { code: 'signed_out', provider: runner, label: signIn.label, runner, signIn };

    expect(describePlannerNotReady(reason, TERMINAL_UI_COMMANDS)).toBe(PLANNER_TERMINAL[runner]);
    expect(describePlannerNotReady(reason, CHAT_COMMANDS)).toBe(PLANNER_TERMINAL[runner]);
  });

  it('says the same thing once when the surface\'s own login is the runner\'s command', () => {
    const signIn = runnerSignIn('claude-code')!;
    const reason: PlannerNotReady = { code: 'signed_out', provider: 'claude-code', label: 'Claude Code', runner: 'claude-code', signIn };

    expect(describePlannerNotReady(reason, HEADLESS_CLI_COMMANDS)).toBe(
      'Claude Code is not signed in. Run claude auth login to sign in. Then try again.',
    );
  });
});

describe('a Cline planner whose credential hook found no key (no sign-out of its own)', () => {
  afterEach(() => resetInstalledPlanner());

  // What discovery records when Cline's hook refused before Cline was spawned.
  const clineNoKey: RunnerAuth = {
    state: 'signed-out', loginCommand: ['cline', 'auth'], detail: 'no provider key',
    signIn: { runner: 'cline', label: 'Cline', login: ['cline', 'auth'], needsKey: true },
  };

  it('refuses the turn for the key it lacks and names its setup, never that Cline is signed out', () => {
    recordRunnerAuth('cline', clineNoKey);
    const reason = plannerNotReadyFor(hostConfig({ aiProvider: 'cline', planningModel: '' }))!;

    expect(reason).toMatchObject({ code: 'signed_out', runner: 'cline', signIn: { needsKey: true } });
    expect(describePlannerNotReady(reason, CHAT_COMMANDS)).toBe(
      'Cline has no provider API key Ordewell can hand it. Set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough. Then try again.',
    );
    expect(describePlannerNotReady(reason, HEADLESS_CLI_COMMANDS)).toBe(
      'Cline has no provider API key Ordewell can hand it. Run cline auth and choose an API provider and enter its key; an account sign-in alone is not enough. Then try again.',
    );
  });

  it('offers a signed-in agent first, with the same lead', () => {
    const reason: PlannerNotReady = {
      code: 'signed_out', provider: 'cline', label: 'Cline', runner: 'cline', signIn: clineNoKey.signIn!,
      signedIn: { provider: 'codex', label: 'Codex' },
    };
    expect(describePlannerNotReady(reason, TERMINAL_UI_COMMANDS)).toBe(
      'Cline has no provider API key Ordewell can hand it. Codex is signed in: switch with /planner, or set it up with /login cline, or run cline auth, and choose an API provider and enter its key; an account sign-in alone is not enough. Then try again.',
    );
  });
});

describe('a signed-out planner refused while another installed agent is signed in', () => {
  afterEach(() => resetInstalledPlanner());

  const machineA = { plannerUsability: async (runner: string) => (
    runner === 'claude-code' ? { usable: true, auth: signedOutClaude }
      : runner === 'codex' ? { usable: true, auth: { state: 'signed-in' as const } }
        : { usable: false }
  ) };

  it('names the signed-in agent to switch to', async () => {
    await detectInstalledPlanner(machineA);
    recordRunnerAuth('claude-code', signedOutClaude);

    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).toMatchObject({
      code: 'signed_out',
      runner: 'claude-code',
      signedIn: { provider: 'codex', label: 'Codex' },
    });
  });

  it('names none when the other agent has been found signed out since', async () => {
    await detectInstalledPlanner(machineA);
    recordRunnerAuth('claude-code', signedOutClaude);
    recordRunnerAuth('codex', { state: 'signed-out' });

    expect(plannerNotReadyFor(hostConfig({ aiProvider: 'claude-code', planningModel: '' }))).not.toHaveProperty('signedIn');
  });

  it('words the switch first, with the surface\'s planner control, then the way back in', () => {
    const signIn = runnerSignIn('claude-code')!;
    const reason: PlannerNotReady = {
      code: 'signed_out', provider: 'claude-code', label: 'Claude Code', runner: 'claude-code', signIn,
      signedIn: { provider: 'codex', label: 'Codex' },
    };

    expect(describePlannerNotReady(reason, TERMINAL_UI_COMMANDS)).toBe(
      'Claude Code is not signed in. Codex is signed in: switch with /planner, or sign in with /login claude-code, or run claude auth login. Then try again.',
    );
    expect(describePlannerNotReady(reason, HEADLESS_CLI_COMMANDS)).toBe(
      'Claude Code is not signed in. Codex is signed in: switch with ordewell planner codex, or run claude auth login to sign in. Then try again.',
    );
  });
});

describe('describeUnusedPlanningKey (ADR-0076)', () => {
  it('says which agent plans and which found key it plans past, with the surface\'s command to change it', () => {
    expect(describeUnusedPlanningKey('claude-code', 'openai', TERMINAL_UI_COMMANDS.pickPlanner))
      .toBe('Planning with Claude Code. An OpenAI key was found and is not used for planning; /planner changes that.');
    expect(describeUnusedPlanningKey('codex', 'google', HEADLESS_CLI_COMMANDS.pickPlanner))
      .toBe('Planning with Codex. A Google Gemini key was found and is not used for planning; ordewell planner <id> changes that.');
    expect(describeUnusedPlanningKey('claude-code', 'openai_compatible', CHAT_COMMANDS.pickPlanner))
      .toBe('Planning with Claude Code. A Custom endpoint was found and is not used for planning; /planner changes that.');
  });
});
