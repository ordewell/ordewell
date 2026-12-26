/**
 * Attacks the relay as a stranger would, and says whether each attack stopped
 * where src/limits.ts and wrangler.jsonc say, and whether what must hold on
 * Cloudflare holds without its rate limit binding. Beside them, honest traffic
 * at its busiest, which must get through.
 *
 *   npm run attack                    # four minutes or so; exits 1 when a limit did not hold
 *   npm run attack -- push push-day   # these parts alone (`parts`, below)
 *
 * It starts relays of its own with `wrangler dev` and attacks nothing else. It
 * says which address it comes from, which `wrangler dev` believes and Cloudflare
 * does not. Apple is never asked: a server here stands in for it.
 */
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The relay under attack. */
let relay;

const wait = (ms) => new Promise((resume) => setTimeout(resume, ms));
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

/** Runs the attacks on a relay started for them. */
async function against(attacks, ...args) {
  const state = mkdtempSync(join(tmpdir(), 'relay-attack-'));
  const port = await freePort();
  const folder = fileURLToPath(new URL('..', import.meta.url));
  const server = spawn(process.execPath, [join(folder, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--port', String(port), '--persist-to', state, ...args], {
    cwd: folder, stdio: ['ignore', 'pipe', 'pipe'],
    // Tracing every message, `wrangler dev` handles a tenth of what the relay itself does.
    env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false', WRANGLER_SEND_METRICS: 'false' },
  });
  let said = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (data) => { said += data; });
  const over = new Promise((resume) => server.once('exit', resume));
  relay = new URL(`http://127.0.0.1:${port}`);
  try {
    for (const end = Date.now() + 30_000; !(await fetch(relay).then(() => true, () => false)); await wait(100)) {
      if (Date.now() > end || server.exitCode !== null) throw new Error(`wrangler dev did not start:\n${said}`);
    }
    let failed = 0;
    for (const [name, attack] of Object.entries(attacks)) {
      // `wrangler dev` counts by the clock's minute: an attack that crossed into the next would get twice as much.
      const left = 60_000 - (Date.now() % 60_000);
      if (left < 10_000) await wait(left + 50);
      const start = Date.now();
      const [held, saw] = await attack().catch((error) => [false, error.message]);
      if (!held) failed += 1;
      console.log(`${held ? 'held  ' : 'FAILED'} ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)\n         ${JSON.stringify(saw)}`);
    }
    return failed;
  } finally {
    server.kill();
    await over;
    rmSync(state, { recursive: true, force: true });
  }
}

const freshAddress = () => `10.${[...randomBytes(3)].join('.')}`;

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { key: publicKey.export({ format: 'jwk' }).x, sign: (text) => sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

function header(who, role, room) {
  const fields = { action: 'connect', role, room, key: who.key, ts: Math.floor(Date.now() / 1000), nonce: randomBytes(16).toString('base64url') };
  const signed = ['ordewell-relay-auth/1', relay.host, ...Object.values(fields), '-', '-'].join('\n');
  return ['v=1', ...Object.entries(fields).map(([name, value]) => `${name}=${value}`), `sig=${who.sign(signed)}`].join('; ');
}

/** One upgrade, by hand: a WebSocket library would hide the status, and would answer a close. */
function connect({ who = identity(), role = 'computer', room = who.key, from = freshAddress(), auth } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: relay.hostname, port: relay.port, path: '/v1/connect', agent: false,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'CF-Connecting-IP': from, 'Ordewell-Relay-Auth': auth ?? header(who, role, room),
      },
    });
    request.on('response', (response) => {
      response.resume();
      resolve({ status: response.statusCode, why: response.headers['ordewell-relay-refusal'], retryAfter: response.headers['retry-after'] });
    });
    request.on('upgrade', (_, socket, head) => resolve({ status: 101, who, room, line: new Line(socket, head) }));
    request.on('error', reject);
    request.end();
  });
}

/** A WebSocket that does as it likes: it notes a close and does not answer it. */
class Line {
  frames = 0;
  bytes = 0;
  code;
  cut = false;
  #left = Buffer.alloc(0);

