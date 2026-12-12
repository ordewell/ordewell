import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pinSession, unpinSession } from '../sessionPins';
import { markSessionOpened } from '../sessionOpened';
import { watchSessionList } from '../sessionListWatch';

/*
 * A surface with no daemon socket (VS Code runs core in its own process), and
 * the daemon itself for a write another process made, hear the workspace's
 * pins and opens change from the files, as settings are heard.
 */

let workspace: string;
let watching: { dispose(): void } | undefined;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pins-watch-'));
  // A workspace Ordewell has written to: its sessions are there to list.
  fs.mkdirSync(path.join(workspace, '.ordewell'));
});
afterEach(() => {
  watching?.dispose();
  watching = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('watching a workspace\'s session list', () => {
  it('says the pins changed when another writer pins or unpins, and opened when a session is opened', async () => {
    const heard: string[] = [];
    watching = watchSessionList(workspace, (change) => heard.push(change));

    pinSession(workspace, 'session-a');
    await vi.waitFor(() => expect(heard).toEqual(['pins']));

    unpinSession(workspace, 'session-a');
    await vi.waitFor(() => expect(heard).toEqual(['pins', 'pins']));

    markSessionOpened(workspace, 'session-a');
    await vi.waitFor(() => expect(heard).toEqual(['pins', 'pins', 'opened']));
  });

  it('watches nothing, and writes nothing, in a folder Ordewell has never written to', () => {
    fs.rmSync(path.join(workspace, '.ordewell'), { recursive: true });
    expect(watchSessionList(workspace, () => {})).toBeUndefined();
    expect(fs.readdirSync(workspace)).toEqual([]);
  });

  it('says nothing once disposed', async () => {
    const heard: string[] = [];
    watching = watchSessionList(workspace, (change) => heard.push(change));
    watching!.dispose();
    pinSession(workspace, 'session-a');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard).toEqual([]);
  });
});
