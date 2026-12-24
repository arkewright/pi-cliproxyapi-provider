import { withNetworkTimeout } from "./network.ts";
import type { ProviderApiInterface } from "./types.ts";

export interface CpaModel {
  id: string;
  object?: string;
  owned_by?: string;
  created?: number;
}

export interface CpaModelsResponse {
  object?: string;
  data?: unknown[];
  models?: unknown[];
}

export function cpaRootUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "").replace(/\/(?:v1|v1beta)$/u, "");
}

export function geminiBaseUrl(baseUrl: string): string {
  return `${cpaRootUrl(baseUrl)}/v1beta`;
}

export function openaiBaseUrl(baseUrl: string): string {
  return `${cpaRootUrl(baseUrl)}/v1`;
}

export function modelsEndpoint(baseUrl: string, apiInterface: ProviderApiInterface = "auto"): string {
  if (apiInterface === "google-generative-ai") return `${geminiBaseUrl(baseUrl)}/models`;
  return `${openaiBaseUrl(baseUrl)}/models`;
}

function stripGeminiModelsPrefix(name: string): string {
  return name.startsWith("models/") ? name.slice("models/".length) : name;
}

function supportsGeminiGeneration(record: Record<string, unknown>): boolean {
  const methods = record.supportedGenerationMethods;
  if (!Array.isArray(methods) || methods.length === 0) return true;
  return methods.some((method) => typeof method === "string" && method.includes("generateContent"));
}

function parseCpaModelEntries(entries: unknown[]): CpaModel[] {
  const models: CpaModel[] = entries.flatMap((entry): CpaModel[] => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.id === "string" && record.id.trim() !== "") {
      return [{
        id: record.id,
        object: typeof record.object === "string" ? record.object : undefined,
        owned_by: typeof record.owned_by === "string" ? record.owned_by : undefined,
        created: typeof record.created === "number" ? record.created : undefined,
      }];
    }
    if (typeof record.name === "string" && record.name.trim() !== "" && supportsGeminiGeneration(record)) {
      const id = stripGeminiModelsPrefix(record.name.trim());
      if (!id) return [];
      return [{
        id,
        object: "model",
        owned_by: typeof record.owned_by === "string" ? record.owned_by : "google",
      }];
    }
    return [];
  });

  const unique = new Map<string, CpaModel>();
  for (const model of models) unique.set(model.id, model);
  return [...unique.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function parseCpaModelsCache(payload: unknown): CpaModel[] {
  if (!Array.isArray(payload)) throw new Error("CPA model snapshot must be an array");
  const models = parseCpaModelEntries(payload);
  if (models.length !== payload.length) throw new Error("CPA model snapshot contains invalid entries");
  return models;
}

export function parseCpaModelsResponse(payload: unknown): CpaModel[] {
  const response = payload as CpaModelsResponse;
  if (!response || typeof response !== "object") {
    throw new Error("CPA /v1/models response must contain a data array");
  }
  if (Array.isArray(response.data)) {
    return parseCpaModelEntries(response.data);
  }
  if (Array.isArray(response.models)) {
    return parseCpaModelEntries(response.models);
  }
  throw new Error("CPA /v1/models response must contain a data array");
}

export async function fetchCpaModels(
  baseUrl: string,
  headers: Record<string, string> = {},
  timeoutMs?: number,
  signal?: AbortSignal,
  apiInterface: ProviderApiInterface = "auto",
): Promise<CpaModel[]> {
  return withNetworkTimeout(async (reqSignal) => {
    const response = await fetch(modelsEndpoint(baseUrl, apiInterface), {
      headers: { Accept: "application/json", ...headers },
      signal: reqSignal,
    });
    if (!response.ok) {
      throw new Error(`CPA model discovery failed: HTTP ${response.status} ${response.statusText}`);
    }
    return parseCpaModelsResponse(await response.json());
  }, timeoutMs, "CPA model discovery", signal);
}
