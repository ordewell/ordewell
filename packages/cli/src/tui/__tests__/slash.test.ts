import { describe, it, expect, afterEach } from 'vitest';
import {
  parseSlash, SLASH_COMMANDS, findCommand, completions, registerSkillCommands,
  slashTokens, activeToken, skillMatchKind, tokenCompletions,
  slashCommandTable, canonicalCommandName, COMMAND_ALIASES, listedNow, listingContext, renamedNotice, composerCompletions, parseRunnerCommand,
} from '../slash';

describe('parseSlash', () => {
  it('returns null for text that is not a slash command', () => {
    expect(parseSlash('add a login page')).toBeNull();
  });

  it('splits a command into its name and arguments', () => {
    expect(parseSlash('  /task-model 2 deepseek/deepseek-v4-flash ')).toEqual({
      name: 'task-model',
      args: ['2', 'deepseek/deepseek-v4-flash'],
    });
  });

  it('treats a bare slash as ordinary text', () => {
    expect(parseSlash('/')).toBeNull();
  });
});

describe('SLASH_COMMANDS', () => {
  // Feature-parity contract with the VS Code extension (issue #24). Every
  // capability the webview exposes must be reachable from the TUI.
  const REQUIRED = [
    'help', 'planner', 'key-set', 'allowlist', 'refresh', 'login',
    // No save and no load: sessions persist as they change, and /sessions loads one.
    'sessions', 'new', 'delete',
    'runners', 'settings',
    // No 'plan': typing the goal starts planning, so an alias would only
    // shadow /planner on completion.
    'run', 'stop', 'approve',
    // Kept: an empty plan hides the plan pane, so no `a` key reaches it to add the first task.
    'add-task', 'complete', 'revert', 'skip', 'retry', 'cancel', 'force-start',
    'quit',
  ];

  // Each has a route that is not a command: the plan pane's keys assign and
  // edit a task (R o e M D K O, a, d), /sessions loads one, and a session saves itself.
  it.each(['remove-task', 'save', 'load', 'task-runner', 'task-model', 'task-effort', 'task-mode', 'task-deps', 'task-skills', 'task-ops'])(
    'no longer exposes /%s',
    (name) => {
      expect(findCommand(name)).toBeUndefined();
      expect(SLASH_COMMANDS.map((c) => c.name)).not.toContain(name);
    },
  );

  it.each(REQUIRED)('exposes /%s', (name) => {
    expect(findCommand(name)).toBeDefined();
  });

  // `/settings` and `/planner` cover these; one command per value only made
  // the surface larger than the thing it described.
  it.each(['auto', 'supervisor', 'automerge', 'autorun', 'research', 'parallel', 'planner-effort'])(
    'no longer exposes /%s',
    (name) => {
      expect(findCommand(name)).toBeUndefined();
    },
  );

  it('gives every command a usage string and a description', () => {
    for (const cmd of SLASH_COMMANDS) {
      expect(cmd.usage, cmd.name).toMatch(/^\//);
      expect(cmd.description.length, cmd.name).toBeGreaterThan(0);
    }
  });

  it('has no duplicate command names', () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('completions', () => {
  it('lists every command for a bare slash', () => {
    // The built-in table plus its aliases: /resume is offered too, right after
    // /sessions, so a synonym is discoverable where its target is.
    expect(completions('/')).toHaveLength(slashCommandTable().length);
  });

  it('filters by prefix', () => {
    const names = completions('/re').map((c) => c.name);
    expect(names).toContain('refresh');
    expect(names).not.toContain('verify');
  });

  // Tab takes the first match, so a redundant `/plan` would make `/planner`
  // unreachable by prefix — the reason it is not a command.
  it('leads with /planner once the user has typed "/plan"', () => {
    expect(completions('/plan')[0].name).toBe('planner');
  });

  it('returns nothing when the text is not a command', () => {
    expect(completions('build me an app')).toEqual([]);
  });

  // Command names only: what follows the name is `argCompletions`' (argCompletions.test.ts).
  it('stops suggesting command names once the name is complete and args are being typed', () => {
    expect(completions('/continue 2 gpt')).toEqual([]);
    expect(completions('/login cl')).toEqual([]);
  });
});

describe('registerSkillCommands', () => {
  afterEach(() => registerSkillCommands([]));

  it('adds a discovered skill to completions', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(completions('/gri').map((c) => c.name)).toContain('grilling');
  });

  it('marks a skill command as such, distinct from a built-in', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(findCommand('grilling')).toMatchObject({ source: 'skill', description: 'Grill the plan' });
    expect(findCommand('help')?.source).toBeUndefined();
  });

  it('a skill name colliding with a built-in loses — the built-in still wins', () => {
    registerSkillCommands([{ name: 'help', description: 'A skill pretending to be help' }]);
    expect(findCommand('help')?.source).toBeUndefined();
    expect(completions('/help').filter((c) => c.name === 'help')).toHaveLength(1);
  });

  it('lists user-invocable skills of both kinds, marking a task skill, and hides a model-only one', () => {
    registerSkillCommands([
      { name: 'grilling', description: 'Grill the plan', appliesTo: 'planner', userInvocable: true },
      { name: 'tdd', description: 'Test first', appliesTo: 'task', userInvocable: true },
      { name: 'secret', description: 'Model only', appliesTo: 'task', userInvocable: false },
    ]);
    expect(completions('/').filter((c) => c.source === 'skill').map((c) => [c.name, c.description])).toEqual([
      ['grilling', 'Grill the plan'],
      ['tdd', 'task skill · Test first'],
    ]);
    expect(findCommand('secret')).toBeUndefined();
    expect(skillMatchKind('secret')).toBeNull();
  });

  it('does not leak into the built-in help listing', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(SLASH_COMMANDS.some((c) => c.name === 'grilling')).toBe(false);
  });
});

describe('slashTokens', () => {
  it('finds a leading token', () => {
    expect(slashTokens('/grilling')).toEqual([{ start: 0, end: 9, name: 'grilling', nameEnd: 9 }]);
  });

  it('finds a token in the middle of a sentence, bounded by whitespace', () => {
    const tokens = slashTokens('explain this /grilling please');
    expect(tokens).toEqual([{ start: 13, end: 22, name: 'grilling', nameEnd: 22 }]);
  });

  it('finds every distinct token in a message', () => {
    const tokens = slashTokens('/grilling this and /to-spec that');
    expect(tokens.map((t) => t.name)).toEqual(['grilling', 'to-spec']);
  });

  it('strips trailing punctuation from name and nameEnd, keeping it out of the matched range', () => {
    const [token] = slashTokens('use /grilling, please');
    expect(token.name).toBe('grilling');
    expect(token.nameEnd).toBe(token.end - 1); // the comma sits just past nameEnd
  });

  it('does not treat a "/" glued to the previous word as a token', () => {
    expect(slashTokens('hello/grilling')).toEqual([]);
  });

  it('captures a path-like run as one non-matching token (no letters-only name to strip)', () => {
    expect(slashTokens('see /usr/bin/foo for details')).toEqual([
      { start: 4, end: 16, name: 'usr/bin/foo', nameEnd: 16 },
    ]);
  });
});

describe('activeToken', () => {
  it('finds the token the caret sits immediately after', () => {
    const token = activeToken('explain this /gri', 'explain this /gri'.length);
    expect(token?.name).toBe('gri');
  });

  it('is null once the caret has moved past the token', () => {
    expect(activeToken('/grilling now', 13)).toBeNull();
  });

  it('is null when there is no token at all', () => {
    expect(activeToken('just a normal question', 5)).toBeNull();
  });
});

describe('skillMatchKind', () => {
  afterEach(() => registerSkillCommands([]));

  it('is "exact" for a full discovered-skill name', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(skillMatchKind('grilling')).toBe('exact');
  });

  it('is "prefix" for a live-typed prefix of a discovered skill', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(skillMatchKind('gri')).toBe('prefix');
  });

  it('is null for a built-in command, even one tagged category "skills"', () => {
    expect(skillMatchKind('verify')).toBeNull();
  });

  it('is null for text that names nothing discovered', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(skillMatchKind('grix')).toBeNull();
  });

  it('is null for an empty name', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    expect(skillMatchKind('')).toBeNull();
  });
});

