import type { AiProvider } from '../../interfaces/IConfig';
import { modelDetails } from '../ModelDetails';
import type { AcpKeyRoute } from './acpProfiles';

/**
 * What turns Kimi Code 2.8.1's own reporting off, read from its build: its
 * telemetry (events, crash reports and system metrics to
 * `telemetry-logs.kimi.com`) and its update check. Every Ordewell start of
 * Kimi carries them, whatever signs it in (ADR-0060, R9).
 */
export const KIMI_QUIET_ENV: Readonly<Record<string, string>> = {
  KIMI_DISABLE_TELEMETRY: '1',
  KIMI_CODE_NO_AUTO_UPDATE: '1',
};

/**
 * The model option Kimi offers in `session/new` when `KIMI_MODEL_NAME` signs
 * it in: a stand-in for the model those variables named, never one of its own.
 */
export const KIMI_ENV_MODEL = '__kimi_env_model__';

/**
 * The name model discovery's start is given when Ordewell holds a key but no
 * model is named: discovery sends no prompt, so the provider never sees it,
 * and Kimi answers with no choice of its own. A task or a planner always
 * carries its model (`AcpAdapter` refuses a key route start without one).
 */
const DISCOVERY_MODEL = 'ordewell-model-discovery';

/**
 * Kimi's own variables that sign it in to a provider (`applyEnvModelConfig`):
 * it reads the rest of them only once the model is named, so a user who named
 * one keeps their own and is handed nothing.
 */
const USER_VARIABLES = ['KIMI_MODEL_NAME'];

/**
 * The key configured in Ordewell, handed to Kimi Code in its `KIMI_MODEL_*`
 * variables with its endpoint pinned, as an OpenAI-compatible provider (the
 * route the probe and the recordings ran on), and the plan's model with the
 * window Ordewell's catalog knows for it: Kimi assumes 262,144 tokens of any
 * model it is not told about. Anthropic's endpoint speaks its own protocol,
 * so its key is not handed. A planner's start moves Kimi's home, and with it
 * a `kimi login` sign-in, so a planner runs only on a key (ADR-0060, R3, R9).
 */
export const KIMI_KEY_ROUTE: AcpKeyRoute = {
  userVariables: USER_VARIABLES,
  reaches: (vendor: AiProvider) => vendor !== 'anthropic',
  env: (key, { vendor, baseUrl, model }) => {
    const window = model ? modelDetails().lookup(vendor, model)?.contextWindow : undefined;
    return {
      KIMI_MODEL_NAME: model ?? DISCOVERY_MODEL,
      KIMI_MODEL_API_KEY: key,
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_BASE_URL: baseUrl,
      ...(window ? { KIMI_MODEL_MAX_CONTEXT_SIZE: String(window) } : {}),
    };
  },
  telemetryOff: { env: KIMI_QUIET_ENV },
  modelRequired: true,
  withoutKey: (kind) => (kind === 'planner'
    ? 'Kimi Code plans in Ordewell only on a provider key Ordewell holds: its planner starts in a Kimi home of its own, which a `kimi login` sign-in does not reach. '
      + 'Save an OpenAI-compatible provider key with /key-set (OpenRouter, for one) to plan with it; a `kimi login` sign-in still runs tasks.'
    : undefined),
};
