import { describe, it, expect, vi } from 'vitest';
import * as vscode from 'vscode';
import { ChatViewProvider } from '../providers/ChatViewProvider';
import { createEmptyPlan, createTask, type DiscoveredModel, type SkillLoad } from '@ordewell/core';

vi.mock('vscode', () => ({
  EventEmitter: class {
    listeners: ((e: unknown) => void)[] = [];
    event = (fn: (e: unknown) => void) => { this.listeners.push(fn); return { dispose() {} }; };
    fire(e: unknown) { for (const fn of this.listeners) fn(e); }
  },
  Uri: { joinPath: (...parts: unknown[]) => ({ toString: () => parts.join('/') }) },
  commands: { executeCommand: vi.fn() },
}));

const executeCommand = vscode.commands.executeCommand as unknown as ReturnType<typeof vi.fn>;

function providerWithCapture(): { provider: ChatViewProvider; posted: { type: string }[]; view: { show: ReturnType<typeof vi.fn> }; dispose: () => void } {
  let onDispose: () => void = () => {};
  const provider = new ChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
  const posted: { type: string }[] = [];
  const fakeView = {
    onDidChangeVisibility: () => ({ dispose() {} }),
    show: vi.fn(),
    onDidDispose: (fn: () => void) => { onDispose = fn; return { dispose() {} }; },
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u: unknown) => u,
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: (msg: { type: string }) => { posted.push(msg); return Promise.resolve(true); },
    },
  } as unknown as vscode.WebviewView;
  provider.resolveWebviewView(fakeView, {} as never, {} as never);
  posted.length = 0;
  return { provider, posted, view: fakeView as unknown as { show: ReturnType<typeof vi.fn> }, dispose: () => onDispose() };
}

