import * as vscode from 'vscode';
import { OTLP_TARGETS, parseOtlp, serializeOtlp } from '@ordewell/core/plan-utils';
import { type AiProvider, type PlannerBackendId, BaseConfig, DEFAULT_MAX_PARALLEL, DEFAULT_RUNNERS, defaultEnabledRunners, parseMaxParallel, normalizeGeminiModel, isApiProvider, getProviderMeta, configuredProviders, parseApprovalModeSetting, DEFAULT_WEB_READ_BUDGET, SettingsService, notifyCommandOf, PROVIDER_PRIORITY, PROVIDER_CREDENTIAL_ENV, globalEnvFile, readEnvFile, setHostCredentials, setSharedProviderCredentials, vendorApiKeyIn, vendorBaseUrlIn, vendorBaseUrlVariable } from '@ordewell/core';
import type { ConfiguredPlanner, ProviderModelLists, ResolvedPlanner } from '@ordewell/core';
import { SecretStore, type ApiProvider, type SecretKey } from './SecretStore';

/**
 * The provider keys and endpoints saved in `~/.ordewell/.env`, where Desktop's
 * key entry and the TUI's /key-set keep them, read the way the CLI and the
 * daemon read the file. A file that is missing or cannot be read saves none:
 * the window still starts, on its own keys.
 */
export function readSavedCredentials(file: string = globalEnvFile()): Record<string, string> {
  let saved: Record<string, string>;
  try {
    saved = readEnvFile(file);
  } catch {
    return {};
  }
  return Object.fromEntries(Object.entries(saved).filter(([key, value]) => PROVIDER_CREDENTIAL_ENV.has(key) && value.trim() !== ''));
}

const CUSTOM_URL_VAR = getProviderMeta('openai_compatible').baseUrlEnvVar ?? '';

export class VsCodeConfig extends BaseConfig {
  private get config() { return vscode.workspace.getConfiguration('ordewell'); }

  private _providerModelLists: ProviderModelLists | null = null;
  private _pick: { model: string; provider: PlannerBackendId } | undefined;
  /** What `~/.ordewell/.env` saved when last read: at startup, and on each discovery refresh. */
  private saved: Record<string, string>;

  /**
   * `readAgentCatalog` reads the model ids a coding agent's discovery last
   * listed, live; the resolver that holds them is built from this config, so
   * it is passed as a reader rather than a catalog.
   */
  constructor(
    private readonly secretStore?: SecretStore,
    private readonly readAgentCatalog: (provider: PlannerBackendId) => readonly string[] = () => [],
    private readonly readSaved: () => Record<string, string> = readSavedCredentials,
  ) {
    super();
    this.saved = readSaved();
  }

  /**
   * Read `~/.ordewell/.env` again, so a key saved, replaced or removed from
   * another surface since is what this window plans and runs with. Answers
   * whether it changed.
   */
  reloadSavedCredentials(): boolean {
    const next = this.readSaved();
    const canonical = (vars: Record<string, string>) => JSON.stringify(Object.entries(vars).sort(([a], [b]) => a.localeCompare(b)));
    const changed = canonical(next) !== canonical(this.saved);
    this.saved = next;
    return changed;
  }

  /**
   * Whether `provider` is set up by the saved file alone. That file is the
   * last place a key is read from, after SecretStorage, the setting and the
   * host's environment; Custom is set up by its endpoint, so it is the file's
   * when neither its setting nor the environment names one.
   */
  private fromSaved(provider: AiProvider): boolean {
    if (provider === 'openai_compatible') return !this.ownCustomEndpoint() && Boolean(this.saved[CUSTOM_URL_VAR]);
    return !this.ownApiKey(provider) && vendorApiKeyIn(this.saved, provider) !== '';
  }

  /**
   * A saved key goes only where it was saved for: the file's own endpoint, or
   * the provider's default. Read together, so no workspace setting or
   * workspace env can send it elsewhere.
   */
  private savedApiKey(provider: AiProvider): string {
    return this.fromSaved(provider) ? vendorApiKeyIn(this.saved, provider) : '';
  }

