import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { createTask, keepExecutionState, skillNames } from '../../models/Task';
import { BUILTIN_SKILL_NAMES, createSkillsService, SKILL_WORD_CAP, skillTooLarge, skillWords } from '../SkillsService';
import { checkOpSkills, checkPlanSkills, checkTaskSkillsEdit, plannedSkillLookup, renderTaskSkills, resolveTaskSkills, TaskSkillsError } from '../taskSkills';
import { parsePlanJson } from '../PlanValidator';
import { applyTaskOps, opRefusalText } from '../TaskOps';
import { PlanStore } from '../PlanStore';
import { buildConversationSystemPrompt } from '../PlanPrompts';
import { serializeTask } from '../SessionMessage';
import type { GitExecFn } from '../gitExec';

let home = '';
let workspace = '';
let worktree = '';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home };
});

const h = vi.hoisted(() => ({ builtinDir: '', gitCalls: [] as string[][] }));
vi.mock('../builtinSkills', () => ({ builtinSkillsDir: () => h.builtinDir }));
vi.mock('../gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitExec')>();
  const execFileWithTimeout = (ms: number): GitExecFn => {
    const run = actual.execFileWithTimeout(ms);
    return (file, args, opts) => {
      h.gitCalls.push(args);
      return run(file, args, opts);
    };
  };
  return { ...actual, execFileWithTimeout };
});

// A suite that leaves directories behind fills a machine's temp root within a
// few runs, and slows every later test that scans it.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeSkill(root: string, name: string, appliesTo: string | null, body: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name}\n${appliesTo ? `applies-to: ${appliesTo}\n` : ''}---\n\n${body}`);
  return file;
}

const globalSkills = () => path.join(home, '.ordewell', 'skills');
const skillsOf = (root: string) => path.join(root, '.ordewell', 'skills');

beforeEach(() => {
  home = tempDir('ordewell-taskskills-home-');
  workspace = tempDir('ordewell-taskskills-ws-');
  worktree = tempDir('ordewell-taskskills-wt-');
  h.builtinDir = tempDir('ordewell-taskskills-builtin-');
  h.gitCalls = [];
});

describe('resolveTaskSkills', () => {
  it('reads a skill committed only in the task\'s worktree, never the workspace root\'s', () => {
    const file = writeSkill(skillsOf(worktree), 'deploy-checklist', 'task', 'Check the pipeline.\n');
    const atRoot = createSkillsService(workspace);

    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['deploy-checklist'] }, atRoot)).toThrow(TaskSkillsError);
    expect(resolveTaskSkills({ title: 'Ship', skills: ['deploy-checklist'] }, atRoot.forRoot(worktree))).toEqual([
      { name: 'deploy-checklist', source: 'workspace', path: file, content: 'Check the pipeline.\n' },
    ]);
  });

  it('takes the global skill when the worktree has one of the same name', () => {
    const file = writeSkill(globalSkills(), 'deploy-checklist', 'task', 'Global.');
    writeSkill(skillsOf(worktree), 'deploy-checklist', 'task', 'Committed.');

    const [resolved] = resolveTaskSkills({ title: 'Ship', skills: ['deploy-checklist'] }, createSkillsService(worktree));

    expect(resolved).toMatchObject({ source: 'global', path: file, content: 'Global.' });
  });

  it('names every missing skill and both directories it searched, with no word of commits outside a worktree', () => {
    writeSkill(globalSkills(), 'tdd', 'task', 'RED, GREEN.');

    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['tdd', 'a', 'b'] }, createSkillsService(worktree))).toThrow(
      'Task "Ship" did not start: skills "a" and "b" not found: create each at .ordewell/skills/<name>/SKILL.md, or remove them from the task\'s skills with edit_plan, then retry the task'
      + ` (searched ${globalSkills()} or ${skillsOf(worktree)}).`,
    );
  });

  it('in a worktree, says to commit only the missing names the main checkout has', () => {
    const inMainCheckout = (name: string) => (name === 'draft' ? '.ordewell/skills/draft' : undefined);

    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['draft', 'nowhere'] }, createSkillsService(worktree), inMainCheckout)).toThrow(
      'Task "Ship" did not start: skills "draft" and "nowhere" not found: create each at .ordewell/skills/<name>/SKILL.md, or remove them from the task\'s skills with edit_plan, then retry the task'
      + ` (searched ${globalSkills()} or ${skillsOf(worktree)}; a workspace skill reaches a task's worktree only once committed: commit .ordewell/skills/draft so task worktrees receive it).`,
    );
    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['nowhere'] }, createSkillsService(worktree), inMainCheckout)).toThrow(
      'Task "Ship" did not start: skill "nowhere" not found: create .ordewell/skills/nowhere/SKILL.md, or remove "nowhere" from the task\'s skills with edit_plan, then retry the task'
      + ` (searched ${globalSkills()} or ${skillsOf(worktree)}).`,
    );
  });

  it('refuses a planner skill, which a frontmatter without applies-to is', () => {
    const file = writeSkill(skillsOf(worktree), 'interview', null, 'Ask.');

    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['interview'] }, createSkillsService(worktree))).toThrow(
      `Task "Ship" did not start: "interview" is a planner skill (applies-to: planner, ${file}), not a task skill.`,
    );
  });
});

