import type { RecordHeld } from './decisionRecord';
import { isUserMessage, type ContextCheckpoint, type ConversationMessage } from '../models/Task';
import type { Attachment } from '../models/Attachment';
import { textHead } from '../utils/textCut';

/**
 * User messages a compaction keeps verbatim, with the replies that follow
 * them. Two is enough for the planner to pick up mid-thought; the summary
 * carries everything before.
 */
export const KEPT_USER_MESSAGES = 2;

const SUMMARY_OPEN = '<conversation_summary>';
const SUMMARY_CLOSE = '</conversation_summary>';

/**
 * What a summary of the conversation keeps, for an API planner's summary call
 * and a harness planner's summary turn alike: one source, so neither falls
 * behind the other.
 */
const HISTORY_KEEPS = 'Keep: the user\'s goal; every instruction, constraint and preference still standing, with any skill loaded into the conversation by name and what it requires; the decisions made and why; open questions and what the planner was waiting on; the findings; and what the planner said it did or would do.';

/** The same beside a decision record, which already keeps what was settled (ADR-0067). */
const HISTORY_KEEPS_BESIDE_RECORD = 'Keep what the decision record below does not hold: the user\'s goal; any skill loaded into the conversation by name and what it requires; an instruction, preference, decision or open question still standing that it lacks; what the planner was waiting on; the findings; status, results and releases that still matter; and what the planner said it did or would do.';

export function historyKeeps(record: string | null): string {
  return record ? HISTORY_KEEPS_BESIDE_RECORD : HISTORY_KEEPS;
}

/** What every summary keeps, of the history or of a turn. */
export const SUMMARY_KEEPS: readonly string[] = [
  'Keep exactly, as the conversation has them: file paths, symbols, line references, commands and their outcomes, URLs, task references and quoted requirements.',
  'Task statuses and run state are not yours to keep: the current plan is authoritative, and what the conversation says about task state may be stale.',
  // A summary is replayed into every later context and may be copied into a
  // brief, so a value in it multiplies; the rule about it is what is needed
  // (ADR-0061 P1). Ordewell redacts what it can recognise either way.
  'Never copy a secret\'s value — an API key, token or password, pasted or read — into the summary: keep the rule about it, naming the secret without its value (the key goes only into task environments, never into a brief).',
];

export const SUMMARY_TAGS = `Put the summary between ${SUMMARY_OPEN} and ${SUMMARY_CLOSE}, and nothing outside the tags.`;

export function currentPlanBlock(planLines: readonly string[] | null): string[] {
  return planLines && planLines.length > 0 ? ['<current_plan>', ...planLines, '</current_plan>'] : [];
}

/**
 * The hidden turn that asks the planner to condense its own conversation.
 * The tags are the contract, not decoration: a harness planner reports a
 * failure as an ordinary reply, so a reply without them is how a dead agent
 * is told apart from a summary before it can replace the transcript.
 */
export function summaryRequest(planLines: readonly string[] | null, record: string | null = null, images: readonly string[] = [], words: readonly string[] = []): string {
  return [
    'The user asked to condense this planning conversation. Write a summary that will replace everything said so far, so the conversation can carry on from it alone.',
    historyKeeps(record),
    ...SUMMARY_KEEPS,
    'Reply in plain prose or short lists. Do not emit task operations, plan JSON or task reads, and do not run tools — the tasks are not changing in this turn.',
    SUMMARY_TAGS,
    ...currentPlanBlock(planLines),
    ...recordBeside(record),
    ...imagesBeside(images),
    ...wordsBeside(words),
  ].join('\n');
}

/**
 * The images a summary of a live context is told of: that context holds only
 * the words their messages were sent with, so without this the summary could
 * not keep that an image was there (see {@link filesSentWith}).
 */
export function imagesBeside(images: readonly string[]): string[] {
  return images.length > 0 ? [
    'The user sent these files with messages in the conversation, which may show only those messages\' words. Keep each file that still matters in the summary, its name and id as written here, since a task is handed a file by its id:',
    ...images,
  ] : [];
}

/** What of the user's own words goes with a summary: enough for what they asked to stand in them, bounded however long the session. */
const EARLIER_WORDS = { messageChars: 600, maxChars: 16_000 };

