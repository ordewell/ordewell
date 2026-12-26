import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Hono } from 'hono';
import { createHash } from 'crypto';
import {
  attachmentFile, createEmptyPlan, MAX_IMAGE_BYTES, saveSession, storeAttachment,
  type Attachment, type AttachmentContentResponse, type ConversationMessage, type ErrorBody, type LegacyPlanState,
} from '@ordewell/core';
import { attachmentsRoute } from '../attachments';
import { SessionOpenElsewhereError, type OrchestratorPool } from '../../pool/orchestratorPool';

/** Core's attachment fixtures (models/__tests__/fixtures/attachments), as real encoders wrote them. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==', 'base64');
const PNG_SHA = '5a7fd6ab732affe5caaf96a2e48fda5b9cf1099d505a32e6fed098e73128801c';
const WEBP = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoDAAIAAgA0JaQAA3AA/vuUAAA=', 'base64');
const PDF = Buffer.from('%PDF-1.3\n%%EOF\n');

describe('GET /api/sessions/:id/attachments/:hash', () => {
  let workspace: string;
  let app: Hono;
  let live: Record<string, LegacyPlanState>;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-read-'));
    live = {};
    app = new Hono().route('/api/sessions', attachmentsRoute({
      live: (id: string, ws: string | undefined) => {
        if (id === 'open-elsewhere' && ws !== '/elsewhere') throw new SessionOpenElsewhereError(id, '/elsewhere');
        return live[id] && { planState: live[id] };
      },
    } as unknown as OrchestratorPool));
  });

  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  const store = (sessionId: string, name: string, mime: string, bytes: Uint8Array) => storeAttachment({ baseDir: workspace, sessionId }, { name, mime, bytes });
  const plan = (attachments: unknown): LegacyPlanState => ({
    ...createEmptyPlan(), conversationHistory: [{ role: 'user', content: 'look', timestamp: '2026-12-26T10:00:00.000Z', attachments } as ConversationMessage],
  });
  const save = (sessionId: string, attachments: unknown) => saveSession(plan(attachments), 'look', workspace, sessionId);
  const read = (sha256: string, { id = 'session-1', query = '', ws = workspace }: { id?: string; query?: string; ws?: string } = {}) =>
    app.request(`/api/sessions/${id}/attachments/${sha256}?workspace=${encodeURIComponent(ws)}${query}`);
  const refused = async (res: Response) => ({ status: res.status, ...(await res.json() as ErrorBody) });

  it('answers a file a saved message holds, whole, with its kind and size', async () => {
    save('session-1', [store('session-1', 'shot.png', 'image/png', PNG)]);

    const res = await read(PNG_SHA);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ name: 'shot.png', kind: 'image', mime: 'image/png', bytes: 73, width: 3, height: 2, data: PNG.toString('base64') } satisfies AttachmentContentResponse);
  });

  it('answers a PDF of a session that is open, whose message is not saved yet', async () => {
    const pdf = store('session-1', 'spec.pdf', 'application/pdf', PDF);
    live['session-1'] = { ...createEmptyPlan(), pendingTurns: [{ id: 'turn-1', source: 'user', text: 'read this', timestamp: '2026-12-26T10:00:00.000Z', attachments: [pdf] }] };

    expect(await (await read(pdf.sha256)).json()).toEqual({ name: 'spec.pdf', kind: 'pdf', mime: 'application/pdf', bytes: PDF.length, data: PDF.toString('base64') });
  });

  it("refuses another session's hash, with the file there and without it", async () => {
    const theirs = store('session-2', 'secret.png', 'image/png', PNG);
    save('session-2', [theirs]);
    save('session-1', []);
    const without = await refused(await read(theirs.sha256));
    store('session-1', 'uploaded-and-not-sent.png', 'image/png', PNG);

    expect(without).toEqual({ status: 404, code: 'attachment_missing', error: 'No message of this session has that file.' });
    expect(await refused(await read(theirs.sha256))).toEqual(without);
    expect((await read(theirs.sha256, { id: 'session-2' })).status).toBe(200);
  });

  it('says the same of a hash nothing has, a name that is no hash, and a session that is not there', async () => {
    save('session-1', [store('session-1', 'shot.png', 'image/png', PNG)]);
    const nothing = await refused(await read('f'.repeat(64)));

    expect(nothing).toEqual({ status: 404, code: 'attachment_missing', error: 'No message of this session has that file.' });
    for (const name of [PNG_SHA.toUpperCase(), `${PNG_SHA}.png`, encodeURIComponent('../../../../etc/passwd'), '%00', 'x']) expect(await refused(await read(name))).toEqual(nothing);
    expect(await refused(await read(PNG_SHA, { id: 'session-9' }))).toEqual(nothing);
  });

  it('refuses a session open for another project, and reads none in a folder that is not there', async () => {
    expect((await read(PNG_SHA, { id: 'open-elsewhere' })).status).toBe(409);
    const gone = path.join(workspace, 'gone');
    expect((await refused(await read(PNG_SHA, { ws: gone }))).code).toBe('workspace_not_found');
    expect(fs.existsSync(gone)).toBe(false);
  });

  describe('a file that is no longer what was sent', () => {
    let kept: Attachment;
    let file: string;
    beforeEach(() => {
      kept = store('session-1', 'shot.png', 'image/png', PNG);
      save('session-1', [kept]);
      file = attachmentFile({ baseDir: workspace, sessionId: 'session-1' }, kept);
      fs.chmodSync(file, 0o644);
    });

    it.each<[string, () => void]>([
      ['gone', () => fs.unlinkSync(file)],
      ['changed on disk', () => fs.appendFileSync(file, 'x')],
      ['replaced by another picture of the same kind', () => fs.writeFileSync(file, Buffer.concat([PNG, Buffer.from([0])]))],
      ['cut short', () => fs.truncateSync(file, 20)],
      ['grown past its cap', () => fs.truncateSync(file, MAX_IMAGE_BYTES + 1)],
    ])('is said to be missing or damaged when it is %s, small and whole', async (_, spoil) => {
      // Asked for once while it was whole: what was drawn then is not an answer for what is there now.
      expect((await read(PNG_SHA, { query: '&preview=1' })).status).toBe(200);
      spoil();
      const said = { status: 404, code: 'attachment_missing', error: '"shot.png" is missing or damaged on the computer.' };
      expect(await refused(await read(PNG_SHA))).toEqual(said);
      expect(await refused(await read(PNG_SHA, { query: '&preview=1' }))).toEqual(said);
    });

    it.skipIf(process.platform === 'win32')('is not followed when it became a link', async () => {
      const elsewhere = path.join(workspace, 'elsewhere.png');
      fs.writeFileSync(elsewhere, PNG);
      fs.unlinkSync(file);
      fs.symlinkSync(elsewhere, file);
      expect((await read(PNG_SHA)).status).toBe(404);
    });
  });

  it('answers the small version of a picture as a JPEG of its own size, under the same name', async () => {
    save('session-1', [store('session-1', 'shot.png', 'image/png', PNG)]);

    const small = await (await read(PNG_SHA, { query: '&preview=1' })).json() as AttachmentContentResponse;

    expect(small).toMatchObject({ name: 'shot.png', kind: 'image', mime: 'image/jpeg', width: 3, height: 2 });
    const bytes = Buffer.from(small.data, 'base64');
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    expect(small.bytes).toBe(bytes.length);
  });

  it('answers a picture it cannot draw small as it is while it is small, and none past that', async () => {
    const large = Buffer.concat([WEBP, Buffer.alloc(70_000)]);
    save('session-1', [store('session-1', 'a.webp', 'image/webp', WEBP), store('session-1', 'b.webp', 'image/webp', large), store('session-1', 'spec.pdf', 'application/pdf', PDF)]);
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

    expect(await (await read(sha(WEBP), { query: '&preview=1' })).json()).toMatchObject({ mime: 'image/webp', data: WEBP.toString('base64') });
    for (const bytes of [large, PDF]) expect(await refused(await read(sha(bytes), { query: '&preview=1' }))).toMatchObject({ status: 404, code: 'attachment_no_preview' });
    expect((await read(sha(large))).status).toBe(200);
  });

  it('opens a session saved before messages kept a hash, and has nothing to answer for its files', async () => {
    save('session-1', [{ name: 'old.png', kind: 'image' }]);
    expect((await refused(await read(PNG_SHA))).status).toBe(404);
  });
});
