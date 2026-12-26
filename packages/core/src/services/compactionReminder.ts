import type { RetryNote, Task, TaskSkillSnapshot } from '../models/Task';
import { joinPromptParts, type PromptPart } from '../models/PromptPart';
import { TASK_COMPLETE_TOOL } from './mcp/tools';
import { LOOP_VERDICT_REMINDER, renderRetryNote } from './promptAugment';

/** The task `read` answers with this attempt's own job and limits, for a runner that no longer holds them. */
export const BRIEF_REF = 'brief';

/** What later messages may add to a reminder: the newest whole ones that fit, since a later instruction outranks an earlier one. */
const TOLD_MAX_CHARS = 6_000;

/** How many refused requests a reminder names, the newest distinct reasons, and how much of each. */
const DENIALS_MAX = 5;
const DENIAL_NOTE_MAX_CHARS = 600;
const DENIAL_SUBJECT_MAX_CHARS = 200;

/** A request of the runner's a person or the planner refused, saying why. */
export interface Denial {
  readonly refused: string;
  readonly note: string;
}

/** The attempt's job in hand, which only a fresh attempt's is its brief. */
export type JobInHand =
  | { readonly kind: 'brief' }
  /** `message` is its whole first turn; `earlier` is what the session was told before it, which it may have forgotten with the rest. */
  | { readonly kind: 'continued'; readonly message: string; readonly earlier: readonly string[] }
  | { readonly kind: 'repair'; readonly prompt: string };

/** What binds an attempt, kept as it was told at its start (ADR-0018 C3). */
export interface AttemptBinding {
  readonly title: string;
  readonly job: JobInHand;
  /** The task's brief with the paths of its files; a repair, which does not do the task, is told none. */
  readonly brief: string;
  readonly retryNote?: RetryNote;
  /** What its first message said of the attempts before it: an ops task's effects, work carried over, a check's round. */
  readonly situation: readonly string[];
  /** Its status is its loop's verdict (ADR-0045 L2). */
  readonly check: boolean;
  /** Its work lands as a commit (ADR-0047). */
  readonly lands: boolean;
  /** The rules its runner's instructions carry, or its first message where it takes none (C2). */
  readonly rules: string;
  readonly skills: readonly Pick<TaskSkillSnapshot, 'name' | 'path'>[];
  /** The path labels of the tasks whose handoffs its first message carried. */
  readonly priorTasks: readonly string[];
  readonly pinned: boolean;
}

export function bindingOf(task: Task, opts: Omit<AttemptBinding, 'title' | 'retryNote' | 'check'>): AttemptBinding {
  const repair = opts.job.kind === 'repair';
  return {
    ...opts,
    title: task.title,
    check: !repair && task.type === 'ai' && task.loop !== undefined,
    ...(!repair && task.retryNote ? { retryNote: task.retryNote } : {}),
  };
}

function jobText({ title, job, brief }: AttemptBinding): string {
  switch (job.kind) {
    case 'brief':
      return `## Your task: ${title}\n\n${brief}`;
    case 'continued':
      return `## Your job now\n\nYou are continuing the task "${title}", and this is what you were asked:\n\n${job.message}${job.earlier.length ? `\n\n### What you were told in this session before that, oldest first\n\n${newest(job.earlier)}` : ''}\n\n### The task's brief, whose limits still hold\n\n${brief}`;
    case 'repair':
      return `## Your job now\n\nYou are resolving a conflict in the work of the task "${title}", not doing that task:\n\n${job.prompt}`;
  }
}

function newest(told: readonly string[]): string {
  const kept: string[] = [];
  let left = TOLD_MAX_CHARS;
  for (const message of [...told].reverse()) {
    // The newest is never cut away whole: it is what the runner was last asked.
    if (kept.length > 0 && message.length > left) break;
    kept.unshift(message);
    left -= message.length;
  }
  const dropped = told.length - kept.length;
  const note = dropped > 0 ? `\n\n(${dropped} older ${dropped === 1 ? 'message is' : 'messages are'} not repeated here.)` : '';
  return `${kept.map((message) => `- ${message.replace(/\n/g, '\n  ')}`).join('\n')}${note}`;
}