describe('tokenCompletions', () => {
  afterEach(() => registerSkillCommands([]));

  it('offers the combined built-in+skill list for a token at the start of the buffer', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    const names = tokenCompletions({ start: 0, end: 4, name: 'gri', nameEnd: 4 }).map((c) => c.name);
    expect(names).toContain('grilling');
  });

  it('offers skills only for a token elsewhere in the buffer', () => {
    registerSkillCommands([{ name: 'grilling', description: 'Grill the plan' }]);
    const names = tokenCompletions({ start: 8, end: 12, name: 'gri', nameEnd: 12 }).map((c) => c.name);
    expect(names).toEqual(['grilling']);
  });

  it('excludes a built-in even when its name matches the prefix, once mid-prompt', () => {
    const names = tokenCompletions({ start: 8, end: 11, name: 've', nameEnd: 11 }).map((c) => c.name);
    expect(names).not.toContain('verify');
  });
});

describe('/mouse', () => {
  // The sheet is where the trade is discoverable, and the trade changed:
  // capture no longer costs the user their selection, it moves it into the app.
  it('describes capture as pane selection rather than as losing selection', () => {
    const description = findCommand('mouse')!.description;
    expect(description).toMatch(/pane/i);
    expect(description).toMatch(/select/i);
  });

  // Selection is per-pane only where the panes share rows. The composer is
  // chrome across the frame, and the sheet has to say so, or a user who drags
  // it and gets the whole line reads the old label as a promise it broke.
  it('says the composer is selected whole rather than per pane', () => {
    const description = findCommand('mouse')!.description;
    expect(description).toMatch(/body/i);
    expect(description).toMatch(/composer/i);
    expect(description).toMatch(/on/);
    expect(description).toMatch(/off/);
  });
});


