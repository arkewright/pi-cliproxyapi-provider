import test from "node:test";
import assert from "node:assert/strict";
import { anthropicBaseUrl, buildProviderRegistration, geminiBaseUrl } from "../src/registration.ts";
import type { ProviderModelConfigLike } from "../src/types.ts";

test("uses environment API key placeholder when auth is required", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: true,
    authHeader: true,
    headers: { "User-Agent": "pi" },
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [{
    id: "openai/gpt-test",
    name: "GPT Test",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    compat: { supportsDeveloperRole: true, supportsStrictMode: true },
  }]);

  assert.equal(registration.providerName, "cpa");
  assert.equal(registration.config.apiKey, "$CLIPROXYAPI_API_KEY");
  assert.equal(registration.config.authHeader, true);
  assert.deepEqual(registration.config.models?.[0]?.compat, {
    supportsDeveloperRole: true,
    supportsStrictMode: false,
  });
  assert.equal(registration.config.oauth, undefined);
});

test("disables strict mode without changing an explicit Responses API", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [{
    id: "openai/gpt-responses-test",
    name: "GPT Responses Test",
    reasoning: true,
    api: "openai-responses",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    compat: { supportsStrictMode: true },
  }]);

  assert.deepEqual(registration.config.models?.[0]?.compat, {
    supportsStrictMode: false,
  });
  assert.equal(registration.config.models?.[0]?.api, "openai-responses");
});

function registrationForModels(models: ProviderModelConfigLike[]) {
  return buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, models);
}

function claudeModel(id: string, compat?: ProviderModelConfigLike["compat"]): ProviderModelConfigLike {
  return {
    id,
    name: id,
    reasoning: true,
    api: "anthropic-messages",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 64000,
    ...(compat ? { compat } : {}),
  };
}

test("adds the Anthropic adaptive thinking compat flag to models on the Anthropic Messages API", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-5"),
    claudeModel("0xdev/claude-sonnet-4-6"),
    { ...claudeModel("gemini-3-pro"), api: undefined },
    { ...claudeModel("aliased-model"), api: "anthropic-messages" },
  ]);

  const models = registration.config.models ?? [];
  assert.deepEqual(models[0]?.compat, {
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
  });
  assert.deepEqual(models[1]?.compat, {
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
  });
  assert.deepEqual(models[2]?.compat, { supportsStrictMode: false });
  assert.deepEqual(models[3]?.compat, {
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
  });
  assert.equal(models[0]?.api, "anthropic-messages");
  // CLIProxyAPI rejects the per-message output_config this flag would produce.
  assert.equal((models[0]?.compat as Record<string, unknown>).supportsMidConvoEffort, undefined);
});

test("gives Anthropic Messages models a base URL without the OpenAI-compatible /v1 suffix", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-5"),
    { ...claudeModel("gemini-3-pro"), api: undefined },
    claudeModel("aliased-model"),
  ]);

  // Pi's Anthropic driver appends /v1/messages itself; reusing the provider
  // base URL verbatim would request /v1/v1/messages.
  assert.equal(registration.config.models?.[0]?.baseUrl, "http://localhost:8317");
  assert.equal(registration.config.models?.[1]?.baseUrl, undefined);
  assert.equal(registration.config.models?.[2]?.baseUrl, "http://localhost:8317");
  assert.equal(registration.config.baseUrl, "http://localhost:8317/v1");
});

test("strips exactly one trailing /v1 when deriving the Anthropic base URL", () => {
  assert.equal(anthropicBaseUrl("http://localhost:8317/v1"), "http://localhost:8317");
  assert.equal(anthropicBaseUrl("http://localhost:8317/v1/"), "http://localhost:8317");
  assert.equal(anthropicBaseUrl("https://cpa.example.com/proxy/v1"), "https://cpa.example.com/proxy");
  assert.equal(anthropicBaseUrl("https://cpa.example.com/v1/v1"), "https://cpa.example.com/v1");
  assert.equal(anthropicBaseUrl("https://cpa.example.com"), "https://cpa.example.com");
});

test("preserves a pre-existing per-model compat value on Claude models", () => {
  const registration = registrationForModels([
    claudeModel("claude-opus-4-6", { supportsLongCacheRetention: true, supportsStrictMode: true }),
  ]);

  assert.deepEqual(registration.config.models?.[0]?.compat, {
    supportsLongCacheRetention: true,
    supportsStrictMode: false,
    forceAdaptiveThinking: true,
  });
});

test("uses nonempty placeholder API key for no-auth mode", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, []);

  assert.equal(registration.config.apiKey, "cliproxyapi-no-auth");
  assert.equal(registration.config.authHeader, false);
});

