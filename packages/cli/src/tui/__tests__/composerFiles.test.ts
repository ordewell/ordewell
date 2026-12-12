import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it, vi, type Mocked } from 'vitest';
import { DaemonRefusal, type Attachment } from '@ordewell/core';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import { render } from '../render';
import { stripAnsi } from '../ansi';
import type { TuiState } from '../state';
import { keptFile, type ClipboardHelpers } from '../attachFiles';
import { messagesOf } from './chat';

/** Core's 3×2 PNG fixture (models/__tests__/fixtures/attachments/3x2.png). */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==', 'base64');
const PNG_2001X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAB9EAAAABCAIAAADmXckUAAAAIklEQVR42u3CQREAAAgDIKMtmtGMZoh94Zjsqaqqqqqq/QeEg7om3fhJewAAAABJRU5ErkJggg==', 'base64');

/** A Mac clipboard holding `image`, or none. */
function macClipboard(image?: Buffer): ClipboardHelpers {
  return {
    platform: 'darwin',
    env: {},
    hasBin: () => true,
    run: async (_command, args) => {
      if (!image) return 1;
      writeFileSync(args[args.length - 1], image);
      return 0;
    },
  };
}

const stored = (name: string): Attachment => ({ id: `id-${name}`, sha256: 'a'.repeat(64), name, mime: 'image/png', bytes: PNG.length, width: 3, height: 2, kind: 'image' });

function harness(clipboard: ClipboardHelpers = macClipboard(PNG), workspace = '/ws', revives = false) {
  const api = {
    uploadAttachment: vi.fn(async (_sessionId: string, file: { name: string }) => stored(file.name)),
    startConversation: vi.fn().mockResolvedValue({ tasks: [] }),
    sendConversationMessage: vi.fn().mockResolvedValue({ tasks: [] }),
    getSettings: vi.fn().mockResolvedValue({}),
    followSession: vi.fn(() => ({ ready: Promise.resolve(true), ended: new Promise(() => {}), close: vi.fn() })),
  };
  let state: TuiState = initialState({ workspace });
  const pending: Action[] = [];
  const deps = {
    api: api as unknown as OrdewellApi,
    workspace,
    port: 3742,
    dispatch: (action: Action) => pending.push(action),
    newSessionId: () => 'session-new',
    setEnvVar: () => {},
    saveAutonomy: () => ({ overridden: false }),
    setMouseCapture: () => {},
    hasBin: () => true,
    pipeToClipboard: () => {},
    login: vi.fn(),
    writeTerminal: () => {},
    reviveDaemon: async () => revives,
    exit: () => {},
    clipboard,
  } satisfies EffectDeps;
  const effects: Effect[] = [];

  /** `action` reduced, and every effect it leads to run and its actions reduced in turn. */
  async function act(action: Action): Promise<void> {
    pending.push(action);
    while (pending.length > 0) {
      const next = reduce(state, pending.shift()!);
      state = next.state;
      for (const effect of next.effects) {
        effects.push(effect);
        await runEffect(effect, deps);
      }
    }
  }
  /** `effect` run as the runtime would, and what it dispatched reduced. */
  async function perform(effect: Effect): Promise<void> {
    await runEffect(effect, deps);
    for (const action of pending.splice(0)) await act(action);
  }
  return { act, perform, api: api as unknown as Mocked<OrdewellApi> & typeof api, effects, get state() { return state; } };
}

const paste = (text: string): Action => ({ type: 'key', key: { name: 'paste', text } });
const enter: Action = { type: 'key', key: { name: 'enter' } };
const painted = (state: TuiState): string => render(state).map(stripAnsi).join('\n');

describe('an empty paste on the planner composer', () => {
  it('attaches the image on the clipboard, and the message sends it', async () => {
    const h = harness();
    await h.act(paste(''));
    expect(painted(h.state)).toContain('clipboard.png');
    expect(h.state.editor.text).toBe('');

    await h.act(paste('what is this?'));
    await h.act(enter);
    expect(h.api.uploadAttachment).toHaveBeenCalledWith('session-new', { name: 'clipboard.png', mime: 'image/png', data: PNG.toString('base64') });
    expect(h.api.startConversation).toHaveBeenCalledWith('session-new', 'what is this?', undefined, '/ws', [stored('clipboard.png')]);
    expect(messagesOf(h.state)).toContainEqual(expect.objectContaining({ role: 'user', text: 'what is this?', attachments: [{ name: 'clipboard.png', kind: 'image' }] }));
    expect(painted(h.state)).not.toContain('backspace removes');
  });
});

/** A folder holding `files`, by name. */
function folderWith(files: Record<string, Buffer>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ow-composer-'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, name), bytes);
  return dir;
}

/** A path as the terminal types it when the file is dropped on it: quoted, which every platform's terminal reads. */
const dropped = (dir: string, name: string) => `'${path.join(dir, name)}'`;

