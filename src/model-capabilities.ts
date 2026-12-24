import * as piAi from "@earendil-works/pi-ai";
import type { ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
  getModelApiOverride,
  isGeminiModel,
  isGpt53CodexModel,
  isGpt53CodexSparkModel,
  isGpt54OrGpt55Model,
  isGpt6Model,
  isGrokModel,
  isProModel,
} from "./model-api.ts";
import type {
  ModelsDevCatalog,
  ModelsDevMetadata,
  ProviderApiInterface,
  ProviderModelConfigLike,
} from "./types.ts";

function isPiAiAtLeast(minMajor: number, minMinor: number): boolean {
  const raw = typeof piAi.PI_AI_VERSION === "string" ? piAi.PI_AI_VERSION : "";
  const [majorStr, minorStr] = raw.split(".");
  const major = Number.parseInt(majorStr ?? "", 10);
  const minor = Number.parseInt(minorStr ?? "", 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function hostGoogleCatalogModels(): Array<{ thinkingLevelMap?: Record<string, unknown>; compat?: Record<string, unknown> }> | undefined {
  const maybeGetModels = (piAi as unknown as { getModels?: (provider: string) => unknown }).getModels;
  if (typeof maybeGetModels !== "function") return undefined;
  try {
    const models = maybeGetModels("google");
    return Array.isArray(models) ? models : undefined;
  } catch {
    return undefined;
  }
}

function detectHostGoogleXhighSupport(): boolean {
  const models = hostGoogleCatalogModels();
  if (models) {
    return models.some((model) => model?.thinkingLevelMap?.xhigh === "xhigh");
  }
  return isPiAiAtLeast(1, 11);
}

function detectHostGoogleThinkingCompatSupport(): boolean {
  const models = hostGoogleCatalogModels();
  if (models) {
    return models.some((model) => Boolean(model?.compat && "thinkingConfig" in model.compat));
  }
  return isPiAiAtLeast(1, 11);
}

export const HOST_GOOGLE_SUPPORTS_XHIGH = detectHostGoogleXhighSupport();
export const HOST_GOOGLE_SUPPORTS_THINKING_COMPAT = detectHostGoogleThinkingCompatSupport();

export interface ModelCapabilityContext {
  availableModelId: string;
  metadataModelId?: string;
  metadata?: ModelsDevMetadata;
  catalog?: ModelsDevCatalog;
  apiInterface?: ProviderApiInterface;
  googleSupportsXhigh?: boolean;
  googleSupportsThinkingCompat?: boolean;
}

export interface ModelCapabilityOverrides {
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: ProviderModelConfigLike["compat"];
}

interface ModelCapabilityRule {
  matches: (context: ModelCapabilityContext) => boolean;
  overrides: (context: ModelCapabilityContext) => ModelCapabilityOverrides;
}

const GPT_5_6_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * GPT-6 Astra cannot switch reasoning off (its catalog entry lists only
 * low..max plus an `ultra` level pi has no slot for), and it has no `minimal`
 * effort: the lowest it accepts is `low`, so pi's `minimal` maps down to it.
 * Mirrors pi's native `openai-codex/gpt-6-astra` definition.
 */
const GPT_6_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: null,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const GPT_5_X_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: "none",
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
};

const GPT_5_X_PRO_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: null,
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
};

const GPT_5_3_CODEX_SPARK_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
};

const PI_EFFORT_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const GOOGLE_BASE_EFFORT_LEVELS = new Set<ThinkingLevel>(["minimal", "low", "medium", "high"]);
const GEMINI_LEVEL_THINKING_ID = /(?:^|\/)gemini-(?:[4-9]|\d{2}|helium|3(?:\.\d+)?-(?:pro|flash))(?:-|$)/i;
const GEMINI_MINIMAL_LEVEL_ID = /(?:^|\/)gemini-(?:helium|3(?:\.[0-6])?-flash)(?:-|$)/i;
const GEMINI_NON_REASONING_ID = /(?:-image(?:-|$)|nano-banana|nothink)/i;
const GEMINI_REASONING_ID = /(?:^|\/)gemini-(?:2\.5|[3-9]|\d{2}|helium)(?:-|$)/i;

