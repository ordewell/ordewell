import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attachedFiles, attachmentFile, copyAttachments, readAttachmentBytes, storeAttachment, type AttachmentPlace } from '../attachmentStore';
import { AttachmentError } from '../../models/Attachment';

const FIXTURES = path.join(__dirname, '..', '..', 'models', '__tests__', 'fixtures', 'attachments');
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));

// `shasum -a 256` of the fixtures.
const PNG_SHA = '5a7fd6ab732affe5caaf96a2e48fda5b9cf1099d505a32e6fed098e73128801c';
const PDF_SHA = '9a0b91d65fc6ec0f670e40ce84150c4eccb9a0a5c7f3c9c85eb79e95b39d7f8b';

describe('attachmentStore', () => {
  let baseDir: string;
  let where: AttachmentPlace;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attachments-'));
    where = { baseDir, sessionId: 'session-abc' };
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("keeps an attachment under the session's directory, named by its SHA-256", () => {
    const attachment = storeAttachment(where, { name: 'screen.png', mime: 'image/png', bytes: fixture('3x2.png') });
    expect(attachment).toEqual({
      id: expect.any(String),
      sha256: PNG_SHA,
      name: 'screen.png',
      mime: 'image/png',
      bytes: 73,
      width: 3,
      height: 2,
      kind: 'image',
    });
    const onDisk = path.join(baseDir, '.ordewell', 'sessions', 'session-abc', 'attachments', `${PNG_SHA}.png`);
    expect(attachmentFile(where, attachment)).toBe(onDisk);
    expect(new Uint8Array(fs.readFileSync(onDisk))).toEqual(fixture('3x2.png'));
  });

  it('makes the file read-only', () => {
    const file = attachmentFile(where, storeAttachment(where, { name: 'a.pdf', mime: 'application/pdf', bytes: fixture('one-page.pdf') }));
    expect(fs.statSync(file).mode & 0o222).toBe(0);
    expect(() => fs.writeFileSync(file, 'changed')).toThrow();
  });

  it('keeps the same bytes once: a second upload is its own attachment, and the file is not written again', () => {
    const first = storeAttachment(where, { name: 'one.png', mime: 'image/png', bytes: fixture('3x2.png') });
    const file = attachmentFile(where, first);
    const before = fs.statSync(file);
    const second = storeAttachment(where, { name: 'two.png', mime: 'image/png', bytes: fixture('3x2.png') });
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ sha256: PNG_SHA, name: 'two.png' });
    expect(attachmentFile(where, second)).toBe(file);
    expect(fs.readdirSync(path.dirname(file))).toEqual([`${PNG_SHA}.png`]);
    const after = fs.statSync(file);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  });

  it('keeps a PDF as it came, with no size in pixels', () => {
    const attachment = storeAttachment(where, { name: 'spec.pdf', mime: 'application/pdf', bytes: fixture('one-page.pdf') });
    expect(attachment).toEqual({ id: expect.any(String), sha256: PDF_SHA, name: 'spec.pdf', mime: 'application/pdf', bytes: 3939, kind: 'pdf' });
    expect(path.basename(attachmentFile(where, attachment))).toBe(`${PDF_SHA}.pdf`);
  });

  it('writes nothing for an upload it refuses', () => {
    expect(() => storeAttachment(where, { name: 'a.png', mime: 'image/png', bytes: fixture('2001x1.png') })).toThrow(AttachmentError);
    expect(() => storeAttachment(where, { name: 'a.gif', mime: 'image/gif', bytes: fixture('3x2.png') })).toThrow(AttachmentError);
    expect(fs.existsSync(path.join(baseDir, '.ordewell'))).toBe(false);
  });

  it('reads a kept attachment back by its validated sha256 and mime', () => {
    const png = storeAttachment(where, { name: 'screen.png', mime: 'image/png', bytes: fixture('3x2.png') });
    expect(readAttachmentBytes(where, png)).toEqual(fixture('3x2.png'));

    const pdf = storeAttachment(where, { name: 'spec.pdf', mime: 'application/pdf', bytes: fixture('one-page.pdf') });
    expect(readAttachmentBytes(where, pdf)).toEqual(fixture('one-page.pdf'));
  });

  it('refuses invalid or missing references in readAttachmentBytes and never reads outside attachments', () => {
    const outside = path.join(baseDir, '.ordewell', 'sessions', 'session-abc', 'secret.png');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'secret');

    expect(readAttachmentBytes(where, { sha256: '../secret', mime: 'image/png' })).toBeNull();
    expect(readAttachmentBytes(where, { sha256: PNG_SHA, mime: 'text/html' as 'image/png' })).toBeNull();
    expect(readAttachmentBytes(where, { sha256: PNG_SHA, mime: 'image/png' })).toBeNull();
  });

  it.each([
    ['../../etc/passwd.png', 'passwd.png'],
    ['C:\\Users\\me\\Desktop\\shot.png', 'shot.png'],
    ['  bell\u0007 and\nnewline.png ', 'bell and newline.png'],
    ['', 'attachment.png'],
    ['/', 'attachment.png'],
  ])('keeps the name %j as %j: a name to show, never a path', (name, kept) => {
    expect(storeAttachment(where, { name, mime: 'image/png', bytes: fixture('3x2.png') }).name).toBe(kept);
  });

  it('cuts a long name to 255 characters', () => {
    expect(storeAttachment(where, { name: `${'a'.repeat(300)}.png`, mime: 'image/png', bytes: fixture('3x2.png') }).name).toHaveLength(255);
  });

  it('copies only what a session holds by its hash: a named file that is no hash, or no type of ours, is passed over', () => {
    const stored = storeAttachment(where, { name: 'a.png', mime: 'image/png', bytes: fixture('3x2.png') });
    // A file beside the session's own, which a crafted name could reach.
    const outside = path.join(baseDir, '.ordewell', 'sessions', 'session-abc', 'secret.png');
    fs.writeFileSync(outside, 'not an attachment');
    const to = { baseDir, sessionId: 'session-fork' };

    copyAttachments(where, to, [
      { sha256: '../secret', mime: 'image/png' },
      { sha256: PDF_SHA, mime: 'text/html' as 'image/png' },
      stored,
    ]);

    expect(fs.readdirSync(path.join(baseDir, '.ordewell', 'sessions', 'session-fork', 'attachments'))).toEqual([`${PNG_SHA}.png`]);
    expect(fs.existsSync(path.join(baseDir, '.ordewell', 'sessions', 'session-fork', 'secret.png'))).toBe(false);
  });

  it('leaves no temporary file behind', () => {
    const file = attachmentFile(where, storeAttachment(where, { name: 'a.jpg', mime: 'image/jpeg', bytes: fixture('3x2.jpg') }));
    storeAttachment(where, { name: 'b.jpg', mime: 'image/jpeg', bytes: fixture('3x2.jpg') });
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });
});

