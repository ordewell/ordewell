import type { KeptDraft } from '@ordewell/ui';

const drafts = new Map<string, KeptDraft>();

/**
 * What is typed to one task and not sent, in memory until the window closes.
 * A task's chat is drawn only while it is looked at, so its words would go
 * with it. `tabId` names the child plan too, where the task is in one.
 */
export function taskDraft(sessionId: string, tabId: string): KeptDraft {
  const key = JSON.stringify([sessionId, tabId]);
  let draft = drafts.get(key);
  if (!draft) {
    let text = '';
    const listeners = new Set<() => void>();
    draft = {
      read: () => text,
      write: (next) => {
        text = next;
        for (const listener of [...listeners]) listener();
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    drafts.set(key, draft);
  }
  return draft;
}
