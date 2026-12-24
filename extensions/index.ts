import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerCodexCompatiblePayloadAdapter } from "../src/codex-compat.ts";
import { registerCliproxyapiCommand } from "../src/commands.ts";
import { DEFAULT_CONFIG, loadProvidersConfig } from "../src/config.ts";
import { registerGatewayTelemetry } from "../src/gateway-telemetry.ts";
import { buildUnavailableProviderModels } from "../src/provider.ts";
import { buildProviderRegistration } from "../src/registration.ts";
import { ProviderManager } from "../src/runtime.ts";
import type { CpaProviderConfig } from "../src/types.ts";

const extensionDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = dirname(extensionDir);
const bundledModelsDevPath = join(packageRoot, "data", "models-dev-fallback.json");

export default async function (pi: ExtensionAPI) {
  const manager = new ProviderManager({ pi, bundledModelsDevPath });
  let configs: CpaProviderConfig[] = [DEFAULT_CONFIG];
  let configLoadFailed = false;
  let fallbackRegisteredName: string | undefined;
  try {
    const cwd = process.cwd();
    configs = loadProvidersConfig(cwd);
  } catch (error) {
    configLoadFailed = true;
    fallbackRegisteredName = DEFAULT_CONFIG.providerName;
    const maybeUnregister = (pi as unknown as { unregisterProvider?: (name: string) => void }).unregisterProvider;
    maybeUnregister?.call(pi, DEFAULT_CONFIG.providerName);
    pi.registerProvider(
      DEFAULT_CONFIG.providerName,
      buildProviderRegistration(DEFAULT_CONFIG, buildUnavailableProviderModels()).config,
    );
    console.warn(
      `[pi-cliproxyapi-provider] registered placeholder provider after startup failure: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!configLoadFailed) {
    await manager.startAll(configs);
  }

  pi.on("session_shutdown", () => {
    manager.unregisterAll();
    if (fallbackRegisteredName) {
      const maybeUnregister = (pi as unknown as { unregisterProvider?: (name: string) => void }).unregisterProvider;
      maybeUnregister?.call(pi, fallbackRegisteredName);
    }
  });

  registerCodexCompatiblePayloadAdapter(pi, () => {
    const names = manager.providerNames();
    return names.length > 0 ? names : [DEFAULT_CONFIG.providerName];
  });
  registerCliproxyapiCommand(pi, manager);
  registerGatewayTelemetry(pi as never);
}

export { registerGatewayTelemetry } from "../src/gateway-telemetry.ts";
