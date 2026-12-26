import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Hono } from 'hono';
import { attachedFiles, storeAttachment, type Attachment, type ErrorBody, type LegacyPlanState } from '@ordewell/core';
import type { OrchestratorPool } from '../../pool/orchestratorPool';
import { attachmentsRoute } from '../attachments';
import { plansRoute } from '../plans';

/*
 * A message names the files it was sent with by the attachments the upload
 * route answered; the daemon hands the planner each one as the session holds
 * it, and refuses a message naming one it does not.
 */

// 3x2.png, as core's attachment fixture holds it.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==', 'base64');
const PLAN: LegacyPlanState = { tasks: [], generatedAt: '2026-12-11T00:00:00Z', lastUpdated: '2026-12-11T00:00:00Z', status: 'draft', runners: ['claude-code'], conversationHistory: [] };

describe('a planner message sent with attachments', () => {
  let workspace: string;
  let image: Attachment;
  let pool: OrchestratorPool & Record<'continuePlanning' | 'forceSendPrompt' | 'startPlanning', ReturnType<typeof vi.fn>>;
  let session: { attachedFiles(refs: unknown): Attachment[]; queuePrompt: ReturnType<typeof vi.fn>; removeAttachments: ReturnType<typeof vi.fn> };
  let app: Hono;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attach-message-'));
    const where = { baseDir: workspace, sessionId: 's1' };
    image = storeAttachment(where, { name: 'shot.png', mime: 'image/png', bytes: PNG });
    session = { attachedFiles: (refs) => attachedFiles(where, refs), queuePrompt: vi.fn(() => 'q1'), removeAttachments: vi.fn(() => PLAN) };
    pool = {
      live: () => session, session: () => session, userSpokeIn: () => session, hasSession: () => true,
      continuePlanning: vi.fn(async () => PLAN),
      forceSendPrompt: vi.fn(async () => PLAN),
      startPlanning: vi.fn(async () => PLAN),
    } as unknown as typeof pool;
    app = new Hono().route('/api/plans', plansRoute(pool)).route('/api/sessions', attachmentsRoute(pool));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const send = (route: string, body: unknown, method = 'POST') => app.request(`${route}?workspace=${encodeURIComponent(workspace)}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('hands the planner each file as the session holds it', async () => {
    const res = await send('/api/plans/s1/converse/message', { message: 'this breaks', attachments: [{ ...image, width: 9000 }] });

    expect(res.status).toBe(200);
    expect(pool.continuePlanning).toHaveBeenCalledWith('s1', 'this breaks', workspace, undefined, { attachments: [image] });
  });

  it('takes files sent with no words', async () => {
    const res = await send('/api/plans/s1/converse/message', { message: '', attachments: [image] });

    expect(res.status).toBe(200);
    expect(pool.continuePlanning).toHaveBeenCalledWith('s1', '', workspace, undefined, { attachments: [image] });
  });

  it('refuses a message naming a file the session does not hold, starting no turn', async () => {
    const res = await send('/api/plans/s1/converse/message', { message: 'this', attachments: [{ ...image, sha256: 'f'.repeat(64) }] });

    expect(res.status).toBe(400);
    expect((await res.json() as ErrorBody).code).toBe('attachment_missing');
    expect(pool.continuePlanning).not.toHaveBeenCalled();
  });

  it('carries them through Send now and the shared queue', async () => {
    await send('/api/plans/s1/converse/message/now', { message: 'now', attachments: [image] });
    await send('/api/plans/s1/converse/queue', { message: 'later', client: 'c1', attachments: [image] });

    expect(pool.forceSendPrompt).toHaveBeenCalledWith('s1', 'now', workspace, undefined, { attachments: [image] });
    expect(session.queuePrompt).toHaveBeenCalledWith('later', expect.objectContaining({ attachments: [image] }));
  });

  it('gives back the files of a message taken out of the shared queue with its words', async () => {
    Object.assign(session, { unqueuePrompt: vi.fn(() => ({ text: 'later', attachments: [image] })) });

    const res = await send('/api/plans/s1/converse/queue/q1', undefined, 'DELETE');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true, text: 'later', attachments: [image] });
  });

  it('gives back the files of what a client\'s Stop takes out of the queue', async () => {
    Object.assign(pool, { stopPlanner: vi.fn(() => ({ cancelled: true, returned: ['later'], returnedAttachments: [image] })) });

    const res = await send('/api/plans/s1/planning/stop', { client: 'c1' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: true, returned: ['later'], returnedAttachments: [image] });
  });

  it('carries them with the goal that opens the conversation, uploaded before it was open', async () => {
    const res = await send('/api/plans/s1/converse/start', { goal: 'fix this screen', attachments: [image] });

    expect(res.status).toBe(200);
    expect(pool.startPlanning).toHaveBeenCalledWith('s1', 'fix this screen', undefined, workspace, undefined, expect.objectContaining({ attachments: [image] }));
  });

  it('sends a running task its message with the files the session holds, and nothing when it holds one of them not', async () => {
    const execute = vi.fn(async () => ({ ok: true, message: 'Sent to #1.' }));
    Object.assign(session, { execute, withFiles: (text: string, refs: unknown) => `${text}+${attachedFiles({ baseDir: workspace, sessionId: 's1' }, refs).map((a) => a.name).join()}` });

    const res = await send('/api/plans/s1/tasks/t1/message', { message: 'like this', attachments: [image] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: 'Sent to #1.' });
    expect(execute.mock.calls).toEqual([[{ command: 'message_task', task: 't1', text: 'like this+shot.png' }, { kind: 'user' }]]);

    const missing = await send('/api/plans/s1/tasks/t1/message', { message: 'x', attachments: [{ ...image, sha256: 'f'.repeat(64) }] });
    expect(missing.status).toBe(400);
    expect((await missing.json() as ErrorBody).code).toBe('attachment_missing');
    for (const body of [{ message: '' }, { message: '', attachments: [] }, { attachments: [image] }]) expect((await send('/api/plans/s1/tasks/t1/message', body)).status).toBe(400);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('says why a task takes no message now', async () => {
    Object.assign(session, { execute: async () => ({ ok: false, outcome: 'refused', message: 'Task 1 is not running.' }), withFiles: (text: string) => text });
    const res = await send('/api/plans/s1/tasks/t1/message', { message: 'hi', attachments: [image] });
    expect([res.status, await res.json()]).toEqual([400, { error: 'Task 1 is not running.', code: 'refused' }]);
  });

  it('removes a session\'s attachments, answering the plan its transcript now reads', async () => {
    const res = await send('/api/sessions/s1/attachments', undefined, 'DELETE');

    expect(res.status).toBe(200);
    expect(session.removeAttachments).toHaveBeenCalledOnce();
    expect((await res.json() as { plan: LegacyPlanState }).plan.status).toBe('draft');
  });
});
