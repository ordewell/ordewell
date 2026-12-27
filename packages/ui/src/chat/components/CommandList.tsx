import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { SlashCommandSpec } from '../../shared/slashCommands';
import { activeToken, spliceToken, suggestionsFor, type SkillEntry, type SlashSuggestion } from '../slashSuggestions';

export interface CommandRow {
  /** Without its slash. */
  name: string;
  detail: string;
  /** What it takes after its name. */
  argument?: string;
}

/**
 * What a typed `/` offers a finger: buttons over the field, each a name and
 * one line of what it does. How many there are is said aloud, since a screen
 * reader stays on the field while they change.
 */
export function CommandList({ rows, onChoose }: { rows: readonly CommandRow[]; onChoose: (at: number) => void }): JSX.Element {
  return (
    <>
      <p className="visually-hidden command-count" aria-live="polite">{rows.length > 0 ? `${rows.length} ${rows.length === 1 ? 'command' : 'commands'} above the field` : ''}</p>
      {rows.length > 0 && (
        <ul className="command-list" aria-label={uiText("Commands")}>
          {rows.map(({ name, detail, argument }, at) => (
            <li key={name}>
              {/* The field keeps the focus, and with it the keyboard. */}
              <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => onChoose(at)}>
                <span className="command-name">/{name}{argument && ` ${argument}`}</span>
                <span className="command-detail">{detail}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export const rowOf = ({ label, detail }: SlashSuggestion): CommandRow => ({ name: label.trim().slice(1), detail });

/** The list for a field that is only a field: a skill goes into it, and one of `commands` is `onCommand`'s to run. */
export function useCommandList({ text, write, field, commands = [], skills, onCommand }: {
  text: string;
  write: (text: string) => void;
  field: RefObject<HTMLTextAreaElement>;
  commands?: readonly SlashCommandSpec[];
  skills: readonly SkillEntry[];
  onCommand?: (command: string) => void;
}): { list: JSX.Element; follow: (field: HTMLTextAreaElement) => void } {
  const [cursor, setCursor] = useState(text.length);
  const caret = useRef<number | null>(null);
  useEffect(() => {
    if (caret.current === null) return;
    field.current?.setSelectionRange(caret.current, caret.current);
    setCursor(caret.current);
    caret.current = null;
  }, [text, field]);
  const token = useMemo(() => activeToken(text, cursor), [text, cursor]);
  const found = useMemo(() => suggestionsFor(text, text.startsWith('/') ? null : token, commands, skills), [text, token, commands, skills]);
  const choose = (at: number): void => {
    const { kind, insertText } = found[at]!;
    if (kind !== 'skill') return onCommand?.(insertText);
    const put = text.startsWith('/') ? { text: `${insertText} `, cursor: insertText.length + 1 } : token && spliceToken(text, token, insertText.slice(1));
    if (!put) return undefined;
    caret.current = put.cursor;
    return write(put.text);
  };
  return { list: <CommandList rows={found.map(rowOf)} onChoose={choose} />, follow: (el) => setCursor(el.selectionStart ?? el.value.length) };
}