function includesModelFamily(context: ModelCapabilityContext, family: string): boolean {
  return [context.availableModelId, context.metadataModelId]
    .filter((id): id is string => id !== undefined)
    .some((id) => id.includes(family));
}

function matchesAnyId(context: ModelCapabilityContext, pattern: RegExp): boolean {
  return [context.availableModelId, context.metadataModelId]
    .filter((id): id is string => id !== undefined)
    .some((id) => pattern.test(id));
}

function reasoningMetadata(context: ModelCapabilityContext): ModelsDevMetadata | undefined {
  const metadata = context.metadata;
  if (!metadata) return undefined;
  const canonicalId = metadata.canonical_model_id;
  return (canonicalId ? context.catalog?.[canonicalId] : undefined) ?? metadata;
}

function hasEffortReasoningOption(metadata: ModelsDevMetadata | undefined): boolean {
  return Array.isArray(metadata?.reasoning_options)
    && metadata.reasoning_options.some((option) => option?.type === "effort" && Array.isArray(option.values));
}

function thinkingLevelMapFromReasoningOptions(metadata: ModelsDevMetadata | undefined): ThinkingLevelMap | undefined {
  const options = metadata?.reasoning_options;
  if (!Array.isArray(options)) return undefined;
  const effort = options.find((option) => option?.type === "effort" && Array.isArray(option.values));
  if (!effort?.values) return undefined;
  const accepted = new Set(effort.values);
  const map: ThinkingLevelMap = {};
  for (const level of PI_EFFORT_LEVELS) map[level] = accepted.has(level) ? level : null;
  if (accepted.has("none")) map.off = "none";
  else if (options.every((option) => option?.type === "effort")) map.off = null;
  return map;
}

function googleThinkingLevelMapFromReasoningOptions(
  metadata: ModelsDevMetadata | undefined,
  supportsXhigh: boolean,
  forceDisableOff: boolean,
): ThinkingLevelMap | undefined {
  const options = metadata?.reasoning_options;
  if (!Array.isArray(options)) return undefined;
  const effort = options.find((option) => option?.type === "effort" && Array.isArray(option.values));
  if (!effort?.values) return undefined;
  const accepted = new Set(effort.values);
  const map: ThinkingLevelMap = {};
  for (const level of PI_EFFORT_LEVELS) {
    const driverSupportsLevel = GOOGLE_BASE_EFFORT_LEVELS.has(level) || (supportsXhigh && level === "xhigh");
    map[level] = driverSupportsLevel && accepted.has(level) ? level : null;
  }
  if (forceDisableOff || (!accepted.has("none") && options.every((option) => option?.type === "effort"))) {
    map.off = null;
  }
  return map;
}

function fallbackGoogleLevelThinkingMap(context: ModelCapabilityContext): ThinkingLevelMap {
  const allowsMinimal = matchesAnyId(context, GEMINI_MINIMAL_LEVEL_ID);
  return {
    off: null,
    minimal: allowsMinimal ? "minimal" : null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  };
}

function effectiveApi(context: ModelCapabilityContext): ProviderModelConfigLike["api"] {
  return getModelApiOverride(context, context.apiInterface) ?? "openai-completions";
}

