import { describe, expect, it } from 'vitest';
import { unaskedNotice, uncommittedNotice } from '../firstScreenText';
import type { IsolationPreview, PreviewRepo, RepoHead } from '../../interfaces/IWorktreeIsolation';

const repo = (path: string, dirty: boolean, head: RepoHead = { kind: 'branch', branch: 'main', commit: 'a1b2c3d' }): PreviewRepo => ({ path, head, dirty });
const dirty = (...repos: PreviewRepo[]): IsolationPreview => ({ status: 'dirty', repos, shared: [] });

describe('uncommittedNotice', () => {
  it('names the branch, and says what a run does about it at the level set now', () => {
    const preview = dirty(repo('.', true));
    const asks = 'Uncommitted changes on main. A run will ask you how to start.';
    expect(uncommittedNotice(preview, 'watch')).toBe(asks);
    expect(uncommittedNotice(preview, 'off')).toBe(asks);
    expect(uncommittedNotice(preview, 'act')).toBe('Uncommitted changes on main. A run starts from your last commit, without them.');
  });

  it('promises nothing about a run before the settings are known', () => {
    expect(uncommittedNotice(dirty(repo('.', true)), undefined)).toBe('Uncommitted changes on main.');
  });

  it('names the repositories that hold them, not the clean ones, and counts a long list', () => {
    expect(uncommittedNotice(dirty(repo('api', true), repo('docs', false)), undefined)).toBe('Uncommitted changes in api.');
    expect(uncommittedNotice(dirty(repo('api', true), repo('web', true)), undefined)).toBe('Uncommitted changes in api and web.');
    expect(uncommittedNotice(dirty(...['a', 'b', 'c'].map((p) => repo(p, true))), undefined)).toBe('Uncommitted changes in a, b and c.');
    expect(uncommittedNotice(dirty(...['a', 'b', 'c', 'd', 'e'].map((p) => repo(p, true))), undefined)).toBe('Uncommitted changes in a, b and 3 more.');
  });

  it('names no branch where there is none to name', () => {
    expect(uncommittedNotice(dirty(repo('.', true, { kind: 'detached', commit: 'deadbee' })), undefined)).toBe('Uncommitted changes.');
    expect(uncommittedNotice(dirty(repo('.', true, { kind: 'unknown' } as RepoHead)), undefined)).toBe('Uncommitted changes.');
  });

  it.each(['ready', 'disabled', 'git-missing', 'no-commits', 'no-repo', 'failed'] as const)('says nothing for %s', (status) => {
    expect(uncommittedNotice({ status, repos: [], shared: [] }, 'watch')).toBeNull();
  });

  it('says nothing before the folder is read', () => {
    expect(uncommittedNotice(null, 'watch')).toBeNull();
    expect(uncommittedNotice(undefined, 'watch')).toBeNull();
  });
});

describe('unaskedNotice', () => {
  it('says what happens without asking, in one sentence when both are on, and nothing when neither is', () => {
    expect(unaskedNotice({ autorun: true })).toBe('Autorun is on: plans start without asking.');
    expect(unaskedNotice({ autonomous: true })).toBe('Full autonomy is on: agents work without asking.');
    expect(unaskedNotice({ autorun: true, autonomous: true })).toBe('Autorun and Full autonomy are on: plans start and agents work without asking.');
    expect(unaskedNotice({})).toBeNull();
  });
});