describe('command aliases', () => {
  afterEach(() => registerSkillCommands([]));

  it('resolves /resume to the canonical /sessions command', () => {
    expect(canonicalCommandName('resume')).toBe('sessions');
    expect(canonicalCommandName('/resume')).toBe('sessions');
    expect(canonicalCommandName('sessions')).toBe('sessions');
  });

  it('offers /resume in completion, right after /sessions', () => {
    expect(completions('/res').map((c) => c.name)).toContain('resume');
    const table = slashCommandTable().map((c) => c.name);
    expect(table.indexOf('resume')).toBe(table.indexOf('sessions') + 1);
  });

  it('renders /resume as an alias of /sessions that opens a saved session', () => {
    const alias = slashCommandTable().find((c) => c.name === 'resume');
    expect(alias?.usage).toBe('/resume');
    expect(alias?.description).toMatch(/alias for \/sessions/i);
    expect(alias?.description).toMatch(/saved session/i);
  });

  it('keeps /resume the first completion for "/resume", though /resume-run starts with it', () => {
    expect(completions('/resume').map((c) => c.name).slice(0, 2)).toEqual(['resume', 'resume-run']);
  });

  it('offers /resume-run, a command of its own that is not an alias of /sessions', () => {
    expect(canonicalCommandName('resume-run')).toBe('resume-run');
    expect(completions('/resume-').map((c) => c.name)).toEqual(['resume-run']);
    const command = findCommand('resume-run');
    expect(command?.usage).toBe('/resume-run');
    expect(command?.description).toMatch(/restart/i);
    expect(command?.description).not.toContain('\u2014');
  });

  it('a skill named resume may not shadow the built-in alias', () => {
    registerSkillCommands([{ name: 'resume', description: 'A skill pretending to be resume' }]);
    expect(findCommand('resume')?.source).toBeUndefined();
    expect(completions('/resume').filter((c) => c.name === 'resume')).toHaveLength(1);
  });
});

describe('task-chat boundary', () => {
  it("a task chat's /resume stays the runner's own command, not the planner alias", () => {
    // The raw name reaches the runner unchanged — no alias resolution here.
    expect(parseRunnerCommand('/resume 3')).toEqual({ name: 'resume', args: '3' });
    const runner = [{ name: 'resume' }] as unknown as Parameters<typeof composerCompletions>[1];
    const token = { start: 0, end: 7, name: 'res', nameEnd: 7 };
    expect(composerCompletions(token, runner)).toEqual(['resume']);
    // The planner's alias lives only in the built-in table; a runner-less chat
    // still offers it, so the two surfaces stay distinct by construction.
    expect(composerCompletions(token, null)).toContain('resume');
  });
});

describe('/model, a plain alias of /planner', () => {
  it('resolves to /planner', () => {
    expect(canonicalCommandName('/model')).toBe('planner');
  });

  it('completes on /mo, right after /planner, described as the planner pick', () => {
    expect(completions('/mo').map((c) => c.name)).toContain('model');
    const table = slashCommandTable().map((c) => c.name);
    expect(table.indexOf('model')).toBe(table.indexOf('planner') + 1);
    expect(slashCommandTable().find((c) => c.name === 'model')?.description).toMatch(/alias for \/planner.*planner/i);
  });

  it('is not deprecated and leaves /pl, /pla and /task-model alone', () => {
    expect(slashCommandTable().find((c) => c.name === 'model')?.description).not.toMatch(/deprecated/i);
    expect(renamedNotice('/model')).toBeNull();
    expect(completions('/pl').map((c) => c.name)).not.toContain('model');
    expect(completions('/pla').map((c) => c.name)).not.toContain('model');
    expect(canonicalCommandName('planner')).toBe('planner');
  });
});

