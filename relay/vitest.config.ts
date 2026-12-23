import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { unstable_readConfig as readConfig } from 'wrangler';

const configPath = './wrangler.jsonc';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath },
      // The official relay's counts, which the config a self-hoster deploys leaves out.
      miniflare: { analyticsEngineDatasets: { COUNTS: { dataset: 'ordewell_relay' } } },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    // A test may wait for the next minute (withinOneMinute).
    testTimeout: 60_000,
    // The tests run inside the Workers runtime, which has no file system.
    provide: { config: JSON.stringify({ own: readConfig({ config: configPath }), official: readConfig({ config: configPath, env: 'production' }) }) },
  },
});

declare module 'vitest' {
  export interface ProvidedContext {
    /** wrangler.jsonc as wrangler reads it, for a self-hoster (`own`) and for the official relay, as JSON. */
    config: string;
  }
}
