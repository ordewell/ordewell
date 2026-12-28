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

// Every text switch on, File paths off.
it.each([
  ['Windows, in a quoted list', 'Copy "src\\main", "clientx\\build", "clientx\\reports".', /clientx/],
  ['Windows, in a PowerShell array', '@("src\\test","clientx\\build","src\\new")', /clientx/],
  ['Windows, in a TOML or Python list', 'paths = ["packages\\ui", "clientx\\templates"]', /clientx/],
  ['lower-case first folder with spaces', 'open "acme corp merger/due diligence/term sheet"', /acme|corp|sheet/],
  ['mixed-case first folder with spaces', 'open "Acme corp merger/due diligence/term sheet"', /Acme|corp|sheet/],
  ['the same as a tool argument', '{"path":"acme corp merger/due diligence/term sheet"}', /acme|corp|sheet/],
  ['after a shell variable in braces', 'cd "${HOME}/Acme Big Corp/notes"', /Big/],
  ['after a name with brackets', 'dir "Program Files (x86)\\Acme Big Corp\\x"', /Program|x86|Acme|Big/],
])('sends no word of a quoted path while the paths switch is off: %s', async (_, text, left) => {
  configure(kit.settings(['traces', 'logs'], TELEMETRY_CONTENT.filter(key => key !== 'filePaths')), {});
  tell({ type: 'planner_turn_started', turnId: 'turn', prompt: text } as never);
  tell({ type: 'research_step', tool: 'x', args: text, toolCallId: 'c' } as never);
  await shutdown();
  expect(kit.rows('traces').map(r => r.attrs['gen_ai.tool.call.arguments']).join()).toContain('[path]');
  expect(kit.sent()).not.toMatch(left);
});

it('hides a quoted string with a separator whole, and leaves what is outside the quotes', () => {
  for (const [text, shown] of [
    ['run "npm test -- src/a b" now', 'run "[path]" now'],
    ['{"command":"cat src/app.ts now","n":1.0}', '{"command":"[path]","n":1.0}'],
    ['{"acme corp/x": ["see app.ts"]}', '{"[path]": ["see [path]"]}'],
    ['Rename "foo" in src/app.ts to "bar"', 'Rename "foo" in [path] to "bar"'],
    ["don't touch src/a, it's fine", "don't touch [path], it's fine"],
    ["don't open 'acme corp/x y'", "don't open '[path]'"],
    ['a 5" pipe in "acme corp/x y"', 'a 5" pipe in "[path]"'],
    ['open “acme corp/x y” now', 'open “[path]” now'],
    ["'Bob's files/x y'", "'[path]'"],
  ]) expect(hidePaths(text)).toBe(shown);
});

it('keeps the line breaks of valid JSON, and takes a backslash in anything else for a path', () => {
  for (const text of ['{"a":"one\\ntwo","b":["x\\ty"]}', '{"a":"caf\\u00e9 one"}', '{ "a": 12345678901234567890 }']) expect(hidePaths(text)).toBe(text);
  for (const text of ['{"path":"acme corp\\new\\thr', '{"cmd":"open \\"acme corp/thr\\" and \\"acme two/thr', '"acme\\new\\thr"', '["acme\\build thr"]']) {
    expect(hidePaths(text), text).not.toMatch(/acme|corp|two|new|thr/);
  }
});

it('lets no word of a generated folder name out of quotes', () => {
  // A fixed seed: a failure names its text, and comes back.
  let seed = 20261228;
  const pick = <T>(from: readonly T[]): T => from[(seed = (seed * 48271) % 2147483647) % from.length];
  const words = ['zqacme', 'Zqcorp', 'bzq', 'fzq', 'nzq', 'rzq', 'tzq', 'uzq', 'u00e9zq', '7zq', 'zq42', '(zq86)', '[zq]', '{zq}', '${ZQ}', 'zq,zq', 'zq=zq', 'zq;'];
  const folder = () => Array.from({ length: pick([1, 2, 3, 4]) }, () => pick(words)).join(' ');
  const contexts: ((quote: (path: string) => string, path: () => string) => string)[] = [
    (q, p) => 'Open ' + q(p()) + ' and then ' + q(p()) + '.',
    (q, p) => "Don't stop, it's 5\" wide: " + q(p()) + ', ' + q(p()),
    (q, p) => 'paths = [' + q(p()) + ', ' + q(p()) + ',' + q(p()) + ']',
    (q, p) => '@(' + q(p()) + ',' + q(p()) + ')',
    (q, p) => 'first line\n- ' + q(p()) + '\n- ' + q(p()) + '\n',
    (_, p) => JSON.stringify({ path: p(), [p()]: [p(), { deep: 'see ' + p() }] }),
    (_, p) => JSON.stringify({ path: p(), list: [p(), p()] }, null, 2).slice(0, -5),
    (q, p) => JSON.stringify({ command: 'cp ' + q(p()) + ' ' + q(p()) }),
    (q, p) => 'args: ' + JSON.stringify({ command: 'cp ' + q(p()) + ' ' + q(p()) }),
  ];
  for (let i = 0; i < 20_000; i++) {
    const separator = pick(['/', '\\']);
    const quote = pick(['"', "'", '`']);
    const text = pick(contexts)(path => quote + path + quote, () => Array.from({ length: pick([2, 3, 4]) }, folder).join(separator));
    const shown = hidePaths(text);
    if (/zq/i.test(shown)) expect.fail(JSON.stringify({ text, shown }));
  }
});

it('takes no longer than the text is long, whatever its quotes', () => {
  const hostile = ['"', "'", '`', '“', '"a/', "'a ", '" ', '"\\', '\\"', '[', '["', '{"a":', '"a/b", ', '.', ',', ' ', "a's ", '%a', 'a.b', 'C:\\'].map(part => part.repeat(9216).slice(0, 9216));
  hostile.push('['.repeat(4608) + ']'.repeat(4608), JSON.stringify('\n'.repeat(4600)), JSON.stringify([' %a'.repeat(3000)]));
  for (const text of hostile) {
    const started = performance.now();
    hidePaths(text);
    // Each takes a few milliseconds; a cost of the length squared takes far longer.
    expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(100);
  }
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
