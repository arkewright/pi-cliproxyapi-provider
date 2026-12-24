import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import extension from "../extensions/index.ts";
import { cliproxyapiArgumentCompletions, runConfig } from "../src/commands.ts";
import {
  deleteGlobalProviderConfig,
  loadProvidersConfig,
  saveModelOverride,
  saveProviderDisabledModels,
  suggestNextProviderName,
  upsertGlobalProviderConfig,
} from "../src/config.ts";

async function withIsolatedHome<T>(fn: (home: string, cwd: string, agentDir: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "pi-cpa-multi-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const agentDir = join(home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const oldHome = process.env.HOME;
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldCwd = process.cwd();
  const savedCpaEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.startsWith("CLIPROXYAPI_")),
  );
  for (const key of Object.keys(savedCpaEnv)) delete process.env[key];

  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.chdir(cwd);
  try {
    return await fn(home, cwd, agentDir);
  } finally {
    process.chdir(oldCwd);
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("CLIPROXYAPI_")) delete process.env[key];
    }
    Object.assign(process.env, savedCpaEnv);
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(root, { recursive: true, force: true });
  }
}

test("suggestNextProviderName proposes cpa, cpb, cpc in sequence", () => {
  assert.equal(suggestNextProviderName([]), "cpa");
  assert.equal(suggestNextProviderName(["cpa"]), "cpb");
  assert.equal(suggestNextProviderName(["cpa", "cpb"]), "cpc");
  assert.equal(suggestNextProviderName(["cpa", "cpc"]), "cpb");
});

test("isolates multi-provider configurations (cpa, cpb, cpc), migrates legacy config, and scopes project overrides", async () => {
  await withIsolatedHome(async (_home, cwd, agentDir) => {
    const configPath = join(agentDir, "pi-cliproxyapi-provider", "config.json");
    await mkdir(join(agentDir, "pi-cliproxyapi-provider"), { recursive: true });

    // Start with a legacy single-provider config.json
    await writeFile(configPath, JSON.stringify({
      providerName: "cpa",
      baseUrl: "http://localhost:8317/v1",
      authRequired: true,
      authHeader: true,
      gpt56ContextWindow: "canonical",
      showStrictMode: false,
    }));

    // Add cpb (Gemini raw interface) and cpc (Claude raw interface)
    upsertGlobalProviderConfig("cpb", {
      baseUrl: "http://gemini-host:8317/v1beta",
      apiInterface: "google-generative-ai",
      authRequired: true,
      authHeader: false,
      gpt56ContextWindow: "full",
      showStrictMode: true,
      disabledModels: ["gemini-4-carbon-low"],
    }, { forceMultiFormat: true });

    upsertGlobalProviderConfig("cpc", {
      baseUrl: "http://claude-host:8317",
      apiInterface: "anthropic-messages",
      authRequired: false,
      authHeader: false,
    }, { forceMultiFormat: true });

    // Save an isolated project override on cpb only
    saveModelOverride(cwd, "gemini-4-carbon", { maxTokens: 65536 }, "cpb");

    const providers = loadProvidersConfig(cwd, {}, agentDir);
    assert.deepEqual(providers.map((p) => p.providerName), ["cpa", "cpb", "cpc"]);

    const [cpa, cpb, cpc] = providers;
    assert.equal(cpa.baseUrl, "http://localhost:8317/v1");
    assert.equal(cpa.apiInterface, "auto");
    assert.equal(cpa.gpt56ContextWindow, "canonical");
    assert.equal(cpa.showStrictMode, false);
    assert.deepEqual(cpa.disabledModels, []);
    assert.deepEqual(cpa.modelOverrides, {});

    assert.equal(cpb.baseUrl, "http://gemini-host:8317/v1beta");
    assert.equal(cpb.apiInterface, "google-generative-ai");
    assert.equal(cpb.authRequired, true);
    assert.equal(cpb.authHeader, false);
    assert.equal(cpb.gpt56ContextWindow, "full");
    assert.equal(cpb.showStrictMode, true);
    assert.deepEqual(cpb.disabledModels, ["gemini-4-carbon-low"]);
    assert.deepEqual(cpb.modelOverrides, { "gemini-4-carbon": { maxTokens: 65536 } });

    assert.equal(cpc.baseUrl, "http://claude-host:8317");
    assert.equal(cpc.apiInterface, "anthropic-messages");
    assert.equal(cpc.authRequired, false);
    assert.equal(cpc.authHeader, false);

    // Delete cpb -> cpa and cpc remain intact
    const del = deleteGlobalProviderConfig("cpb", configPath);
    assert.equal(del.deleted, true);
    assert.deepEqual(del.remaining, ["cpa", "cpc"]);
    assert.deepEqual(loadProvidersConfig(cwd, {}, agentDir).map((p) => p.providerName), ["cpa", "cpc"]);
  });
});

