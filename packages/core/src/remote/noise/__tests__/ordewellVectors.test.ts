import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, removeDir, setEnv } from '../../../testEnv';
import { encodeComputerIdentity, encodePairedPhones, encodePendingPairing, fromBase64url } from '../../relay';
import { acceptConnect, acceptPairing, openPush, sealPush, startConnect, startPairing } from '../handshakes';
import { E2eStore } from '../store';
import { type OrdewellNoiseRefusal, type OrdewellNoiseTranscript, checkOrdewellNoiseRefusal, checkOrdewellNoiseTranscript } from '../vectors';
import { type WireVectors, makeOrdewellVectors } from './makeOrdewellVectors';

const PROTOCOL = join(__dirname, '../../../../../../protocol/vectors');
const FILE = join(PROTOCOL, 'noise', 'ordewell.json');
const wire = JSON.parse(readFileSync(join(PROTOCOL, 'wire.json'), 'utf8')) as WireVectors;
if (process.env.ORDEWELL_WRITE_NOISE_VECTORS === '1') writeFileSync(FILE, `${JSON.stringify(makeOrdewellVectors(wire), null, 2)}\n`);
const vectors = JSON.parse(readFileSync(FILE, 'utf8')) as { transcripts: OrdewellNoiseTranscript[]; refusals: OrdewellNoiseRefusal[] };

const transcript = (name: string) => vectors.transcripts.find((t) => t.name === name) as OrdewellNoiseTranscript;
const hex = (text: string) => Buffer.from(text, 'hex');
const raw = (text: string) => Buffer.from(fromBase64url(text) as Uint8Array);
const sent = (t: OrdewellNoiseTranscript, sender: 'initiator' | 'responder') => t.messages.filter((m) => m.sender === sender).map((m) => hex(m.ciphertext));

describe('Ordewell\'s Noise transcripts', () => {
  it('cover pairing, connecting and push', () => {
    expect(vectors.transcripts.map((t) => t.protocol_name)).toEqual([
      'Noise_IKpsk1_25519_AESGCM_SHA256', 'Noise_IK_25519_AESGCM_SHA256', 'Noise_K_25519_AESGCM_SHA256',
    ]);
  });

  it('are what this implementation makes from their keys', () => {
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual(JSON.parse(JSON.stringify(makeOrdewellVectors(wire))));
  });

  for (const t of vectors.transcripts) {
    it(`${t.name} matches`, () => {
      expect(checkOrdewellNoiseTranscript(t)).toEqual([]);
    });
  }

  for (const refusal of vectors.refusals) {
    it(`refuses ${refusal.name} (${refusal.error})`, () => {
      expect(checkOrdewellNoiseRefusal(refusal, vectors.transcripts)).toEqual([]);
    });
  }

  it('reports a transcript whose frame was changed, and a refusal with another code', () => {
    const t = transcript('connect');
    const messages = t.messages.map((m, i) => (i === 4 ? { ...m, ciphertext: `00${m.ciphertext.slice(2)}` } : m));
    expect(checkOrdewellNoiseTranscript({ ...t, messages })).not.toEqual([]);
    const refusal = vectors.refusals.find((r) => r.error === 'low-order') as OrdewellNoiseRefusal;
    expect(checkOrdewellNoiseRefusal({ ...refusal, error: 'decrypt' }, vectors.transcripts)).not.toEqual([]);
    expect(checkOrdewellNoiseRefusal({ ...refusal, received: [sent(transcript('connect'), 'initiator')[0].toString('hex')] }, vectors.transcripts)).not.toEqual([]);
  });
});

