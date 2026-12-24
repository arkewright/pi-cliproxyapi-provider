import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { CatalogSnapshot, ProviderCatalog, RefreshTarget, SourceRefreshResult } from "./catalog.ts";
import {
  DEFAULT_CONFIG,
  deleteGlobalProviderConfig,
  globalConfigPath,
  isProviderApiInterface,
  loadConfig,
  loadProvidersConfig,
  readConfigFile,
  readGlobalConfigLayers,
  suggestNextProviderName,
  upsertGlobalProviderConfig,
  validateProviderName,
  type ConfigLayer,
} from "./config.ts";
import { openModelInspector, openProviderConfig, selectProviderFromList } from "./model-ui.ts";
import { filterEnabledProviderModels } from "./provider.ts";
import { openProviderModelsManager } from "./provider-models-ui.ts";
import { ProviderManager, type ManagedProviderEntry, type ProviderRuntime } from "./runtime.ts";
import { PROVIDER_API_INTERFACES, type CpaProviderConfig, type ProviderApiInterface } from "./types.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatStatusFailure(config: ReturnType<typeof loadConfig>, error: unknown): string {
  return [
    `CLIProxyAPI status failed: ${errorText(error)}`,
    `Provider: ${config.providerName}`,
    `Base URL: ${config.baseUrl}`,
    `API interface: ${config.apiInterface ?? "auto"}`,
    `Auth required: ${config.authRequired ? "yes" : "no"}`,
    "",
    "Run /cliproxyapi config to set the CLIProxyAPI base URL.",
    `If you just ran /login ${config.providerName}, run /cliproxyapi refresh models ${config.providerName}.`,
  ].join("\n");
}

function redactConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfig);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    const isSecretLike = /authorization|api[-_]?key|token|secret|cookie/i.test(key);
    return [key, isSecretLike ? "<redacted>" : redactConfig(entry)];
  }));
}

