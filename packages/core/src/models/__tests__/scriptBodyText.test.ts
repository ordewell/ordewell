import { describe, it, expect } from 'vitest';
import { commandLine, scriptBodyText, scriptTaskLine, scriptTaskText, timeLimitText } from '../ScriptTask';

/**
 * A script task's body as a reader is shown it (ADR-0035): the approval card
 * puts it in front of the user as the consent, so each command must read as
 * exactly what runs.
 */
describe('commandLine', () => {
  it('quotes a word only where it needs to be', () => {
    expect(commandLine(['git', 'push', 'origin', 'feature/login'])).toBe('git push origin feature/login');
    expect(commandLine(['git', 'commit', '-m', "it's done"])).toBe("git commit -m 'it'\\''s done'");
    expect(commandLine(['printf', ''])).toBe("printf ''");
  });

  it('writes a line break or an invisible character as its escape, so one command is never two lines or reads reordered', () => {
    expect(commandLine(['echo', 'a\nrm -rf ~'])).toBe("echo $'a\\nrm -rf ~'");
    // A right-to-left override would make the rest of the word display backwards.
    expect(commandLine(['git', 'tag', 'v1‮2'])).toBe("git tag $'v1\\u202E2'");
    expect(commandLine(['echo', 'tab\there'])).toBe("echo $'tab\\there'");
    // A letter that is drawn as nothing; what picks an emoji's look is left with it.
    expect(commandLine(['echo', 'a\u3164b', '\u2764\ufe0f'])).toBe("echo $'a\\u3164b' '\u2764\ufe0f'");
  });
});

describe('scriptBodyText', () => {
  it('shows each command on a line of its own, then the time limit', () => {
    expect(scriptBodyText({ commands: [['git', 'push'], ['git', 'push', '--tags']], timeoutMs: 600_000 })).toBe('git push\ngit push --tags\n\nTime limit: 10 minutes.');
  });

  it('shows a script as written, but for a character a reader cannot see', () => {
    expect(scriptBodyText({ script: 'set -e\r\nfor f in *; do\n\techo "$f"\ndone‮', timeoutMs: 90_000 }))
      .toBe('set -e\r\nfor f in *; do\n\techo "$f"\ndone<U+202E>\n\nTime limit: 90 seconds.');
    expect(scriptBodyText({ script: 'echo a\u3164b \u2764\ufe0f', timeoutMs: 90_000 })).toContain('echo a<U+3164>b \u2764\ufe0f\n');
  });
});

describe('timeLimitText', () => {
  it('says a limit in the largest whole unit', () => {
    expect(timeLimitText(3_600_000)).toBe('1 hour');
    expect(timeLimitText(90_000)).toBe('90 seconds');
    expect(timeLimitText(1_500)).toBe('1500 milliseconds');
  });
});

describe('scriptTaskText', () => {
  it('is the body the approval card shows, so a row lists what the user consented to', () => {
    const task = { type: 'script' as const, commands: [['git', 'tag', 'v1']], timeoutMs: 90_000 };
    expect(scriptTaskText(task)).toBe(scriptBodyText({ commands: [['git', 'tag', 'v1']], timeoutMs: 90_000 }));
  });

  it('says so when the plan holds no valid body, or the task is no script task', () => {
    expect(scriptTaskText({ type: 'script' })).toBe('This script task has no valid body, so it cannot run.');
    expect(scriptTaskText({ type: 'ai', script: 'echo hi' })).toBe('This script task has no valid body, so it cannot run.');
  });
});

describe('scriptTaskLine', () => {
  const line = (script: string): string => scriptTaskLine({ type: 'script', script });

  it('is the first line of a script that says something, past its #! line', () => {
    expect(line('#!/bin/bash\n# Watches the build and ends when it is green\nset -e\nmake')).toBe('# Watches the build and ends when it is green');
    expect(line('#!/usr/bin/env bash\r\n\r\n#\r\n# -----\r\n# shellcheck disable=SC2086\r\nset -euo pipefail\r\n  npm test\r\n')).toBe('npm test');
    expect(line('set -e; make')).toBe('set -e; make');
    expect(line('npm test\nnpm run lint')).toBe('npm test');
  });

  it('is nothing where no line says anything, and never the time limit', () => {
    expect(line('#!/bin/bash\nset -e\n')).toBe('');
  });

  it('is the first command of a list, and says when a body cannot run', () => {
    expect(scriptTaskLine({ type: 'script', commands: [['git', 'push'], ['git', 'push', '--tags']] })).toBe('git push');
    expect(scriptTaskLine({ type: 'script' })).toBe('This script task has no valid body, so it cannot run.');
  });
});
