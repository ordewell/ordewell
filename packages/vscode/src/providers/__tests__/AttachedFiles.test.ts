import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { attachmentFile, createEmptyPlan, saveSession, storeAttachment, type Attachment, type LegacyPlanState } from '@ordewell/core';
import { AttachedFiles } from '../AttachedFiles';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR42mNwaDgAQQxwFgBXFAkBu3uNvAAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.3\n%%EOF\n');

/** The parts of a virtual address the provider reads. */
const uri = (scheme: string, address: string) => ({ scheme, path: address, toString: () => `${scheme}:${address}` }) as unknown as vscode.Uri;

describe('attached files in VS Code', () => {
  let workspace: string;
  let plan: LegacyPlanState;
  let image: Attachment;
  let pdf: Attachment;
  let extensions: unknown[];
  let api: { opened: vscode.Uri[]; outside: string[]; said: string[] };
  let files: AttachedFiles;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-vscode-attached-'));
    const place = { baseDir: workspace, sessionId: 's1' };
    image = storeAttachment(place, { name: 'my shot.png', mime: 'image/png', bytes: PNG });
    pdf = storeAttachment(place, { name: 'spec.pdf', mime: 'application/pdf', bytes: PDF });
    plan = { ...createEmptyPlan(), conversationHistory: [{ role: 'user', content: 'look', timestamp: '2026-12-26T10:00:00.000Z', attachments: [image, pdf] }] };
    extensions = [];
    api = { opened: [], outside: [], said: [] };
    files = new AttachedFiles({
      workspaceRoot: () => workspace,
      session: () => ({ sessionId: 's1', planState: plan }),
    }, {
      Uri: { from: ({ scheme, path: address }: { scheme: string; path: string }) => uri(scheme, address), file: (p: string) => ({ fsPath: p }) },
      commands: { executeCommand: async (_: string, at: vscode.Uri) => { api.opened.push(at); } },
      env: { openExternal: async (at: { fsPath: string }) => { api.outside.push(at.fsPath); return true; } },
      window: { showErrorMessage: async (text: string) => { api.said.push(text); } },
      extensions: { get all() { return extensions; } },
      FileSystemError: { FileNotFound: (at: unknown) => new Error(`not found: ${String(at)}`), NoPermissions: (why: string) => new Error(why) },
      FileType: { File: 1 },
      FilePermission: { Readonly: 1 },
    } as unknown as typeof vscode);
  });
  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  it('hands the chat a picture as it is, for its page to draw small, and none for a hash no message holds', async () => {
    expect(await files.look(image.sha256)).toEqual({ mime: 'image/png', data: PNG.toString('base64') });
    expect(await files.look(pdf.sha256)).toBeUndefined();
    expect(await files.look('f'.repeat(64))).toBeUndefined();
  });

  it('opens a picture in VS Code\'s own image preview, under its own name and read-only', async () => {
    await files.open({ name: 'my shot.png', kind: 'image', sha256: image.sha256 });

    expect(api.opened).toHaveLength(1);
    const [at] = api.opened;
    expect(at.path).toBe(`/s1/${image.sha256}/my shot.png`);
    expect(Buffer.from(files.readFile(at))).toEqual(PNG);
    expect(files.stat(at)).toMatchObject({ type: 1, size: 73, permissions: 1 });
    for (const change of [() => files.writeFile(), () => files.delete(), () => files.rename(), () => files.createDirectory()]) expect(change).toThrow();
  });

  it('opens a PDF in the editor where an extension shows one, and in the computer\'s own viewer where none does', async () => {
    await files.open({ name: 'spec.pdf', kind: 'pdf', sha256: pdf.sha256 });
    expect(api.outside).toEqual([attachmentFile({ baseDir: workspace, sessionId: 's1' }, pdf)]);

    extensions = [{ packageJSON: { contributes: { customEditors: [{ selector: [{ filenamePattern: '*.pdf' }] }] } } }];
    await files.open({ name: 'spec.pdf', kind: 'pdf', sha256: pdf.sha256 });
    expect(api.opened.map((at) => at.path)).toEqual([`/s1/${pdf.sha256}/spec.pdf`]);
    expect(api.outside).toHaveLength(1);
  });

  it('opens one still on the composer from its bytes', async () => {
    await files.open({ name: 'draft.png', mime: 'image/png', data: PNG.toString('base64') });
    expect(Buffer.from(files.readFile(api.opened[0]))).toEqual(PNG);
  });

  it('says in one sentence that a file is missing or damaged, and opens nothing', async () => {
    const file = attachmentFile({ baseDir: workspace, sessionId: 's1' }, image);
    fs.chmodSync(file, 0o644);
    fs.appendFileSync(file, 'x');

    await files.open({ name: 'my shot.png', kind: 'image', sha256: image.sha256 });

    expect(api.said).toEqual(['Ordewell: "my shot.png" is missing or damaged.']);
    expect(api.opened).toEqual([]);
  });

  it('reads an address back only for a file a message of that session holds', () => {
    saveSession({ ...createEmptyPlan(), conversationHistory: [] }, 'other', workspace, 's2');
    for (const address of [
      `/s2/${image.sha256}/my shot.png`, `/s9/${image.sha256}/my shot.png`, `/s1/${'f'.repeat(64)}/x.png`, '/s1/../../../etc/passwd', `/../s1/${image.sha256}/x.png`, '/', '/unsent/7/x.png',
    ]) expect(() => files.readFile(uri('ordewell-attachment', address)), address).toThrow('not found');
  });

  it('reads a tab kept from before the window closed out of the saved session', () => {
    saveSession(plan, 'look', workspace, 's1');
    plan = createEmptyPlan();
    const later = new AttachedFiles({ workspaceRoot: () => workspace, session: () => ({ sessionId: 's5', planState: plan }) }, { FileSystemError: { FileNotFound: () => new Error('not found') } } as unknown as typeof vscode);
    expect(Buffer.from(later.readFile(uri('ordewell-attachment', `/s1/${image.sha256}/my shot.png`)))).toEqual(PNG);
  });
});