const MODEL_CAPABILITY_RULES: readonly ModelCapabilityRule[] = [
  {
    matches: (context) => effectiveApi(context) !== "google-generative-ai" && includesModelFamily(context, "gpt-5.6"),
    overrides: () => ({
      reasoning: true,
      thinkingLevelMap: GPT_5_6_THINKING_LEVEL_MAP,
    }),
  },
  {
    matches: (context) => effectiveApi(context) !== "google-generative-ai" && isGpt6Model(context),
    overrides: () => ({
      reasoning: true,
      thinkingLevelMap: GPT_6_THINKING_LEVEL_MAP,
    }),
  },
  {
    matches: (context) =>
      effectiveApi(context) !== "google-generative-ai"
      && (isGpt53CodexModel(context) || isGpt54OrGpt55Model(context)),
    overrides: () => ({
      reasoning: true,
      thinkingLevelMap: GPT_5_X_THINKING_LEVEL_MAP,
    }),
  },
  {
    matches: (context) => effectiveApi(context) !== "google-generative-ai" && isGpt53CodexSparkModel(context),
    overrides: () => ({
      thinkingLevelMap: GPT_5_3_CODEX_SPARK_THINKING_LEVEL_MAP,
    }),
  },
  {
    matches: (context) =>
      effectiveApi(context) !== "google-generative-ai"
      && isGpt54OrGpt55Model(context)
      && isProModel(context),
    overrides: () => ({
      thinkingLevelMap: GPT_5_X_PRO_THINKING_LEVEL_MAP,
    }),
  },
  {
    matches: (context) => effectiveApi(context) === "anthropic-messages",
    overrides: (context) => {
      const thinkingLevelMap = thinkingLevelMapFromReasoningOptions(reasoningMetadata(context));
      return thinkingLevelMap ? { thinkingLevelMap } : {};
    },
  },
  {
    matches: (context) => effectiveApi(context) === "openai-responses" && isGrokModel(context),
    overrides: (context) => {
      const thinkingLevelMap = thinkingLevelMapFromReasoningOptions(reasoningMetadata(context));
      return thinkingLevelMap ? { thinkingLevelMap } : {};
    },
  },
  {
    matches: (context) => effectiveApi(context) === "google-generative-ai",
    overrides: (context) => {
      const meta = reasoningMetadata(context);
      const supportsXhigh = context.googleSupportsXhigh ?? HOST_GOOGLE_SUPPORTS_XHIGH;
      const supportsThinkingCompat = context.googleSupportsThinkingCompat ?? HOST_GOOGLE_SUPPORTS_THINKING_COMPAT;
      const isLevelThinkingModel =
        hasEffortReasoningOption(meta)
        || (isGeminiModel(context) && matchesAnyId(context, GEMINI_LEVEL_THINKING_ID) && !matchesAnyId(context, GEMINI_NON_REASONING_ID));
      const thinkingLevelMap =
        googleThinkingLevelMapFromReasoningOptions(meta, supportsXhigh, isLevelThinkingModel)
        ?? (isLevelThinkingModel ? fallbackGoogleLevelThinkingMap(context) : undefined);
      const usesLevelConfig = supportsThinkingCompat && isLevelThinkingModel;
      const inferredReasoning = meta?.reasoning === undefined
        && isGeminiModel(context)
        && matchesAnyId(context, GEMINI_REASONING_ID)
        && !matchesAnyId(context, GEMINI_NON_REASONING_ID)
        ? true
        : undefined;
      return {
        ...(inferredReasoning !== undefined ? { reasoning: inferredReasoning } : {}),
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        ...(usesLevelConfig
          ? {
              compat: {
                thinkingConfig: "level",
                requiresToolCallId: true,
              } as ProviderModelConfigLike["compat"],
            }
          : {}),
      };
    },
  },
];

export function getModelCapabilityOverrides(context: ModelCapabilityContext): ModelCapabilityOverrides {
  const resolved: ModelCapabilityOverrides = {};

  for (const rule of MODEL_CAPABILITY_RULES) {
    if (!rule.matches(context)) continue;
    const overrides = rule.overrides(context);
    if (overrides.reasoning !== undefined) resolved.reasoning = overrides.reasoning;
    if (overrides.thinkingLevelMap) resolved.thinkingLevelMap = { ...overrides.thinkingLevelMap };
    if (overrides.compat) resolved.compat = { ...resolved.compat, ...overrides.compat };
  }

  return resolved;
}
