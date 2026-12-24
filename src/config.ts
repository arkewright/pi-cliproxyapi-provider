import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadProviderSettingsLayersForProvider } from "./settings.ts";
import {
  PROVIDER_API_INTERFACES,
  type CpaProviderConfig,
  type ProviderApiInterface,
  type ProviderModelOverride,
  type ProviderModelOverrideLayer,
  type ProviderModelOverrideLayers,
  type ProviderModelOverrides,
} from "./types.ts";

export type ConfigLayer = Omit<Partial<CpaProviderConfig>, "modelOverrides"> & {
  modelOverrides?: ProviderModelOverrideLayers;
};

export interface MultiProviderConfigLayers {
  isMultiFormat: boolean;
  base: ConfigLayer;
  providers: Record<string, ConfigLayer>;
}

export const CONTEXT_WINDOW_PRESETS = [128000, 272000, 512000, 1000000] as const;
export const MAX_TOKEN_PRESETS = [4096, 8192, 16384, 32768, 65536, 128000] as const;

const RESERVED_PROVIDER_NAMES = new Set([
  "add",
  "connection",
  "models",
  "metadata",
  "all",
  "help",
  "status",
  "refresh",
  "aliases",
  "provider",
  "config",
]);

export const DEFAULT_CONFIG: CpaProviderConfig = {
  providerName: "cpa",
  baseUrl: "http://localhost:8317/v1",
  apiInterface: "auto",
  authRequired: true,
  authHeader: true,
  headers: {},
  modelsDevEnabled: true,
  metadataFallbackProvider: "openrouter",
  gpt56ContextWindow: "canonical",
  showStrictMode: false,
  disabledModels: [],
  modelAliases: {},
  modelOverrides: {},
};

export function globalConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-cliproxyapi-provider", "config.json");
}

export function projectConfigPath(cwd: string): string {
  return join(cwd, ".pi", "pi-cliproxyapi-provider", "config.json");
}

export function cacheDir(): string {
  return join(homedir(), ".cache", "pi-cliproxyapi-provider");
}

export function providerCacheKey(
  config: Pick<CpaProviderConfig, "providerName" | "baseUrl" | "apiInterface">,
): string {
  const iface = config.apiInterface;
  const suffix = iface && iface !== "auto" && iface !== "openai-completions" && iface !== "openai-responses"
    ? `\n${iface}`
    : "";
  return Buffer.from(`${config.providerName}\n${config.baseUrl}${suffix}`).toString("base64url");
}