  private savedBaseUrl(provider: AiProvider): string {
    return this.fromSaved(provider) ? vendorBaseUrlIn(this.saved, provider) : '';
  }

  private ownCustomEndpoint(): string {
    return this.userString('openaiCompatibleBaseUrl') || super.openaiCompatibleBaseUrl;
  }

  protected agentCatalog(provider: PlannerBackendId): readonly string[] {
    return this.readAgentCatalog(provider);
  }

  // --- Legacy getters ---

  get openrouterKey(): string {
    return (
      this.secretStore?.get('openrouterKey') ||
      this.userString('openAiApiKey') ||
      process.env.OPENROUTER_API_KEY ||
      process.env.OPENAI_API_KEY ||
      this.savedApiKey('openrouter') ||
      ''
    );
  }

  get geminiKey(): string {
    return (
      this.secretStore?.get('geminiKey') ||
      this.userString('apiKey') ||
      process.env.GEMINI_API_KEY ||
      this.savedApiKey('google') ||
      ''
    );
  }

  get openAiBaseUrl() { return this.savedBaseUrl('openrouter') || this.userString('openAiBaseUrl') || super.openAiBaseUrl; }
  get openAiApiKey() { return this.secretStore?.get('openrouterKey') || this.userString('openAiApiKey') || super.openAiApiKey || this.savedApiKey('openrouter'); }
  get openaiCompatibleBaseUrl() { return this.ownCustomEndpoint() || this.savedBaseUrl('openai_compatible'); }
  get openaiCompatibleApiKey() { return this.getProviderApiKey('openai_compatible'); }

  // --- Registry-driven provider config ---

  /** SecretStore slot lookup by provider. */
  private secretForKey(provider: AiProvider): string | undefined {
    const meta = getProviderMeta(provider);
    if (!meta?.secretStoreKey) return undefined;
    return this.secretStore?.get(meta.secretStoreKey as SecretKey);
  }

  /**
   * What the user's own settings hold for `key`, declared or not, and never a
   * folder's `.vscode/settings.json`, which VS Code lets set any setting that
   * has no restricting scope. Read for every endpoint and key: a key held here
   * goes to the endpoint read beside it, so a folder must choose neither.
   */
  private userValue(key: string): unknown {
    return this.config.inspect<unknown>(key)?.globalValue;
  }

  private userString(key: string | undefined): string {
    const value = key ? this.userValue(key) : undefined;
    return typeof value === 'string' ? value : '';
  }

  getProviderBaseUrl(provider: AiProvider): string {
    const saved = this.savedBaseUrl(provider);
    if (saved) return saved;
    const meta = getProviderMeta(provider);
    if (meta?.vscodeBaseUrlKey) {
      const v = this.userString(meta.vscodeBaseUrlKey);
      if (v) return v;
    }
    return super.getProviderBaseUrl(provider);
  }

  getProviderApiKey(provider: AiProvider): string {
    // Custom's saved key belongs to its saved endpoint, and to no other.
    if (provider === 'openai_compatible' && this.fromSaved(provider)) return vendorApiKeyIn(this.saved, provider);
    return this.ownApiKey(provider) || this.savedApiKey(provider);
  }

  /** The key this window holds itself: SecretStorage, then the setting, then the host's environment. */
  private ownApiKey(provider: AiProvider): string {
    const meta = getProviderMeta(provider);
    if (meta?.secretStoreKey) {
      const v = this.secretStore?.get(meta.secretStoreKey as SecretKey);
      if (v) return v;
    }
    if (meta?.vscodeApiKeyKey) {
      const v = this.userString(meta.vscodeApiKeyKey);
      if (v) return v;
    }
    return super.getProviderApiKey(provider);
  }

  // --- New preset config getters ---

  get openaiBaseUrl() { return this.savedBaseUrl('openai') || this.userString('openaiBaseUrl') || super.openaiBaseUrl; }
  get openaiApiKey() { return this.secretStore?.get('openaiKey') || this.userString('openaiApiKey') || super.openaiApiKey || this.savedApiKey('openai'); }