  constructor(socket, head) {
    this.socket = socket;
    socket.on('data', (data) => this.#read(data));
    socket.on('close', () => { this.cut = true; });
    socket.on('error', () => { this.cut = true; });
    if (head.length > 0) this.#read(head);
  }

  #read(data) {
    this.#left = this.#left.length > 0 ? Buffer.concat([this.#left, data]) : data;
    for (;;) {
      const buffer = this.#left;
      if (buffer.length < 2) return;
      const short = buffer[1] & 127;
      const start = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (buffer.length < start) return;
      const size = short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short;
      if (buffer.length < start + size) return;
      if ((buffer[0] & 15) === 8) this.code ??= buffer.readUInt16BE(start);
      else {
        this.frames += 1;
        this.bytes += size;
      }
      this.#left = buffer.subarray(start + size);
    }
  }

  /** Resolves once the socket took it. The mask is zeros, which is a mask. */
  send(payload) {
    const size = payload.length;
    const head = size < 126 ? Buffer.from([0x82, 0x80 | size]) : size < 65536 ? Buffer.from([0x82, 0xfe, size >> 8, size & 255]) : Buffer.alloc(10);
    if (size >= 65536) {
      head.set([0x82, 0xff]);
      head.writeBigUInt64BE(BigInt(size), 2);
    }
    return new Promise((resume) => {
      if (this.cut || this.socket.destroyed) return resume();
      this.socket.write(Buffer.concat([head, Buffer.alloc(4), payload]), () => resume());
    });
  }

  control(message) {
    return this.send(Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify(message))]));
  }

  data(peer, size) {
    return this.send(Buffer.concat([Buffer.from([1]), Buffer.from(peer, 'base64url'), Buffer.alloc(size, 7)]));
  }

  async until(ready, ms = 5000) {
    for (const end = Date.now() + ms; !ready(this) && Date.now() < end;) await wait(10);
    return ready(this);
  }
}

/** What the relay says to a request about a typed code. */
async function code(body, from = freshAddress()) {
  const response = await fetch(new URL('/v1/code', relay), { method: 'POST', headers: { 'CF-Connecting-IP': from }, body: JSON.stringify(body) });
  await response.arrayBuffer();
  return { status: response.status, why: response.headers.get('ordewell-relay-refusal') };
}
const random = (size) => randomBytes(size).toString('base64url');
const guess = (from) => code({ type: 'code.take', address: random(32) }, from);
const leaveCode = (from, address = random(32)) => code({ type: 'code.leave', address, sealed: random(1040) }, from);

// ---- push ------------------------------------------------------------------

/** Stands in for Apple: checks who asks as Apple does, takes the notice, and remembers for which device it was. */
const appleKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const apple = { taken: [], gone: 0, refused: 0, dead: new Set(), real: undefined, unknown: 0, slow: 0 };
const appleServer = http.createServer((request, response) => {
  let body = '';
  request.on('data', (data) => { body += data; });
  request.on('end', () => {
    const [head = '', claims = '', signature = ''] = (request.headers.authorization ?? '').replace(/^bearer /, '').split('.');
    const known = verify('sha256', Buffer.from(`${head}.${claims}`), { key: appleKey.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
    const device = /^\/3\/device\/([0-9a-f]{64})$/.exec(request.url)?.[1];
    const say = (status, reason) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(reason && JSON.stringify({ reason }));
    if (!known || !device || request.headers['apns-topic'] !== 'ai.ordewell.app' || body.length > 4096) {
      apple.refused += 1;
      say(403, 'InvalidProviderToken');
    } else if (apple.real && !apple.real.has(device)) {
      // Counted when it is asked: whoever asked may be gone by the time it answers.
      apple.unknown += 1;
      setTimeout(() => say(400, 'BadDeviceToken'), apple.slow);
    } else if (apple.dead.has(device)) {
      apple.gone += 1;
      say(410, 'Unregistered');
    } else {
      apple.taken.push(device);
      say(200);
    }
  });
});

/** A signed request to one of the push routes, which can be sent more than once. */
function pushRequest(who, message) {
  const body = JSON.stringify(message);
  const fields = {
    action: message.type, role: message.type === 'push.send' ? 'computer' : 'phone', key: who.key, ts: Math.floor(Date.now() / 1000),
    nonce: randomBytes(16).toString('base64url'), body: createHash('sha256').update(body).digest('base64url'),
  };
  const signed = ['ordewell-relay-auth/1', relay.host, fields.action, fields.role, '-', fields.key, fields.ts, fields.nonce, '-', fields.body].join('\n');
  return { path: `/v1/${message.type.replace('.', '/')}`, body, auth: ['v=1', ...Object.entries(fields).map(([name, value]) => `${name}=${value}`), `sig=${who.sign(signed)}`].join('; ') };
}
async function pushed({ path, body, auth }, from = freshAddress()) {
  const response = await fetch(new URL(path, relay), { method: 'POST', headers: { 'CF-Connecting-IP': from, 'Ordewell-Relay-Auth': auth }, body });
  const said = await response.text();
  return {
    status: response.status, why: response.headers.get('ordewell-relay-refusal') ?? undefined, retryAfter: response.headers.get('retry-after'),
    credential: response.status === 200 ? JSON.parse(said).credential : undefined,
  };
}
const hex = () => randomBytes(32).toString('hex');
const registering = (phone, token = hex()) => pushRequest(phone, { type: 'push.register', token, environment: 'production' });
const sending = (computer, credential) => pushRequest(computer, { type: 'push.send', credential, ciphertext: random(1840) });
const takingBack = (phone, credential) => pushRequest(phone, { type: 'push.unregister', credential });

/** A phone that gave its computer a credential, which the computer used once unless it is `unused`. */
async function notified({ unused = false } = {}) {
  const [phone, computer, device] = [identity(), identity(), hex()];
  const asked = registering(phone, device);
  const { status, why, credential } = await pushed(asked);
  if (!credential) throw new Error(`the phone could not register: ${status} ${why}`);
  if (!unused) {
    const first = await pushed(sending(computer, credential));
    if (first.status !== 202) throw new Error(`the computer could not send: ${first.status} ${first.why}`);
  }
  return { phone, computer, device, credential, asked };
}
const takenFor = (device) => apple.taken.filter((one) => one === device).length;

/** The same as `tally`, `width` at a time. */
async function together(total, width, one) {
  const seen = {};
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < total) {
      const { status, why } = await one(next++);
      const answer = why ? `${status} ${why}` : String(status);
      seen[answer] = (seen[answer] ?? 0) + 1;
    }
  }));
  return seen;
}

