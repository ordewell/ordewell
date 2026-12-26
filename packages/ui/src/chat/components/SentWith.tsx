import React, { useContext } from 'react';
import type { AttachedName } from '@ordewell/core';
import { RemoveAttachmentsContext } from '../removeAttachments';

/**
 * The files a message was sent with, by name: never their bytes, which only
 * the planner is sent. Remove attachments is offered where the host has it.
 */
export default function SentWith({ attachments, removable = true }: { attachments: readonly AttachedName[]; removable?: boolean }) {
  return (
    <div className="chat-msg-attachments-row">
      <ul className="chat-msg-attachments" aria-label="Sent with">
        {attachments.map((a, i) => (
          <li key={i} className={`chat-msg-attachment chat-msg-attachment-${a.kind}`} title={a.name}>
            <span className="chat-msg-attachment-name">{a.name}</span>
          </li>
        ))}
      </ul>
      {removable && <RemoveAttachments />}
    </div>
  );
}

/** Nothing where the host cannot remove them. */
export function RemoveAttachments() {
  const remove = useContext(RemoveAttachmentsContext);
  return remove && (
    <button type="button" className="chat-msg-attachments-remove" onClick={remove} title="Delete every file this session's messages were sent with; each message keeps the file's name">
      Remove attachments
    </button>
  );
}
