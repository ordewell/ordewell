import type { LegacyPlanState } from '../models/Task';
import { attachmentName, isAttachmentHash, isAttachmentMime, type Attachment } from '../models/Attachment';

/** What of a session says which files its messages were sent with. */
type Messages = Pick<LegacyPlanState, 'conversationHistory' | 'pendingTurns'>;

/**
 * The file `sha256` as a message of this session was sent with it: one it
 * landed, one its planner is answering, or one still queued. Undefined when
 * none was, and that is the whole of who may read it back: a hash alone,
 * another session's among them, names nothing here. A file a task alone still
 * names was taken back with its message, and is not one of them.
 */
export function sentFile(session: Messages, sha256: string): Pick<Attachment, 'sha256' | 'name' | 'mime'> | undefined {
  if (!isAttachmentHash(sha256)) return undefined;
  const messages: readonly { attachments?: unknown }[] = [...(session.conversationHistory ?? []), ...(session.pendingTurns ?? [])];
  for (const { attachments } of messages) {
    // What a file on disk says of its messages, in a shape nothing has checked.
    for (const file of Array.isArray(attachments) ? attachments as (Partial<Attachment> | null)[] : []) {
      if (file?.sha256 !== sha256 || !isAttachmentMime(file.mime)) continue;
      return { sha256, name: attachmentName(typeof file.name === 'string' ? file.name : '', file.mime), mime: file.mime };
    }
  }
  return undefined;
}
