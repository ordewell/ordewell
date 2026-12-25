import { describe, it, expect } from 'vitest';
import { attemptPrompt, composeAttemptPrompt, standingRules } from '../attemptKind';
import { joinPromptParts, promptPartSpans } from '../../models/PromptPart';
import { withBoardPins } from '../promptAugment';
import type { TurnFile } from '../harness/turnFiles';
import { PROMPT_SCENARIOS } from './fixtures/promptScenarios';
import firstMessages from './fixtures/firstMessages.json';

const golden: Record<string, string> = firstMessages;

describe('a first message told apart into parts', () => {
  it.each(PROMPT_SCENARIOS.map((s) => [s.name, s] as const))('sends the %s attempt the bytes it was sent before', (name, { kind, src }) => {
    const composed = composeAttemptPrompt(kind, src);

    expect(attemptPrompt(kind, src)).toBe(golden[name]);
    expect(composed.prompt).toBe(golden[name]);
    expect(joinPromptParts(composed.parts ?? [])).toBe(golden[name]);
  });
});

describe('the parts of a first message', () => {
  const scenario = (name: string) => {
    const found = PROMPT_SCENARIOS.find((s) => s.name === name);
    if (!found) throw new Error(`no scenario ${name}`);
    return composeAttemptPrompt(found.kind, found.src);
  };

  it('names each part, in the order the runner reads them, the brief last', () => {
    expect(scenario('change, beside and retried').parts?.map((p) => [p.kind, p.title])).toEqual([
      ['unattended', 'Unattended run'],
      ['priorOutputs', 'Prior task outputs'],
      ['skills', 'Task skills'],
      ['landingBeside', 'Work landing beside yours'],
      ['retryNote', 'The supervisor\'s note for this attempt'],
      ['brief', 'Brief'],
    ]);
    expect(scenario('attended change').parts?.map((p) => p.kind)).toEqual(['priorOutputs', 'skills', 'checkpoint', 'brief']);
    expect(scenario('read-only').parts?.map((p) => [p.kind, p.title])).toEqual([
      ['unattended', 'Unattended run'], ['skills', 'Task skills'], ['readOnly', 'Read-only task'], ['brief', 'Brief'],
    ]);
    expect(scenario('loop check, next round').parts?.map((p) => [p.kind, p.title])).toEqual([
      ['unattended', 'Unattended run'], ['sinceLastRound', 'Since your last round'], ['priorOutputs', 'Prior task outputs'],
      ['skills', 'Task skills'], ['readOnly', 'Read-only task'], ['loopCheck', 'You are this loop\'s check'], ['brief', 'Brief'],
    ]);
    expect(scenario('ops').parts?.map((p) => p.kind)).toEqual(['unattended', 'priorOutputs', 'previousAttempt', 'skills', 'brief']);
    expect(scenario('carried over').parts?.map((p) => p.kind)).toEqual(['unattended', 'priorOutputs', 'carriedOver', 'skills', 'landingBeside', 'retryNote', 'brief']);
  });

  it('makes a repair\'s brief what it is asked to merge', () => {
    const { parts } = scenario('repair');

    expect(parts?.map((p) => p.kind)).toEqual(['unattended', 'priorOutputs', 'brief']);
    expect(parts?.at(-1)?.text).toBe('Merge the integration branch into your worktree and resolve the conflict in src/parse.ts.');
  });

  it('gives a continue and a subplanner\'s goal no parts: each is one text', () => {
    const src = PROMPT_SCENARIOS[0].src;

    expect(composeAttemptPrompt({ kind: 'continuation', work: 'change', message: 'go on', resumeSessionId: 's' }, src).parts).toBeUndefined();
    expect(composeAttemptPrompt({ kind: 'delegated', readOnly: false }, { ...src, task: { ...src.task, goal: 'Ship it' } })).toEqual({ prompt: 'Ship it' });
  });

  it.each(PROMPT_SCENARIOS.map((s) => [s.name, s] as const))('spans the %s message in order, without overlap, to its last byte', (name, { kind, src }) => {
    const { prompt, parts = [] } = composeAttemptPrompt(kind, src);

    const spans = promptPartSpans(prompt, parts) ?? [];

    expect(spans.map((s) => s.kind)).toEqual(parts.map((p) => p.kind));
    expect(spans[0].start).toBe(0);
    expect(spans.at(-1)?.end).toBe(golden[name].length);
    for (let i = 1; i < spans.length; i++) expect(golden[name].slice(spans[i - 1].end, spans[i].start)).toBe('\n\n');
    expect(spans.map((s) => golden[name].slice(s.start, s.end))).toEqual(parts.map((p) => p.text));
  });

  it('spans nothing of a message the parts do not join to', () => {
    const { prompt, parts = [] } = scenario('ops');

    expect(promptPartSpans(`Contract first.\n\n${prompt}`, parts)).toBeUndefined();
    expect(promptPartSpans(prompt, [])).toBeUndefined();
  });

  it('puts the board\'s pins after the brief as their own part, the message as it was sent before', () => {
    const composed = scenario('read-only');

    const pinned = withBoardPins(composed, ['[pin] Use pnpm.', '[pin] Port 4000.']);

    expect(pinned.prompt).toBe(`${golden['read-only']}\n\n[pin] Use pnpm.\n[pin] Port 4000.`);
    expect(pinned.parts?.at(-1)).toEqual({ kind: 'boardPins', title: 'Board pins', text: '[pin] Use pnpm.\n[pin] Port 4000.' });
    expect(promptPartSpans(pinned.prompt, pinned.parts ?? [])?.map((s) => s.kind).slice(-2)).toEqual(['brief', 'boardPins']);
    expect(withBoardPins(composed, [])).toBe(composed);
    expect(withBoardPins({ prompt: 'go on' }, ['[pin] x'])).toEqual({ prompt: 'go on\n\n[pin] x' });
  });
});