  get xaiBaseUrl() { return this.savedBaseUrl('xai') || this.userString('xaiBaseUrl') || super.xaiBaseUrl; }
  get xaiApiKey() { return this.secretStore?.get('xaiKey') || this.userString('xaiApiKey') || super.xaiApiKey || this.savedApiKey('xai'); }

  get groqBaseUrl() { return this.savedBaseUrl('groq') || this.userString('groqBaseUrl') || super.groqBaseUrl; }
  get groqApiKey() { return this.secretStore?.get('groqKey') || this.userString('groqApiKey') || super.groqApiKey || this.savedApiKey('groq'); }

  get deepseekBaseUrl() { return this.savedBaseUrl('deepseek') || this.userString('deepseekBaseUrl') || super.deepseekBaseUrl; }
  get deepseekApiKey() { return this.secretStore?.get('deepseekKey') || this.userString('deepseekApiKey') || super.deepseekApiKey || this.savedApiKey('deepseek'); }

  get togetherBaseUrl() { return this.savedBaseUrl('together') || this.userString('togetherBaseUrl') || super.togetherBaseUrl; }
  get togetherApiKey() { return this.secretStore?.get('togetherKey') || this.userString('togetherApiKey') || super.togetherApiKey || this.savedApiKey('together'); }
  get mistralBaseUrl() { return this.savedBaseUrl('mistral') || this.userString('mistralBaseUrl') || super.mistralBaseUrl; }
  get mistralApiKey() { return this.secretStore?.get('mistralKey') || this.userString('mistralApiKey') || super.mistralApiKey || this.savedApiKey('mistral'); }
  get anthropicBaseUrl() { return this.savedBaseUrl('anthropic') || this.userString('anthropicBaseUrl') || super.anthropicBaseUrl; }
  get anthropicApiKey() { return this.secretStore?.get('anthropicKey') || this.userString('anthropicApiKey') || super.anthropicApiKey || this.savedApiKey('anthropic'); }
  get fireworksBaseUrl() { return this.savedBaseUrl('fireworks') || this.userString('fireworksBaseUrl') || super.fireworksBaseUrl; }
  get fireworksApiKey() { return this.secretStore?.get('fireworksKey') || this.userString('fireworksApiKey') || super.fireworksApiKey || this.savedApiKey('fireworks'); }
  get perplexityBaseUrl() { return this.savedBaseUrl('perplexity') || this.userString('perplexityBaseUrl') || super.perplexityBaseUrl; }
  get perplexityApiKey() { return this.secretStore?.get('perplexityKey') || this.userString('perplexityApiKey') || super.perplexityApiKey || this.savedApiKey('perplexity'); }
  get zhipuBaseUrl() { return this.savedBaseUrl('zhipu') || this.userString('zhipuBaseUrl') || super.zhipuBaseUrl; }
  get zhipuApiKey() { return this.secretStore?.get('zhipuKey') || this.userString('zhipuApiKey') || super.zhipuApiKey || this.savedApiKey('zhipu'); }
  get kimiBaseUrl() { return this.savedBaseUrl('kimi') || this.userString('kimiBaseUrl') || super.kimiBaseUrl; }
  get kimiApiKey() { return this.secretStore?.get('kimiKey') || this.userString('kimiApiKey') || super.kimiApiKey || this.savedApiKey('kimi'); }
  get cerebrasBaseUrl() { return this.savedBaseUrl('cerebras') || this.userString('cerebrasBaseUrl') || super.cerebrasBaseUrl; }
  get cerebrasApiKey() { return this.secretStore?.get('cerebrasKey') || this.userString('cerebrasApiKey') || super.cerebrasApiKey || this.savedApiKey('cerebras'); }
  get deepinfraBaseUrl() { return this.savedBaseUrl('deepinfra') || this.userString('deepinfraBaseUrl') || super.deepinfraBaseUrl; }
  get deepinfraApiKey() { return this.secretStore?.get('deepinfraKey') || this.userString('deepinfraApiKey') || super.deepinfraApiKey || this.savedApiKey('deepinfra'); }
  get doubaoBaseUrl() { return this.savedBaseUrl('doubao') || this.userString('doubaoBaseUrl') || super.doubaoBaseUrl; }
  get doubaoApiKey() { return this.secretStore?.get('doubaoKey') || this.userString('doubaoApiKey') || super.doubaoApiKey || this.savedApiKey('doubao'); }
  get qwenBaseUrl() { return this.savedBaseUrl('qwen') || this.userString('qwenBaseUrl') || super.qwenBaseUrl; }
  get qwenApiKey() { return this.secretStore?.get('qwenKey') || this.userString('qwenApiKey') || super.qwenApiKey || this.savedApiKey('qwen'); }
  get hunyuanBaseUrl() { return this.savedBaseUrl('hunyuan') || this.userString('hunyuanBaseUrl') || super.hunyuanBaseUrl; }
  get hunyuanApiKey() { return this.secretStore?.get('hunyuanKey') || this.userString('hunyuanApiKey') || super.hunyuanApiKey || this.savedApiKey('hunyuan'); }
  get baichuanBaseUrl() { return this.savedBaseUrl('baichuan') || this.userString('baichuanBaseUrl') || super.baichuanBaseUrl; }
  get baichuanApiKey() { return this.secretStore?.get('baichuanKey') || this.userString('baichuanApiKey') || super.baichuanApiKey || this.savedApiKey('baichuan'); }
  get minimaxBaseUrl() { return this.savedBaseUrl('minimax') || this.userString('minimaxBaseUrl') || super.minimaxBaseUrl; }
  get minimaxApiKey() { return this.secretStore?.get('minimaxKey') || this.userString('minimaxApiKey') || super.minimaxApiKey || this.savedApiKey('minimax'); }
  get yiBaseUrl() { return this.savedBaseUrl('yi') || this.userString('yiBaseUrl') || super.yiBaseUrl; }
  get yiApiKey() { return this.secretStore?.get('yiKey') || this.userString('yiApiKey') || super.yiApiKey || this.savedApiKey('yi'); }
  get stepfunBaseUrl() { return this.savedBaseUrl('stepfun') || this.userString('stepfunBaseUrl') || super.stepfunBaseUrl; }
  get stepfunApiKey() { return this.secretStore?.get('stepfunKey') || this.userString('stepfunApiKey') || super.stepfunApiKey || this.savedApiKey('stepfun'); }
  get siliconflowBaseUrl() { return this.savedBaseUrl('siliconflow') || this.userString('siliconflowBaseUrl') || super.siliconflowBaseUrl; }
  get siliconflowApiKey() { return this.secretStore?.get('siliconflowKey') || this.userString('siliconflowApiKey') || super.siliconflowApiKey || this.savedApiKey('siliconflow'); }
  get cohereBaseUrl() { return this.savedBaseUrl('cohere') || this.userString('cohereBaseUrl') || super.cohereBaseUrl; }
  get cohereApiKey() { return this.secretStore?.get('cohereKey') || this.userString('cohereApiKey') || super.cohereApiKey || this.savedApiKey('cohere'); }
  get novitaBaseUrl() { return this.savedBaseUrl('novita') || this.userString('novitaBaseUrl') || super.novitaBaseUrl; }
  get novitaApiKey() { return this.secretStore?.get('novitaKey') || this.userString('novitaApiKey') || super.novitaApiKey || this.savedApiKey('novita'); }

