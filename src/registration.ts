import type { Api, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { cpaRootUrl, geminiBaseUrl, openaiBaseUrl } from "./cpa.ts";
import { hasConfiguredAuthHeader } from "./discovery.ts";
import type { CpaProviderConfig, ProviderApiInterface, ProviderModelConfigLike } from "./types.ts";

export interface ProviderRegistration {
  providerName: string;
  config: ProviderConfig;
}

/**
 * The base URL an `anthropic-messages` model must carry.
 *
 * Pi's Anthropic driver builds its endpoint as `<baseUrl>/v1/messages`, while
 * the provider base URL conventionally ends in `/v1` or `/v1beta`. Reusing it
 * verbatim would request `/v1/v1/messages` and get a 404, so Claude models
 * publish a model-level base URL with one trailing `/v1` or `/v1beta` removed.
 */
export function anthropicBaseUrl(providerBaseUrl: string): string {
  return cpaRootUrl(providerBaseUrl);
}

export { geminiBaseUrl, openaiBaseUrl };

function baseUrlForApi(rawBaseUrl: string, api: Api): string {
  if (api === "anthropic-messages") return anthropicBaseUrl(rawBaseUrl);
  if (api === "google-generative-ai") return geminiBaseUrl(rawBaseUrl);
  return openaiBaseUrl(rawBaseUrl);
}

function defaultProviderApi(apiInterface: ProviderApiInterface = "auto"): Api {
  return apiInterface === "auto" ? "openai-completions" : apiInterface;
}

export function defaultEnvApiKeyPlaceholder(
  providerName: string,
  isolateSecondaryProviders = false,
): string {
  if (!isolateSecondaryProviders || providerName.trim().toLowerCase() === "cpa") {
    return "$CLIPROXYAPI_API_KEY";
  }
  const sanitized = providerName.trim().toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
  return `$CLIPROXYAPI_${sanitized || "PROVIDER"}_API_KEY`;
}

function resolveRegistrationApiKey(
  config: CpaProviderConfig,
  isolateSecondaryProviders: boolean,
): string {
  if (!config.authRequired) return "cliproxyapi-no-auth";
  if (config.apiKey) return config.apiKey;
  if (!config.authHeader && hasConfiguredAuthHeader(config.headers)) {
    return "cliproxyapi-header-auth";
  }
  return defaultEnvApiKeyPlaceholder(config.providerName, isolateSecondaryProviders);
}

export function normalizeProviderModels(
  models: ProviderModelConfigLike[],
  providerBaseUrl?: string,
  apiInterface: ProviderApiInterface = "auto",
): ProviderModelConfigLike[] {
  const providerApi = defaultProviderApi(apiInterface);
  const providerEffectiveBaseUrl = providerBaseUrl ? baseUrlForApi(providerBaseUrl, providerApi) : undefined;

  return models.map((model) => {
    const effectiveApi = model.api ?? providerApi;
    const modelBaseUrl = providerBaseUrl ? baseUrlForApi(providerBaseUrl, effectiveApi) : undefined;
    const needsBaseUrlOverride = modelBaseUrl !== undefined && modelBaseUrl !== providerEffectiveBaseUrl;

    return {
      ...model,
      // Disable Pi's strict all-properties-required JSON schema rewrite across
      // OpenAI, Responses, and Google Generative AI (where strict mode also
      // sets VALIDATED function-calling mode and forces CLIProxyAPI off AICode).
      compat: {
        ...model.compat,
        supportsStrictMode: false,
        // Anthropic Messages models use the same adaptive thinking path pi uses
        // for anthropic/* models, so effort rides on a top-level `output_config`.
        // `supportsMidConvoEffort` is deliberately NOT set because CLIProxyAPI
        // rejects per-message `output_config`.
        ...(effectiveApi === "anthropic-messages"
          ? { forceAdaptiveThinking: true }
          : {}),
      },
      ...(needsBaseUrlOverride
        ? { baseUrl: modelBaseUrl }
        : {}),
    };
  });
}

export function buildProviderRegistration(
  config: CpaProviderConfig,
  models: ProviderModelConfigLike[],
  refreshModels?: (context: RefreshModelsContext) => Promise<ProviderModelConfig[]>,
  options: { isolateSecondaryEnvApiKey?: boolean } = {},
): ProviderRegistration {
  const apiInterface = config.apiInterface ?? "auto";
  const providerApi = defaultProviderApi(apiInterface);
  const providerBaseUrl = baseUrlForApi(config.baseUrl, providerApi);

  return {
    providerName: config.providerName,
    config: {
      name: `CLIProxyAPI (${config.providerName})`,
      baseUrl: providerBaseUrl,
      api: providerApi,
      apiKey: resolveRegistrationApiKey(config, Boolean(options.isolateSecondaryEnvApiKey)),
      authHeader: config.authRequired && config.authHeader,
      // Always publish a concrete headers object (even `{}`) so Pi's shallow
      // `registerProvider` merge clears previously configured headers on reload.
      headers: { ...config.headers },
      models: normalizeProviderModels(models, config.baseUrl, apiInterface),
      refreshModels,
    },
  };
}