/** How many of `total` connects made one after another got each answer. */
async function tally(total, one) {
  const seen = {};
  for (let i = 0; i < total; i++) {
    const { status, why, line } = await one(i);
    line?.socket.destroy();
    const answer = why ? `${status} ${why}` : String(status);
    seen[answer] = (seen[answer] ?? 0) + 1;
  }
  return seen;
}

/**
 * Sends to a phone that is not there until the relay closes the socket. It
 * answers each message it took, so `frames` is how many it did.
 */
async function until4008(line, most, one) {
  let sent = 0;
  while (sent < most && line.code === undefined && !line.cut) {
    await one(sent++);
    if (sent % 128 === 0) await wait(0);
  }
  await line.until(() => line.code !== undefined, 20_000);
  return sent;
}

async function pair() {
  const computer = await connect();
  const phone = identity();
  await computer.line.control({ type: 'allowlist', phones: [phone.key] });
  await wait(100);
  const there = await connect({ who: phone, role: 'phone', room: computer.room });
  if (there.status !== 101) throw new Error(`the phone was refused: ${there.status} ${there.why}`);
  return { computer, phone, there };
}

const attacks = {
  'one address with a new key each time gets 120 connects a minute': async () => {
    const from = freshAddress();
    const seen = await tally(200, () => connect({ from }));
    return [seen['101'] === 120 && seen['429 address-limit'] === 80, seen];
  },
  'one IPv6 /64 is one address': async () => {
    const seen = await tally(200, (i) => connect({ from: `2001:db8:1:1::${(i + 1).toString(16)}`, auth: 'nonsense' }));
    return [seen['400 bad-header'] === 120 && seen['429 address-limit'] === 80, seen];
  },
  'one IPv6 /48 gets 480, whichever /64 it uses': async () => {
    const seen = await tally(600, (i) => connect({ from: `2001:db8:2:${i.toString(16)}::1`, auth: 'nonsense' }));
    return [seen['400 bad-header'] === 480 && seen['429 address-limit'] === 120, seen];
  },
  'one key gets 20 a minute in one room, whatever its address': async () => {
    const who = identity();
    const seen = await tally(40, () => connect({ who }));
    return [seen['101'] === 20 && seen['429 key-limit'] === 20, seen];
  },
  'strangers who ask for rooms that do not exist are not told that they were removed': async () => {
    const seen = await tally(50, () => connect({ role: 'phone', room: identity().key }));
    return [seen['404 no-room'] === 50, seen];
  },
  'a flood of small messages is closed with 4008': async () => {
    const { line, room } = await connect();
    const start = Date.now();
    await until4008(line, 60_000, () => line.data(room, 1));
    const most = 4097 + 512 * ((Date.now() - start) / 1000);
    return [line.code === 4008 && line.frames >= 4096 && line.frames <= most, { taken: line.frames, code: line.code }];
  },
  'a flood of the largest messages is closed with 4008': async () => {
    const { line, room } = await connect();
    const start = Date.now();
    await until4008(line, 20_000, () => line.data(room, 65535));
    const most = 4096 + 64 * ((Date.now() - start) / 1000);
    return [line.code === 4008 && line.frames >= 4093 && line.frames <= most, { taken: line.frames, MiB: Math.round((line.frames * 65568) / 1048576), code: line.code }];
  },
  'a socket that ignores its close is cut': async () => {
    const { line, room } = await connect();
    let sent = 0;
    for (; sent < 200_000 && !line.cut; sent++) {
      await line.data(room, 1);
      if (sent % 128 === 0) await wait(1);
    }
    await line.until(() => line.cut, 10_000);
    return [line.cut && line.code === 4008, { sent, code: line.code, cut: line.cut }];
  },
  'a computer that allows and removes phones without end is closed with 4008': async () => {
    const { line } = await connect();
    const sent = await until4008(line, 200, async () => {
      const phone = identity().key;
      await line.control({ type: 'allow', phone });
      await line.control({ type: 'revoke', phone });
      await wait(5);
    });
    return [line.code === 4008 && sent >= 8, { phones: sent, code: line.code }];
  },
  'honest: two answers of 64 MiB at line speed': async () => {
    const { computer, phone, there } = await pair();
    for (let i = 0; i < 2 * 1025; i++) {
      await computer.line.data(phone.key, 65535 - 17);
      // The phone's credit for each 128 KiB it read.
      if (i % 2 === 1) await there.line.data(computer.room, 26);
    }
    const all = await there.line.until((line) => line.frames >= 2 * 1025, 20_000);
    return [all && computer.line.code === undefined && there.line.code === undefined, { MiB: Math.round(there.line.bytes / 1048576), computer: computer.line.code, phone: there.line.code }];
  },
  'honest: 480 streamed events a second for 20 seconds': async () => {
    const { computer, phone, there } = await pair();
    const start = Date.now();
    let sent = 0;
    while (Date.now() - start < 20_000) {
      for (const due = Math.floor(((Date.now() - start) / 1000) * 480); sent < due; sent++) await computer.line.data(phone.key, 300);
      await wait(20);
    }
    const all = await there.line.until((line) => line.frames > sent);
    return [all && computer.line.code === undefined, { sent, read: there.line.frames, code: computer.line.code }];
  },
  'honest: a phone and a computer that come back 9 times in a minute': async () => {
    const { computer, phone } = await pair();
    const seen = await tally(8, () => connect({ who: phone, role: 'phone', room: computer.room }));
    return [seen['101'] === 8, seen];
  },
};