  /**
   * Providers with a non-empty key (or, for openai_compatible, a base URL)
   * from any resolution tier. Delegates to the shared core policy so the CLI
   * listing and this picker agree on what "configured" means; `this` supplies
   * the secret-store-aware `getProviderApiKey`/`openaiCompatibleBaseUrl`.
   */
  get configuredProviders(): ApiProvider[] {
    return configuredProviders(this) as ApiProvider[];
  }

  /**
   * The provider keys and endpoints this window holds outside the extension
   * host's environment, by the variable each is read under: SecretStorage,
   * then the VS Code setting, as `getProviderApiKey` reads a key. Lent to the
   * built-in runner alone (ADR-0070), so it lists, discovers and starts on the
   * key the planner uses; a key the environment holds it reads there already.
   *
   * Last, what `~/.ordewell/.env` saved, for a provider neither this window
   * nor `runnerEnv` (the host's environment under the workspace's) has a key
   * for, so a workspace's own key still wins for its runner. A saved key is
   * lent with its saved endpoint, or the provider's default, written out so a
   * workspace's base URL cannot send it elsewhere.
   */
  heldProviderEnv(runnerEnv: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
    const setting = (key: string | undefined) => this.userString(key).trim();
    const env: Record<string, string> = {};
    for (const provider of PROVIDER_PRIORITY) {
      const meta = getProviderMeta(provider);
      const key = this.secretForKey(provider) || setting(meta.vscodeApiKeyKey);
      if (key) env[meta.apiKeyEnvVar] = key;
      const url = setting(meta.vscodeBaseUrlKey);
      // Every vendor's, not only those with a variable of their own: the runner asks the endpoint the planner and the key check ask.
      if (url) env[vendorBaseUrlVariable(provider)] = url;
      if (this.lendsSaved(provider, { ...runnerEnv, ...env })) this.lendSaved(provider, env);
    }
    return env;
  }

