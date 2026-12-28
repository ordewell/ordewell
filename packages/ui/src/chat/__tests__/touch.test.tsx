import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDraftText, type KeptDraft } from '../touch';

function keptDraft(text = ''): KeptDraft {
  const listeners = new Set<() => void>();
  return {
    read: () => text,
    write: (next) => { text = next; for (const listener of [...listeners]) listener(); },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

describe('a composer drawn from a kept draft', () => {
  it('draws once for each key, though what is kept tells it of every write', () => {
    const draft = keptDraft();
    let drawn = 0;
    const { result } = renderHook(() => { drawn++; return useDraftText(draft); });
    const before = drawn;

    for (const text of ['u', 'us', 'use']) act(() => result.current[1](text));

    expect(drawn - before).toBe(3);
    expect(draft.read()).toBe('use');
  });

  it.each([
    ['takes words handed back while it is empty', '', 'use the lexer', 'use the lexer'],
    ['gives up words that are taken out of what is kept', 'use the lexer', '', ''],
  ])('%s', (_name, held, written, after) => {
    const draft = keptDraft(held);
    const { result } = renderHook(() => useDraftText(draft));

    act(() => draft.write(written));

    expect(result.current[0]).toBe(after);
    expect(draft.read()).toBe(after);
  });
});