describe('the guard on the shared install', () => {
  const found = (name: string) => {
    const scenario = PROMPT_SCENARIOS.find((s) => s.name === name);
    if (!scenario) throw new Error(`no scenario ${name}`);
    return scenario;
  };
  const worktree = { in: 'worktree', checkouts: ['/work/app'], links: ['node_modules', 'packages/core/node_modules', '.venv', 'vendor'] } as const;
  const WORKTREE_GUARD = [
    '## Installed dependencies',
    'The installed dependencies in this worktree are links into the user\'s own install in `/work/app`, which every task shares: `node_modules`, `packages/core/node_modules`, `.venv` and `vendor`. Anything written through a link lands in the user\'s copy.',
    '- Never install, update or delete dependencies in `/work/app`, and never link its `node_modules`, `.venv` or `vendor` into another folder.',
    '- If a dependency is missing or broken, do not repair the shared install: say so in a finding.',
    '- Before any command that installs, adds, updates or removes dependencies here (npm, pnpm, yarn, bun, pip, uv, composer), remove the links first: `rm -rf node_modules packages/core/node_modules`, `rm .venv`, `rm vendor`, then run it from this worktree\'s root. An install needs the network: where your commands have none, never start one, since `npm ci` deletes your links before it fails.',
    '- Never write a trailing slash on a path you delete (`rm -rf .venv/`): through a link, that deletes what the link points to.',
    '- In a checkout you make yourself (`git worktree add`, `git clone`), install with `cd <that folder> && <install command>`: `git worktree add` does not change directory.',
  ].join('\n');

  it('tells a change, a repair and a carry-over in a worktree that its installed dependencies are the user\'s, before where work lands beside it', () => {
    for (const name of ['change, beside and retried', 'repair', 'carried over']) {
      const { kind, src } = found(name);
      const { parts = [] } = composeAttemptPrompt(kind, { ...src, installs: worktree });

      const guard = parts.filter((p) => p.kind === 'installs');
      expect(guard).toEqual([{ kind: 'installs', title: 'Installed dependencies', text: WORKTREE_GUARD }]);
      const kinds = parts.map((p) => p.kind);
      if (kinds.includes('landingBeside')) expect(kinds.indexOf('installs')).toBe(kinds.indexOf('landingBeside') - 1);
      expect(kinds.at(-1)).toBe('brief');
    }
  });

  it('tells a task which repositories it only reads, and that git there knows no branches (ADR-0014)', () => {
    const { kind, src } = found('change, beside and retried');
    const textOf = (snapshots: string[]) => composeAttemptPrompt(kind, { ...src, snapshots }).parts?.find((p) => p.kind === 'snapshots')?.text;
    expect(textOf(['web'])).toBe('`web`: read-only here, a snapshot where git shows no local branches or other worktrees.');
    expect(textOf(['infra', 'web'])).toBe('`infra`, `web`: read-only here, snapshots where git shows no local branches or other worktrees.');
    expect(textOf([])).toBeUndefined();
    expect(standingRules(kind, { ...src, snapshots: ['web'] })).toContain('`web`: read-only here');
  });

  it('tells a read-only task, whose commands have no network, never to start an install', () => {
    const { kind, src } = found('read-only');

    const text = composeAttemptPrompt(kind, { ...src, installs: { in: 'worktree', checkouts: ['/work/app'], links: ['node_modules'] } }).parts?.find((p) => p.kind === 'installs')?.text;

    expect(text?.split('\n')).toEqual([
      '## Installed dependencies',
      'The installed dependencies in this worktree are links into the user\'s own install in `/work/app`, which every task shares: `node_modules`. Anything written through a link lands in the user\'s copy.',
      '- Never install, update or delete dependencies in `/work/app`, and never link its `node_modules`, `.venv` or `vendor` into another folder.',
      '- If a dependency is missing or broken, do not repair the shared install: say so in a finding.',
      '- Your commands run sealed, with no network: never start an install, since `npm ci` deletes your links before it fails.',
      '- Never write a trailing slash on a path you delete (`rm -rf .venv/`): through a link, that deletes what the link points to.',
      '- In a checkout you make yourself (`git worktree add`, `git clone`), install with `cd <that folder> && <install command>`: `git worktree add` does not change directory.',
    ]);
  });

  it('names every repository\'s checkout in a group', () => {
    const { kind, src } = found('change, beside and retried');

    const text = composeAttemptPrompt(kind, { ...src, installs: { in: 'worktree', checkouts: ['/work/api', '/work/web'], links: ['api/node_modules', 'web/vendor'] } }).parts?.find((p) => p.kind === 'installs')?.text ?? '';

    expect(text).toContain('links into the user\'s own install in `/work/api` and `/work/web`, which every task shares: `api/node_modules` and `web/vendor`.');
    expect(text).toContain('remove the links first: `rm -rf api/node_modules`, `rm web/vendor`, then run it');
  });

  it('tells an ops task in the user\'s checkout to install there only when its brief asks, from the folder the install is for', () => {
    const { kind, src } = found('ops');

    const { parts = [] } = composeAttemptPrompt(kind, { ...src, installs: { in: 'checkout', installs: ['node_modules', '.venv'] } });

    expect(parts.find((p) => p.kind === 'installs')).toEqual({
      kind: 'installs',
      title: 'Installed dependencies',
      text: [
        '## Installed dependencies',
        'This is the user\'s own checkout. Its installed dependencies (`node_modules` and `.venv`) are the user\'s install, and every task of this run uses it.',
        '- Install, update or delete dependencies here only when your brief asks for it: an install that fails or is stopped halfway leaves every task without dependencies.',
        '- Never link this checkout\'s `node_modules`, `.venv` or `vendor` into another folder, and never write a trailing slash on a path you delete.',
        '- An install meant for another folder runs from that folder: `cd <folder> && npm ci`. `git worktree add` does not change directory, so `git worktree add X && npm ci` installs here.',
      ].join('\n'),
    });
  });

  it('says nothing where nothing is installed, and nothing to a continue or a subplanner', () => {
    const { kind, src } = found('change, beside and retried');

    expect(composeAttemptPrompt(kind, { ...src, installs: { in: 'worktree', checkouts: ['/work/app'], links: [] } }).parts?.map((p) => p.kind)).not.toContain('installs');
    expect(composeAttemptPrompt(found('ops').kind, { ...src, installs: { in: 'checkout', installs: [] } }).parts?.map((p) => p.kind)).not.toContain('installs');
    expect(composeAttemptPrompt({ kind: 'continuation', work: 'change', message: 'go on', resumeSessionId: 's' }, { ...src, installs: worktree }).prompt).not.toContain('Installed dependencies');
    expect(composeAttemptPrompt({ kind: 'delegated', readOnly: false }, { ...src, task: { ...src.task, goal: 'Ship it' }, installs: worktree })).toEqual({ prompt: 'Ship it' });
  });
});