  /**
   * What `~/.ordewell/.env` saved for each provider `runnerEnv` has no key
   * for, each key with its saved endpoint or the provider's default, as the
   * daemon's environment holds the file: the shared store alone, never a key
   * this window keeps in SecretStorage or its settings. Read only by an
   * agent's own credential hook that takes such a pair (Cline's, ADR-0060 R9).
   */
  sharedProviderEnv(runnerEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const provider of PROVIDER_PRIORITY) if (this.lendsSaved(provider, runnerEnv)) this.lendSaved(provider, env);
    return env;
  }

  /** The saved key and endpoint together, so no other variable can move the key. */
  private lendSaved(provider: AiProvider, env: Record<string, string>): void {
    const meta = getProviderMeta(provider);
    env[meta.apiKeyEnvVar] = vendorApiKeyIn(this.saved, provider);
    // The file saves an endpoint only under a vendor's own variable; any other is its default, never a setting's.
    if (meta.baseUrlEnvVar) env[meta.baseUrlEnvVar] = vendorBaseUrlIn(this.saved, provider);
    else delete env[vendorBaseUrlVariable(provider)];
  }

  /** Whether the runner, under `env`, would have `provider` only from the saved file. */
  private lendsSaved(provider: AiProvider, env: Readonly<Record<string, string | undefined>>): boolean {
    if (provider === 'openai_compatible') return !env[CUSTOM_URL_VAR]?.trim() && Boolean(this.saved[CUSTOM_URL_VAR]);
    return vendorApiKeyIn(env, provider) === '' && vendorApiKeyIn(this.saved, provider) !== '';
  }

  setProviderModelLists(lists: ProviderModelLists): void {
    this._providerModelLists = lists;
  }

  /** The setting as written, valid or not; `aiProvider` is what the extension acts on. */
  get rawAiProvider(): string { return this.config.get<string>('aiProvider', '') || ''; }

  get planner(): ResolvedPlanner {
    return this.resolvePlanner(this.configuredPlanner(this.config.get<string>('orchestratorModel', '')), this._providerModelLists);
  }

  /**
   * A planner pick in this window set `model` for `provider`. Held here, not
   * in the settings: the setting outlives the window, and the next one reads
   * it as inherited.
   */
  notePlannerPick(model: string, provider: PlannerBackendId): void {
    this._pick = { model, provider };
  }

  private configuredPlanner(model: string): ConfiguredPlanner {
    const configured = model || process.env.ORCHESTRATOR_MODEL || '';
    return {
      model: configured,
      effort: this.config.get<string>('plannerThinkingEffort', '') || process.env.ORDEWELL_PLANNER_EFFORT || '',
      setting: this.rawAiProvider,
      pickedFor: this._pick?.model === configured ? this._pick.provider : undefined,
    };
  }

  get aiProvider(): PlannerBackendId {
    return this.planner.provider;
  }

  get apiKey() {
    const provider = this.aiProvider;
    // A vendor planner gets its own key or none: the Gemini transport reads
    // this, and an OpenRouter key handed to Google fails as a bad credential
    // rather than as the missing key the preflight would have named.
    if (isApiProvider(provider)) return this.getProviderApiKey(provider);
    return this.openrouterKey || this.geminiKey || '';
  }

  /**
   * Gemini's model, from the first of these settings that holds one.
   * `orchestratorModel` is every planner's, so a model picked there for
   * another planner is not Gemini's and gives way to what Gemini remembers.
   */
  private geminiModelFrom(...keys: string[]): string {
    for (const key of keys) {
      const value = this.config.get<string>(key, '');
      const own = key === 'orchestratorModel' && value ? this.plannerChoiceFor('google', this.configuredPlanner(value)).model : value;
      if (own) return normalizeGeminiModel(own);
    }
    return super.geminiModel;
  }

  get planningModel() {
    if (this.aiProvider === 'google') return this.geminiModelFrom('planningModel', 'geminiModel', 'orchestratorModel');
    const raw = this.config.get<string>('planningModel', '') || this.config.get<string>('orchestratorModel', '');
    return this.plannerChoiceFor(this.aiProvider, this.configuredPlanner(raw)).model;
  }

  get rawOrchestratorModel() { return this.config.get<string>('orchestratorModel', '') || ''; }

  get plannerThinkingEffort(): string | undefined {
    return this.planner.effort || undefined;
  }


  get orchestratorModel() {
    if (this.aiProvider === 'google') return this.geminiModelFrom('orchestratorModel', 'geminiModel', 'planningModel');
    return this.planner.model;
  }

  get geminiModel() { return this.config.get<string>('geminiModel', '') || this.config.get<string>('orchestratorModel', '') || this.config.get<string>('planningModel', '') || super.geminiModel; }

  /** The `aiProvider` setting names a planner as AI_PROVIDER does, and is read first, as routing reads it. */
  protected namedPlanner(): string {
    return this.rawAiProvider || super.namedPlanner();
  }

  /**
   * Gemini's own settings: `geminiModel`, and the legacy `planningModel` a
   * Gemini planner still reads first. `orchestratorModel` is every planner's,
   * and routing reads it already (ADR-0076).
   */
  protected savedGeminiModel(): string {
    return this.config.get<string>('geminiModel', '').trim() || this.config.get<string>('planningModel', '').trim() || super.savedGeminiModel();
  }

  /**
   * The default runner list a new session starts with (the settings file),
   * which a session holding no list of its own follows (ADR-0086). Until the
   * user has chosen, the answer is what the retired per-runner toggles said,
   * or the installed agents.
   */
  get enabledRunners(): string[] {
    return new SettingsService().getEnabledRunners() ?? this.unsavedEnabledRunners;
  }

  /**
   * The default while none is saved: what a session holding no list showed
   * until the first save, and keeps once one is made (ADR-0086).
   */
  get unsavedEnabledRunners(): string[] {
    // Migration from the per-runner toggles that predate `enabledRunners`: a
    // fixed set of three settings that were never extended, so they name their
    // runners by id on purpose and a runner added since has no toggle to read.
    // Only a value the user set is a choice: `get` also answers the manifest's
    // defaults, which would enable all three on a host that has one installed,
    // and a folder's value is not the user's: the first toggle saves this list
    // to the settings file every window shares.
    const userSet = <T>(key: string): T | undefined => this.userValue(key) as T | undefined;
    const legacyCc = userSet<boolean>('claudeCode.enabled');
    const legacyCodex = userSet<boolean>('codex.enabled');
    const legacyOc = userSet<boolean>('opencode.enabled');
    const legacyRunner = userSet<string>('runner');
    if ([legacyCc, legacyCodex, legacyOc, legacyRunner].every((value) => value === undefined)) return defaultEnabledRunners();

    const enabled: string[] = [];
    if (legacyCc !== undefined) {
      if (legacyCc) enabled.push('claude-code');
    } else if (legacyRunner === 'opencode') {
      enabled.push('opencode');
    } else {
      enabled.push('claude-code');
    }
    if (legacyCodex !== undefined && legacyCodex) enabled.push('codex');
    if (legacyOc !== undefined && legacyOc) enabled.push('opencode');
    return enabled.length > 0 ? enabled : [...DEFAULT_RUNNERS];
  }

  get maxParallelSessions() { return parseMaxParallel(this.config.get<number>('maxParallelSessions', DEFAULT_MAX_PARALLEL)) ?? DEFAULT_MAX_PARALLEL; }
  get otlp(): string {
    const target = this.userValue('otlp.target') ?? 'off';
    const raw = target === 'custom'
      ? JSON.stringify({ traces: { port: this.userValue('otlp.traces.port'), path: this.userValue('otlp.traces.path') } })
      : OTLP_TARGETS.find(({ id }) => id === target)?.id ?? '';
    const endpoint = parseOtlp(raw);
    return serializeOtlp(typeof endpoint === 'string' ? undefined : endpoint);
  }

  async updateOtlp(raw: string): Promise<void> {
    const endpoint = parseOtlp(raw);
    if (typeof endpoint === 'string') throw new Error(endpoint);
    const value = serializeOtlp(endpoint);
    if (endpoint && !OTLP_TARGETS.some(({ id }) => id === value)) {
      await this.update('otlp.traces.port', endpoint.port);
      await this.update('otlp.traces.path', endpoint.path);
      await this.update('otlp.target', 'custom');
    } else {
      await this.update('otlp.target', value || 'off');
    }
  }
  get researchMaxSteps() { return this.config.get<number>('researchMaxSteps', 48); }
  get researchMaxFileSize() { return this.config.get<number>('researchMaxFileSize', 10); }
  get approvalMode() {
    if (process.env.ORDEWELL_APPROVAL_MODE !== undefined) return super.approvalMode;
    return parseApprovalModeSetting(this.config.get<string>('plannerApprovals', 'auto'));
  }
  get approvalPreApproved() { return [...(this.stringList('plannerAllowlist') ?? []), ...super.approvalPreApproved]; }
  get effectAllowlist() { return [...(this.stringList('effectAllowlist') ?? []), ...super.effectAllowlist]; }
  /** The user's value alone, whatever a manifest scope allows: a workspace's would let a repository run a command (ADR-0053). */
  get notifyCommand() {
    const own = notifyCommandOf(this.config.inspect<unknown>('notifyCommand')?.globalValue);
    return own.length > 0 ? own : super.notifyCommand;
  }
  get approvalDefaults() {
    if (process.env.ORDEWELL_APPROVAL_DEFAULTS !== undefined) return super.approvalDefaults;
    return this.config.get<boolean>('plannerAllowlistDefaults', true);
  }
  get webReadBudget() {
    if (process.env.ORDEWELL_WEB_READ_BUDGET !== undefined) return super.webReadBudget;
    const configured = this.config.get<number>('plannerWebReadBudget', DEFAULT_WEB_READ_BUDGET);
    return Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_WEB_READ_BUDGET;
  }
  get plannerNativeShell() {
    if (process.env.ORDEWELL_PLANNER_NATIVE_SHELL !== undefined) return super.plannerNativeShell;
    return this.config.get<boolean>('plannerNativeShell', false);
  }
  /** The user's value alone, as for `notifyCommand`: a folder's settings file must not turn isolation off. */
  get worktreeIsolation() {
    if (process.env.ORDEWELL_WORKTREE_ISOLATION !== undefined) return super.worktreeIsolation;
    const own = this.userValue('worktreeIsolation');
    return typeof own === 'boolean' ? own : true;
  }
  /** The user's value alone: it runs as a shell command in every new worktree (ADR-0053). */
  get worktreeSetupCommand() { return this.userString('worktreeSetupCommand').trim() || super.worktreeSetupCommand; }
  get workspaceRepos() { return this.stringList('workspaceRepos') ?? super.workspaceRepos; }
  get worktreeLinks() { return this.stringList('worktreeLinks') ?? super.worktreeLinks; }
  get conflictRepairAttempts() {
    if (process.env.ORDEWELL_CONFLICT_REPAIR_ATTEMPTS !== undefined) return super.conflictRepairAttempts;
    const configured = this.config.get<number>('conflictRepairAttempts', 2);
    return Number.isInteger(configured) && configured >= 0 ? configured : 2;
  }

  private stringList(key: string): string[] | undefined {
    const list = this.config.get<string[]>(key, []).map((s) => s.trim()).filter(Boolean);
    return list.length > 0 ? list : undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    await this.config.update(key, value, true);
  }

  onDidChange(listener: (change: ConfigChange) => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ordewell')) listener({ affects: (setting) => e.affectsConfiguration(`ordewell.${setting}`) });
    });
  }
}

