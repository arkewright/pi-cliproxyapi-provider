import type { ProviderApiInterface, ProviderModelConfigLike } from "./types.ts";

export interface ModelApiContext {
  availableModelId: string;
  metadataModelId?: string;
}

const GPT_5_3_CODEX_MODEL = /^gpt-5\.3-codex(?:-|$)/i;
const GPT_5_3_CODEX_SPARK_MODEL = /^gpt-5\.3-codex-spark$/i;
const GPT_5_4_PLUS_MODEL = /^gpt-5\.[4-9](?:\.\d+)?(?:-|$)/i;
const GPT_5_4_MODEL = /^gpt-5\.4$/i;
const GPT_5_4_OR_GPT_5_5_MODEL = /^gpt-5\.[45](?:-|$)/i;
const GPT_5_5_MODEL = /^gpt-5\.5$/i;
const PRO_MODEL = /-pro$/i;
const GPT_5_6_CYBER_MODEL = /^gpt-5\.6-cyber$/i;
const GPT_5_6_MODEL = /^gpt-5\.6(?:-|$)/i;
const GPT_6_1_MODEL = /^gpt-6\.1(?:-|$)/i;
const GPT_6_MODEL = /^gpt-6(?:\.\d+)?(?:-|$)/i;
const CLAUDE_MODEL = /^claude(?:-|$)/i;
const GEMINI_MODEL = /^gemini(?:-|$)/i;
const GROK_MODEL = /^grok(?:-|$)/i;

/**
 * Pi's conservative context windows for the Codex Responses families, taken
 * from its native `openai` and `openai-codex` catalogs. models.dev advertises
 * up to 1050000 for most of them, but a CLIProxyAPI route only allows that
 * when its `max-context-length` override is set, so the
 * `gpt56ContextWindow` setting must opt in explicitly.
 */
const CODEX_CONTEXT_WINDOWS: ReadonlyArray<{ pattern: RegExp; contextWindow: number }> = [
  { pattern: GPT_5_3_CODEX_SPARK_MODEL, contextWindow: 128000 },
  { pattern: GPT_5_4_MODEL, contextWindow: 272000 },
  { pattern: GPT_5_5_MODEL, contextWindow: 272000 },
  { pattern: GPT_5_6_CYBER_MODEL, contextWindow: 400000 },
  { pattern: GPT_5_6_MODEL, contextWindow: 272000 },
  { pattern: GPT_6_1_MODEL, contextWindow: 500000 },
  { pattern: GPT_6_MODEL, contextWindow: 272000 },
];

function modelName(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1);
}

function matchesModelId(context: ModelApiContext, pattern: RegExp): boolean {
  const ids = [context.availableModelId, context.metadataModelId].filter((id): id is string => id !== undefined);
  return ids.some((id) => pattern.test(modelName(id)));
}

export function isGpt53CodexModel(context: ModelApiContext): boolean {
  return matchesModelId(context, GPT_5_3_CODEX_MODEL);
}

export function isGpt53CodexSparkModel(context: ModelApiContext): boolean {
  return matchesModelId(context, GPT_5_3_CODEX_SPARK_MODEL);
}

export function isGpt54OrGpt55Model(context: ModelApiContext): boolean {
  return matchesModelId(context, GPT_5_4_OR_GPT_5_5_MODEL);
}

export function isProModel(context: ModelApiContext): boolean {
  return matchesModelId(context, PRO_MODEL);
}

export function isGpt56Model(context: ModelApiContext): boolean {
  return matchesModelId(context, GPT_5_6_MODEL);
}

/** GPT-6 family (`gpt-6-astra`, and any `gpt-6.x-*` successor). */
export function isGpt6Model(context: ModelApiContext): boolean {
  return matchesModelId(context, GPT_6_MODEL);
}

/**
 * The Codex Responses family: every GPT model CLIProxyAPI serves from a Codex
 * OAuth credential rather than a plain OpenAI API key. They share the same
 * Responses-only upstream and the same usage shape. The Codex-served base
 * models use a conservative 272000 context window unless the CPA route is
 * known to allow more.
 */
export function isCodexResponsesModel(context: ModelApiContext): boolean {
  return isGpt53CodexModel(context)
    || matchesModelId(context, GPT_5_4_PLUS_MODEL)
    || isGpt6Model(context);
}

export function codexContextWindow(context: ModelApiContext): number | undefined {
  for (const id of [context.availableModelId, context.metadataModelId]) {
    if (id === undefined) continue;
    const name = modelName(id);
    const entry = CODEX_CONTEXT_WINDOWS.find((candidate) => candidate.pattern.test(name));
    if (entry !== undefined) return entry.contextWindow;
  }
  return undefined;
}

export function isClaudeModel(context: ModelApiContext): boolean {
  return matchesModelId(context, CLAUDE_MODEL);
}

export function isGeminiModel(context: ModelApiContext): boolean {
  return matchesModelId(context, GEMINI_MODEL);
}

export function isGrokModel(context: ModelApiContext): boolean {
  return matchesModelId(context, GROK_MODEL);
}

/**
 * Select a model-level API for a provider catalog.
 *
 * When `apiInterface` is pinned (anything other than `"auto"`), every model in
 * that provider uses the pinned API interface directly.
 *
 * In `"auto"` mode:
 * - Codex GPT models (`gpt-5.3-codex`, `gpt-5.4`+, `gpt-6*`) and Grok models
 *   (`grok-*`) use `openai-responses`.
 * - Claude models (`claude-*`) use `anthropic-messages` (`/v1/messages`).
 * - Gemini models (`gemini-*`) use `google-generative-ai` (`/v1beta`).
 * - Remaining models use the provider default (`openai-completions`).
 */
export function getModelApiOverride(
  context: ModelApiContext,
  apiInterface: ProviderApiInterface = "auto",
): ProviderModelConfigLike["api"] | undefined {
  if (apiInterface !== "auto") return apiInterface;
  if (isCodexResponsesModel(context) || isGrokModel(context)) return "openai-responses";
  if (isClaudeModel(context)) return "anthropic-messages";
  if (isGeminiModel(context)) return "google-generative-ai";
  return undefined;
}