function toldText(told: readonly string[]): string {
  return told.length ? `## Messages you were sent since, oldest first; a later one outranks what is above\n\n${newest(told)}` : '';
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Why a request was refused is a rule for the rest of the task, though the runner read it as that call's result. */
function deniedText(denied: readonly Denial[]): string {
  // The newest of each reason, so one said twice is said once.
  const latest = [...denied].reverse().filter((denial, i, all) => all.findIndex(({ note }) => note === denial.note) === i);
  if (!latest.length) return '';
  const lines = latest.slice(0, DENIALS_MAX).map(({ refused, note }) =>
    `- Refused \`${cut(refused.replace(/\s+/g, ' '), DENIAL_SUBJECT_MAX_CHARS)}\`: ${cut(note, DENIAL_NOTE_MAX_CHARS).replace(/\n/g, '\n  ')}`);
  const dropped = latest.length - lines.length;
  return `## Requests of yours that were denied, newest first, with what you were told\n\nWhat each says still holds.\n\n${lines.join('\n')}${dropped > 0 ? `\n\n(${dropped} older ${dropped === 1 ? 'one is' : 'ones are'} not repeated here.)` : ''}`;
}

/** What has happened in the session since its first message, and what the runner it is said to holds already. */
export interface Since {
  readonly withRules: boolean;
  /** Oldest first. */
  readonly denied?: readonly Denial[];
}

/** Named with where each is read again, since a body or a handoff repeated here would fill the context just freed. */
function readAgainText({ skills, priorTasks, pinned }: AttemptBinding): string {
  const lines = [
    ...(skills.length ? [`- the skills you follow: ${skills.map(({ name, path }) => `${name} (\`${path}\`)`).join(', ')}`] : []),
    ...(priorTasks.length ? [`- what earlier tasks handed you: \`read\` with task ${priorTasks.map((label) => `"#${label}"`).join(', ')}`] : []),
    ...(pinned ? ['- the board\'s pins: `read` with task "board"'] : []),
  ];
  return lines.length ? `Read again what you no longer hold and need:\n${lines.join('\n')}` : '';
}

function closing({ check, lands, job }: AttemptBinding): string {
  if (check) return `${LOOP_VERDICT_REMINDER} Go on from where you were, and call \`${TASK_COMPLETE_TOOL}\` once your check is finished.`;
  const beyond = 'Work beyond it belongs to other tasks: leave it, and name it in your handoff. Leave content you were not asked about as it is; if you removed any, say so in your handoff.';
  const done = job.kind === 'brief' ? 'what the brief asks' : 'the job above';
  return `Go on from where you were. If ${done} is done, ${lands ? 'commit and call' : 'call'} \`${TASK_COMPLETE_TOOL}\` now. ${beyond}`;
}

/**
 * Everything that binds an attempt, said once (ADR-0018 C3): its job in hand,
 * its brief, its retry's note, what it was told since and why requests of its
 * were denied, where to read the rest again, and how it ends. `withRules` adds
 * the standing rules, for a runner whose instructions do not hold them.
 */
export function composeBinding(binding: AttemptBinding, told: readonly string[], opts: Since): string {
  return [
    jobText(binding),
    ...binding.situation,
    binding.retryNote ? renderRetryNote(binding.retryNote) : '',
    toldText(told),
    deniedText(opts.denied ?? []),
    opts.withRules ? binding.rules : '',
    readAgainText(binding),
    closing(binding),
  ].filter(Boolean).join('\n\n');
}

/** {@link composeBinding} as a runner is told it after it compacted its own context. */
export function composeCompactionReminder(binding: AttemptBinding, told: readonly string[], opts: Since): string {
  return `(Ordewell) Your context was just compacted, and a summary can lose what binds you. This is it again, word for word; where the summary differs, this holds.\n\n${composeBinding(binding, told, opts)}`;
}

/** The parts of a first message that hold for the whole attempt, whatever it is asked: its runner's instructions carry them where it takes any (C2). */
const STANDING: ReadonlySet<PromptPart['kind']> = new Set<PromptPart['kind']>(['unattended', 'readOnly', 'installs', 'snapshots', 'landingBeside', 'checkpoint']);

/**
 * What a first message said of the attempts before this one, for its
 * {@link AttemptBinding.situation}: whole, but for a check's later round, whose
 * instruction stands for the findings and fixes it was about, read again from `self`.
 */
export function situationOf(parts: readonly PromptPart[], self: string): string[] {
  return parts.flatMap((part) => {
    if (part.kind === 'previousAttempt' || part.kind === 'carriedOver') return [part.text];
    if (part.kind !== 'sinceLastRound') return [];
    return [`${part.text.slice(part.text.lastIndexOf('\n') + 1)} Your previous findings: \`read\` with task "#${self}".`];
  });
}

/** The first message without its standing parts. A brief that opens with a slash would be run as a command once nothing stands before it. */
export function withoutStanding(parts: readonly PromptPart[]): string {
  const text = joinPromptParts(parts.filter((part) => !isStanding(part)));
  return text.startsWith('/') ? `## Your task\n\n${text}` : text;
}

export function isStanding(part: PromptPart): boolean {
  return STANDING.has(part.kind);
}
