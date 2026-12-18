#!/usr/bin/env node
/**
 * Records the raw ACP traffic of Antigravity CLI (`agy acp`) against a stub
 * Ordewell MCP server, in the same .jsonl fixture format as the recordings in
 * `packages/core/src/services/__tests__/fixtures/acp/antigravity-cli/`.
 *
 *   node bench/live/agy-acp-capture.mjs --out <file> --prompt <text> [...]
 *       [--prompt <text> ...] [--eager] [--resume [--resume-prompt <text> ...]]
 *       [--timeout <seconds>] [--cwd <dir>]
 *
 * It runs no model of its own and imports nothing outside Node. The stub MCP
 * server is named `ordewell` and serves `list_runners`, `record` and
 * `submit_plan`; every tool call's arguments are logged as a note. Each
 * `session/request_permission` is answered with its first allow option and
 * logged. `--eager` adds `_meta.antigravity.eagerMcpServers: ["ordewell"]` to
 * `session/new` and to `session/resume` or `session/load`. `--resume` starts a
 * second `agy acp` process and resumes the same session in it (with
 * `--resume-prompt`). `--timeout` bounds the whole run in seconds.
 *
 * Tokens, keys, emails, absolute home paths and hostnames are replaced with
 * stable placeholders as the file is written.
 *
 * Every permission request is allowed, so agy can write files and run commands
 * in its folder: pass `--cwd` pointing at a scratch folder.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);

const ACP_ARGS = ['acp', '--process-per-session'];
const INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'ordewell', title: 'Ordewell', version: '0.1.0' },
};

/** ACP `session/new` and `session/resume` take HTTP MCP servers in this shape. */
const STUB_TOOLS = [
  {
    name: 'list_runners',
    description: 'List the runners available to Ordewell.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'record',
    description: 'Record a note for the planning session.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, note: { type: 'string' } },
    },
  },
  {
    name: 'submit_plan',
    description: 'Submit a task plan to Ordewell.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: { type: 'array', items: { type: 'object' } },
        summary: { type: 'string' },
      },
      required: ['tasks'],
    },
  },
];

const CANNED = {
  list_runners: { runners: [{ id: 'antigravity-cli', readOnly: false }] },
  record: { recorded: true },
  submit_plan: { ok: true, tasks: [], coerced: [], next: 'The plan was recorded.' },
};

const PLACEHOLDER = {
  cwd: '{{CWD}}',
  mcpUrl: '{{MCP_URL}}',
  home: '{{HOME}}',
  host: '{{HOST}}',
  email: '{{EMAIL}}',
  redacted: '[REDACTED]',
};

const KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:xox[baprs])-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bya29\.[A-Za-z0-9._-]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const SENSITIVE_KEY = new Set([
  'authorization', 'proxyauthorization', 'apikey', 'accesskey', 'secretkey', 'privatekey', 'key',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'sessiontoken',
  'clienttoken', 'secret', 'clientsecret', 'password', 'passwd', 'credential', 'credentials',
  'cookie', 'setcookie',
]);

const SENSITIVE_ENV = /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i;

