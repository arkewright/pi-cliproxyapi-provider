import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { ProviderCatalog, type CatalogRefreshResult, type CatalogSnapshot, type RefreshTarget } from "./catalog.ts";
import { buildUnavailableProviderModels, filterEnabledProviderModels } from "./provider.ts";
import { buildProviderRegistration, normalizeProviderModels } from "./registration.ts";
import type { CpaProviderConfig, ProviderModelConfigLike } from "./types.ts";

export interface ProviderRuntimeOptions {
  pi: ExtensionAPI;
  config: CpaProviderConfig;
  catalog: ProviderCatalog;
  isolateSecondaryEnvApiKey?: boolean;
}

export class ProviderRuntime {
  private registeredFingerprint?: string;
  private readonly options: ProviderRuntimeOptions;

  constructor(options: ProviderRuntimeOptions) {
    this.options = { ...options };
  }

  getConfig(): CpaProviderConfig {
    return this.options.config;
  }

  updateConfig(nextConfig: CpaProviderConfig): void {
    this.options.config = nextConfig;
    const updated = this.options.catalog.updateConfig?.(nextConfig) ?? this.options.catalog.current();
    if (updated) {
      this.register(updated, true);
    }
  }

  async reloadConfig(nextConfig: CpaProviderConfig): Promise<CatalogSnapshot> {
    this.options.config = nextConfig;
    const updated = typeof this.options.catalog.reloadWithConfig === "function"
      ? await this.options.catalog.reloadWithConfig(nextConfig)
      : (this.options.catalog.updateConfig?.(nextConfig) ?? await this.options.catalog.load());
    this.register(updated, true);
    return updated;
  }

  async syncMetadataCache(): Promise<{ snapshot: CatalogSnapshot; changed: boolean }> {
    const previousMetadata = this.options.catalog.current()?.metadata;
    const snapshot = typeof this.options.catalog.reloadMetadataFromCache === "function"
      ? await this.options.catalog.reloadMetadataFromCache()
      : await this.options.catalog.load();
    const changed = JSON.stringify(previousMetadata ?? {}) !== JSON.stringify(snapshot.metadata);
    this.register(snapshot, false);
    return { snapshot, changed };
  }

  async start(): Promise<CatalogSnapshot> {
    const snapshot = await this.options.catalog.load();
    this.register(snapshot, true);
    return snapshot;
  }

  async refresh(
    target: RefreshTarget = "all",
    mode: "background" | "manual" = "manual",
    getDiscoveryApiKey?: () => Promise<string | undefined>,
  ): Promise<CatalogRefreshResult> {
    const result = await this.options.catalog.refresh(target, mode, getDiscoveryApiKey);
    if (result.models.updated || result.metadata.updated) this.register(result.snapshot, false);
    return result;
  }

  async refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
    const apiInterface = this.options.config.apiInterface ?? "auto";
    if (!context.allowNetwork) {
      // Pi runs an offline refresh of every provider whenever any provider registers,
      // so reuse the loaded snapshot rather than re-reading and rebuilding the caches.
      const snapshot = this.options.catalog.current() ?? await this.options.catalog.load();
      return normalizeProviderModels(
        this.modelsForRegistration(snapshot),
        this.options.config.baseUrl,
        apiInterface,
      );
    }
    const mode = context.force ? "manual" : "background";
    const credential = context.credential;
    const keyFn: () => Promise<string | undefined> = credential?.type === "api_key"
      ? async () => credential.key
      : async () => undefined;
    const result = await this.options.catalog.refresh("models", mode, keyFn, context.signal);
    if (result.models.error) throw result.models.error;
    // Pi publishes refreshModels' return value synchronously. Registering here as
    // well would create a second, competing catalog publication.
    return normalizeProviderModels(
      this.modelsForRegistration(result.snapshot),
      this.options.config.baseUrl,
      apiInterface,
    );
  }

  private modelsForRegistration(snapshot: CatalogSnapshot): ProviderModelConfigLike[] {
    if (snapshot.built.models.length === 0) {
      return buildUnavailableProviderModels();
    }
    return filterEnabledProviderModels(snapshot.built.models, this.options.config.disabledModels);
  }

  private register(snapshot: CatalogSnapshot, force: boolean): void {
    const models = this.modelsForRegistration(snapshot);
    const fingerprint = JSON.stringify({
      baseUrl: this.options.config.baseUrl,
      apiInterface: this.options.config.apiInterface ?? "auto",
      headers: this.options.config.headers,
      models,
    });
    if (!force && fingerprint === this.registeredFingerprint) return;
    const registration = buildProviderRegistration(
      this.options.config,
      models,
      (ctx) => this.refreshModels(ctx),
      { isolateSecondaryEnvApiKey: this.options.isolateSecondaryEnvApiKey },
    );
    this.options.pi.registerProvider(registration.providerName, registration.config);
    this.registeredFingerprint = fingerprint;
  }
}

