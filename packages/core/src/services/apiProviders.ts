import type { AiProvider, PlannerBackendId } from '../interfaces/IConfig';
import type { RunnerId } from '../models/Task';
import {
  ANTHROPIC_LISTING, COHERE_LISTING, DEEPINFRA_LISTING, GEMINI_LISTING, OPENAI_STYLE_LISTING, OPENROUTER_LISTING, SILICONFLOW_LISTING,
  type ProviderListing,
} from './providerListing';

// The API vendors alone. `ProviderRegistry` adds the harness planners from the
// runner connectors, so a module the connectors load themselves
// (settingsEnvAllowlist) reads vendors here, or the import would be a cycle.

export interface ProviderRegistration {
  id: PlannerBackendId;
  label: string;
  shortLabel: string;
  /** Harness planners only (ADR-0009): the runner id whose manifest, models and binary this provider drives. */
  runnerId?: RunnerId;
  defaultBaseUrl: string;
  apiKeyEnvVar: string;
  detectEnvVars: string[];
  baseUrlEnvVar?: string;
  secretStoreKey?: string;
  vscodeBaseUrlKey?: string;
  vscodeApiKeyKey?: string;
  discoversModels: boolean;
  modelPrefix?: string;
  /** How the vendor lists its models, read by its catalog, its key check and its built-in runner alike; absent where it has no list. */
  listing?: ProviderListing;
  /** The models.dev entry its models are described by; absent where models.dev lists none. */
  modelsDev?: ModelsDevEntry;
}

/**
 * models.dev's entry for a vendor: the one for the region its default
 * endpoint is in and, for a vendor whose default is abroad, its China entry,
 * read for an endpoint under `.cn` or one of `hosts` (ADR-0070).
 */
export interface ModelsDevEntry {
  id: string;
  china?: { id: string; hosts: readonly string[] };
}

