import { describe, expect, it } from 'vitest';
import {
  CHANNEL_LIMITS, ChannelRefusal, DAEMON_CONTRACT, OLDEST_PHONE_CONTRACT, PhoneChannel, decodeChannelMessage, encodeChannelMessage, type ChannelMessage, type ChannelSender,
} from '../../..';
import { bytesOf, messageOf, plain, vectors, type Bytes, type Step } from './vectors';

/** Everything a channel has to send now, as the vectors write it. */
function sent(channel: PhoneChannel, party: ChannelSender): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let bytes = channel.take(); bytes; bytes = channel.take()) {
    const message = decodeChannelMessage(bytes, party);
    if (!message.ok) throw new Error(`sent what its reader refuses: ${message.error} (${message.detail})`);
    out.push(plain(message.value));
  }
  return out;
}

const received = (value: Record<string, unknown>): Uint8Array =>
  ('kind' in value ? encodeChannelMessage(messageOf(value)) : bytesOf(value as Bytes));

function act(channel: PhoneChannel, step: Record<string, unknown>): void {
  const bytes = (name: string) => bytesOf((step[name] ?? {}) as Bytes);
  const open = (): number => (step.do === 'call'
    ? channel.call({ method: step.method as 'GET', path: step.path as string, ...(step.body ? { body: bytes('body') } : {}) })
    : channel.stream(step.path as string));
  switch (step.do) {
    case 'call':
    case 'stream':
      if (step.refused === undefined) return expect(open()).toBe(step.id);
      try {
        open();
      } catch (err) {
        return expect(err instanceof ChannelRefusal && err.code).toBe(step.refused);
      }
      throw new Error(`opened what should be refused as ${String(step.refused)}`);
    case 'answer':
      return channel.answer(step.id as number, step.status as number, bytes('body'));
    case 'frame':
      return expect(channel.frame(step.id as number, bytes('data'))).toBe(step.queued ?? true);
    case 'close': {
      const { id, code, detail, socket } = step as { id: number; code: 'cancelled'; detail?: string; socket?: number };
      return channel.close(id, code, { detail, socket });
    }
    case 'ping':
      return channel.ping();
    case 'end':
      return channel.end(step.code as 'going-away');
    default:
      throw new Error(`no such step: ${String(step.do)}`);
  }
}

function openMany(channel: PhoneChannel, party: ChannelSender, count: number): void {
  for (let id = 1; id <= count; id++) {
    if (party === 'phone') expect(channel.stream('/ws/session/s')).toBe(id);
    else expect(channel.receive(encodeChannelMessage({ kind: 'stream', id, path: '/ws/session/s' }))).toHaveLength(1);
  }
}

function play(channel: PhoneChannel, party: ChannelSender, step: Step): void {
  if (step.opens !== undefined) openMany(channel, party, step.opens);
  else if (step.receive) expect(channel.receive(received(step.receive)).map(plain)).toEqual(step.events?.map(plain));
  else if (step.sends) expect(sent(channel, party)).toEqual(step.sends.map(plain));
  else act(channel, step);
}