describe('the built-in tdd skill', () => {
  beforeEach(() => {
    h.builtinDir = path.resolve(__dirname, '..', '..', '..', 'skills');
  });

  it('ships as a model-invocable task skill carrying the test-first workflow', () => {
    const tdd = createSkillsService(workspace).findSkill('tdd');

    expect(tdd).toMatchObject({ name: 'tdd', source: 'global', appliesTo: 'task', modelInvocable: true });
    expect(tdd?.description).toMatch(/not to verification-only, docs or ops tasks/);
    expect(tdd?.content).toContain('RED: Write ONE failing test');
    expect(fs.existsSync(path.join(globalSkills(), 'tdd', 'SKILL.md'))).toBe(true);
  });

  it('is, with land-pr, the only built-in the planner is offered to attach', () => {
    const skills = createSkillsService(workspace).listSkills();
    const text = buildConversationSystemPrompt('goal', '', {}, ['claude-code'], undefined, { harness: true, skills });
    const catalog = text.slice(text.indexOf('Task skills you may attach:'), text.indexOf('DEPENDENCY & PARALLELISM:'));

    for (const name of ['tdd', 'land-pr']) {
      expect(catalog).toContain(`- ${name}: ${skills.find((skill) => skill.name === name)?.description}`);
    }
    expect(catalog).toContain('Attach one of these to a task only where its description says it applies.');
    expect(catalog).not.toMatch(/grilling|to-spec|improve-codebase-architecture|diagnose|explore/);
    for (const name of ['grilling', 'to-spec', 'improve-codebase-architecture']) {
      expect(skills.find((skill) => skill.name === name)).toMatchObject({ modelInvocable: false });
    }
  });
});

describe('the built-in planner skills diagnose and explore', () => {
  beforeEach(() => {
    h.builtinDir = path.resolve(__dirname, '..', '..', '..', 'skills');
  });

  it.each(['diagnose', 'explore'])('%s ships as a model-invocable planner skill', (name) => {
    const skill = createSkillsService(workspace).findSkill(name);

    expect(skill).toMatchObject({ name, source: 'global', appliesTo: 'planner', modelInvocable: true, userInvocable: true });
    expect(skill?.metadata.name).toBe(name);
    expect(skill?.description).toMatch(/^[A-Z].*\.$/);
    expect(skill?.content.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(globalSkills(), name, 'SKILL.md'))).toBe(true);
  });

  it('are the planner skills a harness planner is offered to load, and no task skill', () => {
    const skills = createSkillsService(workspace).listSkills();
    const text = buildConversationSystemPrompt('goal', '', {}, ['claude-code'], undefined, { harness: true, skills });
    const catalog = text.split('ORDEWELL PLANNER SKILLS:')[1].split('\n\n')[0];

    for (const name of ['diagnose', 'explore']) {
      expect(catalog).toContain(`- ${name}: ${skills.find((skill) => skill.name === name)?.description}`);
    }
    expect(catalog).not.toMatch(/grilling|to-spec|improve-codebase-architecture|tdd/);
  });
});

