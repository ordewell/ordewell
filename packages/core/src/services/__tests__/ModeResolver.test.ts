import { describe, it, expect } from 'vitest';
import { carryPlannedModes, launchMode, offeredForFull, plannedMode, readOnlyMode, type RunnerModeInfo } from '../ModeResolver';
import { createTask } from '../../models/Task';
import { ordewellManifest } from '../../plugins/builtin/ordewell.manifest';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { attemptModeOf } from '../harness/ordewell/modes';

const claude: RunnerModeInfo[] = [
  { id: 'default', label: 'Ask before edits', description: 'asks' },
  { id: 'auto', label: 'Auto', description: 'classifier', safe: true },
  { id: 'acceptEdits', label: 'Edit automatically', description: 'edits' },
  { id: 'plan', label: 'Plan mode', description: 'read-only', readOnly: true },
  { id: 'bypassPermissions', label: 'Bypass permissions', description: 'skips prompts', autonomous: true },
];
const opencode: RunnerModeInfo[] = [
  { id: 'build', label: 'Build', description: 'full access', autonomous: true, safe: true },
  { id: 'plan', label: 'Plan', description: 'read-only', readOnly: true },
];
const noReadOnly: RunnerModeInfo[] = [
  { id: 'write', label: 'Write', description: 'writes', autonomous: true, safe: true },
  { id: 'plan', label: 'Plan', description: 'untagged' },
];
const runnerModes = { 'claude-code': claude, opencode, custom: noReadOnly };

describe('offeredForFull (ADR-0028)', () => {
  it('is a mode the manifest tags autonomous, and nothing else', () => {
    const modes: RunnerModeInfo[] = [
      { id: 'ask', label: 'Ask', description: '', safe: true },
      { id: 'both', label: 'Both', description: '', safe: true, autonomous: true },
      { id: 'yolo', label: 'Yolo', description: '', autonomous: true },
      { id: 'plan', label: 'Read-only', description: '', readOnly: true },
    ];
    expect(['ask', 'both', 'yolo', 'plan', 'gone'].filter((id) => offeredForFull(modes, id))).toEqual(['both', 'yolo']);
    expect(offeredForFull(modes, undefined)).toBe(false);
    expect(offeredForFull(undefined, 'yolo')).toBe(false);
    // An untagged manifest's positional fallback is not a tag.
    expect(offeredForFull([{ id: 'build', label: 'Build', description: '' }], 'build')).toBe(false);
  });
});

describe('readOnlyMode', () => {
  it('is the mode the manifest tags readOnly, never one found by id', () => {
    expect(readOnlyMode(claude)).toBe('plan');
    expect(readOnlyMode(noReadOnly)).toBeUndefined();
    expect(readOnlyMode(undefined)).toBeUndefined();
  });
});