describe('the files a task was handed', () => {
  const found = (name: string) => {
    const scenario = PROMPT_SCENARIOS.find((s) => s.name === name);
    if (!scenario) throw new Error(`no scenario ${name}`);
    return scenario;
  };
  const DIR = '/work/app/.ordewell/sessions/s1/attachments';
  const files: TurnFile[] = [
    { kind: 'image', mime: 'image/png', path: `${DIR}/${'a'.repeat(64)}.png`, name: 'mockup.png', width: 1200, height: 800 },
    { kind: 'pdf', mime: 'application/pdf', path: `${DIR}/${'b'.repeat(64)}.pdf`, name: 'spec.pdf' },
  ];
  const NOTE = [
    'Attached files, on disk for you to read:',
    `- mockup.png (image, 1200x800): ${DIR}/${'a'.repeat(64)}.png`,
    `- spec.pdf (PDF): ${DIR}/${'b'.repeat(64)}.pdf`,
    'Read each where it is: the folder is read-only and outside your worktree. Copy one into the worktree only where the brief asks for the file there.',
  ].join('\n');

  it.each(['change, beside and retried', 'read-only', 'ops', 'carried over'])('names each file\'s path under the brief of a %s attempt', (name) => {
    const { kind, src } = found(name);

    const { prompt, parts = [] } = composeAttemptPrompt(kind, { ...src, files });

    expect(parts.at(-1)).toEqual({ kind: 'brief', title: 'Brief', text: `${src.task.prompt}\n\n${NOTE}` });
    expect(prompt).toBe(`${golden[name]}\n\n${NOTE}`);
  });

  it('names a file the session no longer holds by its name alone, after those it holds', () => {
    const { kind, src } = found('change, beside and retried');

    const { prompt } = composeAttemptPrompt(kind, { ...src, files: [files[1]], removedFiles: [files[0]] });

    expect(prompt).toBe([
      golden['change, beside and retried'],
      [
        'Attached files, on disk for you to read:',
        `- spec.pdf (PDF): ${DIR}/${'b'.repeat(64)}.pdf`,
        'Read each where it is: the folder is read-only and outside your worktree. Copy one into the worktree only where the brief asks for the file there.',
      ].join('\n'),
      'Attached files since removed from the session, so not there to read:\n- mockup.png (image, 1200x800)',
    ].join('\n\n'));
  });

  it('leaves a brief with no files, and a repair\'s merge, as they were', () => {
    expect(composeAttemptPrompt(found('read-only').kind, { ...found('read-only').src, files: [] }).prompt).toBe(golden['read-only']);
    expect(composeAttemptPrompt(found('repair').kind, { ...found('repair').src, files }).prompt).toBe(golden.repair);
  });
});
