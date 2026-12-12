import { isIPv4, isIPv6 } from 'node:net';

/**
 * Whether a remote image may be fetched from an address: only one on the
 * public internet. The daemon and the ssh tunnels listen on loopback, and a
 * home or office network answers on private ones, so an image URL in a file
 * an agent wrote must never reach either (fetch.ts).
 *
 * The address is a literal as the resolver or a socket reports it, never a
 * host name: `isIPv4` takes only four plain decimal parts, so `127.1`,
 * `0x7f.0.0.1` and `2130706433` are not addresses here and are refused (the
 * URL parser has already turned such a host into its dotted form).
 */

/** IANA's IPv4 special-purpose blocks (RFC 6890 and later), and multicast and the reserved rest. */
const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function ipv4Number(address: string): number {
  return address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
}

function publicIpv4(value: number): boolean {
  return IPV4_BLOCKED.every(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) !== Math.floor(ipv4Number(base) / 2 ** (32 - bits)));
}

/** An IPv6 address as its eight 16-bit groups, a dotted IPv4 tail included. */
function groupsOf(address: string): number[] {
  let text = address.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (dotted !== undefined) {
    const value = ipv4Number(dotted);
    text = `${text.slice(0, -dotted.length)}${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string): number[] => (part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16)));
  const front = parse(head);
  const back = tail === undefined ? [] : parse(tail);
  return [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back];
}

function publicIpv6(address: string): boolean {
  const g = groupsOf(address);
  const embedded = (high: number, low: number): number => high * 65536 + low;
  // NAT64's well-known prefix carries an IPv4 address, which DNS64 answers for an IPv4-only host.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return publicIpv4(embedded(g[6] ?? 0, g[7] ?? 0));
  // Global unicast is 2000::/3; everything outside it (loopback, mapped and compatible IPv4, unique and link local, multicast) is not public.
  const first = g[0] ?? 0;
  if ((first & 0xe000) !== 0x2000) return false;
  // 2001::/23 (Teredo, ORCHID and the other IETF assignments), documentation, and 6to4 of a non-public IPv4 address.
  if (first === 0x2001 && (g[1] ?? 0) < 0x200) return false;
  if (first === 0x2001 && g[1] === 0xdb8) return false;
  if (first === 0x3fff) return false;
  if (first === 0x2002) return publicIpv4(embedded(g[1] ?? 0, g[2] ?? 0));
  return true;
}

export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return publicIpv4(ipv4Number(address));
  // A zone names an interface of this machine: only ever on a link-local address.
  if (address.includes('%')) return false;
  return isIPv6(address) && publicIpv6(address);
}
