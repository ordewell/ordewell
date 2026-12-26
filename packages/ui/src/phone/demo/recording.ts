import type {
  ChildPlanEntry, Escalation, HandoffDigest, IsolationPreviewResponse, ModelsResponse, RunnersResponse, RunTaskStatus, RunView, SerializedConversationMessage, SessionMessage, SettingsResponse, SkillsResponse,
  SurfacePlan, SurfaceTask, TaskLogEvent,
} from '@ordewell/core';
import { RUN_SETTINGS_DEFAULTS, runnerToolSubject } from '@ordewell/core/plan-utils';

/**
 * What the iPhone app's demo plays, in place of a computer: the answers of a
 * daemon and what changes them, in the daemon's own types, so a change to
 * those is a type error here. The app ships it as a file
 * (`ios/OrdewellKit/.../Resources/demo-recording.json`), which this package's
 * test keeps equal to it and plays to the end in the real page. The player is
 * `DemoComputer.swift`.
 *
 * In any string `{-90}` alone is the moment so many minutes from the start,
 * and `{now}`, `{goal}` and `{note}` are when it is said, what the person asked
 * for and what they answered.
 */
export interface DemoRecording {
  v: 2;
  /** What the app calls the computer. */
  computer: string;
  /** The folders a new session may start in, the last used first. */
  projects: string[];
  settings: SettingsResponse;
  runners: RunnersResponse;
  /** What never changes, by method and path. */
  fixed: Record<string, ModelsResponse | SkillsResponse | IsolationPreviewResponse>;
  sessions: DemoSession[];
  /** What a new session becomes, whatever its goal: its id and folder are the app's to fill in. */
  started: DemoSession;
  /** What answers a person's own words, and what is asked of it that a recording cannot do. */
  words: { chat: string; subplanner: string; task: string; compact: string; cannot: string; cannotBy: Record<string, string> };
}

/** A task of the plan and of its run at once: both are drawn from it. */
export type DemoTask = SurfaceTask & RunTaskStatus;

export interface DemoPlan {
  tasks: DemoTask[];
  said: SerializedConversationMessage[];
}

export interface DemoChild extends DemoPlan {
  entry: ChildPlanEntry;
}

export interface DemoFile { path: string; added: number; removed: number; patch: string }

export interface DemoSession extends DemoPlan {
  id: string;
  workspace: string;
  goal: string;
  /** When it last changed, in minutes from the start. */
  at: number;
  plan: Pick<SurfacePlan, 'status' | 'runners' | 'generatedAt' | 'lastUpdated'>;
  run: Omit<RunView, 'tasks' | 'escalations'>;
  asks: Escalation[];
  children: DemoChild[];
  /** By the task's id, or `child/task` for a subplanner's: its log, all one attempt. */
  logs: Record<string, TaskLogEvent[]>;
  /** By the same: what it changed. */
  changes: Record<string, DemoFile[]>;
  /** What happens once it is open, one after the other. */
  cues: DemoCue[];
}

/** Fields of a task as they are from then on; null takes one away. */
export type DemoChange = { [Field in keyof DemoTask]?: DemoTask[Field] | null };

export interface DemoCue {
  /** Seconds after the one before, or after what it waited for. */
  after: number;
  /** Waits until that is answered, by its escalation's id, or until the person taps Run (`run`). */
  once?: string;
  /** Passed over unless `once` was answered with this. */
  if?: string;
  /** Fields of the plan and the run that are other from here on; `plan.tasks` is a whole new plan. */
  plan?: Partial<DemoSession['plan']> & { tasks?: DemoTask[] };
  run?: Partial<DemoSession['run']>;
  /** By the same names as `logs`: what of a task is other from here on. */
  tasks?: Record<string, DemoChange>;
  /** By its session id. */
  children?: Record<string, Partial<ChildPlanEntry>>;
  asks?: Escalation;
  logs?: Record<string, TaskLogEvent[]>;
  /** The planner's words: `about` is the news it was told, `to` what the person asked, and `child` the subplanner that says it instead. */
  says?: { text: string; about?: string; to?: string; child?: string };
  /** What the socket tells beside what follows from the above. */
  tells?: SessionMessage[];
}

const RUNNERS = {
  claude: { id: 'claude-code', name: 'Claude Code', model: { modelId: 'opus', modelLabel: 'Opus' } },
  codex: { id: 'codex', name: 'Codex', model: { modelId: 'gpt-5.5', modelLabel: 'GPT-5.5' } },
  opencode: { id: 'opencode', name: 'OpenCode', model: { modelId: 'kimi-k2.6', modelLabel: 'Kimi K2.6' } },
} as const;