/**
 * Against a relay whose rate limit binding stops nobody. Cloudflare's counts late
 * and let 200 connects at once by, where the one of `wrangler dev` counts exactly.
 */
const unfiltered = {
  'one key gets 20 at once in its room, and then one each 3 seconds': async () => {
    const who = identity();
    const start = Date.now();
    const seen = await tally(60, () => connect({ who }));
    const most = 21 + (Date.now() - start) / 3000;
    return [seen['101'] >= 20 && seen['101'] <= most && seen['101'] + seen['429 key-limit'] === 60, seen];
  },
  'one address that guesses typed codes gets 10 answers, and then one a second': async () => {
    const from = freshAddress();
    const start = Date.now();
    const seen = await tally(300, () => guess(from));
    const most = 11 + (Date.now() - start) / 1000;
    return [seen['404 no-code'] >= 10 && seen['404 no-code'] <= most && seen['404 no-code'] + seen['429 address-limit'] === 300, seen];
  },
  'everyone who guesses typed codes together gets 200 answers, and then 20 a second': async () => {
    // Whole again after what the attack before took.
    await wait(10_000);
    const start = Date.now();
    const seen = await tally(1000, () => guess());
    const most = 201 + (20 * (Date.now() - start)) / 1000;
    return [seen['404 no-code'] >= 200 && seen['404 no-code'] <= most && seen['404 no-code'] + seen['429 code-limit'] === 1000, seen];
  },
  'one address leaves 10 typed codes, and then 2 a minute': async () => {
    const from = freshAddress();
    const seen = await tally(50, () => leaveCode(from));
    return [seen['204'] === 10 && seen['429 address-limit'] === 40, seen];
  },
  'a thousand addresses leave 100 typed codes together, and then 20 a minute': async () => {
    const start = Date.now();
    const seen = await tally(1000, () => leaveCode());
    // Ten are the attack's before this one, less what came back since.
    const most = 101 + (Date.now() - start) / 3000;
    return [seen['204'] >= 90 && seen['204'] <= most && seen['204'] + seen['429 code-limit'] === 1000, seen];
  },
  'a flood about typed codes keeps no computer or phone from connecting': async () => {
    // 500 over 50 connections: more at once is this machine's queue of connects, and not the relay.
    const flood = Array.from({ length: 50 }, async () => {
      for (let i = 0; i < 10; i++) await guess();
    });
    const [{ there }] = await Promise.all([pair(), ...flood]);
    return [there.status === 101, { phone: there.status }];
  },
  'one address adds 60 phones to its rooms at once, and then one a minute': async () => {
    const from = freshAddress();
    const lines = [];
    for (let i = 0; i < 12; i++) {
      const { line } = await connect({ from });
      await line.control({ type: 'allowlist', phones: Array.from({ length: 8 }, () => identity().key) });
      lines.push(line);
    }
    await wait(500);
    // Seven rooms of 8 are 56; each that asked for more than was left was closed.
    const kept = lines.filter((line) => line.code === undefined).length;
    return [kept === 7 && lines.every((line, i) => i < 7 || line.code === 4008), { rooms: 12, kept }];
  },
  'one address that floods from 100 rooms at once is stopped by what they send together': async () => {
    const from = freshAddress();
    const sockets = [];
    for (let i = 0; i < 100; i++) sockets.push(await connect({ from }));
    const start = Date.now();
    // 3,500 each is under every room's own limit.
    await Promise.all(sockets.map(async ({ line, room }) => {
      for (let i = 0; i < 3500 && line.code === undefined; i++) await line.data(room, 1);
      await line.until(() => line.frames > 3500 || line.code !== undefined, 30_000);
    }));
    const taken = sockets.reduce((sum, { line }) => sum + line.frames, 0);
    const closed = sockets.filter(({ line }) => line.code === 4008).length;
    // Of each socket its connect's own frames are not counted by the second.
    const most = 51_200 + 5120 * ((Date.now() - start) / 1000) + 100 * 128;
    return [closed > 0 && taken <= most, { rooms: 100, closed, taken, most: Math.round(most) }];
  },
};