/** One path in each spelling it may appear as: raw, resolved, and with the other slash. */
function pathSpellings(value) {
  const list = [value];
  try { list.push(path.resolve(value)); } catch { /* not resolvable */ }
  try { if (fs.existsSync(value)) list.push(fs.realpathSync.native(value)); } catch { /* gone */ }
  for (const entry of [...list]) {
    if (entry.includes('\\')) list.push(entry.replaceAll('\\', '/'));
    if (entry.includes('/')) list.push(entry.replaceAll('/', '\\'));
  }
  return [...new Set(list.filter((entry) => typeof entry === 'string' && entry.length > 0))];
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A stable sanitizer: known paths and hosts are swapped for fixed placeholders,
 * credentials for `[REDACTED]`, and emails for `{{EMAIL}}`. Running it twice
 * changes nothing, because no placeholder matches a pattern.
 */
export function createSanitizer(options = {}) {
  const {
    cwd,
    home = os.homedir(),
    hostname = os.hostname(),
    mcpUrl,
    token,
    env = process.env,
  } = options;

  // Longer literals first, so a workspace under home becomes {{CWD}}, not
  // {{HOME}}/something. The map keeps insertion order for equal lengths.
  const literals = new Map();
  const addLiteral = (value, placeholder) => {
    if (typeof value !== 'string' || value.length === 0 || literals.has(value)) return;
    literals.set(value, placeholder);
  };
  if (token) {
    addLiteral(`Bearer ${token}`, 'Bearer [REDACTED]');
    addLiteral(token, PLACEHOLDER.redacted);
  }
  if (mcpUrl) {
    addLiteral(mcpUrl, PLACEHOLDER.mcpUrl);
    try {
      const url = new URL(mcpUrl);
      addLiteral(url.host, '{{MCP_HOST}}');
      addLiteral(url.hostname, PLACEHOLDER.host);
    } catch { /* not a URL; the exact literal still applies */ }
  }
  for (const [name, value] of Object.entries(env)) {
    if (!SENSITIVE_ENV.test(name) || typeof value !== 'string' || value.length < 8) continue;
    addLiteral(value, PLACEHOLDER.redacted);
    addLiteral(`Bearer ${value}`, 'Bearer [REDACTED]');
  }
  if (cwd) for (const spelling of pathSpellings(cwd)) addLiteral(spelling, PLACEHOLDER.cwd);
  if (home) for (const spelling of pathSpellings(home)) addLiteral(spelling, PLACEHOLDER.home);

  const ordered = [...literals.entries()].sort(([a], [b]) => b.length - a.length);
  const hoststrings = [...new Set([hostname].filter((name) => typeof name === 'string' && name.length > 0))];
  const hostRes = hoststrings.map((name) => new RegExp(
    `(?<![A-Za-z0-9._-])${escapeRegex(name)}(?![A-Za-z0-9._-])`,
    'gi',
  ));

  return function sanitize(text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    let out = text;
    for (const [value, placeholder] of ordered) out = out.split(value).join(placeholder);
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
    out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]');
    for (const pattern of KEY_PATTERNS) out = out.replace(pattern, PLACEHOLDER.redacted);
    out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, PLACEHOLDER.email);
    out = out.replace(
      /(^|[^A-Za-z0-9._-])((?:\/home\/|\/Users\/|[A-Za-z]:[\\/]Users[\\/])[^/\s"'<>\\]+)/g,
      `$1${PLACEHOLDER.home}`,
    );
    for (const hostRe of hostRes) out = out.replace(hostRe, PLACEHOLDER.host);
    return out;
  };
}

/** A field whose string value is a secret, whatever its shape. */
export function isSensitiveKey(key) {
  return SENSITIVE_KEY.has(String(key).toLowerCase().replace(/[-_\s]/g, ''));
}

function redactSecret(value) {
  if (value.length === 0) return value;
  if (/^Bearer\s/i.test(value)) return 'Bearer [REDACTED]';
  if (/^Basic\s/i.test(value)) return 'Basic [REDACTED]';
  return PLACEHOLDER.redacted;
}

/** Sanitize string values only: field names, order, array lengths and types stay. */
export function sanitizeValue(value, sanitize = (text) => text) {
  if (typeof value === 'string') return sanitize(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, sanitize));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = typeof item === 'string' && isSensitiveKey(key)
        ? redactSecret(sanitize(item))
        : sanitizeValue(item, sanitize);
    }
    return out;
  }
  return value;
}

/** One wire entry in the fixture format: `{dir, ms, line}`; non-JSON kept as text. */
export function wireEntry(dir, ms, text) {
  let line = text;
  try { line = JSON.parse(text); } catch { /* kept as the text it was */ }
  return { dir, ms, line };
}

/** One note entry: `{dir: "note", ms, event, ...fields}`. */
export function noteEntry(ms, event, fields = {}) {
  return { dir: 'note', ms, event, ...fields };
}

/** One fixture line, sanitized on the way out. */
export function formatFixtureLine(entry, sanitize = (text) => text) {
  return `${JSON.stringify(sanitizeValue(entry, sanitize))}\n`;
}

function fixtureLines(entries, sanitize) {
  return entries.map((entry) => formatFixtureLine(entry, sanitize)).join('');
}

