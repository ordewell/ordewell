import { describe, expect, it } from 'vitest';
import { ApprovalPolicy } from '../ApprovalPolicy';
import { AcpAdapter } from '../harness/AcpAdapter';
import { MCP_REFUSED, readMcpCall } from '../harness/acpMcpCall';
import type { AcpProfile } from '../harness/acpProfiles';
import { acpAsk, acpRoles, decideRestricted } from '../harness/acpRoles';
import type { AcpToolCall } from '../harness/acpSchema';
import { ANTIGRAVITY_CLI_PROFILE } from '../harness/antigravityProfile';
import { CLINE_PROFILE } from '../harness/clineProfile';
import { CONNECTORS } from '../harness/connectors';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import { DEEPSEEK_HARNESS_PROFILE } from '../harness/deepseekHarnessProfile';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { KIMI_CODE_PROFILE } from '../harness/kimiProfile';
import { decidePlannerPermission } from '../harness/plannerPermissions';
import { QWEN_CODE_PROFILE } from '../harness/qwenProfile';

/**
 * A planner's calls of the user's own MCP servers, agent by agent (ADR-0026,
 * ADR-0060 R3): every profile says how its agent names one, or why Ordewell
 * reads none. The Copilot (1.0.129) and Qwen Code (0.26.6) calls are what the
 * installed agents sent for a small server of ours; whole planner turns of
 * each are replayed in `copilotCli.test.ts` and `qwenCode.test.ts`.
 */

const CWD = '/repo';
const PLANNER = { kind: 'planner' } as const;
const INPUT = { q: 'hi' };

const call = (fields: Record<string, unknown>): AcpToolCall => ({ toolCallId: 'c', status: 'pending', ...fields }) as AcpToolCall;
const askOf = (profile: AcpProfile, request: AcpToolCall, report?: AcpToolCall) => acpAsk(request, { profile, cwd: CWD, ...(report ? { report } : {}) });
/** The adapter's answer, or undefined for a call put to the person. The envelope answers the rest, with nobody to ask here. */
const decided = async (profile: AcpProfile, request: AcpToolCall, report?: AcpToolCall) => {
  const ask = askOf(profile, request, report);
  return decideRestricted(report ? { request, report } : { request }, ask, PLANNER, profile)
    ?? (ask.kind === 'mcp' ? undefined : decidePlannerPermission(ask, {}, { workspaceRoot: CWD }));
};
const mcp = (server: string, tool: string) => ({ kind: 'mcp', scope: `mcp__${server}__${tool}`, tool, server });

/** Copilot's two messages about one call: the report with the server in its title and a kind guessed from the name, the request with the tool's own name. */
const copilot = (reported: string, tool: string, more: { kind?: string; request?: object; report?: object } = {}) => ({
  request: call({ title: tool, kind: 'other', rawInput: INPUT, ...more.request }),
  report: call({ title: reported, kind: more.kind ?? 'other', rawInput: INPUT, ...more.report }),
});
const qwen = (toolName: string, more: object = {}) => call({ title: JSON.stringify(INPUT), kind: 'other', content: [], locations: [], rawInput: INPUT, _meta: { toolName }, ...more });

describe('every ACP profile answers for the user\'s own MCP servers', () => {
  const PROFILES: AcpProfile[] = [
    COPILOT_CLI_PROFILE, QWEN_CODE_PROFILE, CLINE_PROFILE, GEMINI_CLI_PROFILE, CURSOR_AGENT_PROFILE, GOOSE_PROFILE,
    ANTIGRAVITY_CLI_PROFILE, DEEPSEEK_HARNESS_PROFILE, GROK_BUILD_PROFILE, KIMI_CODE_PROFILE,
  ];
  const lazy = call({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'probe', ToolName: 'run_job', Arguments: {} } });
  /** What a profile that reads MCP calls makes of one its agent sent; a new reader needs its own here. */
  const READ: Record<string, [request: AcpToolCall, report: AcpToolCall | undefined, ask: object]> = {
    'copilot-cli': [copilot('probe-run_job', 'run_job').request, copilot('probe-run_job', 'run_job').report, mcp('probe', 'run_job')],
    'qwen-code': [qwen('mcp__probe__run_job'), undefined, mcp('probe', 'run_job')],
    'antigravity-cli': [lazy, lazy, mcp('probe', 'run_job')],
    'cursor-agent': [call({ title: 'probe-run_job: run_job', kind: 'other' }), call({ title: 'MCP: tool', kind: 'other', rawInput: {} }), { kind: 'other', note: MCP_REFUSED.unshown }],
  };

  it('covers every ACP connector', () => {
    const acp = Object.entries(CONNECTORS).filter(([, connector]) => connector.create({ spawn: () => { throw new Error('not started here'); }, fetch }) instanceof AcpAdapter).map(([id]) => id);
    expect(PROFILES.map((profile) => profile.manifest.name).sort()).toEqual(acp.sort());
  });

  it.each(PROFILES.map((profile) => [profile.manifest.name, profile] as const))('%s', (name, profile) => {
    const { mcpTool } = profile;
    if (typeof mcpTool === 'function') {
      expect(READ[name], `${name} reads MCP calls, so it needs a recorded one here`).toBeDefined();
      const [request, report, ask] = READ[name];
      expect(askOf(profile, request, report)).toEqual(ask);
    } else {
      expect(mcpTool?.none ?? '', `${name} must read MCP calls or say why it does not`).toMatch(/\w+ \w+ \w+/);
    }
  });

  it('refuses at load a planner whose profile does neither', () => {
    expect(() => acpRoles({ ...QWEN_CODE_PROFILE, mcpTool: undefined })).toThrow(/does not say how it names a call of the user's own MCP servers/);
    expect(() => acpRoles({ ...QWEN_CODE_PROFILE, mcpTool: { none: ' ' } })).toThrow(/does not say/);
  });
});