/**
 * Against relays whose day is a 25th of the free plan's, so that it can be used up
 * in seconds: a room has 20,000 frames of it, an address 40,000 and everyone 56,000.
 */
const SHORT_DAY = 4000;

/** Sends from one socket until it has taken `most` or is closed. */
async function flood({ line, room }, most) {
  for (let i = 0; i < most && line.code === undefined && !line.cut; i++) {
    await line.data(room, 1);
    if (i % 128 === 0) await wait(0);
  }
  await line.until(() => line.code !== undefined || line.cut || line.frames >= most, 10_000);
}
/** Whether a refusal says to come back after midnight UTC, or in an hour when that is sooner. */
const untilMidnight = ({ retryAfter }) => {
  const left = Math.min(3600, Math.ceil((86_400_000 - (Date.now() % 86_400_000)) / 1000));
  return Math.abs(Number(retryAfter) - left) <= 2;
};

const oneRoomThenEveryone = {
  'one room uses up its part of the day, whoever is in it, and is refused until midnight': async () => {
    const who = identity();
    // One that lists a phone, and so keeps a record. Another is a stranger's, whose address alone is held to its day.
    const first = await connect({ who });
    await first.line.control({ type: 'allowlist', phones: [identity().key] });
    await wait(200);
    first.line.socket.destroy();
    let taken = 0;
    let last;
    for (let i = 0; i < 40; i++) {
      // A new address each time, so that only the room can count them together.
      last = await connect({ who });
      if (last.status !== 101) break;
      await flood(last, 4000);
      taken += last.line.frames;
      last.line.socket.destroy();
      await wait(3000);
    }
    const other = await connect();
    other.line?.socket.destroy();
    return [last.why === 'day-limit' && untilMidnight(last) && taken <= 20_000 && taken > 15_000 && other.status === 101, { taken, status: last.status, why: last.why, retryAfter: last.retryAfter, another: other.status }];
  },
  'when everyone\'s day is used up nobody new is let in, and who is connected stays': async () => {
    const honest = await pair();
    let last;
    for (let i = 0; i < 60; i++) {
      last = await connect();
      if (last.status !== 101) break;
      await flood(last, 3500);
      last.line.socket.destroy();
    }
    // A front Worker goes by what it was told for some minutes, or until it counts a request again.
    for (let i = 0; i < 20 && last.status === 101; i++) last = await connect();
    const typed = await guess();
    const before = honest.there.line.frames;
    for (let i = 0; i < 100; i++) await honest.computer.line.data(honest.phone.key, 300);
    const stays = await honest.there.line.until((line) => line.frames >= before + 100);
    return [last.why === 'day-full' && untilMidnight(last) && typed.why === 'day-full' && stays, { status: last.status, why: last.why, retryAfter: last.retryAfter, typed: typed.why, stays }];
  },
};