function age(timestamp?: number): string {
  if (timestamp === undefined) return "missing";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

function capabilityCount(models: readonly { reasoning: boolean; input: string[] }[], key: "reasoning" | "image"): number {
  return models.filter((model) => key === "reasoning" ? model.reasoning : model.input.includes("image")).length;
}

function findMatchingName(names: readonly string[], candidate: string): string | undefined {
  const lower = candidate.toLowerCase();
  return names.find((name) => name.toLowerCase() === lower);
}

export interface RunConfigOptions {
  providerName?: string;
  addNew?: boolean;
  skipReload?: boolean;
  existingProviderNames?: readonly string[];
  onRenamedOrDeleted?: (removedProviderName: string) => void;
}

async function promptBooleanChoice(
  ctx: ExtensionCommandContext,
  title: string,
  description: string,
  currentValue: boolean,
): Promise<boolean | undefined> {
  const maybeSelect = (ctx.ui as { select?: (title: string, items: string[]) => Promise<string | undefined> }).select;
  if (typeof maybeSelect === "function") {
    const ordered = currentValue ? ["yes", "no"] : ["no", "yes"];
    const picked = await maybeSelect(title, ordered);
    if (picked === undefined) return undefined;
    return picked === "yes";
  }
  return ctx.ui.confirm(title, description);
}

export async function runConfig(
  ctx: ExtensionCommandContext,
  options: RunConfigOptions = {},
): Promise<boolean | string> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/cliproxyapi config connection requires an interactive UI.", "warning");
    return false;
  }

  let allConfigs: CpaProviderConfig[] = [DEFAULT_CONFIG];
  try {
    // Load disk config without CLIPROXYAPI_PROVIDER_NAME env renaming so edits
    // target the actual disk provider key rather than duplicating entries.
    allConfigs = loadProvidersConfig(ctx.cwd, {});
  } catch (error) {
    ctx.ui.notify(`Existing CLIProxyAPI config is invalid; using defaults for repair: ${errorText(error)}`, "warning");
  }

  const path = globalConfigPath();
  let diskNames: string[] = [];
  let invalidGlobalFile = false;
  try {
    const rawGlobal = readGlobalConfigLayers(path);
    if (rawGlobal) {
      diskNames = rawGlobal.isMultiFormat
        ? Object.keys(rawGlobal.providers)
        : [rawGlobal.base.providerName ?? DEFAULT_CONFIG.providerName];
    }
  } catch (error) {
    invalidGlobalFile = true;
    ctx.ui.notify(`Existing global CLIProxyAPI config is invalid and will be replaced if you save: ${errorText(error)}`, "warning");
  }

  const existingNames = options.existingProviderNames
    ?? (diskNames.length > 0 ? diskNames : allConfigs.map((entry) => entry.providerName));
  const targetName = options.addNew
    ? (options.providerName ?? suggestNextProviderName(existingNames))
    : (options.providerName ?? diskNames[0] ?? allConfigs[0]?.providerName ?? DEFAULT_CONFIG.providerName);

  let existing: ConfigLayer | undefined;
  if (!options.addNew && !invalidGlobalFile) {
    try {
      existing = readConfigFile(path, targetName);
    } catch {
      existing = undefined;
    }
  }

  const currentForTarget = allConfigs.find(
    (entry) => entry.providerName.toLowerCase() === targetName.toLowerCase(),
  ) ?? DEFAULT_CONFIG;
  const diskTargetName = findMatchingName(diskNames, targetName) ?? targetName;
  const defaults = options.addNew
    ? {
        ...DEFAULT_CONFIG,
        providerName: targetName,
        baseUrl: allConfigs[0]?.baseUrl ?? DEFAULT_CONFIG.baseUrl,
      }
    : { ...currentForTarget, ...(existing ?? {}), providerName: existing?.providerName ?? diskTargetName };

  if (existing && !options.addNew) {
    ctx.ui.notify(`Editing existing global config at ${path}:\n${JSON.stringify(redactConfig(existing), null, 2)}`, "info");
  }

  const rawProviderName = await ctx.ui.input(
    `Provider name (leave blank to keep: ${defaults.providerName})`,
    `leave blank to keep ${defaults.providerName}`,
  );
  if (rawProviderName === undefined) return false;

  let nextProviderName: string;
  try {
    nextProviderName = validateProviderName(rawProviderName.trim() || defaults.providerName);
  } catch (error) {
    ctx.ui.notify(`Invalid provider name: ${errorText(error)}`, "error");
    return false;
  }

  const collidedExistingName = findMatchingName(existingNames, nextProviderName);
  const isNameCollision = Boolean(
    collidedExistingName
    && (Boolean(options.addNew) || collidedExistingName.toLowerCase() !== defaults.providerName.toLowerCase()),
  );
  if (isNameCollision && collidedExistingName) {
    const overwrite = await promptBooleanChoice(
      ctx,
      `Provider "${collidedExistingName}" already exists. Overwrite its connection settings?`,
      "Choose no to keep the existing provider unchanged.",
      false,
    );
    if (!overwrite) return false;
    if (!invalidGlobalFile) {
      existing = readConfigFile(path, collidedExistingName);
    }
  }

  const effectiveDefaultUrl = isNameCollision && existing?.baseUrl ? existing.baseUrl : defaults.baseUrl;
  const effectiveDefaultInterface = isNameCollision && existing?.apiInterface ? existing.apiInterface : (defaults.apiInterface ?? "auto");
  const effectiveDefaultAuthRequired = isNameCollision && existing?.authRequired !== undefined ? existing.authRequired : defaults.authRequired;
  const effectiveDefaultAuthHeader = isNameCollision && existing?.authHeader !== undefined ? existing.authHeader : defaults.authHeader;

  const baseUrlInput = await ctx.ui.input(
    `CLIProxyAPI base URL (leave blank to keep: ${effectiveDefaultUrl})`,
    `leave blank to keep ${effectiveDefaultUrl}`,
  );
  if (baseUrlInput === undefined) return false;

  let apiInterface: ProviderApiInterface = effectiveDefaultInterface;
  let selectedExplicitInterface = false;
  const maybeSelect = (ctx.ui as { select?: (title: string, items: string[]) => Promise<string | undefined> }).select;
  if (typeof maybeSelect === "function") {
    const orderedInterfaces = [
      effectiveDefaultInterface,
      ...PROVIDER_API_INTERFACES.filter((item) => item !== effectiveDefaultInterface),
    ];
    const selectedInterface = await maybeSelect(
      `API interface for ${nextProviderName} (current: ${effectiveDefaultInterface})`,
      orderedInterfaces,
    );
    if (selectedInterface === undefined) return false;
    if (isProviderApiInterface(selectedInterface)) {
      apiInterface = selectedInterface;
      selectedExplicitInterface = true;
    }
  }

  const authRequired = await promptBooleanChoice(
    ctx,
    `Require /login credentials? (current: ${effectiveDefaultAuthRequired ? "yes" : "no"})`,
    "Choose yes unless this CLIProxyAPI instance accepts unauthenticated requests.",
    effectiveDefaultAuthRequired,
  );
  if (authRequired === undefined) return false;

  let authHeader = false;
  if (authRequired) {
    const pickedAuthHeader = await promptBooleanChoice(
      ctx,
      `Send Authorization bearer header? (current: ${effectiveDefaultAuthHeader ? "yes" : "no"})`,
      "Choose yes for CLIProxyAPI API keys.",
      effectiveDefaultAuthHeader,
    );
    if (pickedAuthHeader === undefined) return false;
    authHeader = pickedAuthHeader;
  }

  const previousProviderName = !options.addNew ? defaults.providerName : undefined;
  const isRenameOverwrite = Boolean(!options.addNew && isNameCollision);
  const writeInterfaceField =
    apiInterface !== "auto"
    || existing?.apiInterface !== undefined
    || (isNameCollision && selectedExplicitInterface);

  upsertGlobalProviderConfig(
    nextProviderName,
    {
      ...(existing ?? {}),
      providerName: nextProviderName,
      baseUrl: baseUrlInput.trim() || effectiveDefaultUrl,
      ...(writeInterfaceField ? { apiInterface } : {}),
      authRequired,
      authHeader,
    },
    {
      previousProviderName,
      overwriteTargetOnly: isRenameOverwrite,
      forceMultiFormat: Boolean(options.addNew),
      allowRepairInvalid: invalidGlobalFile,
    },
  );

  if (previousProviderName && previousProviderName.toLowerCase() !== nextProviderName.toLowerCase()) {
    options.onRenamedOrDeleted?.(previousProviderName);
  }
  if (collidedExistingName && collidedExistingName !== nextProviderName) {
    options.onRenamedOrDeleted?.(collidedExistingName);
  }

  if (options.skipReload) {
    return nextProviderName;
  }

  ctx.ui.notify(
    `Saved CLIProxyAPI provider "${nextProviderName}" config to ${path}. Reloading pi to apply connection changes...`,
    "info",
  );
  await ctx.reload();
  return true;
}

