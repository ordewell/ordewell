import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPublishedNoiseVector, type PublishedNoiseVector } from '../vectors';

// The files the iOS app and the Electron check run too (protocol/README.md).
const VECTORS = join(__dirname, '../../../../../../protocol/vectors/noise');
const published = JSON.parse(readFileSync(join(VECTORS, 'published.json'), 'utf8')) as { vectors: PublishedNoiseVector[] };

describe('the published Noise vectors', () => {
  it('cover every protocol ADR-0088 uses', () => {
    const names = new Set(published.vectors.map((vector) => vector.protocol_name));
    for (const name of ['Noise_IKpsk1_25519_AESGCM_SHA256', 'Noise_IK_25519_AESGCM_SHA256', 'Noise_K_25519_AESGCM_SHA256']) {
      expect(names).toContain(name);
    }
  });

  for (const vector of published.vectors) {
    it(`${vector.source}: ${vector.protocol_name}`, () => {
      expect(checkPublishedNoiseVector(vector)).toEqual([]);
    });
  }

  it('reports a vector whose ciphertext was changed', () => {
    const vector = published.vectors.find((v) => v.protocol_name === 'Noise_IKpsk1_25519_AESGCM_SHA256') as PublishedNoiseVector;
    const messages = vector.messages.map((message) => ({ ...message }));
    const last = messages[messages.length - 1];
    last.ciphertext = `${last.ciphertext.slice(0, -2)}${last.ciphertext.endsWith('00') ? '01' : '00'}`;
    expect(checkPublishedNoiseVector({ ...vector, messages })).not.toEqual([]);
  });

  it('reports a vector whose handshake hash was changed', () => {
    const vector = published.vectors.find((v) => v.protocol_name === 'Noise_K_25519_AESGCM_SHA256' && v.handshake_hash) as PublishedNoiseVector;
    expect(checkPublishedNoiseVector({ ...vector, handshake_hash: '00'.repeat(32) })).not.toEqual([]);
  });
});
