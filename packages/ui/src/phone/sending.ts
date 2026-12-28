import type { AdoptSessionResponse, Attachment, DisplayBlock, SessionChatPart } from '@ordewell/core';
import { beforeOpenTurn, fromTranscript } from '@ordewell/core/plan-utils';
import type { HostState } from '../chat/hostState';
import { patchedBlocks } from '../shared/conversationPatch';
import { isBuiltinSlashCommand } from '../shared/slashCommands';
import type { WebviewToHost } from '../shared/protocol';

/** A message on its way to the computer. */
export interface SentWords {
  text: string;
  files?: readonly Attachment[];
  /** How often the person had said the same before it: one more says that it arrived. */
  said: number;
}

/** Where they are kept for the session's next page (drafts.ts). */
export interface KeptSends {
  read(): readonly SentWords[];
  write(sends: readonly SentWords[]): void;
}

/**
 * The messages that left the composer and are not known to have arrived. The
 * page may end before the answer comes, and the page after it has to find out
 * from the computer: it sends nothing by itself.
 */
export class Sending {
  /** Of the pages before this one. */
  private before: readonly SentWords[];
  private own: readonly SentWords[] = [];
  private underWay = 0;

  constructor(private readonly kept: KeptSends) {
    this.before = kept.read();
  }

  get asks(): boolean {
    return this.before.length > 0;
  }

  /** Keeps the words of `msg`, if it has any. Returns what to call once the host is done with it. */
  start(msg: WebviewToHost, state: HostState, now: () => HostState): () => void {
    const sent = wordsOf(msg);
    if (!sent) return () => undefined;
    const words: SentWords = { ...sent, said: timesSaid(textsIn(state), sent.text) };
    this.keep([...this.own, words]);
    this.underWay += 1;
    return () => {
      this.underWay -= 1;
      // Answered, or back in the composer; one the chat holds until the turn before it ends is neither yet.
      const held = now().held.map(({ text }) => text);
      this.keep(this.own.filter((one) => held.includes(one.text) || (one !== words && this.underWay > 0)));
    };
  }

  /** The turn that answers a message says that it arrived, long before the turn is over. */
  heard({ conversation, held, queue }: HostState): void {
    if (this.own.length === 0) return;
    const newest = patchedBlocks(conversation).reverse().find(isPersons);
    if (newest?.turnId === undefined) return;
    const texts = textsIn({ conversation, held, queue });
    this.keep(this.own.filter(({ text, said }) => timesSaid([newest.text], text) === 0 || timesSaid(texts, text) <= said));
  }

  /** What the pages before this one sent and the computer does not have, which from now on is the composer's. */
  lacking(read: AdoptSessionResponse | SessionChatPart): readonly SentWords[] {
    const lost = this.before.filter(({ text, said }) => timesHad(read, text) <= said);
    this.before = [];
    this.keep(this.own);
    return lost;
  }

  private keep(own: readonly SentWords[]): void {
    this.own = own;
    this.kept.write([...this.before, ...own]);
  }
}

function wordsOf(msg: WebviewToHost): Omit<SentWords, 'said'> | undefined {
  // Sent again, a message is in the conversation already; a button's is not the person's words.
  if (msg.type !== 'holdPrompt' && msg.type !== 'sendMessageNow' && !(msg.type === 'sendMessage' && msg.typed && !msg.again)) return undefined;
  const files = (msg.attachments ?? []).flatMap((file) => ('kept' in file ? [file.kept] : []));
  if (isBuiltinSlashCommand(msg.text) || (msg.text.trim() === '' && files.length === 0)) return undefined;
  return { text: msg.text, ...(files.length > 0 ? { files } : {}) };
}

const isPersons = (block: DisplayBlock): block is Extract<DisplayBlock, { type: 'message' }> => block.type === 'message' && block.role === 'user';
const textsOf = (blocks: readonly DisplayBlock[]): string[] => blocks.filter(isPersons).map(({ text }) => text);

const textsIn = ({ conversation, held, queue }: Pick<HostState, 'conversation' | 'held' | 'queue'>): string[] =>
  [...textsOf(patchedBlocks(conversation)), ...[...queue, ...held].map(({ text }) => text)];

/** Whole, or as lines of their own: what waits together is sent as one message. */
function timesSaid(texts: readonly string[], words: string): number {
  const said = words.trim();
  return texts.filter((text) => (said === '' ? text.trim() === '' : `\n${text.trim()}\n`.includes(`\n${said}\n`))).length;
}

/** How often the computer has it: in the transcript, in its queue, or in the turn that runs. */
function timesHad(read: AdoptSessionResponse | SessionChatPart, words: string): number {
  const whole = 'part' in read ? read.conversation ?? {} : read.plan;
  const turn = read.plannerTurn;
  const { conversationHistory } = beforeOpenTurn(whole, turn);
  const waiting = (whole.pendingTurns ?? []).filter(({ source }) => source === 'user').map(({ text }) => text);
  // What a turn took waits until it is in the transcript, which is then read only up to that turn: it is one message in either.
  const taken = turn?.transcriptFrom === undefined ? [] : turn.frames.flatMap((frame) => (frame.type === 'planner_turn_started' && frame.prompt !== undefined ? [frame.prompt] : []));
  return timesSaid(textsOf(fromTranscript(conversationHistory, undefined).blocks), words) + Math.max(timesSaid(waiting, words), timesSaid(taken, words));
}
