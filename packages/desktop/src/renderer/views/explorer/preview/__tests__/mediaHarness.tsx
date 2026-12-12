import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { registerFrameCommands } from '../../../../frame/commands';
import { Frame } from '../../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../../frame/store';
import { CONNECTED, installBridge, type Call, type Harness } from '../../../../test/explorerHarness';
import { registerViews } from '../../../index';
import { fileTabId, openFile } from '../../fileTabs';

/**
 * What the image and video viewers' tests share: a window with the Explorer,
 * a daemon answering `files.content` as the test says, and blob: URLs that
 * jsdom does not have, recorded so a test can read what a URL holds and see
 * it revoked. A test file still mocks Monaco itself, as vi.mock is per file.
 */

const CHECKOUT = { kind: 'checkout' } as const;

export interface MediaTab {
  /** The blob each URL was made from. */
  blobs: Map<string, Blob>;
  revoked: string[];
  workspace(content: (call: Call) => unknown): Harness;
  mount(): Promise<void>;
  open(path: string): void;
  close(path: string): void;
}

export function mediaTab(): MediaTab {
  let store: FrameStore;
  let offs: Array<() => void> = [];
  const tab: MediaTab = {
    blobs: new Map(),
    revoked: [],
    workspace: (content) => installBridge({
      'git.repos': () => ({ repos: [{ repo: '.', branch: 'main', detached: false }] }),
      'sessions.list': () => [],
      'files.tree': () => ({ at: {}, dir: '', entries: [] }),
      'files.content': content,
    }),
    mount: async () => {
      store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
      offs.push(registerFrameCommands(store), registerViews(store.api));
      render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
    },
    open: (path) => act(() => openFile(store.api, '.', path, CHECKOUT, { preview: false })),
    close: (path) => act(() => store.api.closeTab({ kind: 'file', id: fileTabId('.', path), scope: CHECKOUT })),
  };

  beforeEach(() => {
    offs = [];
    tab.blobs.clear();
    tab.revoked.length = 0;
    let next = 0;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const url = `blob:app://renderer/${++next}`;
      tab.blobs.set(url, blob);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => { tab.revoked.push(url); });
  });
  afterEach(() => {
    for (const off of offs) off();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });
  return tab;
}

/** jsdom's Blob has no arrayBuffer(); FileReader reads it. */
export function bytesOf(blob: Blob): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve([...new Uint8Array(reader.result as ArrayBuffer)]);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

export function textOf(blob: Blob): Promise<string> {
  return bytesOf(blob).then((bytes) => String.fromCharCode(...bytes));
}