/** Every API vendor's registration. */
export const VENDORS: Readonly<Record<AiProvider, ProviderRegistration>> = {
  openrouter: {
    id: 'openrouter', label: 'OpenRouter', shortLabel: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnvVar: 'OPENROUTER_API_KEY',
    // Intentionally NOT OPENAI_API_KEY: that belongs to the dedicated `openai`
    // provider (api.openai.com). Sharing it made a bare OPENAI_API_KEY resolve
    // to OpenRouter and marked both providers configured. The legacy
    // openrouterKey/openAiApiKey getters still fall back to OPENAI_API_KEY for
    // pre-existing setups; only provider detection/routing is de-coupled here.
    detectEnvVars: ['OPENROUTER_API_KEY'],
    baseUrlEnvVar: 'OPENROUTER_BASE_URL',
    secretStoreKey: 'openrouterKey',
    vscodeBaseUrlKey: 'openAiBaseUrl', vscodeApiKeyKey: 'openAiApiKey',
    discoversModels: true,
    listing: OPENROUTER_LISTING,
    modelsDev: { id: 'openrouter' },
  },
  google: {
    id: 'google', label: 'Google Gemini', shortLabel: 'Gemini',
    defaultBaseUrl: '',
    apiKeyEnvVar: 'GEMINI_API_KEY',
    detectEnvVars: ['GEMINI_API_KEY'],
    baseUrlEnvVar: 'GEMINI_BASE_URL',
    secretStoreKey: 'geminiKey',
    vscodeApiKeyKey: 'apiKey',
    discoversModels: true,
    modelPrefix: 'gemini:',
    listing: GEMINI_LISTING,
    modelsDev: { id: 'google' },
  },
  openai_compatible: {
    id: 'openai_compatible', label: 'Custom', shortLabel: 'Custom',
    defaultBaseUrl: 'http://localhost:11434/v1',
    apiKeyEnvVar: 'OPENAI_COMPATIBLE_API_KEY',
    detectEnvVars: [],
    baseUrlEnvVar: 'OPENAI_COMPATIBLE_BASE_URL',
    secretStoreKey: 'openaiCompatibleKey',
    vscodeBaseUrlKey: 'openaiCompatibleBaseUrl', vscodeApiKeyKey: 'openaiCompatibleApiKey',
    discoversModels: true,
    modelPrefix: 'openai_compat:',
    listing: OPENAI_STYLE_LISTING,
  },
  openai: {
    id: 'openai', label: 'OpenAI', shortLabel: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    apiKeyEnvVar: 'OPENAI_API_KEY',
    detectEnvVars: ['OPENAI_API_KEY'],
    secretStoreKey: 'openaiKey',
    vscodeBaseUrlKey: 'openaiBaseUrl', vscodeApiKeyKey: 'openaiApiKey',
    discoversModels: true,
    modelPrefix: 'openai:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'openai' },
  },
  xai: {
    id: 'xai', label: 'xAI', shortLabel: 'xAI',
    defaultBaseUrl: 'https://api.x.ai/v1',
    apiKeyEnvVar: 'XAI_API_KEY',
    detectEnvVars: ['XAI_API_KEY'],
    secretStoreKey: 'xaiKey',
    vscodeBaseUrlKey: 'xaiBaseUrl', vscodeApiKeyKey: 'xaiApiKey',
    discoversModels: true,
    modelPrefix: 'xai:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'xai' },
  },
  groq: {
    id: 'groq', label: 'Groq', shortLabel: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnvVar: 'GROQ_API_KEY',
    detectEnvVars: ['GROQ_API_KEY'],
    secretStoreKey: 'groqKey',
    vscodeBaseUrlKey: 'groqBaseUrl', vscodeApiKeyKey: 'groqApiKey',
    discoversModels: true,
    modelPrefix: 'groq:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'groq' },
  },
  deepseek: {
    id: 'deepseek', label: 'DeepSeek', shortLabel: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnvVar: 'DEEPSEEK_API_KEY',
    detectEnvVars: ['DEEPSEEK_API_KEY'],
    secretStoreKey: 'deepseekKey',
    vscodeBaseUrlKey: 'deepseekBaseUrl', vscodeApiKeyKey: 'deepseekApiKey',
    discoversModels: true,
    modelPrefix: 'deepseek:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'deepseek' },
  },
  together: {
    id: 'together', label: 'Together AI', shortLabel: 'Together',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    apiKeyEnvVar: 'TOGETHER_API_KEY',
    detectEnvVars: ['TOGETHER_API_KEY'],
    secretStoreKey: 'togetherKey',
    vscodeBaseUrlKey: 'togetherBaseUrl', vscodeApiKeyKey: 'togetherApiKey',
    discoversModels: true,
    modelPrefix: 'together:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'togetherai' },
  },
  mistral: {
    id: 'mistral', label: 'Mistral', shortLabel: 'Mistral',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnvVar: 'MISTRAL_API_KEY',
    detectEnvVars: ['MISTRAL_API_KEY'],
    secretStoreKey: 'mistralKey',
    vscodeBaseUrlKey: 'mistralBaseUrl', vscodeApiKeyKey: 'mistralApiKey',
    discoversModels: true,
    modelPrefix: 'mistral:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'mistral' },
  },
  anthropic: {
    id: 'anthropic', label: 'Anthropic', shortLabel: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    detectEnvVars: ['ANTHROPIC_API_KEY'],
    secretStoreKey: 'anthropicKey',
    vscodeBaseUrlKey: 'anthropicBaseUrl', vscodeApiKeyKey: 'anthropicApiKey',
    discoversModels: true,
    modelPrefix: 'anthropic:',
    listing: ANTHROPIC_LISTING,
    modelsDev: { id: 'anthropic' },
  },
  fireworks: {
    id: 'fireworks', label: 'Fireworks AI', shortLabel: 'Fireworks',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    apiKeyEnvVar: 'FIREWORKS_API_KEY',
    detectEnvVars: ['FIREWORKS_API_KEY'],
    secretStoreKey: 'fireworksKey',
    vscodeBaseUrlKey: 'fireworksBaseUrl', vscodeApiKeyKey: 'fireworksApiKey',
    discoversModels: true,
    modelPrefix: 'fireworks:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'fireworks-ai' },
  },
  perplexity: {
    id: 'perplexity', label: 'Perplexity', shortLabel: 'Perplexity',
    defaultBaseUrl: 'https://api.perplexity.ai',
    apiKeyEnvVar: 'PERPLEXITY_API_KEY',
    detectEnvVars: ['PERPLEXITY_API_KEY'],
    secretStoreKey: 'perplexityKey',
    vscodeBaseUrlKey: 'perplexityBaseUrl', vscodeApiKeyKey: 'perplexityApiKey',
    // Perplexity exposes no OpenAI-style GET /models list endpoint, so catalog
    // discovery always fails. Users set a perplexity model id explicitly
    // (AI_PROVIDER=perplexity + orchestratorModel=sonar-…) instead.
    discoversModels: false,
    modelPrefix: 'perplexity:',
    modelsDev: { id: 'perplexity' },
  },
  zhipu: {
    id: 'zhipu', label: 'Zhipu / GLM', shortLabel: 'Zhipu',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnvVar: 'ZHIPU_API_KEY',
    detectEnvVars: ['ZHIPU_API_KEY'],
    secretStoreKey: 'zhipuKey',
    vscodeBaseUrlKey: 'zhipuBaseUrl', vscodeApiKeyKey: 'zhipuApiKey',
    discoversModels: true,
    modelPrefix: 'zhipu:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'zhipuai' },
  },
  kimi: {
    id: 'kimi', label: 'Moonshot / Kimi', shortLabel: 'Kimi',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    apiKeyEnvVar: 'MOONSHOT_API_KEY',
    detectEnvVars: ['MOONSHOT_API_KEY'],
    secretStoreKey: 'kimiKey',
    vscodeBaseUrlKey: 'kimiBaseUrl', vscodeApiKeyKey: 'kimiApiKey',
    discoversModels: true,
    modelPrefix: 'kimi:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'moonshotai', china: { id: 'moonshotai-cn', hosts: [] } },
  },
  cerebras: {
    id: 'cerebras', label: 'Cerebras', shortLabel: 'Cerebras',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnvVar: 'CEREBRAS_API_KEY',
    detectEnvVars: ['CEREBRAS_API_KEY'],
    secretStoreKey: 'cerebrasKey',
    vscodeBaseUrlKey: 'cerebrasBaseUrl', vscodeApiKeyKey: 'cerebrasApiKey',
    discoversModels: true,
    modelPrefix: 'cerebras:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'cerebras' },
  },
  deepinfra: {
    id: 'deepinfra', label: 'DeepInfra', shortLabel: 'DeepInfra',
    defaultBaseUrl: 'https://api.deepinfra.com/v1/openai',
    apiKeyEnvVar: 'DEEPINFRA_API_KEY',
    detectEnvVars: ['DEEPINFRA_API_KEY'],
    secretStoreKey: 'deepinfraKey',
    vscodeBaseUrlKey: 'deepinfraBaseUrl', vscodeApiKeyKey: 'deepinfraApiKey',
    discoversModels: true,
    modelPrefix: 'deepinfra:',
    listing: DEEPINFRA_LISTING,
    modelsDev: { id: 'deepinfra' },
  },
  doubao: {
    id: 'doubao', label: 'ByteDance / Doubao', shortLabel: 'Doubao',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyEnvVar: 'ARK_API_KEY',
    detectEnvVars: ['ARK_API_KEY'],
    secretStoreKey: 'doubaoKey',
    vscodeBaseUrlKey: 'doubaoBaseUrl', vscodeApiKeyKey: 'doubaoApiKey',
    discoversModels: true,
    modelPrefix: 'doubao:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'volcengine' },
  },
  qwen: {
    id: 'qwen', label: 'Alibaba / Qwen', shortLabel: 'Qwen',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnvVar: 'DASHSCOPE_API_KEY',
    detectEnvVars: ['DASHSCOPE_API_KEY'],
    secretStoreKey: 'qwenKey',
    vscodeBaseUrlKey: 'qwenBaseUrl', vscodeApiKeyKey: 'qwenApiKey',
    discoversModels: true,
    modelPrefix: 'qwen:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'alibaba-cn' },
  },
  hunyuan: {
    id: 'hunyuan', label: 'Tencent Hunyuan', shortLabel: 'Hunyuan',
    defaultBaseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    apiKeyEnvVar: 'HUNYUAN_API_KEY',
    detectEnvVars: ['HUNYUAN_API_KEY'],
    secretStoreKey: 'hunyuanKey',
    vscodeBaseUrlKey: 'hunyuanBaseUrl', vscodeApiKeyKey: 'hunyuanApiKey',
    discoversModels: true,
    modelPrefix: 'hunyuan:',
    listing: OPENAI_STYLE_LISTING,
  },
  baichuan: {
    id: 'baichuan', label: 'Baichuan', shortLabel: 'Baichuan',
    defaultBaseUrl: 'https://api.baichuan-ai.com/v1',
    apiKeyEnvVar: 'BAICHUAN_API_KEY',
    detectEnvVars: ['BAICHUAN_API_KEY'],
    secretStoreKey: 'baichuanKey',
    vscodeBaseUrlKey: 'baichuanBaseUrl', vscodeApiKeyKey: 'baichuanApiKey',
    discoversModels: true,
    modelPrefix: 'baichuan:',
    listing: OPENAI_STYLE_LISTING,
  },
  minimax: {
    id: 'minimax', label: 'MiniMax', shortLabel: 'MiniMax',
    defaultBaseUrl: 'https://api.minimax.io/v1',
    apiKeyEnvVar: 'MINIMAX_API_KEY',
    detectEnvVars: ['MINIMAX_API_KEY'],
    secretStoreKey: 'minimaxKey',
    vscodeBaseUrlKey: 'minimaxBaseUrl', vscodeApiKeyKey: 'minimaxApiKey',
    discoversModels: true,
    modelPrefix: 'minimax:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'minimax', china: { id: 'minimax-cn', hosts: ['minimaxi.com', 'minimax.chat'] } },
  },
  yi: {
    id: 'yi', label: '01.AI / Yi', shortLabel: 'Yi',
    defaultBaseUrl: 'https://api.lingyiwanwu.com/v1',
    apiKeyEnvVar: 'YI_API_KEY',
    detectEnvVars: ['YI_API_KEY'],
    secretStoreKey: 'yiKey',
    vscodeBaseUrlKey: 'yiBaseUrl', vscodeApiKeyKey: 'yiApiKey',
    discoversModels: true,
    modelPrefix: 'yi:',
    listing: OPENAI_STYLE_LISTING,
  },
  stepfun: {
    id: 'stepfun', label: 'StepFun', shortLabel: 'StepFun',
    defaultBaseUrl: 'https://api.stepfun.com/v1',
    apiKeyEnvVar: 'STEPFUN_API_KEY',
    detectEnvVars: ['STEPFUN_API_KEY'],
    secretStoreKey: 'stepfunKey',
    vscodeBaseUrlKey: 'stepfunBaseUrl', vscodeApiKeyKey: 'stepfunApiKey',
    discoversModels: true,
    modelPrefix: 'stepfun:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'stepfun' },
  },
  siliconflow: {
    id: 'siliconflow', label: 'SiliconFlow', shortLabel: 'SiliconFlow',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyEnvVar: 'SILICONFLOW_API_KEY',
    detectEnvVars: ['SILICONFLOW_API_KEY'],
    secretStoreKey: 'siliconflowKey',
    vscodeBaseUrlKey: 'siliconflowBaseUrl', vscodeApiKeyKey: 'siliconflowApiKey',
    discoversModels: true,
    modelPrefix: 'siliconflow:',
    listing: SILICONFLOW_LISTING,
    modelsDev: { id: 'siliconflow-cn' },
  },
  cohere: {
    id: 'cohere', label: 'Cohere', shortLabel: 'Cohere',
    defaultBaseUrl: 'https://api.cohere.com/v1',
    apiKeyEnvVar: 'COHERE_API_KEY',
    detectEnvVars: ['COHERE_API_KEY'],
    secretStoreKey: 'cohereKey',
    vscodeBaseUrlKey: 'cohereBaseUrl', vscodeApiKeyKey: 'cohereApiKey',
    discoversModels: true,
    modelPrefix: 'cohere:',
    listing: COHERE_LISTING,
    modelsDev: { id: 'cohere' },
  },
  novita: {
    id: 'novita', label: 'Novita AI', shortLabel: 'Novita',
    defaultBaseUrl: 'https://api.novita.ai/openai/v1',
    apiKeyEnvVar: 'NOVITA_API_KEY',
    detectEnvVars: ['NOVITA_API_KEY'],
    secretStoreKey: 'novitaKey',
    vscodeBaseUrlKey: 'novitaBaseUrl', vscodeApiKeyKey: 'novitaApiKey',
    discoversModels: true,
    modelPrefix: 'novita:',
    listing: OPENAI_STYLE_LISTING,
    modelsDev: { id: 'novita-ai' },
  },

};

