import type { ModelClient, ModelMessage, ModelRequest } from './types';

/**
 * The request as the model can read it: a user message's file goes out only
 * where the request's `inputs` name its type, so a provider is never sent an
 * image or a PDF its model was not listed as reading. Here, over every adapter
 * alike, so each maps whatever parts it is given.
 */
export function readableRequest(request: ModelRequest): ModelRequest {
  if (!request.messages.some((m) => m.role === 'user' && m.parts?.length)) return request;
  const reads = new Set(request.inputs ?? []);
  const messages = request.messages.map((m): ModelMessage => {
    if (m.role !== 'user' || !m.parts?.length) return m;
    const { parts, ...rest } = m;
    const kept = parts.filter((p) => reads.has(p.type));
    return kept.length > 0 ? { ...rest, parts: kept } : rest;
  });
  return { ...request, messages };
}

export function withReadableParts(client: ModelClient): ModelClient {
  return {
    provider: client.provider,
    dialect: client.dialect,
    stream: (request, signal) => client.stream(readableRequest(request), signal),
  };
}