describe('a phone channel (channel.json conversations)', () => {
  it.each(vectors.conversations.map((v) => [v.name, v] as const))('%s', (_name, v) => {
    const channel = new PhoneChannel({ party: v.party, contract: v.contract, since: v.since });
    v.steps.forEach((step, at) => {
      try {
        play(channel, v.party, step);
      } catch (err) {
        throw new Error(`step ${at + 1}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    });
  });
});

/** Two ends joined by nothing but their messages, in order. */
function joined() {
  const phone = new PhoneChannel({ party: 'phone', contract: 11, since: 11 });
  const computer = new PhoneChannel({ party: 'computer', contract: 11, since: 11 });
  const events: Record<ChannelSender, Record<string, unknown>[]> = { phone: [], computer: [] };
  const run = () => {
    for (let moved = true; moved;) {
      moved = false;
      for (const [from, to, name] of [[phone, computer, 'computer'], [computer, phone, 'phone']] as const) {
        const bytes = from.take();
        if (!bytes) continue;
        moved = true;
        events[name].push(...to.receive(bytes).map(plain));
      }
    }
  };
  run();
  return { phone, computer, events, run };
}

describe('two ends of a phone channel', () => {
  it('carry a large upload, a large answer and a busy stream at once, whole and in order', () => {
    const { phone, computer, events, run } = joined();
    const upload = Uint8Array.from({ length: 1_000_003 }, (_, at) => at % 251);
    const answer = Uint8Array.from({ length: 3_000_001 }, (_, at) => at % 241);
    const get = phone.call({ method: 'GET', path: '/api/files/content' });
    const put = phone.call({ method: 'PUT', path: '/api/files/content', body: upload });
    const stream = phone.stream('/ws/session/s');
    run();
    expect(events.computer).toContainEqual(plain({ type: 'call', id: put, method: 'PUT', path: '/api/files/content', body: upload }));
    computer.answer(get, 200, answer);
    const frames = Array.from({ length: 40 }, (_, at) => new TextEncoder().encode(`{"seq":${at}}`));
    for (const frame of frames) expect(computer.frame(stream, frame)).toBe(true);
    run();
    expect(events.phone).toContainEqual(plain({ type: 'answer', id: get, status: 200, body: answer }));
    expect(events.phone.filter((event) => event.type === 'frame')).toEqual(frames.map((data) => plain({ type: 'frame', id: stream, data })));
    // The stream was not kept waiting for the answer.
    expect(events.phone.at(-1)?.type).toBe('answer');
  });

  it('close an answer past the largest rather than send it', () => {
    const { phone, computer, events, run } = joined();
    const id = phone.call({ method: 'GET', path: '/api/files/content' });
    run();
    computer.answer(id, 200, new Uint8Array(CHANNEL_LIMITS.maxAnswerBytes + 1));
    run();
    expect(events.phone.at(-1)).toEqual({ type: 'close', id, code: 'too-large' });
  });

  it('take a new exchange for each one that ended', () => {
    const { phone, computer, events, run } = joined();
    for (let round = 0; round < CHANNEL_LIMITS.maxOpen * 2; round++) {
      const id = phone.call({ method: 'GET', path: '/api/server' });
      run();
      computer.answer(id, 200, new Uint8Array(2));
      run();
    }
    expect(events.phone.filter((event) => event.type === 'answer')).toHaveLength(CHANNEL_LIMITS.maxOpen * 2);
  });
});

describe('the phone', () => {
  it('leaves an exchange whose answer passes the largest, and keeps the channel', () => {
    const phone = new PhoneChannel({ party: 'phone', contract: 11, since: 11 });
    const read = (message: ChannelMessage) => phone.receive(encodeChannelMessage(message));
    read({ kind: 'welcome', version: 1, contract: 11, since: 11 });
    const id = phone.call({ method: 'GET', path: '/api/files/content' });
    read({ kind: 'answer', id, status: 200 });
    const piece = encodeChannelMessage({ kind: 'more', id, data: new Uint8Array(CHANNEL_LIMITS.maxPieceBytes) });
    let events: ReturnType<typeof read> = [];
    for (let got = 0; got <= CHANNEL_LIMITS.maxAnswerBytes; got += CHANNEL_LIMITS.maxPieceBytes) {
      events = phone.receive(piece);
      sent(phone, 'phone');
    }
    expect(events).toEqual([{ type: 'close', id, code: 'too-large' }]);
    expect(phone.ended).toBe(false);
    expect(phone.stream('/ws/session/s')).toBe(id + 1);
  });
});

describe('the contracts this daemon answers a phone with', () => {
  it('take in an app built for this daemon', () => {
    expect(OLDEST_PHONE_CONTRACT).toBeLessThanOrEqual(DAEMON_CONTRACT);
    const computer = new PhoneChannel({ party: 'computer', contract: DAEMON_CONTRACT, since: OLDEST_PHONE_CONTRACT });
    const hello = encodeChannelMessage({ kind: 'hello', versions: [1], contract: DAEMON_CONTRACT, since: DAEMON_CONTRACT });
    expect(computer.receive(hello)).toEqual([{ type: 'open', contract: DAEMON_CONTRACT, since: DAEMON_CONTRACT }]);
  });
});

describe('what either side is told of why', () => {
  it('is cut to the longest detail between characters', () => {
    const computer = new PhoneChannel({ party: 'computer', contract: 11, since: 11 });
    computer.receive(encodeChannelMessage({ kind: 'hello', versions: [1], contract: 11, since: 11 }));
    computer.receive(encodeChannelMessage({ kind: 'call', id: 1, method: 'GET', path: '/api/server' }));
    sent(computer, 'computer');
    computer.close(1, 'refused', { detail: `x${'é'.repeat(400)}` });
    expect(sent(computer, 'computer')).toEqual([{ kind: 'close', id: 1, code: 'refused', detail: `x${'é'.repeat(255)}` }]);
  });
});
