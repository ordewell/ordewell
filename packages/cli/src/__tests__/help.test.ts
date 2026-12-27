import { describe, expect, it, vi } from 'vitest';
import { COMMANDS } from '../commands/registry';
import { printCommandHelp, printHelp } from '../help';
import { slashCommandTable } from '../tui/slash';

/** The global help, or a command's own page. */
function help(command?: string): string {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  try {
    if (command === undefined) printHelp(); else printCommandHelp(command);
  } finally {
    log.mockRestore();
  }
  return lines.join('\n');
}

describe('ordewell --help', () => {
  it.each([
    ['ru', 'Быстрый старт', 'Показать доступные команды'],
    ['uk', 'Швидкий старт', 'Показати доступні команди'],
    ['pl', 'Szybki start', 'Pokaż dostępne polecenia'],
  ])('localizes help without changing command syntax in %s', (language, heading, description) => {
    vi.stubEnv('ORDEWELL_LANG', language);
    try {
      const text = help();
      expect(text).toContain(heading);
      expect(text).toContain('ordewell plan --goal "text"');
      expect(slashCommandTable().find((item) => item.name === 'help')).toMatchObject({ usage: '/help', description });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lists the flags run and plan actually accept', () => {
    expect(help('run')).toContain('--stash');
    expect(help('run')).toContain('--without-isolation');
    expect(help('plan')).toContain('--yes');
    expect(help('plan')).toContain('--verbose');
  });

  it('lists ordewell report and its flags', () => {
    const text = help('report');

    expect(help()).toContain('ordewell report');
    expect(text).toContain('--run <id>|latest');
    expect(text).toContain('--output <file>     Write the Markdown');
  });

  it('does not call setup an interactive wizard, which reads nothing from stdin', () => {
    const line = help().split('\n').find((l) => l.includes('ordewell setup'));

    expect(line).toContain('setup');
    expect(line).not.toMatch(/interactive|wizard/i);
  });

  it('does not claim /settings sets the supervisor read budget', () => {
    const line = help().split('\n').find((l) => l.includes('supervisor reads'));

    expect(line).toContain('set only here or in settings.json');
    expect(line).not.toContain('/settings');
  });

  it.each([
    ['skip', '--reason'],
    ['setup', '--force'],
    ['setup', '--model'],
    ['models', '--set'],
  ])('lists %s %s on its command line', (command, option) => {
    const line = help().split('\n').filter((l) => l.includes(`ordewell ${command}`)).join('\n');

    expect(line).toContain(option);
  });

  it.each(['--id <id>', '--home <folder>'])('lists accounts add %s on its page', (option) => {
    expect(help('accounts')).toContain(option);
  });

  // Bug (#519): it had the key typed as an argument, which leaves it in the shell's history.
  it('does not tell anyone to type an API key as an argument', () => {
    expect(help()).toContain('ordewell key [set <p>]');
    for (const text of [help(), help('key')]) expect(text).not.toContain('<key>');
  });

  it('lists ordewell update, and that --dry-run only prints what it would run', () => {
    const line = help().split('\n').find((l) => l.includes('ordewell update'));

    expect(line).toContain('--dry-run');
  });

  it('lists ordewell leftovers and its --json option', () => {
    const line = help().split('\n').find((l) => l.includes('ordewell leftovers'));

    expect(line).toContain('--json');
    expect(help('leftovers')).toMatch(/^Usage: ordewell leftovers[^]*\nOptions:\n {2}--json /);
  });

  it('lists ordewell sessions restore with its listing, --from, --dry-run and --yes', () => {
    const text = help('sessions');
    const line = help().split('\n').find((l) => l.includes('ordewell sessions restore'));

    expect(line).toBeDefined();
    for (const option of ['--list', '--from <copy>', '--dry-run', '--yes']) expect(text).toContain(option);
  });
});

/**
 * What the global help listed before its options moved to the commands' pages:
 * a shorter text may move one of these, never lose it.
 */
describe('what moved out of the global help', () => {
  it.each<[string, string[]]>([
    ['tui', ['--workspace', '--port', '--ssh <host> [path]', 'ctrl-s', 'esc', 'ctrl-n / ctrl-p', 'ctrl-r', 'ctrl-x']],
    ['plan', ['--goal', '--runner', '--workspace', '--no-chat', '--yes', '--verbose']],
    ['run', ['--session-id', '--workspace', '--stash', '--without-isolation', '--unattended', '\n  0 ', '\n  1 ', '\n  2 ', '\n  3 ']],
    ['status', ['--session-id', '--json', '--output']],
    ['report', ['--run <id>|latest', '--output']],
    ['sessions', ['--workspace', '--json', '--discard-unmerged', '--list', '--from', '--dry-run', '--yes']],
    ['leftovers', ['--workspace', '--json']],
    ['skills', ['--workspace', '--json', 'shadowed']],
    ['add-task', ['--title', '--description', '--prompt', '--type ai|user', '--depends-on', '--json']],
    ['continue', ['--raise <tokens>', 'usage limit', 'git refused']],
    ['checkpoint', ['--raise <tokens>', '--answer <words>', '--yes', 'asks first']],
    ['stop', ['--server', '--session-id']],
    ['stop-server', ['--server', '--session-id']],
    ['web', ['--port', '--daemon']],
    ['key', ['openai_compatible <base-url> [-]', 'hidden prompt', 'stdin']],
    ['runners', ['--session-id']],
    ['accounts', ['--id <id>', '--home <folder>', 'login claude-code:work']],
    ['delegation', ['200M', '7.5M']],
    ['parallel', ['their planning', 'own limit']],
    ['setup', [
      '--force', '--model', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_APPROVAL_MODE', 'File writes are', 'always refused',
      'ORDEWELL_APPROVAL_ALLOW', 'web_search:<provider>', '!web_search:*', '!https://*', '!http://*', 'ORDEWELL_WEB_READ_BUDGET=0',
      'mcp:find-*', 'mcp-server:<name>@<hash>', '!mcp-server:*', 'anthropic, openai,', 'opencode, duckduckgo, openrouter, google, brave or searxng',
      'ORDEWELL_WEB_SEARCH', 'native', 'billed by it', 'A workspace cannot set it', 'ORDEWELL_EFFECT_ALLOW', 'none is by default',
      'ORDEWELL_NOTIFY_COMMAND', 'ORDEWELL_ESCALATION_ID, _KIND, _TASK and _REASON',
    ]],
  ])('is on the page of %s', (command, words) => {
    const text = help(command);
    expect(text).toMatch(new RegExp(`^Usage: ordewell (\\[tui\\]|${command === 'stop-server' ? 'stop' : command})`));
    for (const word of words) expect(text).toContain(word);
  });

  it('left the global options, every variable and the way to a page in the global help', () => {
    const text = help();
    expect(text).toContain('`ordewell <command> --help`');
    expect(text).toContain('`ordewell setup --help`');
    for (const option of ['--port N', '--session-id <id>', '--workspace /path', '--help', '--version', '-v']) expect(text).toContain(option);
    for (const variable of [
      'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'AI_PROVIDER', 'ORDEWELL_PLANNER_EFFORT', 'ORCHESTRATOR_MODEL', 'OPENROUTER_BASE_URL',
      'ORDEWELL_AUTONOMOUS_MODE', 'ORDEWELL_APPROVAL_MODE', 'ORDEWELL_APPROVAL_ALLOW', 'ORDEWELL_APPROVAL_DEFAULTS',
      'ORDEWELL_WEB_READ_BUDGET', 'ORDEWELL_WEB_SEARCH', 'ORDEWELL_EFFECT_ALLOW', 'ORDEWELL_NOTIFY_COMMAND', 'ORDEWELL_PORT',
      'ORDEWELL_DIRENV', 'ORDEWELL_RESEARCH_ENABLED', 'ORDEWELL_MAX_PARALLEL',
    ]) expect(text).toMatch(new RegExp(`^  ${variable} +\\S`, 'm'));
  });

  it('still names every registered command but the aliases, and says which tasks ask first', () => {
    const text = help();
    const unlisted = Object.keys(COMMANDS).filter((name) => !new RegExp(`ordewell ${name}(?![a-z-])`).test(text));
    expect(unlisted.sort()).toEqual(['approve', 'handoff', 'mark-complete', 'stop-server']);
    expect(text).toContain('deprecated name: handoff');
    expect(text).toContain('alias: mark-complete');
    expect(text).toContain('--yes skips the question');
    for (const command of ['complete', 'uncomplete', 'revert', 'checkpoint', 'cancel']) {
      expect(text).toMatch(new RegExp(`^  ordewell ${command} <id>.*asks first`, 'm'));
    }
    // At the root a delegated task stops with no question.
    expect(text).toContain("(a delegated one in a subplanner's plan asks first)");
    expect(text).toMatch(/^ {2}ordewell force-start <id>.*asks past a merge gate/m);
  });
});
