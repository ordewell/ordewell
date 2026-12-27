import { uiText } from '@ordewell/core/plan-utils';
import React, { useContext, useEffect, useRef, useState } from 'react';
import type { AttachedName } from '@ordewell/core';
import { isAttachmentHash } from '@ordewell/core/plan-utils';
import { RemoveAttachmentsContext } from '../removeAttachments';
import { SentFilesContext, type SentFiles, type SmallPicture } from '../sentFiles';

/**
 * The files a message was sent with: a picture small, anything else by its
 * name, and each opens where the surface can open it. Remove attachments is
 * offered where the host has it.
 */
export default function SentWith({ attachments, removable = true, pictures = true }: { attachments: readonly AttachedName[]; removable?: boolean; /** False where there is room for names alone. */ pictures?: boolean }) {
  return (
    <div className="chat-msg-attachments-row">
      <ul className="chat-msg-attachments" aria-label={uiText("Sent with")}>
        {attachments.map((a, i) => <SentFile key={`${i} ${a.sha256 ?? ''}`} file={a} pictures={pictures} />)}
      </ul>
      {removable && <RemoveAttachments />}
    </div>
  );
}

function SentFile({ file, pictures }: { file: AttachedName; pictures: boolean }): JSX.Element {
  const files = useContext(SentFilesContext);
  const { name, kind, sha256 } = file;
  const text = <span className="chat-msg-attachment-name">{name}</span>;
  // Of a session or a computer from before a file could be asked for by its hash.
  if (!files || !isAttachmentHash(sha256)) return <li className={`chat-msg-attachment chat-msg-attachment-${kind}`} title={name}>{text}</li>;
  const open = (): void => files.open({ name, kind, sha256 });
  return (
    <li className="chat-msg-attachment-item" title={name}>
      {kind === 'image' && pictures
        ? <SentPicture files={files} name={name} sha256={sha256} onOpen={open} />
        : <button type="button" className={`chat-msg-attachment chat-msg-attachment-${kind} chat-msg-attachment-open`} aria-label={`Open ${name}`} onClick={open}>{text}</button>}
    </li>
  );
}

/** A picture's tile has its size before it has its picture: what is read below it stays where it is. */
function SentPicture({ files, name, sha256, onOpen }: { files: SentFiles; name: string; sha256: string; onOpen: () => void }): JSX.Element {
  const tile = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const [picture, setPicture] = useState<SmallPicture | 'none'>();
  useEffect(() => {
    if (near || !tile.current) return undefined;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: '600px' });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near) return undefined;
    let live = true;
    void files.look(sha256).then((read) => { if (live) setPicture(read ?? 'none'); });
    return () => { live = false; };
  }, [files, near, sha256]);
  const none = picture === 'none';
  return (
    <button ref={tile} type="button" className="chat-msg-picture" aria-label={`Open ${name}`} aria-busy={picture === undefined} onClick={onOpen}>
      {none ? <span className="chat-msg-attachment-name">{name}</span> : picture && <Drawn picture={picture} onFail={() => setPicture('none')} />}
    </button>
  );
}

/** Drawn, and not shown as an image: no page of ours loads one from an address, and the phone's may load none at all. */
function Drawn({ picture, onFail }: { picture: SmallPicture; onFail: () => void }): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  const failed = useRef(onFail);
  failed.current = onFail;
  useEffect(() => {
    const to = canvas.current;
    if (!to) return undefined;
    let live = true;
    const draw = (width: number, height: number, how: (context: CanvasRenderingContext2D) => void): void => {
      to.width = width;
      to.height = height;
      const context = to.getContext('2d');
      if (context) how(context);
    };
    void (async () => {
      if ('pixels' in picture) {
        const pixels = new Uint8ClampedArray(bytesOf(picture.pixels));
        draw(picture.width, picture.height, (context) => context.putImageData(new ImageData(pixels, picture.width, picture.height), 0, 0));
        return;
      }
      const bitmap = await createImageBitmap(new Blob([bytesOf(picture.data)], { type: picture.mime }));
      const scale = Math.min(1, LARGEST / Math.max(bitmap.width, bitmap.height));
      if (live) draw(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)), (context) => context.drawImage(bitmap, 0, 0, context.canvas.width, context.canvas.height));
      bitmap.close();
    })().catch(() => { if (live) failed.current(); });
    return () => { live = false; };
  }, [picture]);
  return <canvas ref={canvas} aria-hidden="true" />;
}

/** A tile's side at three pixels a point, for a host that hands over a whole picture. */
const LARGEST = 360;

function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** Nothing where the host cannot remove them. */
export function RemoveAttachments() {
  const remove = useContext(RemoveAttachmentsContext);
  return remove && (
    <button type="button" className="chat-msg-attachments-remove" onClick={remove} title={uiText("Delete every file this session's messages were sent with; each message keeps the file's name")}>
      {uiText("Remove attachments")}
    </button>
  );
}
