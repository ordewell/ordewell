import { describe, expect, it, vi } from 'vitest';
import { ApprovalPolicy, effectiveApprovalMode, type ApprovalModeSetting } from '../ApprovalPolicy';
import { decide, type GateWho } from '../commandGate';
import { ParsedLine } from '../parsedLine';
import type { ApprovalRequest } from '../../interfaces/IApproval';

/**
 * A child plan's approvals are its parent's (ADR-0056 M8): what the parent's
 * settings let through unasked passes, what they would ask about is refused
 * since nobody is at the child, and what they refuse stays refused. Told apart
 * at depth one and two, at each level of autonomy.
 */

const PAGE: ApprovalRequest = { kind: 'url_fetch', subject: 'https://docs.example.com/a', scope: 'https://docs.example.com/*', detail: 'fetch' };
const SEARCH: ApprovalRequest = { kind: 'web_search', subject: 'a query', scope: 'web_search:duckduckgo', detail: 'search' };
const COMMAND: ApprovalRequest = { kind: 'shell_command', subject: 'make deploy', scope: 'make deploy', detail: 'run' };
const ONCE: ApprovalRequest = { ...COMMAND, perInvocation: true };

function treeOf({ setting = 'auto', autonomous, allow = [], answer = true }: { setting?: ApprovalModeSetting; autonomous: boolean; allow?: string[]; answer?: boolean }) {
  const settings = { setting, autonomous };
  const ask = vi.fn(async () => answer);
  const own = { mode: (kind: ApprovalRequest['kind']) => effectiveApprovalMode(settings.setting, settings.autonomous, kind), autonomous: () => settings.autonomous, preApproved: () => allow };
  const root = new ApprovalPolicy({ ...own, ask });
  const child = new ApprovalPolicy({ ...own, ask, above: root });
  const grandchild = new ApprovalPolicy({ ...own, ask, above: child });
  return { settings, ask, root, below: [child, grandchild] };
}

describe.each([['Guarded', false], ['Full', true]] as const)('a child under %s', (_level, autonomous) => {
  it('reads the web unasked, as its parent does by default', async () => {
    const { root, below, ask } = treeOf({ autonomous });
    for (const policy of [root, ...below]) {
      expect(await policy.request(PAGE)).toBe(true);
      expect(policy.peek(SEARCH).decision).toBe('allow');
      expect(policy.grantsUnasked(SEARCH)).toBe(true);
    }
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses the web where the parent\'s setting does', async () => {
    const { root, below } = treeOf({ autonomous, setting: 'deny' });
    for (const policy of [root, ...below]) expect(await policy.request(PAGE)).toBe(false);
  });

  it('passes what a standing approval covers, and nothing an exclusion names', async () => {
    const { below } = treeOf({ autonomous, allow: ['make deploy', '!https://docs.example.com/*'] });
    for (const policy of below) {
      expect(await policy.request(COMMAND)).toBe(true);
      expect(await policy.request(PAGE)).toBe(false);
      expect(policy.peek(PAGE)).toEqual({ decision: 'deny', source: 'excluded' });
    }
  });
});

describe('what the parent would ask about', () => {
  it('is refused below without asking anyone, and leaves nothing remembered', async () => {
    const { root, below, ask } = treeOf({ autonomous: false, setting: 'ask' });
    for (const policy of below) {
      for (const request of [PAGE, COMMAND, ONCE]) expect(await policy.request(request)).toBe(false);
      expect(policy.peek(PAGE)).toEqual({ decision: 'deny', source: 'no-channel' });
      expect(policy.grantsUnasked(PAGE)).toBe(false);
      // Read as allowlist mode, so what would ask runs sealed (ADR-0036 S5).
      expect(policy.commandPolicy().approvalMode).toBe('deny');
    }
    expect(ask).not.toHaveBeenCalled();
    expect(root.peek(PAGE).decision).toBe('ask');
  });

  it('passes below once the person allowed it above, and stays refused once they declined it', async () => {
    const yes = treeOf({ autonomous: false, setting: 'ask' });
    await yes.root.request(PAGE);
    for (const policy of yes.below) expect(await policy.request(PAGE)).toBe(true);

    const no = treeOf({ autonomous: false, setting: 'ask', answer: false });
    await no.root.request(PAGE);
    // A switch to Full does not take back their no, above or below.
    no.settings.setting = 'allow';
    for (const policy of [no.root, ...no.below]) expect(await policy.request(PAGE)).toBe(false);
  });

  it('runs sealed for a command, for its planner, its tasks and its agents alike, a yes to it above or not', async () => {
    const { root, below, ask } = treeOf({ autonomous: false });
    const at = async (who: GateWho, policy: ApprovalPolicy, command: string): Promise<string> => {
      const verdict = await decide(ParsedLine.parse(command), { who, root: '/workspace', approval: policy, canSeal: async () => true, outboundSecrets: () => [], vetEgress: async () => ({ ok: true as const, addresses: ['93.184.216.34'] }), probe: async () => ({ success: true, output: '', truncated: false }) });
      return verdict.kind === 'ask' ? (await verdict.answer(await policy.request(verdict.request))).kind : verdict.kind;
    };
    const everywhere = async () => {
      for (const policy of below) for (const who of ['planner', 'task', 'subagent'] as const) for (const command of ['npm test', 'cat /etc/hosts']) expect(await at(who, policy, command), `${who}: ${command}`).toBe('sealed');
    };
    await everywhere();
    // Their yes was to their own checkout's code: a child has rewritten what `npm test` runs.
    for (const command of ['npm test', 'cat /etc/hosts']) expect(await at('planner', root, command)).toBe('native');
    expect(ask).toHaveBeenCalledTimes(2);
    await everywhere();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('is still a person\'s yes where the allowlist covers part of what they allowed', async () => {
    const { root, below } = treeOf({ autonomous: false, allow: ['/data/*'] });
    const mixed: ApprovalRequest = { kind: 'shell_command', subject: 'make deploy /data/x', scope: 'make deploy', scopes: ['make deploy', '/data/*'], detail: 'run' };
    await root.request(mixed);
    expect(root.peek(mixed)).toEqual({ decision: 'allow', source: 'remembered' });
    for (const policy of below) expect(policy.peek(mixed)).toEqual({ decision: 'deny', source: 'no-channel' });
  });

  it('follows the setting as it changes, the narrower way too', async () => {
    const { settings, below } = treeOf({ autonomous: true });
    for (const policy of below) expect(policy.peek(PAGE).decision).toBe('allow');
    settings.setting = 'deny';
    for (const policy of below) expect(policy.peek(PAGE).decision).toBe('deny');
  });
});