describe('the built-in land-pr skill', () => {
  beforeEach(() => {
    h.builtinDir = path.resolve(__dirname, '..', '..', '..', 'skills');
  });

  const landPr = () => createSkillsService(workspace).findSkill('land-pr')!;

  it('lists as a model-invocable task skill for the task that lands a pull request', () => {
    const listed = createSkillsService(workspace).listSkills().find((skill) => skill.name === 'land-pr');

    expect(listed).toMatchObject({ name: 'land-pr', source: 'global', appliesTo: 'task', modelInvocable: true, userInvocable: true });
    expect(listed?.description).toMatch(/merged GitHub pull request/);
    expect(listed?.description).toMatch(/Not to tasks that only open, review or fix-and-push a PR\./);
    expect(fs.existsSync(path.join(globalSkills(), 'land-pr', 'SKILL.md'))).toBe(true);
  });

  it('keeps its body under the word cap', () => {
    expect(skillWords(landPr())).toBeLessThan(SKILL_WORD_CAP);
    expect(skillTooLarge(landPr())).toBeUndefined();
  });

  it('reaches a task that also has tdd with both bodies whole', () => {
    const resolved = resolveTaskSkills({ title: 'Land the PR', skills: ['land-pr', 'tdd'] }, createSkillsService(worktree));
    const prompt = renderTaskSkills(resolved);

    expect(resolved.map((skill) => skill.name)).toEqual(['land-pr', 'tdd']);
    expect(prompt).toContain(`### Skill: land-pr\n\n${landPr().content.trim()}`);
    expect(prompt).toContain(`### Skill: tdd\n\n${createSkillsService(workspace).findSkill('tdd')!.content.trim()}`);
    expect(prompt).toContain('Never use `--admin`');
    expect(prompt).toContain('RED: Write ONE failing test');
  });

  // A runner blocks a command that starts with sleep, and `&&` and `$(` do not
  // carry across shells (cmd.exe, PowerShell 5); `--admin` bypasses the rules.
  it('gives no command it forbids, naming them only in the sentences that forbid them', () => {
    const body = landPr().content;
    const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    expect(spans(body).length).toBeGreaterThan(20);
    expect(body).not.toContain('```');

    const sentences = body.split(/\n+/).flatMap((line) => line.split(/(?<=[.:])\s+(?=[A-Z])/));
    const naming = sentences.filter((s) => /&&|\$\(|--admin/.test(s) || spans(s).some((c) => /^sleep\b/.test(c)));
    expect(naming.length).toBeGreaterThan(0);
    for (const sentence of naming) expect(sentence, sentence).toMatch(/\b(never|no|not)\b/i);
  });

  it('waits on every check, and asks GitHub before merging instead of trusting --required', () => {
    const body = landPr().content;

    expect(body).toMatch(/`gh pr checks <pr> --watch --fail-fast --interval \d+`/);
    expect(body).not.toMatch(/--watch[^`]*--required|--required[^`]*--watch/);
    expect(body).toContain('isInMergeQueue');
    expect(body).toContain('--match-head-commit <sha>');
    expect(body).toMatch(/TaskStop/);
    expect(body).toMatch(/write_stdin/);
  });

  // `gh run list` sees only Actions; external CI reports commit statuses, and
  // "no checks reported" returns at once, so retries alone prove nothing.
  it('concludes a repo has no CI only from its base branch, and never merges an unchecked head', () => {
    const body = landPr().content;

    expect(body).not.toMatch(/no runs means no CI/);
    expect(body).toContain("`gh api 'repos/{owner}/{repo}/commits/<base>/check-runs' --jq .total_count`");
    expect(body).toContain("`gh api 'repos/{owner}/{repo}/commits/<base>/status' --jq .total_count`");
    expect(body).toMatch(/baseRefName/);
    expect(body).toMatch(/Never merge a head no check ran on/);
  });

  // A base commit can have no checks while every PR runs CI (pull_request-only
  // workflows, a bot push, [skip ci]); Actions starts a PR's run seconds late.
  it('never calls a repo without CI while its workflows run on pull requests', () => {
    const body = landPr().content;
    const noCi = body.split('\n').find((line) => line.includes('"no checks reported"'))!;

    expect(noCi).not.toMatch(/Both 0: the repo has no CI/);
    expect(noCi).toContain('`.github/workflows`');
    expect(noCi).toMatch(/`pull_request`/);
    expect(noCi).toMatch(/at most 10 times, then end `blocked`/);
  });

  // gh's --watch leaves only once nothing is pending, and a check WAITING on an
  // environment's reviewers stays pending for days: re-running must stop.
  it('bounds its re-run of the wait, and ends blocked on a check waiting for a person', () => {
    const body = landPr().content;
    const rerun = body.split('\n').find((line) => line.includes('never start a second wait beside it'))!;

    expect(rerun).toMatch(/at most \d+ times/);
    expect(rerun).toContain('`gh pr checks <pr> --json name,state`');
    expect(rerun).toMatch(/`WAITING`[^.]*end `blocked`/);
  });

  // Codex never re-runs the command: it reads the same session again, each read
  // returning within 5 minutes and no deadline on the session, so the WAITING
  // check and the cap must apply to each read, not only to a re-run.
  it('bounds a Codex session read like a re-run', () => {
    const body = landPr().content;
    const rerun = body.split('\n').find((line) => line.includes('never start a second wait beside it'))!;

    expect(rerun).not.toMatch(/until it exits/);
    expect(rerun).toMatch(/Before each (re-wait|read or re-run)[^.]*`gh pr checks <pr> --json name,state`/);
    expect(rerun).toMatch(/Codex[^.]*: \d+ reads/);
  });

  // With any failed check gh exits 1, pending or not, and a watch with nothing
  // pending returns at once: a tolerated failure must not send it back to step 2.
  it('moves on past a failure it tolerates, and reads pending checks from the list, not the exit code', () => {
    const body = landPr().content;

    expect(body).not.toMatch(/run step 2 again without `--fail-fast`\.?\s*$/m);
    expect(body).not.toMatch(/`gh pr checks <pr>` exits 8/);
    expect(body).toContain('`gh pr checks <pr> --json name,bucket`');
    expect(body).toMatch(/failure you already named[^.]*step 5/);
  });

  // A queued PR's merge_group runs start some seconds later, or much later past
  // the queue's build limit: the skill must say what to wait on until then.
  it('gives a bounded foreground wait for a queued PR whose group has no runs yet', () => {
    const body = landPr().content;
    const queue = body.split('\n').find((line) => line.includes('In the queue, wait on its runs'))!;

    expect(queue).toMatch(/no run holds `\/pr-<pr>-` yet/i);
    expect(queue).toMatch(/run ahead of yours[^.]*`gh run watch/);
    expect(queue).toMatch(/at most 10 times, then end `blocked`/);
  });

  // EnqueuePullRequestInput takes expectedHeadOid, as gh's --match-head-commit sends it.
  it('pins the head on every merge path, the direct enqueue too', () => {
    const body = landPr().content;
    const enqueue = [...body.matchAll(/`gh api graphql[^`]*enqueuePullRequest[^`]*`/g)].map((m) => m[0]);

    expect(enqueue).toHaveLength(1);
    expect(enqueue[0]).toContain('-f sha=<sha>');
    expect(enqueue[0]).toContain('$sha:GitObjectID!');
    expect(enqueue[0]).toContain('expectedHeadOid:$sha');
  });
});

describe('finding a skill by name', () => {
  it('never reads outside the skill dirs, whatever the name', () => {
    writeSkill(home, 'outside', 'task', 'x');
    fs.mkdirSync(globalSkills(), { recursive: true });
    const lookup = createSkillsService(workspace);

    expect(lookup.findSkill('../../outside')).toBeUndefined();
    expect(lookup.findSkill('../../../' + path.basename(home) + '/outside')).toBeUndefined();
    expect(lookup.findSkill(path.join(home, 'outside'))).toBeUndefined();
  });
});

describe('checking a plan\'s skills against the catalog', () => {
  it('warns about a name not found yet and refuses a planner skill', async () => {
    writeSkill(globalSkills(), 'tdd', 'task', 'x');
    writeSkill(globalSkills(), 'grilling', 'planner', 'x');
    const lookup = createSkillsService(workspace);
    const tasks = [
      createTask({ id: 'a', title: 'A', skills: ['tdd', 'later'] }),
      createTask({ id: 'b', title: 'B', subtasks: [createTask({ id: 'b1', title: 'B1', skills: ['grilling'] })] }),
    ];

    const result = await checkPlanSkills(tasks, lookup);

    expect(result.warnings).toEqual([expect.stringMatching(/^Task "A": skill "later" not found; it must exist in the task's worktree/)]);
    expect(result.errors).toEqual([{ taskId: 'b1', message: expect.stringMatching(/^Task "B1": "grilling" is a planner skill/) }]);
  });

  it('checks the skills an edit batch attaches, by op', async () => {
    writeSkill(globalSkills(), 'grilling', 'planner', 'x');
    const result = await checkOpSkills([
      { op: 'update', taskId: '#1', changes: { title: 'no skills here' } },
      { op: 'split', taskId: '#2', parts: [{ title: 'P1' }, { title: 'P2', skills: ['grilling', 'later'] }] },
    ], createSkillsService(workspace));

    expect(result.errors.map(opRefusalText)).toEqual([expect.stringMatching(/^op 2 \(split\): "grilling" is a planner skill/)]);
    expect(result.warnings).toEqual([expect.stringMatching(/^op 2 \(split\): skill "later" not found/)]);
  });
});

describe('checking the subtasks an edit adds', () => {
  it('refuses a planner skill on an added task\'s subtask, naming the subtask', async () => {
    writeSkill(globalSkills(), 'grilling', 'planner', 'x');
    const result = await checkOpSkills([
      { op: 'add', task: { title: 'Parent', subtasks: [{ title: 'Child', skills: ['grilling'], subtasks: [] }] as never } },
    ], createSkillsService(workspace));

    expect(result.errors.map(opRefusalText)).toEqual([expect.stringMatching(/^op 1 \(add\): subtask "Child": "grilling" is a planner skill/)]);
  });

  it('reaches every depth, and warns about a descendant\'s missing and malformed names as written', async () => {
    writeSkill(globalSkills(), 'grilling', 'planner', 'x');
    writeSkill(globalSkills(), 'tdd', 'task', 'x');
    const result = await checkOpSkills([
      {
        op: 'add',
        task: {
          title: 'Parent',
          skills: ['tdd'],
          subtasks: [{ title: 'Child', skills: ['Bad Name!', 'later'], subtasks: [{ skills: ['grilling'] }] }],
        } as never,
      },
    ], createSkillsService(workspace));

    expect(result.errors.map(opRefusalText)).toEqual([expect.stringMatching(/^op 1 \(add\): subtask "Child" > #1: "grilling" is a planner skill/)]);
    expect(result.warnings).toEqual([
      'op 1 (add): subtask "Child": "Bad Name!" is not a valid skill name (lowercase letters, digits, "-" and "_", starting with a letter or digit), so it was not attached.',
      expect.stringMatching(/^op 1 \(add\): subtask "Child": skill "later" not found/),
    ]);
  });

  it('holds a parent and its subtasks to their own lists', async () => {
    writeSkill(globalSkills(), 'grilling', 'planner', 'x');
    writeSkill(globalSkills(), 'tdd', 'task', 'x');
    const result = await checkOpSkills([
      { op: 'add', task: { title: 'Parent', skills: ['grilling'], subtasks: [{ title: 'Child', skills: ['tdd'] }, { title: 'Bare' }] as never } },
    ], createSkillsService(workspace));

    expect(result.errors.map(opRefusalText)).toEqual([expect.stringMatching(/^op 1 \(add\): "grilling" is a planner skill/)]);
    expect(result.warnings).toEqual([]);
  });
});

describe('checking a plan against the folders its tasks will read', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const repo = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  };
  const commit = (dir: string, file: string) => {
    git(dir, 'add', '-f', file);
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'skill');
  };
  const at = (roots: readonly string[]) => createSkillsService(workspace).forRoot(roots);
  const plan = (...skills: string[]) => [createTask({ id: 'a', title: 'A', skills })];

  it('warns that an uncommitted workspace skill will not reach task worktrees, and not about a committed one', async () => {
    repo(workspace);
    writeSkill(skillsOf(workspace), 'draft', 'task', 'x');
    writeSkill(skillsOf(workspace), 'staged', 'task', 'x');
    writeSkill(skillsOf(workspace), 'kept', 'task', 'x');
    commit(workspace, '.ordewell/skills/kept/SKILL.md');
    git(workspace, 'add', '-f', '.ordewell/skills/staged/SKILL.md');

    const result = await checkPlanSkills(plan('draft', 'staged', 'kept'), plannedSkillLookup(at, workspace, { repos: ['.'], worktrees: true }));

    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      'Task "A": skill "draft" is not committed; commit .ordewell/skills/draft so task worktrees receive it.',
      'Task "A": skill "staged" is not committed; commit .ordewell/skills/staged so task worktrees receive it.',
    ]);
    expect(h.gitCalls.filter((args) => args[0] === 'ls-tree')).toHaveLength(1);
  });

  // git on Windows keeps a junction as the folder it opens, not as a link.
  describe.skipIf(process.platform === 'win32')('a linked skill folder', () => {
    const check = () => checkPlanSkills(plan('linked'), plannedSkillLookup(at, workspace, { repos: ['.'], worktrees: true }));
    const warned = { errors: [], warnings: ['Task "A": skill "linked" is not committed; commit .ordewell/skills/linked so task worktrees receive it.'] };
    const linkTo = (target: string, name = 'linked') => {
      fs.mkdirSync(skillsOf(workspace), { recursive: true });
      fs.symlinkSync(target, path.join(skillsOf(workspace), name));
    };
    const inRepo = path.join('..', '..', 'elsewhere', 'linked');

    beforeEach(() => repo(workspace));

    it('draws no warning when the link and its target in the repository are committed', async () => {
      writeSkill(path.join(workspace, 'elsewhere'), 'linked', 'task', 'x');
      linkTo(inRepo);
      commit(workspace, 'elsewhere/linked/SKILL.md');
      commit(workspace, '.ordewell/skills/linked');

      expect(await check()).toEqual({ errors: [], warnings: [] });
    });

    it('is warned about when its target is outside the repository', async () => {
      const outside = tempDir('skills-outside-');
      writeSkill(outside, 'linked', 'task', 'x');
      linkTo(path.join(outside, 'linked'));
      commit(workspace, '.ordewell/skills/linked');

      expect(await check()).toEqual(warned);
    });

    it('is warned about when its target is not committed', async () => {
      writeSkill(path.join(workspace, 'elsewhere'), 'linked', 'task', 'x');
      linkTo(inRepo);
      commit(workspace, '.ordewell/skills/linked');

      expect(await check()).toEqual(warned);
    });

    it('is warned about when the link is not committed, or HEAD points it elsewhere', async () => {
      writeSkill(path.join(workspace, 'elsewhere'), 'linked', 'task', 'x');
      commit(workspace, 'elsewhere/linked/SKILL.md');
      linkTo(inRepo);
      expect(await check()).toEqual(warned);

      commit(workspace, '.ordewell/skills/linked');
      writeSkill(path.join(workspace, 'moved'), 'linked', 'task', 'x');
      commit(workspace, 'moved/linked/SKILL.md');
      fs.rmSync(path.join(skillsOf(workspace), 'linked'));
      linkTo(path.join('..', '..', 'moved', 'linked'));
      expect(await check()).toEqual(warned);
    });

    it('is warned about when a link it goes through is not committed', async () => {
      writeSkill(path.join(workspace, 'elsewhere'), 'linked', 'task', 'x');
      commit(workspace, 'elsewhere/linked/SKILL.md');
      fs.symlinkSync(path.join('elsewhere', 'linked'), path.join(workspace, 'through'));
      linkTo(path.join('..', '..', 'through'));
      commit(workspace, '.ordewell/skills/linked');
      expect(await check()).toEqual(warned);

      commit(workspace, 'through');
      expect(await check()).toEqual({ errors: [], warnings: [] });
    });

    it('is warned about when the chain is longer than the check follows, with its last link uncommitted', async () => {
      writeSkill(path.join(workspace, 'elsewhere'), 'linked', 'task', 'x');
      commit(workspace, 'elsewhere/linked/SKILL.md');
      linkTo(path.join('..', '..', 'x1'));
      commit(workspace, '.ordewell/skills/linked');
      for (let n = 1; n <= 8; n++) {
        fs.symlinkSync(n < 8 ? `x${n + 1}` : path.join('elsewhere', 'linked'), path.join(workspace, `x${n}`));
        if (n < 8) commit(workspace, `x${n}`);
      }

      expect(await check()).toEqual(warned);
    });
  });

  it('warns about a git-ignored workspace skill, and about one in an edit batch', async () => {
    repo(workspace);
    fs.writeFileSync(path.join(workspace, '.gitignore'), '.ordewell/\n');
    writeSkill(skillsOf(workspace), 'ignored', 'task', 'x');

    const result = await checkOpSkills([{ op: 'update', taskId: '#1', changes: { skills: ['ignored'] } }], plannedSkillLookup(at, workspace, { repos: ['.'], worktrees: true }));

    expect(result.warnings).toEqual(['op 1 (update): skill "ignored" is not committed; commit .ordewell/skills/ignored so task worktrees receive it.']);
  });

  it('says nothing about commits when tasks run in the workspace itself', async () => {
    repo(workspace);
    writeSkill(skillsOf(workspace), 'draft', 'task', 'x');

    expect(await checkPlanSkills(plan('draft'), plannedSkillLookup(at, workspace, { repos: ['.'], worktrees: false }))).toEqual({ errors: [], warnings: [] });
  });

  it('says nothing about a global skill', async () => {
    repo(workspace);
    writeSkill(globalSkills(), 'tdd', 'task', 'x');

    expect((await checkPlanSkills(plan('tdd'), plannedSkillLookup(at, workspace, { repos: ['.'], worktrees: true }))).warnings).toEqual([]);
  });

  it('in a repo group, finds a repo\'s skill and names the folder to commit in that repo; the group root\'s own needs none', async () => {
    repo(path.join(workspace, 'api'));
    repo(path.join(workspace, 'web'));
    writeSkill(skillsOf(workspace), 'root-skill', 'task', 'x');
    writeSkill(skillsOf(path.join(workspace, 'web')), 'web-draft', 'task', 'x');
    writeSkill(skillsOf(path.join(workspace, 'api')), 'api-kept', 'task', 'x');
    commit(path.join(workspace, 'api'), '.ordewell/skills/api-kept/SKILL.md');
    const layout = { repos: ['api', 'web'], worktrees: true };

    const result = await checkPlanSkills(plan('root-skill', 'web-draft', 'api-kept', 'later'), plannedSkillLookup(at, workspace, layout));

    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      'Task "A": skill "web-draft" is not committed; commit web/.ordewell/skills/web-draft so task worktrees receive it.',
      expect.stringMatching(/^Task "A": skill "later" not found/),
    ]);
    expect(h.gitCalls.filter((args) => args[0] === 'ls-tree')).toHaveLength(2);
  });

  it('in a repo group run in the workspace, reads each repo\'s folder there, as a spawn there does, and asks for no commit', async () => {
    repo(path.join(workspace, 'api'));
    writeSkill(skillsOf(path.join(workspace, 'api')), 'api-skill', 'task', 'x');

    const lookup = plannedSkillLookup(at, workspace, { repos: ['api'], worktrees: false });

    expect(lookup.findSkill('api-skill')?.path).toBe(path.join(skillsOf(path.join(workspace, 'api')), 'api-skill', 'SKILL.md'));
    expect(lookup.listSkills().map((s) => s.name)).toContain('api-skill');
    expect(lookup.searchedDirs()).toEqual([globalSkills(), skillsOf(workspace), skillsOf(path.join(workspace, 'api'))]);
    expect(await checkPlanSkills(plan('api-skill'), lookup)).toEqual({ errors: [], warnings: [] });
  });
});

describe('the skills field', () => {
  it('is parsed per task, a subtask keeping its own and never inheriting its parent\'s', () => {
    const [task] = parsePlanJson(JSON.stringify({
      tasks: [{
        id: 'a', title: 'A', sliceType: 'AFK', autonomy: 'AFK', skills: [' tdd ', 'tdd', 7, ''],
        subtasks: [{ id: 'a1', title: 'A1', sliceType: 'AFK', autonomy: 'AFK' }, { id: 'a2', title: 'A2', sliceType: 'AFK', autonomy: 'AFK', skills: ['deploy'] }],
      }],
    }), ['claude-code']);

    expect(task.skills).toEqual(['tdd']);
    expect(task.subtasks[0].skills).toBeUndefined();
    expect(task.subtasks[1].skills).toEqual(['deploy']);
  });

  it('keeps what parsing dropped for the plan check to warn about, subtasks included, and nothing for a task made in code', async () => {
    const tasks = parsePlanJson(JSON.stringify({
      tasks: [{
        id: 'a', title: 'A', sliceType: 'AFK', autonomy: 'AFK', skills: ['Bad Name!', 'tdd'],
        subtasks: [{ id: 'a1', title: 'A1', sliceType: 'AFK', autonomy: 'AFK', skills: ['ok_1', '-no', 7] }],
      }],
    }), ['claude-code']);
    const lookup = { findSkill: () => undefined, searchedDirs: () => [] };

    const { warnings } = await checkPlanSkills(tasks, lookup);
    const fromCode = await checkPlanSkills([createTask({ id: 'b', title: 'B', skills: ['tdd'] })], lookup);

    expect(warnings).toEqual([
      expect.stringContaining('Task "A": "Bad Name!" is not a valid skill name'),
      expect.stringContaining('Task "A": skill "tdd" not found'),
      expect.stringContaining('Task "A1": "-no" is not a valid skill name'),
      expect.stringContaining('Task "A1": skill "ok_1" not found'),
    ]);
    expect(tasks[0].subtasks[0].skills).toEqual(['ok_1']);
    expect(fromCode.warnings).toEqual([expect.stringContaining('skill "tdd" not found')]);
  });

  it('is changed, cleared, merged and split by plan edits', () => {
    const plan = [
      createTask({ id: 'a', order: 1, title: 'A', prompt: 'a', skills: ['tdd'] }),
      createTask({ id: 'b', order: 2, title: 'B', prompt: 'b', skills: ['deploy'] }),
    ];

    const updated = applyTaskOps(plan, [{ op: 'update', taskId: '#1', changes: { skills: ['tdd', 'docs'] } }], ['claude-code']);
    const cleared = applyTaskOps(plan, [{ op: 'update', taskId: '#1', changes: { skills: [] } }], ['claude-code']);
    const merged = applyTaskOps(plan, [{ op: 'merge', taskIds: ['#1', '#2'], merged: { title: 'AB' } }], ['claude-code']);
    const split = applyTaskOps(plan, [{ op: 'split', taskId: '#2', parts: [{ title: 'B1' }, { title: 'B2', skills: ['tdd'] }] }], ['claude-code']);

    expect(updated.tasks[0].skills).toEqual(['tdd', 'docs']);
    expect(cleared.tasks[0].skills).toBeUndefined();
    expect(merged.tasks[0].skills).toEqual(['tdd', 'deploy']);
    expect(split.tasks.map((t) => [t.title, t.skills])).toEqual([['A', ['tdd']], ['B1', ['deploy']], ['B2', ['tdd']]]);
  });

  it('keeps what a merge or split inherits unless the edit names skills or clears them with []', () => {
    const plan = [
      createTask({ id: 'a', order: 1, title: 'A', prompt: 'a', skills: ['tdd'] }),
      createTask({ id: 'b', order: 2, title: 'B', prompt: 'b', skills: ['deploy'] }),
    ];
    const merged = (skills: unknown) => applyTaskOps(plan, [{ op: 'merge', taskIds: ['#1', '#2'], merged: { title: 'AB', skills } as never }], ['claude-code']).tasks[0].skills;
    const split = (skills: unknown) => applyTaskOps(plan, [{ op: 'split', taskId: '#2', parts: [{ title: 'B1', skills } as never, { title: 'B2' }] }], ['claude-code']).tasks[1].skills;

    expect([merged('tdd'), merged([7]), merged([]), merged(['docs'])]).toEqual([['tdd', 'deploy'], ['tdd', 'deploy'], undefined, ['docs']]);
    expect([split('tdd'), split({}), split([]), split(['docs'])]).toEqual([['deploy'], ['deploy'], undefined, ['docs']]);
  });

  it('keeps only names a skill could have, lower-cased as /name parses them', () => {
    expect(skillNames(['TDD', '../../etc', '/abs', 'a/b', '..', '.hidden', 'pr_style-2', ' Docs '])).toEqual(['tdd', 'pr_style-2', 'docs']);
    expect(skillNames(['../x'])).toBeUndefined();
  });

  it('survives a reload of the saved plan and travels on the wire', () => {
    const task = createTask({ id: 'a', title: 'A', skills: ['tdd'], subtasks: [createTask({ id: 'a1', title: 'A1', skills: ['deploy'] })] });
    const store = new PlanStore();
    store.load(JSON.parse(JSON.stringify([task])), ['claude-code']);

    expect(store.get('a')?.skills).toEqual(['tdd']);
    expect(store.get('a1')?.skills).toEqual(['deploy']);
    expect(serializeTask(task)).toMatchObject({ skills: ['tdd'], subtasks: [{ skills: ['deploy'] }] });
    expect(serializeTask(createTask({ id: 'b' }))).not.toHaveProperty('skills');
  });

  it('keeps what an attempt was given when a planner rewrite restates the task', () => {
    const snapshot = [{ name: 'tdd', source: 'global' as const, path: '/g/tdd/SKILL.md', content: 'x' }];
    const ran = { ...createTask({ id: 'a', title: 'A', status: 'failed', skills: ['tdd'] }), attemptSkills: snapshot };

    const [rewritten] = keepExecutionState([ran], [createTask({ id: 'a', title: 'A again', skills: ['tdd'] })]);

    expect(rewritten.attemptSkills).toEqual(snapshot);
  });
});

describe('a name dropped as no skill\'s', () => {
  const lookup = { findSkill: () => undefined, searchedDirs: () => [] };

  it('is never dropped silently from a planner\'s edit: each one is a warning, the valid names still checked', async () => {
    const result = await checkOpSkills([
      { op: 'update', taskId: '#1', changes: { skills: ['pr.review', ' PR/x ', 'later', 7, ''] as never } },
      { op: 'add', task: { title: 'C', skills: ['../up'] } },
    ], lookup);

    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      'op 1 (update): "pr.review" is not a valid skill name (lowercase letters, digits, "-" and "_", starting with a letter or digit), so it was not attached.',
      'op 1 (update): "PR/x" is not a valid skill name (lowercase letters, digits, "-" and "_", starting with a letter or digit), so it was not attached.',
      expect.stringMatching(/^op 1 \(update\): skill "later" not found/),
      'op 2 (add): "../up" is not a valid skill name (lowercase letters, digits, "-" and "_", starting with a letter or digit), so it was not attached.',
    ]);
  });

  it('is never dropped silently from a hand-set list either', async () => {
    expect((await checkTaskSkillsEdit({ id: 'a', title: 'A' }, ['Pr.Review'], lookup)).warnings).toEqual([
      'Task "A": "Pr.Review" is not a valid skill name (lowercase letters, digits, "-" and "_", starting with a letter or digit), so it was not attached.',
    ]);
  });
});

describe('the skill size cap', () => {
  const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

  it('counts the words of the body that reaches the runner, not the frontmatter', () => {
    writeSkill(skillsOf(workspace), 'small', 'task', 'one two\nthree\n');

    expect(skillWords(createSkillsService(workspace).findSkill('small')!)).toBe(3);
  });

  it('refuses at plan check a task skill over the cap, naming its size and the cap, but not one at it', async () => {
    writeSkill(skillsOf(workspace), 'fits', 'task', words(SKILL_WORD_CAP));
    writeSkill(skillsOf(workspace), 'huge', 'task', words(SKILL_WORD_CAP + 1));
    const lookup = createSkillsService(workspace);
    const mk = (skill: string) => createTask({ title: 'T', description: 'd', skills: [skill] });

    expect((await checkPlanSkills([mk('fits')], lookup)).errors).toEqual([]);
    const { errors } = await checkPlanSkills([mk('huge')], lookup);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain(`"huge" is ${SKILL_WORD_CAP + 1} words, over the ${SKILL_WORD_CAP}-word cap`);
  });

  it('refuses it at spawn too, and never truncates', () => {
    writeSkill(skillsOf(worktree), 'huge', 'task', words(SKILL_WORD_CAP + 1));

    expect(() => resolveTaskSkills({ title: 'Ship', skills: ['huge'] }, createSkillsService(worktree))).toThrow(
      `"huge" is ${SKILL_WORD_CAP + 1} words, over the ${SKILL_WORD_CAP}-word cap`,
    );
  });

  it('ships every built-in under the cap', () => {
    h.builtinDir = path.resolve(__dirname, '..', '..', '..', 'skills');
    const skills = createSkillsService(workspace);
    for (const name of BUILTIN_SKILL_NAMES) expect(skillTooLarge(skills.findSkill(name)!), name).toBeUndefined();
  });
});
