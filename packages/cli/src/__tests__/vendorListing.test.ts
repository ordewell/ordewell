import { describe, expect, it } from 'vitest';
import { loadedWhen, providerListingLine, RERUN_TO_RETRY } from '../vendorListing';

describe('a provider listing warning in the terminal (#310 F5)', () => {
  const now = new Date(2026, 11, 19, 16, 0).getTime();

  it('is the cause alone where no list is held', () => {
    expect(providerListingLine('OpenRouter', 'the key was rejected (HTTP 401 Unauthorized). Check the API key / base URL', undefined, RERUN_TO_RETRY, now))
      .toBe('⚠ OpenRouter: the key was rejected (HTTP 401 Unauthorized). Check the API key / base URL');
  });

  it('says the list shown is the last one held, since when, and how to ask again', () => {
    const at = new Date(2026, 11, 19, 14, 5).getTime();
    expect(providerListingLine('OpenRouter', 'could not reach openrouter.ai (ENOTFOUND)', at, RERUN_TO_RETRY, now))
      .toBe(`⚠ OpenRouter: showing its model list from ${loadedWhen(at, now)}: reloading it failed: could not reach openrouter.ai (ENOTFOUND). Run the command again to retry.`);
  });

  it('names the day of a list loaded before today', () => {
    const at = new Date(2026, 11, 17, 9, 30).getTime();
    expect(loadedWhen(at, now)).not.toBe(loadedWhen(new Date(2026, 11, 19, 9, 30).getTime(), now));
  });
});