export const PROVIDER_PRIORITY: AiProvider[] = [
  'openrouter', 'google',
  'openai', 'anthropic', 'mistral', 'xai', 'groq', 'deepseek',
  'together', 'fireworks', 'perplexity', 'cerebras', 'deepinfra', 'cohere', 'novita',
  'zhipu', 'kimi', 'doubao', 'qwen', 'hunyuan', 'baichuan', 'minimax', 'yi', 'stepfun', 'siliconflow',
  'openai_compatible',
];

export const PROVIDER_DETECT_PRIORITY: AiProvider[] = [
  'google', 'openrouter',
  'openai', 'anthropic', 'mistral', 'xai', 'groq', 'deepseek',
  'together', 'fireworks', 'perplexity', 'cerebras', 'deepinfra', 'cohere', 'novita',
  'zhipu', 'kimi', 'doubao', 'qwen', 'hunyuan', 'baichuan', 'minimax', 'yi', 'stepfun', 'siliconflow',
  'openai_compatible',
];

/** The variables a vendor's key and endpoint are read from: the host's environment, or the one a spawn would start under. */
export type VendorEnv = Readonly<Record<string, string | undefined>>;

export const keyVariablesOf = (meta: ProviderRegistration): readonly string[] => [meta.apiKeyEnvVar, ...meta.detectEnvVars];

