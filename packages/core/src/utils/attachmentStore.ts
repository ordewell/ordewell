import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { ATTACHMENT_TYPES, AttachmentError, attachmentByteCap, attachmentName, checkAttachmentCount, inspectAttachment, isAttachmentMime, type Attachment } from '../models/Attachment';
import { ensureStateDirIgnored, getStateDir } from './fsHelpers';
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
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `<session data dir>/attachments`, beside the session's task logs; it goes when the session does. */
export function attachmentsDir({ baseDir, sessionId }: AttachmentPlace): string {
  return path.join(sessionDataDir(sessionId, baseDir), ATTACHMENTS_SUBDIR);
}

/** Where an attachment's bytes are: its SHA-256 and its type's extension. */
export function attachmentFile(where: AttachmentPlace, attachment: Pick<Attachment, 'sha256' | 'mime'>): string {
  return path.join(attachmentsDir(where), `${attachment.sha256}.${ATTACHMENT_TYPES[attachment.mime].ext}`);
}

/**
 * Whether `where` still holds the attachment's file. Remove attachments and a
 * trim take the files and leave the tasks they were handed to naming them, so
 * a path is handed on only for a file that is there.
 */
export function attachmentOnDisk(where: AttachmentPlace, attachment: Pick<Attachment, 'sha256' | 'mime'>): boolean {
  return SHA256_HEX.test(attachment.sha256) && isAttachmentMime(attachment.mime) && fs.existsSync(attachmentFile(where, attachment));
}

/**
 * Read a kept attachment's bytes back from `where` by its `sha256` and `mime`.
 * Returns `null` for an invalid reference, a file that is gone, and anything
 * that is not what was stored: a link (the file, or a folder below the state
 * folder), another kind of file, one over its type's cap, or contents of
 * another hash or type.
 */
export function readAttachmentBytes(
  where: AttachmentPlace,
  attachment: Pick<Attachment, 'sha256' | 'mime'>,
): Uint8Array | null {
  let fd: number | undefined;
  try {
    if (!SHA256_HEX.test(attachment.sha256) || !isAttachmentMime(attachment.mime)) return null;
    // Nothing below the state folder may be a link; that folder and the workspace may.
    const stateDir = getStateDir(where.baseDir);
    const dir = attachmentsDir(where);
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(stateDir), path.relative(stateDir, dir))) return null;
    const file = attachmentFile(where, attachment);
    // Windows has no O_NOFOLLOW, so a link is refused here too.
    if (!fs.lstatSync(file).isFile()) return null;
    // For one swapped in since: follow no link, and never wait on a FIFO.
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > attachmentByteCap(attachment.mime)) return null;
    // The size just checked and no more, however the file grows after.
    const bytes = new Uint8Array(stat.size);
    for (let at = 0, read = 0; at < bytes.length; at += read) {
      read = fs.readSync(fd, bytes, at, bytes.length - at, at);
      if (read === 0) return null;
    }
    // A hard link to a file elsewhere passes every check above: its hash does not.
    if (createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) return null;
    inspectAttachment(bytes, attachment.mime);
    return bytes;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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
 * Give `to` its own copy of each of `attachments`' files that `from` holds, as
 * a fork or rewind does: the new session's transcript names them, and it
 * outlives the one it came from. A file is linked where the file system
 * allows (they never change), copied where not. One `from` no longer holds is
 * passed over: its message still names it, and nothing can be read for it in
 * either session. So is one that names no hash or no type of ours: what a
 * saved transcript says is never a path.
 */
export function copyAttachments(from: AttachmentPlace, to: AttachmentPlace, attachments: readonly Pick<Attachment, 'sha256' | 'mime'>[]): void {
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (!SHA256_HEX.test(attachment.sha256) || !isAttachmentMime(attachment.mime)) continue;
    const source = attachmentFile(from, attachment);
    if (seen.has(source)) continue;
    seen.add(source);
    if (!fs.existsSync(source)) continue;
    const target = attachmentFile(to, attachment);
    if (fs.existsSync(target)) continue;
    ensureStateDirIgnored(to.baseDir);
    ensurePrivateDir(path.dirname(target));
    try {
      fs.linkSync(source, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      writeOnce(target, fs.readFileSync(source), to.baseDir);
    }
  }
}

/** The longest attachment id a reference may carry; `storeAttachment` mints far shorter. */
const MAX_ID_LENGTH = 128;

/**
 * The attachments a message names (`refs`, as a client sent them), each as
 * the session holds it: its size, pixels and kind read again from its file,
 * its name made a display name, so a reference can name a file but never
 * misstate one. Throws `AttachmentError` for a reference to a file the
 * session does not hold, one that is no reference, or more than a message
 * may carry.
 */
export function attachedFiles(where: AttachmentPlace, refs: unknown): Attachment[] {
  if (refs === undefined) return [];
  if (!Array.isArray(refs)) throw new AttachmentError('attachment_unreadable', 'attachments must be a list.');
  checkAttachmentCount(refs.length);
  return refs.map((ref: unknown) => {
    const { id, sha256, name, mime } = (ref ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256) || typeof name !== 'string') {
      throw new AttachmentError('attachment_unreadable', 'An attachment is named by its id, sha256, name and mime.');
    }
    if (!isAttachmentMime(mime)) throw new AttachmentError('attachment_type', `An attachment must be a PNG, JPEG or WebP image or a PDF, not ${JSON.stringify(mime)}.`);
    let bytes: Uint8Array;
    try {
      bytes = fs.readFileSync(attachmentFile(where, { sha256, mime }));
    } catch {
      throw new AttachmentError('attachment_missing', `"${attachmentName(name, mime)}" is not in this session: it was removed, or uploaded to another.`);
    }
    const inspected = inspectAttachment(bytes, mime);
    return {
      id, sha256, name: attachmentName(name, mime), mime, bytes: bytes.length,
      ...(inspected.width !== undefined ? { width: inspected.width, height: inspected.height } : {}),
      kind: inspected.kind,
    };
  });
}

/** Delete every file the session holds for its messages. Its transcript is its own to rewrite. */
export function removeAttachments(where: AttachmentPlace): void {
  fs.rmSync(attachmentsDir(where), { recursive: true, force: true });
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
