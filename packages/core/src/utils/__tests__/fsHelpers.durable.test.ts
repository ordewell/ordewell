import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../fsHelpers';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync), renameSync: vi.fn(actual.renameSync) };
});

/**
 * A save survives a power loss, not only a crash (ADR-0081): the new file's
 * bytes reach the disk before the rename swaps it in, and the rename itself
 * before the save returns.
 */

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-durable-'));
  vi.mocked(fs.fsyncSync).mockClear();
  vi.mocked(fs.renameSync).mockClear();
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** What each fsync was given, as it was called, and where the rename fell among them. */
let described: string[] = [];
let realFsync: typeof fs.fsyncSync;
beforeAll(async () => { realFsync = (await vi.importActual<typeof import('fs')>('fs')).fsyncSync; });
beforeEach(() => {
  described = [];
  vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
    described.push(fs.fstatSync(fd).isDirectory() ? 'fsync dir' : 'fsync file');
    return realFsync(fd);
  });
});

function order(): string[] {
  const syncs = vi.mocked(fs.fsyncSync).mock.invocationCallOrder.map((n, i) => [n, described[i]] as const);
  const renames = vi.mocked(fs.renameSync).mock.invocationCallOrder.map((n) => [n, 'rename'] as const);
  return [...syncs, ...renames].sort((a, b) => a[0] - b[0]).map(([, what]) => what);
}

describe('writeFileAtomic', () => {
  it.skipIf(process.platform === 'win32')('syncs the new file before the rename and its directory after it', () => {
    const file = path.join(dir, 'session.json');

    writeFileAtomic(file, '{"plan":1}');

    expect(fs.readFileSync(file, 'utf8')).toBe('{"plan":1}');
    expect(order()).toEqual(['fsync file', 'rename', 'fsync dir']);
  });

  // Windows cannot open a directory to sync it, so there the rename is not
  // synced: a machine crash just after a save can leave the previous copy in
  // place. The new file's bytes are still synced before it is swapped in.
  it.runIf(process.platform === 'win32')('on Windows syncs the new file before the rename and never tries its directory', () => {
    const file = path.join(dir, 'session.json');

    writeFileAtomic(file, '{"plan":1}');

    expect(fs.readFileSync(file, 'utf8')).toBe('{"plan":1}');
    expect(order()).toEqual(['fsync file', 'rename']);
  });

  it('still saves where the directory cannot be synced, as on Windows', () => {
    const file = path.join(dir, 'session.json');
    vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' });
      return realFsync(fd);
    });

    writeFileAtomic(file, '{"plan":2}');

    expect(fs.readFileSync(file, 'utf8')).toBe('{"plan":2}');
  });

  it('leaves no temp file beside the target', () => {
    writeFileAtomic(path.join(dir, 'a.json'), 'x');

    expect(fs.readdirSync(dir)).toEqual(['a.json']);
  });
});