export function validateProviderName(value: string, context = "providerName"): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${context} must be a non-empty string`);
  }
  if (trimmed === "*" || /[\s/]/u.test(trimmed)) {
    throw new Error(`${context} cannot be "*" or contain whitespace or "/": ${trimmed}`);
  }
  if (RESERVED_PROVIDER_NAMES.has(trimmed.toLowerCase())) {
    throw new Error(`${context} "${trimmed}" is reserved by /cliproxyapi subcommands`);
  }
  return trimmed;
}

export function isProviderApiInterface(value: unknown): value is ProviderApiInterface {
  return typeof value === "string" && (PROVIDER_API_INTERFACES as readonly string[]).includes(value);
}

export function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function normalizeMetadataFallbackProvider(value: string | null): string | null {
  return value?.trim().toLowerCase() === "none" ? null : value;
}

function normalizeDisabledModels(models: readonly string[] | undefined): string[] {
  if (!models) return [];
  return [...new Set(models.map((entry) => entry.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function normalizeConfig(config: CpaProviderConfig): CpaProviderConfig {
  return {
    ...config,
    providerName: validateProviderName(config.providerName),
    baseUrl: config.baseUrl.trim(),
    apiInterface: config.apiInterface ?? "auto",
    authHeader: config.authRequired ? config.authHeader : false,
    metadataFallbackProvider: normalizeMetadataFallbackProvider(config.metadataFallbackProvider),
    gpt56ContextWindow: config.gpt56ContextWindow ?? "canonical",
    showStrictMode: config.showStrictMode ?? false,
    disabledModels: normalizeDisabledModels(config.disabledModels),
  };
}

function safeProjectConfig(projectConfig?: ConfigLayer): ConfigLayer | undefined {
  if (!projectConfig) return undefined;
  return {
    ...(projectConfig.metadataFallbackProvider !== undefined
      ? { metadataFallbackProvider: projectConfig.metadataFallbackProvider }
      : {}),
    ...(projectConfig.gpt56ContextWindow !== undefined
      ? { gpt56ContextWindow: projectConfig.gpt56ContextWindow }
      : {}),
    ...(projectConfig.showStrictMode !== undefined
      ? { showStrictMode: projectConfig.showStrictMode }
      : {}),
    ...(projectConfig.modelAliases !== undefined ? { modelAliases: projectConfig.modelAliases } : {}),
    ...(projectConfig.modelOverrides !== undefined ? { modelOverrides: projectConfig.modelOverrides } : {}),
  };
}

function mergeModelOverrides(
  base: ProviderModelOverrides,
  layer: ProviderModelOverrideLayers | undefined,
): ProviderModelOverrides {
  if (!layer) return base;
  const merged = { ...base };
  for (const [modelId, override] of Object.entries(layer)) {
    const next = { ...merged[modelId] } as ProviderModelOverride;
    for (const field of ["reasoning", "contextWindow", "maxTokens"] as const) {
      const value = override[field];
      if (value === null) delete next[field];
      else if (value !== undefined) (next as Record<string, boolean | number>)[field] = value;
    }
    if (Object.keys(next).length === 0) delete merged[modelId];
    else merged[modelId] = next;
  }
  return merged;
}

function mergeOverrideLayers(
  base: ProviderModelOverrideLayers,
  layer: ProviderModelOverrideLayers | undefined,
): ProviderModelOverrideLayers {
  if (!layer) return base;
  const merged: ProviderModelOverrideLayers = { ...base };
  for (const [modelId, override] of Object.entries(layer)) {
    merged[modelId] = { ...(merged[modelId] ?? {}), ...override };
  }
  return merged;
}

function mergeConfigLayerObjects(base: ConfigLayer, layer?: ConfigLayer): ConfigLayer {
  if (!layer) return base;
  return {
    ...base,
    ...layer,
    ...(base.headers || layer.headers ? { headers: { ...(base.headers ?? {}), ...(layer.headers ?? {}) } } : {}),
    ...(base.modelAliases || layer.modelAliases
      ? { modelAliases: { ...(base.modelAliases ?? {}), ...(layer.modelAliases ?? {}) } }
      : {}),
    ...(base.modelOverrides || layer.modelOverrides
      ? { modelOverrides: mergeOverrideLayers(base.modelOverrides ?? {}, layer.modelOverrides) }
      : {}),
  };
}

function mergeLayer(base: CpaProviderConfig, layer?: ConfigLayer): CpaProviderConfig {
  if (!layer) return base;
  return {
    ...base,
    ...layer,
    headers: { ...base.headers, ...(layer.headers ?? {}) },
    disabledModels: layer.disabledModels !== undefined
      ? normalizeDisabledModels(layer.disabledModels)
      : base.disabledModels,
    modelAliases: { ...base.modelAliases, ...(layer.modelAliases ?? {}) },
    modelOverrides: mergeModelOverrides(base.modelOverrides, layer.modelOverrides),
  };
}

function envLayer(env: NodeJS.ProcessEnv): ConfigLayer {
  const authRequired = parseBooleanEnv(env.CLIPROXYAPI_AUTH_REQUIRED);
  const authHeader = parseBooleanEnv(env.CLIPROXYAPI_AUTH_HEADER);
  const modelsDevEnabled = parseBooleanEnv(env.CLIPROXYAPI_MODELS_DEV_ENABLED);
  const metadataFallbackProvider = env.CLIPROXYAPI_METADATA_FALLBACK_PROVIDER?.trim();
  const rawInterface = env.CLIPROXYAPI_API_INTERFACE?.trim();
  if (rawInterface && !isProviderApiInterface(rawInterface)) {
    throw new Error(
      `CLIPROXYAPI_API_INTERFACE must be one of: ${PROVIDER_API_INTERFACES.join(", ")}`,
    );
  }
  return {
    ...(env.CLIPROXYAPI_BASE_URL ? { baseUrl: env.CLIPROXYAPI_BASE_URL.trim() } : {}),
    ...(env.CLIPROXYAPI_PROVIDER_NAME ? { providerName: env.CLIPROXYAPI_PROVIDER_NAME.trim() } : {}),
    ...(rawInterface && isProviderApiInterface(rawInterface) ? { apiInterface: rawInterface } : {}),
    ...(authRequired !== undefined ? { authRequired } : {}),
    ...(authHeader !== undefined ? { authHeader } : {}),
    ...(modelsDevEnabled !== undefined ? { modelsDevEnabled } : {}),
    ...(metadataFallbackProvider ? { metadataFallbackProvider } : {}),
  };
}

export function mergeConfigLayers(
  globalConfig?: ConfigLayer,
  projectConfig?: ConfigLayer,
  env: NodeJS.ProcessEnv = process.env,
): CpaProviderConfig {
  const envConfig = envLayer(env);
  return normalizeConfig(
    mergeLayer(
      mergeLayer(mergeLayer(DEFAULT_CONFIG, globalConfig), safeProjectConfig(projectConfig)),
      envConfig,
    ),
  );
}

function isStringMap(value: unknown): value is Record<string, string> {
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === "string");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
}

function isAllowedPreset(value: unknown, presets: readonly number[]): value is number {
  return typeof value === "number" && presets.includes(value);
}

function parseModelOverrides(value: unknown, scope: string): ProviderModelOverrideLayers {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`modelOverrides must be an object in ${scope} config file`);
  }

  const parsed: ProviderModelOverrideLayers = {};
  for (const [modelId, rawOverride] of Object.entries(value)) {
    if (!modelId.trim()) throw new Error(`modelOverrides keys must be non-empty model IDs in ${scope} config file`);
    if (!rawOverride || typeof rawOverride !== "object" || Array.isArray(rawOverride)) {
      throw new Error(`modelOverrides.${modelId} must be an object in ${scope} config file`);
    }

    const record = rawOverride as Record<string, unknown>;
    const unknown = Object.keys(record).filter(
      (key) => key !== "reasoning" && key !== "contextWindow" && key !== "maxTokens",
    );
    if (unknown.length > 0) {
      throw new Error(`modelOverrides.${modelId} contains unsupported fields: ${unknown.join(", ")}`);
    }
    const nullable = scope === "project";
    if (record.reasoning !== undefined && typeof record.reasoning !== "boolean" && !(nullable && record.reasoning === null)) {
      throw new Error(`modelOverrides.${modelId}.reasoning must be a boolean${nullable ? " or null" : ""} in ${scope} config file`);
    }
    const presets = { contextWindow: CONTEXT_WINDOW_PRESETS, maxTokens: MAX_TOKEN_PRESETS };
    for (const field of ["contextWindow", "maxTokens"] as const) {
      const fieldValue = record[field];
      if (fieldValue !== undefined && !isAllowedPreset(fieldValue, presets[field]) && !(nullable && fieldValue === null)) {
        throw new Error(`modelOverrides.${modelId}.${field} must be one of ${presets[field].join(", ")}${nullable ? " or null" : ""} in ${scope} config file`);
      }
    }

    parsed[modelId] = {
      ...(record.reasoning !== undefined ? { reasoning: record.reasoning as boolean | null } : {}),
      ...(record.contextWindow !== undefined ? { contextWindow: record.contextWindow as number | null } : {}),
      ...(record.maxTokens !== undefined ? { maxTokens: record.maxTokens as number | null } : {}),
    } satisfies ProviderModelOverrideLayer;
  }
  return parsed;
}

const ALLOWED_API_KEY_COMMANDS = new Map<string, readonly string[]>([
  ["bw", ["get"]],
  ["op", ["read"]],
  ["cat", []],
  ["secret-tool", ["lookup"]],
  ["gpg", ["--decrypt", "-d"]],
  ["pass", ["show"]],
  ["security", ["find-generic-password", "find-internet-password"]],
]);

const API_KEY_COMMAND_USAGE = "bw get, op read, cat, secret-tool lookup, gpg --decrypt, pass show, security find-generic-password";

function validateApiKeyCommand(value: string, path: string): void {
  const command = value.slice(1);
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  for (const char of command) {
    if (char === "\n" || char === "\r") {
      throw new Error(`apiKey command must be one of: ${API_KEY_COMMAND_USAGE} in config file: ${path}`);
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else token += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (token) {
        tokens.push(token);
        token = "";
      }
      continue;
    }
    if (";&|<>$()`\\".includes(char)) {
      throw new Error(`apiKey command must be one of: ${API_KEY_COMMAND_USAGE} without shell operators in config file: ${path}`);
    }
    token += char;
  }
  if (quote) throw new Error(`apiKey command has an unterminated quote in config file: ${path}`);
  if (token) tokens.push(token);
  const allowedSubcommands = ALLOWED_API_KEY_COMMANDS.get(tokens[0] ?? "");
  if (!allowedSubcommands || (allowedSubcommands.length > 0 && !allowedSubcommands.includes(tokens[1] ?? ""))) {
    throw new Error(`apiKey command must be one of: ${API_KEY_COMMAND_USAGE} in config file: ${path}`);
  }
}

