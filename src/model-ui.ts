import { DynamicBorder, getSettingsListTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  Container,
  decodeKittyPrintable,
  Key,
  matchesKey,
  type SelectItem,
  SelectList,
  type SettingItem,
  SettingsList,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ProviderCatalog } from "./catalog.ts";
import {
  CONTEXT_WINDOW_PRESETS,
  DEFAULT_CONFIG,
  globalConfigPath,
  loadModelOverrideLayers,
  MAX_TOKEN_PRESETS,
  readConfigFile,
  saveModelOverride,
  suggestNextProviderName,
  upsertGlobalProviderConfig,
  type ConfigLayer,
} from "./config.ts";
import { filterEnabledProviderModels } from "./provider.ts";
import { normalizeProviderModels } from "./registration.ts";
import {
  PROVIDER_API_INTERFACES,
  type CpaProviderConfig,
  type Gpt56ContextWindowMode,
  type ProviderApiInterface,
  type ProviderModelConfigLike,
  type ProviderModelOverride,
  type ProviderModelOverrideLayer,
} from "./types.ts";

function modelOverride(model: ProviderModelConfigLike, overrides: Record<string, ProviderModelOverride>): ProviderModelOverride {
  return overrides[model.id] ?? {};
}

function valuesFor(presets: readonly number[]): string[] {
  return ["auto", ...presets.map(String)];
}

function effectiveReasoning(model: ProviderModelConfigLike, override: ProviderModelOverrideLayer): boolean {
  return typeof override.reasoning === "boolean" ? override.reasoning : model.reasoning;
}

function effectiveNumber(
  model: ProviderModelConfigLike,
  override: ProviderModelOverrideLayer,
  field: "contextWindow" | "maxTokens",
): number {
  return typeof override[field] === "number" ? override[field] : model[field];
}

function strictModeLabel(model: ProviderModelConfigLike): string {
  const strict = (model.compat as { supportsStrictMode?: boolean } | undefined)?.supportsStrictMode;
  return strict === false ? "disabled" : strict === true ? "enabled" : "auto";
}

function formattedOtherCompat(model: ProviderModelConfigLike): string {
  const entries = Object.entries(model.compat ?? {}).filter(([key]) => key !== "supportsStrictMode");
  return entries.length === 0 ? "none" : entries.map(([key, value]) => `${key}=${String(value)}`).join(", ");
}

function detailItems(model: ProviderModelConfigLike, override: ProviderModelOverrideLayer): SettingItem[] {
  const reasoning = effectiveReasoning(model, override);
  const contextWindow = effectiveNumber(model, override, "contextWindow");
  const maxTokens = effectiveNumber(model, override, "maxTokens");
  return [
    {
      id: "reasoning",
      label: "Reasoning",
      description: `Effective: ${reasoning ? "on" : "off"}. ${override.reasoning === undefined ? "Metadata/capability default." : "User override."}`,
      currentValue: typeof override.reasoning !== "boolean" ? "auto" : override.reasoning ? "on" : "off",
      values: ["auto", "on", "off"],
    },
    {
      id: "contextWindow",
      label: "Context window",
      description: `Effective: ${contextWindow} tokens. ${override.contextWindow === undefined ? "Derived default." : "User override."}`,
      currentValue: typeof override.contextWindow !== "number" ? "auto" : String(override.contextWindow),
      values: valuesFor(CONTEXT_WINDOW_PRESETS),
    },
    {
      id: "maxTokens",
      label: "Max output tokens",
      description: `Effective: ${maxTokens} tokens. ${override.maxTokens === undefined ? "Derived default." : "User override."}`,
      currentValue: typeof override.maxTokens !== "number" ? "auto" : String(override.maxTokens),
      values: valuesFor(MAX_TOKEN_PRESETS),
    },
  ];
}

function details(model: ProviderModelConfigLike, defaultApi: string): string[] {
  return [
    `Name: ${model.name}`,
    `API: ${model.api ?? `${defaultApi} (provider default)`}`,
    `Input: ${model.input.join(", ")}`,
    `Cost: in ${model.cost.input}, out ${model.cost.output}, cache read ${model.cost.cacheRead}, cache write ${model.cost.cacheWrite}`,
    `Thinking map: ${model.thinkingLevelMap ? Object.keys(model.thinkingLevelMap).join(", ") : "none"}`,
    `Other compat: ${formattedOtherCompat(model)}`,
  ];
}

