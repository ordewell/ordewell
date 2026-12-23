import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeDir } from '@ordewell/core/testing';
import { knownProjects } from '../projects';

let root: string;
const folder = (name: string) => join(root, name);
function project(name: string, saved: string): string {
  const sessions = join(folder(name), '.ordewell', 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 's.json'), '{}');
  utimesSync(join(sessions, 's.json'), new Date(saved), new Date(saved));
  return folder(name);
}

describe('the folders a phone may start in', () => {
  beforeAll(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ordewell-projects-'))); });
  afterAll(() => removeDir(root));

  it('are those with a saved session, the last used first, each once', () => {
    const old = project('old', '2026-01-01T00:00:00.000Z');
    const recent = project('recent', '2026-03-01T00:00:00.000Z');
    expect(knownProjects([old, recent, old])).toEqual([
      { path: recent, lastUsedAt: '2026-03-01T00:00:00.000Z' },
      { path: old, lastUsedAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('are not a folder with state and no session, one that is gone, or a name that is not a full path', () => {
    mkdirSync(join(folder('pinned'), '.ordewell', 'sessions', 'logs.json'), { recursive: true });
    writeFileSync(join(folder('pinned'), '.ordewell', 'session-pins.json'), '[]');
    expect(knownProjects([folder('pinned'), folder('gone'), 'recent', '.', ''])).toEqual([]);
  });

  it('take no session file that is a link for a saved session', () => {
    mkdirSync(join(folder('linked'), '.ordewell', 'sessions'), { recursive: true });
    const elsewhere = project('elsewhere', '2026-01-01T00:00:00.000Z');
    try {
      symlinkSync(join(elsewhere, '.ordewell', 'sessions', 's.json'), join(folder('linked'), '.ordewell', 'sessions', 's.json'));
    } catch { return; /* Windows without the right to make file links. */ }
    expect(knownProjects([folder('linked')])).toEqual([]);
  });
});
