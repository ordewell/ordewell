import { createContext, useContext, useMemo, useState, useSyncExternalStore } from 'react';
import type { HostToWebview, UnsentWords } from '../shared/protocol';
import type { KeptDraft } from './touch';

/** A task card's message box, a task's prompt editor, or the form that adds a task. */
export type BoxKey = `message:${string}` | `prompt:${string}` | 'newTask';

const keyOf = (words: UnsentWords): BoxKey => (words.box === 'newTask' ? 'newTask' : `${words.box}:${words.taskId}`);

/**
 * What the plan's boxes hold, kept above the cards: a card folds, is filtered
 * out, or loses its box when its task ends, while the words are on their way,
 * and those that do not get through come back here. Of one session alone,
 * since task ids repeat across sessions.
 */
export class BoxWords {
  private readonly texts = new Map<BoxKey, string>();
  /** The boxes holding words that came back: shown even where nothing more can be sent from them. */
  private readonly returned = new Set<BoxKey>();
  /** Why a box's words were refused, until something is typed there. */
  private readonly refusals = new Map<BoxKey, string>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  read(key: BoxKey): string | undefined {
    return this.texts.get(key);
  }

  /** Undefined lets the box go. */
  write(key: BoxKey, text: string | undefined): void {
    if (text === this.texts.get(key)) return;
    this.refusals.delete(key);
    if (text === undefined) {
      this.texts.delete(key);
      this.returned.delete(key);
    } else {
      this.texts.set(key, text);
    }
    this.said();
  }

  cameBack(key: BoxKey): boolean {
    return this.returned.has(key);
  }

  refusal(key: BoxKey): string | undefined {
    return this.refusals.get(key);
  }

  readonly receive = (msg: HostToWebview): void => {
    // Another session, or none yet.
    if (msg?.type === 'restoreChat' || (msg?.type === 'setState' && msg.state === 'empty')) {
      this.texts.clear();
      this.returned.clear();
      this.refusals.clear();
      this.said();
      return;
    }
    if (msg?.type !== 'wordsBack') return;
    const key = keyOf(msg);
    if (msg.box === 'message' && msg.refused) {
      this.refusals.set(key, msg.refused);
      this.said();
    }
    // Only into an empty box: what was typed since is newer.
    if (this.texts.get(key)?.trim()) return;
    this.returned.add(key);
    this.texts.set(key, msg.box === 'newTask' ? JSON.stringify(msg.draft) : msg.text);
    this.said();
  };

  private said(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const BoxWordsContext = createContext<BoxWords | null>(null);

/** The chat's own, or for a card drawn without a chat, one of its own. */
export function useBoxWords(): BoxWords {
  const shared = useContext(BoxWordsContext);
  const [own] = useState(() => new BoxWords());
  return shared ?? own;
}

/** A box as the composer's draft hook takes it: empty text is no words. */
export function useBoxDraft(words: BoxWords, key: BoxKey): KeptDraft {
  return useMemo(() => ({
    read: () => words.read(key) ?? '',
    write: (text: string) => words.write(key, text || undefined),
    subscribe: words.subscribe,
  }), [words, key]);
}

export function useWordsCameBack(words: BoxWords, key: BoxKey): boolean {
  return useSyncExternalStore(words.subscribe, () => words.cameBack(key));
}

export function useRefusal(words: BoxWords, key: BoxKey): string | undefined {
  return useSyncExternalStore(words.subscribe, () => words.refusal(key));
}
