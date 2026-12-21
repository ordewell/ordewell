import { describe, expect, it, vi } from 'vitest';
import { printHelp } from '../help';

function help(): string {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  try {
    printHelp();
  } finally {
    log.mockRestore();
  }
  return lines.join('\n');
}

describe('ordewell --help', () => {
  it('lists the flags run and plan actually accept', () => {
    const text = help();

    expect(text).toContain('--stash');
    expect(text).toContain('--without-isolation');
    expect(text).toContain('--yes');
    expect(text).toContain('--verbose');
  });

  it('lists ordewell report and its flags', () => {
    const text = help();

    expect(text).toContain('ordewell report');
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
    ['accounts', '--id'],
    ['models', '--set'],
  ])('lists %s %s on its command line', (command, option) => {
    const line = help().split('\n').filter((l) => l.includes(`ordewell ${command}`)).join('\n');

    expect(line).toContain(option);
  });

  // Bug (#519): it had the key typed as an argument, which leaves it in the shell's history.
  it('does not tell anyone to type an API key as an argument', () => {
    const text = help();
    expect(text).toContain('ordewell key [set <p>]');
    expect(text).not.toContain('<key>');
  });

  it('lists ordewell update, and that --dry-run only prints what it would run', () => {
    const line = help().split('\n').find((l) => l.includes('ordewell update'));

    expect(line).toContain('--dry-run');
  });

  it('lists ordewell leftovers and its --json option', () => {
    const text = help();
    const line = text.split('\n').find((l) => l.includes('ordewell leftovers'));

    expect(line).toContain('--json');
    expect(text).toContain('Leftovers options:');
  });

  it('lists ordewell sessions restore with its listing, --from, --dry-run and --yes', () => {
    const text = help();
    const line = text.split('\n').find((l) => l.includes('ordewell sessions restore'));

    expect(line).toBeDefined();
    for (const option of ['--list', '--from <copy>', '--dry-run', '--yes']) expect(text).toContain(option);
  });
});