/**
 * The user's own words from before `end`, each message cut short, oldest
 * first: what an earlier summary stands for, so the next one is not written
 * from a summary alone. Past the limit the oldest go.
 */
export function earlierWords(transcript: readonly ConversationMessage[], end: number): string[] {
  const words: string[] = [];
  let room = EARLIER_WORDS.maxChars;
  for (const message of transcript.slice(0, end).filter(isUserMessage).reverse()) {
    const said = oneLine(message.content, EARLIER_WORDS.messageChars);
    if (said === '') continue;
    if (said.length > room) break;
    room -= said.length;
    words.unshift(said);
  }
  return words;
}

export function wordsBeside(words: readonly string[]): string[] {
  return words.length > 0 ? [
    'The user said the following before the last summary, which is all the conversation shows of it. Where an instruction, constraint or preference among it still stands and neither the conversation nor a decision record holds it, keep it in the user\'s words:',
    '<earlier_user_messages>',
    ...words.map((said) => `- ${said}`),
    '</earlier_user_messages>',
  ] : [];
}

/**
 * The decision record a summary is written beside (ADR-0067). The checkpoint
 * restates it whole ahead of the summary, so the summary is told to leave it
 * out and say where things stand: what it would paraphrase is already kept.
 */
export function recordBeside(record: string | null): string[] {
  return record ? [
    'The decision record below is restated whole beside your summary. Repeat, reword or list nothing it holds, not even in brief or by its ids. Say where things stand — what is in progress, what the planner was waiting on — and what else the record does not hold.',
    record,
  ] : [];
}

/** The last tagged block wins: a model may name the tag while introducing it. */
export function extractSummary(reply: string): string | null {
  const matches = [...reply.matchAll(new RegExp(`${SUMMARY_OPEN}([\\s\\S]*?)${SUMMARY_CLOSE}`, 'g'))];
  const summary = matches.at(-1)?.[1].trim();
  return summary || null;
}

/**
 * What a compaction entry — and the notice sent with it — says. It is
 * replayed to the model like any assistant message, so it tells the model
 * what the entry is as well as the user.
 */
export function condensedNotice(summary: string, trigger: ContextCheckpoint['trigger'] = 'manual', record: string | null = null): string {
  return [
    trigger === 'manual'
      ? 'Conversation condensed: the summary below stands in for the earlier messages from here on, and the last two exchanges were kept as they were. The full conversation stays in the history. The task list is unchanged.'
      : 'Conversation condensed automatically to fit the model\'s context: the summary below stands in for the earlier messages from here on, and the most recent exchanges that fit were kept as they were. The full conversation stays in the history. Task and run state are the current plan\'s, not this summary\'s.',
    '',
    // The seed of the next context (ADR-0067): the record as it was written, then the summary for the rest.
    ...(record ? ['The decision record stands as written; the summary after it says where things are.', record, '', 'Where we are:'] : []),
    summary,
  ].join('\n');
}

/** What an image stands as once condensed: its name and its size, never its pixels. */
export function imagePlaceholder(image: Pick<Attachment, 'name' | 'width' | 'height'>): string {
  return `[image: ${image.name}, ${image.width ?? '?'}x${image.height ?? '?'}]`;
}

/**
 * Messages as a summary is written from: each image a message was sent with
 * becomes its {@link imagePlaceholder}, a line after its words, so what the
 * summary keeps of it is that it was there, and what it was. Other files stay
 * attached. The transcript itself is not changed.
 */
export function imagesAsText(messages: readonly ConversationMessage[]): ConversationMessage[] {
  return messages.map((message) => {
    const images = message.attachments?.filter((a) => a.kind === 'image') ?? [];
    if (images.length === 0) return message;
    const { attachments, ...rest } = message;
    const kept = attachments!.filter((a) => a.kind !== 'image');
    return {
      ...rest,
      content: [message.content, ...images.map(imagePlaceholder)].filter(Boolean).join('\n'),
      ...(kept.length > 0 ? { attachments: kept } : {}),
    };
  });
}

/**
 * The transcript once a session's files are deleted: each message names what
 * it was sent with, `[image removed: <name>]`, where the files were, so the
 * conversation still reads as it went and nothing names a file that is gone.
 */