function statusText(config: CpaProviderConfig, snapshot: CatalogSnapshot): string {
  const enabledModels = filterEnabledProviderModels(snapshot.built.models, config.disabledModels);
  const disabledCount = snapshot.built.models.length - enabledModels.length;
  const modelsSummary = disabledCount > 0
    ? `${enabledModels.length}/${snapshot.built.stats.total} enabled (${disabledCount} disabled; ${snapshot.built.stats.enriched} enriched, ${snapshot.built.stats.unmatched} unmatched)`
    : `${snapshot.built.stats.total} (${snapshot.built.stats.enriched} enriched, ${snapshot.built.stats.unmatched} unmatched)`;

  return [
    `CLIProxyAPI provider: ${config.providerName}`,
    `Base URL: ${config.baseUrl}`,
    `API interface: ${config.apiInterface ?? "auto"}`,
    `Auth required: ${config.authRequired ? "yes" : "no"}`,
    `Models: ${modelsSummary}`,
    `Reasoning models: ${capabilityCount(enabledModels, "reasoning")}`,
    `Image-capable models: ${capabilityCount(enabledModels, "image")}`,
    `CPA snapshot: ${age(snapshot.cpaUpdatedAt)}`,
    `models.dev metadata: ${snapshot.metadataSource}${snapshot.metadataUpdatedAt ? `, ${age(snapshot.metadataUpdatedAt)}` : ""}`,
    `Codex GPT context window: ${snapshot.gpt56ContextWindow === "full" ? "full models.dev limit" : "canonical family defaults"}`,
  ].join("\n");
}

function refreshPart(label: string, result: SourceRefreshResult): string {
  if (!result.attempted) return `${label}: not requested`;
  if (result.error) return `${label}: failed (${errorText(result.error)}); retained previous snapshot`;
  return `${label}: ${result.changed ? "updated" : "unchanged"}`;
}

