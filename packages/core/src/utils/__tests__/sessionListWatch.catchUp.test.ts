import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pinSession, unpinSession } from '../sessionPins';
import { watchSessionList } from '../sessionListWatch';

// Real files and stamps under a watch that never reports: macOS says nothing of a save made before it has armed one.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const watch = () => Object.assign(new EventEmitter(), { close: () => undefined });
  return { ...actual, watch, default: { ...actual, watch } };
});

let workspace: string;
let watching: { dispose(): void } | undefined;
let heard: string[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pins-catch-up-'));
  heard = [];
});
afterEach(() => {
  watching?.dispose();
  watching = undefined;
  vi.useRealTimers();
  fs.rmSync(workspace, { recursive: true, force: true });
});
const begin = () => { watching = watchSessionList(workspace, (change) => heard.push(change)); };

describe('a session list saved before the watch is armed', () => {
  it('is heard, once, though no event ever names it', () => {
    fs.mkdirSync(path.join(workspace, '.ordewell'));
    begin();
    pinSession(workspace, 'session-a');

    vi.advanceTimersByTime(500);
    expect(heard).toEqual(['pins']);
    vi.advanceTimersByTime(60_000);
    expect(heard).toEqual(['pins']);
  });

  it('is heard when the watch took seconds to arm, and not once disposed', () => {
    fs.mkdirSync(path.join(workspace, '.ordewell'));
    begin();
    vi.advanceTimersByTime(1_500);
    pinSession(workspace, 'session-a');
    vi.advanceTimersByTime(500);
    expect(heard).toEqual(['pins']);

    unpinSession(workspace, 'session-a');
    watching?.dispose();
    vi.advanceTimersByTime(60_000);
    expect(heard).toEqual(['pins']);
  });

  it('is heard in a state folder made since, whose watch arms as late', () => {
    begin();
    fs.mkdirSync(path.join(workspace, '.ordewell'));
    vi.advanceTimersByTime(1_000 + 100);
    expect(heard).toEqual([]);
    pinSession(workspace, 'session-a');
    vi.advanceTimersByTime(500);
    expect(heard).toEqual(['pins']);
  });
});
