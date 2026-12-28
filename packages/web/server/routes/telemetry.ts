import { Hono } from 'hono';
import {
  TELEMETRY_SIGNALS, TelemetryInputError,
  type TelemetryHost, type TelemetrySettingsRequest, type TelemetrySettingsResponse, type TelemetrySignal, type TelemetryTestResponse,
} from '@ordewell/core';
import { failure, jsonObject } from './errors';

/**
 * The export of Ordewell's own telemetry, for the computer's own user alone:
 * its rows are `computer-only`, so a phone is refused before it reaches here.
 * A key is written and never read back; an answer says only which are saved.
 */
export function telemetryRoute(telemetry: TelemetryHost) {
  const router = new Hono();

  router.get('/', (c) => {
    try {
      return c.json(telemetry.read() satisfies TelemetrySettingsResponse);
    } catch (err) {
      return failure(c, err, 'read telemetry settings');
    }
  });

  router.put('/', async (c) => {
    try {
      // `update` checks all of it, whatever the client sent.
      return c.json(telemetry.update(await jsonObject<TelemetrySettingsRequest>(c)) satisfies TelemetrySettingsResponse);
    } catch (err) {
      return failure(c, err, 'telemetry settings update');
    }
  });

  // It takes no destination: a test goes where the saved settings say, on 127.0.0.1.
  router.post('/test', async (c) => {
    try {
      const { signals } = await jsonObject(c);
      if (signals !== undefined && !(Array.isArray(signals) && signals.every((s) => (TELEMETRY_SIGNALS as readonly unknown[]).includes(s)))) {
        throw new TelemetryInputError(`signals must be a list of ${TELEMETRY_SIGNALS.join(', ')}`);
      }
      return c.json({ results: await telemetry.test(signals as TelemetrySignal[] | undefined) } satisfies TelemetryTestResponse);
    } catch (err) {
      return failure(c, err, 'telemetry test');
    }
  });

  return router;
}
