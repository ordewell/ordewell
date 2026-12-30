import { describe, expect, it } from 'vitest';
import type { SubagentBlock, ToolBlock } from '../blocks';
import { subagentCard } from '../subagentCard';

const call = (over: Partial<ToolBlock> = {}): ToolBlock => ({
  type: 'tool', id: 'c', tool: 'read_file', headline: { name: 'Read', keyArg: 'src/auth.ts' }, args: '{}',
  status: 'ok', outcome: 'success', output: '', outputLineCount: 0, ...over,
});
const agent = (over: Partial<SubagentBlock> = {}): SubagentBlock => ({
  type: 'subagent', id: 's', subagentId: 'x', brief: 'Look at the auth module', status: 'done', children: [], digest: '', ...over,
});

describe('subagentCard', () => {
  it('begins a finished one\'s answer as plain text on one line, without its Markdown marks', () => {
    const digest = '## Findings\n\nThe **token** is read in `auth.ts`:\n\n- [Login](https://example.com/a) sets it\n- Logout ~~keeps~~ drops it\n\n| File | Lines |\n| --- | --- |\n| a.ts | 12 |\n';
    expect(subagentCard(agent({ digest })).preview)
      .toBe('Findings · The token is read in auth.ts: Login sets it · Logout keeps drops it · File · Lines · a.ts · 12');
  });

  it('keeps names with underscores, and the lines of a code block, readable', () => {
    expect(subagentCard(agent({ digest: 'Call `__init__` first.\n\n```ts\nconst a = 1;\nrun(a);\n```' })).preview)
      .toBe('Call __init__ first. const a = 1; run(a);');
  });

  it('cuts a long answer to its beginning and says so', () => {
    const { preview } = subagentCard(agent({ digest: `# Report\n\n${'word '.repeat(50_000)}` }));
    expect(preview.startsWith('Report · word word')).toBe(true);
    expect(preview.endsWith('word…')).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(400);
  });

  it('names what it is about by the first line of its brief that says anything', () => {
    expect(subagentCard(agent({ brief: '\n\n## Map the __init__ files\n\nLook in src/ only.' })).brief).toBe('Map the __init__ files');
  });

  it('says what a running one is doing now, and nothing before it has begun', () => {
    const running = agent({ status: 'running' });
    expect(subagentCard(running)).toMatchObject({ status: 'running', preview: '' });
    const children = [call(), call({ id: 'd', status: 'pending', outcome: undefined, headline: { name: 'Bash', keyArg: 'npm test\n-- auth' } })];
    expect(subagentCard({ ...running, children })).toMatchObject({ status: 'running · 2 steps', preview: 'Running Bash(npm test -- auth)…' });
    expect(subagentCard({ ...running, children: [call()] })).toMatchObject({ status: 'running · 1 step', preview: 'Working…' });
  });

  it('shows why one failed, and says when no reason came', () => {
    expect(subagentCard(agent({ status: 'failed', digest: 'Error: the model\nwas overloaded' }))).toMatchObject({ status: 'failed', preview: 'Error: the model was overloaded' });
    expect(subagentCard(agent({ status: 'failed' })).preview).toBe('It gave no reason.');
    expect(subagentCard(agent({ status: 'stopped' })).preview).toBe('');
  });

  it('says what opening it adds, and only what there is', () => {
    expect(subagentCard(agent()).more).toBe('Open for the full brief');
    expect(subagentCard(agent({ children: [call()] })).more).toBe('Open for the full brief and its steps');
    expect(subagentCard(agent({ digest: 'Done.' })).more).toBe('Open for the full brief and its answer');
    expect(subagentCard(agent({ children: [call()], digest: 'Done.' })).more).toBe('Open for the full brief, its steps and its answer');
  });
});
