import { createIndex } from './index.mjs';
import { search } from './query.mjs';

/** The search API, version 1: a request in, a status and a body out. */
export function createServer(index = createIndex()) {
  return function handle({ method = 'GET', path, query = {}, body }) {
    if (path === '/v1/search' && method === 'GET') return { status: 200, body: search(index, query.q ?? '') };
    if (path === '/v1/products' && method === 'POST') {
      if (!body?.sku || !body?.name) return { status: 400, body: 'a sku and a name are needed' };
      index.add(body);
      return { status: 201, body };
    }
    return { status: 404, body: 'not found' };
  };
}
