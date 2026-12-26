import { MAX_ATTACHMENT_ORIGINAL_BYTES, type Attachment } from '@ordewell/core/plan-utils';
import { FileRefused } from '../chat/composerFiles';
import type { FilePort, FileUpload, HeldFile } from '../chat/fileDraft';
import type { PhoneBridge } from './bridge';
import type { PhoneDrafts } from './drafts';
import type { PhoneTransport } from './phoneTransport';

/**
 * Photos and PDFs on the phone. The app has their bytes, in memory, from the
 * moment they are picked: it makes a photo small, takes its place and camera
 * out of it, and uploads it from there. The page knows each by an id, and
 * keeps that with the words typed beside it, so both outlive the page.
 */
export class PhoneFiles {
  constructor(private readonly bridge: PhoneBridge, private readonly transport: PhoneTransport, private readonly drafts: PhoneDrafts, private readonly at: () => string) {}

  /** Lets the app forget the bytes of every file that is in no draft: a page that ended in between left some. */
  keepDrafted(): void {
    void this.bridge.keepFiles(this.drafts.files().map(({ id }) => id)).catch(() => undefined);
  }

  /** The files of one place where words are written (drafts.ts). */
  of(where: string): FilePort {
    const { bridge, transport, drafts, at } = this;
    return {
      read: () => drafts.filesOf(where),
      write: (files) => drafts.writeFiles(where, files),
      pick: (most, beside) => bridge.pickFiles(most, placeOf(beside)),
      paste: async (file) => {
        if (file.size > MAX_ATTACHMENT_ORIGINAL_BYTES) throw new FileRefused(`${file.name} is over ${MAX_ATTACHMENT_ORIGINAL_BYTES / 1024 / 1024} MB.`);
        return bridge.pasteFile(file.name, await base64Of(file));
      },
      take: async ({ id, name }): Promise<HeldFile> => {
        const taken = await bridge.takeFile(id);
        if ('refused' in taken) throw new FileRefused(taken.refused);
        return { ...taken, id, name: taken.name || name };
      },
      look: async (id) => {
        const taken = await bridge.takeFile(id).catch(() => undefined);
        return taken && 'preview' in taken ? taken.preview : undefined;
      },
      upload: async (file, sent): Promise<FileUpload> => {
        const to = at();
        const answer = await transport.upload<Attachment>(file.id, sent);
        if (answer.ok) return { kept: { at: to, file: answer.data } };
        return answer.lost ? 'lost' : { refused: answer.error };
      },
      stop: (id) => { void bridge.stopFile(id).catch(() => undefined); },
      drop: (id) => { void bridge.dropFile(id).catch(() => undefined); },
      at,
      connected: () => transport.connected,
      onConnected: transport.onConnected,
    };
  }
}

/** Where the button is, in shares of the screen, for a menu that points at it. */
function placeOf(button: Element): { x: number; y: number; width: number; height: number } {
  const { left, top, width, height } = button.getBoundingClientRect();
  const across = window.innerWidth || 1;
  const down = window.innerHeight || 1;
  return { x: left / across, y: top / down, width: width / across, height: height / down };
}

/** By the browser's own reader, off the page's thread: a large file does not hold up the typing. */
function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const url = String(reader.result); resolve(url.slice(url.indexOf(',') + 1)); };
    reader.onerror = () => reject(reader.error ?? new Error('unreadable'));
    reader.readAsDataURL(file);
  });
}