function parseRefreshTarget(value: string | undefined): RefreshTarget | undefined {
  if (!value || value === "all") return "all";
  if (value === "models") return "models";
  if (value === "metadata") return "metadata";
  return undefined;
}

const CLIPROXYAPI_HELP = [
  "CLIProxyAPI provider commands:",
  "  /cliproxyapi status [provider]            Show provider and model-catalog status",
  "  /cliproxyapi refresh [provider]           Refresh CPA models and models.dev metadata",
  "  /cliproxyapi refresh models [provider]    Refresh CPA models only",
  "  /cliproxyapi refresh metadata             Refresh models.dev metadata only",
  "  /cliproxyapi aliases [provider]           Show unmatched model IDs for alias configuration",
  "  /cliproxyapi models [provider]            Inspect models and set bounded overrides",
  "  /cliproxyapi provider [provider]          Enable/disable models (Vim shortcuts + regex bulk select)",
  "  /cliproxyapi config [provider|add]        Configure providers, API interface, models, and display",
  "  /cliproxyapi config connection [provider] Configure provider endpoint and auth",
  "  /cliproxyapi help                         Show this help",
].join("\n");

export function cliproxyapiArgumentCompletions(
  prefix: string,
  providerNames: readonly string[] = [],
): Array<{ value: string; label: string }> {
  const base = [
    "config",
    "config add",
    "config connection",
    "provider",
    "status",
    "refresh",
    "refresh models",
    "refresh metadata",
    "aliases",
    "models",
    "help",
  ];
  const dynamic = providerNames.length > 1
    ? providerNames.flatMap((name) => [
        `provider ${name}`,
        `config ${name}`,
        `config connection ${name}`,
        `status ${name}`,
        `refresh ${name}`,
        `refresh models ${name}`,
        `aliases ${name}`,
        `models ${name}`,
      ])
    : [];
  return [...new Set([...base, ...dynamic])]
    .filter((item) => item.startsWith(prefix))
    .map((value) => ({ value, label: value }));
}

function isProviderManager(value: ProviderManager | ProviderRuntime | undefined): value is ProviderManager {
  if (value instanceof ProviderManager) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as { entries?: unknown; providerNames?: unknown };
  return typeof candidate.entries === "function" && typeof candidate.providerNames === "function";
}

function resolveEntries(
  cwd: string,
  runtimeOrManager?: ProviderRuntime | ProviderManager,
  fallbackCatalog?: ProviderCatalog,
): ManagedProviderEntry[] {
  if (isProviderManager(runtimeOrManager)) {
    return runtimeOrManager.entries();
  }

  if (runtimeOrManager && fallbackCatalog) {
    let fallbackDiskConfig: CpaProviderConfig | undefined;
    if (typeof runtimeOrManager.getConfig !== "function") {
      try {
        fallbackDiskConfig = loadConfig(cwd);
      } catch {
        fallbackDiskConfig = undefined;
      }
    }
    const config = runtimeOrManager.getConfig?.() ?? fallbackDiskConfig ?? DEFAULT_CONFIG;
    return [{ config, catalog: fallbackCatalog, runtime: runtimeOrManager }];
  }

  return [];
}

async function resolveTargetProviderEntry(
  ctx: ExtensionCommandContext,
  entries: readonly ManagedProviderEntry[],
  requestedName: string | undefined,
  commandTitle: string,
): Promise<ManagedProviderEntry | undefined> {
  if (requestedName) {
    const lower = requestedName.toLowerCase();
    const found = entries.find((entry) => entry.config.providerName.toLowerCase() === lower);
    if (!found) {
      const names = entries.map((entry) => entry.config.providerName).join(", ");
      ctx.ui.notify(`Unknown CLIProxyAPI provider "${requestedName}". Configured providers: ${names || "none"}`, "warning");
      return undefined;
    }
    return found;
  }
  if (entries.length <= 1) return entries[0];

  if (ctx.mode !== "tui") {
    return entries[0];
  }

  const counts = new Map<string, { enabled: number; total: number }>();
  for (const entry of entries) {
    const snap = entry.catalog?.current();
    if (snap && snap.built.models.length > 0) {
      const enabled = filterEnabledProviderModels(snap.built.models, entry.config.disabledModels).length;
      counts.set(entry.config.providerName, { enabled, total: snap.built.models.length });
    }
  }

  const selected = await selectProviderFromList(
    ctx,
    entries.map((entry) => entry.config),
    {
      title: commandTitle,
      subtitle: "Select a CLIProxyAPI provider.",
      modelCounts: counts,
    },
  );
  if (!selected || selected.type !== "provider") return undefined;
  return entries.find((entry) => entry.config.providerName === selected.providerName);
}

