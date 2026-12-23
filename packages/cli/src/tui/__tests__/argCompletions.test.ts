import { describe, it, expect } from 'vitest';
import { argCompletions, type ArgContext } from '../slash';
import { HANDOFF_ACTIONS } from '../handoff';

const ctx: ArgContext = {
  runners: [
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'opencode', name: 'OpenCode' },
  ],
  tasks: [
    { id: 'aaa-111', order: 1, title: 'Scaffold', type: 'ai', status: 'completed' },
    { id: 'bbb-222', order: 2, title: 'Build API', type: 'ai', status: 'failed', subtasks: [{ id: 'ccc-333', order: 1, title: 'Routes', type: 'ai', status: 'pending' }] },
    { id: 'ddd-444', order: 3, title: 'Deploy', type: 'ai', status: 'awaiting_user', awaitingReason: 'checkpoint' },
  ],
};

/** What Tab would offer for `text` typed with the caret at its end. */
const offered = (text: string, over: Partial<ArgContext> = {}) => argCompletions(text, text.length, { ...ctx, ...over })?.values ?? [];

describe('argCompletions: runners', () => {
  it('/login completes a runner id by prefix, case-insensitively', () => {
    expect(offered('/login cl')).toEqual(['claude-code']);
    expect(offered('/login CO')).toEqual(['codex']);
  });

  it('matches the display name too, as matchRunner accepts it, and offers the id', () => {
    expect(offered('/login claude c')).toEqual(['claude-code']);
  });

  it('lists every runner for an empty first argument', () => {
    expect(offered('/login ')).toEqual(['claude-code', 'codex', 'opencode']);
  });

  it('replaces the word being typed, from its first character', () => {
    expect(argCompletions('/login cl', 9, ctx)?.start).toBe(7);
  });

  it('/runners completes the id, then on and off', () => {
    expect(offered('/runners op')).toEqual(['opencode']);
    expect(offered('/runners codex ')).toEqual(['on', 'off']);
    expect(offered('/runners codex o')).toEqual(['on', 'off']);
    expect(offered('/runners codex of')).toEqual(['off']);
    expect(offered('/runners codex off ')).toEqual([]);
  });
});

describe('argCompletions: /allowlist', () => {
  it('completes set and clear, then a runner id', () => {
    expect(offered('/allowlist ')).toEqual(['set', 'clear']);
    expect(offered('/allowlist se')).toEqual(['set']);
    expect(offered('/allowlist set co')).toEqual(['codex']);
    expect(offered('/allowlist clear c')).toEqual(['claude-code', 'codex']);
  });

  it('offers nothing after the runner, where model ids are typed', () => {
    expect(offered('/allowlist set codex ')).toEqual([]);
    expect(offered('/allowlist show ')).toEqual([]);
  });
});

describe('argCompletions: /key-set', () => {
  it('completes provider names and the two search backends', () => {
    expect(offered('/key-set anth')).toContain('anthropic');
    expect(offered('/key-set br')).toEqual(['brave']);
    expect(offered('/key-set sear')).toEqual(['searxng']);
  });

  it('never completes anything once the provider is typed: the next word is a secret', () => {
    expect(offered('/key-set openai ')).toEqual([]);
    expect(offered('/key-set openai sk-abc')).toEqual([]);
    expect(offered('/key-set brave BS')).toEqual([]);
    expect(offered('/key-set searxng https://x.example k')).toEqual([]);
    expect(offered('/key-set set ')).toEqual([]);
  });

  it('works through the deprecated /key alias', () => {
    expect(offered('/key br')).toEqual(['brave']);
    expect(offered('/key openai sk-')).toEqual([]);
  });
});

describe('argCompletions: /planner', () => {
  it('completes planner backends, and the /model alias does too', () => {
    expect(offered('/planner anth')).toContain('anthropic');
    expect(offered('/model anth')).toContain('anthropic');
    expect(offered('/planner zzz')).toEqual([]);
  });

  it('takes no second argument', () => {
    expect(offered('/planner anthropic ')).toEqual([]);
  });
});

