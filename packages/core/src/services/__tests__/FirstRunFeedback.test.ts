import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claimFirstRunFeedback, feedbackDue, type FirstRunFeedbackOptions } from '../FirstRunFeedback';
import type { ExecutionSummary } from '../SessionMessage';

const T0 = Date.parse('2026-11-21T09:00:00Z');

const passed: ExecutionSummary = { total: 3, completed: 3, failed: 0, blocked: 0, skipped: 0 };

describe('when an ended run is one to ask about', () => {
  const ran = (over: Partial<ExecutionSummary>): ExecutionSummary => ({ ...passed, ...over });

  it.each<[string, Parameters<typeof feedbackDue>[0], boolean]>([
    ['every task passed', { summary: passed, merged: false, waiting: false }, true],
    ['a skipped task beside merged changes', { summary: ran({ completed: 2, skipped: 1 }), merged: true, waiting: false }, true],
    ['a skipped task and nothing merged', { summary: ran({ completed: 2, skipped: 1 }), merged: false, waiting: false }, false],
    ['an open failure beside merged changes', { summary: ran({ completed: 2, failed: 1 }), merged: true, waiting: false }, false],
    ['a task blocked by a failure', { summary: ran({ completed: 2, blocked: 1 }), merged: true, waiting: false }, false],
    ['something waiting for the person', { summary: passed, merged: true, waiting: true }, false],
    ['a plan with no task', { summary: { total: 0, completed: 0, failed: 0, blocked: 0, skipped: 0 }, merged: false, waiting: false }, false],
  ])('%s', (_, facts, due) => {
    expect(feedbackDue(facts)).toBe(due);
  });
});

describe('the first-run feedback notice', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-first-run-feedback-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const claim = (overrides: Partial<FirstRunFeedbackOptions> = {}): boolean =>
    claimFirstRunFeedback({ interactive: true, env: {}, stateDir, now: () => T0, ...overrides });

  it.each<[string, Partial<FirstRunFeedbackOptions>]>([
    ['the surface has no person at it (no TTY, piped output, a headless command)', { interactive: false }],
    ['CI says so', { env: { CI: 'true' } }],
    ['CI says so in its own words', { env: { CI: 'woodpecker' } }],
  ])('is not shown, and nothing is recorded, when %s', (_, overrides) => {
    expect(claim(overrides)).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it.each(['1', 'true', 'yes', 'TRUE'])('is off, recording nothing, when ORDEWELL_NO_FEEDBACK_NOTICE=%s', (value) => {
    expect(claim({ env: { ORDEWELL_NO_FEEDBACK_NOTICE: value } })).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('stays on for an off switch set to anything else', () => {
    expect(claim({ env: { ORDEWELL_NO_FEEDBACK_NOTICE: '0' } })).toBe(true);
  });

  it('is shown where CI is set to say it is not CI', () => {
    expect(claim({ env: { CI: 'false' } })).toBe(true);
  });

  it('is never shown twice on a machine: the record is a file every surface and every later start reads', () => {
    expect(claim()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, 'first-run-feedback.json'), 'utf8'))).toEqual({ shownAt: '2026-11-21T09:00:00.000Z' });
    // Another surface's process, or the next start: nothing but the directory is shared.
    expect(claim({ now: () => T0 + 1000 })).toBe(false);
    expect(claim()).toBe(false);
  });

  it('counts any file at the record as shown, so an unreadable one never shows it again', () => {
    fs.writeFileSync(path.join(stateDir, 'first-run-feedback.json'), 'not json');
    expect(claim()).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is not shown when the record cannot be written, since it would then show at every passed run', () => {
    // POSIX file modes; Windows has no read-only directory to stand in for a home that refuses writes.
    const readOnly = path.join(stateDir, 'read-only');
    fs.mkdirSync(readOnly, { mode: 0o500 });
    try {
      expect(claim({ stateDir: readOnly })).toBe(false);
    } finally {
      fs.chmodSync(readOnly, 0o700);
    }
  });
});
