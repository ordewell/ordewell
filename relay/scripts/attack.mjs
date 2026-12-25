/**
 * Attacks the relay as a stranger would, and says whether each attack stopped
 * where src/limits.ts and wrangler.jsonc say, and whether what must hold on
 * Cloudflare holds without its rate limit binding. Beside them, honest traffic
 * at its busiest, which must get through.
 *
 *   npm run attack      # two minutes or so; exits 1 when a limit did not hold
 *
 * It starts relays of its own with `wrangler dev` and attacks nothing else. It
 * says which address it comes from, which `wrangler dev` believes and Cloudflare
 * does not.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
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

// Each attack comes from addresses and keys of its own, so none spends another's limits.
const folder = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'relay-attack-'));
const open = join(scratch, 'wrangler.jsonc');
writeFileSync(open, readFileSync(join(folder, 'wrangler.jsonc'), 'utf8')
  .replace('"src/index.ts"', JSON.stringify(join(folder, 'src/index.ts'))).replace(/"limit": \d+/g, '"limit": 1000000000'));
const short = ['--config', open, '--var', `RELAY_DAY_REQUESTS:${SHORT_DAY}`];
const failed = (await against(attacks)) + (await against(unfiltered, '--config', open))
  + (await against(oneRoomThenEveryone, ...short)) + (await against(oneAddress, ...short)) + (await against(requestsAlone, '--config', open, '--var', 'RELAY_DAY_REQUESTS:1000')) + (await against(stopped, '--var', 'RELAY_STOP:1'));
rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : 'all held');
process.exit(failed ? 1 : 0);