describe('the daemon\'s handshakes, held to the transcripts', () => {
  let home: string;
  let restore: () => void;
  let store: E2eStore;
  const NOW = 1_797_500_000;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ordewell-noise-vectors-'));
    restore = setEnv(homeEnv(home));
    const dir = join(home, '.ordewell', 'e2e');
    mkdirSync(join(dir, 'pairing'), { recursive: true });
    writeFileSync(join(dir, 'identity.json'), encodeComputerIdentity({
      v: 1, createdAt: '2026-12-19T00:00:00.000Z', noise: wire.keys.computerNoise, relay: wire.keys.computerRelay,
    }));
    store = new E2eStore();
  });
  afterEach(async () => {
    restore();
    await removeDir(home);
  });

  const phoneSide = (t: OrdewellNoiseTranscript) => ({
    phoneNoise: raw(wire.keys.phoneNoise.private), phoneRelay: raw(wire.keys.phoneRelay.public), room: raw(wire.keys.computerRelay.public),
    computerNoise: raw(wire.keys.computerNoise.public), ephemeral: hex(t.init_ephemeral),
  });

  it('pairs as the pair transcript does, and lists the phone on its confirmation', () => {
    const t = transcript('pair');
    const pending = wire.pendingPairing.valid[0].decoded;
    writeFileSync(join(home, '.ordewell', 'e2e', 'pairing', `${pending.id}.json`), encodePendingPairing({ v: 1, ...pending, expires: NOW + 300 }));
    const started = startPairing({ ...phoneSide(t), pairing: raw(pending.id), secret: raw(pending.secret) });
    const [first, reply, confirm, welcome] = t.messages.map((m) => hex(m.ciphertext));
    expect(started.message.equals(first)).toBe(true);
    const accepted = acceptPairing({ store, peer: raw(wire.keys.phoneRelay.public), message: first, nowSeconds: NOW, ephemeral: hex(t.resp_ephemeral as string) });
    expect(accepted.reply.equals(reply)).toBe(true);
    const phone = started.finish(reply);
    expect(phone.send(hex(t.messages[2].payload).subarray(1))[0].equals(confirm)).toBe(true);
    expect(accepted.confirm(confirm)).toMatchObject({ name: 'Alex’s iPhone', noise: wire.keys.phoneNoise.public, relay: wire.keys.phoneRelay.public });
    expect(accepted.session.send(Buffer.from('paired'))[0].equals(welcome)).toBe(true);
    expect(phone.receive(welcome)?.toString()).toBe('paired');
  });

  const listPhone = () => writeFileSync(join(home, '.ordewell', 'e2e', 'devices.json'), encodePairedPhones({ v: 1, phones: [{
    id: 'EBESExQVFhcYGRobHB0eHw', name: 'Alex’s iPhone', noise: wire.keys.phoneNoise.public, relay: wire.keys.phoneRelay.public, pairedAt: '2026-12-19T00:00:00.000Z',
  }] }));

  it('ends a session at the frame a refusal ends with, and reads nothing after it', () => {
    listPhone();
    const frames = vectors.refusals.filter((r) => r.transcript === 'connect' && r.party === 'responder' && r.received.length > 1);
    expect(frames.map((r) => r.error)).toContain('bad-frame');
    for (const { name, received, error } of frames) {
      const [first, ...rest] = received.map(hex);
      const { session } = acceptConnect({ store, peer: raw(wire.keys.phoneRelay.public), message: first, ephemeral: hex(transcript('connect').resp_ephemeral as string) });
      const last = rest.pop() as Buffer;
      for (const frame of rest) session.receive(frame);
      expect(() => session.receive(last), name).toThrow(expect.objectContaining({ code: error }));
      expect(() => session.receive(last), name).toThrow(expect.objectContaining({ code: 'state' }));
    }
  });

  it('connects as the connect transcript does, frames, pieces and rekeys included', () => {
    const t = transcript('connect');
    listPhone();
    const started = startConnect(phoneSide(t));
    const fromPhone = sent(t, 'initiator');
    const fromComputer = sent(t, 'responder');
    expect(started.message.equals(fromPhone[0])).toBe(true);
    const accepted = acceptConnect({ store, peer: raw(wire.keys.phoneRelay.public), message: fromPhone[0], ephemeral: hex(t.resp_ephemeral as string) });
    expect(accepted.reply.equals(fromComputer[0])).toBe(true);
    expect(fromPhone.slice(1).map((frame) => accepted.session.receive(frame)?.toString())).toEqual([
      'first', 'second', undefined, 'one message, in two frames', undefined, 'after the phone rekeyed', '',
    ]);
    expect(accepted.session.send(Buffer.from('reply'))[0].equals(fromComputer[1])).toBe(true);
    expect(accepted.session.rekey().equals(fromComputer[2])).toBe(true);
    expect(accepted.session.send(Buffer.from('after the computer rekeyed'))[0].equals(fromComputer[3])).toBe(true);
    const phone = started.finish(fromComputer[0]);
    expect(fromComputer.slice(1).map((frame) => phone.receive(frame)?.toString())).toEqual(['reply', undefined, 'after the computer rekeyed']);
  });

  it('seals and opens a push as the push transcript does', () => {
    const t = transcript('push');
    const notice = hex(t.messages[0].payload);
    const parties = { room: raw(wire.keys.computerRelay.public), phoneRelay: raw(wire.keys.phoneRelay.public) };
    const sealed = sealPush({ ...parties, computerNoise: raw(wire.keys.computerNoise.private), phoneNoise: raw(wire.keys.phoneNoise.public), notice, ephemeral: hex(t.init_ephemeral) });
    expect(sealed.toString('hex')).toBe(t.messages[0].ciphertext);
    expect(openPush({ ...parties, phoneNoise: raw(wire.keys.phoneNoise.private), computerNoise: raw(wire.keys.computerNoise.public), message: sealed }).equals(notice)).toBe(true);
  });
});