function validateProjectEntryLayer(value: unknown, path: string): ConfigLayer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Project config file must contain a JSON object: ${path}`);
  }

  const record = value as Record<string, unknown>;
  if (
    record.metadataFallbackProvider !== undefined &&
    record.metadataFallbackProvider !== null &&
    (typeof record.metadataFallbackProvider !== "string" || !record.metadataFallbackProvider.trim())
  ) {
    throw new Error(`metadataFallbackProvider must be a non-empty string or null in project config file: ${path}`);
  }
  if (
    record.gpt56ContextWindow !== undefined
    && record.gpt56ContextWindow !== "canonical"
    && record.gpt56ContextWindow !== "full"
  ) {
    throw new Error(`gpt56ContextWindow must be "canonical" or "full" in project config file: ${path}`);
  }
  if (record.showStrictMode !== undefined && typeof record.showStrictMode !== "boolean") {
    throw new Error(`showStrictMode must be a boolean in project config file: ${path}`);
  }
  if (record.modelAliases !== undefined && !isStringMap(record.modelAliases)) {
    throw new Error(`modelAliases must be an object with string values in project config file: ${path}`);
  }
  const modelOverrides = record.modelOverrides === undefined
    ? undefined
    : parseModelOverrides(record.modelOverrides, "project");

  return safeProjectConfig({
    ...record,
    ...(modelOverrides ? { modelOverrides } : {}),
  } as ConfigLayer) ?? {};
}

function parseProjectConfigLayers(value: unknown, path: string): MultiProviderConfigLayers {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Project config file must contain a JSON object: ${path}`);
  }
  const record = value as Record<string, unknown>;
  const { providers: rawProviders, ...rest } = record;
  const base = validateProjectEntryLayer(rest, path);
  if (rawProviders === undefined) {
    return { isMultiFormat: false, base, providers: {} };
  }
  if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
    throw new Error(`providers must be an object in project config file: ${path}`);
  }
  const providers: Record<string, ConfigLayer> = {};
  const seenLower = new Map<string, string>();
  for (const [rawName, entry] of Object.entries(rawProviders as Record<string, unknown>)) {
    const name = validateProviderName(rawName, `providers key in ${path}`);
    const lower = name.toLowerCase();
    const prev = seenLower.get(lower);
    if (prev) {
      throw new Error(`Duplicate case-insensitive provider names "${prev}" and "${name}" in project config file: ${path}`);
    }
    seenLower.set(lower, name);
    providers[name] = validateProjectEntryLayer(entry, path);
  }
  return { isMultiFormat: true, base, providers };
}