describe('/merge and its deprecated alias /handoff', () => {
  it('lists /merge as the command that lands a run, showing all four actions', () => {
    const merge = SLASH_COMMANDS.find((c) => c.name === 'merge');
    expect(merge?.usage).toBe('/merge [review|discard|cleanup]');
    expect(merge?.description).toMatch(/merge/i);
    expect(SLASH_COMMANDS.map((c) => c.name)).not.toContain('handoff');
  });

  it('keeps /handoff as a hidden alias of /merge that says in one line what it is now', () => {
    expect(canonicalCommandName('/handoff')).toBe('merge');
    expect(findCommand('handoff')).toBeDefined();
    expect(renamedNotice('/handoff')).toBe('`/handoff` is now `/merge`.');
    expect(slashCommandTable().map((c) => c.name)).not.toContain('handoff');
    expect(completions('/hand').map((c) => c.name)).not.toContain('handoff');
  });

  it('a skill named handoff or merge may not shadow them', () => {
    registerSkillCommands([
      { name: 'handoff', description: 'A skill pretending to be handoff' },
      { name: 'merge', description: 'A skill pretending to be merge' },
    ]);
    expect(findCommand('handoff')?.source).toBeUndefined();
    expect(findCommand('merge')?.source).toBeUndefined();
    registerSkillCommands([]);
  });
});

describe('/key-set and its deprecated alias /key', () => {
  it('lists /key-set, the name every surface uses, with the provider and key it takes', () => {
    const keySet = SLASH_COMMANDS.find((c) => c.name === 'key-set');
    expect(keySet?.usage).toBe('/key-set [<provider> [<key>]]');
    expect(SLASH_COMMANDS.map((c) => c.name)).not.toContain('key');
  });

  it('keeps /key as a hidden alias of /key-set that says in one line what it is now', () => {
    expect(canonicalCommandName('/key')).toBe('key-set');
    expect(findCommand('key')).toBeDefined();
    expect(renamedNotice('/key')).toBe('`/key` is now `/key-set`.');
    expect(slashCommandTable().map((c) => c.name)).not.toContain('key');
    expect(completions('/key').map((c) => c.name)).toEqual(['key-set']);
  });
});

describe('/approve, a hidden alias of /run', () => {
  it('runs as /run and says in one line that it is now /run', () => {
    expect(canonicalCommandName('/approve')).toBe('run');
    expect(findCommand('approve')).toBeDefined();
    expect(renamedNotice('/approve')).toBe('`/approve` is now `/run`.');
  });

  it('is listed in no help or menu', () => {
    expect(slashCommandTable().map((c) => c.name)).not.toContain('approve');
    expect(completions('/a').map((c) => c.name)).not.toContain('approve');
  });

  it('a skill named approve may not take it', () => {
    registerSkillCommands([{ name: 'approve', description: 'A skill pretending to be approve' }]);
    expect(findCommand('approve')?.source).toBeUndefined();
    registerSkillCommands([]);
  });
});

describe('every deprecated alias', () => {
  it.each(COMMAND_ALIASES.filter((a) => a.deprecated).map((a) => a.name))('/%s is hidden, still runs and cannot be shadowed by a skill', (name) => {
    expect(COMMAND_ALIASES.find((a) => a.name === name)?.hidden).toBe(true);
    expect(slashCommandTable().map((c) => c.name)).not.toContain(name);
    expect(completions('/').map((c) => c.name)).not.toContain(name);
    expect(findCommand(name)).toBeDefined();
    registerSkillCommands([{ name, description: 'A skill pretending to be it' }]);
    expect(findCommand(name)?.source).toBeUndefined();
    registerSkillCommands([]);
  });
});

describe('/resend, listed only while a planner turn waits on its usage limit', () => {
  const waiting = { resendPending: true };
  const idle = { resendPending: false };
  const token = (text: string) => activeToken(text, text.length)!;

  it('always runs when typed, whatever the state', () => {
    expect(findCommand('resend')).toBeDefined();
  });

  it('is offered to Tab and the grey hint only while a turn waits', () => {
    expect(composerCompletions(token('/res'), null, idle)).not.toContain('resend');
    expect(composerCompletions(token('/res'), null, waiting)).toContain('resend');
    expect(composerCompletions(token('/re'), null, idle)).toContain('refresh');
  });

  it('leaves completions() state-free, and the other commands unconditional', () => {
    expect(completions('/res').map((c) => c.name)).toContain('resend');
    expect(SLASH_COMMANDS.filter((c) => c.listedWhen).map((c) => c.name)).toEqual(['resend', 'plans']);
    expect(SLASH_COMMANDS.every((c) => listedNow(c, idle) === !c.listedWhen)).toBe(true);
  });

  it('is built from the TUI state by listingContext', () => {
    expect(listingContext({ plannerResend: null })).toEqual(idle);
    expect(listingContext({ plannerResend: { at: '2030-01-01T00:00:00Z' } })).toEqual(waiting);
  });
});
