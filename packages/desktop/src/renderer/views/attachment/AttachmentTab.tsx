import { useEffect, useState } from 'react';
import { FileWarning, Paperclip } from 'lucide-react';
import { EmptyState } from '@ordewell/ui/design';
import type { OpenableFile } from '@ordewell/ui/protocol';
import { attachmentBytes, decodeBase64, describeError } from '../../files/api';
import type { FrameApi, Tab, Unregister } from '../../frame/api';
import { useDaemonReturns } from '../../useDaemonReturns';
import { FileHeader, ScopeBadge } from '../explorer/fileView';
import { previewFor } from '../explorer/preview/registry';
import { PreviewSkeleton, ViewerHost } from '../explorer/preview/shell';
import type { PreviewFile } from '../explorer/preview/types';
import '../explorer/explorer.css';

/**
 * A file attached to a message, in the Explorer's own preview: read from the
 * session that holds it by its hash, never from the project and never by a
 * path. One still on the composer is shown from the bytes the composer has.
 */

const KIND = 'attachment';
const SEPARATOR = '//';
const UNSENT = 'unsent';
const EXTENSIONS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };

/** The bytes of files opened before they were sent, for as long as the window is open. */
const unsent = new Map<string, { mime: string; data: string }>();

/** One tab a file and a session; the same unsent file is one tab too. */
export function openAttachment(api: FrameApi, sessionId: string, file: OpenableFile): void {
  let id: string;
  if ('sha256' in file) id = [sessionId, file.sha256, file.name].join(SEPARATOR);
  else {
    const known = [...unsent].find(([, { mime, data }]) => mime === file.mime && data === file.data)?.[0];
    const number = known ?? String(unsent.size + 1);
    unsent.set(number, { mime: file.mime, data: file.data });
    id = [UNSENT, number, file.name].join(SEPARATOR);
  }
  api.openTab({ kind: KIND, id, title: file.name });
}

/** Never changes once it is sent, so a viewer that asks again keeps what it has. */
const unchanged = async (): Promise<{ kind: 'unchanged'; size: number }> => ({ kind: 'unchanged', size: 0 });

type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; file: Extract<PreviewFile, { kind: 'bytes' }> };

async function read(workspace: string, from: string, which: string): Promise<Load> {
  if (from !== UNSENT) {
    const { data, contentType } = await attachmentBytes(workspace, from, which);
    return { status: 'ready', file: { kind: 'bytes', data, contentType } };
  }
  const held = unsent.get(which);
  const data = held && decodeBase64(held.data);
  if (!held || !data) return { status: 'error', message: 'This file was not sent. Add it to a message again to see it.' };
  return { status: 'ready', file: { kind: 'bytes', data, contentType: held.mime } };
}

function AttachmentTab({ api, tab }: { api: FrameApi; tab: Tab }): JSX.Element {
  const [from = '', which = '', ...rest] = tab.id.split(SEPARATOR);
  const name = rest.join(SEPARATOR);
  const { workspace } = api;
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const returns = useDaemonReturns(load.status === 'error');
  useEffect(() => {
    let live = true;
    setLoad({ status: 'loading' });
    read(workspace, from, which).catch((error: unknown): Load => ({ status: 'error', message: describeError(error) })).then((next) => { if (live) setLoad(next); });
    return () => { live = false; };
  }, [workspace, from, which, returns]);

  const label = `Loading ${name}`;
  let body: JSX.Element;
  if (load.status === 'loading') body = <PreviewSkeleton label={label} />;
  else if (load.status === 'error') {
    body = <div className="fv-state"><EmptyState icon={FileWarning} title="The file could not be shown" body={<span role="alert">{load.message}</span>} /></div>;
  } else {
    // By what the daemon says it is: a name is whatever the person's file was called.
    const extension = EXTENSIONS[load.file.contentType] ?? '';
    const path = name.toLowerCase().endsWith(`.${extension}`) ? name : `${name}.${extension}`;
    const entry = previewFor(path);
    body = entry
      ? <ViewerHost entry={entry} label={label} path={path} fileKey={tab.key} file={load.file} readBytes={unchanged} fallback={null} />
      : <div className="fv-state"><EmptyState icon={FileWarning} title="The file could not be shown" body={<span role="alert">There is no preview for this kind of file.</span>} /></div>;
  }
  return (
    <div className="ft">
      <FileHeader label={name} path={name} scope={<ScopeBadge name={from === UNSENT ? 'Not sent yet' : 'Sent with a message'} readOnly />} />
      {body}
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  return api.registerTabKind({ kind: KIND, icon: Paperclip, render: (tab) => <AttachmentTab key={tab.key} api={api} tab={tab} /> });
}
