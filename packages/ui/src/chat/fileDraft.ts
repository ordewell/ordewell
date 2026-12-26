import type { Attachment, AttachmentKind } from '@ordewell/core';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@ordewell/core/plan-utils';
import { FileRefused } from './composerFiles';

/** A file on a composer whose bytes the surface holds: what is drawn of it, and what is known of its upload. */
export interface HeldFile {
  id: string;
  name: string;
  kind: AttachmentKind;
  /** A small square of it, PREVIEW_SIDE across, as RGBA pixels in base64. */
  preview?: string;
  /** The session keeps it already, and which session that is: it goes by reference, and is not uploaded there again. */
  kept?: { at: string; file: Attachment };
}

export const PREVIEW_SIDE = 64;

export interface PickedFile {
  id: string;
  name: string;
}

/** `lost`: the connection went, and the same upload may be made again. */
export type FileUpload = { kept: NonNullable<HeldFile['kept']> } | { refused: string } | 'lost';

/** The files of one composer, on a surface that picks, holds and uploads them itself (the phone's app). */
export interface FilePort {
  /** What was on the composer when it was left. */
  read(): readonly HeldFile[];
  write(files: readonly HeldFile[]): void;
  /** Asks the person for `most` at the most; one more when they picked more, and none when they changed their mind. `beside` is the button they tapped. */
  pick(most: number, beside: Element): Promise<readonly PickedFile[]>;
  paste(file: File): Promise<PickedFile>;
  /** Makes a picked file ready to send; throws `FileRefused` for one that cannot be. */
  take(file: PickedFile): Promise<HeldFile>;
  /** The picture of one that was on the composer when it was left. */
  look(id: string): Promise<string | undefined>;
  upload(file: HeldFile, sent: (share: number) => void): Promise<FileUpload>;
  /** Stops the upload under way of it. */
  stop(id: string): void;
  /** Lets go of its bytes. */
  drop(id: string): void;
  /** The session `kept` is true of now. */
  at(): string;
  connected(): boolean;
  onConnected(changed: () => void): () => void;
}

/** What a composer holds once `sent` has gone: words put back into it meanwhile stay. */
export function withoutSent(now: string, sent: string): string {
  if (now === sent) return '';
  return sent !== '' && now.endsWith(`\n${sent}`) ? now.slice(0, -sent.length - 1) : now;
}

export interface DraftFile extends HeldFile {
  /** Being made ready: it cannot be sent yet. */
  preparing?: true;
  /** How much of its upload has gone, 0 to 1. */
  sent?: number;
}

export interface FileDraftView {
  files: readonly DraftFile[];
  /** What was not taken or did not go, each in a sentence. */
  problems: readonly string[];
  picking: boolean;
  /** A message is on its way: its files are going, or wait for the connection. */
  sending?: 'uploading' | 'waiting';
}

/** Uploads in a row the connection may cut off before the person is asked. */
const MOST_LOST = 5;
const EMPTY: FileDraftView = { files: [], problems: [], picking: false };
const TOO_MANY = `A message takes at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.`;

/**
 * The files of a message being written. They go to the computer once it is
 * sent and not before, each once, and the message goes after the last of
 * them, once: an upload the connection cut off is made again, a message never
 * is. Until then the words and the files stay where they are.
 */
export class FileDraft {
  private view: FileDraftView = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** The send under way, replaced or emptied to end it. */
  private run: { wake?: () => void } | undefined;
  /** For each file being made ready, how to stop waiting for it. */
  private readonly reading = new Map<string, () => void>();

