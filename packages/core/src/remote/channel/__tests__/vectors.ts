import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelEvent, ChannelMessage, ChannelSender } from '..';

// The same file the iOS app tests against (protocol/README.md).
const VECTORS = join(__dirname, '../../../../../../protocol/vectors/channel.json');

export interface Fill { byte: string; count: number }
export interface Bytes { hex?: string; text?: string; fill?: Fill }

export interface MessageVector extends Bytes { name: string; sender: ChannelSender }

/** One turn of a conversation (protocol/README.md): what the end reads and says of it, what it then sends, or what it does (`do`). */
export interface Step {
  [argument: string]: unknown;
  receive?: Record<string, unknown>;
  events?: Record<string, unknown>[];
  sends?: Record<string, unknown>[];
  opens?: number;
}

export interface Conversation {
  name: string;
  party: ChannelSender;
  contract: number;
  since: number;
  steps: Step[];
}

interface Vectors {
  version: number;
  messages: { valid: (MessageVector & { decoded: Record<string, unknown> })[]; invalid: (MessageVector & { error: string })[] };
  conversations: Conversation[];
}

export const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors;

export function bytesOf({ hex = '', text = '', fill }: Bytes): Uint8Array {
  const head = Buffer.concat([Buffer.from(hex, 'hex'), Buffer.from(text, 'utf8')]);
  return Uint8Array.from(fill ? Buffer.concat([head, Buffer.alloc(fill.count, Number.parseInt(fill.byte, 16))]) : head);
}

const BYTE_FIELDS = ['data', 'body'];

const isBytes = (value: unknown): value is Bytes => typeof value === 'object' && value !== null && !(value instanceof Uint8Array);

/** Bytes by their length and hash-like text, so a mismatch of megabytes prints as one line. */
const shown = (bytes: Uint8Array): string => {
  const hex = Buffer.from(bytes).toString('hex');
  return hex.length <= 200 ? hex : `${bytes.length} bytes, ${hex.slice(0, 40)}, ${[...bytes].reduce((sum, byte) => (sum * 31 + byte) >>> 0, 7)}`;
};

/** A message or event as the vectors compare it: its bytes, written either way, as one text. */
export function plain(value: ChannelMessage | ChannelEvent | Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...value };
  for (const field of BYTE_FIELDS) {
    const bytes = out[field];
    if (bytes instanceof Uint8Array) out[field] = shown(bytes);
    else if (isBytes(bytes)) out[field] = shown(bytesOf(bytes));
  }
  return out;
}

/** A vector's message as the codec takes it. */
export function messageOf(value: Record<string, unknown>): ChannelMessage {
  const out: Record<string, unknown> = { ...value };
  if (isBytes(out.data)) out.data = bytesOf(out.data);
  return out as unknown as ChannelMessage;
}
