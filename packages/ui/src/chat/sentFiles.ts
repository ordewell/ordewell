import { createContext, useEffect, useMemo } from 'react';
import type { ChatBridge } from '../bridge';
import type { HostToWebview, OpenableFile } from '../shared/protocol';

/** A picture small enough for the chat: as an encoded file, or as its pixels, RGBA in base64, where the page may load no image. */
export type SmallPicture = { mime: string; data: string } | { pixels: string; width: number; height: number };

/** What a surface does with the files of messages: where it does nothing, they are names. */
export interface SentFiles {
  /** A picture's small version; none where there is none, or it could not be read. */
  look(sha256: string): Promise<SmallPicture | undefined>;
  /** Shows the file large, and says there what is wrong with one that cannot be shown. */
  open(file: OpenableFile): void;
}

export const SentFilesContext = createContext<SentFiles | null>(null);

/** Some screens of a conversation: at a few hundred kilobytes of pixels each, more would be the page's largest thing. */
const REMEMBERED = 60;

/**
 * Small pictures by their hash, asked for one after another: the computer
 * draws each as it is asked, and a chat full of them would keep it from
 * everything else. One that was read is not asked for again as the chat scrolls.
 */
export class Pictures {
  private readonly held = new Map<string, Promise<SmallPicture | undefined>>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly read: (sha256: string) => Promise<SmallPicture | undefined>) {}

  readonly look = (sha256: string): Promise<SmallPicture | undefined> => {
    const was = this.held.get(sha256);
    const picture = was ?? this.last.then(() => this.read(sha256)).catch(() => undefined);
    this.held.delete(sha256);
    this.held.set(sha256, picture);
    if (was) return was;
    this.last = picture;
    void picture.then((read) => { if (!read && this.held.get(sha256) === picture) this.held.delete(sha256); });
    if (this.held.size > REMEMBERED) this.held.delete(this.held.keys().next().value!);
    return picture;
  };
}

/** The files of a chat whose host reads and opens them. */
export function useHostFiles(bridge: ChatBridge): SentFiles {
  const { files, hear } = useMemo(() => {
    const waiting = new Map<string, (picture: SmallPicture | undefined) => void>();
    const pictures = new Pictures((sha256) => new Promise((resolve) => {
      waiting.set(sha256, resolve);
      bridge.post({ type: 'lookAtAttachment', sha256 });
    }));
    return {
      files: { look: pictures.look, open: (file: OpenableFile) => bridge.post({ type: 'openAttachment', file }) },
      hear: (msg: HostToWebview) => {
        if (msg.type !== 'attachmentPicture') return;
        waiting.get(msg.sha256)?.(msg.picture);
        waiting.delete(msg.sha256);
      },
    };
  }, [bridge]);
  useEffect(() => bridge.subscribe(hear), [bridge, hear]);
  return files;
}
