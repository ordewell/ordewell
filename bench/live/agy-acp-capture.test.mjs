import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSanitizer,
  formatFixtureLine,
  noteEntry,
  sanitizeValue,
  wireEntry,
} from './agy-acp-capture.mjs';

describe('the fixture line formatter', () => {
  it('writes a wire line in the recorded shape, parsing JSON and keeping other text', () => {
    const wire = wireEntry('out', 12, '{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    assert.deepEqual(wire, {
      dir: 'out',
      ms: 12,
      line: { jsonrpc: '2.0', id: 1, method: 'initialize' },
    });
    assert.equal(
      formatFixtureLine(wire),
      '{"dir":"out","ms":12,"line":{"jsonrpc":"2.0","id":1,"method":"initialize"}}\n',
    );
    assert.equal(formatFixtureLine(wireEntry('in', 5, 'not json')), '{"dir":"in","ms":5,"line":"not json"}\n');
  });

  it('writes a note with dir, ms, event and its fields in order', () => {
    const note = noteEntry(0, 'spawn', { args: ['acp', '--process-per-session'] });
    assert.deepEqual(Object.keys(note), ['dir', 'ms', 'event', 'args']);
    assert.equal(
      formatFixtureLine(note),
      '{"dir":"note","ms":0,"event":"spawn","args":["acp","--process-per-session"]}\n',
    );
  });
});

describe('the sanitizer', () => {
  const options = {
    cwd: '/home/alice/work/repo',
    home: '/home/alice',
    hostname: 'dev-box.example',
    mcpUrl: 'http://127.0.0.1:4567/mcp',
    token: 'tok_abcdefghijklmnop',
    env: { OPENAI_API_KEY: 'sk-live-abcdefghijklmnop' },
  };
  const sanitize = createSanitizer(options);

  it('replaces cwd, home, MCP URL, bearer token, keys, emails and hostname with stable placeholders', () => {
    const text = [
      'cwd=/home/alice/work/repo',
      'home=/home/alice/.config',
      'other=/home/bob/private',
      'host=dev-box.example',
      'url=http://127.0.0.1:4567/mcp',
      'auth=Bearer tok_abcdefghijklmnop',
      'mail=alice@example.com',
      'key=sk-proj-abcdefgh123456',
      'env=sk-live-abcdefghijklmnop',
    ].join(' ');
    const expected = [
      'cwd={{CWD}}',
      'home={{HOME}}/.config',
      'other={{HOME}}/private',
      'host={{HOST}}',
      'url={{MCP_URL}}',
      'auth=Bearer [REDACTED]',
      'mail={{EMAIL}}',
      'key=[REDACTED]',
      'env=[REDACTED]',
    ].join(' ');
    assert.equal(sanitize(text), expected);
    assert.equal(sanitize(expected), expected);
    assert.equal(sanitize(text), sanitize(text));
  });

  it('replaces repeated secrets and keys with the same placeholder', () => {
    assert.equal(sanitize('alice@example.com then alice@example.com'), '{{EMAIL}} then {{EMAIL}}');
    assert.equal(
      sanitize('sk-abcdefgh1234 and sk-abcdefgh1234'),
      '[REDACTED] and [REDACTED]',
    );
  });

  it('sanitizes string values only, keeping field names, order and value types', () => {
    const entry = noteEntry(7, 'mcp_call', {
      tool: 'record',
      arguments: {
        note: 'from /home/alice/work/repo by alice@example.com',
        count: 3,
        ok: true,
        token: 'tok_abcdefghijklmnop',
        key: 'precious',
        authorization: 'Bearer tok_abcdefghijklmnop',
        nested: [{ apiKey: 'abc', label: 'dev-box.example' }],
      },
    });
    const line = formatFixtureLine(entry, sanitize);
    const parsed = JSON.parse(line);
    assert.deepEqual(Object.keys(parsed), ['dir', 'ms', 'event', 'tool', 'arguments']);
    assert.deepEqual(
      Object.keys(parsed.arguments),
      ['note', 'count', 'ok', 'token', 'key', 'authorization', 'nested'],
    );
    assert.equal(parsed.arguments.note, 'from {{CWD}} by {{EMAIL}}');
    assert.equal(parsed.arguments.count, 3);
    assert.equal(typeof parsed.arguments.count, 'number');
    assert.equal(parsed.arguments.ok, true);
    assert.equal(parsed.arguments.token, '[REDACTED]');
    assert.equal(parsed.arguments.key, '[REDACTED]');
    assert.equal(parsed.arguments.authorization, 'Bearer [REDACTED]');
    assert.equal(parsed.arguments.nested[0].apiKey, '[REDACTED]');
    assert.equal(parsed.arguments.nested[0].label, '{{HOST}}');
    assert.ok(line.endsWith('\n'));
  });

  it('leaves non-string values untouched', () => {
    assert.deepEqual(
      sanitizeValue({ n: 42, b: false, z: null, list: [1, 'alice@example.com'] }, sanitize),
      { n: 42, b: false, z: null, list: [1, '{{EMAIL}}'] },
    );
  });
});