/**
 * Every variable a vendor's key is read from, by {@link vendorApiKeyIn} and so
 * by the key routes: what a process that must hold no provider key starts without.
 */
export const PROVIDER_KEY_VARIABLES: readonly string[] = [...new Set(Object.values(VENDORS).flatMap(keyVariablesOf))];

/**
 * The vendors whose key or endpoint one of `keys` (environment variable
 * names) sets: what a write of those variables can change a catalog of.
 */
export function vendorsOfEnvKeys(keys: Iterable<string>): AiProvider[] {
  const changed = new Set(keys);
  return (Object.keys(VENDORS) as AiProvider[]).filter((provider) => {
    const meta = VENDORS[provider];
    return [...keyVariablesOf(meta), meta.baseUrlEnvVar].some((name) => name !== undefined && changed.has(name));
  });
}

/** A vendor's key as `env` holds it, empty when it holds none. */
export function vendorApiKeyIn(env: VendorEnv, provider: AiProvider): string {
  if (!Object.hasOwn(VENDORS, provider)) return '';
  for (const envVar of keyVariablesOf(VENDORS[provider])) {
    // A hand-edited .env leaves stray whitespace on a key, and the provider
    // rejects that as an unknown credential rather than a malformed one.
    const val = env[envVar]?.trim();
    if (val) return val;
  }
  return '';
}

