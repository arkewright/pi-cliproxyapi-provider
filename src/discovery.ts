import { join } from "node:path";
import { cacheDir, providerCacheKey } from "./config.ts";
import type { CpaProviderConfig } from "./types.ts";

export function cpaModelsCachePath(config: CpaProviderConfig): string {
  return join(cacheDir(), providerCacheKey(config), "cpa-models.json");
}

export function modelsDevCachePath(): string {
  // Keep provider-catalog metadata separate from the former lab-level
  // models.json cache, which omitted provider pricing.
  return join(cacheDir(), "models-dev-api.json");
}

function hasHeaderIgnoreCase(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

export function hasConfiguredAuthHeader(headers: Record<string, string>): boolean {
  return (
    hasHeaderIgnoreCase(headers, "authorization")
    || hasHeaderIgnoreCase(headers, "x-api-key")
    || hasHeaderIgnoreCase(headers, "x-goog-api-key")
  );
}

export function discoveryHeaders(config: CpaProviderConfig, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { ...config.headers };
  const apiInterface = config.apiInterface ?? "auto";
  // Do NOT send `anthropic-version` on GET /v1/models: CLIProxyAPI treats
  // `Anthropic-Version` as a Claude Code model-list request and cloaks every
  // non-`claude-` model ID into `claude-fable-5-dd-<reversed>`.
  if (config.authHeader && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else if (config.authRequired && apiKey && !hasConfiguredAuthHeader(headers)) {
    if (apiInterface === "anthropic-messages") {
      headers["x-api-key"] = apiKey;
    } else if (apiInterface === "google-generative-ai") {
      headers["x-goog-api-key"] = apiKey;
    }
  }
  return headers;
}