/** What a configuration change touched, by `ordewell.*` setting name without the prefix. */
export interface ConfigChange {
  affects(setting: string): boolean;
}

/**
 * The vendors whose key or endpoint setting `change` touched, in provider
 * priority order: the only settings a model catalog is read from. A planner,
 * model or effort pick writes other settings, and changes no catalog.
 */
export function vendorsChangedBy(change: ConfigChange): AiProvider[] {
  return PROVIDER_PRIORITY.filter((provider) => {
    const meta = getProviderMeta(provider);
    return [meta?.vscodeApiKeyKey, meta?.vscodeBaseUrlKey].some((setting) => setting !== undefined && change.affects(setting));
  });
}

/**
 * Lends what `config` holds outside the extension host's environment, which
 * every child and every other extension here inherits: all of it to the
 * built-in runner (ADR-0070), and the shared store's keys alone to an agent's
 * credential hook that takes them (ADR-0060 R9). Read where the extension host
 * runs, which is where it spawns the agents: a remote window's host reads the
 * remote's store. Answers the function that takes both back.
 */
export function lendHeldCredentials(config: VsCodeConfig): () => void {
  setHostCredentials((env) => config.heldProviderEnv(env));
  setSharedProviderCredentials((env) => config.sharedProviderEnv(env));
  return () => {
    setHostCredentials(undefined);
    setSharedProviderCredentials(undefined);
  };
}

