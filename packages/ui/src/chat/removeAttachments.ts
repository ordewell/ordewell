import { createContext } from 'react';

/**
 * Remove attachments, where the host can: deletes every file the session's
 * messages were sent with, once the host has asked. Null hides the action.
 */
export const RemoveAttachmentsContext = createContext<(() => void) | null>(null);