function validateGlobalEntryLayer(value: unknown, path: string): ConfigLayer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Config file must contain a JSON object: ${path}`);
  }

  const record = value as Record<string, unknown>;
  for (const field of ["providerName", "baseUrl"] as const) {
    if (record[field] !== undefined && typeof record[field] !== "string") {
      throw new Error(`${field} must be a string in config file: ${path}`);
    }
  }
  if (typeof record.providerName === "string") {
    validateProviderName(record.providerName, `providerName in ${path}`);
  }
  if (record.apiInterface !== undefined && !isProviderApiInterface(record.apiInterface)) {
    throw new Error(
      `apiInterface must be one of ${PROVIDER_API_INTERFACES.join(", ")} in config file: ${path}`,
    );
  }
  if (
    record.metadataFallbackProvider !== undefined &&
    record.metadataFallbackProvider !== null &&
    (typeof record.metadataFallbackProvider !== "string" || !record.metadataFallbackProvider.trim())
  ) {
    throw new Error(`metadataFallbackProvider must be a non-empty string or null in config file: ${path}`);
  }
  if (
    record.gpt56ContextWindow !== undefined
    && record.gpt56ContextWindow !== "canonical"
    && record.gpt56ContextWindow !== "full"
  ) {
    throw new Error(`gpt56ContextWindow must be "canonical" or "full" in config file: ${path}`);
  }
  if (record.showStrictMode !== undefined && typeof record.showStrictMode !== "boolean") {
    throw new Error(`showStrictMode must be a boolean in config file: ${path}`);
  }
  if (record.disabledModels !== undefined && !isStringArray(record.disabledModels)) {
    throw new Error(`disabledModels must be an array of non-empty model IDs in config file: ${path}`);
  }

  if (record.apiKey !== undefined && (typeof record.apiKey !== "string" || !record.apiKey.trim())) {
    throw new Error(`apiKey must be a non-empty string in config file: ${path}`);
  }
  if (typeof record.apiKey === "string" && record.apiKey.startsWith("!")) {
    validateApiKeyCommand(record.apiKey, path);
  }

  for (const field of ["authRequired", "authHeader", "modelsDevEnabled"] as const) {
    if (record[field] !== undefined && typeof record[field] !== "boolean") {
      throw new Error(`${field} must be a boolean in config file: ${path}`);
    }
  }

  if (record.headers !== undefined && !isStringMap(record.headers)) {
    throw new Error(`headers must be an object with string values in config file: ${path}`);
  }
  if (record.modelAliases !== undefined && !isStringMap(record.modelAliases)) {
    throw new Error(`modelAliases must be an object with string values in config file: ${path}`);
  }
  const modelOverrides = record.modelOverrides === undefined
    ? undefined
    : parseModelOverrides(record.modelOverrides, "global");

  const { providers: _ignoredProviders, ...cleanRecord } = record;
  return {
    ...cleanRecord,
    ...(typeof record.baseUrl === "string" ? { baseUrl: record.baseUrl.trim() } : {}),
    ...(record.disabledModels !== undefined
      ? { disabledModels: normalizeDisabledModels(record.disabledModels as string[]) }
      : {}),
    ...(modelOverrides ? { modelOverrides } : {}),
  } as ConfigLayer;
}

function parseGlobalConfigLayers(value: unknown, path: string): MultiProviderConfigLayers {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Config file must contain a JSON object: ${path}`);
  }
  const record = value as Record<string, unknown>;
  const { providers: rawProviders, ...rest } = record;
  const base = validateGlobalEntryLayer(rest, path);
  if (rawProviders === undefined) {
    return { isMultiFormat: false, base, providers: {} };
  }
  if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
    throw new Error(`providers must be an object in config file: ${path}`);
  }
  const providers: Record<string, ConfigLayer> = {};
  const seenLower = new Map<string, string>();
  for (const [rawName, entry] of Object.entries(rawProviders as Record<string, unknown>)) {
    const name = validateProviderName(rawName, `providers key in ${path}`);
    const lower = name.toLowerCase();
    const prev = seenLower.get(lower);
    if (prev) {
      throw new Error(`Duplicate case-insensitive provider names "${prev}" and "${name}" in config file: ${path}`);
    }
    seenLower.set(lower, name);
    const validated = validateGlobalEntryLayer(entry, path);
    if (validated.providerName !== undefined && validated.providerName !== name) {
      throw new Error(
        `providers.${name}.providerName (${validated.providerName}) does not match key "${name}" in config file: ${path}`,
      );
    }
    providers[name] = { ...validated, providerName: name };
  }
  return { isMultiFormat: true, base, providers };
}