/**
 * Full/Guarded moved from VS Code's `ordewell.autonomousMode` to the user's
 * settings file, which every surface shares (ADR-0030). A level set there is
 * copied once, unless the file already has one, and the old setting cleared;
 * a VS Code that refuses to clear a setting it no longer declares leaves it
 * unread, which is harmless.
 */
export async function moveAutonomyFromVsCodeSetting(settings: SettingsService): Promise<void> {
  const config = vscode.workspace.getConfiguration('ordewell');
  const seen = config.inspect<boolean>('autonomousMode');
  // The user's value alone: the level is shared by every window and every
  // folder, so one folder's settings file does not choose it.
  const value = seen?.globalValue;
  if (typeof value !== 'boolean') return;
  if (settings.getAll().autonomousMode === undefined) settings.setAutonomousMode(value);
  try {
    if (seen?.globalValue !== undefined) await config.update('autonomousMode', undefined, true);
    if (seen?.workspaceValue !== undefined) await config.update('autonomousMode', undefined, false);
  } catch {
    // Not declared any more, so VS Code may refuse the write; the value is already copied.
  }
}

/**
 * The enabled runners moved from VS Code's `ordewell.enabledRunners` to the
 * settings file, the default every surface starts a new session with
 * (ADR-0086). The user's list is copied once, unless the file already has a
 * choice, and the old setting cleared; a folder's own value is never copied,
 * since the file is the user's and every folder shares it. An empty list is not
 * copied: it was one window's "none", and as the file's choice it would silence
 * the runner catalog of every new session on the machine.
 */
export async function moveEnabledRunnersFromVsCodeSetting(settings: SettingsService): Promise<void> {
  const config = vscode.workspace.getConfiguration('ordewell');
  const seen = config.inspect<string[]>('enabledRunners');
  const own = seen?.globalValue;
  if (!Array.isArray(own)) return;
  if (own.length > 0) settings.setEnabledRunnersIfUnset(own.map(String));
  try {
    if (seen?.globalValue !== undefined) await config.update('enabledRunners', undefined, true);
    if (seen?.workspaceValue !== undefined) await config.update('enabledRunners', undefined, false);
  } catch {
    // Still declared (deprecated), so this should not refuse; if it does the value is already copied and no longer read.
  }
}
