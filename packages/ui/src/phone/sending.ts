import type { AdoptSessionResponse, Attachment, DisplayBlock, SessionChatPart } from '@ordewell/core';
import { beforeOpenTurn, fromTranscript, glued } from '@ordewell/core/plan-utils';
import type { HostState } from '../chat/hostState';
import { patchedBlocks } from '../shared/conversationPatch';
import { isBuiltinSlashCommand } from '../shared/slashCommands';
import type { WebviewToHost } from '../shared/protocol';

/** A message on its way to the computer. */
export interface SentWords {
  text: string;
  files?: readonly Attachment[];
  /** How often the person had said the same before it, as far back as `from`: one more says that it arrived. */
  said: number;
  /** The moment (ISO, the computer's clock) the screen it was sent from went back to; absent when that was all of the conversation. */
  from?: string;
  /** There was no way to the computer from then on, so it cannot have arrived, whatever was said there meanwhile. */
  away?: true;
}

/** Where they are kept for the session's next page (drafts.ts). */
export interface KeptSends {
  read(): readonly SentWords[];
  write(sends: readonly SentWords[]): void;
}

/** What the computer answers one that asks for the chat. */
export type ChatRead = AdoptSessionResponse | SessionChatPart;

/** The chat as a message is sent from it. */
export interface SentFrom {
  /** What the page keeps of the screen (`remember`), if there is a whole chat on it. */
  memory: string | undefined;
  connected: boolean;
}

interface Own {
  words: SentWords;
  /** `said`, but of all this page shows, older messages it read since included. */
  shown: number;
}

/** Words that left the hold or the way to the computer, and their files. */
type Returned = { text: string; attachments?: readonly Attachment[] };

/**
 * The messages that left the composer and are not known to have arrived. The
 * page may end before the answer comes, and the page after it has to find out
 * from the computer: it sends nothing by itself.
 */
export class Sending {
  /** Of the pages before this one. */
  private before: readonly SentWords[];
  private own: readonly Own[] = [];
  private underWay = 0;
  /** What was last put back in the composer, as far as this has seen. */
  private unsent: HostState['unsent'] = null;
  /** What {@link lacking} is about to put back: none of it is this page's. */
  private giving: string | undefined;

  constructor(private readonly kept: KeptSends) {
    this.before = kept.read();
  }

  get asks(): boolean {
    return this.before.length > 0;
  }

  /** Keeps the words of `msg`, if it has any. Returns what to call once the host is done with it. */
  start(msg: WebviewToHost, state: HostState, sentFrom: () => SentFrom, now: () => HostState): () => void {
    this.unsent = state.unsent;
    const sent = wordsOf(msg);
    if (!sent) return () => undefined;
    const { memory, connected } = sentFrom();
    const screen = memory === undefined ? undefined : screenIn(memory);
    const shown = timesSaid(textsIn(state), sent.text);
    const said = screen ? timesSaid([...screen.texts, ...waitingIn(state)], sent.text) : shown;
    const own: Own = { words: { ...sent, said, ...(screen?.from === undefined ? {} : { from: screen.from }), ...(connected ? {} : { away: true }) }, shown };
    this.keep([...this.own, own]);
    this.underWay += 1;
    return () => {
      this.underWay -= 1;
      // Answered, or back in the composer; one the chat holds until the turn before it ends is neither yet.
      const held = now().held.map(({ text }) => text);
      this.keep(this.own.filter((one) => held.includes(one.words.text) || (one !== own && this.underWay > 0)));
    };
  }

  /**
   * What the page shows of them. The turn that answers a message says that it
   * arrived, long before the turn is over, and so does the computer's queue;
   * one put back in the composer is a draft again, whoever else is under way.
   */
  heard({ conversation, held, queue, unsent }: HostState): void {
    const back = unsent === this.unsent ? null : unsent;
    this.unsent = unsent;
    if (back && back.text === this.giving) this.giving = undefined;
    else if (back) this.letGo(back);
    if (this.own.length === 0) return;
    const texts = textsIn({ conversation, held, queue });
    const newest = patchedBlocks(conversation).reverse().find(isPersons);
    const begun = newest?.turnId === undefined ? [] : [newest.text];
    const queued = queue.filter(({ own }) => own).map(({ text }) => text);
    this.keep(this.own.filter(({ words: { text }, shown }, at) => {
      if (timesSaid(texts, text) <= shown) return true;
      // Of two that say the same, the one behind is the one that waits.
      const last = !this.own.slice(at + 1).some(({ words }) => words.text === text);
      return timesSaid(begun, text) === 0 && !(last && timesSaid(queued, text) > 0);
    }));
  }

  /** They are the composer's again, or the person let go of them: no later page is to bring them back. */
  letGo({ text, attachments = [] }: Returned): void {
    if (this.own.length === 0) return;
    let rest = `\n${text}\n`;
    const gone = new Set<Own>();
    // The newest of equal ones waited, and a line of a longer message is not a message of its own.
    for (const one of [...this.own].reverse().sort((a, b) => b.words.text.length - a.words.text.length)) {
      const line = `\n${one.words.text.trim()}\n`;
      if (one.words.text.trim() === '') {
        if (one.words.files?.some(({ id }) => attachments.some((file) => file.id === id))) gone.add(one);
      } else if (rest.includes(line)) {
        rest = rest.replace(line, '\n');
        gone.add(one);
      }
    }
    this.keep(this.own.filter((one) => !gone.has(one)));
  }