const at = (minutes: number): string => `{${minutes}}`;
const NOW = '{now}';

const passed = (decidedAt: string): NonNullable<SurfaceTask['verdict']> => ({
  outcome: 'pass', reason: 'It reported that its work is done.', decidedAt, reported: 'done',
  checks: [{ name: 'task_complete', passed: true, skipped: false, detail: '' }],
});

const handoff = (summary: string, more: Partial<HandoffDigest> = {}): HandoffDigest => ({ summary, findings: [], findingCount: more.findings?.length ?? 0, attempt: 1, ...more });

function task(id: string, order: number, title: string, runner: keyof typeof RUNNERS, prompt: string, extra: Partial<DemoTask> = {}): DemoTask {
  return {
    id, order, title, description: title, type: 'ai', status: 'pending', dependencies: [], subtasks: [], prompt,
    assignedRunner: RUNNERS[runner].id, assignedModel: { ...RUNNERS[runner].model }, taskMode: 'auto', ...extra,
  };
}

const done = (summary: string, more?: Partial<HandoffDigest>, when: string = NOW): Partial<DemoTask> => ({ status: 'completed', attempted: true, verdict: passed(when), handoff: handoff(summary, more) });
const RUNS: Partial<DemoTask> = { status: 'in_progress', attempted: true };

const begins = (message: string, startedAt: string = NOW): TaskLogEvent => ({ type: 'turn_start', message, startedAt });
const writes = (text: string): TaskLogEvent => ({ type: 'text', text });
const runs = (id: string, command: string, output: string): TaskLogEvent[] => [
  { type: 'tool_call', id, name: 'Bash', args: JSON.stringify({ command }) }, { type: 'tool_result', id, output, success: true },
];
const edits = (id: string, file: string): TaskLogEvent[] => [
  { type: 'tool_call', id, name: 'Edit', args: JSON.stringify({ file_path: file }) }, { type: 'tool_result', id, output: `${file} updated`, success: true },
];
const ENDS: TaskLogEvent = { type: 'turn_end', reason: 'completed' };

const says = (content: string, minute: number): SerializedConversationMessage => ({ role: 'assistant', content, timestamp: at(minute) });
const asked = (content: string, minute: number): SerializedConversationMessage => ({ role: 'user', content, timestamp: at(minute) });
const news = (content: string, minute: number): SerializedConversationMessage => ({ role: 'user', kind: 'wake_up', content, timestamp: at(minute) });

const ACTIVE: RunView['activity'] = { starting: false, running: true, scheduled: true, resumable: false, advancesOnItsOwn: true };
const IDLE: RunView['activity'] = { starting: false, running: false, scheduled: false, resumable: false, advancesOnItsOwn: false };
const EMPTY = { runMerge: null, handoff: null, mergeResult: null } as const;

const started = ({ id, order, title, assignedRunner }: DemoTask): SessionMessage => ({ type: 'task_started', taskId: id, order, title, runner: assignedRunner });

/** A patch of one hunk, from its lines. */
function patch(path: string, lines: string, from = 1): DemoFile {
  const body = lines.replace(/^\n/, '').replace(/\n$/, '').split('\n');
  const count = (mark: string): number => body.filter((line) => line.startsWith(mark)).length;
  const added = count('+');
  const removed = count('-');
  const same = body.length - added - removed;
  return { path, added, removed, patch: `diff --git a/${path} b/${path}\n@@ -${same + removed === 0 ? 0 : from},${same + removed} +${from},${same + added} @@\n${body.join('\n')}\n` };
}

const RECIPES = '/demo/recipe-box';
const TRAILS = '/demo/trail-map';

