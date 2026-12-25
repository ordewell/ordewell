import { generateKeyPairSync } from 'node:crypto';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { unstable_readConfig as readConfig } from 'wrangler';

const configPath = './wrangler.jsonc';

/** A key as Apple gives one out, made for this run, and its other half for the stand-in that checks what the relay signs. */
const appleKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { pem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, jwk: publicKey.export({ format: 'jwk' }) };
};
const production = appleKey();
const sandbox = appleKey();

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath },
      // The official relay's counts, which the config a self-hoster deploys leaves out.
      miniflare: {
        analyticsEngineDatasets: { COUNTS: { dataset: 'ordewell_relay' } },
        bindings: { APNS_KEY: production.pem, APNS_KEY_ID: 'PRODKEY001', APNS_TEAM_ID: 'TEAM000001', APNS_SANDBOX_KEY: sandbox.pem, APNS_SANDBOX_KEY_ID: 'SANDKEY001' },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    // A test may wait for the next minute (withinOneMinute).
    testTimeout: 60_000,
    // The tests run inside the Workers runtime, which has no file system.
    provide: { appleKeys: JSON.stringify({ PRODKEY001: production.jwk, SANDKEY001: sandbox.jwk }), config: JSON.stringify({ own: readConfig({ config: configPath }), official: readConfig({ config: configPath, env: 'production' }) }) },
  },
});

declare module 'vitest' {
  export interface ProvidedContext {
    /** wrangler.jsonc as wrangler reads it, for a self-hoster (`own`) and for the official relay, as JSON. */
    config: string;
    /** The public halves of the test's Apple keys by their id, as JSON. */
    appleKeys: string;
  }
}
