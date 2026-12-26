import type * as vscode from 'vscode';
import {
  ATTACHMENT_TYPES, attachmentFile, isAttachmentMime, loadSession, readAttachmentBytes, sentFile,
  type AttachmentMime, type LegacyPlanState, type Session,
} from '@ordewell/core';
import type { OpenableFile } from '@ordewell/ui/protocol';

export const ATTACHMENT_SCHEME = 'ordewell-attachment';
const UNSENT = 'unsent';

interface Read { name: string; mime: AttachmentMime; bytes: Uint8Array; /** Where it is on this computer, for one that is kept there. */ file?: string }

/**
 * The files of messages, as read-only files of a scheme of their own, so VS
 * Code's image preview, or a PDF extension, shows them with nothing copied and
 * nothing of `.ordewell` opened for writing. An address is
 * `/<session>/<sha256>/<name>`, and is read only for a file a message of that
 * session was sent with.
 */
export class AttachedFiles implements vscode.FileSystemProvider {
  /** Opened from the composer, by a number: only this window has them. */
  private readonly unsent: Read[] = [];

  constructor(private readonly host: { workspaceRoot(): string; session(): Pick<Session, 'sessionId' | 'planState'> }, private readonly api: typeof vscode) {}

  /** The whole of a picture: it stays on this computer, and the chat draws it small. */
  async look(sha256: string): Promise<{ mime: string; data: string } | undefined> {
    const read = this.read(this.host.session().sessionId, sha256);
    return read && ATTACHMENT_TYPES[read.mime].kind === 'image' ? { mime: read.mime, data: Buffer.from(read.bytes).toString('base64') } : undefined;
  }

  async open(file: OpenableFile): Promise<void> {
    const { sessionId } = this.host.session();
    const sent = 'sha256' in file;
    const read: Read | undefined = sent ? this.read(sessionId, file.sha256) : isAttachmentMime(file.mime) ? { name: file.name, mime: file.mime, bytes: Buffer.from(file.data, 'base64') } : undefined;
    if (!read) {
      void this.api.window.showErrorMessage(`Ordewell: "${file.name}" is missing or damaged.`);
      return;
    }
    if (read.mime === 'application/pdf' && !this.showsPdf()) {
      if (read.file) await this.api.env.openExternal(this.api.Uri.file(read.file));
      else void this.api.window.showErrorMessage(`Ordewell: VS Code has no viewer for "${file.name}". It opens in your PDF viewer once it is sent.`);
      return;
    }
    const { ext } = ATTACHMENT_TYPES[read.mime];
    // VS Code picks the viewer by the name's ending.
    const name = read.name.toLowerCase().endsWith(`.${ext}`) || (ext === 'jpg' && /\.jpeg$/i.test(read.name)) ? read.name : `${read.name}.${ext}`;
    const [owner, which] = sent ? [sessionId, file.sha256] : [UNSENT, String(this.unsent.push(read) - 1)];
    await this.api.commands.executeCommand('vscode.open', this.api.Uri.from({ scheme: ATTACHMENT_SCHEME, path: `/${owner}/${which}/${name.replace(/[/\\]/g, '_')}` }));
  }

  private read(sessionId: string, sha256: string): Read | undefined {
    const open = this.host.session();
    const baseDir = this.host.workspaceRoot();
    const plan: LegacyPlanState | undefined = open.sessionId === sessionId && open.planState ? open.planState : loadSession(sessionId, baseDir)?.plan;
    const file = plan && sentFile(plan, sha256);
    const bytes = file && readAttachmentBytes({ baseDir, sessionId }, file);
    return bytes ? { name: file.name, mime: file.mime, bytes, file: attachmentFile({ baseDir, sessionId }, file) } : undefined;
  }

  private at(uri: vscode.Uri): Read {
    const [, owner = '', which = ''] = uri.path.split('/');
    const read = owner === UNSENT ? this.unsent[Number(which)] : /^[\w-]+$/.test(owner) ? this.read(owner, which) : undefined;
    if (!read) throw this.api.FileSystemError.FileNotFound(uri);
    return read;
  }

  private showsPdf(): boolean {
    interface Contributes { contributes?: { customEditors?: { selector?: { filenamePattern?: string }[] }[] } }
    return this.api.extensions.all.some(({ packageJSON }) => (packageJSON as Contributes | undefined)?.contributes?.customEditors
      ?.some(({ selector }) => selector?.some(({ filenamePattern }) => /\.pdf$/i.test(filenamePattern ?? ''))));
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.at(uri).bytes;
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    return { type: this.api.FileType.File, ctime: 0, mtime: 0, size: this.at(uri).bytes.length, permissions: this.api.FilePermission.Readonly };
  }

  readonly onDidChangeFile = (): vscode.Disposable => ({ dispose: () => undefined });
  watch(): vscode.Disposable { return { dispose: () => undefined }; }
  readDirectory(): [string, vscode.FileType][] { return []; }
  createDirectory(): void { this.refuse(); }
  writeFile(): void { this.refuse(); }
  delete(): void { this.refuse(); }
  rename(): void { this.refuse(); }

  private refuse(): never {
    throw this.api.FileSystemError.NoPermissions('A file sent with a message is not changed.');
  }
}
