import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TaskLogEvent } from '../../models/TaskLog';
import { openTaskLog, readTaskLog } from '../taskLogStore';
import { deleteSession } from '../sessionStore';

/*
 * An attempt's log stays open while the attempt runs (#789). These count the
 * descriptors held on `.jsonl` files, which nothing else shows on every system.
 */

const handles = vi.hoisted(() => ({ open: new Map<number, string>(), opened: 0, closedAfterDelete: 0, otherVolumeName: false, failWrite: null as Error | null }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]).endsWith('.jsonl')) { handles.open.set(fd, String(args[0])); handles.opened++; }
      return fd;
    }) as typeof actual.openSync,
    closeSync: ((fd: number) => {
      const file = handles.open.get(fd);
      if (file && !actual.existsSync(file)) handles.closedAfterDelete++;
      actual.closeSync(fd);
      handles.open.delete(fd);
    }) as typeof actual.closeSync,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
      const stat = actual.fstatSync(...args);
      if (handles.otherVolumeName && stat) Object.assign(stat, { dev: BigInt(stat.dev) + 1n });
      return stat;
    }) as typeof actual.fstatSync,
    appendFileSync: ((...args: Parameters<typeof actual.appendFileSync>) => {
      const failure = handles.failWrite;
      handles.failWrite = null;
      if (failure) throw failure;
      actual.appendFileSync(...args);
    }) as typeof actual.appendFileSync,
  };
});

const text = (n: number): TaskLogEvent => ({ type: 'text', text: `line ${n}` });

describe('taskLogStore keeping a running attempt’s log open', () => {
  let baseDir: string;
  const where = () => ({ baseDir, sessionId: 'session-abc' });

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tasklog-handles-'));
    handles.open.clear();
    handles.opened = 0;
  });
  afterEach(() => { vi.unstubAllGlobals(); handles.otherVolumeName = false; fs.rmSync(baseDir, { recursive: true, force: true }); });

  it('opens the file once for every append, each on disk as it returns, and closes it with the attempt', () => {
    const log = openTaskLog(where(), 'task-1');
    expect(handles.open.size).toBe(0);

    log.append([text(1)]);
    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(1)]);
    log.append([text(2)]);
    log.append([text(3)]);
    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(1), text(2), text(3)]);
    expect(handles.opened).toBe(1);

    log.close?.();
    log.close?.();
    expect(handles.open.size).toBe(0);
  });

  it('still saves what settles after the attempt closed, holding nothing open for it', () => {
    const log = openTaskLog(where(), 'task-1');
    log.append([text(1)]);
    log.close?.();

    log.append([text(2)]);

    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(1), text(2)]);
    expect(handles.open.size).toBe(0);
  });

  it('notices a file deleted or moved away between appends, and goes on in the one at its path', () => {
    const log = openTaskLog(where(), 'task-1');
    const file = path.join(baseDir, '.ordewell', 'sessions', 'session-abc', 'tasks', 'task-1', '1.jsonl');
    log.append([text(1)]);
    fs.unlinkSync(file);
    log.append([text(2)]);
    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(2)]);

    fs.renameSync(file, `${file}.aside`);
    fs.writeFileSync(file, `${JSON.stringify(text(3))}\n`);
    log.append([text(4)]);
    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(3), text(4)]);
    expect(fs.readFileSync(`${file}.aside`, 'utf-8')).toBe(`${JSON.stringify(text(2))}\n`);
    expect(handles.open.size).toBe(1);
    log.close?.();
  });

  it('says so when the folder it wrote in is gone, holding nothing open, rather than write into nowhere', () => {
    const log = openTaskLog(where(), 'task-1');
    log.append([text(1)]);
    fs.rmSync(path.join(baseDir, '.ordewell'), { recursive: true });

    expect(() => log.append([text(2)])).toThrow('ENOENT');
    expect(handles.open.size).toBe(0);
  });

  it('holds a bounded number open, closing the one written to longest ago first, and loses nothing by it', () => {
    const logs = Array.from({ length: 257 }, (_, i) => openTaskLog(where(), `task-${i}`));
    for (const log of logs.slice(0, 256)) log.append([text(1)]);
    logs[0].append([text(2)]);
    expect(handles.open.size).toBe(256);

    logs[256].append([text(1)]);
    expect(handles.open.size).toBe(256);
    const held = [...handles.open.values()].map((file) => path.basename(path.dirname(file)));
    expect(held).toContain('task-0');
    expect(held).toContain('task-256');
    expect(held).not.toContain('task-1');

    logs[1].append([text(2)]);
    expect(readTaskLog(where(), 'task-1', 1)).toEqual([text(1), text(2)]);
    expect(handles.open.size).toBe(256);
    for (const log of logs) log.close?.();
    expect(handles.open.size).toBe(0);
  });

  it('lets go of a file a write failed on, and passes the failure on', () => {
    const log = openTaskLog(where(), 'task-1');
    log.append([text(1)]);
    handles.failWrite = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });

    expect(() => log.append([text(2)])).toThrow('no space left');
    expect(handles.open.size).toBe(0);
  });

  it('is let go of before its session is deleted, a child’s beneath it too, and another session’s is not', () => {
    const child = { baseDir, sessionId: 'child-1', rootSessionId: 'session-abc' };
    const logs = [openTaskLog(where(), 'task-1'), openTaskLog(child, 'task-1'), openTaskLog({ baseDir, sessionId: 'session-abcd' }, 'task-1')];
    for (const log of logs) log.append([text(1)]);
    handles.closedAfterDelete = 0;

    deleteSession('session-abc', baseDir);

    expect([...handles.open.values()].map((file) => path.relative(path.join(baseDir, '.ordewell', 'sessions'), file).split(path.sep)[0])).toEqual(['session-abcd']);
    expect(handles.closedAfterDelete).toBe(0);
    for (const log of logs) log.close?.();
  });

  it('keeps the file open on Windows too, where a path and a descriptor may name one volume differently', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    handles.otherVolumeName = true;
    const log = openTaskLog(where(), 'task-1');

    log.append([text(1)]);
    log.append([text(2)]);

    expect(handles.opened).toBe(1);
    log.close?.();
  });
});
