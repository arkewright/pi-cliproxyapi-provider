import { CONFIG_DIR_NAME, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Gpt56ContextWindowMode } from "./types.ts";

export type { Gpt56ContextWindowMode } from "./types.ts";

export const PROVIDER_SETTINGS_NAMESPACE = "pi-cliproxyapi-provider";

export interface ProviderSettings {
  gpt56ContextWindow: Gpt56ContextWindowMode;
  showStrictMode: boolean;
}

export const DEFAULT_PROVIDER_SETTINGS: ProviderSettings = {
  gpt56ContextWindow: "canonical",
  showStrictMode: false,
};

function parseProviderSettingsEntry(
  record: Record<string, unknown>,
  label: string,
  scope: string,
): Partial<ProviderSettings> {
  const gpt56ContextWindow = record.gpt56ContextWindow;
  if (gpt56ContextWindow !== undefined && gpt56ContextWindow !== "canonical" && gpt56ContextWindow !== "full") {
    throw new Error(
      `${label}.gpt56ContextWindow must be "canonical" or "full" in ${scope} settings.json`,
    );
  }
  if (record.showStrictMode !== undefined && typeof record.showStrictMode !== "boolean") {
    throw new Error(`${label}.showStrictMode must be a boolean in ${scope} settings.json`);
  }
  return {
    ...(gpt56ContextWindow !== undefined ? { gpt56ContextWindow } : {}),
    ...(record.showStrictMode !== undefined ? { showStrictMode: record.showStrictMode } : {}),
  };
}

function parseSettingsLayer(settings: unknown, scope: string): {
  base: Partial<ProviderSettings>;
  providers: Record<string, Partial<ProviderSettings>>;
} {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { base: {}, providers: {} };
  }
  const namespace = (settings as Record<string, unknown>)[PROVIDER_SETTINGS_NAMESPACE];
  if (namespace === undefined) return { base: {}, providers: {} };
  if (!namespace || typeof namespace !== "object" || Array.isArray(namespace)) {
    throw new Error(`${PROVIDER_SETTINGS_NAMESPACE} must be an object in ${scope} settings.json`);
  }

  const record = namespace as Record<string, unknown>;
  const base = parseProviderSettingsEntry(record, PROVIDER_SETTINGS_NAMESPACE, scope);
  const providers: Record<string, Partial<ProviderSettings>> = {};
  if (record.providers !== undefined) {
    if (!record.providers || typeof record.providers !== "object" || Array.isArray(record.providers)) {
      throw new Error(`${PROVIDER_SETTINGS_NAMESPACE}.providers must be an object in ${scope} settings.json`);
    }
    for (const [providerName, entry] of Object.entries(record.providers as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`${PROVIDER_SETTINGS_NAMESPACE}.providers.${providerName} must be an object in ${scope} settings.json`);
      }
      providers[providerName] = parseProviderSettingsEntry(
        entry as Record<string, unknown>,
        `${PROVIDER_SETTINGS_NAMESPACE}.providers.${providerName}`,
        scope,
      );
    }
  }
  return { base, providers };
}

function findProviderSettings(
  providers: Record<string, Partial<ProviderSettings>>,
  providerName: string,
): Partial<ProviderSettings> {
  if (providerName in providers) return providers[providerName] ?? {};
  const lower = providerName.toLowerCase();
  const matched = Object.keys(providers).find((key) => key.toLowerCase() === lower);
  return matched ? (providers[matched] ?? {}) : {};
}

export function loadProviderSettingsLayersForProvider(
  cwd: string,
  providerName: string,
  agentDir?: string,
): {
  global: Partial<ProviderSettings>;
  project: Partial<ProviderSettings>;
} {
  const manager = SettingsManager.create(cwd, agentDir);
  const globalLayer = parseSettingsLayer(manager.getGlobalSettings(), "global");
  const projectLayer = parseSettingsLayer(manager.getProjectSettings(), "project");
  return {
    global: {
      ...globalLayer.base,
      ...findProviderSettings(globalLayer.providers, providerName),
    },
    project: {
      ...projectLayer.base,
      ...findProviderSettings(projectLayer.providers, providerName),
    },
  };
}

export function loadProviderSettings(cwd: string, agentDir?: string): ProviderSettings {
  const manager = SettingsManager.create(cwd, agentDir);
  const globalLayer = parseSettingsLayer(manager.getGlobalSettings(), "global");
  const projectLayer = parseSettingsLayer(manager.getProjectSettings(), "project");
  return {
    ...DEFAULT_PROVIDER_SETTINGS,
    ...globalLayer.base,
    ...projectLayer.base,
  };
}

export function loadProviderSettingsForProvider(
  cwd: string,
  providerName: string,
  agentDir?: string,
): ProviderSettings {
  const layers = loadProviderSettingsLayersForProvider(cwd, providerName, agentDir);
  return {
    ...DEFAULT_PROVIDER_SETTINGS,
    ...layers.global,
    ...layers.project,
  };
}

function settingsPath(cwd: string): string {
  const projectPath = join(cwd, CONFIG_DIR_NAME, "settings.json");
  return existsSync(projectPath) ? projectPath : join(getAgentDir(), "settings.json");
}

export function saveProviderSettings(cwd: string, patch: Partial<ProviderSettings>): string {
  const path = settingsPath(cwd);
  let root: Record<string, unknown> = {};
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Settings file must contain a JSON object: ${path}`);
    }
    root = parsed as Record<string, unknown>;
  }

  const existing = parseSettingsLayer(root, path);
  const next: Record<string, unknown> = {
    ...existing.base,
    ...patch,
    ...(Object.keys(existing.providers).length > 0 ? { providers: existing.providers } : {}),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({ ...root, [PROVIDER_SETTINGS_NAMESPACE]: next }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return path;
}