describe('plannedMode (ADR-0031)', () => {
  it('lands a new task on the level\'s mode', () => {
    expect(plannedMode('claude-code', runnerModes, {}, true)).toEqual({ ok: true, mode: 'bypassPermissions' });
    expect(plannedMode('claude-code', runnerModes, {}, false)).toEqual({ ok: true, mode: 'auto' });
    expect(plannedMode('claude-code', runnerModes, { readOnly: false }, false)).toEqual({ ok: true, mode: 'auto' });
  });

  it('lands a read-only task on the runner\'s read-only mode at either level', () => {
    expect(plannedMode('claude-code', runnerModes, { readOnly: true }, true)).toEqual({ ok: true, mode: 'plan' });
    expect(plannedMode('opencode', runnerModes, { readOnly: true }, false)).toEqual({ ok: true, mode: 'plan' });
  });

  it('refuses a read-only task on a runner without a read-only mode, naming those with one', () => {
    const result = plannedMode('custom', runnerModes, { readOnly: true }, true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('"custom" has no read-only mode');
    expect(result.error).toContain('claude-code, opencode');
  });

  it('keeps a task\'s current mode when the planner asks for no change, so a hand-picked mode survives', () => {
    expect(plannedMode('claude-code', runnerModes, { current: 'default' }, true)).toEqual({ ok: true, mode: 'default' });
    expect(plannedMode('claude-code', runnerModes, { current: 'default', readOnly: false }, true)).toEqual({ ok: true, mode: 'default' });
    expect(plannedMode('claude-code', runnerModes, { current: 'plan' }, true)).toEqual({ ok: true, mode: 'plan' });
  });

  it('takes a read-only task off its read-only mode only when told readOnly: false', () => {
    expect(plannedMode('claude-code', runnerModes, { current: 'plan', readOnly: false }, false)).toEqual({ ok: true, mode: 'auto' });
  });

  it('replaces a current mode the runner does not offer with the level\'s mode', () => {
    expect(plannedMode('opencode', runnerModes, { current: 'bypassPermissions' }, true)).toEqual({ ok: true, mode: 'build' });
  });

  it('decides nothing for a runner whose modes it was not given', () => {
    expect(plannedMode('claude-code', undefined, { current: 'default' }, true)).toEqual({ ok: true, mode: undefined });
  });
});

describe('carryPlannedModes', () => {
  const catalog = { runnerModes, autonomousDefault: true };
  const task = (id: string, taskMode: string, assignedRunner = 'claude-code') => createTask({ id, title: id, prompt: id, assignedRunner, taskMode });

  it('keeps a matched task\'s writable mode when the restatement leaves it writable', () => {
    expect(carryPlannedModes([task('a', 'default')], [task('a', 'bypassPermissions')], catalog).map((t) => t.taskMode)).toEqual(['default']);
  });

  it('takes read-only from the restatement, either way', () => {
    expect(carryPlannedModes([task('a', 'default')], [task('a', 'plan')], catalog)[0].taskMode).toBe('plan');
    expect(carryPlannedModes([task('a', 'plan')], [task('a', 'bypassPermissions')], catalog)[0].taskMode).toBe('bypassPermissions');
  });

  it('leaves new tasks, manual tasks and modes the new runner lacks to the restatement', () => {
    const manual = { ...task('m', 'default'), type: 'user' as const };
    const [added, kept, moved] = carryPlannedModes(
      [manual, task('o', 'default')],
      [task('n', 'bypassPermissions'), { ...manual, taskMode: undefined }, task('o', 'build', 'opencode')],
      catalog,
    );
    expect([added.taskMode, kept.taskMode, moved.taskMode]).toEqual(['bypassPermissions', undefined, 'build']);
  });

  it('carries how a kept mode was chosen', () => {
    const picked = { ...task('a', 'auto'), taskModeSource: 'explicit' as const };
    expect(carryPlannedModes([picked], [{ ...task('a', 'bypassPermissions'), taskModeSource: 'default' }], catalog)[0]).toMatchObject({ taskMode: 'auto', taskModeSource: 'explicit' });
  });

  it('reaches subtasks', () => {
    const parent = (child: string) => ({ ...task('p', 'auto'), subtasks: [task('s', child)] });
    expect(carryPlannedModes([parent('acceptEdits')], [parent('bypassPermissions')], catalog)[0].subtasks[0].taskMode).toBe('acceptEdits');
  });
});

describe('launchMode: the mode a task launches in', () => {
  it('takes the level\'s mode now for a mode the level chose, either way', () => {
    expect(launchMode({ taskMode: 'auto', taskModeSource: 'default' }, claude, true)).toBe('bypassPermissions');
    expect(launchMode({ taskMode: 'bypassPermissions', taskModeSource: 'default' }, claude, false)).toBe('auto');
    expect(launchMode({ taskMode: 'auto', taskModeSource: 'default' }, claude, false)).toBe('auto');
  });

  it('keeps a mode set on purpose, even one a level resolves to', () => {
    expect(launchMode({ taskMode: 'auto', taskModeSource: 'explicit' }, claude, true)).toBe('auto');
    expect(launchMode({ taskMode: 'bypassPermissions', taskModeSource: 'explicit' }, claude, false)).toBe('bypassPermissions');
  });

  it('never replaces the read-only mode', () => {
    expect(launchMode({ taskMode: 'plan', taskModeSource: 'default' }, claude, true)).toBe('plan');
    expect(launchMode({ taskMode: 'plan' }, claude, true)).toBe('plan');
  });

  it('reads a task saved without a source as the level\'s only where its mode is one a level resolves to', () => {
    expect(launchMode({ taskMode: 'auto' }, claude, true)).toBe('bypassPermissions');
    expect(launchMode({ taskMode: 'bypassPermissions' }, claude, false)).toBe('auto');
    expect(launchMode({ taskMode: 'acceptEdits' }, claude, true)).toBe('acceptEdits');
    expect(launchMode({ taskMode: 'default' }, claude, false)).toBe('default');
  });

  it('leaves a mode alone where the runner\'s modes are unknown', () => {
    expect(launchMode({ taskMode: 'auto', taskModeSource: 'default' }, undefined, true)).toBe('auto');
    expect(launchMode({}, claude, true)).toBeUndefined();
  });
});

describe('the built-in runner\'s modes (ADR-0070)', () => {
  // Every provider runner has the one set; OpenRouter's stands for them.
  const ORDEWELL_MANIFEST = ordewellManifest('openrouter');
  const modes = { openrouter: ORDEWELL_MANIFEST.modes ?? [] };
  /** The mode a planned task's attempt runs in, through the flags a spawn resolves from its manifest. */
  const attempt = (mode: string | undefined) => {
    if (mode === undefined) throw new Error('no mode planned');
    return attemptModeOf({ kind: 'task', cwd: '.', mode, flags: resolveTaskRunnerFlags(ORDEWELL_MANIFEST, { mode }) });
  };

  it('maps Full and Guarded onto its full and guarded modes, and a read-only task onto read-only at either level', () => {
    const full = plannedMode('openrouter', modes, {}, true);
    const guarded = plannedMode('openrouter', modes, {}, false);
    expect([full, guarded]).toEqual([{ ok: true, mode: 'full' }, { ok: true, mode: 'guarded' }]);
    expect(plannedMode('openrouter', modes, { readOnly: true }, true)).toEqual({ ok: true, mode: 'read-only' });
    expect(plannedMode('openrouter', modes, { readOnly: true }, false)).toEqual({ ok: true, mode: 'read-only' });
  });

  it('starts each planned mode as itself: no mode is unavailable, and read-only reaches the runner as a read-only task', () => {
    expect(['full', 'guarded', 'read-only'].map((mode) => attempt(mode))).toEqual(['full', 'guarded', 'read-only']);
    expect(resolveTaskRunnerFlags(ORDEWELL_MANIFEST, { mode: 'read-only' }).readOnly).toBe(true);
    expect(resolveTaskRunnerFlags(ORDEWELL_MANIFEST, { mode: 'guarded' }).readOnly).toBeUndefined();
  });
});