/** The session to look at: under way as it is opened, with a question and a command to answer. */
function recipes(): DemoSession {
  const list = 'demo-shopping-list';
  const read = task('r1', 1, 'Read how recipes are loaded today', 'claude', 'Find every place the app loads a recipe, and say what would have to change to read one with no connection. Change nothing.', done('Recipes are loaded in one place, src/recipes/load.ts, and every page goes through it. Pictures come from there too, so nothing else has to change.', {}, at(-42)));
  const store = task('r2', 2, 'Keep saved recipes in a local store', 'codex', 'Add a small store for saved recipes, with its tests. It keeps the recipe, its pictures and the time it was saved.', {
    dependencies: ['r1'], ...done('Saved recipes are kept by src/saved/store.ts. It has save, remove and list, and 9 tests.', {
      commit: { subject: 'Keep saved recipes in a local store' }, change: { files: 2, added: 39, removed: 0, binary: 0 },
      findings: [{ id: 'F1', severity: 'info', title: 'Pictures take the most room', detail: 'A recipe with six pictures takes about 2 MB, so the page that lists them should show how much is used.' }],
    }, at(-20)),
  });
  const button = task('r3', 3, 'Add a Save button to the recipe page', 'opencode', 'Put a Save button on the recipe page. It says Saved once the recipe is in the store, and takes it out again on a second tap.', { dependencies: ['r2'], ...RUNS });
  const shopping = task('r4', 4, 'Rework the shopping list', 'claude', '', { type: 'delegated', goal: 'Let the shopping list add up what several recipes need.', dependencies: ['r1'], prompt: undefined, ...RUNS });
  const offline = task('r5', 5, 'Show saved recipes without a connection', 'claude', 'With no connection, open a saved recipe from the store, pictures included.', { dependencies: ['r2', 'r3'] });
  const tidy = task('r6', 6, 'Clear out old copies', 'codex', 'Remove what the store no longer needs, and show how much room saved recipes take.', { dependencies: ['r5'] });
  const check = task('r7', 7, 'Try it all in a browser', 'opencode', 'Save a recipe, turn the connection off, open it, and take it out again. Say what you saw.', { dependencies: ['r4', 'r5', 'r6'] });
  const help = task('r8', 8, 'Write the help page', 'claude', 'Explain in a few lines how to save a recipe and read it without a connection.', { dependencies: ['r5'] });

  const child: DemoChild = {
    entry: { sessionId: list, node: 'root/1', parent: 'demo-recipes', taskId: 'r4', title: shopping.title, depth: 1, state: 'parked' },
    said: [asked('Let the shopping list add up what several recipes need.', -30), says('Three tasks: read units out of the ingredients, add up the same ones, then show each with the recipes that need it.', -29)],
    tasks: [
      task('s1', 1, 'Read amounts and units', 'codex', 'Read "200 g flour" and "2 eggs" into an amount, a unit and a name.', done('Amounts, units and names are read by src/list/parse.ts. What it cannot read stays as it was written.', {}, at(-12))),
      task('s2', 2, 'Add up the same ingredients', 'claude', 'Add up ingredients with the same name, across recipes and units.', { dependencies: ['s1'], ...RUNS }),
      task('s3', 3, 'Show what each line is for', 'opencode', 'Under each line, name the recipes that need it.', { dependencies: ['s2'] }),
    ],
  };

  const question: Escalation = {
    id: 'input:r5:1', kind: 'input', task: { id: 'r5', ref: '#5', title: offline.title }, attempt: 1, reason: 'Waiting for your input.',
    question: { ask: 'A saved recipe has changed on the site since. With a connection, should I show the new one, or keep the saved one and say that there is a newer one?' },
    options: [{ id: 'reply', label: 'Reply', note: 'required' }],
    guide: { why: 'It waits for your reply.', brief: true, recommended: { option: 'reply', reason: 'It cannot go on without your answer.' }, effects: { reply: 'Sends your message, and the task goes on.' }, afterwards: { byItself: true, text: 'The run then carries on by itself.' } },
  };
  const command = 'npm run clear-cache -- --older-than 30d';
  const permission: Escalation = {
    id: 'approval:r6:1:a1', kind: 'approval', task: { id: 'r6', ref: '#6', title: tidy.title }, attempt: 1, approval: 'a1', reason: `Its runner asks: ${runnerToolSubject('Bash', JSON.stringify({ command }))}`,
    options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny', note: 'optional' }],
    guide: { why: 'Its runner asks for your permission.', brief: true, recommended: { option: null, reason: 'Only you can tell whether it is safe.' }, effects: { allow: 'Lets its runner do this once.', deny: 'Refuses it, and the task goes on without it.' }, afterwards: { byItself: true, text: 'The run then carries on by itself.' } },
  };
  const all = [read, store, button, shopping, offline, tidy, check, help];
  const landed = [store, button, shopping, offline, tidy, help].map(({ id, order, title }) => ({ taskId: id, order, title }));
  const merge = { repos: [{ path: '.', integrationBranch: 'ordewell/demo/integration', baseRef: '4f1c2ab', baseBranch: 'main', landed }], landed };

  return {
    id: 'demo-recipes', workspace: RECIPES, goal: 'Let people save recipes and read them without a connection', at: -1,
    plan: { status: 'running', runners: Object.values(RUNNERS).map(({ id }) => id), generatedAt: at(-45), lastUpdated: at(-1) },
    run: { ...EMPTY, activity: ACTIVE }, asks: [], tasks: all, children: [child],
    said: [
      asked('Let people save recipes and read them without a connection', -60),
      says('Two things to settle first. Should a saved recipe keep its pictures? And does this need an account, or is it kept on the device alone?', -59),
      asked('With pictures, and on the device alone. No accounts.', -58),
      says('Good, that keeps it small. I read the project: recipes are loaded in one place, so saving can sit right behind it.', -57),
      asked('Can the shopping list add up what several recipes need while we are at it?', -50),
      says('Yes. It is a piece of its own, so I give it to a subplanner with its own small plan. It does not hold up the rest.', -49),
      asked('Great. Show me the plan.', -47),
      says('Eight tasks:\n\n1. Read how recipes are loaded today\n2. Keep saved recipes in a local store\n3. Add a Save button to the recipe page\n4. Rework the shopping list, with a subplanner\n5. Show saved recipes without a connection\n6. Clear out old copies\n7. Try it all in a browser\n8. Write the help page', -45),
      asked('Looks right. Go.', -44),
      news('#1 Read how recipes are loaded today is done.', -42),
      says('Everything goes through `src/recipes/load.ts`, as I hoped. The store and the shopping list start now.', -41),
      news('#2 Keep saved recipes in a local store is done.', -20),
      says('The store is in, with its tests. The Save button is being added now.', -19),
    ],
    logs: {
      r1: [begins(read.prompt!, at(-44)), ...runs('r1a', 'grep -rn "loadRecipe" src', 'src/recipes/load.ts:12\nsrc/pages/recipe.tsx:8\nsrc/pages/home.tsx:21'), writes('Every page asks `loadRecipe`, and nothing else reads a recipe. A store can stand right behind it.'), ENDS],
      r2: [begins(store.prompt!, at(-41)), ...edits('r2a', 'src/saved/store.ts'), ...edits('r2b', 'src/saved/store.test.ts'), ...runs('r2c', 'npm test -- src/saved', 'Test Files  1 passed (1)\n     Tests  9 passed (9)'), writes('The store keeps each recipe with its pictures, and lists them newest first. 9 tests pass.'), ENDS],
      r3: [begins(button.prompt!, at(-19)), writes('The recipe page has room beside the title. I put the button there, with the word and not only a picture.'), ...edits('r3a', 'src/pages/recipe.tsx')],
      [`${list}/s1`]: [begins('Read "200 g flour" and "2 eggs" into an amount, a unit and a name.', at(-28)), ...edits('s1a', 'src/list/parse.ts'), ...runs('s1b', 'npm test -- src/list', 'Test Files  1 passed (1)\n     Tests  14 passed (14)'), writes('What it cannot read stays as it was written, so nothing is lost from a list.'), ENDS],
      [`${list}/s2`]: [begins('Add up ingredients with the same name, across recipes and units.', at(-11)), writes('Grams and kilograms add up. Cups and grams do not, so those stay on two lines.'), ...edits('s2a', 'src/list/total.ts')],
    },
    changes: {
      r2: [
        patch('src/saved/store.ts', `
+import { openStore } from '../lib/openStore';
+import type { Recipe } from '../recipes/load';
+
+/** A recipe as it was when it was saved, with its pictures. */
+export interface SavedRecipe {
+  recipe: Recipe;
+  pictures: Blob[];
+  savedAt: number;
+}
+
+const store = openStore<SavedRecipe>('saved-recipes');
+
+export async function save(recipe: Recipe, pictures: Blob[]): Promise<void> {
+  await store.put(recipe.id, { recipe, pictures, savedAt: Date.now() });
+}
+
+export async function remove(id: string): Promise<void> {
+  await store.delete(id);
+}
+
+/** The newest first. */
+export async function list(): Promise<SavedRecipe[]> {
+  const all = await store.values();
+  return all.sort((a, b) => b.savedAt - a.savedAt);
+}
`),
        patch('src/saved/store.test.ts', `
+import { expect, test } from 'vitest';
+import { list, remove, save } from './store';
+import { soup, bread } from '../test/recipes';
+
+test('lists what was saved, the newest first', async () => {
+  await save(soup, []);
+  await save(bread, []);
+  expect((await list()).map(({ recipe }) => recipe.id)).toEqual(['bread', 'soup']);
+});
+
+test('forgets what was taken out', async () => {
+  await remove('soup');
+  expect(await list()).toHaveLength(1);
+});
`),
      ],
      r3: [
        patch('src/pages/recipe.tsx', `
   const recipe = useRecipe(id);
+  const { saved, toggle } = useSaved(recipe);
   return (
     <article>
-      <h1>{recipe.title}</h1>
+      <header>
+        <h1>{recipe.title}</h1>
+        <button type="button" aria-pressed={saved} onClick={toggle}>
+          {saved ? 'Saved' : 'Save'}
+        </button>
+      </header>
       <Ingredients of={recipe} />
`, 14),
      ],
      r5: [
        patch('src/recipes/load.ts', `
 export async function loadRecipe(id: string): Promise<Recipe> {
-  return fetchRecipe(id);
+  const saved = await savedRecipe(id);
+  if (!navigator.onLine && saved) return saved.recipe;
+  const newest = await fetchRecipe(id);
+  return choose(saved, newest);
 }
`, 12),
      ],
      r6: [patch('src/saved/room.tsx', `
+/** How much room the saved recipes take, in words. */
+export function RoomUsed({ bytes }: { bytes: number }) {
+  return <p>Saved recipes take {Math.round(bytes / 1e6)} MB.</p>;
+}
`)],
      r8: [patch('docs/help/saved-recipes.md', `
+# Saved recipes
+
+Tap **Save** on a recipe to keep it on this device, with its pictures.
+You can open it with no connection. Tap **Saved** to take it out again.
`)],
      [`${list}/s1`]: [patch('src/list/parse.ts', `
+const LINE = /^(\\d+(?:[.,]\\d+)?)\\s*(g|kg|ml|l|cups?)?\\s+(.+)$/;
+
+/** What cannot be read stays as it was written. */
+export function parse(line: string): Item {
+  const found = LINE.exec(line.trim());
+  if (!found) return { name: line.trim() };
+  const [, amount, unit, name] = found;
+  return { amount: Number(amount.replace(',', '.')), unit, name };
+}
`)],
      [`${list}/s2`]: [patch('src/list/total.ts', `
+export function addUp(items: Item[]): Item[] {
+  const byName = new Map<string, Item>();
+  for (const item of items) merge(byName, item);
+  return [...byName.values()];
+}
`)],
    },
    cues: [
      { after: 2, logs: { r3: [writes('It says Saved once the recipe is in the store. Running the tests of the page now.')] } },
      { after: 3, logs: { r3: [...runs('r3b', 'npm test -- src/pages', 'Test Files  3 passed (3)\n     Tests  22 passed (22)'), ENDS] }, tasks: { r3: done('The recipe page has a Save button. It says Saved once the recipe is kept, and a second tap takes it out.', { commit: { subject: 'Add a Save button to the recipe page' }, change: { files: 1, added: 7, removed: 1, binary: 0 } }) } },
      { after: 1, says: { about: '#3 Add a Save button to the recipe page is done.', text: 'The Save button is in. Next is the page that opens a saved recipe with no connection.' } },
      { after: 2, tasks: { r5: RUNS }, tells: [started(offline)], logs: { r5: [begins(offline.prompt!), writes('I look in the store first when there is no connection, and ask the site when there is one.')] } },
      { after: 3, logs: { [`${list}/s2`]: [...runs('s2b', 'npm test -- src/list', 'Test Files  2 passed (2)\n     Tests  21 passed (21)'), ENDS] }, tasks: { [`${list}/s2`]: done('The same ingredients are added up across recipes. Units that do not fit together stay on two lines.') } },
      { after: 2, tasks: { [`${list}/s3`]: RUNS }, logs: { [`${list}/s3`]: [begins('Under each line, name the recipes that need it.'), writes('Each line can open to show its recipes, so the list stays short.')] }, says: { child: list, about: '#2 Add up the same ingredients is done.', text: 'Adding up works. The last task shows which recipes each line is for.' } },
      { after: 4, logs: { r5: [...edits('r5a', 'src/recipes/load.ts'), writes('Opening a saved recipe with no connection works, pictures included.')] } },
      { after: 4, tasks: { r5: { status: 'awaiting_user', awaitingReason: 'input' } }, asks: question, logs: { r5: [writes(question.question!.ask), ENDS] } },
      { after: 0, once: question.id, tasks: { r5: { status: 'in_progress', awaitingReason: null } }, logs: { r5: [begins('{note}')] } },
      { after: 2, logs: { r5: [writes('Thank you, that settles it. I build it that way.'), ...edits('r5b', 'src/recipes/load.ts'), ...runs('r5c', 'npm test -- src/recipes', 'Test Files  2 passed (2)\n     Tests  17 passed (17)'), ENDS] } },
      { after: 2, tasks: { r5: done('A saved recipe opens with no connection, pictures included. For one that changed on the site since, it does what you answered.', { commit: { subject: 'Show saved recipes without a connection' }, change: { files: 1, added: 4, removed: 1, binary: 0 } }) } },
      { after: 1, tasks: { r6: RUNS, r8: RUNS }, tells: [started(tidy), started(help)], logs: { r6: [begins(tidy.prompt!), writes('Copies older than 30 days that nobody saved can go. There is a command for that in the project.')], r8: [begins(help.prompt!)] }, says: { about: '#5 Show saved recipes without a connection is done.', text: 'Saved recipes open with no connection now. Two tasks go on side by side: clearing out old copies, and the help page.' } },
      { after: 4, tasks: { r6: { awaitingApproval: 1 } }, asks: permission, logs: { r6: [{ type: 'approval_requested', approvalId: 'a1', tool: 'Bash', args: JSON.stringify({ command }), allowForTask: false, toolCallId: 'r6a' }] } },
      { after: 0, once: permission.id, if: 'allow', tasks: { r6: { awaitingApproval: null } }, logs: { r6: [{ type: 'approval_decided', approvalId: 'a1', decision: 'allow' }] } },
      { after: 0, once: permission.id, if: 'deny', tasks: { r6: { awaitingApproval: null } }, logs: { r6: [{ type: 'approval_decided', approvalId: 'a1', decision: 'deny' }] } },
      { after: 2, once: permission.id, if: 'allow', logs: { r6: [...runs('r6a', command, 'Removed 3 old copies, 11 MB.'), ...edits('r6b', 'src/saved/room.tsx'), writes('Three old copies are gone, and the page says how much room is used.'), ENDS] }, tasks: { r6: done('Three old copies are gone, 11 MB in all. The page of saved recipes says how much room they take.', { commit: { subject: 'Show how much room saved recipes take' }, change: { files: 1, added: 4, removed: 0, binary: 0 } }) } },
      { after: 2, once: permission.id, if: 'deny', logs: { r6: [writes('All right, I leave the old copies alone. The page still says how much room is used, so people can take recipes out themselves.'), ...edits('r6b', 'src/saved/room.tsx'), ENDS] }, tasks: { r6: done('No old copy was removed, as you asked. The page of saved recipes says how much room they take.', { commit: { subject: 'Show how much room saved recipes take' }, change: { files: 1, added: 4, removed: 0, binary: 0 } }) } },
      { after: 2, logs: { r8: [...edits('r8a', 'docs/help/saved-recipes.md'), ENDS], [`${list}/s3`]: [...edits('s3a', 'src/list/line.tsx'), ENDS] }, tasks: { r8: done('The help page says how to save a recipe and how to take it out, in four lines.', { commit: { subject: 'Explain saved recipes' }, change: { files: 1, added: 4, removed: 0, binary: 0 } }), [`${list}/s3`]: done('Each line of the list opens to show the recipes that need it.') } },
      { after: 1, says: { child: list, about: '#3 Show what each line is for is done.', text: 'All three tasks are done, so I report back: the list adds up, and says what each line is for.' } },
      { after: 3, children: { [list]: { state: 'ended' } }, tasks: { r4: done('The shopping list adds up what several recipes need, and each line says which recipes it is for.', { change: { files: 6, added: 128, removed: 37, binary: 0 } }) } },
      { after: 1, tasks: { r7: RUNS }, tells: [started(check)], logs: { r7: [begins(check.prompt!), writes('I save the soup, turn the connection off and open it again.')] } },
      { after: 4, logs: { r7: [writes('It opens with its pictures, and Saved takes it out again. Nothing else to report.'), ENDS] }, tasks: { r7: done('Saving, opening with no connection and taking out again all work, on a narrow screen too.') } },
      { after: 1, plan: { status: 'approved' }, run: { activity: IDLE, handoff: merge }, tells: [{ type: 'execution_complete', summary: { total: 8, completed: 8, failed: 0, blocked: 0, skipped: 0 } }], says: { about: 'The run is over: 8 of 8 tasks are done.', text: 'All eight tasks are done. Read the changes under each task, then merge them into your branch from the plan.' } },
    ],
  };
}

