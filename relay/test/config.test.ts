import { describe, expect, inject, it } from 'vitest';

interface Config {
  name: string;
  compatibility_date: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  routes?: unknown;
  keep_vars?: boolean;
  observability?: { enabled?: boolean };
  durable_objects: unknown;
  migrations: unknown;
  ratelimits: { name: string; namespace_id: string }[];
  analytics_engine_datasets: { binding: string }[];
  vars: Record<string, unknown>;
}

const { own, official } = JSON.parse(inject('config')) as { own: Config; official: Config };
const workflows = (import.meta as unknown as Glob).glob<string>('../../.github/workflows/*.yml', { query: '?raw', import: 'default', eager: true });

/** Vite's, which these types do not know. */
interface Glob {
  glob<T>(pattern: string, options: object): Record<string, T>;
}

describe('the official relay\'s environment', () => {
  it('has the same rooms and limits as the relay the tests run', () => {
    expect(official.durable_objects).toEqual(own.durable_objects);
    expect(official.migrations).toEqual(own.migrations);
    expect(official.ratelimits).toEqual(own.ratelimits);
    expect(official.compatibility_date).toBe(own.compatibility_date);
    expect(new Set(official.ratelimits.map((limit) => limit.namespace_id)).size).toBe(3);
  });

  it('answers on its own domain and nowhere else', () => {
    expect(official.routes).toEqual([{ pattern: 'relay.ordewell.ai', custom_domain: true }]);
    expect(official.workers_dev).toBe(false);
    expect(official.preview_urls).toBe(false);
  });

  it('is a Worker of its own, which a self-hoster\'s deploy cannot replace', () => {
    expect(official.name).not.toBe(own.name);
  });

  it('keeps a stop switch that is on through a deploy', () => {
    expect(own.keep_vars).toBe(true);
    expect(official.vars).toEqual({});
  });

  it('has Cloudflare log no request, whose headers hold an address and a key', () => {
    expect(official.observability).toEqual({ enabled: false });
    expect(own.observability).toEqual({ enabled: false });
  });

  it('counts, which a self-hosted relay does not have to', () => {
    expect(official.analytics_engine_datasets).toMatchObject([{ binding: 'COUNTS' }]);
    expect(own.analytics_engine_datasets).toEqual([]);
  });

  it('is deployed by nothing in CI', () => {
    expect(Object.keys(workflows).length).toBeGreaterThan(3);
    for (const [path, text] of Object.entries(workflows)) {
      expect(text, path).not.toMatch(/wrangler(@\S+)?\s+(versions\s+)?(deploy|rollback|triggers)|wrangler-action|CLOUDFLARE_API_TOKEN/);
    }
  });
});