export function readGlobalConfigLayers(path = globalConfigPath()): MultiProviderConfigLayers | undefined {
  if (!existsSync(path)) return undefined;
  return parseGlobalConfigLayers(JSON.parse(readFileSync(path, "utf8")), path);
}

export function readProjectConfigLayers(path: string): MultiProviderConfigLayers | undefined {
  if (!existsSync(path)) return undefined;
  return parseProjectConfigLayers(JSON.parse(readFileSync(path, "utf8")), path);
}

function findCaseInsensitiveKey<T>(record: Record<string, T>, target: string): string | undefined {
  if (target in record) return target;
  const lower = target.toLowerCase();
  return Object.keys(record).find((key) => key.toLowerCase() === lower);
}

export function readConfigFile(path: string, providerName?: string): ConfigLayer | undefined {
  const layers = readGlobalConfigLayers(path);
  if (!layers) return undefined;
  if (!layers.isMultiFormat) {
    if (providerName === undefined) return layers.base;
    const singleName = layers.base.providerName ?? DEFAULT_CONFIG.providerName;
    return singleName.toLowerCase() === providerName.toLowerCase() ? layers.base : undefined;
  }
  const targetName = providerName
    ? findCaseInsensitiveKey(layers.providers, providerName)
    : Object.keys(layers.providers)[0];
  if (!targetName) return providerName ? undefined : layers.base;
  const entry = layers.providers[targetName];
  return entry ? mergeConfigLayerObjects(layers.base, entry) : undefined;
}

export function readProjectConfigFile(path: string, providerName?: string): ConfigLayer | undefined {
  const layers = readProjectConfigLayers(path);
  if (!layers) return undefined;
  if (!layers.isMultiFormat) return layers.base;
  if (providerName !== undefined) {
    const matched = findCaseInsensitiveKey(layers.providers, providerName);
    return matched ? mergeConfigLayerObjects(layers.base, layers.providers[matched]) : layers.base;
  }
  const firstKey = Object.keys(layers.providers)[0];
  return firstKey ? mergeConfigLayerObjects(layers.base, layers.providers[firstKey]) : layers.base;
}

