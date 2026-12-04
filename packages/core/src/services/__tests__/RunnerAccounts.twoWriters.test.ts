import * as fs from 'fs';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeEnv, setEnv } from '../../testEnv';
import { addRunnerAccount, removeRunnerAccount, renameRunnerAccount } from '../RunnerAccounts';

/**
 * Two processes write accounts.json: VS Code's extension host, and the daemon
 * for Desktop, the TUI and the CLI. Here the other writer saves while this one
 * is between its read of the file and its write.
 */
const realRead = vi.hoisted(() => ({ fn: undefined as unknown as typeof import('fs').readFileSync }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  realRead.fn = real.readFileSync;
  const mocked = { ...real, readFileSync: vi.fn(real.readFileSync) };
  return { ...mocked, default: mocked };
});

let home: string;
let restore: () => void;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-two-writers-'));
  restore = setEnv(homeEnv(home));
});
afterEach(() => {
  vi.mocked(fs.readFileSync).mockImplementation(realRead.fn);
  restore();
});

/** Runs `other` once, just after this process's next read of accounts.json. */
function otherWriterAfterNextRead(other: () => void): void {
  otherWriterAfterEachRead([other]);
}

/** Runs the next of `others` just after each of this process's reads of accounts.json, one a read. */
function otherWriterAfterEachRead(others: ReadonlyArray<() => void>): void {
  const real = realRead.fn;
  const left = [...others];
  let writing = false;
  vi.mocked(fs.readFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
    const read = (real as (f: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(file, options);
    const other = !writing && String(file).endsWith('accounts.json') ? left.shift() : undefined;
    if (other) {
      writing = true;
      try {
        other();
      } finally {
        writing = false;
      }
    }
    return read;
  }) as typeof fs.readFileSync);
}

const saved = () => (JSON.parse(readFileSync(join(home, '.ordewell', 'accounts.json'), 'utf8')) as { accounts: Array<{ id: string; label: string }> }).accounts;

describe('two writers of accounts.json', () => {
  it('keeps both of two concurrent adds', () => {
    addRunnerAccount({ runner: 'codex', label: 'Lab' });
    otherWriterAfterNextRead(() => addRunnerAccount({ runner: 'codex', label: 'Personal' }));
    addRunnerAccount({ runner: 'codex', label: 'Work' });
    expect(saved().map((entry) => entry.id).sort()).toEqual(['lab', 'personal', 'work']);
  });

  it('does not bring back an account another writer removed during a rename', () => {
    addRunnerAccount({ runner: 'codex', label: 'Work' });
    addRunnerAccount({ runner: 'codex', label: 'Personal' });
    otherWriterAfterNextRead(() => removeRunnerAccount('codex:personal'));
    renameRunnerAccount('codex:work', 'Day job');
    expect(saved()).toEqual([expect.objectContaining({ id: 'work', label: 'Day job' })]);
  });

  it('keeps every account another writer saved, however many times it saves between a read and the write', () => {
    addRunnerAccount({ runner: 'codex', label: 'Lab' });
    otherWriterAfterEachRead(['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((label) => () => addRunnerAccount({ runner: 'codex', label })));
    addRunnerAccount({ runner: 'codex', label: 'Work' });
    expect(saved().map((entry) => entry.id).sort()).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'lab', 'work']);
  });

  it('refuses a second account in the folder another writer just gave an account', () => {
    addRunnerAccount({ runner: 'codex', label: 'Lab' });
    otherWriterAfterNextRead(() => addRunnerAccount({ runner: 'codex', label: 'Personal', home: join(home, 'shared') }));
    expect(() => addRunnerAccount({ runner: 'codex', label: 'Work', home: join(home, 'shared') })).toThrow(/Personal already uses/);
    expect(saved().map((entry) => entry.id)).toEqual(['lab', 'personal']);
  });
});
