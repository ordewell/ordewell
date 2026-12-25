import { Hono, type Context } from 'hono';
import {
  isPushCredential, machineIdFromHeaders,
  type EndInviteResponse, type OkResponse, type PairPhoneResponse, type PhonesResponse, type PushCredentialRequest, type PushHeldResponse, type TypedCodeResponse,
} from '@ordewell/core';
import { RelayNotSetError, type Phones } from '../phone/phones';
import { TypedCodeUnavailableError } from '../phone/typedCodes';
import { isPhoneOrigin } from '../security/phoneOrigin';
import { failure, jsonObject, refuse } from './errors';

/**
 * The phone a request came from, by its id in `devices.json`. The relay link
 * names it in the headers of its own connection, which no phone can write and
 * no port carries: a local program that sends the same headers is no phone.
 */
function phoneOf(c: Context): string | undefined {
  return isPhoneOrigin(c.req.raw) ? machineIdFromHeaders(c.req.header()) : undefined;
}

const notAPhone = (c: Context) => refuse(c, 403, 'Only a paired phone has a push credential of its own.', 'refused');
const noSuchPhone = (c: Context) => refuse(c, 404, 'This computer has no such phone.', 'phone_not_found');

/**
 * Pairing and removing phones (ADR-0088), for the computer's own user: those
 * rows are computer-only, so a phone is refused before it reaches here. The
 * push credential is the other way round, a phone's own and nobody else's.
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
      if (!phones.remove(c.req.param('id'))) return noSuchPhone(c);
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'remove a phone');
    }
  });

  router.get('/self/push', (c) => {
    try {
      const phone = phoneOf(c);
      if (phone === undefined) return notAPhone(c);
      const held = phones.holdsPush(phone);
      return held === undefined ? noSuchPhone(c) : c.json({ held } satisfies PushHeldResponse);
    } catch (err) {
      return failure(c, err, 'look for a push credential');
    }
  });

  router.put('/self/push', async (c) => {
    try {
      const phone = phoneOf(c);
      if (phone === undefined) return notAPhone(c);
      const { credential } = await jsonObject<Partial<PushCredentialRequest>>(c);
      // Checked before the file is written: one that does not decode locks every phone out.
      if (!isPushCredential(credential)) return refuse(c, 400, 'That is not a push credential.', 'refused');
      return phones.setPush(phone, credential) ? c.json({ ok: true } satisfies OkResponse) : noSuchPhone(c);
    } catch (err) {
      return failure(c, err, 'keep a push credential');
    }
  });

  router.delete('/self/push', (c) => {
    try {
      const phone = phoneOf(c);
      if (phone === undefined) return notAPhone(c);
      return phones.dropPush(phone) ? c.json({ ok: true } satisfies OkResponse) : noSuchPhone(c);
    } catch (err) {
      return failure(c, err, 'forget a push credential');
    }
  });

  return router;
}