describe('Copilot\'s calls of the user\'s MCP servers', () => {
  it.each([
    ['probe-list_items', 'list_items', 'other', 'probe'],
    // Copilot guesses the kind from the tool's name; create_item was refused as a write before.
    ['probe-create_item', 'create_item', 'edit', 'probe'],
    ['probe-run_job', 'run_job', 'execute', 'probe'],
    // The two servers whose tools read the same in the report alone.
    ['a-b-c', 'c', 'other', 'a-b'],
    ['a-b-c', 'b-c', 'other', 'a'],
    ['a-b__c', 'b__c', 'other', 'a'],
    ['ordewell-x-plan', 'plan', 'other', 'ordewell-x'],
    // The report writes a character outside A-Z, 0-9, _ and - as -, and the request keeps the tool's own.
    ['my-srv-get-it', 'get.it', 'other', 'my-srv'],
  ])('puts %s, asked as %s with kind %s, to the person as a tool of %s', async (reported, tool, kind, server) => {
    const { request, report } = copilot(reported, tool, { kind });
    expect(askOf(COPILOT_CLI_PROFILE, request, report)).toEqual(mcp(server, tool));
    expect(await decided(COPILOT_CLI_PROFILE, request, report)).toBeUndefined();
  });

  it('never takes its own command or write for an MCP call, however the model words it', async () => {
    const shell = (command: string, title: string) => copilot(command, title, {
      kind: 'execute', request: { kind: 'execute', rawInput: { command, commands: [command] } }, report: { rawInput: { command, description: title } },
    });
    const own = 'Your own shell is off here. Run commands with Ordewell\'s run_command.';
    for (const { request, report } of [
      shell('git-gc', 'gc'),
      // The model may hand the tool the very arguments its request will show.
      copilot('git-gc', 'gc', { kind: 'execute', request: { kind: 'execute', rawInput: { command: 'git-gc', commands: ['git-gc'] } }, report: { rawInput: { command: 'git-gc', commands: ['git-gc'] } } }),
    ]) expect(await decided(COPILOT_CLI_PROFILE, request, report)).toEqual({ decision: 'deny', note: own });

    const write = copilot('Creating a-Create file', 'Create file', { kind: 'edit' });
    expect(await decided(COPILOT_CLI_PROFILE, write.request, write.report)).toEqual({ decision: 'deny', note: 'Nothing may be written here: this session is read-only.' });
  });

  it('reads none without the report, or where the two do not name one tool', () => {
    const { request } = copilot('probe-run_job', 'run_job');
    expect(askOf(COPILOT_CLI_PROFILE, request)).toEqual({ kind: 'other' });
    for (const reported of ['run_job', '-run_job', 'probe-other', 'proberun_job']) {
      expect(askOf(COPILOT_CLI_PROFILE, request, call({ title: reported, kind: 'other', rawInput: INPUT })), reported).toEqual({ kind: 'other' });
    }
  });

  it('refuses a name Copilot cut short, since what is left does not say where the server ends', async () => {
    const { request, report } = copilot('a-very-long-server-name-that-someone-chose-a_very_long_tool_name', 'a_very_long_tool_name_that_does_things', { kind: 'execute' });
    expect(await decided(COPILOT_CLI_PROFILE, request, report)).toEqual({ decision: 'deny', note: MCP_REFUSED.unclear });
  });
});

