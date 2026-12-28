import { expect, it, vi } from 'vitest';
import { configure, observe, shutdown, status, type TelemetryContext, type TelemetryEvent } from '..';
import { TELEMETRY_CONTENT } from '../contract';
import { hidePaths } from '../text';
import { receiver } from './receiver';

const kit = receiver();
const tell = (event: TelemetryEvent, context: TelemetryContext = {}) => observe('session', event, () => context);

it.each([
  'llama.cpp//home/alice/clientx/qwen.gguf', 'file:///home/alice/clientx/qwen.gguf', 'lmstudio/C:\\Users\\alice\\clientx\\q.gguf',
  'local:/home/alice/clientx/q', 'vllm/home/alice/clientx/q', 'ollama/~/alice/q', 'x/../alice/q', 'file:%2Fhome%2Falice%2Fq', 'models/alice/q.gguf',
])('sends no folder of a local model with every content switch off: %s', async (model) => {
  configure(kit.settings(), {});
  tell({ type: 'planner_turn_started', turnId: 'turn' }, { provider: 'opencode', model });
  tell({ type: 'usage', record: { source: 'opencode', model, inputTokens: 1, outputTokens: 2 } as never });
  await shutdown();
  expect(new Set(kit.paths())).toEqual(new Set(['/v1/logs', '/v1/metrics', '/v1/traces']));
  expect(['traces', 'metrics', 'logs'].filter(key => kit.requests.some(r => r.path.endsWith(key) && r.body.includes('alice')))).toEqual([]);
});

it('leaves the slashes of a model id that is no file', async () => {
  const models = ['openai/gpt-5', 'openrouter/meta-llama/llama-3.3-70b:free', '@cf/meta/llama-3', 'accounts/fireworks/models/qwen3', 'hf.co/org/Qwen-GGUF:Q4_K_M',
    'arn:aws:bedrock:us-east-1:123:inference-profile/us.anthropic.claude'];
  configure(kit.settings(['traces']), {});
  for (const model of models) {
    tell({ type: 'planner_turn_started', turnId: model }, { provider: 'p', model });
    tell({ type: 'planner_turn_ended', turnId: model, outcome: 'message' });
  }
  await shutdown();
  expect(kit.rows('traces').filter(r => r.name === 'planner_turn').map(r => r.attrs['gen_ai.request.model'])).toEqual(models);
});

it.each([
  'packages\\ui\\node_modules', 'src\\utils\\foo', 'cwd:C:\\temp\\new', '"docs/Acme Corp Merger/notes"',
  '%APPDATA%\\npm\\utils', 'src\\new\\utils', '{"cwd":"at %APPDATA%\\npm\\utils"}', '{"cwd":"at:C:\\temp"}', '{"path":"Acme Corp/notes"}', '"Acme\\Big Corp\\notes"',
])('hides a path in text while the paths switch is off: %s', (path) => {
  expect(hidePaths(path)).not.toMatch(/node_modules|utils|temp|Corp/);
});

it('keeps the line breaks of JSON, whole or cut short, and the words of a quoted command', () => {
  for (const text of ['{"a":"one\\ntwo","b":["x\\ty"]}', '{"content":"one\\ntwo\\nthr', '{"a":"caf\\u00e9 one"}']) expect(hidePaths(text)).toBe(text);
  expect(hidePaths('{"command":"cat src/app.ts now"}')).toBe('{"command":"cat [path] now"}');
});

it('hides a credential the host holds in a model name', async () => {
  const key = 'Zq9xK2mV7bN4cR8tL1wP5sD3fG6hJ0yA';
  configure(kit.settings(['traces']), {});
  tell({ type: 'planner_turn_started', turnId: 'turn' }, { provider: 'p', model: key, held: () => [key] });
  // One that the length limit cuts, and one with a slash in it, leave no part either.
  tell({ type: 'planner_turn_started', turnId: 'cut' }, { provider: 'p', model: 'm'.repeat(122) + key, held: () => [key] });
  tell({ type: 'planner_turn_started', turnId: 'slash' }, { provider: 'p', model: '/home/Ab3dEf/gH7', held: () => ['Ab3dEf/gH7'] });
  await shutdown();
  expect(kit.sent()).not.toMatch(/Zq9xK2|gH7/);
});

it('hides a held secret that JSON escapes', async () => {
  const password = 'hunter2"secret9x';
  configure(kit.settings(['traces'], TELEMETRY_CONTENT), { shared: { password } });
  tell({ type: 'planner_turn_started', turnId: 'turn' });
  tell({ type: 'research_step', tool: 'x', args: JSON.stringify({ value: password }), toolCallId: 'c' } as never);
  tell({ type: 'research_step', tool: 'x', args: JSON.stringify({ body: JSON.stringify({ value: password }) }), toolCallId: 'd' } as never);
  await shutdown();
  expect(kit.rows('traces').map(r => r.attrs['gen_ai.tool.call.arguments']).join()).not.toMatch(/hunter2|ecret9x/);
});

it.each([
  ['"-9000"', 0], ['-9e99', 0], ['1.5', 0], ['"9000"', 2],
])('counts no loss that cannot be, whatever a receiver says: %s', async (told, dropped) => {
  kit.respond = (res, path) => {
    res.setHeader('content-type', 'application/json');
    res.end(`{"partialSuccess":{"${path.endsWith('metrics') ? 'rejectedDataPoints' : 'rejectedSpans'}":${told}}}`);
  };
  configure(kit.settings(['traces', 'metrics']), {});
  for (const turnId of ['one', 'two']) tell({ type: 'planner_turn_started', turnId });
  tell({ type: 'session_closed' });
  await vi.waitFor(() => expect(status().traces.lastError).toMatchObject({ error: 'partial' }));
  expect(status().traces.dropped).toBe(dropped);
  // A host reads the status after its last export too, so the metrics' own count is seen there.
  await shutdown();
  expect(kit.paths()).toContain('/v1/metrics');
  const metrics = status().metrics.dropped;
  expect(dropped ? metrics > 0 && metrics < 20 : metrics === 0).toBe(true);
});