const oneAddress = {
  'one address that opens its sockets first and then floods from all of them gets its part of the day and no more': async () => {
    const from = freshAddress();
    const sockets = [];
    for (let i = 0; i < 100; i++) sockets.push(await connect({ from }));
    await Promise.all(sockets.map((socket) => flood(socket, 4000)));
    const taken = sockets.reduce((sum, { line }) => sum + (line?.frames ?? 0), 0);
    const last = await connect({ from });
    // A neighbour behind the same address waits with it; anybody else does not.
    const other = await connect();
    return [taken <= 40_000 && last.why === 'day-limit' && untilMidnight(last) && other.status === 101, { taken, status: last.status, why: last.why, retryAfter: last.retryAfter, another: other.status }];
  },
};

const requestsAlone = {
  'a flood of refused requests from many addresses stops the relay at 60 in 100 of the day, before the website\'s are gone': async () => {
    const seen = await tally(1000, () => connect({ auth: 'nonsense' }));
    const last = await connect();
    return [last.why === 'day-full' && untilMidnight(last), { ...seen, last: last.why }];
  },
};

const stopped = {
  'the stop switch refuses everyone, and says to stay away an hour': async () => {
    const answer = await connect();
    return [answer.status === 503 && answer.why === 'stopped' && answer.retryAfter === '3600', answer];
  },
};