test("runConfig addNew creates a second provider without overwriting existing cpa config", async () => {
  await withIsolatedHome(async (_home, cwd, agentDir) => {
    const configDir = join(agentDir, "pi-cliproxyapi-provider");
    const configPath = join(configDir, "config.json");
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      providerName: "cpa",
      baseUrl: "http://cpa.example/v1",
      authRequired: true,
      authHeader: true,
    }));

    let reloads = 0;
    await runConfig(
      {
        cwd,
        hasUI: true,
        ui: {
          input: async (title: string) => title.startsWith("Provider name") ? "" : "http://cpb.example/v1beta",
          select: async (title: string) => title.startsWith("API interface") ? "google-generative-ai" : "yes",
          confirm: async () => true,
          notify: () => {},
        },
        reload: async () => { reloads += 1; },
      } as any,
      { addNew: true },
    );

    assert.equal(reloads, 1);
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    assert.ok(parsed.providers.cpa);
    assert.ok(parsed.providers.cpb);
    assert.equal(parsed.providers.cpa.baseUrl, "http://cpa.example/v1");
    assert.equal(parsed.providers.cpb.baseUrl, "http://cpb.example/v1beta");
    assert.equal(parsed.providers.cpb.apiInterface, "google-generative-ai");
  });
});

test("denylist disabledModels keeps newly discovered upstream models enabled by default and allows 0 enabled models", async () => {
  const oldFetch = globalThis.fetch;
  try {
    await withIsolatedHome(async (_home, cwd, agentDir) => {
      upsertGlobalProviderConfig("cpa", {
        baseUrl: "http://cpa.test/v1",
        apiInterface: "openai-responses",
        authRequired: false,
        authHeader: false,
        disabledModels: ["gpt-5.6-low"],
      });
      upsertGlobalProviderConfig("cpb", {
        baseUrl: "http://cpb.test/v1",
        apiInterface: "google-generative-ai",
        authRequired: true,
        authHeader: false,
        disabledModels: ["gemini-4-carbon"],
      }, { forceMultiFormat: true });

      let upstreamCpaModels = [{ id: "gpt-5.6-sol" }, { id: "gpt-5.6-low" }];
      const seenRequests: Array<{ url: string; googKey: string | null }> = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const headers = new Headers(init?.headers);
        seenRequests.push({ url: u, googKey: headers.get("x-goog-api-key") });
        if (u === "http://cpa.test/v1/models") {
          return new Response(JSON.stringify({ data: upstreamCpaModels }), { status: 200 });
        }
        if (u === "http://cpb.test/v1beta/models") {
          return new Response(JSON.stringify({
            models: [{ name: "models/gemini-4-carbon" }],
          }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const registered = new Map<string, any>();
      let command: any;
      await extension({
        registerCommand: (_name: string, def: any) => { command = def; },
        registerProvider: (name: string, cfg: any) => { registered.set(name, cfg); },
        on: () => {},
      } as any);

      assert.deepEqual([...registered.keys()], ["cpa", "cpb"]);
      assert.equal(registered.get("cpa").api, "openai-responses");
      assert.equal(registered.get("cpb").api, "google-generative-ai");
      assert.equal(registered.get("cpb").baseUrl, "http://cpb.test/v1beta");

      // Refresh cpa -> gpt-5.6-low is filtered out; gpt-5.6-sol is enabled
      const firstCpa = await registered.get("cpa").refreshModels({
        allowNetwork: true,
        signal: new AbortController().signal,
        publish: async () => true,
      });
      assert.deepEqual(firstCpa.map((m: any) => m.id), ["gpt-5.6-sol"]);

      // Upstream adds a brand-new model -> defaults to ENABLED (denylist behavior)
      upstreamCpaModels = [{ id: "gpt-5.6-sol" }, { id: "gpt-5.6-low" }, { id: "gpt-6-astra" }];
      const secondCpa = await registered.get("cpa").refreshModels({
        allowNetwork: true,
        force: true,
        signal: new AbortController().signal,
        publish: async () => true,
      });
      assert.deepEqual(secondCpa.map((m: any) => m.id), ["gpt-5.6-sol", "gpt-6-astra"]);

      // Refresh cpb (where ALL discovered models are disabled) -> returns [] rather than "login-required"
      const cpbModels = await registered.get("cpb").refreshModels({
        allowNetwork: true,
        credential: { type: "api_key", key: "gemini-secret" },
        signal: new AbortController().signal,
        publish: async () => true,
      });
      assert.deepEqual(cpbModels, []);
      assert.equal(
        seenRequests.find((req) => req.url === "http://cpb.test/v1beta/models")?.googKey,
        "gemini-secret",
      );

      // Multi-provider status command reports both providers or a targeted provider
      const notifications: string[] = [];
      await command.handler("status", {
        cwd,
        ui: { notify: (msg: string) => notifications.push(msg) },
      });
      assert.match(notifications.at(-1) ?? "", /CLIProxyAPI provider: cpa/);
      assert.match(notifications.at(-1) ?? "", /CLIProxyAPI provider: cpb/);

      await command.handler("status cpb", {
        cwd,
        ui: { notify: (msg: string) => notifications.push(msg) },
      });
      assert.doesNotMatch(notifications.at(-1) ?? "", /CLIProxyAPI provider: cpa/);
      assert.match(notifications.at(-1) ?? "", /CLIProxyAPI provider: cpb/);
      assert.match(notifications.at(-1) ?? "", /API interface: google-generative-ai/);

      // /cliproxyapi provider rejects non-TUI modes cleanly
      const warnings: string[] = [];
      await command.handler("provider", {
        cwd,
        mode: "rpc",
        hasUI: true,
        ui: { notify: (msg: string) => warnings.push(msg) },
      });
      assert.match(warnings[0] ?? "", /requires interactive TUI mode/);

      // Autocomplete includes provider-scoped commands when >1 provider exists
      const completions = cliproxyapiArgumentCompletions("provider", ["cpa", "cpb"]);
      assert.deepEqual(completions.map((c) => c.value), ["provider", "provider cpa", "provider cpb"]);

      // Re-enabling cpb model updates config cleanly
      saveProviderDisabledModels("cpb", [], join(agentDir, "pi-cliproxyapi-provider", "config.json"));
      const reloaded = loadProvidersConfig(cwd, {}, agentDir);
      assert.deepEqual(reloaded.find((p) => p.providerName === "cpb")?.disabledModels, []);
    });
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("Pi host registers multiple isolated CLIProxyAPI providers with independent credentials and models", async () => {
  const packageDir = process.env.PI_HOST_PACKAGE ?? resolve("node_modules/@earendil-works/pi-coding-agent");
  const pi = await import(pathToFileURL(join(packageDir, "dist/index.js")).href);
  const { AuthStorage } = await import(pathToFileURL(join(packageDir, "dist/core/auth-storage.js")).href);
  const repoRoot = process.cwd();
  const oldFetch = globalThis.fetch;

  try {
    await withIsolatedHome(async (_home, cwd, agentDir) => {
      upsertGlobalProviderConfig("cpa", {
        baseUrl: "http://cpa-host.test/v1",
        apiInterface: "auto",
        authRequired: true,
        authHeader: true,
        modelsDevEnabled: false,
        disabledModels: ["gemini-4-carbon-low"],
      });
      upsertGlobalProviderConfig("cpb", {
        baseUrl: "http://cpb-host.test/v1",
        apiInterface: "anthropic-messages",
        authRequired: true,
        authHeader: true,
        modelsDevEnabled: false,
      }, { forceMultiFormat: true });

      const seenAuthByUrl = new Map<string, { auth: string | null; anthropicVersion: string | null }>();
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const headers = new Headers(init?.headers);
        seenAuthByUrl.set(u, {
          auth: headers.get("authorization"),
          anthropicVersion: headers.get("anthropic-version"),
        });
        if (u === "http://cpa-host.test/v1/models") {
          return new Response(JSON.stringify({
            data: [{ id: "gemini-4-carbon" }, { id: "gemini-4-carbon-low" }, { id: "grok-4.7" }],
          }), { status: 200 });
        }
        if (u === "http://cpb-host.test/v1/models") {
          return new Response(JSON.stringify({
            data: [{ id: "claude-opus-5-5" }],
          }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const loader = new pi.DefaultResourceLoader({
        cwd,
        agentDir,
        additionalExtensionPaths: [join(repoRoot, "extensions/index.ts")],
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        noContextFiles: true,
      });
      await loader.reload();
      assert.deepEqual(loader.getExtensions().errors, []);

      const credentials = AuthStorage.inMemory();
      await credentials.modify("cpa", async () => ({ type: "api_key", key: "key-for-cpa" }));
      await credentials.modify("cpb", async () => ({ type: "api_key", key: "key-for-cpb" }));

      const runtime = await pi.ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
      const { session } = await pi.createAgentSession({
        cwd,
        agentDir,
        modelRuntime: runtime,
        resourceLoader: loader,
        sessionManager: pi.SessionManager.inMemory(),
        noTools: "all",
      });
      try {
        const refreshResult = await runtime.refresh({ providers: ["cpa", "cpb"], allowNetwork: true, force: true });
        assert.equal(refreshResult.errors.size, 0);

        assert.equal(seenAuthByUrl.get("http://cpa-host.test/v1/models")?.auth, "Bearer key-for-cpa");
        assert.equal(seenAuthByUrl.get("http://cpb-host.test/v1/models")?.auth, "Bearer key-for-cpb");
        // Must NOT send anthropic-version on GET /v1/models (which triggers CLIProxyAPI model-ID cloaking).
        assert.equal(seenAuthByUrl.get("http://cpb-host.test/v1/models")?.anthropicVersion, null);

        // cpa: gemini-4-carbon -> google-generative-ai (/v1beta), grok-4.7 -> openai-responses (/v1), gemini-4-carbon-low disabled
        const cpaGemini = runtime.getModel("cpa", "gemini-4-carbon");
        assert.ok(cpaGemini);
        assert.equal(cpaGemini.api, "google-generative-ai");
        assert.equal(cpaGemini.baseUrl, "http://cpa-host.test/v1beta");
        assert.equal(runtime.getModel("cpa", "gemini-4-carbon-low"), undefined);

        const cpaGrok = runtime.getModel("cpa", "grok-4.7");
        assert.ok(cpaGrok);
        assert.equal(cpaGrok.api, "openai-responses");
        assert.equal(cpaGrok.baseUrl, "http://cpa-host.test/v1");

        // cpb: claude-opus-5-5 -> anthropic-messages (root baseUrl without /v1)
        const cpbClaude = runtime.getModel("cpb", "claude-opus-5-5");
        assert.ok(cpbClaude);
        assert.equal(cpbClaude.api, "anthropic-messages");
        assert.equal(cpbClaude.baseUrl, "http://cpb-host.test");

        // Deleting cpb from config.json and reloading session unregisters cpb cleanly (no zombie provider)
        deleteGlobalProviderConfig("cpb");
        await session.reload();
        assert.equal(runtime.getModel("cpb", "claude-opus-5-5"), undefined);
        assert.ok(runtime.getModel("cpa", "gemini-4-carbon"));
      } finally {
        session.dispose();
      }
    });
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("refuses to overwrite malformed global config.json, preserves project settings.json precedence, isolates cpa overrides, and deduplicates models.dev refresh", async () => {
  const oldFetch = globalThis.fetch;
  try {
    await withIsolatedHome(async (_home, cwd, agentDir) => {
      const configDir = join(agentDir, "pi-cliproxyapi-provider");
      const configPath = join(configDir, "config.json");
      await mkdir(configDir, { recursive: true });

      // 1. Malformed config.json must NOT be wiped by upsertGlobalProviderConfig or saveProviderDisabledModels.
      await writeFile(configPath, "{ invalid json");
      assert.throws(() => upsertGlobalProviderConfig("cpb", { baseUrl: "http://cpb.test/v1" }));
      assert.throws(() => saveProviderDisabledModels("cpa", ["m1"], configPath));
      assert.equal(await readFile(configPath, "utf8"), "{ invalid json");

      // 2. Write valid multi-provider config and verify project .pi/settings.json overrides global config.json.
      await writeFile(configPath, JSON.stringify({
        providers: {
          cpa: {
            baseUrl: "http://cpa.test",
            gpt56ContextWindow: "canonical",
            showStrictMode: false,
          },
          cpb: {
            baseUrl: "http://cpb.test/v1beta",
            apiInterface: "google-generative-ai",
            authRequired: true,
            authHeader: false,
            headers: { "X-Goog-Api-Key": "header-only-key" },
          },
        },
      }));
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({
        "pi-cliproxyapi-provider": {
          gpt56ContextWindow: "full",
          showStrictMode: true,
        },
      }));

      // 3. Connection-specific env vars without CLIPROXYAPI_PROVIDER_NAME target only cpa, not cpb.
      const loaded = loadProvidersConfig(
        cwd,
        { CLIPROXYAPI_API_INTERFACE: "openai-responses", CLIPROXYAPI_AUTH_HEADER: "false" },
        agentDir,
      );
      const cpa = loaded.find((p) => p.providerName === "cpa")!;
      const cpb = loaded.find((p) => p.providerName === "cpb")!;
      assert.equal(cpa.gpt56ContextWindow, "full");
      assert.equal(cpa.showStrictMode, true);
      assert.equal(cpa.apiInterface, "openai-responses");
      assert.equal(cpb.apiInterface, "google-generative-ai");

      // 4. Project saveModelOverride on cpa stays isolated from cpb and can be cleared cleanly.
      saveModelOverride(cwd, "shared-model", { maxTokens: 65536 }, "cpa");
      const withOverride = loadProvidersConfig(cwd, {}, agentDir);
      assert.deepEqual(withOverride.find((p) => p.providerName === "cpa")?.modelOverrides, {
        "shared-model": { maxTokens: 65536 },
      });
      assert.deepEqual(withOverride.find((p) => p.providerName === "cpb")?.modelOverrides, {});

      saveModelOverride(cwd, "shared-model", {}, "cpa");
      const clearedOverride = loadProvidersConfig(cwd, {}, agentDir);
      assert.deepEqual(clearedOverride.find((p) => p.providerName === "cpa")?.modelOverrides, {});

      // 5. Header-only auth on cpb works + /cliproxyapi refresh fetches models.dev only ONCE across providers.
      let modelsDevFetches = 0;
      globalThis.fetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u === "https://models.dev/api.json") {
          modelsDevFetches += 1;
          return new Response(JSON.stringify({
            google: { models: { "gemini-4-carbon": { id: "google/gemini-4-carbon", name: "Gemini 4 Carbon" } } },
          }), { status: 200 });
        }
        if (u === "http://cpa.test/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "gpt-5.6-sol" }] }), { status: 200 });
        }
        if (u === "http://cpb.test/v1beta/models") {
          return new Response(JSON.stringify({ models: [{ name: "models/gemini-4-carbon" }] }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      let command: any;
      await extension({
        registerCommand: (_name: string, def: any) => { command = def; },
        registerProvider: () => {},
        on: () => {},
      } as any);

      const notes: Array<{ msg: string; level: string }> = [];
      await command.handler("refresh", {
        cwd,
        modelRegistry: { getApiKeyForProvider: async () => "cpa-key" },
        ui: { notify: (msg: string, level: string) => notes.push({ msg, level }) },
      });
      assert.equal(notes.at(-1)?.level, "info");
      assert.equal(modelsDevFetches, 1);
    });
  } finally {
    globalThis.fetch = oldFetch;
  }
});