async function handleDeleteProvider(
  ctx: ExtensionCommandContext,
  providerName: string,
  manager?: ProviderManager,
): Promise<boolean> {
  const confirmed = await ctx.ui.confirm(
    `Delete CLIProxyAPI provider "${providerName}"?`,
    `This removes "${providerName}" from ${globalConfigPath()}.`,
  );
  if (!confirmed) return false;
  try {
    const result = deleteGlobalProviderConfig(providerName);
    if (!result.deleted) {
      ctx.ui.notify(`Provider "${providerName}" was not found in ${result.path}.`, "warning");
      return false;
    }
    manager?.unregister(providerName);
    ctx.ui.notify(`Deleted CLIProxyAPI provider "${providerName}". Reloading Pi...`, "info");
    await ctx.reload();
    return true;
  } catch (error) {
    ctx.ui.notify(`Could not delete provider "${providerName}": ${errorText(error)}`, "error");
    return false;
  }
}

async function handleConfigCommand(
  ctx: ExtensionCommandContext,
  tokens: readonly string[],
  entries: readonly ManagedProviderEntry[],
  manager?: ProviderManager,
): Promise<void> {
  const [first, second] = tokens;
  let configs: CpaProviderConfig[] = [DEFAULT_CONFIG];
  let configError: unknown;
  try {
    configs = loadProvidersConfig(ctx.cwd);
  } catch (error) {
    configError = error;
    configs = entries.length > 0 ? entries.map((entry) => entry.config) : [DEFAULT_CONFIG];
  }
  const existingNames = configs.map((entry) => entry.providerName);
  const onRenamedOrDeleted = (removed: string) => manager?.unregister(removed);

  if (first === "connection") {
    if (second && !findMatchingName(existingNames, second)) {
      ctx.ui.notify(`Unknown CLIProxyAPI provider "${second}". Configured providers: ${existingNames.join(", ")}`, "warning");
      return;
    }
    let targetName = second ? findMatchingName(existingNames, second) : undefined;
    if (!targetName && configs.length > 1 && ctx.mode === "tui") {
      const picked = await selectProviderFromList(ctx, configs, {
        title: "CLIProxyAPI connection configuration",
        subtitle: "Select a provider to edit endpoint and authentication, or add a new provider.",
        includeAddOption: true,
      });
      if (!picked) return;
      if (picked.type === "add") {
        await runConfig(ctx, { addNew: true, existingProviderNames: existingNames, onRenamedOrDeleted });
        return;
      }
      targetName = picked.providerName;
    }
    await runConfig(ctx, {
      providerName: targetName ?? configs[0]?.providerName,
      existingProviderNames: existingNames,
      onRenamedOrDeleted,
    });
    return;
  }

  if (first === "add") {
    await runConfig(ctx, {
      providerName: second,
      addNew: true,
      existingProviderNames: existingNames,
      onRenamedOrDeleted,
    });
    return;
  }

  if (ctx.mode !== "tui") {
    ctx.ui.notify("/cliproxyapi config requires interactive TUI mode.", "warning");
    return;
  }

  if (configError) {
    ctx.ui.notify(
      `CLIProxyAPI config file is invalid: ${errorText(configError)}. Opening connection repair editor...`,
      "warning",
    );
    await runConfig(ctx, {
      providerName: first ?? configs[0]?.providerName,
      existingProviderNames: existingNames,
      onRenamedOrDeleted,
    });
    return;
  }

  const addAndContinueInTui = async (suggestedName?: string): Promise<void> => {
    const created = await runConfig(ctx, {
      providerName: suggestedName,
      addNew: true,
      skipReload: true,
      existingProviderNames: existingNames,
      onRenamedOrDeleted,
    });
    if (typeof created !== "string") return;
    const updatedConfigs = loadProvidersConfig(ctx.cwd);
    const updatedNames = updatedConfigs.map((entry) => entry.providerName);
    const createdConfig = updatedConfigs.find(
      (entry) => entry.providerName.toLowerCase() === created.toLowerCase(),
    );
    if (!createdConfig) {
      await ctx.reload();
      return;
    }
    const followUp = await openProviderConfig(ctx, createdConfig, updatedNames);
    if (followUp.action === undefined && followUp.savedChanges) {
      // openProviderConfig already triggered ctx.reload().
      return;
    }
    if (followUp.action === "delete") {
      const deleted = await handleDeleteProvider(ctx, createdConfig.providerName, manager);
      if (!deleted) await ctx.reload();
      return;
    }
    ctx.ui.notify(
      `Saved CLIProxyAPI provider "${createdConfig.providerName}" config to ${globalConfigPath()}. Reloading Pi...`,
      "info",
    );
    await ctx.reload();
  };

  let selectedConfig: CpaProviderConfig | undefined;
  if (first) {
    selectedConfig = configs.find((entry) => entry.providerName.toLowerCase() === first.toLowerCase());
    if (!selectedConfig) {
      await addAndContinueInTui(first);
      return;
    }
  } else {
    const counts = new Map<string, { enabled: number; total: number }>();
    for (const entry of entries) {
      const snap = entry.catalog?.current();
      if (snap && snap.built.models.length > 0) {
        const enabled = filterEnabledProviderModels(snap.built.models, entry.config.disabledModels).length;
        counts.set(entry.config.providerName, { enabled, total: snap.built.models.length });
      }
    }
    const picked = await selectProviderFromList(ctx, configs, {
      title: "CLIProxyAPI configuration",
      subtitle: "Select a provider to configure isolated settings, or add a new provider.",
      includeAddOption: true,
      modelCounts: counts,
    });
    if (!picked) return;
    if (picked.type === "add") {
      await addAndContinueInTui();
      return;
    }
    selectedConfig = configs.find((entry) => entry.providerName === picked.providerName);
  }

  if (!selectedConfig) return;

  const { action, savedChanges } = await openProviderConfig(ctx, selectedConfig, existingNames);
  const liveEntry = entries.find(
    (entry) => entry.config.providerName.toLowerCase() === selectedConfig!.providerName.toLowerCase(),
  );

  let latestConfig = selectedConfig;
  if (savedChanges) {
    latestConfig = loadConfig(ctx.cwd, process.env, selectedConfig.providerName);
    if (manager) {
      await manager.applyProviderConfig(latestConfig);
    } else if (typeof liveEntry?.runtime?.reloadConfig === "function") {
      await liveEntry.runtime.reloadConfig(latestConfig);
    } else {
      liveEntry?.runtime?.updateConfig(latestConfig);
    }
  }

  if (action === "connection") {
    const reloaded = await runConfig(ctx, {
      providerName: selectedConfig.providerName,
      existingProviderNames: existingNames,
      onRenamedOrDeleted,
    });
    if (!reloaded && savedChanges) await ctx.reload();
  } else if (action === "add") {
    await addAndContinueInTui();
  } else if (action === "delete") {
    const deleted = await handleDeleteProvider(ctx, selectedConfig.providerName, manager);
    if (!deleted && savedChanges) await ctx.reload();
  } else if (action === "provider-models") {
    if (!liveEntry?.catalog) {
      ctx.ui.notify(
        `Provider "${selectedConfig.providerName}" is not loaded yet. Reload Pi first, then run /cliproxyapi provider ${selectedConfig.providerName}.`,
        "warning",
      );
      if (savedChanges) await ctx.reload();
      return;
    }
    await openProviderModelsManager(
      ctx,
      latestConfig,
      liveEntry.catalog,
      liveEntry.runtime,
      manager ? async (updated) => manager.applyProviderConfig(updated) : undefined,
    );
  }
}