describe('a file dragged onto the planner composer', () => {
  it('attaches it, reading its bytes, and types nothing', async () => {
    const dir = folderWith({ 'My Shot.png': PNG });
    const h = harness();
    await h.act(paste(dropped(dir, 'My Shot.png')));
    expect(h.state.editor.text).toBe('');
    expect(h.state.composerFiles).toEqual([expect.objectContaining({ name: 'My Shot.png', data: PNG.toString('base64') })]);
    expect(painted(h.state)).toContain('+ My Shot.png · image 3×2 · backspace removes');
  });

  // The escape is a POSIX terminal's, and a Windows temp folder's path is full of backslashes.
  it.skipIf(process.platform === 'win32')('reads a path whose spaces the terminal escaped', async () => {
    const dir = folderWith({ 'My Shot.png': PNG });
    const h = harness();
    await h.act(paste(`${dir}/My\\ Shot.png `));
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['My Shot.png']);
  });

  it('refuses an image over the limits, saying to resize it first', async () => {
    const dir = folderWith({ 'wide.png': PNG_2001X1 });
    const h = harness();
    await h.act(paste(dropped(dir, 'wide.png')));
    expect(h.state.composerFiles).toEqual([]);
    expect(h.state.editor.text).toBe('');
    expect(messagesOf(h.state).at(-1)).toMatchObject({ role: 'error', text: 'wide.png is 2001×1 px, over 2000 px on its long side: resize it first.' });
  });

  // macOS names a screenshot with U+202F before its AM or PM, which a terminal does not escape.
  it.skipIf(process.platform === 'win32')('keeps a narrow no-break space inside the path', async () => {
    const name = 'Screenshot 2026-12-12 at 10.00.00\u202FAM.png';
    const dir = folderWith({ [name]: PNG });
    const h = harness();
    await h.act(paste(`${dir}/Screenshot\\ 2026-12-12\\ at\\ 10.00.00\u202FAM.png `));
    // The name it is shown and kept by is core's `attachmentName`, which makes the space a plain one.
    expect(h.state.composerFiles).toEqual([expect.objectContaining({ name: 'Screenshot 2026-12-12 at 10.00.00 AM.png', data: PNG.toString('base64') })]);
    expect(h.state.editor.text).toBe('');
  });

  it('types a path to no file as the text it is', async () => {
    const dir = folderWith({});
    const h = harness();
    await h.act(paste(path.join(dir, 'gone.png')));
    expect(h.state.composerFiles).toEqual([]);
    expect(h.state.editor.text).toBe(path.join(dir, 'gone.png'));
  });
});

describe('the files on the planner composer', () => {
  it('says what to install, and attaches nothing, where Linux has no clipboard helper', async () => {
    const h = harness({ platform: 'linux', env: {}, hasBin: () => false, run: vi.fn() });
    await h.act(paste(''));
    expect(h.state.composerFiles).toEqual([]);
    expect(messagesOf(h.state).at(-1)).toMatchObject({
      role: 'error',
      text: 'Pasting an image needs wl-paste (Wayland) or xclip (X11), and neither is installed: install one, or drag the image file in.',
    });
  });

  it('go alone, with no text, to a session already open', async () => {
    const h = harness();
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });
    await h.act(paste(''));
    await h.act(enter);
    expect(h.api.sendConversationMessage).toHaveBeenCalledWith('s1', '', [stored('clipboard.png')]);
    expect(painted(h.state)).toContain('1 file');
  });

  it('alone open no plan: they stay on the composer for a goal', async () => {
    const h = harness();
    await h.act(paste(''));
    await h.act(enter);
    expect(h.api.uploadAttachment).not.toHaveBeenCalled();
    expect(h.api.startConversation).not.toHaveBeenCalled();
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['clipboard.png']);
    expect(messagesOf(h.state).at(-1)).toMatchObject({ role: 'error', text: 'A plan opens with a goal: type what to do with these files, then press enter.' });
  });

  it('go with the opening a revived daemon retries', async () => {
    const h = harness(macClipboard(PNG), '/ws', true);
    h.api.uploadAttachment.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await h.act(paste(''));
    await h.act(paste('what is this?'));
    await h.act(enter);
    expect(h.api.startConversation).toHaveBeenCalledTimes(1);
    expect(h.api.startConversation).toHaveBeenCalledWith('session-new', 'what is this?', undefined, '/ws', [stored('clipboard.png')]);
  });

  it('come back to the composer when the daemon is down and cannot be revived', async () => {
    const h = harness();
    h.api.uploadAttachment.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await h.act(paste(''));
    await h.act(paste('what is this?'));
    await h.act(enter);
    expect(h.api.startConversation).not.toHaveBeenCalled();
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['clipboard.png']);
  });

  it('lose the newest to backspace on an empty draft, and all to Esc', async () => {
    const h = harness();
    await h.act(paste(''));
    await h.act(paste(''));
    await h.act({ type: 'key', key: { name: 'backspace' } });
    expect(h.state.composerFiles).toHaveLength(1);
    await h.act(paste(''));
    await h.act({ type: 'key', key: { name: 'escape' } });
    expect(h.state.composerFiles).toEqual([]);
  });

  it('come back with the message when the daemon refuses it before any turn', async () => {
    const h = harness();
    h.api.startConversation.mockRejectedValue(new DaemonRefusal('The planner is not ready.', 409, { code: 'planner_not_ready' }));
    await h.act(paste(''));
    await h.act(paste('look'));
    await h.act(enter);
    expect(h.state.editor.text).toBe('look');
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['clipboard.png']);
  });

  it('are not taken by a task\'s composer, where a paste stays text', () => {
    const { effects } = reduce(initialState({ taskView: { taskId: 't1' } as TuiState['taskView'] }), paste(''));
    expect(effects).toEqual([]);
  });
});