describe('argCompletions: fixed choices', () => {
  it('/merge, /mouse and /decisions', () => {
    expect(offered('/merge ')).toEqual(['review', 'discard', 'cleanup']);
    expect(offered('/merge ')).toEqual(HANDOFF_ACTIONS.filter((a) => a.id !== 'merge').map((a) => a.id));
    expect(offered('/merge d')).toEqual(['discard']);
    expect(offered('/mouse o')).toEqual(['on', 'off']);
    expect(offered('/decisions a')).toEqual(['all']);
    expect(offered('/handoff cl')).toEqual(['cleanup']);
  });

  it('/compact offers retry and /resend offers cancel, for the first word only', () => {
    expect(offered('/compact ')).toEqual(['retry']);
    expect(offered('/compact r')).toEqual(['retry']);
    expect(offered('/compact retry ')).toEqual([]);
    expect(offered('/resend ')).toEqual(['cancel']);
    expect(offered('/resend cancel ')).toEqual([]);
  });

  it('commands that take no arguments complete nothing', () => {
    for (const c of ['/accounts ', '/refresh ', '/settings ', '/help ', '/quit ']) expect(offered(c)).toEqual([]);
  });
});

describe('argCompletions: task ids', () => {
  it('offers the plan pane label of each task, subtasks included', () => {
    expect(offered('/open ')).toEqual(expect.arrayContaining(['1', '2', '2.1', '3']));
    expect(offered('/open ')).toHaveLength(4);
  });

  it('matches a prefix of the id or the title and offers what resolveUserTaskRef takes', () => {
    expect(offered('/skip bbb')).toEqual(['2']);
    expect(offered('/skip dep')).toEqual(['3']);
    expect(offered('/skip 2.')).toEqual(['2.1']);
  });

  it('puts the tasks a command makes sense for first, and still offers the rest', () => {
    expect(offered('/retry ')[0]).toBe('2');
    expect(offered('/retry ')).toHaveLength(4);
    expect(offered('/uncomplete ')[0]).toBe('1');
    expect(offered('/checkpoint ')[0]).toBe('3');
  });

  it('puts no failed manual task first for /retry, since core offers it none', () => {
    const tasks: ArgContext['tasks'] = [
      { id: 'a', order: 1, title: 'Sign the contract', type: 'user', status: 'failed' },
      { id: 'b', order: 2, title: 'Build', type: 'ai', status: 'failed' },
    ];
    expect(offered('/retry ', { tasks })).toEqual(['2', '1']);
  });

  it('every task-id command completes ids, and aliases are not needed', () => {
    for (const c of ['skip', 'retry', 'cancel', 'complete', 'uncomplete', 'revert', 'force-start', 'continue', 'open', 'checkpoint']) {
      expect(offered(`/${c} 3`), c).toContain('3');
    }
  });

  it('/checkpoint completes approve and reject second, nothing after', () => {
    expect(offered('/checkpoint 3 ')).toEqual(['approve', 'reject']);
    expect(offered('/checkpoint 3 rej')).toEqual(['reject']);
    expect(offered('/checkpoint 3 reject becau')).toEqual([]);
  });

  it('/continue takes a message after the id: nothing there', () => {
    expect(offered('/continue 3 ')).toEqual([]);
  });
});

describe('argCompletions: /resume-run', () => {
  it('takes no argument, so it offers none, not even a task', () => {
    expect(offered('/resume-run ')).toEqual([]);
    expect(offered('/resume-run 2')).toEqual([]);
  });
});

describe('argCompletions: when nothing applies', () => {
  it('an unknown command, plain text and a bare name yield nothing', () => {
    expect(offered('/nope ')).toEqual([]);
    expect(offered('login cl')).toEqual([]);
    expect(offered('/login')).toEqual([]);
    expect(offered('')).toEqual([]);
  });

  it('a caret in the middle of a word, or before the arguments, yields nothing', () => {
    expect(argCompletions('/login claude', 10, ctx)).toBeNull();
    expect(argCompletions('/login cl', 4, ctx)).toBeNull();
  });

  it('completes the word at the caret when text follows after a space', () => {
    expect(argCompletions('/login cl later', 9, ctx)?.values).toEqual(['claude-code']);
  });
});
