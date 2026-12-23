/** A CALL message as a phone that checks nothing writes it: kind 3, the id, then its JSON. */
export function encodeRaw(id: number, fields: { method: string; path: string }): Uint8Array {
  const json = Buffer.from(JSON.stringify(fields));
  const head = Buffer.alloc(5);
  head[0] = 0x03;
  head.writeUInt32BE(id, 1);
  return Buffer.concat([head, json]);
}
