import { describe, expect, it } from 'vitest';
import { NoiseError, signEd25519 } from '../crypto';

describe('signEd25519', () => {
  // RFC 8032, section 7.1, TEST 2.
  it('signs as the RFC says for its seed', () => {
    const seed = Buffer.from('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb', 'hex');
    expect(signEd25519(seed, Buffer.from('72', 'hex')).toString('hex')).toBe(
      '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
    );
  });

  it('refuses a seed that is not 32 bytes', () => {
    expect(() => signEd25519(Buffer.alloc(31), Buffer.alloc(1))).toThrow(NoiseError);
  });
});
