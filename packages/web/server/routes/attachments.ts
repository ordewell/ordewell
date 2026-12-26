import { Hono } from 'hono';
import {
  assertWorkspaceExists,
  AttachmentError,
  hasSavedSession,
  removeAttachments,
  storeAttachment,
  surfacePlan,
  type AttachmentUploadRequest,
  type AttachmentUploadResponse,
  type OkResponse,
  type PlanResponse,
} from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';
import { failure, InvalidBodyError, jsonObject } from './errors';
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
