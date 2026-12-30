import { textHead } from '../utils/textCut';
import { activityLabel } from './activity';
import type { SubagentBlock } from './blocks';
import { markdownTokens } from './markdown';

/**
 * A subagent's block while it is closed, as every surface words it (ADR-0017,
 * X1): what it is about, how it stands, and the beginning of what there is to
 * read. A surface cuts each to its own rows; the text holds what a model
 * wrote, so a terminal sanitizes it.
 */
export interface SubagentCard {
  brief: string;
  status: string;
  /** One line: what it does now, why it failed, or how its answer begins. Empty when there is nothing to say yet. */
  preview: string;
  /** What opening it adds: a closed card's name says it, as a cut line alone does not. */
  more: string;
}

/** An answer is thousands of words and a closed card is drawn on every delta, so only its head is parsed. */
const ANSWER_HEAD_CHARS = 2_000;
/** Past what the rows of the widest pane hold. */
const PREVIEW_CHARS = 400;

export function subagentCard(block: SubagentBlock): SubagentCard {
  const steps = block.children.filter((child) => child.type === 'tool').length;
  const running = block.status === 'running';
  return {
    brief: briefLine(block.brief),
    status: running && steps > 0 ? `running · ${steps} step${steps === 1 ? '' : 's'}` : block.status,
    preview: running ? doingNow(block) : answerStart(block.digest) || (block.status === 'failed' ? 'It gave no reason.' : ''),
    more: openFor(['the full brief', ...(block.children.length > 0 ? ['its steps'] : []), ...(block.digest.trim() ? ['its answer'] : [])]),
  };
}

function openFor(parts: readonly string[]): string {
  const last = parts[parts.length - 1];
  return `Open for ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${last}` : last}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Only a heading's marks go: a brief is prose, and one that names `__init__` means the underscores. */
function briefLine(brief: string): string {
  return oneLine(brief.trimStart().split('\n', 1)[0].replace(/^#{1,6}\s+/, ''));
}

function doingNow(block: SubagentBlock): string {
  return block.children.length > 0 ? oneLine(activityLabel({ blocks: block.children })) : '';
}

/** The beginning of Markdown as one line of plain text: a heading, an item and a cell each end where a dot stands, unless their own words end them. */
function answerStart(markdown: string): string {
  const source = markdown.trimStart();
  const head = textHead(source, ANSWER_HEAD_CHARS);
  let line = '';
  for (const token of markdownTokens(head)) {
    const text = oneLine(token.type === 'inline'
      ? (token.children ?? []).map((part) => (part.type === 'softbreak' || part.type === 'hardbreak' ? ' ' : part.content)).join('')
      : token.type === 'fence' || token.type === 'code_block' ? token.content : '');
    if (text) line += line === '' ? text : `${/[.!?:;,…]$/.test(line) ? ' ' : ' · '}${text}`;
  }
  if (line.length <= PREVIEW_CHARS && head.length === source.length) return line;
  return `${textHead(line, PREVIEW_CHARS - 1).trimEnd()}…`;
}
