import { describe, expect, it } from 'vitest';
import { createTask, type RunnerId, type Task, type TaskStatus } from '../../models/Task';
import { heldOf } from '../decisionRecord';
import { PlannerConversation } from '../PlannerConversation';
import { PLAN_BLOCK_MAX_TASKS } from '../planWindow';
import { PromptBlocks, type PlanView } from '../PromptBlocks';

/**
 * What a planner can read out of the plan blocks it was sent, held against the
 * plan itself after every turn of a random session: a reader that keeps what
 * each line says, forgets what a compaction or a restart took, and is wrong
 * the moment a block leaves a change unsaid.
 */

const RUNNERS: RunnerId[] = ['claude-code'];
const OVER: readonly TaskStatus[] = ['completed', 'skipped'];
const over = (task: { status: string }): boolean => (OVER as readonly string[]).includes(task.status);

/** A small seeded generator, so a failing session can be run again. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

interface Belief { title: string; status: string }

/** Fixed wording said whole once per context, and the short form that rests on it. */
const ONCE: readonly [short: RegExp, whole: string][] = [
  [/^Unlisted tasks are as last shown\.$/m, 'Any other task not listed is as last shown'],
  [/tasks are listed\. Not listed: [^\n]*(?<!as an edit names it\.)$/m, 'A task not listed still exists'],
  [/given above, still apply\./, 'No new task starts until your reply ends'],
];

/** The plan as the messages a context holds describe it. */
class Reader {
  known = new Map<string, Belief>();
  told = new Set<string>();

  copy(): Reader {
    const copy = new Reader();
    copy.known = new Map(this.known);
    copy.told = new Set(this.told);
    return copy;
  }

  /** The short forms in `text` that rest on wording this context does not hold. */
  unexplained(text: string): string[] {
    return ONCE.filter(([short, whole]) => short.test(text) && !text.includes(whole) && !this.told.has(whole)).map(([, whole]) => `the context does not hold "${whole}"`);
  }