export function loadProvidersConfig(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  agentDir?: string,
): CpaProviderConfig[] {
  const globalLayers = readGlobalConfigLayers(globalConfigPath(agentDir));
  const projectLayers = readProjectConfigLayers(projectConfigPath(cwd));
  const envConfig = envLayer(env);

  const buildOne = (
    name: string,
    globalLayer: ConfigLayer | undefined,
    projectLayer: ConfigLayer | undefined,
    appliedEnv: ConfigLayer | undefined,
  ): CpaProviderConfig => {
    const settingsLayers = loadProviderSettingsLayersForProvider(cwd, name, agentDir);
    const mergedGlobal = mergeConfigLayerObjects(settingsLayers.global, globalLayer);
    const mergedProject = mergeConfigLayerObjects(settingsLayers.project, projectLayer);
    return normalizeConfig(
      mergeLayer(
        mergeLayer(
          mergeLayer({ ...DEFAULT_CONFIG, providerName: name }, mergedGlobal),
          safeProjectConfig(mergedProject),
        ),
        appliedEnv,
      ),
    );
  };

  const projectForName = (name: string): ConfigLayer | undefined => {
    if (!projectLayers) return undefined;
    const matched = findCaseInsensitiveKey(projectLayers.providers, name);
    return mergeConfigLayerObjects(projectLayers.base, matched ? projectLayers.providers[matched] : undefined);
  };

  if (!globalLayers || !globalLayers.isMultiFormat) {
    const singleGlobal = globalLayers?.base;
    const initialName = envConfig.providerName ?? singleGlobal?.providerName ?? DEFAULT_CONFIG.providerName;
    return [buildOne(initialName, singleGlobal, projectForName(initialName), envConfig)];
  }

  const entries = Object.entries(globalLayers.providers);
  if (entries.length === 0) {
    const initialName = envConfig.providerName ?? globalLayers.base.providerName ?? DEFAULT_CONFIG.providerName;
    return [buildOne(initialName, globalLayers.base, projectForName(initialName), envConfig)];
  }

  const providerNames = entries.map(([name]) => name);
  const envTargetName = envConfig.providerName;
  const {
    providerName: _envProviderName,
    baseUrl: envBaseUrl,
    apiInterface: envApiInterface,
    authRequired: envAuthRequired,
    authHeader: envAuthHeader,
    ...catalogEnv
  } = envConfig;
  const connectionEnv: ConfigLayer = {
    ...(envBaseUrl !== undefined ? { baseUrl: envBaseUrl } : {}),
    ...(envApiInterface !== undefined ? { apiInterface: envApiInterface } : {}),
    ...(envAuthRequired !== undefined ? { authRequired: envAuthRequired } : {}),
    ...(envAuthHeader !== undefined ? { authHeader: envAuthHeader } : {}),
  };
  const defaultConnectionTarget = providerNames.length === 1
    ? providerNames[0]
    : (providerNames.find((name) => name.toLowerCase() === "cpa") ?? providerNames[0]);

  const results: CpaProviderConfig[] = [];
  for (const [name, providerLayer] of entries) {
    const globalForProvider = mergeConfigLayerObjects(globalLayers.base, providerLayer);
    let appliedEnv: ConfigLayer | undefined;
    if (envTargetName) {
      appliedEnv = envTargetName.toLowerCase() === name.toLowerCase()
        ? { ...catalogEnv, ...connectionEnv }
        : undefined;
    } else {
      appliedEnv = name === defaultConnectionTarget
        ? { ...catalogEnv, ...connectionEnv }
        : catalogEnv;
    }
    results.push(buildOne(name, globalForProvider, projectForName(name), appliedEnv));
  }

  if (envTargetName && !providerNames.some((name) => name.toLowerCase() === envTargetName.toLowerCase())) {
    results.push(buildOne(envTargetName, globalLayers.base, projectForName(envTargetName), envConfig));
  }

  return results;
}

export function loadConfig(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  providerName?: string,
  agentDir?: string,
): CpaProviderConfig {
  const providers = loadProvidersConfig(cwd, env, agentDir);
  if (providerName) {
    const lower = providerName.toLowerCase();
    const found = providers.find((entry) => entry.providerName.toLowerCase() === lower);
    if (found) return found;
  }
  return providers[0] ?? DEFAULT_CONFIG;
}

