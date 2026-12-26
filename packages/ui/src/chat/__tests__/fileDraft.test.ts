import { describe, expect, it, vi } from 'vitest';
import type { Attachment } from '@ordewell/core';
import { FileRefused } from '../composerFiles';
import { FileDraft, type FilePort, type FileUpload, type HeldFile } from '../fileDraft';

const kept = (name: string): Attachment => ({ id: `at-${name}`, sha256: 'a'.repeat(64), name, mime: 'image/jpeg', bytes: 9, kind: 'image' });
const uploaded = (name: string, at = 's1'): FileUpload => ({ kept: { at, file: kept(name) } });
const button = {} as Element;

/** The app that holds the files, whose uploads end when the test says so. */
function app(names: string[] = [], was: HeldFile[] = []) {
  const held = { on: true, at: 's1', written: was as readonly HeldFile[] };
  const listeners = new Set<() => void>();
  const uploads: { name: string; end: (upload: FileUpload) => void; sent: (share: number) => void }[] = [];
  const port = {
    read: () => was,
    write: (files) => { held.written = files; },
    pick: vi.fn<FilePort['pick']>(async (most) => names.slice(0, most + 1).map((name) => ({ id: name, name }))),
    paste: vi.fn<FilePort['paste']>(async (file) => ({ id: file.name, name: file.name })),
    take: vi.fn<FilePort['take']>(async ({ id, name }) => ({ id, name, kind: 'image' })),
    look: async (id) => (was.some((f) => f.id === id) ? `picture of ${id}` : undefined),
    upload: vi.fn<FilePort['upload']>((file, sent) => new Promise((end) => { uploads.push({ name: file.name, end, sent }); })),
    stop: vi.fn<FilePort['stop']>(),
    drop: vi.fn<FilePort['drop']>(),
    at: () => held.at,
    connected: () => held.on,
    onConnected: (changed) => { listeners.add(changed); return () => { listeners.delete(changed); }; },
  } satisfies FilePort;
  const link = (on: boolean): void => { held.on = on; for (const l of [...listeners]) l(); };
  return { port, held, uploads, link };
}
async function picked(...names: string[]) {
  const pc = app(names);
  const draft = new FileDraft(pc.port, 1);
  await draft.pick(button);
  return { ...pc, draft, names: () => draft.getSnapshot().files.map((f) => f.name) };
}