/*
 * Words given back to the planner composer bring the files they were sent
 * with: the session keeps them already, so they go again by reference and are
 * never uploaded twice.
 */
describe('files given back to the planner composer', () => {
  const plan = { tasks: [], conversationHistory: [] } as unknown as Awaited<ReturnType<OrdewellApi['rewindConversation']>>['plan'];

  it('come back with a rewound message, and go with it again as the fork keeps them', async () => {
    const h = harness();
    Object.assign(h.api, {
      rewindConversation: vi.fn(async () => ({ sessionId: 'f1', goal: 'g', plan, rewoundMessage: 'this breaks', rewoundAttachments: [stored('shot.png')] })),
    });
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });

    await h.perform({ type: 'rewindConversation', sessionId: 's1', index: 2 });

    expect(h.state.sessionId).toBe('f1');
    expect(h.state.editor.text).toBe('this breaks');
    expect(painted(h.state)).toContain('+ shot.png · image 3×2');
    await h.act(enter);
    expect(h.api.uploadAttachment).not.toHaveBeenCalled();
    expect(h.api.sendConversationMessage).toHaveBeenCalledWith('f1', 'this breaks', [stored('shot.png')]);
  });

  it('come back with a message taken out of the shared queue', async () => {
    const h = harness();
    Object.assign(h.api, { unqueuePlannerMessage: vi.fn(async () => ({ removed: true, text: 'look at this', attachments: [stored('shot.png')] })) });
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });

    await h.perform({ type: 'unqueuePrompt', sessionId: 's1', id: 'q1' });

    expect(h.state.editor.text).toBe('look at this');
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['shot.png']);
  });

  it('come back with what this client queued when it stops the planner', async () => {
    const h = harness();
    Object.assign(h.api, { cancelPlanning: vi.fn(async () => ({ cancelled: true, returned: ['look at this', 'and this'], returnedAttachments: [stored('a.png'), stored('b.png')] })) });
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });

    await h.perform({ type: 'cancelPlanning', sessionId: 's1' });

    expect(h.state.editor.text).toBe('look at this\nand this');
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['a.png', 'b.png']);
  });

  it('come back with a refused Send now: the queued messages\' files it took, then its own', async () => {
    const h = harness();
    Object.assign(h.api, { forceSendPlannerMessage: vi.fn(async () => { throw new DaemonRefusal('The planner is not ready.', 409, { code: 'planner_not_ready' }); }) });
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });
    await h.act({ type: 'queueChanged', sessionId: 's1', queue: [{ id: 'q1', text: 'queued', own: false, files: [keptFile(stored('q.png'))] }] });
    await h.act(paste(''));
    await h.act(paste('now'));

    await h.act({ type: 'key', key: { name: 'ctrl-s' } });

    expect(h.api.forceSendPlannerMessage).toHaveBeenCalledWith('s1', 'now', { queued: true, attachments: [stored('clipboard.png')] });
    expect(h.state.editor.text).toBe('queued\nnow');
    expect(h.state.composerFiles.map((f) => f.name)).toEqual(['q.png', 'clipboard.png']);
  });

  it('all stay past the cap on a message, which waits until enough are removed', async () => {
    const h = harness();
    const twelve = Array.from({ length: 12 }, (_, i) => stored(`shot-${i + 1}.png`));
    Object.assign(h.api, { cancelPlanning: vi.fn(async () => ({ cancelled: true, returned: ['all of these'], returnedAttachments: twelve })) });
    await h.act({ type: 'sessionStarted', sessionId: 's1', goal: 'g' });
    await h.perform({ type: 'cancelPlanning', sessionId: 's1' });
    expect(h.state.composerFiles).toHaveLength(12);

    await h.act(enter);

    expect(h.api.sendConversationMessage).not.toHaveBeenCalled();
    expect(h.state.editor.text).toBe('all of these');
    expect(messagesOf(h.state).at(-1)).toMatchObject({ role: 'error', text: 'A message carries at most 10 files: remove 2 (backspace on an empty draft takes the newest), then send.' });
    await h.act(paste(''));
    expect(h.state.composerFiles).toHaveLength(12);
  });
});