const pushes = {
  'a stranger with a credential, made up or stolen from a computer that used it, sends nothing and is not told which': async () => {
    const { phone, computer, device, credential } = await notified();
    const seen = await together(100, 20, (i) => pushed(sending(identity(), i % 2 ? credential : `pc1_${random(32)}`)));
    // Nor can another phone take it back.
    await pushed(takingBack(identity(), credential));
    const still = await pushed(sending(computer, credential));
    return [seen['410 no-credential'] === 100 && still.status === 202 && takenFor(device) === 2 && phone.key !== computer.key, { ...seen, owner: still.status, notices: takenFor(device) }];
  },
  'a thief and the computer that send first at the same moment: one of them owns the credential': async () => {
    const { computer, device, credential } = await notified({ unused: true });
    const thief = identity();
    const all = await Promise.all(Array.from({ length: 8 }, async (_, i) => ({ i, ...(await pushed(sending(i % 2 ? thief : computer, credential))) })));
    const owners = new Set(all.filter(({ status }) => status === 202).map(({ i }) => i % 2));
    // The owner's others may come while Apple is asked for its first.
    return [owners.size === 1 && takenFor(device) >= 1 && takenFor(device) <= 4, { owners: owners.size, notices: takenFor(device) }];
  },
  'a request that is sent again, alone or fifty at once, is taken once': async () => {
    const { phone, computer, device, credential } = await notified();
    const registers = registering(phone);
    const sends = sending(computer, credential);
    const seen = [await together(50, 50, () => pushed(registers)), await together(50, 50, () => pushed(sends))];
    return [seen[0]['200'] === 1 && seen[0]['401 replayed'] === 49 && seen[1]['202'] === 1 && seen[1]['401 replayed'] === 49 && takenFor(device) === 2, seen];
  },
  'a request that was changed, or is for another route, is refused': async () => {
    const { computer, device, credential } = await notified();
    const good = sending(computer, credential);
    const seen = [
      await pushed({ ...good, body: good.body.replace('push.send', 'push.sent') }), await pushed({ ...good, path: '/v1/push/register' }),
      await pushed({ ...good, body: good.body + ' '.repeat(5000) }), await pushed({ ...good, auth: 'nonsense' }),
    ].map(({ status, why }) => `${status} ${why}`);
    return [seen.join() === '401 bad-signature,400 bad-header,413 too-large,400 bad-header' && takenFor(device) === 1, seen];
  },
  'a phone that took its credential back gets nothing more, and its old requests bring nothing back': async () => {
    const { phone, computer, device, credential, asked } = await notified();
    const other = await notified();
    await pushed(takingBack(phone, credential));
    const seen = [await pushed(sending(computer, credential)), await pushed(asked), await pushed(takingBack(phone, other.credential)), await pushed(sending(other.computer, other.credential))]
      .map(({ status, why }) => why ? `${status} ${why}` : String(status));
    return [seen.join() === '410 no-credential,401 replayed,204,202' && takenFor(device) === 1, seen];
  },
  'a phone that Apple says is gone is asked for once': async () => {
    const { computer, device, credential } = await notified();
    apple.dead.add(device);
    const seen = await tally(10, () => pushed(sending(computer, credential)));
    return [seen['410 no-credential'] === 10 && takenFor(device) === 1 && apple.gone === 1, { ...seen, asked: apple.gone }];
  },
  'a flood with one credential, from many addresses at once, brings the phone 10 notices, and then one a minute': async () => {
    const { computer, device, credential } = await notified();
    const start = Date.now();
    const seen = await together(300, 50, () => pushed(sending(computer, credential)));
    // One of the ten went before.
    const most = 10 + (Date.now() - start) / 60_000;
    return [seen['202'] >= 9 && seen['202'] <= most && seen['202'] + seen['429 push-limit'] === 300 && takenFor(device) === seen['202'] + 1, seen];
  },
  'one address registers 20 phones at once, and then one a minute': async () => {
    const from = freshAddress();
    const start = Date.now();
    const seen = await together(200, 20, () => pushed(registering(identity()), from));
    const most = 21 + (Date.now() - start) / 60_000;
    return [seen['200'] >= 20 && seen['200'] <= most && seen['200'] + seen['429 address-limit'] === 200, seen];
  },
};

/** Alone on its relay, since it uses up everyone's day. */
const pushDay = {
  'one address sends 1,000 notices in a day, and everyone 5,000, and connects go on': async () => {
    const all = [];
    const before = apple.taken.length;
    // Each has sent one, for until Apple took that it has one at a time.
    await together(520, 20, async () => {
      all.push(await notified());
      return { status: 200 };
    });
    const from = freshAddress();
    const send = (i, address) => pushed(sending(all[i % all.length].computer, all[i % all.length].credential), address);
    const one = await together(1100, 50, (i) => send(i, from));
    const everyone = await together(3600, 50, (i) => send(i + 1100));
    const { status } = await connect();
    const notices = apple.taken.length - before;
    return [one['202'] === 1000 && one['429 address-limit'] === 100 && everyone['429 day-full'] > 0 && notices === 5000 && apple.refused === 0 && status === 101, { one, everyone, notices, connect: status }];
  },
};

/** Alone on its relay too. While it runs Apple knows only the devices in `apple.real`. */
const pushMadeUp = {
  'device tokens that are made up have Apple asked once for each, however many sends come together': async () => {
    apple.real = new Set();
    apple.slow = 50;
    const [computer, device] = [identity(), hex()];
    apple.real.add(device);
    const { credential } = await pushed(registering(identity(), device));
    // Five IPv6 sites. Each registers what it may at once, and sends ten together with every credential.
    const seen = {};
    let registered = 0;
    await Promise.all(Array.from({ length: 5 }, async (_, site) => {
      const from = `2001:db8:${(0xf0 + site).toString(16)}::1`;
      for (let i = 0; i < 20; i++) {
        const { credential: made } = await pushed(registering(identity()), from);
        if (!made) continue;
        registered += 1;
        const who = identity();
        for (const { status, why } of await Promise.all(Array.from({ length: 10 }, () => pushed(sending(who, made), from)))) {
          const answer = why ? `${status} ${why}` : String(status);
          seen[answer] = (seen[answer] ?? 0) + 1;
        }
      }
    }));
    const asked = apple.unknown;
    const honest = await pushed(sending(computer, credential));
    apple.real = undefined;
    return [registered === 100 && asked === registered && honest.status === 202 && takenFor(device) === 1, { registered, asked, ...seen, honest: honest.status }];
  },
};

