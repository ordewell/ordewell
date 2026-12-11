import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { ATTACHMENT_TYPES, attachmentName, inspectAttachment, type Attachment } from '../models/Attachment';
import { ensureStateDirIgnored } from './fsHelpers';
import { ensurePrivateDir } from './privateFile';
import { sessionDataDir } from './sessionStore';

/** Whose attachments: a session, under its state root (`baseDir`, the workspace). */
export interface AttachmentPlace {
  baseDir: string;
  sessionId: string;
}

/** One file as a person sent it: its name for display, the type it was sent as, and its bytes after any shrinking. */
export interface AttachmentUpload {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

const ATTACHMENTS_SUBDIR = 'attachments';

/** `<session data dir>/attachments`, beside the session's task logs; it goes when the session does. */
export function attachmentsDir({ baseDir, sessionId }: AttachmentPlace): string {
  return path.join(sessionDataDir(sessionId, baseDir), ATTACHMENTS_SUBDIR);
}

/** Where an attachment's bytes are: its SHA-256 and its type's extension. */
export function attachmentFile(where: AttachmentPlace, attachment: Pick<Attachment, 'sha256' | 'mime'>): string {
  return path.join(attachmentsDir(where), `${attachment.sha256}.${ATTACHMENT_TYPES[attachment.mime].ext}`);
}

/**
 * Check an upload (`inspectAttachment`) and keep its bytes in the session's
 * attachments. Throws `AttachmentError` for one refused, and writes nothing.
 */
export function storeAttachment(where: AttachmentPlace, upload: AttachmentUpload): Attachment {
  const inspected = inspectAttachment(upload.bytes, upload.mime);
  const sha256 = createHash('sha256').update(upload.bytes).digest('hex');
  const attachment: Attachment = {
    id: `att-${randomUUID()}`,
    sha256,
    name: attachmentName(upload.name, inspected.mime),
    mime: inspected.mime,
    bytes: upload.bytes.length,
    ...(inspected.width !== undefined ? { width: inspected.width, height: inspected.height } : {}),
    kind: inspected.kind,
  };
  writeOnce(attachmentFile(where, attachment), upload.bytes, where.baseDir);
  return attachment;
}

/**
 * Write `bytes` to `file` unless it is there, read-only. Its name is its
 * content's hash, so a file that is there holds these bytes and is left as it
 * is. A new one is written whole beside it and linked in: a reader never sees
 * half a file, and of two uploads of the same bytes at once, one link wins
 * and the other finds it there.
 */
function writeOnce(file: string, bytes: Uint8Array, baseDir: string): void {
  if (fs.existsSync(file)) return;
  ensureStateDirIgnored(baseDir);
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const temp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(temp, READ_ONLY);
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
      // A file system with no hard links: a rename, which a racing upload of the
      // same bytes can only replace with the same bytes.
      fs.renameSync(temp, file);
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Renamed into place, or never made; the write's own error is the one worth reporting.
    }
  }
}

/** Read-only for everyone who can reach it; the directory is the owner's alone. */
const READ_ONLY = 0o444;