/**
 * Where a host lends the built-in runner a vendor's endpoint when the vendor
 * has no variable of its own: VS Code's `ordewell.<x>BaseUrl` setting, so the
 * runner asks the endpoint its planner and key check ask. Refused from a
 * workspace's files (`WORKSPACE_ENV_REFUSED_PREFIXES`), never a setting.
 */
export const LENT_BASE_URL_PREFIX = 'ORDEWELL_LENT_';

/** The variable a vendor's endpoint is read from: its own, else the one a host lends it under. */
export function vendorBaseUrlVariable(provider: AiProvider): string {
  return VENDORS[provider]?.baseUrlEnvVar ?? `${LENT_BASE_URL_PREFIX}${provider.toUpperCase()}_BASE_URL`;
}

/** The endpoint a vendor is reached at under `env`: its variable's, else its default. */
export function vendorBaseUrlIn(env: VendorEnv, provider: AiProvider): string {
  if (!Object.hasOwn(VENDORS, provider)) return '';
  const custom = env[vendorBaseUrlVariable(provider)]?.trim();
  return custom || VENDORS[provider].defaultBaseUrl;
}

/**
 * Why `value` cannot be the endpoint a key entry stores for `openai_compatible`,
 * or undefined when it can: the planner and the runner request it as an
 * http(s) URL, and a key typed where the URL goes must not be saved as one.
 */
export function endpointUrlProblem(value: string): string | undefined {
  let protocol = '';
  try {
    protocol = new URL(value.trim()).protocol;
  } catch {
    // Not a URL at all: the same answer as a URL of the wrong kind.
  }
  return protocol === 'http:' || protocol === 'https:' ? undefined : 'Enter the endpoint URL, starting with http:// or https://.';
}

/**
 * Whether `env` sets a vendor up: its key, or for `openai_compatible` an
 * endpoint named explicitly, since a local server takes no key and its default
 * URL is only a guess. The planner's own rule (`configuredProviders`), here
 * for a reader that holds an environment rather than a config.
 */
export function vendorConfiguredIn(env: VendorEnv, provider: AiProvider): boolean {
  if (provider === 'openai_compatible') return Boolean(env[VENDORS.openai_compatible.baseUrlEnvVar ?? '']?.trim());
  return vendorApiKeyIn(env, provider) !== '';
}
