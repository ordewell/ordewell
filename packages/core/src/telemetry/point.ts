import { randomBytes } from 'node:crypto';

export interface Ref { traceId: string; spanId: string }
export type Fields = Record<string, string | number | boolean>;
export interface Point extends Ref {
  name: string;
  start: number;
  end: number;
  parent?: Ref;
  links: Ref[];
  attributes: Fields;
  failed?: boolean;
  logOnly?: boolean;
}

export const now = () => performance.timeOrigin + performance.now();
export const ref = ({ traceId, spanId }: Ref): Ref => ({ traceId, spanId });

export function point(name: string, attributes: Fields, parent?: Ref, links: Ref[] = []): Point {
  const start = now();
  return {
    traceId: parent?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
    name, attributes, parent, links, start, end: start,
  };
}