  /** There is a way to the computer again: what still waits here may go after all. */
  connected(): void {
    if (this.own.some(({ words }) => words.away)) this.keep(this.own.map(({ words: { away: _away, ...words }, shown }) => ({ words, shown })));
  }

  /**
   * The moment before which more of the conversation is to be read to tell
   * whether what the pages before this one sent is there; undefined once
   * `reads`, the newest part and then older pages, say so.
   */
  readsOn(reads: readonly ChatRead[]): string | undefined {
    const last = reads.at(-1);
    const earlier = last && 'part' in last ? last.earlier : undefined;
    if (earlier === undefined) return undefined;
    return this.before.some((one) => isLacking(reads, one) && !one.away && (one.from === undefined || one.from < earlier)) ? earlier : undefined;
  }

  /** What the pages before this one sent and the computer does not have, which from now on is the composer's. */
  lacking(reads: readonly ChatRead[]): readonly SentWords[] {
    const lost = this.before.filter((one) => isLacking(reads, one));
    this.before = [];
    this.keep(this.own);
    this.giving = lost.length > 0 ? textOf(lost) : undefined;
    return lost;
  }

  private keep(own: readonly Own[]): void {
    this.own = own;
    this.kept.write([...this.before, ...own.map(({ words }) => words)]);
  }
}

/** Several, as the one text the composer is given. */
export const textOf = (sends: readonly SentWords[]): string => glued(sends.map(({ text }) => text).filter(Boolean));

function wordsOf(msg: WebviewToHost): Pick<SentWords, 'text' | 'files'> | undefined {
  // Sent again, a message is in the conversation already; a button's is not the person's words.
  if (msg.type !== 'holdPrompt' && msg.type !== 'sendMessageNow' && !(msg.type === 'sendMessage' && msg.typed && !msg.again)) return undefined;
  const files = (msg.attachments ?? []).flatMap((file) => ('kept' in file ? [file.kept] : []));
  if (isBuiltinSlashCommand(msg.text) || (msg.text.trim() === '' && files.length === 0)) return undefined;
  return { text: msg.text, ...(files.length > 0 ? { files } : {}) };
}

const isPersons = (block: DisplayBlock): block is Extract<DisplayBlock, { type: 'message' }> => block.type === 'message' && block.role === 'user';
const textsOf = (blocks: readonly DisplayBlock[]): string[] => blocks.filter(isPersons).map(({ text }) => text);

const waitingIn = ({ held, queue }: Pick<HostState, 'held' | 'queue'>): string[] => [...queue, ...held].map(({ text }) => text);
const textsIn = ({ conversation, ...waiting }: Pick<HostState, 'conversation' | 'held' | 'queue'>): string[] => [...textsOf(patchedBlocks(conversation)), ...waitingIn(waiting)];

/** What the person said on the screen a page remembers, and how far back that goes (SessionParts.ts). */
function screenIn(memory: string): { texts: string[]; from?: string } {
  const { view, chat } = JSON.parse(memory) as { view: { blocks: readonly DisplayBlock[] }; chat: { earlier?: string } };
  return { texts: textsOf(view.blocks), ...(chat.earlier === undefined ? {} : { from: chat.earlier }) };
}

/** Whole, or as lines of their own: what waits together is sent as one message. */
function timesSaid(texts: readonly string[], words: string): number {
  const said = words.trim();
  return texts.filter((text) => (said === '' ? text.trim() === '' : `\n${text.trim()}\n`.includes(`\n${said}\n`))).length;
}

const isLacking = (reads: readonly ChatRead[], { text, said, from, away }: SentWords): boolean => away === true || timesHad(reads, text, from) <= said;

/** How often the computer has it since `from`: in the transcript, in its queue, or in the turn that runs. */
function timesHad([newest, ...older]: readonly ChatRead[], words: string, from = ''): number {
  if (!newest) return 0;
  const conversationOf = (read: ChatRead) => ('part' in read ? read.conversation ?? {} : read.plan);
  const whole = conversationOf(newest);
  const turn = newest.plannerTurn;
  const landed = [beforeOpenTurn(whole, turn), ...older.map(conversationOf)].flatMap(({ conversationHistory = [] }) => conversationHistory.filter(({ timestamp }) => timestamp >= from));
  const frames = turn?.frames ?? [];
  // A part leaves out what the turn that runs wrote, its own message too once it changed the plan: only its frames tell that.
  const written = frames.flatMap((frame) => (frame.type === 'transcript_written' ? frame.entries : []));
  const inTranscript = timesSaid(textsOf(fromTranscript([...landed, ...written], undefined).blocks), words);
  const inWritten = timesSaid(textsOf(fromTranscript(written, undefined).blocks), words);
  const waiting = timesSaid((whole.pendingTurns ?? []).filter(({ source }) => source === 'user').map(({ text }) => text), words);
  const taken = timesSaid(frames.flatMap((frame) => (frame.type === 'planner_turn_started' && frame.prompt !== undefined ? [frame.prompt] : [])), words);
  // What a turn took waits until it is written: it is one message in either.
  return inTranscript + Math.max(waiting, taken - inWritten);
}