export function attachmentsRemoved(messages: readonly ConversationMessage[]): ConversationMessage[] {
  return messages.map((message) => {
    if (!message.attachments?.length) return message;
    const { attachments, ...rest } = message;
    const removed = attachments.map((a) => `[${a.kind === 'pdf' ? 'PDF' : 'image'} removed: ${a.name}]`);
    return { ...rest, content: [message.content, ...removed].filter(Boolean).join('\n') };
  });
}

/**
 * Each file the user's messages were sent with, an image as its
 * {@link imagePlaceholder}, with its id, by which a task is handed it,
 * and the start of the message it came with: what a summary of a live context
 * is told beside it, where {@link imagesAsText} cannot reach, since the
 * backend holds the conversation and not the transcript.
 */
export function filesSentWith(messages: readonly ConversationMessage[]): string[] {
  return messages.flatMap((message) => (message.attachments ?? [])
    .map((file) => `${file.kind === 'image' ? imagePlaceholder(file) : `[PDF: ${file.name}]`} id=${file.id}, sent with "${oneLine(message.content, 80)}"`));
}

export function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${textHead(line, max - 1)}…` : line;
}

/** A saved or received checkpoint as it must be to be trusted: anything else is read as a plain marker. */
export function isCheckpoint(value: unknown): value is ContextCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const { id, keptFrom, trigger } = value as Record<string, unknown>;
  return typeof id === 'string' && id !== '' && Number.isInteger(keptFrom) && (trigger === 'manual' || trigger === 'auto');
}

/**
 * The newest compaction entry that is a checkpoint, and where the context it
 * heads resumes verbatim. Read from whatever was saved, so each one is checked
 * against where it stands: its cut at or before itself and no earlier than
 * the one before it. One that fails is passed over, replaying more than it
 * would have — never hiding what it claimed to summarise.
 */
function newestCheckpoint(transcript: readonly ConversationMessage[]): { at: number; keptFrom: number } | null {
  let newest: { at: number; keptFrom: number } | null = null;
  for (const [at, entry] of transcript.entries()) {
    if (entry.kind !== 'compaction') continue;
    // A legacy compaction replaced what it condensed, so only it ever stood first.
    if (at === 0) newest = { at, keptFrom: 1 };
    else if (isCheckpoint(entry.checkpoint) && entry.checkpoint.keptFrom >= (newest?.keptFrom ?? 0) && entry.checkpoint.keptFrom <= at) {
      newest = { at, keptFrom: entry.checkpoint.keptFrom };
    }
  }
  return newest;
}

/**
 * The transcript as the planner's context holds it: the newest checkpoint's
 * summary, then every entry from its cut on, without other compaction
 * entries — the summaries it superseded and markers that were never
 * checkpoints. The whole transcript stays what surfaces draw and forks
 * copy; this alone is replayed or condensed.
 */
export function modelContext(transcript: readonly ConversationMessage[]): ConversationMessage[] {
  const checkpoint = newestCheckpoint(transcript);
  const verbatim = (checkpoint ? transcript.slice(checkpoint.keptFrom) : transcript).filter((m) => m.kind !== 'compaction');
  return checkpoint ? [transcript[checkpoint.at], ...verbatim] : verbatim;
}

/** What the summary heading the model context restates of the decision record (ADR-0067): nothing without a checkpoint. */
export function seededRecord(transcript: readonly ConversationMessage[]): RecordHeld {
  const checkpoint = newestCheckpoint(transcript);
  const { record, retired } = (checkpoint && transcript[checkpoint.at].checkpoint) || {};
  const count = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0);
  return { entries: count(record), retired: count(retired) };
}

/** Where the planner's context resumes verbatim: no new checkpoint may cut before it. */
export function contextFloor(transcript: readonly ConversationMessage[]): number {
  return newestCheckpoint(transcript)?.keptFrom ?? 0;
}

/**
 * Where a compaction would cut the transcript, as an index into it — the
 * second-to-last user message the planner's context holds verbatim — or null
 * when the context holds nothing before it worth condensing.
 */
export function compactionCut(transcript: readonly ConversationMessage[]): number | null {
  const floor = contextFloor(transcript);
  const userAt = transcript.flatMap((m, i) => (i >= floor && isUserMessage(m) ? [i] : []));
  if (userAt.length <= KEPT_USER_MESSAGES) return null;
  return userAt[userAt.length - KEPT_USER_MESSAGES];
}