/** A plan of four that fits any goal, run once the person taps Run. */
function short(id: string, workspace: string, goal: string): { tasks: DemoTask[]; run: DemoCue[]; changes: DemoSession['changes']; session: Pick<DemoSession, 'id' | 'workspace' | 'goal'> } {
  const tasks = [
    task('n1', 1, 'Find where this belongs', 'claude', 'Read the project and say where this change belongs. Change nothing.'),
    task('n2', 2, 'Make the change', 'codex', 'Make the change where the first task says it belongs, and keep it small.', { dependencies: ['n1'] }),
    task('n3', 3, 'Write its tests', 'opencode', 'Cover the change with tests that say what a person would notice.', { dependencies: ['n2'] }),
    task('n4', 4, 'Try it and report', 'claude', 'Start the app, try the change, and say what you saw.', { dependencies: ['n2', 'n3'] }),
  ];
  const [find, make, test, report] = tasks as [DemoTask, DemoTask, DemoTask, DemoTask];
  const ended = { total: 4, completed: 4, failed: 0, blocked: 0, skipped: 0 };
  return {
    session: { id, workspace, goal }, tasks,
    changes: {
      n2: [patch('src/settings/theme.ts', `
 export interface Settings {
   language: string;
+  /** The system's own until a person chooses. */
+  theme: 'light' | 'dark' | 'system';
 }
`, 3)],
      n3: [patch('src/settings/theme.test.ts', `
+test('follows the system until a person chooses', () => {
+  expect(read({}).theme).toBe('system');
+});
`)],
    },
    run: [
      { after: 0, once: 'run', plan: { status: 'running' }, run: { activity: ACTIVE }, tasks: { n1: RUNS }, tells: [started(find)], logs: { n1: [begins(find.prompt!), writes('I start with the folders, then follow the names.')] } },
      { after: 4, logs: { n1: [...runs('n1a', 'ls src', 'app\nlib\nsettings\ntest'), writes('It belongs in `src/settings`: everything a person can choose is there.'), ENDS] }, tasks: { n1: done('The change belongs in src/settings, where everything a person can choose is.') } },
      { after: 1, tasks: { n2: RUNS }, tells: [started(make)], logs: { n2: [begins(make.prompt!)] } },
      { after: 5, logs: { n2: [...edits('n2a', 'src/settings/theme.ts'), writes('One field and its default. Nothing else had to move.'), ENDS] }, tasks: { n2: done('One new setting with a default, in one file.', { commit: { subject: 'Add a setting for the theme' }, change: { files: 1, added: 2, removed: 0, binary: 0 } }) } },
      { after: 1, tasks: { n3: RUNS }, tells: [started(test)], logs: { n3: [begins(test.prompt!)] } },
      { after: 4, logs: { n3: [...edits('n3a', 'src/settings/theme.test.ts'), ...runs('n3b', 'npm test -- src/settings', 'Test Files  1 passed (1)\n     Tests  4 passed (4)'), ENDS] }, tasks: { n3: done('Four tests, and all pass.', { commit: { subject: 'Test the theme setting' }, change: { files: 1, added: 3, removed: 0, binary: 0 } }) } },
      { after: 1, tasks: { n4: RUNS }, tells: [started(report)], logs: { n4: [begins(report.prompt!)] } },
      { after: 4, logs: { n4: [writes('It works, and stays as chosen after a restart.'), ENDS] }, tasks: { n4: done('It works, and stays as chosen after a restart.') } },
      { after: 1, plan: { status: 'approved' }, run: { activity: IDLE }, tells: [{ type: 'execution_complete', summary: ended }], says: { about: 'The run is over: 4 of 4 tasks are done.', text: 'All four tasks are done. Open one in the plan to read what it did and what it changed.' } },
    ],
  };
}

