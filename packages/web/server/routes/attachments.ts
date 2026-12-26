import { Hono } from 'hono';
import {
  assertWorkspaceExists,
  AttachmentError,
  hasSavedSession,
  inspectAttachment,
  loadSession,
  readAttachmentBytes,
  removeAttachments,
  sentFile,
  storeAttachment,
  surfacePlan,
  type AttachmentContentResponse,
  type AttachmentUploadRequest,
  type AttachmentUploadResponse,
  type OkResponse,
  type PlanResponse,
} from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';
import { SmallPictures } from '../utils/smallPicture';
import { failure, InvalidBodyError, jsonObject, refuse } from './errors';
import { callerWorkspace, sameWorkspace } from './liveSession';

/** Standard base64 with its padding, as `AttachmentUploadRequest.data` is sent; Node's own decoder skips what it cannot read instead. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(data: string): Uint8Array {
  if (data.length % 4 !== 0 || !BASE64.test(data)) {
    throw new AttachmentError('attachment_unreadable', 'The attachment data must be base64.');
  }
  return Buffer.from(data, 'base64');
}

/**
 * A session's attachments: one file per upload, kept in the session's data
 * directory by its content (core's `storeAttachment`), which a message then
 * refers to by the id answered. The session need not be open: a client may
 * send a file before the message that starts the conversation. A refusal
 * carries the `AttachmentErrorCode` that names it.
 */
export function attachmentsRoute(pool: OrchestratorPool) {
  const router = new Hono();
  const pictures = new SmallPictures();

  // Read back by the hash a surface was told with the message. What is said of
  // one refused is the same whether another session has it or nobody does.
  router.get('/:id/attachments/:hash', sameWorkspace(pool, 'id'), (c) => {
    try {
      const id = c.req.param('id');
      const ws = c.req.query('workspace') || process.cwd();
      assertWorkspaceExists(ws);
      const session = pool.live(id, callerWorkspace(c))?.planState ?? loadSession(id, ws)?.plan;
      const file = session && sentFile(session, c.req.param('hash'));
      if (!file) return refuse(c, 404, 'No message of this session has that file.', 'attachment_missing');
      const { name, mime, sha256 } = file;
      // Read whole for the small version too: only what is still as it was sent is shown.
      const whole = readAttachmentBytes({ baseDir: ws, sessionId: id }, file);
      if (!whole) return refuse(c, 404, `"${name}" is missing or damaged on the computer.`, 'attachment_missing');
      const { kind, ...sides } = inspectAttachment(whole, mime);
      const shown = c.req.query('preview') ? pictures.of(sha256, whole, mime) : { ...sides, bytes: whole };
      if (!shown) return refuse(c, 404, `"${name}" has no small version.`, 'attachment_no_preview');
      c.header('Cache-Control', 'no-store');
      const { bytes, ...facts } = shown;
      return c.json({ name, kind, ...facts, bytes: bytes.length, data: Buffer.from(bytes).toString('base64') } satisfies AttachmentContentResponse);
    } catch (err) {
      return failure(c, err, 'read attachment');
    }
  });

  router.post('/:id/attachments', sameWorkspace(pool, 'id'), async (c) => {
    try {
      const { name, mime, data } = await jsonObject<Partial<Record<keyof AttachmentUploadRequest, unknown>>>(c);
      if (typeof name !== 'string') throw new InvalidBodyError('name must be a string');
      if (typeof mime !== 'string') throw new InvalidBodyError('mime must be a string');
      if (typeof data !== 'string') throw new InvalidBodyError('data must be a base64 string');
      const id = c.req.param('id');
      const ws = c.req.query('workspace') || process.cwd();
      // A folder that is not there is not made one by an upload.
      assertWorkspaceExists(ws);
      // Judged again where it acts: the id may have been opened for another workspace while the body arrived.
      pool.live(id, callerWorkspace(c));
      const attachment = storeAttachment({ baseDir: ws, sessionId: id }, { name, mime, bytes: decodeBase64(data) });
      return c.json(attachment satisfies AttachmentUploadResponse);
    } catch (err) {
      return failure(c, err, 'upload attachment');
    }
  });

  // Remove attachments: the files go, and each message says what it was sent with.
  router.delete('/:id/attachments', sameWorkspace(pool, 'id'), (c) => {
    try {
      const id = c.req.param('id');
      const ws = callerWorkspace(c);
      // Sent ahead of a goal that then did not go: no session will ever name them, and no sweep looks for them.
      if (ws && !pool.live(id, ws) && !hasSavedSession(id, ws)) {
        removeAttachments({ baseDir: ws, sessionId: id });
        return c.json({ ok: true } satisfies OkResponse);
      }
      const plan = pool.session(id, ws).removeAttachments();
      return c.json({ plan: surfacePlan(plan) } satisfies PlanResponse);
    } catch (err) {
      return failure(c, err, 'remove attachments');
    }
  });

  return router;
}