function modelSelectorItems(
  models: ProviderModelConfigLike[],
  overrides: Record<string, ProviderModelOverride>,
  showStrictMode: boolean,
  defaultApiLabel: string,
): SelectItem[] {
  const sorted = [...models].sort((left, right) => left.id.localeCompare(right.id));
  const idWidth = Math.max(...sorted.map((model) => visibleWidth(model.id)));
  const apiWidth = Math.max(...sorted.map((model) => visibleWidth(model.api ?? defaultApiLabel)));
  const modeWidth = Math.max(...sorted.map((model) => visibleWidth(model.reasoning ? "reasoning" : "standard")));
  const strictWidth = showStrictMode
    ? Math.max(...sorted.map((model) => visibleWidth(strictModeLabel(model))))
    : 0;
  const contextWidth = Math.max(...sorted.map((model) => String(model.contextWindow).length));
  const pad = (value: string, width: number) => `${value}${" ".repeat(Math.max(0, width - visibleWidth(value)))}`;

  return sorted.map((model) => {
    const override = modelOverride(model, overrides);
    const overrideLabel = Object.keys(override).length > 0 ? " override" : "";
    const api = model.api ?? defaultApiLabel;
    const mode = model.reasoning ? "reasoning" : "standard";
    const strict = strictModeLabel(model);
    const context = String(model.contextWindow).padStart(contextWidth);
    return {
      value: model.id,
      label: pad(model.id, idWidth),
      description: [
        pad(api, apiWidth),
        pad(mode, modeWidth),
        ...(showStrictMode ? [`${pad(strict, strictWidth)} strict`] : []),
        `${context} ctx${overrideLabel}`,
      ].join("  "),
    };
  });
}

const ADD_PROVIDER_SENTINEL = "__add_new_provider__";

export type ProviderPickerSelection =
  | { type: "provider"; providerName: string }
  | { type: "add" };

export async function selectProviderFromList(
  ctx: ExtensionCommandContext,
  providers: readonly CpaProviderConfig[],
  options: {
    title: string;
    subtitle: string;
    includeAddOption?: boolean;
    modelCounts?: ReadonlyMap<string, { enabled: number; total: number }>;
  },
): Promise<ProviderPickerSelection | undefined> {
  if (ctx.mode !== "tui") return undefined;

  const nameWidth = Math.max(
    4,
    ...providers.map((provider) => visibleWidth(provider.providerName)),
    ...(options.includeAddOption ? [visibleWidth("+ Add new provider")] : []),
  );
  const pad = (value: string, width: number) => `${value}${" ".repeat(Math.max(0, width - visibleWidth(value)))}`;

  const items: SelectItem[] = providers.map((provider) => {
    const iface = provider.apiInterface ?? "auto";
    const counts = options.modelCounts?.get(provider.providerName);
    const countLabel = counts
      ? `${counts.enabled}/${counts.total} enabled`
      : (provider.disabledModels?.length ?? 0) > 0
        ? `${provider.disabledModels!.length} disabled`
        : "all enabled";
    return {
      value: provider.providerName,
      label: pad(provider.providerName, nameWidth),
      description: `${provider.baseUrl}  ${iface}  ${provider.authRequired ? "auth" : "no-auth"}  (${countLabel})`,
    };
  });

  if (options.includeAddOption) {
    const nextName = suggestNextProviderName(providers.map((provider) => provider.providerName));
    items.push({
      value: ADD_PROVIDER_SENTINEL,
      label: pad("+ Add new provider", nameWidth),
      description: `Create an isolated provider configuration (suggested: ${nextName})`,
    });
  }

  const picked = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold(options.title)), 1, 0));
    container.addChild(new Text(theme.fg("muted", options.subtitle), 1, 0));
    const list = new SelectList(items, Math.min(items.length, 12), {
      selectedPrefix: (text) => theme.fg("accent", text),
      selectedText: (text) => theme.fg("accent", text),
      description: (text) => theme.fg("muted", text),
      scrollInfo: (text) => theme.fg("dim", text),
      noMatch: (text) => theme.fg("warning", text),
    });
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);
    container.addChild(list);
    container.addChild(new Text(theme.fg("dim", "j/k or ↑↓ navigate  Enter select  Esc close"), 1, 0));
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    return {
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data) => {
        const ch = decodeKittyPrintable(data) ?? data;
        if (ch === "j") list.handleInput("\x1b[B");
        else if (ch === "k") list.handleInput("\x1b[A");
        else list.handleInput(data);
        tui.requestRender();
      },
    };
  });

  if (!picked) return undefined;
  if (picked === ADD_PROVIDER_SENTINEL) return { type: "add" };
  return { type: "provider", providerName: picked };
}

