import type { FocusEvent } from 'react';

const met = new WeakSet<HTMLTextAreaElement>();

/**
 * A field that opens with words in it is gone on with from their end. Only its
 * first focus: a window that comes back leaves the caret where the person had it.
 */
export function caretAtEnd({ currentTarget: field }: FocusEvent<HTMLTextAreaElement>): void {
  if (met.has(field)) return;
  met.add(field);
  field.setSelectionRange(field.value.length, field.value.length);
}