describe('the files of a message being written on a phone', () => {
  it('goes to the computer only once the message is sent, each once, and the message after the last', async () => {
    const { draft, uploads, port, held } = await picked('a.jpg', 'b.pdf');
    expect(port.upload).not.toHaveBeenCalled();
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    await vi.waitFor(() => expect(uploads.map((u) => u.name)).toEqual(['a.jpg']));
    uploads[0]!.sent(0.4);
    expect(draft.getSnapshot()).toMatchObject({ sending: 'uploading', files: [{ name: 'a.jpg', sent: 0.4 }, { name: 'b.pdf' }] });
    uploads[0]!.end(uploaded('a.jpg'));
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    expect(deliver).not.toHaveBeenCalled();
    uploads[1]!.end(uploaded('b.pdf'));
    expect(await sent).toBe(true);
    expect(deliver.mock.calls).toEqual([[[kept('a.jpg'), kept('b.pdf')]]]);
    expect(draft.getSnapshot().files).toEqual([]);
    expect(held.written).toEqual([]);
    expect(port.drop.mock.calls).toEqual([['a.jpg'], ['b.pdf']]);
  });

  it('makes an upload the connection cut off again once it is back, and nothing that had arrived', async () => {
    const { draft, uploads, link, held } = await picked('a.jpg', 'b.jpg');
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]!.end(uploaded('a.jpg'));
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    link(false);
    uploads[1]!.end('lost');
    await vi.waitFor(() => expect(draft.getSnapshot().sending).toBe('waiting'));
    // Were the page to end here, the next one has both, and knows which arrived.
    expect(held.written).toEqual([{ id: 'a.jpg', name: 'a.jpg', kind: 'image', kept: { at: 's1', file: kept('a.jpg') } }, { id: 'b.jpg', name: 'b.jpg', kind: 'image' }]);
    expect(deliver).not.toHaveBeenCalled();
    link(true);
    await vi.waitFor(() => expect(uploads.map((u) => u.name)).toEqual(['a.jpg', 'b.jpg', 'b.jpg']));
    uploads[2]!.end(uploaded('b.jpg'));
    expect(await sent).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('asks the person after five uploads in a row were cut off, with everything still there', async () => {
    const { draft, uploads, names } = await picked('a.jpg');
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    for (let i = 0; i < 5; i++) {
      await vi.waitFor(() => expect(uploads).toHaveLength(i + 1));
      uploads[i]!.end('lost');
    }
    expect(await sent).toBe(false);
    expect(uploads).toHaveLength(5);
    expect(draft.getSnapshot().problems).toEqual(['a.jpg did not arrive, so nothing was sent. Try again.']);
    expect(names()).toEqual(['a.jpg']);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('stops where it is when cancelled, and sends nothing though the upload then ends', async () => {
    const { draft, uploads, port, names } = await picked('a.jpg');
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    draft.cancel();
    expect(port.stop.mock.calls).toEqual([['a.jpg']]);
    uploads[0]!.end(uploaded('a.jpg'));
    expect(await sent).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    expect(names()).toEqual(['a.jpg']);
    expect(draft.getSnapshot()).toMatchObject({ sending: undefined, problems: [] });
  });

  it('can be cancelled while it waits for the connection, and does not go when that is back', async () => {
    const { draft, uploads, link } = await picked('a.jpg');
    link(false);
    const sent = draft.send(vi.fn());
    await vi.waitFor(() => expect(draft.getSnapshot().sending).toBe('waiting'));
    draft.cancel();
    link(true);
    expect(await sent).toBe(false);
    expect(uploads).toEqual([]);
  });

  it('leaves out a file removed while it goes, and sends no message that has then nothing in it', async () => {
    const first = await picked('a.jpg', 'b.jpg');
    const deliver = vi.fn();
    const sent = first.draft.send(deliver);
    await vi.waitFor(() => expect(first.uploads).toHaveLength(1));
    first.draft.remove('a.jpg');
    expect(first.port.stop.mock.calls).toEqual([['a.jpg']]);
    first.uploads[0]!.end('lost');
    await vi.waitFor(() => expect(first.uploads).toHaveLength(2));
    first.uploads[1]!.end(uploaded('b.jpg'));
    expect(await sent).toBe(true);
    expect(deliver.mock.calls).toEqual([[[kept('b.jpg')]]]);

    const only = await picked('a.jpg');
    const nothing = only.draft.send(deliver, { words: false });
    await vi.waitFor(() => expect(only.uploads).toHaveLength(1));
    only.draft.remove('a.jpg');
    only.uploads[0]!.end('lost');
    expect(await nothing).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('says what the computer refused, and keeps the message', async () => {
    const { draft, uploads, names } = await picked('a.jpg');
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]!.end({ refused: 'The disk is full.' });
    expect(await sent).toBe(false);
    expect(draft.getSnapshot().problems).toEqual(['The disk is full.']);
    expect(names()).toEqual(['a.jpg']);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('says in a sentence which file cannot be sent, and takes the others', async () => {
    const pc = app(['a.gif', 'b.jpg']);
    pc.port.take.mockImplementation(async ({ id, name }) => {
      if (name === 'a.gif') throw new FileRefused('a.gif cannot be sent. Photos and PDFs can.');
      return { id, name, kind: 'image' };
    });
    const draft = new FileDraft(pc.port);
    await draft.pick(button);
    expect(draft.getSnapshot()).toMatchObject({ files: [{ name: 'b.jpg' }], problems: ['a.gif cannot be sent. Photos and PDFs can.'], picking: false });
  });

  it('takes ten files a message and no more', async () => {
    const { draft, port, names } = await picked(...Array.from({ length: 12 }, (_, i) => `${i}.jpg`));
    expect(port.pick).toHaveBeenLastCalledWith(10, button);
    expect(names()).toHaveLength(10);
    expect(port.drop.mock.calls).toEqual([['10.jpg']]);
    expect(draft.getSnapshot().problems).toEqual(['A message takes at most 10 files.']);
    await draft.pick(button);
    expect(port.pick).toHaveBeenCalledTimes(1);
    expect(draft.getSnapshot().problems).toEqual(['A message takes at most 10 files.']);
  });

  it('is no message to send while a file is made ready, and forgets one removed meanwhile', async () => {
    const pc = app(['a.jpg']);
    let ready: (file: HeldFile) => void = () => undefined;
    pc.port.take.mockImplementation(() => new Promise((resolve) => { ready = resolve; }));
    const draft = new FileDraft(pc.port);
    const picking = draft.pick(button);
    await vi.waitFor(() => expect(draft.getSnapshot().files).toMatchObject([{ name: 'a.jpg', preparing: true }]));
    expect(draft.ready).toBe(false);
    expect(pc.held.written).toEqual([]);
    draft.remove('a.jpg');
    ready({ id: 'a.jpg', name: 'a.jpg', kind: 'image' });
    await picking;
    expect(draft.getSnapshot().files).toEqual([]);
  });

  it('waits no longer for a removed file that never finishes reading, and reads the others', async () => {
    const pc = app(['a.jpg', 'b.jpg']);
    pc.port.take.mockImplementation(({ id, name }) => (name === 'a.jpg' ? new Promise(() => undefined) : Promise.resolve({ id, name, kind: 'image' })));
    const draft = new FileDraft(pc.port);
    const picking = draft.pick(button);
    await vi.waitFor(() => expect(draft.getSnapshot().files).toHaveLength(2));
    draft.remove('a.jpg');
    await picking;
    expect(draft.getSnapshot()).toMatchObject({ picking: false, problems: [], files: [{ name: 'b.jpg' }] });
    expect(draft.ready).toBe(true);
  });

  it('uploads a file again for another session, and not one this session keeps', async () => {
    const was: HeldFile[] = [{ id: 'a', name: 'a.jpg', kind: 'image', kept: { at: 's0', file: kept('a.jpg') } }, { id: 'b', name: 'b.jpg', kind: 'image', kept: { at: 's1', file: kept('b.jpg') } }];
    const pc = app([], was);
    const draft = new FileDraft(pc.port);
    await vi.waitFor(() => expect(draft.getSnapshot().files.map((f) => f.preview)).toEqual(['picture of a', 'picture of b']));
    const deliver = vi.fn();
    const sent = draft.send(deliver, { keep: true });
    await vi.waitFor(() => expect(pc.uploads.map((u) => u.name)).toEqual(['a.jpg']));
    pc.uploads[0]!.end(uploaded('a.jpg'));
    expect(await sent).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    // Kept for a start that is refused: the second try uploads nothing.
    expect(draft.getSnapshot().files).toHaveLength(2);
    await draft.send(deliver, { keep: true });
    expect(pc.uploads).toHaveLength(1);
  });

  it('leaves a file given back while another message goes for the next one', async () => {
    const { draft, uploads, names } = await picked('b.jpg');
    const deliver = vi.fn();
    const sent = draft.send(deliver);
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    draft.give([kept('a.jpg')]);
    uploads[0]!.end(uploaded('b.jpg'));
    expect(await sent).toBe(true);
    expect(deliver.mock.calls).toEqual([[[kept('b.jpg')]]]);
    expect(names()).toEqual(['a.jpg']);
  });

  // Were they removed on the computer meanwhile, its refusal would be the end of them here too.
  it('uploads again after a cancel what the phone still holds', async () => {
    const { draft, uploads } = await picked('a.jpg', 'b.jpg');
    const cut = draft.send(vi.fn());
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    uploads[0]!.end(uploaded('a.jpg'));
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
    draft.cancel();
    uploads[1]!.end('lost');
    await cut;
    void draft.send(vi.fn());
    await vi.waitFor(() => expect(uploads.map((u) => u.name)).toEqual(['a.jpg', 'b.jpg', 'a.jpg']));
  });

  it('takes back the files of a message that did not go, ahead of any added since', async () => {
    const { draft, uploads } = await picked('b.jpg');
    draft.give([kept('a.jpg')]);
    expect(draft.getSnapshot().files.map((f) => f.name)).toEqual(['a.jpg', 'b.jpg']);
    const sent = draft.send(vi.fn());
    await vi.waitFor(() => expect(uploads.map((u) => u.name)).toEqual(['b.jpg']));
    uploads[0]!.end(uploaded('b.jpg'));
    expect(await sent).toBe(true);
  });
});