const NOTHING = { ...EMPTY, activity: IDLE } as const;

/** One still to be run, so the list has a plan that waits for Run. */
function trails(): DemoSession {
  const { tasks, run, changes, session } = short('demo-trails', TRAILS, 'Let people choose a dark map');
  return {
    ...session, at: -180, asks: [], children: [], tasks, changes, cues: run, logs: {}, run: NOTHING,
    plan: { status: 'draft', runners: ['claude-code', 'codex', 'opencode'], generatedAt: at(-181), lastUpdated: at(-180) },
    said: [asked('Let people choose a dark map', -184), says('Should it follow the phone, or be a choice of its own?', -183), asked('Follow the phone until someone chooses.', -182), says('Four small tasks. Tap **Run** in the plan when you are ready.', -181)],
  };
}

/** One that is over. */
function photos(): DemoSession {
  const tasks = [
    task('p1', 1, 'Measure the photo page', 'claude', 'Say what the page waits for as it opens. Change nothing.', done('The page waits for every picture at full size before it shows one.', {}, at(-1500))),
    task('p2', 2, 'Load each photo in the size it is shown', 'codex', 'Ask for each photo in the size it is drawn at.', { dependencies: ['p1'], ...done('Each photo is asked for in the size it is shown, and those further down only once they come near.', { commit: { subject: 'Load each photo in the size it is shown' } }, at(-1470)) }),
    task('p3', 3, 'Keep the page still while photos arrive', 'opencode', 'Give every photo its place before it is there.', { dependencies: ['p2'], ...done('Every photo has its place from the start, so nothing jumps.', { commit: { subject: 'Give every photo its place' } }, at(-1450)) }),
  ];
  return {
    id: 'demo-photos', workspace: TRAILS, goal: 'Open the photo page without the wait', at: -1440, asks: [], children: [], tasks, cues: [], run: NOTHING,
    plan: { status: 'approved', runners: ['claude-code', 'codex', 'opencode'], generatedAt: at(-1510), lastUpdated: at(-1440) },
    said: [asked('Open the photo page without the wait', -1520), says('I measure first, so we change what takes the time. Three tasks.', -1510), asked('Go.', -1505), says('Done. The page shows its first photos at once, and nothing jumps while the rest arrive.', -1440)],
    logs: {
      p1: [begins('Say what the page waits for as it opens. Change nothing.', at(-1504)), writes('All 40 photos are asked for at full size, and the page waits for the last one.'), ENDS],
      p2: [begins('Ask for each photo in the size it is drawn at.', at(-1499)), ...edits('p2a', 'src/photos/photo.tsx'), ENDS],
      p3: [begins('Give every photo its place before it is there.', at(-1469)), ...edits('p3a', 'src/photos/photo.tsx'), ENDS],
    },
    changes: {
      p2: [patch('src/photos/photo.tsx', `
-  return <img src={photo.full} alt={photo.title} />;
+  return (
+    <img src={photo.at(width)} alt={photo.title} loading="lazy" />
+  );
`, 9)],
      p3: [patch('src/photos/photo.tsx', `
-    <img src={photo.at(width)} alt={photo.title} loading="lazy" />
+    <img src={photo.at(width)} alt={photo.title} loading="lazy"
+      style={{ aspectRatio: photo.shape }} />
`, 10)],
    },
  };
}