export interface ManagedProviderEntry {
  config: CpaProviderConfig;
  catalog?: ProviderCatalog;
  runtime?: ProviderRuntime;
  startupError?: unknown;
}

export interface ProviderManagerOptions {
  pi: ExtensionAPI;
  bundledModelsDevPath: string;
}

export class ProviderManager {
  private readonly pi: ExtensionAPI;
  private readonly bundledModelsDevPath: string;
  private readonly providers = new Map<string, ManagedProviderEntry>();

  constructor(options: ProviderManagerOptions) {
    this.pi = options.pi;
    this.bundledModelsDevPath = options.bundledModelsDevPath;
  }

  async startAll(configs: readonly CpaProviderConfig[]): Promise<void> {
    const isolateSecondaryEnvApiKey = configs.length > 1;
    for (const config of configs) {
      await this.startOne(config, isolateSecondaryEnvApiKey);
    }
  }

  async startOne(config: CpaProviderConfig, isolateSecondaryEnvApiKey = false): Promise<ManagedProviderEntry> {
    try {
      const catalog = new ProviderCatalog({
        config,
        gpt56ContextWindow: config.gpt56ContextWindow ?? "canonical",
        bundledModelsDevPath: this.bundledModelsDevPath,
      });
      const runtime = new ProviderRuntime({
        pi: this.pi,
        config,
        catalog,
        isolateSecondaryEnvApiKey,
      });
      await runtime.start();
      const entry: ManagedProviderEntry = { config, catalog, runtime };
      this.providers.set(config.providerName, entry);
      return entry;
    } catch (error) {
      const maybeUnregister = (this.pi as unknown as { unregisterProvider?: (name: string) => void }).unregisterProvider;
      maybeUnregister?.call(this.pi, config.providerName);
      this.pi.registerProvider(
        config.providerName,
        buildProviderRegistration(
          config,
          buildUnavailableProviderModels(),
          undefined,
          { isolateSecondaryEnvApiKey },
        ).config,
      );
      console.warn(
        `[pi-cliproxyapi-provider] registered placeholder provider (${config.providerName}) after startup failure: ${error instanceof Error ? error.message : String(error)}`,
      );
      const entry: ManagedProviderEntry = { config, startupError: error };
      this.providers.set(config.providerName, entry);
      return entry;
    }
  }

  entries(): ManagedProviderEntry[] {
    return [...this.providers.values()];
  }

  providerNames(): string[] {
    return [...this.providers.keys()];
  }

  get(providerName: string): ManagedProviderEntry | undefined {
    const direct = this.providers.get(providerName);
    if (direct) return direct;
    const lower = providerName.toLowerCase();
    for (const [key, entry] of this.providers.entries()) {
      if (key.toLowerCase() === lower) return entry;
    }
    return undefined;
  }

  first(): ManagedProviderEntry | undefined {
    return this.providers.values().next().value;
  }

  async applyProviderConfig(nextConfig: CpaProviderConfig): Promise<void> {
    const entry = this.get(nextConfig.providerName);
    if (!entry) return;
    entry.config = nextConfig;
    if (typeof entry.runtime?.reloadConfig === "function") {
      await entry.runtime.reloadConfig(nextConfig);
    } else {
      entry.runtime?.updateConfig(nextConfig);
    }
  }

  unregister(providerName: string): void {
    const maybeUnregister = (this.pi as unknown as { unregisterProvider?: (name: string) => void }).unregisterProvider;
    const lower = providerName.toLowerCase();
    const removedKeys: string[] = [];
    for (const key of [...this.providers.keys()]) {
      if (key.toLowerCase() === lower) {
        this.providers.delete(key);
        removedKeys.push(key);
      }
    }
    if (removedKeys.length === 0) {
      maybeUnregister?.call(this.pi, providerName);
      return;
    }
    for (const key of removedKeys) {
      maybeUnregister?.call(this.pi, key);
    }
  }

  unregisterAll(): void {
    for (const key of [...this.providers.keys()]) {
      this.unregister(key);
    }
  }
}