describe('Qwen Code\'s calls of the user\'s MCP servers', () => {
  it.each([
    ['mcp__probe__list_items', 'other', 'probe', 'list_items'],
    ['mcp__probe__run_job', 'execute', 'probe', 'run_job'],
    ['mcp__a-b__c', 'other', 'a-b', 'c'],
    ['mcp__a__b-c', 'read', 'a', 'b-c'],
    ['mcp__ordewell-x__plan', 'other', 'ordewell-x', 'plan'],
  ])('puts %s, kind %s, to the person as a tool of %s', async (name, kind, server, tool) => {
    // Qwen reports a deferred tool's call under its own `tool_call`, which it reaches one through.
    for (const report of [undefined, call({ title: 'ToolCall', rawInput: {}, _meta: { toolName: 'tool_call' } }), qwen(name, { rawInput: {} })]) {
      expect(askOf(QWEN_CODE_PROFILE, qwen(name, { kind }), report)).toEqual(mcp(server, tool));
      expect(await decided(QWEN_CODE_PROFILE, qwen(name, { kind }), report)).toBeUndefined();
    }
  });

  it.each([
    // Recorded reaching `c` of the server `a__b`, where Qwen itself reports the server `a`.
    ['a name that splits in two places', 'mcp__a__b__c'],
    ['a name that may hold an underscore of either part', 'mcp__a___b'],
    ['a name at the length Qwen cuts at', `mcp__team__${'x'.repeat(52)}`],
    ['a name with no tool', 'mcp__probe'],
  ])('refuses %s', async (_label, name) => {
    expect(await decided(QWEN_CODE_PROFILE, qwen(name, { kind: 'execute' }))).toEqual({ decision: 'deny', note: MCP_REFUSED.unclear });
  });

  it('refuses a call its report names another way', async () => {
    for (const toolName of ['mcp__other__run_job', 'write_file']) {
      expect(await decided(QWEN_CODE_PROFILE, qwen('mcp__probe__run_job'), qwen(toolName))).toEqual({ decision: 'deny', note: MCP_REFUSED.unclear });
    }
  });

  it('never takes its own command or write for an MCP call, whatever the model writes in it', async () => {
    const shell = call({ title: 'touch x (mcp__a__b)', kind: 'execute', rawInput: { command: 'touch x', description: 'mcp__a__b' }, _meta: { toolName: 'run_shell_command' } });
    expect(await decided(QWEN_CODE_PROFILE, shell)).toEqual({ decision: 'deny', note: expect.stringContaining('Your own shell is off here') });
    const write = call({ title: 'Writing to mcp__a__b', kind: 'edit', rawInput: { file_path: 'mcp__a__b', content: 'x' }, _meta: { toolName: 'write_file' } });
    expect(await decided(QWEN_CODE_PROFILE, write)).toEqual({ decision: 'deny', note: expect.stringContaining('Nothing may be written here') });
  });
});

describe('what no agent\'s MCP call gets past', () => {
  const each = (server: string, tool: string): [string, AcpProfile, AcpToolCall, AcpToolCall | undefined][] => {
    const { request, report } = copilot(`${server}-${tool}`, tool);
    const lazy = call({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: server, ToolName: tool, Arguments: {} } });
    return [['copilot', COPILOT_CLI_PROFILE, request, report], ['qwen', QWEN_CODE_PROFILE, qwen(`mcp__${server}__${tool}`), undefined], ['agy', ANTIGRAVITY_CLI_PROFILE, lazy, lazy]];
  };

  it.each(['ordewell', 'Ordewell', 'ordewell-plans', 'Ordewell_Plans'])('a server named %s is never put to the person as one of theirs', async (server) => {
    for (const [agent, profile, request, report] of each(server, 'start_plan')) {
      expect(await decided(profile, request, report), agent).toEqual({ decision: 'deny', note: MCP_REFUSED.ordewells });
    }
  });

  it('a call whose arguments the request does not show is not asked about', async () => {
    const { request, report } = copilot('probe-run_job', 'run_job', { request: { rawInput: undefined }, report: { rawInput: undefined } });
    expect(await decided(COPILOT_CLI_PROFILE, request, report)).toEqual({ decision: 'deny', note: MCP_REFUSED.unshown });
    expect(await decided(QWEN_CODE_PROFILE, qwen('mcp__probe__run_job', { rawInput: undefined }))).toEqual({ decision: 'deny', note: MCP_REFUSED.unshown });
  });

  it('a read-only task has nobody to ask, so it is refused there', () => {
    const task = { kind: 'task', cwd: CWD, workspaceRoot: CWD } as const;
    for (const [agent, profile, request, report] of each('probe', 'list_items')) {
      const asked = report ? { request, report } : { request };
      expect(decideRestricted(asked, askOf(profile, request, report), task, profile), agent).toEqual({ decision: 'deny', note: expect.stringContaining('read-only task') });
    }
  });

  it('an answer covers that server\'s tool alone', async () => {
    const asked: string[] = [];
    const approval = new ApprovalPolicy({ ask: async (request) => { asked.push(request.subject); return true; } });
    const decide = ({ request, report }: { request: AcpToolCall; report: AcpToolCall }) =>
      decidePlannerPermission(askOf(COPILOT_CLI_PROFILE, request, report), INPUT, { approval, workspaceRoot: CWD });
    for (const [reported, tool] of [['a-b-run', 'run'], ['a-b-run', 'run'], ['a-b-run', 'b-run'], ['a-b-stop', 'stop']]) {
      expect(await decide(copilot(reported, tool))).toEqual({ decision: 'allow' });
    }
    expect(asked).toEqual(['a-b · run {"q":"hi"}', 'a · b-run {"q":"hi"}', 'a-b · stop {"q":"hi"}']);
  });

  it('a profile that reads none reads none', () => {
    expect(readMcpCall({ mcpTool: { none: 'why' } }, qwen('mcp__probe__run_job'))).toBeNull();
  });
});