describe('attachedFiles', () => {
  let baseDir: string;
  let where: AttachmentPlace;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-attached-'));
    where = { baseDir, sessionId: 'session-abc' };
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('answers what a message names as the session holds it, whatever else the reference claims', () => {
    const image = storeAttachment(where, { name: 'screen.png', mime: 'image/png', bytes: fixture('3x2.png') });
    const pdf = storeAttachment(where, { name: 'spec.pdf', mime: 'application/pdf', bytes: fixture('one-page.pdf') });

    const named = attachedFiles(where, [{ ...image, width: 4000, bytes: 1, kind: 'pdf', name: '../../etc/passwd' }, pdf]);

    expect(named).toEqual([
      { id: image.id, sha256: PNG_SHA, name: 'passwd', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' },
      { id: pdf.id, sha256: PDF_SHA, name: 'spec.pdf', mime: 'application/pdf', bytes: 3939, kind: 'pdf' },
    ]);
  });

  it('answers none for a message that names none', () => {
    expect(attachedFiles(where, undefined)).toEqual([]);
  });

  it.each([
    ['a file the session does not hold', () => [{ id: 'att-1', sha256: PNG_SHA, name: 'a.png', mime: 'image/png' }], 'attachment_missing'],
    ['a hash that is no hash', () => [{ id: 'att-1', sha256: '../x', name: 'a.png', mime: 'image/png' }], 'attachment_unreadable'],
    ['a type not taken', () => [{ id: 'att-1', sha256: PNG_SHA, name: 'a.gif', mime: 'image/gif' }], 'attachment_type'],
    ['a list that is no list', () => 'att-1', 'attachment_unreadable'],
    ['more than ten', () => Array.from({ length: 11 }, () => storeAttachment(where, { name: 'a.png', mime: 'image/png', bytes: fixture('3x2.png') })), 'attachment_count'],
  ])('refuses %s', (_what, refs, code) => {
    let thrown: unknown;
    try {
      attachedFiles(where, refs());
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AttachmentError);
    expect((thrown as AttachmentError).code).toBe(code);
  });
});
