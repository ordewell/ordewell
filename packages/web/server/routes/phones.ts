import { Hono } from 'hono';
import type { EndInviteResponse, OkResponse, PairPhoneResponse, PhonesResponse, TypedCodeResponse } from '@ordewell/core';
import { RelayNotSetError, type Phones } from '../phone/phones';
import { TypedCodeUnavailableError } from '../phone/typedCodes';
import { failure, refuse } from './errors';

/**
 * Pairing and removing phones (ADR-0088), for the computer's own user: every
 * row is computer-only, so a phone is refused before it reaches here.
 */
export function phonesRoute(phones: Phones) {
  const router = new Hono();

  router.get('/', (c) => {
    try {
      return c.json(phones.list() satisfies PhonesResponse);
    } catch (err) {
      return failure(c, err, 'list phones');
    }
  });

  router.post('/pair', (c) => {
    try {
      return c.json(phones.pair() satisfies PairPhoneResponse);
    } catch (err) {
      if (err instanceof RelayNotSetError) return refuse(c, 409, err.message, 'relay_not_set');
      return failure(c, err, 'pair a phone');
    }
  });

  router.post('/pair/:id/code', async (c) => {
    try {
      const typed = await phones.typedCode(c.req.param('id'));
      return typed ? c.json(typed satisfies TypedCodeResponse) : refuse(c, 409, 'This pairing code is over.', 'refused');
    } catch (err) {
      if (err instanceof TypedCodeUnavailableError) return refuse(c, 409, err.message, 'typed_code_unavailable');
      return failure(c, err, 'make a code to type');
    }
  });

  router.delete('/pair/:id', (c) => {
    try {
      return c.json({ ended: phones.endInvite(c.req.param('id')) } satisfies EndInviteResponse);
    } catch (err) {
      return failure(c, err, 'end a pairing code');
    }
  });

  router.delete('/:id', (c) => {
    try {
      if (!phones.remove(c.req.param('id'))) return refuse(c, 404, 'This computer has no such phone.', 'phone_not_found');
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'remove a phone');
    }
  });

  return router;
}