/** A running recorder whose clock starts with its process. */
class Capture {
  constructor(entries) {
    this.entries = entries;
    this.t0 = Date.now();
  }

  wire(dir, text) {
    this.entries.push(wireEntry(dir, Date.now() - this.t0, text));
  }

  note(event, fields = {}) {
    this.entries.push(noteEntry(Date.now() - this.t0, event, fields));
  }
}

/** A tiny stateless MCP Streamable HTTP server serving the three stub tools. */
async function startStubMcp({ onCall }) {
  const token = randomBytes(24).toString('base64url');
  const handleMessage = (message) => {
    if (message === null || typeof message !== 'object' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (isNotification) return null;
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'ordewell', version: '1.0.0' },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: STUB_TOOLS } };
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      onCall?.({ name, arguments: args });
      const canned = CANNED[name];
      if (canned === undefined) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `Unknown tool '${name}'.` }], isError: true },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(canned) }] },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  };

  const server = createServer((req, res) => {
    const reply = (status, body, headers = {}) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/mcp') {
      reply(404, { error: 'Not found' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      reply(401, { error: 'Unauthorized' });
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const messages = Array.isArray(body) ? body : [body];
      const answers = messages.map(handleMessage).filter((answer) => answer !== null);
      if (answers.length === 0) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end();
        return;
      }
      reply(200, Array.isArray(body) ? answers : answers[0]);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  return {
    url,
    token,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const idKey = (id) => `${typeof id}:${String(id)}`;

/** One `agy acp` process and its JSON-RPC wire. */
class AgentConnection {
  constructor(child, capture, args) {
    this.child = child;
    this.capture = capture;
    this.pending = new Map();
    this.nextId = 1;
    this.exited = false;
    this.exitInfo = null;
    this.stderrText = '';
    this.exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.exited = true;
        this.exitInfo = { code, signal };
        for (const { reject, method } of this.pending.values()) {
          reject(new Error(`agy exited before answering ${method} (code ${code}, signal ${signal})`));
        }
        this.pending.clear();
        resolve(this.exitInfo);
      });
    });
    child.once('error', (err) => {
      this.exited = true;
      for (const { reject, method } of this.pending.values()) {
        reject(new Error(`agy could not run (${err.message}) while waiting for ${method}`));
      }
      this.pending.clear();
    });
    this.capture.note('spawn', { args });

    let outBuffer = '';
    const takeLine = (line) => {
      const clean = line.replace(/\r$/, '');
      if (clean.trim()) this.onLine(clean);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuffer += chunk;
      let end;
      while ((end = outBuffer.indexOf('\n')) >= 0) {
        takeLine(outBuffer.slice(0, end));
        outBuffer = outBuffer.slice(end + 1);
      }
    });
    child.stdout.on('end', () => {
      if (outBuffer) takeLine(outBuffer);
      outBuffer = '';
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { this.stderrText += chunk; });
  }

  send(message) {
    const text = JSON.stringify(message);
    this.capture.wire('out', text);
    if (this.exited) throw new Error('agy has already exited');
    this.child.stdin.write(`${text}\n`);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(idKey(id), { resolve, reject, method });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(idKey(id));
        reject(err);
      }
    }).then((message) => {
      if (message.error !== undefined) {
        const error = message.error;
        throw new Error(`${method} failed: ${error?.message ?? JSON.stringify(error)}`);
      }
      return message.result;
    });
  }

  onLine(line) {
    this.capture.wire('in', line);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message === null || typeof message !== 'object') return;
    if (message.method !== undefined) {
      if (message.id !== undefined) this.onAgentRequest(message);
      return;
    }
    if (message.id === undefined) return;
    const key = idKey(message.id);
    const pending = this.pending.get(key);
    if (!pending) return;
    this.pending.delete(key);
    pending.resolve(message);
  }

  onAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      const params = message.params ?? {};
      const toolCall = params.toolCall ?? {};
      const options = Array.isArray(params.options) ? params.options : [];
      const chosen = options.find((option) => typeof option?.kind === 'string' && option.kind.startsWith('allow'))
        ?? options.find((option) => /allow/i.test(String(option?.optionId ?? '')));
      const outcome = chosen
        ? { outcome: 'selected', optionId: chosen.optionId }
        : { outcome: 'cancelled' };
      this.capture.note('permission', {
        title: toolCall.title ?? null,
        toolName: toolCall.name ?? null,
        answered: chosen ? (chosen.kind ?? chosen.optionId ?? 'allow') : 'none',
        optionId: chosen?.optionId ?? null,
      });
      this.send({ jsonrpc: '2.0', id: message.id, result: { outcome } });
      return;
    }
    this.capture.note('unhandled_request', { method: message.method });
    this.send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    });
  }

  async close() {
    if (this.exited) return this.exitInfo;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const graceful = await Promise.race([
      this.exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (graceful) return graceful;
    this.child.kill('SIGTERM');
    const terminated = await Promise.race([
      this.exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (terminated) return terminated;
    this.child.kill('SIGKILL');
    return Promise.race([
      this.exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
    ]);
  }

  killNow() {
    try { this.child.stdin.destroy(); } catch { /* already closed */ }
    try { this.child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

function sessionMeta(eager) {
  return eager ? { _meta: { antigravity: { eagerMcpServers: ['ordewell'] } } } : {};
}

function mcpServerParam(mcp) {
  return [{
    type: 'http',
    name: 'ordewell',
    url: mcp.url,
    headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }],
  }];
}

function resumeMethodFor(initialized) {
  const capabilities = initialized?.agentCapabilities ?? {};
  const sessions = capabilities.sessionCapabilities ?? capabilities.session_capabilities ?? {};
  if (sessions.resume) return 'session/resume';
  if (capabilities.loadSession || capabilities.load_session || sessions.load) return 'session/load';
  return null;
}

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    prompts: [],
    resumePrompts: [],
    eager: false,
    resume: false,
    out: null,
    timeout: 120,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      i += 1;
      return argv[i];
    };
    if (flag === '--prompt') options.prompts.push(value());
    else if (flag === '--resume-prompt') options.resumePrompts.push(value());
    else if (flag === '--out') options.out = value();
    else if (flag === '--timeout') options.timeout = Number(value());
    else if (flag === '--cwd') options.cwd = value();
    else if (flag === '--eager') options.eager = true;
    else if (flag === '--resume') options.resume = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error(`unknown option ${flag}`);
  }
  if (options.help) return options;
  if (options.prompts.length === 0) throw new Error('at least one --prompt is required');
  if (options.resume && options.resumePrompts.length === 0) throw new Error('--resume needs at least one --resume-prompt');
  if (!options.resume && options.resumePrompts.length > 0) throw new Error('--resume-prompt needs --resume');
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error('--timeout must be a positive number of seconds');
  return options;
}

function helpText() {
  return `Usage: node bench/live/agy-acp-capture.mjs --out <file> --prompt <text> [--prompt <text> ...]
       [--eager] [--resume [--resume-prompt <text> ...]]
       [--timeout <seconds>] [--cwd <dir>]

Record agy acp JSON-RPC traffic against a stub Ordewell MCP server.
  --prompt <text>         prompt to send in session/new (repeatable)
  --resume                start a second agy acp process and resume the session
  --resume-prompt <text>  prompt to send after resume/load (repeatable)
  --eager                 add _meta.antigravity.eagerMcpServers: ["ordewell"]
  --out <file>            JSONL fixture to write (sanitized)
  --timeout <seconds>     bound the whole run (default 120)
  --cwd <dir>             working directory for agy (default current directory)

Commands to record the two MCP exposure fixtures:
  lazy:  node bench/live/agy-acp-capture.mjs --out lazy-mcp.jsonl --prompt "Call list_runners and record a note with text hi, then reply done."
  eager: node bench/live/agy-acp-capture.mjs --out eager-mcp.jsonl --eager --prompt "Call list_runners and record a note with text hi, then reply done."
`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n${helpText()}`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(helpText());
    return 0;
  }

  let cwd;
  try {
    cwd = fs.realpathSync.native(path.resolve(options.cwd));
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    process.stderr.write(`--cwd ${options.cwd}: ${err.message}\n`);
    return 2;
  }

  const entries = [];
  let activeCapture = null;
  let currentAgent = null;
  let timeoutError = null;
  let failure = null;

  const logLine = (line) => process.stderr.write(`${line}\n`);

  const mcp = await startStubMcp({
    onCall: ({ name, arguments: args }) => {
      activeCapture?.note('mcp_call', { tool: name, arguments: args });
      safeLog(`mcp call ${String(name)} ${JSON.stringify(args)}`);
    },
  });
  const sanitize = createSanitizer({
    cwd,
    home: os.homedir(),
    hostname: os.hostname(),
    mcpUrl: mcp.url,
    token: mcp.token,
  });
  const safeLog = (line) => logLine(sanitize(line));

  const timer = setTimeout(() => {
    timeoutError = new Error(`timed out after ${options.timeout} seconds`);
    currentAgent?.killNow();
  }, options.timeout * 1000);
  timer.unref?.();

  const runProcess = async (prompts, resume) => {
    if (timeoutError) throw timeoutError;
    const capture = new Capture(entries);
    activeCapture = capture;
    const child = spawn('agy', ACP_ARGS, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const agent = new AgentConnection(child, capture, ACP_ARGS);
    currentAgent = agent;
    try {
      const initialized = await agent.request('initialize', INITIALIZE_PARAMS);
      if (timeoutError) throw timeoutError;
      const servers = mcpServerParam(mcp);
      const meta = sessionMeta(options.eager);
      let sessionId;
      if (resume) {
        const method = resumeMethodFor(initialized);
        if (!method) throw new Error('agy offers neither session/resume nor session/load');
        if (typeof resume.sessionId !== 'string') throw new Error('no session id to resume');
        const result = await agent.request(method, {
          sessionId: resume.sessionId,
          cwd,
          mcpServers: servers,
          ...meta,
        });
        if (timeoutError) throw timeoutError;
        sessionId = typeof result?.sessionId === 'string' ? result.sessionId : resume.sessionId;
      } else {
        const result = await agent.request('session/new', { cwd, mcpServers: servers, ...meta });
        if (timeoutError) throw timeoutError;
        if (typeof result?.sessionId !== 'string' || result.sessionId.length === 0) {
          throw new Error('session/new answered without a sessionId');
        }
        sessionId = result.sessionId;
      }
      for (const text of prompts) {
        if (timeoutError) throw timeoutError;
        await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
        if (timeoutError) throw timeoutError;
      }
      return { sessionId, agent };
    } catch (err) {
      if (!timeoutError) failure = err;
      throw err;
    } finally {
      const exit = await agent.close();
      capture.note('exit', { code: exit?.code ?? null, signal: exit?.signal ?? null });
      if (agent.stderrText.trim() && (failure || timeoutError)) {
        safeLog(`[agy stderr]\n${agent.stderrText.trim()}`);
      }
      if (currentAgent === agent) currentAgent = null;
      if (activeCapture === capture) activeCapture = null;
    }
  };

  try {
    const first = await runProcess(options.prompts, null);
    if (options.resume) await runProcess(options.resumePrompts, { sessionId: first.sessionId });
  } catch (err) {
    if (!failure) failure = timeoutError ?? err;
  } finally {
    clearTimeout(timer);
    currentAgent?.killNow();
    await mcp.close();
    if (options.out) {
      try {
        const target = path.resolve(options.out);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, fixtureLines(entries, sanitize));
      } catch (err) {
        safeLog(`could not write ${options.out}: ${err.message}`);
        if (!failure) failure = err;
      }
    }
  }

  const wireIn = entries.filter((entry) => entry.dir === 'in').length;
  const wireOut = entries.filter((entry) => entry.dir === 'out').length;
  const calls = entries.filter((entry) => entry.dir === 'note' && entry.event === 'mcp_call').length;
  if (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    safeLog(`FAILED: ${sanitize(message)}`);
    safeLog(`captured ${entries.length} entries (${wireIn} in, ${wireOut} out, ${calls} MCP calls) before failing`);
    return 1;
  }
  process.stdout.write(sanitize(
    `captured ${entries.length} entries (${wireIn} in, ${wireOut} out, ${calls} MCP calls)${options.out ? ` -> ${options.out}` : ''}\n`,
  ));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(HERE)) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
}
