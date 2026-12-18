import { describe, expect, it } from 'vitest';
import { routeCredentials } from '../acpKeyRoute';
import { GEMINI_KEY_ROUTE } from '../geminiKeyRoute';

const geminiStart = routeCredentials(GEMINI_KEY_ROUTE);
import { fakeSecret } from '../../__tests__/fakeSecret';

const KEY = fakeSecret('google');
/** The key as Gemini's API-key auth reads it, with Gemini's OpenTelemetry export off. */
const HANDED = { GEMINI_API_KEY: KEY, GEMINI_TELEMETRY_ENABLED: 'false' };

const read = (env: Record<string, string | undefined>, kind: 'planner' | 'task' = 'task') =>
  // Gemini's system settings are no file on this machine's own disk to the test.
  geminiStart({ env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/no-such-gemini-settings.json', ...env }, kind });

describe('Gemini CLI\'s key route', () => {
  it('hands the Google key Ordewell holds as the variable Gemini CLI signs in from', async () => {
    expect(await read({ GEMINI_API_KEY: KEY })).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: ` ${KEY} ` })).toEqual(HANDED);
  });

  it('adds nothing when Ordewell holds no Google key, whatever other vendors it has', async () => {
    expect(await read({})).toBeNull();
    expect(await read({ OPENROUTER_API_KEY: KEY, AI_PROVIDER: 'openrouter' })).toBeNull();
    expect(await read({ OPENAI_API_KEY: KEY, DEEPSEEK_API_KEY: KEY })).toBeNull();
  });

  it('leaves a key of the user\'s own in GOOGLE_API_KEY alone, which is their own route', async () => {
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_API_KEY: 'the-users-own-google-key' })).toBeNull();
    expect(await read({ GOOGLE_API_KEY: 'the-users-own-google-key' })).toBeNull();
  });

  it('leaves a Vertex or Google-account route alone', async () => {
    for (const env of [
      { GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'a-project', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
      { GOOGLE_CLOUD_PROJECT: 'a-project', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
      { GOOGLE_GENAI_USE_GCA: 'true' },
      { GEMINI_CLI_USE_COMPUTE_ADC: 'true' },
      { CLOUD_SHELL: 'true' },
      { GOOGLE_APPLICATION_CREDENTIALS: '/home/person/service-account.json' },
      { GEMINI_CLI_AUTH_OVERRIDE: 'oauth-personal' },
      { GOOGLE_GEMINI_BASE_URL: 'https://gateway.example/v1' },
    ]) {
      expect(await read({ GEMINI_API_KEY: KEY, ...env }), JSON.stringify(Object.keys(env))).toBeNull();
    }
    // A Vertex switch alone, without the project and location Gemini needs for it, is no route.
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_GENAI_USE_VERTEXAI: 'false' })).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_CLOUD_PROJECT: 'a-project' })).toEqual(HANDED);
  });

  it('hands the same key to a planner and to a task', async () => {
    expect(await read({ GEMINI_API_KEY: KEY }, 'planner')).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: KEY }, 'task')).toEqual(HANDED);
  });
});