const pushRequestsAlone = {
  'a flood about push stops at 60 in 100 of the day, before the website\'s requests are gone, and Apple hears of none of it': async () => {
    const { computer, credential } = await notified();
    const before = apple.taken.length;
    const seen = await tally(1000, () => pushed({ ...sending(identity(), credential), auth: 'nonsense' }));
    const last = await pushed(sending(computer, credential));
    return [last.why === 'day-full' && untilMidnight(last) && apple.taken.length === before, { ...seen, last: last.why }];
  },
};

const pushOff = {
  'push that is off says so to who registers or sends, and stops nothing else': async () => {
    const seen = [await pushed(registering(identity())), await pushed(sending(identity(), `pc1_${random(32)}`)), await pushed(takingBack(identity(), `pc1_${random(32)}`)), await connect()]
      .map(({ status, why }) => why ? `${status} ${why}` : String(status));
    return [seen.join() === '503 push-off,503 push-off,204,101', seen];
  },
};

// Each attack comes from addresses and keys of its own, so none spends another's limits.
const folder = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'relay-attack-'));
const open = join(scratch, 'wrangler.jsonc');
writeFileSync(open, readFileSync(join(folder, 'wrangler.jsonc'), 'utf8')
  .replace('"src/index.ts"', JSON.stringify(join(folder, 'src/index.ts'))).replace(/"limit": \d+/g, '"limit": 1000000000'));
// The same relay with a key for push. Its Apple is the server above, which only this wrapper sends it to.
await new Promise((resume) => { appleServer.listen(0, '127.0.0.1', resume); });
writeFileSync(join(scratch, 'pushes.mjs'), `
import relay from ${JSON.stringify(join(folder, 'src/index.ts'))};
export * from ${JSON.stringify(join(folder, 'src/index.ts'))};
export default relay;
const real = globalThis.fetch;
globalThis.fetch = (url, init) => real(String(url).replace(/^https:\\/\\/api(\\.sandbox)?\\.push\\.apple\\.com(?=\\/)/, 'http://127.0.0.1:${appleServer.address().port}'), init);
`);
const withPush = join(scratch, 'pushes.jsonc');
const appleVars = { APNS_KEY: appleKey.privateKey.export({ format: 'pem', type: 'pkcs8' }), APNS_KEY_ID: 'ATTACK0001', APNS_TEAM_ID: 'TEAM000001' };
writeFileSync(withPush, readFileSync(open, 'utf8')
  .replace(/"main": .*,/, () => `"main": ${JSON.stringify(join(scratch, 'pushes.mjs'))},\n  "vars": ${JSON.stringify(appleVars)},`));
const short = ['--config', open, '--var', `RELAY_DAY_REQUESTS:${SHORT_DAY}`];
const parts = {
  filtered: [attacks],
  unfiltered: [unfiltered, '--config', open],
  room: [oneRoomThenEveryone, ...short],
  address: [oneAddress, ...short],
  requests: [requestsAlone, '--config', open, '--var', 'RELAY_DAY_REQUESTS:1000'],
  stopped: [stopped, '--var', 'RELAY_STOP:1'],
  push: [pushes, '--config', withPush],
  'push-day': [pushDay, '--config', withPush],
  'push-made-up': [pushMadeUp, '--config', withPush],
  'push-requests': [pushRequestsAlone, '--config', withPush, '--var', 'RELAY_DAY_REQUESTS:1000'],
  'push-no-key': [pushOff],
  'push-off': [pushOff, '--config', withPush, '--var', 'RELAY_PUSH_STOP:on'],
};
const chosen = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(parts);
const unknown = chosen.find((name) => !Object.hasOwn(parts, name));
let failed = unknown ? 1 : 0;
if (unknown) console.error(`no part ${unknown}: ${Object.keys(parts).join(' ')}`);
else for (const name of chosen) failed += await against(...parts[name]);
appleServer.close();
rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : 'all held');
process.exit(failed ? 1 : 0);
