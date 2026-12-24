import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ProviderNameMatcher = string | Iterable<string> | (() => Iterable<string>);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesProviderName(candidate: string, matcher: ProviderNameMatcher): boolean {
  const normalizedCandidate = candidate.trim().toLowerCase();
  if (typeof matcher === "string") {
    return normalizedCandidate === matcher.trim().toLowerCase();
  }
  const names = typeof matcher === "function" ? matcher() : matcher;
  for (const name of names) {
    if (normalizedCandidate === name.trim().toLowerCase()) return true;
  }
  return false;
}

function isResponsesModel(
  model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "api"> | null | undefined,
  providerNames: ProviderNameMatcher,
): boolean {
  return Boolean(
    model
    && matchesProviderName(model.provider, providerNames)
    && model.api.toLowerCase().includes("responses"),
  );
}

/**
 * Match the Codex-compatible Responses wire contract used by
 * pi-codex-conversion: function tools explicitly publish `strict: null`.
 * Generic OpenAI Responses omits the field when strict mode is unsupported,
 * which does not preserve optional argument behavior for Codex-like models.
 */
export function rewriteCodexCompatibleToolPayload(
  payload: unknown,
  model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "api"> | null | undefined,
  providerNames: ProviderNameMatcher,
): unknown | undefined {
  if (!isResponsesModel(model, providerNames) || !isRecord(payload) || !Array.isArray(payload.tools)) {
    return undefined;
  }

  let changed = false;
  const tools = payload.tools.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function" || tool.strict === null) return tool;
    changed = true;
    return { ...tool, strict: null };
  });

  return changed ? { ...payload, tools } : undefined;
}

export function registerCodexCompatiblePayloadAdapter(
  pi: ExtensionAPI,
  providerNames: ProviderNameMatcher,
): void {
  pi.on("before_provider_request", (event, ctx) =>
    rewriteCodexCompatibleToolPayload(event.payload, ctx.model, providerNames));
}
