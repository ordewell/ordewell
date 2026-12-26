import { accessSync, constants, readFileSync } from 'fs';
import { ATTACHED_FILES_HEADING, type Attachment, type AttachmentKind, type AttachmentMime } from '../../models/Attachment';
import { attachmentFile, type AttachmentPlace } from '../../utils/attachmentStore';
import type { UserPart } from '../model/types';

/**
 * A file a message is sent to a runner with: an attachment as its session
 * keeps it, by its path on disk. A runner whose protocol takes the file gets
 * it there, as its bytes or its path; any other gets the path in the
 * message's text, to read it with its own tools.
 */
export interface TurnFile {
  kind: AttachmentKind;
  mime: AttachmentMime;
  /** The stored file, absolute. */
  path: string;
  /** The name the person gave it, for display only. */
  name: string;
  /** An image's size in pixels; absent for a PDF. */
  width?: number;
  height?: number;
}

/** The files a message names, as `place` keeps them. */
export function turnFiles(place: AttachmentPlace, attachments: readonly Attachment[]): TurnFile[] {
  return attachments.map((a) => ({
    kind: a.kind,
    mime: a.mime,
    path: attachmentFile(place, a),
    name: a.name,
    ...(a.width !== undefined && a.height !== undefined ? { width: a.width, height: a.height } : {}),
  }));
}

/** The file's bytes in base64, or nothing when it cannot be read (removed since its message named it). */
export function fileBase64(file: TurnFile): string | undefined {
  try {
    return readFileSync(file.path).toString('base64');
  } catch {
    return undefined;
  }
}

/** Whether the file is there to read, for a runner that reads it by its path itself. */
export function fileOnDisk(file: TurnFile): boolean {
  try {
    accessSync(file.path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The files as parts of an API model's user message, each as its bytes: the
 * model is sent those its listing says it reads (`readableRequest`). A file
 * that cannot be read is left out, as the message's text still names it.
 */
export function userParts(files: readonly TurnFile[] | undefined): UserPart[] {
  const parts: UserPart[] = [];
  for (const file of files ?? []) {
    const data = fileBase64(file);
    if (data === undefined) continue;
    if (file.mime === 'application/pdf') parts.push({ type: 'pdf', data, name: file.name });
    else parts.push({ type: 'image', mime: file.mime, data, name: file.name, ...(file.width !== undefined && file.height !== undefined ? { width: file.width, height: file.height } : {}) });
  }
  return parts;
}

/** The file as a `data:` URL, or nothing when it cannot be read. */
export function fileDataUrl(file: TurnFile): string | undefined {
  const data = fileBase64(file);
  return data === undefined ? undefined : `data:${file.mime};base64,${data}`;
}

/**
 * The message as a runner takes it: each file `native` maps to a part of the
 * runner's protocol goes as that part, and each it does not (a type the
 * runner does not read, a file that could not be read) is named after the
 * text with its path. After, so a message that is a slash command stays one.
 */
export function placeFiles<P>(
  text: string,
  files: readonly TurnFile[] | undefined,
  native: (file: TurnFile) => P | undefined = () => undefined,
): { text: string; parts: P[] } {
  const parts: P[] = [];
  const named: TurnFile[] = [];
  for (const file of files ?? []) {
    const part = native(file);
    if (part === undefined) named.push(file);
    else parts.push(part);
  }
  if (named.length === 0) return { text, parts };
  return { text: [text, filesNote(named)].filter((t) => t !== '').join('\n\n'), parts };
}

/** The lines that name files on disk for a runner to read. */
export function filesNote(files: readonly TurnFile[]): string {
  return [ATTACHED_FILES_HEADING, ...files.map(fileLine)].join('\n');
}

/** The lines that name files no longer on disk (`fileOnDisk`), by name alone. */
export function removedFilesNote(files: readonly TurnFile[]): string {
  return ['Attached files since removed from the session, so not there to read:', ...files.map((file) => `- ${file.name} (${fileWhat(file)})`)].join('\n');
}

function fileLine(file: TurnFile): string {
  return `- ${file.name} (${fileWhat(file)}): ${file.path}`;
}

function fileWhat(file: TurnFile): string {
  return file.kind === 'pdf' ? 'PDF' : file.width !== undefined && file.height !== undefined ? `image, ${file.width}x${file.height}` : 'image';
}
