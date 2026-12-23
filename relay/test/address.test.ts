import { describe, expect, it } from 'vitest';
import { addressKeys } from '../src/address';

describe('what an address is counted under', () => {
  it.each([
    ['203.0.113.7', { own: '203.0.113.7' }],
    // One home or phone may take any address in its /64; one site any /64 in its /48.
    ['2001:db8:1:2:3:4:5:6', { own: '2001:db8:1:2/64', site: '2001:db8:1/48' }],
    ['2001:DB8:1:2:ffff:ffff:ffff:ffff', { own: '2001:db8:1:2/64', site: '2001:db8:1/48' }],
    ['2001:db8:1:2::9', { own: '2001:db8:1:2/64', site: '2001:db8:1/48' }],
    ['2001:0db8:0001:0002::', { own: '2001:db8:1:2/64', site: '2001:db8:1/48' }],
    ['2001:db8::1', { own: '2001:db8:0:0/64', site: '2001:db8:0/48' }],
    ['::1', { own: '0:0:0:0/64', site: '0:0:0/48' }],
    ['2001:db8:1:2::192.0.2.1', { own: '2001:db8:1:2/64', site: '2001:db8:1/48' }],
    // The same client whichever way it is written.
    ['::ffff:203.0.113.7', { own: '203.0.113.7' }],
    ['::ffff:cb00:7107', { own: '203.0.113.7' }],
  ])('%s', (address, keys) => {
    expect(addressKeys(address)).toEqual(keys);
  });

  it.each([null, '', 'nonsense', '1.2.3', '1::2::3', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '12345::', '2001:db8:1:2:3:4:5:6::'])(
    'counts %j with every other it cannot read', (address) => {
      expect(addressKeys(address)).toEqual({ own: 'unknown' });
    },
  );
});