export function writeConfigFile(path: string, config: Record<string, unknown> | ConfigLayer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function stripRedundantProviderFields(layer: ConfigLayer): Record<string, unknown> {
  const { providerName: _providerName, ...rest } = layer;
  const cleaned: Record<string, unknown> = { ...rest };
  if (Array.isArray(cleaned.disabledModels) && cleaned.disabledModels.length === 0) {
    delete cleaned.disabledModels;
  }
  if (cleaned.headers && typeof cleaned.headers === "object" && Object.keys(cleaned.headers).length === 0) {
    delete cleaned.headers;
  }
  if (cleaned.modelAliases && typeof cleaned.modelAliases === "object" && Object.keys(cleaned.modelAliases).length === 0) {
    delete cleaned.modelAliases;
  }
  if (
    cleaned.modelOverrides
    && typeof cleaned.modelOverrides === "object"
    && Object.keys(cleaned.modelOverrides).length === 0
  ) {
    delete cleaned.modelOverrides;
  }
  return cleaned;
}

function currentGlobalProviderMap(
  path: string,
  allowRepairInvalid = false,
): {
  isMultiFormat: boolean;
  base: ConfigLayer;
  providers: Record<string, ConfigLayer>;
} {
  if (!existsSync(path)) {
    return { isMultiFormat: false, base: {}, providers: {} };
  }
  let layers: MultiProviderConfigLayers | undefined;
  try {
    layers = readGlobalConfigLayers(path);
  } catch (error) {
    if (!allowRepairInvalid) throw error;
    return { isMultiFormat: false, base: {}, providers: {} };
  }
  if (!layers) return { isMultiFormat: false, base: {}, providers: {} };
  if (!layers.isMultiFormat) {
    const singleName = layers.base.providerName ?? DEFAULT_CONFIG.providerName;
    return {
      isMultiFormat: false,
      base: {},
      providers: { [singleName]: { ...layers.base, providerName: singleName } },
    };
  }
  return {
    isMultiFormat: true,
    base: layers.base,
    providers: { ...layers.providers },
  };
}

export function upsertGlobalProviderConfig(
  providerName: string,
  patch: ConfigLayer,
  options: {
    previousProviderName?: string;
    overwriteTargetOnly?: boolean;
    forceMultiFormat?: boolean;
    allowRepairInvalid?: boolean;
    path?: string;
  } = {},
): { path: string; providers: Record<string, ConfigLayer> } {
  const path = options.path ?? globalConfigPath();
  const validName = validateProviderName(providerName);
  const current = currentGlobalProviderMap(path, Boolean(options.allowRepairInvalid));
  const previousKey = options.previousProviderName
    ? findCaseInsensitiveKey(current.providers, options.previousProviderName)
    : undefined;
  const targetExistingKey = findCaseInsensitiveKey(current.providers, validName);

  const nextProviders: Record<string, ConfigLayer> = {};
  const isRename = Boolean(previousKey && previousKey.toLowerCase() !== validName.toLowerCase());
  const baseExisting = options.overwriteTargetOnly
    ? (targetExistingKey ? current.providers[targetExistingKey] : undefined)
    : isRename
      ? (current.providers[previousKey!] ?? (targetExistingKey ? current.providers[targetExistingKey] : undefined))
      : (targetExistingKey ? current.providers[targetExistingKey] : undefined);
  const mergedTarget = baseExisting
    ? mergeConfigLayerObjects(baseExisting, { ...patch, providerName: validName })
    : { ...patch, providerName: validName };

  let inserted = false;
  for (const [existingName, existingLayer] of Object.entries(current.providers)) {
    if (isRename && existingName === previousKey) {
      if (!options.overwriteTargetOnly && !inserted) {
        nextProviders[validName] = mergedTarget;
        inserted = true;
      }
    } else if (existingName.toLowerCase() === validName.toLowerCase()) {
      if (!inserted) {
        nextProviders[validName] = mergedTarget;
        inserted = true;
      }
    } else {
      nextProviders[existingName] = existingLayer;
    }
  }
  if (!inserted) {
    nextProviders[validName] = mergedTarget;
  }

  const keys = Object.keys(nextProviders);
  const sharedTopFields = stripRedundantProviderFields(current.base);
  const hasSharedTopFields = Object.keys(sharedTopFields).length > 0;
  const useMultiFormat = Boolean(options.forceMultiFormat || current.isMultiFormat || keys.length > 1 || hasSharedTopFields);
  if (!useMultiFormat && keys.length === 1) {
    const only = nextProviders[keys[0]]!;
    const flat: Record<string, unknown> = {
      ...stripRedundantProviderFields(only),
      providerName: validName,
    };
    writeConfigFile(path, flat);
  } else {
    const serializedProviders: Record<string, Record<string, unknown>> = {};
    for (const [name, layer] of Object.entries(nextProviders)) {
      serializedProviders[name] = stripRedundantProviderFields(layer);
    }
    writeConfigFile(path, { ...sharedTopFields, providers: serializedProviders });
  }
  return { path, providers: nextProviders };
}

export function deleteGlobalProviderConfig(
  providerName: string,
  path = globalConfigPath(),
): { path: string; deleted: boolean; remaining: string[] } {
  const current = currentGlobalProviderMap(path, false);
  const matchedKey = findCaseInsensitiveKey(current.providers, providerName);
  if (!matchedKey) {
    return { path, deleted: false, remaining: Object.keys(current.providers) };
  }
  const nextProviders = { ...current.providers };
  delete nextProviders[matchedKey];
  const remaining = Object.keys(nextProviders);
  const sharedTopFields = stripRedundantProviderFields(current.base);
  const serializedProviders: Record<string, Record<string, unknown>> = {};
  for (const [name, layer] of Object.entries(nextProviders)) {
    serializedProviders[name] = stripRedundantProviderFields(layer);
  }
  writeConfigFile(path, { ...sharedTopFields, providers: serializedProviders });
  return { path, deleted: true, remaining };
}

export function saveProviderDisabledModels(
  providerName: string,
  disabledModels: readonly string[],
  path = globalConfigPath(),
): { path: string; disabledModels: string[] } {
  const normalized = normalizeDisabledModels(disabledModels);
  const current = currentGlobalProviderMap(path, false);
  const matchedKey = findCaseInsensitiveKey(current.providers, providerName);
  const canonicalName = matchedKey ?? providerName;
  const existing = matchedKey ? current.providers[matchedKey] : undefined;
  const updated: ConfigLayer = existing
    ? { ...existing, disabledModels: normalized }
    : { providerName: canonicalName, disabledModels: normalized };
  upsertGlobalProviderConfig(canonicalName, updated, { path });
  return { path, disabledModels: normalized };
}

export function suggestNextProviderName(existingNames: Iterable<string>): string {
  const existing = new Set(Array.from(existingNames, (name) => name.trim().toLowerCase()));
  if (!existing.has("cpa")) return "cpa";
  for (let code = "b".charCodeAt(0); code <= "z".charCodeAt(0); code += 1) {
    const candidate = `cp${String.fromCharCode(code)}`;
    if (!existing.has(candidate)) return candidate;
  }
  let index = 2;
  while (existing.has(`cpa-${index}`)) index += 1;
  return `cpa-${index}`;
}

function isGlobalMultiProviderConfigured(): boolean {
  try {
    const globalLayers = readGlobalConfigLayers(globalConfigPath());
    if (!globalLayers) return false;
    return globalLayers.isMultiFormat;
  } catch {
    return false;
  }
}

export function loadModelOverrideLayers(
  cwd: string,
  providerName?: string,
): {
  global: ProviderModelOverrideLayers;
  project: ProviderModelOverrideLayers;
} {
  const globalOverrides = (readConfigFile(globalConfigPath(), providerName)?.modelOverrides ?? {}) as ProviderModelOverrideLayers;
  const projectLayers = readProjectConfigLayers(projectConfigPath(cwd));
  if (!projectLayers) {
    return { global: globalOverrides, project: {} };
  }

  const useScoped = Boolean(providerName && (projectLayers.isMultiFormat || isGlobalMultiProviderConfigured()));
  if (useScoped && providerName) {
    const matched = findCaseInsensitiveKey(projectLayers.providers, providerName);
    const providerProjectOverrides = (matched ? projectLayers.providers[matched]?.modelOverrides : undefined) ?? {};
    const inheritedSharedProject = projectLayers.base.modelOverrides ?? {};
    return {
      // Include shared top-level project overrides in `global` provenance so
      // choosing `auto` in the inspector emits a `null` tombstone when needed.
      global: mergeOverrideLayers(globalOverrides, inheritedSharedProject),
      project: providerProjectOverrides,
    };
  }

  return {
    global: globalOverrides,
    project: (projectLayers.base.modelOverrides ?? {}) as ProviderModelOverrideLayers,
  };
}

export function saveModelOverride(
  cwd: string,
  modelId: string,
  override: ProviderModelOverrideLayer,
  providerName?: string,
): { path: string; overrides: ProviderModelOverrideLayers } {
  const path = projectConfigPath(cwd);
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Config file must contain a JSON object: ${path}`);
    }
    raw = parsed as Record<string, unknown>;
  }

  const hasProvidersBlock = raw.providers !== undefined && typeof raw.providers === "object" && !Array.isArray(raw.providers);
  const useScopedProviders = Boolean(providerName && (hasProvidersBlock || isGlobalMultiProviderConfigured()));

  if (useScopedProviders && providerName) {
    const providersBlock = hasProvidersBlock ? { ...(raw.providers as Record<string, unknown>) } : {};
    const matchedKey = findCaseInsensitiveKey(providersBlock, providerName) ?? providerName;
    const providerRecord = (providersBlock[matchedKey] && typeof providersBlock[matchedKey] === "object" && !Array.isArray(providersBlock[matchedKey]))
      ? { ...(providersBlock[matchedKey] as Record<string, unknown>) }
      : {};
    const existing = providerRecord.modelOverrides === undefined
      ? {}
      : parseModelOverrides(providerRecord.modelOverrides, "project");
    const next = { ...existing };
    if (Object.keys(override).length === 0) delete next[modelId];
    else next[modelId] = override;
    providerRecord.modelOverrides = next;
    providersBlock[matchedKey] = providerRecord;
    writeConfigFile(path, { ...raw, providers: providersBlock });
    return { path, overrides: next };
  }

  const existing = raw.modelOverrides === undefined
    ? {}
    : parseModelOverrides(raw.modelOverrides, "project");
  const next = { ...existing };
  if (Object.keys(override).length === 0) delete next[modelId];
  else next[modelId] = override;
  writeConfigFile(path, { ...raw, modelOverrides: next } as ConfigLayer);
  return { path, overrides: next };
}