describe('ChatViewProvider.reveal', () => {
  it('shows a hidden chat without stealing focus, so the user sees the request', () => {
    const { provider, view } = providerWithCapture();

    provider.reveal();

    expect(view.show).toHaveBeenCalledWith(true);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('focuses the view when it was never opened, so the request still has somewhere to land', () => {
    const provider = new ChatViewProvider({ toString: () => 'file:///ext' } as unknown as vscode.Uri);
    executeCommand.mockClear();

    provider.reveal();

    expect(executeCommand).toHaveBeenCalledWith('ordewellChatView.focus');
  });
});

describe('ChatViewProvider.setRunSettings', () => {
  it('tells the webview that delegation is offered, which only the host can read (ADR-0056 M9)', () => {
    const { provider, posted } = providerWithCapture();

    provider.setRunSettings(true, { supervisorLevel: 'off' } as never, 5, false, { enabled: true, port: 4318, path: '/v1/traces' });

    expect(posted).toEqual([{ type: 'setRunSettings', autonomous: true, run: { supervisorLevel: 'off' }, maxParallel: 5, traces: { enabled: true, port: 4318, path: '/v1/traces' }, delegationOffered: true, delegationPending: false }]);
  });

  it('tells it the opposite under the kill switch ORDEWELL_DELEGATION=0', () => {
    vi.stubEnv('ORDEWELL_DELEGATION', '0');
    try {
      const { provider, posted } = providerWithCapture();

      provider.setRunSettings(true, { supervisorLevel: 'off' } as never, 5, false, { enabled: false, port: 4318, path: '/v1/traces' });

      expect(posted).toEqual([{ type: 'setRunSettings', autonomous: true, run: { supervisorLevel: 'off' }, maxParallel: 5, traces: { enabled: false, port: 4318, path: '/v1/traces' }, delegationOffered: false, delegationPending: false }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ChatViewProvider.setModelDiscoveryErrors', () => {
  it("carries each runner's own reason beside the providers', and replays both", () => {
    const { provider, posted } = providerWithCapture();
    const errors = { openai: 'bad key' };
    const runnerErrors = { 'qwen-code': 'Qwen Code is not signed in. Run qwen and sign in there.' };

    provider.setModelDiscoveryErrors(errors, runnerErrors);
    expect(posted).toEqual([{ type: 'setModelDiscoveryErrors', errors, runnerErrors, plannerErrors: {}, stale: {} }]);

    posted.length = 0;
    provider.resendAllState();
    expect(posted).toContainEqual({ type: 'setModelDiscoveryErrors', errors, runnerErrors, plannerErrors: {}, stale: {} });
  });

  // Bug: a signed-in Kimi Code with no key has a reason for its planner alone, and a reloaded webview lost it.
  it('replays a reason only a planner has', () => {
    const { provider, posted } = providerWithCapture();
    const plannerErrors = { 'kimi-code': 'Kimi Code plans only on a key.' };

    provider.setModelDiscoveryErrors({}, {}, plannerErrors);
    posted.length = 0;
    provider.resendAllState();

    expect(posted).toContainEqual({ type: 'setModelDiscoveryErrors', errors: {}, stale: {}, runnerErrors: {}, plannerErrors });
  });
});

describe('ChatViewProvider.setModelDiscovery', () => {
  it('says the catalog is still loading, and replays it to a webview that loads meanwhile', () => {
    const { provider, posted } = providerWithCapture();

    provider.setModelDiscovery('loading');
    expect(posted).toEqual([{ type: 'modelDiscovery', state: 'loading' }]);

    posted.length = 0;
    provider.resendAllState();
    expect(posted).toContainEqual({ type: 'modelDiscovery', state: 'loading' });
  });
});

describe('ChatViewProvider after its webview is disposed', () => {
  it('stops posting to the dead webview and focuses the view again on reveal', () => {
    const { provider, posted, view, dispose } = providerWithCapture();
    executeCommand.mockClear();

    dispose();
    provider.showError('late');
    provider.reveal();

    expect(posted).toEqual([]);
    expect(view.show).not.toHaveBeenCalled();
    expect(executeCommand).toHaveBeenCalledWith('ordewellChatView.focus');
  });
});

describe('ChatViewProvider.setModels', () => {
  it('sends full DiscoveredModel objects so variants and runnerProvider survive to the webview', () => {
    const { provider, posted } = providerWithCapture();
    const models: DiscoveredModel[] = [
      { modelId: 'opencode/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro', runnerProvider: 'opencode', variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
      { modelId: 'opencode-go/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro (Go)', runnerProvider: 'opencode-go', variants: [{ id: 'low', label: 'Low' }] },
      { modelId: 'openrouter/~anthropic/claude-sonnet-latest', modelLabel: 'Claude Sonnet', runnerProvider: 'openrouter', variants: [] },
    ];
    provider.setModels(models);

    expect(posted).toHaveLength(1);
    const msg = posted[0] as { type: string; models: DiscoveredModel[] };
    expect(msg.type).toBe('setModels');
    expect(msg.models).toHaveLength(3);
    expect(msg.models[0]).toMatchObject(models[0]);
    expect(msg.models[1].runnerProvider).toBe('opencode-go');
    expect(msg.models[2].runnerProvider).toBe('openrouter');
  });
});

describe('ChatViewProvider.showPlan', () => {
  const body = 'Ask hard questions. SECRET-BODY';
  const load: SkillLoad = { invokedBy: 'user', name: 'grilling', source: 'global', path: '~/.ordewell/skills/grilling/SKILL.md', content: body };

  it('sends the webview skill-load notices without bodies, and leaves the host\'s own plan whole', () => {
    const { provider, posted } = providerWithCapture();
    const plan = {
      ...createEmptyPlan(),
      tasks: [{ ...createTask({ id: 't1' }), attemptSkills: [{ name: 'tdd', source: 'global' as const, path: '~/.ordewell/skills/tdd/SKILL.md', content: body }] }],
      conversationHistory: [{ role: 'user' as const, content: 'loaded', timestamp: '2026-01-01T00:00:00Z', kind: 'skill_load' as const, skill: load }],
      pendingTurns: [{ id: 'turn-1', source: 'user' as const, text: '/grilling go', timestamp: '2026-01-01T00:00:01Z', skills: [load] }],
    };

    provider.showPlan(plan);

    expect(JSON.stringify(posted)).not.toContain('SECRET-BODY');
    expect(posted[0]).toMatchObject({ type: 'planUpdated', plan: { conversationHistory: [{ skill: { name: 'grilling' } }] } });
    expect(plan.conversationHistory[0].skill.content).toBe(body);
    expect(plan.pendingTurns[0].skills[0].content).toBe(body);
    expect(plan.tasks[0].attemptSkills?.[0].content).toBe(body);
  });
});

describe('ChatViewProvider.showPlanStatus', () => {
  const planWith = (status: 'draft' | 'running' | 'completed' = 'draft') => ({ ...createEmptyPlan(), status, tasks: [createTask({ id: 't1' })] });
  const planUpdates = (posted: { type: string }[]) => posted.filter((m) => m.type === 'planUpdated') as unknown as { plan: { status: string } }[];

  it('posts nothing for a status tick that leaves the dock\'s status where it was', () => {
    const { provider, posted } = providerWithCapture();
    const plan = planWith();
    provider.showPlan(plan, 'running');
    posted.length = 0;

    provider.showPlanStatus(plan, 'running');

    expect(posted).toEqual([]);
  });

  it('tells the webview a status the dock now shows, as the plan it already has', () => {
    const { provider, posted } = providerWithCapture();
    const plan = planWith();
    provider.showPlan(plan, 'running');
    posted.length = 0;

    provider.showPlanStatus(plan, 'completed');

    expect(planUpdates(posted)).toHaveLength(1);
    expect(planUpdates(posted)[0]!.plan).toMatchObject({ status: 'completed', tasks: [{ id: 't1' }] });
  });

  it('posts the whole plan when it is a plan the webview was not sent', () => {
    const { provider, posted } = providerWithCapture();
    provider.showPlan(planWith(), 'running');
    posted.length = 0;

    provider.showPlanStatus(planWith(), 'running');

    expect(planUpdates(posted)).toHaveLength(1);
  });

  it('posts the whole plan to a webview that has been opened again', () => {
    const first = providerWithCapture();
    const plan = planWith();
    first.provider.showPlan(plan, 'running');
    first.dispose();
    const { posted } = (() => {
      const next: { type: string }[] = [];
      first.provider.resolveWebviewView({
        onDidChangeVisibility: () => ({ dispose() {} }),
        show: vi.fn(), onDidDispose: () => ({ dispose() {} }),
        webview: { options: {}, html: '', cspSource: '', asWebviewUri: (u: unknown) => u, onDidReceiveMessage: () => ({ dispose() {} }), postMessage: (msg: { type: string }) => { next.push(msg); return Promise.resolve(true); } },
      } as unknown as vscode.WebviewView, {} as never, {} as never);
      next.length = 0;
      return { posted: next };
    })();

    first.provider.showPlanStatus(plan, 'running');

    expect(planUpdates(posted)).toHaveLength(1);
  });

  it('posts the whole plan after the chat was restored', () => {
    const { provider, posted } = providerWithCapture();
    const plan = planWith();
    provider.showPlan(plan, 'running');
    provider.restoreChat({ conversationHistory: [] } as never);
    posted.length = 0;

    provider.showPlanStatus(plan, 'running');

    expect(planUpdates(posted)).toHaveLength(1);
  });
});

describe('ChatViewProvider.setSkills', () => {
  it('sends the discovered skill list to the webview', () => {
    const { provider, posted } = providerWithCapture();
    provider.setSkills([{ name: 'grilling', description: 'Grill a plan' }]);

    expect(posted).toHaveLength(1);
    const msg = posted[0] as { type: string; skills: { name: string; description: string }[] };
    expect(msg.type).toBe('setSkills');
    expect(msg.skills).toEqual([{ name: 'grilling', description: 'Grill a plan' }]);
  });
});

describe('ChatViewProvider.setTaskSkills', () => {
  it('sends the task-skill catalog to the webview', () => {
    const { provider, posted } = providerWithCapture();
    provider.setTaskSkills([{ name: 'tdd', description: 'Test first' }]);

    expect(posted).toEqual([{ type: 'setTaskSkills', skills: [{ name: 'tdd', description: 'Test first' }] }]);
  });
});

describe('ChatViewProvider.resendAllState', () => {
  it('rebuilds flat models as DiscoveredModel[] preserving variants and all runner providers', () => {
    const { provider, posted } = providerWithCapture();
    const byRunner: Record<string, DiscoveredModel[]> = {
      opencode: [
        { modelId: 'opencode/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro', runnerProvider: 'opencode', variants: [{ id: 'low', label: 'Low' }] },
        { modelId: 'opencode-go/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro (Go)', runnerProvider: 'opencode-go', variants: [{ id: 'high', label: 'High' }] },
      ],
    };
    provider.setModelsByRunner(byRunner);
    posted.length = 0;

    provider.resendAllState();

    const setModelsMsg = posted.find((m) => m.type === 'setModels') as { type: string; models: DiscoveredModel[] } | undefined;
    expect(setModelsMsg).toBeDefined();
    expect(setModelsMsg!.models).toHaveLength(2);
    expect(setModelsMsg!.models[0].modelId).toBe('opencode/deepseek-v4-pro');
    expect(setModelsMsg!.models[0].variants).toEqual([{ id: 'low', label: 'Low' }]);
    expect(setModelsMsg!.models[1].runnerProvider).toBe('opencode-go');
  });
});

describe('ChatViewProvider.setIsolationPreview', () => {
  it('posts the preview, and a null that says the read is out', () => {
    const { provider, posted } = providerWithCapture();
    const preview = { status: 'no-repo' as const, repos: [], shared: [] };

    provider.setIsolationPreview(preview);
    provider.setIsolationPreview(null);

    expect(posted).toEqual([{ type: 'isolationPreview', preview }, { type: 'isolationPreview', preview: null }]);
  });

  it('is not replayed to a webview that reconnects, whose branch it may no longer match', () => {
    const { provider, posted } = providerWithCapture();
    provider.setIsolationPreview({ status: 'no-repo', repos: [], shared: [] });
    posted.length = 0;

    provider.resendAllState();

    expect(posted.map((m) => m.type)).not.toContain('isolationPreview');
  });
});

describe('ChatViewProvider conversation reloads', () => {
  const history = [
    { role: 'user' as const, content: 'goal', timestamp: '2026-01-01T00:00:00Z' },
    { role: 'assistant' as const, content: 'Plan generated with 1 task.', timestamp: '2026-01-01T00:00:02Z', kind: 'plan_generated' as const },
  ];
  const researchLog = [
    { id: 'r1', tool: 'read_file' as const, args: '{"path":"a.ts"}', result: 'x', timestamp: '2026-01-01T00:00:01Z', success: true, outcome: 'success' as const },
  ];

  it('reopens a session with its research and plan markers, not just the transcript', () => {
    const { provider, posted } = providerWithCapture();
    provider.restoreChat({ conversationHistory: history, researchLog });

    expect(posted).toEqual([
      { type: 'restoreChat' },
      // A turn the old conversation asked for is closed with it, even if the
      // host never opened it: the restored session's input must be free.
      { type: 'plannerTurn', active: false },
      {
        type: 'conversationPatch',
        order: ['b1', 'b2', 'b3'],
        changed: [
          expect.objectContaining({ type: 'message', role: 'user', text: 'goal' }),
          expect.objectContaining({ type: 'tool', headline: { name: 'Read', keyArg: 'a.ts' }, status: 'ok' }),
          expect.objectContaining({ type: 'plan', status: 'generated', taskCount: 1 }),
        ],
        replaced: true,
      },
    ]);
  });

  it('folds a compaction into the conversation it was made in: a patch of the new block, never a replacement or a restore', () => {
    const { provider, posted } = providerWithCapture();
    provider.restoreChat({ conversationHistory: history, researchLog });
    posted.length = 0;

    provider.conversation.receive({ type: 'planner_compaction', compaction: { phase: 'started', id: 'c1', origin: 'ordewell', trigger: 'manual', at: '2026-01-01T00:00:00Z' } });
    provider.conversation.flush();

    expect(posted).toEqual([{
      type: 'conversationPatch',
      order: ['b1', 'b2', 'b3', 'b4'],
      changed: [expect.objectContaining({ type: 'compaction', compactionId: 'c1', status: 'running' })],
    }]);
  });
});
