import { SLASH_COMMAND_NAMES, isBuiltinSlashCommand, type SlashCommandSpec } from '../shared/slashCommands';

export interface SkillEntry {
  name: string;
  description: string;
  appliesTo?: 'planner' | 'task';
}

export interface SlashSuggestion {
  label: string;
  detail: string;
  insertText: string;
  kind?: 'skill';
}

function toSkillSuggestion(skill: SkillEntry): SlashSuggestion {
  return { label: `/${skill.name}`, detail: skill.appliesTo === 'task' ? `task skill · ${skill.description}` : skill.description, insertText: `/${skill.name}`, kind: 'skill' };
}

/** A `/word` token found anywhere in the prompt, whitespace- (or string-edge-) bounded. */
export interface SlashToken {
  /** Offset of this token's leading `/` in the text. */
  start: number;
  /** Offset immediately after the raw non-whitespace run following the `/`. */
  end: number;
  /** Lower-cased, with trailing `, . ! ? ; :` peeled off — what actually gets matched. */
  name: string;
  /** Offset immediately after `name`, before any trailing punctuation. */
  nameEnd: number;
}

const TRAILING_PUNCT = /[,.!?;:]+$/;

/**
 * Every `/word` token in `text`, bounded by whitespace or the string edges —
 * the same shape core's `resolveSkillInvocation` resolves, so a token offered
 * here for completion or highlighting is exactly one that loads a skill.
 */
export function slashTokens(text: string): SlashToken[] {
  const tokens: SlashToken[] = [];
  const re = /(^|\s)\/(\S*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const start = match.index + match[1].length;
    const raw = match[2];
    const punct = raw.match(TRAILING_PUNCT)?.[0] ?? '';
    const nameLen = raw.length - punct.length;
    tokens.push({
      start,
      end: start + 1 + raw.length,
      name: raw.slice(0, nameLen).toLowerCase(),
      nameEnd: start + 1 + nameLen,
    });
  }
  return tokens;
}

/** The token the caret is actively composing — immediately after it, nothing typed past it yet. */
export function activeToken(text: string, cursor: number): SlashToken | null {
  return slashTokens(text).find((t) => t.end === cursor) ?? null;
}

/** `text` with the token at `[token.start, token.end)` replaced by `/name ` in place. */
export function spliceToken(text: string, token: SlashToken, name: string): { text: string; cursor: number } {
  const completed = `/${name} `;
  return {
    text: text.slice(0, token.start) + completed + text.slice(token.end),
    cursor: token.start + completed.length,
  };
}

/** What a `/` being typed offers: at the head of the message `commands` and skills, and past it, at `midToken`, skills alone. */
export function suggestionsFor(text: string, midToken: SlashToken | null, commands: readonly SlashCommandSpec[], skills: readonly SkillEntry[]): SlashSuggestion[] {
  if (!text.startsWith('/')) {
    // Anywhere else in the message, only a discovered skill can ever be
    // loaded (see resolveSkillInvocation in core) — never a built-in.
    if (!midToken) return [];
    return skills.map(toSkillSuggestion).filter((s) => s.label.slice(1).toLowerCase().startsWith(midToken.name));
  }
  const lower = text.toLowerCase();
  // A leading skill a built-in or alias already names is never invoked (the built-in wins), so it is not listed.
  const reachable = skills.filter((skill) => !SLASH_COMMAND_NAMES.has(skill.name.toLowerCase()));
  return [...commands, ...reachable.map(toSkillSuggestion)].filter((s) => s.label.toLowerCase().startsWith(lower));
}

/**
 * A message as it was meant, where an on-screen keyboard wrote it: it makes
 * the first letter a capital, ends a word with a full stop at a double space,
 * and some have a slash of another width. A built-in is named exactly, and
 * core reads a skill in any case.
 */
export function fromKeyboard(text: string): string {
  const slashed = text.replace(/(^|\s)／(?=[a-z0-9])/gi, '$1/');
  const [, word = '', punct = ''] = /^\s*\/(\S*?)([,.!?;:…]*)(?=\s|$)/.exec(slashed) ?? [];
  return isBuiltinSlashCommand(`/${word}`) ? `/${word.toLowerCase()}${slashed.trimStart().slice(1 + word.length + punct.length)}` : slashed;
}

/** An agent reads a command's arguments as a terminal would, which has none of the quotes and dashes an on-screen keyboard makes. */
export function plainArguments(args: string): string {
  return args.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/(^|\s)—(?=\w)/g, '$1--');
}
