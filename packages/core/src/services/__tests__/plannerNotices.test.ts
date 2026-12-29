import { describe, expect, it } from 'vitest';
import { AGENT_SIGN_IN_NOTE, agentInstallChoices, agentInstallRoutes } from '../plannerNotices';
import { RUNNER_IDS } from '../runnerCatalog';

// The commands and pages are the vendors' own, as their setup pages printed
// them on 2026-11-21: code.claude.com/docs/en/setup and github.com/openai/codex.
describe('agentInstallRoutes: how a first screen with nothing to plan says to get a coding agent', () => {
  it('gives Claude Code and Codex, each with its own one-line installer and page, on macOS and Linux', () => {
    expect(agentInstallRoutes('posix')).toEqual([
      { runner: 'claude-code', label: 'Claude Code', command: 'curl -fsSL https://claude.ai/install.sh | bash', docs: 'https://code.claude.com/docs/en/setup' },
      { runner: 'codex', label: 'Codex', command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', docs: 'https://github.com/openai/codex' },
    ]);
  });

  // Pasted into Command Prompt, a bare `irm` is no command: this form runs in it and in PowerShell alike.
  it('gives the PowerShell installers on Windows, in a form Command Prompt runs too', () => {
    expect(agentInstallRoutes('windows').map((route) => route.command)).toEqual([
      'powershell -ExecutionPolicy ByPass -c "irm https://claude.ai/install.ps1 | iex"',
      'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    ]);
  });

  it('says that signing in is done in the agent, not in Ordewell', () => {
    expect(AGENT_SIGN_IN_NOTE).toBe('Signing in happens in the agent itself: run claude or codex once in a terminal and follow its sign-in prompt.');
  });
});

// Each command and account as the vendor's own page printed it on 2026-12-29.
describe('agentInstallChoices: every agent a person can choose to install', () => {
  const on = (platform: 'posix' | 'windows') => Object.fromEntries(agentInstallChoices(platform).map((choice) => [choice.runner, choice]));

  it('names every supported agent, in the order every picker uses', () => {
    expect(agentInstallChoices('posix').map((choice) => choice.runner)).toEqual(RUNNER_IDS);
  });

  it('gives the command for macOS and Linux, and none where the vendor gives no single one', () => {
    expect(Object.fromEntries(agentInstallChoices('posix').map((choice) => [choice.runner, choice.command]))).toEqual({
      'claude-code': 'curl -fsSL https://claude.ai/install.sh | bash',
      codex: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
      opencode: 'curl -fsSL https://opencode.ai/v2/install | bash',
      pi: 'curl -fsSL https://pi.dev/install.sh | sh',
      'copilot-cli': 'curl -fsSL https://gh.io/copilot-install | bash',
      'qwen-code': 'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
      cline: 'npm install -g cline',
      'gemini-cli': 'npm install -g @google/gemini-cli',
      'cursor-agent': undefined,
      goose: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash',
      'antigravity-cli': 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      'deepseek-harness': undefined,
      'grok-build': undefined,
      'kimi-code': 'curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash',
    });
  });

  it('gives the command for Windows in a form Command Prompt runs too', () => {
    expect(Object.fromEntries(agentInstallChoices('windows').map((choice) => [choice.runner, choice.command]))).toEqual({
      'claude-code': 'powershell -ExecutionPolicy ByPass -c "irm https://claude.ai/install.ps1 | iex"',
      codex: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
      opencode: 'npm install -g @opencode/cli',
      pi: 'powershell -c "irm https://pi.dev/install.ps1 | iex"',
      'copilot-cli': 'winget install GitHub.Copilot',
      'qwen-code': 'powershell -ExecutionPolicy ByPass -c "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex"',
      cline: 'npm install -g cline',
      'gemini-cli': 'npm install -g @google/gemini-cli',
      'cursor-agent': undefined,
      goose: undefined,
      'antigravity-cli': 'powershell -ExecutionPolicy ByPass -c "irm https://antigravity.google/cli/install.ps1 | iex"',
      'deepseek-harness': undefined,
      'grok-build': undefined,
      'kimi-code': 'powershell -ExecutionPolicy ByPass -c "irm https://code.kimi.ai/kimi-code/install.ps1 | iex"',
    });
  });

  it('says in a few words what account each needs, "free" only where its vendor does, and never an amount', () => {
    const accounts = agentInstallChoices('posix').map((choice) => [choice.runner, choice.account] as const);
    for (const [runner, account] of accounts) {
      expect(account, runner).toMatch(/\S/);
      expect(account.split(' ').length, runner).toBeLessThanOrEqual(7);
      expect(account, runner).not.toMatch(/[$€\d]/);
    }
    expect(accounts.filter(([, account]) => /free/i.test(account)).map(([runner]) => runner)).toEqual(['opencode', 'copilot-cli', 'antigravity-cli']);
  });

  it('ends at a sign-in in the agent itself, or at a key in Ordewell for one that plans only on that', () => {
    const next = on('posix');
    expect(next['claude-code'].next).toBe('Then start it once in a terminal and sign in if it asks.');
    for (const runner of ['deepseek-harness', 'grok-build', 'kimi-code']) expect(next[runner].next, runner).toBe('Then add its API key in Ordewell.');
  });

  // OpenCode's own models page says so of several, its default one among them.
  it('says of OpenCode alone what some of its free models do with what is sent', () => {
    expect(agentInstallChoices('posix').flatMap((choice) => (choice.note ? [[choice.runner, choice.note]] : []))).toEqual([
      ['opencode', 'Some of its free models may use what you send to improve them.'],
    ]);
  });

  it('says what an npm command needs first', () => {
    expect(on('posix').cline.needs).toBe('Needs Node.js.');
    expect(on('windows').opencode.needs).toBe('Needs Node.js.');
    expect(on('posix').opencode.needs).toBeUndefined();
  });
});