type ConfigTab = "Connection" | "Models" | "Display";

const CONFIG_TABS: ConfigTab[] = ["Connection", "Models", "Display"];

interface EditableIsolatedSettings {
  apiInterface: ProviderApiInterface;
  gpt56ContextWindow: Gpt56ContextWindowMode;
  modelsDevEnabled: boolean;
  showStrictMode: boolean;
}

export type ProviderConfigAction =
  | "connection"
  | "add"
  | "delete"
  | "provider-models"
  | undefined;

export interface ProviderConfigResult {
  action: ProviderConfigAction;
  savedChanges: boolean;
}

function overrideNote(globalVal: string | boolean, effectiveVal: string | boolean): string {
  return globalVal !== effectiveVal ? ` (active project/env override: ${String(effectiveVal)})` : "";
}

function providerSettingsItems(
  tab: ConfigTab,
  edited: EditableIsolatedSettings,
  connection: CpaProviderConfig,
  allProviderNames: readonly string[],
): SettingItem[] {
  if (tab === "Connection") {
    const effectiveInterface = connection.apiInterface ?? "auto";
    const items: SettingItem[] = [
      {
        id: "connection",
        label: "Endpoint and authentication",
        description: `${connection.providerName}  ${connection.baseUrl}  ${connection.authRequired ? "credentials required" : "no credentials"}`,
        currentValue: "open",
        values: ["open", "edit"],
      },
      {
        id: "apiInterface",
        label: "API interface",
        description: `auto routes Gemini -> /v1beta, Claude -> /v1/messages, Codex/Grok -> /v1/responses; or pin one raw protocol.${overrideNote(edited.apiInterface, effectiveInterface)}`,
        currentValue: edited.apiInterface,
        values: [...PROVIDER_API_INTERFACES],
      },
      {
        id: "addProvider",
        label: "Add new provider",
        description: `Add another isolated provider (suggested: ${suggestNextProviderName(allProviderNames)}).`,
        currentValue: "stay",
        values: ["stay", "add"],
      },
    ];
    if (allProviderNames.length > 1) {
      items.push({
        id: "deleteProvider",
        label: "Delete this provider",
        description: `Remove "${connection.providerName}" from CLIProxyAPI configuration.`,
        currentValue: "keep",
        values: ["keep", "delete"],
      });
    }
    return items;
  }
  if (tab === "Models") {
    const disabledCount = connection.disabledModels?.length ?? 0;
    const effectiveCtx = connection.gpt56ContextWindow ?? "canonical";
    return [
      {
        id: "providerModels",
        label: "Enable / disable models",
        description: `${disabledCount === 0 ? "All upstream models enabled" : `${disabledCount} model(s) disabled`}. Open Vim/regex bulk model selector.`,
        currentValue: "open",
        values: ["open", "manage"],
      },
      {
        id: "gpt56ContextWindow",
        label: "Codex GPT context window",
        description: `canonical advertises 272000 tokens; full uses the models.dev limit (isolated per provider).${overrideNote(edited.gpt56ContextWindow, effectiveCtx)}`,
        currentValue: edited.gpt56ContextWindow,
        values: ["canonical", "full"],
      },
      {
        id: "modelsDevEnabled",
        label: "models.dev enrichment",
        description: `Enrich discovered models with capabilities, limits, and pricing from models.dev.${overrideNote(edited.modelsDevEnabled, connection.modelsDevEnabled)}`,
        currentValue: edited.modelsDevEnabled ? "enabled" : "disabled",
        values: ["enabled", "disabled"],
      },
    ];
  }
  const effectiveStrict = connection.showStrictMode ?? false;
  return [
    {
      id: "showStrictMode",
      label: "Show strict tool schema",
      description: `Show the published strict-schema compatibility value in the model selector.${overrideNote(edited.showStrictMode, effectiveStrict)}`,
      currentValue: edited.showStrictMode ? "enabled" : "disabled",
      values: ["disabled", "enabled"],
    },
  ];
}

function nextTab(tab: ConfigTab, direction: 1 | -1): ConfigTab {
  const index = CONFIG_TABS.indexOf(tab);
  return CONFIG_TABS[(index + direction + CONFIG_TABS.length) % CONFIG_TABS.length] ?? "Connection";
}

