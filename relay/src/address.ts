/**
 * The names a client's address is counted under. An IPv4 address is one. An
 * IPv6 address is its /64, which is what one home or one phone is given and can
 * change within at will, and also its /48, which is what a site is given and
 * holds 65,536 of those.
 */
export interface AddressKeys {
  own: string;
  site?: string;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** `address` is `CF-Connecting-IP`, which Cloudflare sets over whatever a client sent. */
export function addressKeys(address: string | null): AddressKeys {
  const text = (address ?? '').trim().toLowerCase();
  if (IPV4.test(text)) return { own: text };
  const groups = ipv6Groups(text);
  // Never on Cloudflare. Counted together, so that a missing address is not a way around the count.
  if (!groups) return { own: 'unknown' };
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) return { own: [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.') };
  const prefix = (count: number) => groups.slice(0, count).map((group) => group.toString(16)).join(':');
  return { own: `${prefix(4)}/64`, site: `${prefix(3)}/48` };
}

/** The filter in front of every Durable Object. It counts late, so no limit rests on it. */
export async function passes({ own, site }: AddressKeys, env: Env): Promise<boolean> {
  return (await env.ADDRESS_LIMITER.limit({ key: own })).success
    && (site === undefined || (await env.SITE_LIMITER.limit({ key: site })).success);
}

function ipv6Groups(text: string): number[] | undefined {
  // The last 32 bits may be written as an IPv4 address.
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  const plain = dotted
    ? `${dotted[1]}${((Number(dotted[2]) << 8) | Number(dotted[3])).toString(16)}:${((Number(dotted[4]) << 8) | Number(dotted[5])).toString(16)}`
    : text;
  const halves = plain.split('::');
  if (halves.length > 2) return undefined;
  const [head, tail] = halves.map((half) => (half === '' ? [] : half.split(':')));
  const missing = 8 - head.length - (tail?.length ?? 0);
  if (tail ? missing < 1 : missing !== 0) return undefined;
  const all = tail ? [...head, ...Array<string>(missing).fill('0'), ...tail] : head;
  if (!all.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  return all.map((group) => Number.parseInt(group, 16));
}