test("forces Authorization header off when auth is disabled", () => {
  const registration = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317/v1",
    authRequired: false,
    authHeader: true,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, []);

  assert.equal(registration.config.apiKey, "cliproxyapi-no-auth");
  assert.equal(registration.config.authHeader, false);
});

test("derives /v1beta model base URL for Gemini models in auto mode while disabling strict tool-schema rewrite", () => {
  const registration = registrationForModels([
    { ...claudeModel("gemini-4-carbon", { thinkingConfig: "level", requiresToolCallId: true } as any), api: "google-generative-ai" },
    { ...claudeModel("gemini-3-pro"), api: "google-generative-ai" },
    claudeModel("claude-opus-5"),
  ]);

  assert.equal(registration.config.api, "openai-completions");
  assert.equal(registration.config.baseUrl, "http://localhost:8317/v1");
  assert.equal(registration.config.models?.[0]?.api, "google-generative-ai");
  assert.equal(registration.config.models?.[0]?.baseUrl, "http://localhost:8317/v1beta");
  assert.deepEqual(registration.config.models?.[0]?.compat, {
    thinkingConfig: "level",
    requiresToolCallId: true,
    supportsStrictMode: false,
  });
  assert.deepEqual(registration.config.models?.[1]?.compat, {
    supportsStrictMode: false,
  });
  assert.equal(registration.config.models?.[2]?.baseUrl, "http://localhost:8317");
});

test("isolates secondary provider env API key placeholders and supports header-only auth", () => {
  const secondary = buildProviderRegistration({
    providerName: "cpb",
    baseUrl: "http://other-host:8317/v1",
    authRequired: true,
    authHeader: true,
    headers: {},
    modelsDevEnabled: false,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [], undefined, { isolateSecondaryEnvApiKey: true });
  assert.equal(secondary.config.apiKey, "$CLIPROXYAPI_CPB_API_KEY");

  const headerOnly = buildProviderRegistration({
    providerName: "cpb",
    baseUrl: "http://other-host:8317/v1beta",
    apiInterface: "google-generative-ai",
    authRequired: true,
    authHeader: false,
    headers: { "X-Goog-Api-Key": "custom-header-key" },
    modelsDevEnabled: false,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [], undefined, { isolateSecondaryEnvApiKey: true });
  assert.equal(headerOnly.config.apiKey, "cliproxyapi-header-auth");
  assert.deepEqual(headerOnly.config.headers, { "X-Goog-Api-Key": "custom-header-key" });
});

test("normalizes bare root baseUrl to /v1 for OpenAI/Responses while keeping root for Anthropic and /v1beta for Gemini", () => {
  const rootOpenAi = buildProviderRegistration({
    providerName: "cpa",
    baseUrl: "http://localhost:8317",
    apiInterface: "openai-responses",
    authRequired: false,
    authHeader: false,
    headers: {},
    modelsDevEnabled: false,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, []);
  assert.equal(rootOpenAi.config.baseUrl, "http://localhost:8317/v1");
});

test("configures provider-level API and base URL when apiInterface is pinned", () => {
  const geminiReg = buildProviderRegistration({
    providerName: "cpb",
    baseUrl: "http://localhost:8317/v1",
    apiInterface: "google-generative-ai",
    authRequired: true,
    authHeader: true,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [{
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: "google-generative-ai",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 32768,
  }]);
  assert.equal(geminiReg.config.api, "google-generative-ai");
  assert.equal(geminiReg.config.baseUrl, "http://localhost:8317/v1beta");
  assert.equal(geminiReg.config.models?.[0]?.baseUrl, undefined);

  const claudeReg = buildProviderRegistration({
    providerName: "cpc",
    baseUrl: "http://localhost:8317/v1",
    apiInterface: "anthropic-messages",
    authRequired: true,
    authHeader: true,
    headers: {},
    modelsDevEnabled: true,
    metadataFallbackProvider: "openrouter",
    modelAliases: {},
    modelOverrides: {},
  }, [claudeModel("claude-opus-5")]);
  assert.equal(claudeReg.config.api, "anthropic-messages");
  assert.equal(claudeReg.config.baseUrl, "http://localhost:8317");
  assert.equal(claudeReg.config.models?.[0]?.baseUrl, undefined);
  assert.equal((claudeReg.config.models?.[0]?.compat as any)?.forceAdaptiveThinking, true);

  assert.equal(geminiBaseUrl("http://localhost:8317/v1"), "http://localhost:8317/v1beta");
  assert.equal(geminiBaseUrl("http://localhost:8317/v1beta/"), "http://localhost:8317/v1beta");
  assert.equal(geminiBaseUrl("https://cpa.example.com/proxy"), "https://cpa.example.com/proxy/v1beta");
});