export async function openProviderConfig(
  ctx: ExtensionCommandContext,
  connection: CpaProviderConfig,
  allProviderNames: readonly string[] = [connection.providerName],
): Promise<ProviderConfigResult> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/cliproxyapi config requires interactive TUI mode.", "warning");
    return { action: undefined, savedChanges: false };
  }

  let globalLayer: ConfigLayer | undefined;
  try {
    globalLayer = readConfigFile(globalConfigPath(), connection.providerName);
  } catch {
    globalLayer = undefined;
  }

  const initial: EditableIsolatedSettings = {
    apiInterface: globalLayer?.apiInterface ?? DEFAULT_CONFIG.apiInterface ?? "auto",
    gpt56ContextWindow: globalLayer?.gpt56ContextWindow ?? DEFAULT_CONFIG.gpt56ContextWindow ?? "canonical",
    modelsDevEnabled: globalLayer?.modelsDevEnabled ?? DEFAULT_CONFIG.modelsDevEnabled,
    showStrictMode: globalLayer?.showStrictMode ?? DEFAULT_CONFIG.showStrictMode ?? false,
  };
  const edited: EditableIsolatedSettings = { ...initial };

  const action = await ctx.ui.custom<ProviderConfigAction>((tui, theme, _keybindings, done) => {
    let activeTab: ConfigTab = "Connection";
    let list: SettingsList;
    const makeList = () => new SettingsList(
      providerSettingsItems(activeTab, edited, connection, allProviderNames),
      8,
      getSettingsListTheme(),
      (id, value) => {
        if (id === "connection" && value === "edit") {
          done("connection");
          return;
        }
        if (id === "addProvider" && value === "add") {
          done("add");
          return;
        }
        if (id === "deleteProvider" && value === "delete") {
          done("delete");
          return;
        }
        if (id === "providerModels" && value === "manage") {
          done("provider-models");
          return;
        }
        if (id === "apiInterface" && (PROVIDER_API_INTERFACES as readonly string[]).includes(value)) {
          edited.apiInterface = value as ProviderApiInterface;
        }
        if (id === "gpt56ContextWindow" && (value === "canonical" || value === "full")) {
          edited.gpt56ContextWindow = value;
        }
        if (id === "modelsDevEnabled" && (value === "enabled" || value === "disabled")) {
          edited.modelsDevEnabled = value === "enabled";
        }
        if (id === "showStrictMode" && (value === "enabled" || value === "disabled")) {
          edited.showStrictMode = value === "enabled";
        }
        list.updateValue(id, value);
        tui.requestRender();
      },
      () => done(undefined),
      { enableSearch: true },
    );
    list = makeList();
    return {
      render: (width) => {
        const border = theme.fg("border", "─".repeat(Math.max(0, width)));
        const header = `  ${theme.fg("accent", theme.bold(`Provider: ${connection.providerName}`))} ${theme.fg("muted", `(${connection.baseUrl})`)}`;
        const tabs = CONFIG_TABS.map((tab) => tab === activeTab
          ? theme.fg("accent", theme.bold(tab))
          : theme.fg("muted", tab));
        return [
          border,
          header,
          `  ${tabs.join(theme.fg("muted", " / "))}`,
          border,
          ...list.render(width),
          theme.fg("dim", "  Enter/Space changes  Tab switches sections  Esc saves and reloads Pi"),
          border,
        ].map((line) => truncateToWidth(line, width, ""));
      },
      invalidate: () => list.invalidate(),
      handleInput: (data) => {
        if (matchesKey(data, Key.tab)) {
          activeTab = nextTab(activeTab, 1);
          list = makeList();
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.shift("tab"))) {
          activeTab = nextTab(activeTab, -1);
          list = makeList();
          tui.requestRender();
          return;
        }
        list.handleInput(data);
      },
    };
  });

  // Only persist fields the user explicitly toggled so active project/env
  // overrides on untouched fields are never baked into global config.json.
  const patch: ConfigLayer = {
    ...(edited.apiInterface !== initial.apiInterface ? { apiInterface: edited.apiInterface } : {}),
    ...(edited.gpt56ContextWindow !== initial.gpt56ContextWindow
      ? { gpt56ContextWindow: edited.gpt56ContextWindow }
      : {}),
    ...(edited.modelsDevEnabled !== initial.modelsDevEnabled ? { modelsDevEnabled: edited.modelsDevEnabled } : {}),
    ...(edited.showStrictMode !== initial.showStrictMode ? { showStrictMode: edited.showStrictMode } : {}),
  };
  const hasChanges = Object.keys(patch).length > 0;

  if (hasChanges) {
    try {
      const saved = upsertGlobalProviderConfig(connection.providerName, patch);
      if (!action) {
        ctx.ui.notify(`Saved CLIProxyAPI provider "${connection.providerName}" configuration to ${saved.path}. Reloading Pi...`, "info");
        await ctx.reload();
        return { action: undefined, savedChanges: true };
      }
      return { action, savedChanges: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Could not save CLIProxyAPI configuration: ${message}`, "error");
      return { action: undefined, savedChanges: false };
    }
  }

  return { action, savedChanges: false };
}

export async function openModelInspector(
  ctx: ExtensionCommandContext,
  catalog: ProviderCatalog,
  providerConfig: CpaProviderConfig,
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/cliproxyapi models requires interactive TUI mode.", "warning");
    return;
  }

  const snapshot = catalog.current() ?? await catalog.load();
  const apiInterface = providerConfig.apiInterface ?? "auto";
  const defaultApiLabel = apiInterface === "auto" ? "openai-completions" : apiInterface;
  const enabledModels = filterEnabledProviderModels(snapshot.built.models, providerConfig.disabledModels);
  const models = normalizeProviderModels(enabledModels, providerConfig.baseUrl, apiInterface);
  if (models.length === 0) {
    const hint = snapshot.built.models.length > 0
      ? `All models are disabled in provider "${providerConfig.providerName}". Run /cliproxyapi provider ${providerConfig.providerName} to enable models.`
      : `No available models in CLIProxyAPI provider "${providerConfig.providerName}". Run /cliproxyapi refresh models ${providerConfig.providerName} first.`;
    ctx.ui.notify(hint, "warning");
    return;
  }

  const showStrictMode = providerConfig.showStrictMode ?? false;
  const selectedId = await ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold(`CLIProxyAPI models (${providerConfig.providerName})`)), 1, 0));
    container.addChild(new Text(theme.fg("muted", "Select a model to inspect or override bounded limits."), 1, 0));
    const list = new SelectList(
      modelSelectorItems(models, providerConfig.modelOverrides, showStrictMode, defaultApiLabel),
      Math.min(models.length, 12),
      {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
    );
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);
    container.addChild(list);
    container.addChild(new Text(theme.fg("dim", "↑↓ navigate  Enter inspect  Esc close"), 1, 0));
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    return {
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data) => { list.handleInput(data); tui.requestRender(); },
    };
  });
  if (!selectedId) return;

  const model = models.find((candidate) => candidate.id === selectedId);
  if (!model) return;
  const layers = loadModelOverrideLayers(ctx.cwd, providerConfig.providerName);
  const globalOverride = layers.global[model.id] ?? {};
  const original: ProviderModelOverrideLayer = layers.project[model.id] ?? {};
  const edited: ProviderModelOverrideLayer = { ...original };
  const selectAuto = (field: keyof ProviderModelOverrideLayer) => {
    if (globalOverride[field] === undefined) delete edited[field];
    else edited[field] = null;
  };

  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold(`${providerConfig.providerName}/${model.id}`)), 1, 0));
    container.addChild(new Text(theme.fg("accent", `Strict tool schema: ${strictModeLabel(model)}`), 1, 0));
    for (const line of details(model, defaultApiLabel)) container.addChild(new Text(theme.fg("muted", line), 1, 0));

    const onChange = (id: string, value: string) => {
      if (id === "reasoning") {
        if (value === "auto") selectAuto("reasoning");
        else edited.reasoning = value === "on";
      }
      if (id === "contextWindow") {
        if (value === "auto") selectAuto("contextWindow");
        else edited.contextWindow = Number(value);
      }
      if (id === "maxTokens") {
        if (value === "auto") selectAuto("maxTokens");
        else edited.maxTokens = Number(value);
      }
      list.updateValue(id, value);
      tui.requestRender();
    };
    const list = new SettingsList(
      detailItems(model, edited),
      8,
      getSettingsListTheme(),
      onChange,
      () => done(undefined),
      { enableSearch: true },
    );
    container.addChild(list);
    container.addChild(new Text(theme.fg("dim", "Enter/Space changes  Esc saves and reloads Pi"), 1, 0));
    container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
    return {
      render: (width) => container.render(width),
      invalidate: () => { container.invalidate(); list.invalidate(); },
      handleInput: (data) => list.handleInput(data),
    };
  });

  if (JSON.stringify(original) === JSON.stringify(edited)) return;
  try {
    const saved = saveModelOverride(ctx.cwd, model.id, edited, providerConfig.providerName);
    ctx.ui.notify(`Saved overrides for ${providerConfig.providerName}/${model.id} to ${saved.path}. Reloading Pi...`, "info");
    await ctx.reload();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Could not save model overrides: ${message}`, "error");
  }
}