  read(text: string): void {
    for (const [, whole] of ONCE) if (text.includes(whole)) this.told.add(whole);
    const whole = /<current_plan>\n([\s\S]*?)\n<\/current_plan>/.exec(text);
    if (whole) {
      const listed = this.lines(whole[1]);
      // Without a count of tasks not listed, the list is the whole plan.
      if (!/^\d+ of \d+ tasks are listed/m.test(text)) this.known = new Map();
      for (const [id, belief] of listed) this.known.set(id, belief);
    }
    for (const [, block] of text.matchAll(/<plan_changes>\n([\s\S]*?)\n<\/plan_changes>/g)) {
      for (const [id, belief] of this.lines(block)) this.known.set(id, belief);
      for (const [, id] of block.matchAll(/^removed: #\S+ id=(\S+)/gm)) this.known.delete(id);
    }
    if (/^The plan now has no tasks\./m.test(text)) this.known = new Map();
  }

  private lines(block: string): Map<string, Belief> {
    return new Map([...block.matchAll(/^(?:no longer listed: |added, not listed: |changed, not listed: )?\s*#[\d.]+ id=(\S+) "([^"]*)" \[(\w+)\]/gm)].map(([, id, title, status]) => [id, { title, status }]));
  }
}

class Sessions {
  tasks: Task[];
  compactions = 0;
  blocks: PromptBlocks;
  reader = new Reader();
  private numbered: number;
  private minute = 0;
  private readonly view: () => PlanView | null;

  constructor(readonly pick: (below: number) => number, size: number, open: number) {
    this.numbered = size;
    this.tasks = Array.from({ length: size }, (_, i) => this.make(i + 1, i < size - open ? this.ended() : {}));
    const host = {
      plan: () => ({ tasks: this.tasks }), tasks: () => this.tasks, startWaits: () => [], isExecuting: () => true,
      catalog: () => ({ modes: { 'claude-code': ['build'] }, models: {}, runners: RUNNERS }),
      aiService: () => ({ plannerToolsAttached: () => true }),
    };
    const conversation = new PlannerConversation(host as unknown as ConstructorParameters<typeof PlannerConversation>[0]);
    this.view = () => (conversation as unknown as { planView(): PlanView }).planView();
    this.blocks = this.fresh();
  }

  fresh(): PromptBlocks {
    return new PromptBlocks({ catalog: () => null, plan: this.view, compactions: () => this.compactions, record: () => [], seeded: () => heldOf([]), skills: () => ({ loaded: [], replayed: [], message: [], called: [] }) });
  }

  private make(n: number, more: Partial<Task> = {}): Task {
    return createTask({ id: `t${n}`, order: n, title: `Task ${n}`, prompt: 'p', assignedRunner: 'claude-code', ...more });
  }

  /** Completed, now and then with no time it ended at, as a task the user marks done has none. */
  private ended(): Partial<Task> {
    this.minute++;
    return { status: 'completed', verdict: this.pick(6) === 0 ? undefined : { outcome: 'pass', reason: 'ok', checks: [], decidedAt: new Date(Date.UTC(2026, 0, 1, 0, this.minute)).toISOString() } };
  }

  change(): void {
    const at = this.pick(this.tasks.length || 1);
    const task = this.tasks[at];
    const set = (more: Partial<Task>) => { this.tasks = this.tasks.map((t) => (t === task ? { ...t, ...more } : t)); };
    const open = this.tasks.filter((t) => !over(t));
    const some = open[this.pick(open.length || 1)];
    const setOpen = (more: Partial<Task>) => { this.tasks = this.tasks.map((t) => (t === some ? { ...t, ...more } : t)); };
    switch (this.pick(14)) {
      case 0: case 1: case 2: return setOpen(this.ended());
      case 3: return setOpen({ status: 'in_progress' });
      case 4: return setOpen({ status: 'failed' });
      case 5: return setOpen({ status: 'awaiting_user' });
      case 6: return setOpen({ status: 'skipped' });
      case 7: return task && set({ status: 'pending', verdict: undefined });
      case 8: this.tasks = this.tasks.filter((t) => t !== task); return;
      case 9: case 10: this.tasks = [...this.tasks, this.make(++this.numbered)]; return;
      case 11: this.tasks = [...this.tasks.slice(0, at), this.make(++this.numbered), ...this.tasks.slice(at)]; return;
      case 12: return task && set({ title: `${task.title.split(' v')[0]} v${this.pick(1000)}` });
      default: if (task) this.tasks = [...this.tasks.filter((t) => t !== task), task];
    }
  }

  /** What the reader has wrong, once `text` is all it was just told. */
  wrong(text: string): string[] {
    const { known } = this.reader;
    const ids = new Set(this.tasks.map((t) => t.id));
    const roomy = this.tasks.filter((t) => !over(t)).length <= PLAN_BLOCK_MAX_TASKS;
    const said: string[] = [...known.keys()].filter((id) => !ids.has(id)).map((id) => `${id} was removed, and it still holds it`);
    const unknown = new Map<string, number>();
    for (const task of this.tasks) {
      const held = known.get(task.id);
      if (held && (held.status !== task.status || held.title !== task.title)) said.push(`${task.id} is "${task.title}" [${task.status}], and it holds "${held.title}" [${held.status}]`);
      if (!held && roomy && !over(task)) said.push(`${task.id} [${task.status}] is unfinished, and it never heard of it`);
      if (!held) unknown.set(task.status, (unknown.get(task.status) ?? 0) + 1);
    }
    if (unknown.size > 0 && !text.includes(`of ${this.tasks.length} tasks are listed. Not listed: `)) said.push('it is not told that there are tasks it does not know');
    return said;
  }
}

describe('a planner\'s picture of the plan', () => {
  it.each([
    { size: 5, open: 5, sessions: 20 },
    { size: 60, open: 20, sessions: 20 },
    { size: 90, open: 75, sessions: 15 },
    { size: 800, open: 20, sessions: 4 },
  ])('is the plan itself after every turn of random sessions that start with $size tasks, $open of them open', ({ size, open, sessions }) => {
    for (let seed = 1; seed <= sessions; seed++) {
      const pick = seeded(seed * 1000 + size);
      const session = new Sessions(pick, size, open);
      /** Hold what the planner was just told against the plan, then let it read it. */
      const tell = (text: string, where: string, holds = session.wrong.bind(session)) => {
        const unexplained = session.reader.unexplained(text);
        session.reader.read(text);
        expect([...unexplained, ...holds(text)], `session ${seed}, ${where}, told:\n${text}`).toEqual([]);
      };
      for (let turn = 1; turn <= 40; turn++) {
        for (let n = pick(turn % 10 === 0 ? 40 : 4); n > 0; n--) session.change();
        const said = session.blocks.next();
        const text = said.blocks.join('\n');
        const before = session.reader.copy();
        tell(text, `turn ${turn}`);
        const fate = pick(12);
        if (fate === 0) {
          // Stopped, before the model read the message or after.
          if (pick(2) === 0) session.reader = before;
          continue;
        }
        if (fate === 1) {
          // The history before this turn is compacted away while the turn is open.
          for (let n = pick(3); n > 0; n--) session.change();
          const restated = session.blocks.restate({ landed: true, rounds: true });
          session.reader = new Reader();
          session.reader.read(text);
          tell(restated?.blocks.join('\n') ?? '', `turn ${turn}, restated`, (again) => session.wrong(again || text));
          restated?.sent();
        }
        said.heard();
        if (fate === 2) session.compactions++;
        if (fate === 3) session.blocks = session.fresh();
        if (fate === 2 || fate === 3) session.reader = new Reader();
      }
    }
  });
});
