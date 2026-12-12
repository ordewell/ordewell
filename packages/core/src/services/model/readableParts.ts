import type { AiProvider } from '../../interfaces/IConfig';
import { refusesImages } from './ModelError';
import type { ModelClient, ModelEvent, ModelMessage, ModelRequest, UserPart } from './types';

/** What stands in an image's place for a model that refused one, or is not listed as reading one. */
export const IMAGE_OMITTED = '[image omitted: this model cannot read images]';

/** The same for a PDF the model is not sent. */
export const PDF_OMITTED = '[PDF omitted: this model cannot read PDFs]';

/**
 * The request as the model can read it: a user message's file goes out only
 * where the request's `inputs` name its type, so a provider is never sent an
 * image or a PDF its model was not listed as reading, and a note stands in
 * its place, so the model is still told a file was sent. Where the inputs are
 * unknown an image is sent all the same, since most models read one and the
 * provider says so when it cannot; `noImages` then puts the note in its place.
 * OpenRouter takes every PDF: one its model does not read, a parser reads for
 * it (the chat-completions adapter names which).
 *
 * Only the last {@link IMAGES_KEPT} user messages that carried an image send
 * it in full; an older one goes as a line naming it, which costs a few tokens
 * where the image cost hundreds on every later request.
 *
 * Here, over every adapter alike, so each maps whatever parts it is given.
 */
export function readableRequest(request: ModelRequest, provider?: AiProvider, noImages = false): ModelRequest {
  if (!request.messages.some((m) => m.role === 'user' && m.parts?.length)) return request;
  const reads = request.inputs ? new Set(request.inputs) : undefined;
  const recent = new Set(request.messages.filter(carriesImage).slice(-IMAGES_KEPT));
  /** What goes in a part's place: the part itself, or a line of text. */
  const placeOf = (part: UserPart, inRecent: boolean): UserPart | string => {
    if (part.type === 'image' && !inRecent) return imageLine(part);
    const sent = part.type === 'pdf' && provider === 'openrouter' ? true : reads ? reads.has(part.type) : part.type === 'image';
    if (!sent) return part.type === 'image' ? IMAGE_OMITTED : PDF_OMITTED;
    return part.type === 'image' && noImages ? IMAGE_OMITTED : part;
  };
  const messages = request.messages.map((m): ModelMessage => {
    if (m.role !== 'user' || !m.parts?.length) return m;
    const { parts, ...rest } = m;
    const notes: string[] = [];
    const kept: UserPart[] = [];
    for (const part of parts) {
      const placed = placeOf(part, recent.has(m));
      if (typeof placed === 'string') notes.push(placed);
      else kept.push(placed);
    }
    const text = notes.length > 0 ? [notes.join('\n'), rest.text].filter((t) => t !== '').join('\n\n') : rest.text;
    return kept.length > 0 ? { ...rest, text, parts: kept } : { ...rest, text };
  });
  return { ...request, messages };
}

/** How many of the latest user messages that carried an image send it in full. */
export const IMAGES_KEPT = 3;

/** An image too old to send, as the line that stands in its place: `[image: shot.png, 800x600]`. */
export function imageLine(part: Extract<UserPart, { type: 'image' }>): string {
  const size = part.width !== undefined && part.height !== undefined ? `, ${part.width}x${part.height}` : '';
  return `[image: ${part.name ?? 'unnamed'}${size}]`;
}

function carriesImage(message: ModelMessage): boolean {
  return message.role === 'user' && message.parts?.some((p) => p.type === 'image') === true;
}

/**
 * Which models a provider refused an image for. A session keeps one with its
 * models' record, so what a refusal taught outlives the client and a reload.
 */
export interface ImageMemory {
  refused(provider: AiProvider, model: string): boolean;
  refuse(provider: AiProvider, model: string): void;
}

/** A memory for this client's life alone, where no session keeps one. */
function clientMemory(): ImageMemory {
  const refused = new Set<string>();
  return {
    refused: (provider, model) => refused.has(`${provider}\n${model}`),
    refuse: (provider, model) => { refused.add(`${provider}\n${model}`); },
  };
}

/**
 * The client, sending only what the model reads. A model whose inputs are
 * unknown and whose provider refuses an image is sent the same turn once more
 * with the note in the image's place, and every later request to it the note
 * alone. A model whose inputs are known is never second-guessed: its refusal
 * stands as the error it is.
 */
export function withReadableParts(client: ModelClient, memory: ImageMemory = clientMemory()): ModelClient {
  const { provider } = client;
  return {
    provider,
    dialect: client.dialect,
    async *stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent> {
      const unknown = request.inputs === undefined;
      const readable = readableRequest(request, provider, unknown && memory.refused(provider, request.model));
      let streamed = false;
      try {
        for await (const event of client.stream(readable, signal)) {
          streamed = true;
          yield event;
        }
        return;
      } catch (err) {
        if (streamed || signal?.aborted || !unknown || !readable.messages.some(carriesImage) || !refusesImages(err)) throw err;
        memory.refuse(provider, request.model);
      }
      yield* client.stream(readableRequest(request, provider, true), signal);
    },
  };
}