function newSession(): DemoSession {
  const { tasks, run, changes, session } = short('', '', '{goal}');
  return {
    ...session, at: 0, asks: [], children: [], tasks: [], changes, logs: {}, run: NOTHING, said: [],
    plan: { status: 'draft', runners: ['claude-code', 'codex', 'opencode'], generatedAt: NOW, lastUpdated: NOW },
    cues: [
      { after: 0, says: { to: '{goal}', text: 'This is the demo, so every goal gets the same short plan, which adds a setting for the theme. With your own computer, the plan is made for your goal.\n\nTap **Run** in the plan when you are ready.' } },
      { after: 5, plan: { tasks } },
      ...run,
    ],
  };
}

const variants = [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }];

export function demoRecording(): DemoRecording {
  const runners = Object.values(RUNNERS);
  const modelsByRunner = Object.fromEntries(runners.map(({ id, model }) => [id, [{ ...model, variants, readsImages: true }]]));
  return {
    v: 2,
    computer: 'Home computer',
    projects: [RECIPES, TRAILS],
    settings: {
      orchestratorModel: 'opus', aiProvider: 'claude-code', plannerThinkingEffort: 'high', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, plannerModels: {},
      run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 6_000_000, delegationBudget: 6_000_000 }, delegationOffered: true,
    },
    runners: { runners: runners.map(({ id, name }) => ({ id, name, enabled: true, usable: true, plans: true, version: '1.0.0', auth: { state: 'signed-in' }, readiness: { kind: 'ready' } })), orchestratorModel: 'opus' },
    fixed: {
      'GET /api/models': { models: [], modelsByRunner, modesByRunner: {}, orchestratorModel: 'opus', providers: [], orchestratorModels: [], providerErrors: {}, runnerErrors: {} },
      'GET /api/skills': {
        skills: [
          { name: 'release-notes', description: 'Write what changed in plain words', appliesTo: 'planner', userInvocable: true },
          { name: 'recipe-style', description: 'How this project writes a recipe', appliesTo: 'planner', userInvocable: true },
        ],
      },
      'GET /api/workspaces/isolation-preview': { preview: { status: 'ready', repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit: '4f1c2ab' }, dirty: false }], shared: [] } },
    },
    sessions: [recipes(), trails(), photos()],
    started: newSession(),
    words: {
      chat: 'This is the demo, so I cannot take that on here. With your own computer I answer, change the plan and start new work.',
      subplanner: 'This is the demo, so my plan stays as it is. With your own computer I take your words into account.',
      task: 'This is the demo, so I go on as I was. With your own computer I would read this now and act on it.',
      compact: 'This conversation is short, so I have nothing to condense.',
      cannot: 'The demo cannot do that. With your own computer, it works.',
      cannotBy: {
        stop: 'The demo does not stop a run. Leave the demo and open it again to start from the beginning.',
      },
    },
  };
}