  constructor(private readonly port: FilePort, private readonly retryAfterMs = 1000) {
    this.view = { ...EMPTY, files: port.read() };
    for (const { id } of this.view.files) void port.look(id).then((preview) => { if (preview) this.patch(id, { preview }); });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = (): FileDraftView => this.view;

  async pick(beside: Element): Promise<void> {
    const most = this.room();
    if (this.view.picking || this.view.sending) return;
    if (most <= 0) return this.update({ problems: [TOO_MANY] });
    this.update({ picking: true, problems: [] });
    try {
      const picked = await this.port.pick(most, beside);
      for (const { id } of picked.slice(most)) this.port.drop(id);
      if (picked.length > most) this.update({ problems: [TOO_MANY] });
      await this.add(picked.slice(0, most));
    } catch {
      this.update({ problems: ['That could not be opened. Try again.'] });
    } finally {
      this.update({ picking: false });
    }
  }

  async paste(files: readonly File[]): Promise<void> {
    if (this.view.sending) return;
    const taken = files.slice(0, Math.max(0, this.room()));
    this.update({ problems: taken.length < files.length ? [TOO_MANY] : [] });
    for (const file of taken) {
      try {
        await this.add([await this.port.paste(file)]);
      } catch (error) {
        this.problem(file.name, error);
      }
    }
  }

  /** Files given back with the words of a message that did not go. */
  give(files: readonly Attachment[]): void {
    const at = this.port.at();
    const back = files.map((file): HeldFile => ({ id: file.id, name: file.name, kind: file.kind, kept: { at, file } }));
    this.files([...back, ...this.view.files.filter((f) => !back.some((b) => b.id === f.id))]);
  }

  remove(id: string): void {
    if (this.view.files.find((f) => f.id === id)?.sent !== undefined) this.port.stop(id);
    this.port.drop(id);
    this.reading.get(id)?.();
    this.files(this.view.files.filter((f) => f.id !== id));
  }

  /** Every file is ready, there are no more than a message takes, and none is on its way. */
  get ready(): boolean {
    return !this.view.sending && this.room() >= 0 && !this.view.files.some((f) => f.preparing);
  }

  /**
   * Uploads what the session does not keep yet, then hands all of it to
   * `deliver`, once, and lets go of it unless `keep`. `false` when nothing was
   * delivered: it was cancelled, or a file was refused.
   */
  async send(deliver: (files: Attachment[]) => void, { keep = false, words = true } = {}): Promise<boolean> {
    if (!this.ready) return false;
    const run: { wake?: () => void } = {};
    this.run = run;
    // What is given back meanwhile, from a message before this one, is not this one's.
    const own = new Set(this.view.files.map((f) => f.id));
    this.update({ sending: 'uploading', problems: [] });
    for (let lost = 0; ;) {
      const next = this.view.files.find((f) => own.has(f.id) && f.kept?.at !== this.port.at());
      if (!next) break;
      if (!this.port.connected()) {
        await this.reconnected(run);
        if (this.run !== run) return false;
        continue;
      }
      this.patch(next.id, { sent: 0 });
      const upload = await this.port.upload(next, (share) => { if (this.run === run) this.patch(next.id, { sent: share }); });
      if (this.run !== run) return false;
      const { preview } = this.view.files.find((f) => f.id === next.id) ?? {};
      const file: DraftFile = { id: next.id, name: next.name, kind: next.kind, ...(preview ? { preview } : {}), ...(typeof upload === 'object' && 'kept' in upload ? { kept: upload.kept } : {}) };
      this.files(this.view.files.map((f) => (f.id === next.id ? file : f)));
      // Removed while it went, it is no part of the message, whatever came of it.
      if (!this.view.files.some((f) => f.id === next.id)) continue;
      if (upload === 'lost') {
        lost += 1;
        if (lost >= MOST_LOST) return this.end([`${next.name} did not arrive, so nothing was sent. Try again.`]);
        await this.pause(run, this.retryAfterMs);
        if (this.run !== run) return false;
      } else if ('refused' in upload) return this.end([upload.refused]);
      else lost = 0;
    }
    const files = this.view.files.flatMap((f) => (own.has(f.id) && f.kept ? [f.kept.file] : []));
    this.run = undefined;
    this.update({ sending: undefined });
    // The last of them was removed, and there are no words to go without it.
    if (files.length === 0 && !words) return false;
    if (!keep) {
      for (const id of own) this.port.drop(id);
      this.files(this.view.files.filter((f) => !own.has(f.id)));
    }
    deliver(files);
    return true;
  }

  /** The message is not to go: its words and files stay. */
  cancel(): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    for (const f of this.view.files) if (f.sent !== undefined) this.port.stop(f.id);
    // Uploaded for a message that did not go, a file may be gone from the computer by the next: what the phone holds goes again.
    this.files(this.view.files.map(({ sent: _sent, ...f }) => (f.kept && f.kept.file.id !== f.id ? { ...f, kept: undefined } : f)));
    this.update({ sending: undefined });
    run.wake?.();
  }

  clear(): void {
    for (const f of this.view.files) this.port.drop(f.id);
    this.files([]);
    this.update({ problems: [] });
  }

  private room(): number {
    return MAX_ATTACHMENTS_PER_MESSAGE - this.view.files.length;
  }

  private async add(picked: readonly PickedFile[]): Promise<void> {
    this.files([...this.view.files, ...picked.map(({ id, name }): DraftFile => ({ id, name, kind: 'image', preparing: true }))]);
    // One at a time: a photo is large before it is made small.
    for (const file of picked) {
      if (!this.view.files.some((f) => f.id === file.id)) continue;
      try {
        // A file the phone has yet to fetch may never be read: taken off, it is not waited for.
        const removed = new Promise<undefined>((resolve) => { this.reading.set(file.id, () => resolve(undefined)); });
        const ready = await Promise.race([this.port.take(file), removed]);
        if (ready) this.files(this.view.files.map((f) => (f.id === file.id ? ready : f)));
      } catch (error) {
        const there = this.view.files.some((f) => f.id === file.id);
        this.files(this.view.files.filter((f) => f.id !== file.id));
        // Removed while it was read, it says nothing now.
        if (there) this.problem(file.name, error);
      } finally {
        this.reading.delete(file.id);
      }
    }
  }

  private problem(name: string, error: unknown): void {
    this.update({ problems: [...this.view.problems, error instanceof FileRefused ? error.message : `${name} could not be read.`] });
  }

  private end(problems: string[]): false {
    this.run = undefined;
    this.update({ sending: undefined, problems });
    return false;
  }

  private async reconnected(run: { wake?: () => void }): Promise<void> {
    this.update({ sending: 'waiting' });
    await new Promise<void>((resolve) => {
      const off = this.port.onConnected(() => { if (this.port.connected()) done(); });
      const done = (): void => { off(); run.wake = undefined; resolve(); };
      run.wake = done;
    });
    if (this.run === run) this.update({ sending: 'uploading' });
  }

  private pause(run: { wake?: () => void }, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); run.wake = undefined; resolve(); };
      const timer = setTimeout(done, ms);
      run.wake = done;
    });
  }

  private patch(id: string, change: Partial<DraftFile>): void {
    this.update({ files: this.view.files.map((f) => (f.id === id ? { ...f, ...change } : f)) });
  }

  /** What is kept for the next page is what could be sent from it: a file still being made ready is not. */
  private files(files: readonly DraftFile[]): void {
    this.update({ files });
    this.port.write(files.filter((f) => !f.preparing).map(({ sent: _sent, ...f }) => f));
  }

  private update(change: Partial<FileDraftView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of [...this.listeners]) listener();
  }
}
