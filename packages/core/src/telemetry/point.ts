import { randomBytes } from 'node:crypto';
import type { TelemetryContent } from './contract';
import { hidePaths, type Draft } from './text';

export interface Ref { traceId: string; spanId: string }
/** Why a span points at another: what came before, what caused it, or how its work hangs together. */
export interface Link extends Ref { rel: 'previous' | 'cause' | 'dependency' | 'run' | 'parent_plan' }
export type Fields = Record<string, string | number | boolean>;
/** A field that may hold text of the user's or a model's. A tool can be named after what it was asked, so its name is one. */
export type TextField = Exclude<TelemetryContent, 'filePaths'> | 'toolName';
export const switchOf = (field: TextField): TelemetryContent => field === 'toolName' ? 'toolArguments' : field;

/** One operation or event, before it is a span, a log record or a measurement. */
export interface Point extends Ref {
  /** One of a fixed set, never text: it is the span's name and a metric label. */
  name: string;
  start: number;
  end: number;
  parent?: Ref;
  links: Link[];
  attributes: Fields;
  failed?: boolean;
  /** An event inside a span, which traces do without. */
  logOnly?: boolean;
  /** Text still being gathered, unmasked: it never leaves the chain. */
  drafts?: Partial<Record<TextField, Draft>>;
  /** Masked and bounded text, kept apart so that turning a switch off can take it back out of a queue. */
  content?: Partial<Record<TextField, string>>;
}

export const now = () => performance.timeOrigin + performance.now();
export const ref = ({ traceId, spanId }: Ref): Ref => ({ traceId, spanId });

export function point(name: string, attributes: Fields, parent?: Ref, links: Link[] = []): Point {
  const start = now();
  return {
    traceId: parent?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
    name, attributes, parent, links, start, end: start,
  };
}

/** Takes out what the switches just turned off allowed in. True when there was any. */
export function revoke(p: Point, off: ReadonlySet<TelemetryContent>): boolean {
  let held = false;
  for (const field of Object.keys(p.content ?? {}) as TextField[]) {
    if (off.has(switchOf(field))) delete p.content![field];
    else if (off.has('filePaths')) p.content![field] = hidePaths(p.content![field]!);
    else continue;
    held = true;
  }
  return held;
}

/** Everything a span or a log record says, in the names of the GenAI semantic conventions where they have one. */
export function attributesOf({ attributes, content, failed }: Point): Fields {
  const all: Fields = { ...attributes, ...(failed && { 'error.type': '_OTHER' }) };
  if (!content) return all;
  const { prompts, replies, thinking, toolName, toolArguments, toolOutput } = content;
  if (prompts) all['gen_ai.input.messages'] = JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: prompts }] }]);
  const parts = [
    ...(thinking ? [{ type: 'reasoning', content: thinking }] : []),
    ...(replies ? [{ type: 'text', content: replies }] : []),
  ];
  if (parts.length) all['gen_ai.output.messages'] = JSON.stringify([{ role: 'assistant', parts, finish_reason: failed ? 'error' : 'stop' }]);
  // OpenLIT's chat view shows a thought only from this name.
  if (thinking) all['coding_agent.llm.thought.text'] = thinking;
  if (toolName) all['gen_ai.tool.name'] = toolName;
  if (toolArguments) all['gen_ai.tool.call.arguments'] = toolArguments;
  if (toolOutput) all['gen_ai.tool.call.result'] = toolOutput;
  return all;
}