export function registerCliproxyapiCommand(
  pi: ExtensionAPI,
  runtimeOrManager?: ProviderRuntime | ProviderManager,
  catalog?: ProviderCatalog,
): void {
  const manager = isProviderManager(runtimeOrManager) ? runtimeOrManager : undefined;

  pi.registerCommand("cliproxyapi", {
    description: "Configure, refresh, and inspect CLIProxyAPI providers.",
    getArgumentCompletions(prefix) {
      const names = manager?.providerNames() ?? [];
      return cliproxyapiArgumentCompletions(prefix, names);
    },
    async handler(args, ctx) {
      const commandArgs = args.trim();
      const tokens = commandArgs ? commandArgs.split(/\s+/) : ["help"];
      const [subcommand, ...restTokens] = tokens;

      if (subcommand === "help") {
        ctx.ui.notify(CLIPROXYAPI_HELP, "info");
        return;
      }

      const entries = resolveEntries(ctx.cwd, runtimeOrManager, catalog);

      if (subcommand === "config") {
        await handleConfigCommand(ctx, restTokens, entries, manager);
        return;
      }

      if (!["status", "refresh", "aliases", "models", "provider"].includes(subcommand)) {
        ctx.ui.notify(`${CLIPROXYAPI_HELP}\n\nUnknown command: ${subcommand}`, "warning");
        return;
      }

      if (subcommand === "models" && ctx.mode !== "tui") {
        ctx.ui.notify("/cliproxyapi models requires interactive TUI mode.", "warning");
        return;
      }
      if (subcommand === "provider" && ctx.mode !== "tui") {
        ctx.ui.notify("/cliproxyapi provider requires interactive TUI mode.", "warning");
        return;
      }

      if (subcommand === "status") {
        if (entries.length === 0) {
          ctx.ui.notify("CLIProxyAPI provider is unavailable. Run /cliproxyapi config and reload pi.", "error");
          return;
        }
        const requested = restTokens[0];
        const targets = requested
          ? entries.filter((entry) => entry.config.providerName.toLowerCase() === requested.toLowerCase())
          : entries;
        if (targets.length === 0) {
          const names = entries.map((entry) => entry.config.providerName).join(", ");
          ctx.ui.notify(`Unknown CLIProxyAPI provider "${requested}". Configured providers: ${names}`, "warning");
          return;
        }
        let hasFailure = false;
        const sections: string[] = [];
        for (const entry of targets) {
          if (!entry.runtime || !entry.catalog) {
            hasFailure = true;
            sections.push(formatStatusFailure(entry.config, entry.startupError ?? "Provider unavailable"));
            continue;
          }
          const snapshot = entry.catalog.current() ?? await entry.catalog.load();
          sections.push(statusText(entry.config, snapshot));
        }
        ctx.ui.notify(sections.join("\n\n"), hasFailure ? "warning" : "info");
        return;
      }

      const availableEntries = entries.filter((entry) => entry.runtime && entry.catalog);
      if (availableEntries.length === 0) {
        ctx.ui.notify("CLIProxyAPI provider is unavailable. Run /cliproxyapi config and reload pi.", "error");
        return;
      }

      if (subcommand === "provider") {
        const target = await resolveTargetProviderEntry(
          ctx,
          availableEntries,
          restTokens[0],
          "CLIProxyAPI provider models",
        );
        if (!target?.catalog) return;
        await openProviderModelsManager(
          ctx,
          target.config,
          target.catalog,
          target.runtime,
          manager ? async (updated) => manager.applyProviderConfig(updated) : undefined,
        );
        return;
      }

      if (subcommand === "models") {
        const target = await resolveTargetProviderEntry(
          ctx,
          availableEntries,
          restTokens[0],
          "CLIProxyAPI model inspector",
        );
        if (!target?.catalog) return;
        await openModelInspector(ctx, target.catalog, target.config);
        return;
      }

      if (subcommand === "refresh") {
        let target: RefreshTarget | undefined;
        let requestedProvider: string | undefined;
        if (restTokens.length === 0) {
          target = "all";
        } else {
          const parsedFirst = parseRefreshTarget(restTokens[0]);
          if (parsedFirst) {
            target = parsedFirst;
            requestedProvider = restTokens[1];
          } else if (
            availableEntries.some(
              (entry) => entry.config.providerName.toLowerCase() === restTokens[0]!.toLowerCase(),
            )
          ) {
            target = "all";
            requestedProvider = restTokens[0];
          }
        }
        if (!target || restTokens.length > 2) {
          ctx.ui.notify("Usage: /cliproxyapi refresh [models|metadata] [provider]", "warning");
          return;
        }
        const targets = requestedProvider
          ? availableEntries.filter(
              (entry) => entry.config.providerName.toLowerCase() === requestedProvider!.toLowerCase(),
            )
          : availableEntries;
        if (targets.length === 0) {
          const names = availableEntries.map((entry) => entry.config.providerName).join(", ");
          ctx.ui.notify(`Unknown CLIProxyAPI provider "${requestedProvider}". Configured providers: ${names}`, "warning");
          return;
        }

        let anyWarning = false;
        let sharedMetadataResult: SourceRefreshResult | undefined;
        const summaries: string[] = [];

        for (const entry of targets) {
          const getDiscoveryApiKey = target === "metadata"
            ? undefined
            : () => ctx.modelRegistry.getApiKeyForProvider(entry.config.providerName);

          let modelsResult: SourceRefreshResult;
          let metadataResult: SourceRefreshResult;
          let snapshot: CatalogSnapshot;

          const wantsMetadata = target !== "models" && entry.config.modelsDevEnabled;
          if (wantsMetadata && sharedMetadataResult) {
            // Reuse the metadata cache fetched earlier in this command rather
            // than downloading models.dev/api.json N times across providers.
            let providerMetaChanged = false;
            if (target === "all") {
              const onlyModels = await entry.runtime!.refresh("models", "manual", getDiscoveryApiKey);
              modelsResult = onlyModels.models;
              if (sharedMetadataResult.updated && typeof entry.runtime!.syncMetadataCache === "function") {
                const synced = await entry.runtime!.syncMetadataCache();
                snapshot = synced.snapshot;
                providerMetaChanged = synced.changed;
              } else {
                snapshot = onlyModels.snapshot;
              }
            } else {
              modelsResult = { attempted: false, updated: false, changed: false };
              if (sharedMetadataResult.updated && typeof entry.runtime!.syncMetadataCache === "function") {
                const synced = await entry.runtime!.syncMetadataCache();
                snapshot = synced.snapshot;
                providerMetaChanged = synced.changed;
              } else {
                snapshot = entry.catalog!.current() ?? await entry.catalog!.load();
              }
            }
            metadataResult = { ...sharedMetadataResult, changed: providerMetaChanged };
          } else {
            const result = await entry.runtime!.refresh(target, "manual", getDiscoveryApiKey);
            modelsResult = result.models;
            metadataResult = result.metadata;
            snapshot = result.snapshot;
            if (wantsMetadata) {
              sharedMetadataResult = result.metadata;
            }
          }

          if (modelsResult.error || metadataResult.error) anyWarning = true;
          const enabledCount = filterEnabledProviderModels(
            snapshot.built.models,
            entry.config.disabledModels,
          ).length;
          const header = targets.length > 1
            ? `CLIProxyAPI provider "${entry.config.providerName}" refresh complete.`
            : "CLIProxyAPI provider refresh complete.";
          summaries.push([
            header,
            refreshPart("CPA models", modelsResult),
            refreshPart("models.dev metadata", metadataResult),
            `Registered: ${enabledCount}/${snapshot.built.stats.total} models enabled, ${snapshot.built.stats.enriched} enriched, ${snapshot.built.stats.unmatched} unmatched.`,
          ].join("\n"));
        }
        ctx.ui.notify(summaries.join("\n\n"), anyWarning ? "warning" : "info");
        return;
      }

      if (subcommand === "aliases") {
        const requested = restTokens[0];
        const targets = requested
          ? availableEntries.filter(
              (entry) => entry.config.providerName.toLowerCase() === requested.toLowerCase(),
            )
          : availableEntries;
        if (targets.length === 0) {
          const names = availableEntries.map((entry) => entry.config.providerName).join(", ");
          ctx.ui.notify(`Unknown CLIProxyAPI provider "${requested}". Configured providers: ${names}`, "warning");
          return;
        }

        let anyUnmatched = false;
        const sections: string[] = [];
        for (const entry of targets) {
          const snapshot = entry.catalog!.current() ?? await entry.catalog!.load();
          const sample = snapshot.built.stats.unmatchedModelIds.slice(0, 30);
          const prefix = targets.length > 1 ? `[${entry.config.providerName}] ` : "";
          if (sample.length === 0) {
            sections.push(`${prefix}All CPA models matched models.dev metadata.`);
          } else {
            anyUnmatched = true;
            sections.push(
              `${prefix}Unmatched CPA models (${snapshot.built.stats.unmatched}):\n${sample.map((id) => `  "${id}": "<models.dev-id>"`).join("\n")}`,
            );
          }
        }
        ctx.ui.notify(sections.join("\n\n"), anyUnmatched ? "warning" : "info");
      }
    },
  });
}
