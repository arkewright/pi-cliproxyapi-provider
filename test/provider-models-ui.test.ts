import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Key, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG, loadProvidersConfig } from "../src/config.ts";
import {
  buildSelectableModels,
  compileModelRegex,
  openProviderModelsManager,
  ProviderModelsController,
  ProviderModelsSelectorComponent,
  type SelectableProviderModel,
} from "../src/provider-models-ui.ts";
import { ProviderRuntime } from "../src/runtime.ts";

const SAMPLE_MODELS: SelectableProviderModel[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", api: "anthropic-messages", reasoning: true, contextWindow: 200000, available: true },
  { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 Low", api: "anthropic-messages", reasoning: true, contextWindow: 200000, available: true },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, available: true },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon High", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, available: true },
  { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon Low", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, available: true },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, available: true },
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon XHigh", api: "google-generative-ai", reasoning: true, contextWindow: 1048576, available: true },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", api: "openai-responses", reasoning: true, contextWindow: 272000, available: true },
  { id: "grok-4.7", name: "Grok 4.7", api: "openai-responses", reasoning: true, contextWindow: 500000, available: true },
];

test("compileModelRegex supports smart-case, /pattern/flags, stateless /g, and syntax errors", () => {
  assert.deepEqual(compileModelRegex("   "), {});

  const smartInsensitive = compileModelRegex("^gemini-4");
  assert.equal(smartInsensitive.error, undefined);
  assert.equal(smartInsensitive.regex?.flags, "i");
  assert.equal(smartInsensitive.regex?.test("Gemini-4-Carbon"), true);

  const smartSensitive = compileModelRegex("Gemini-4");
  assert.equal(smartSensitive.regex?.flags, "");
  assert.equal(smartSensitive.regex?.test("gemini-4-carbon"), false);
  assert.equal(smartSensitive.regex?.test("Gemini-4-Carbon"), true);

  const delimited = compileModelRegex("/-(low|high|xhigh)$/gi");
  assert.equal(delimited.error, undefined);
  assert.equal(delimited.regex?.flags, "i");
  // Must stay stateless across repeated .test() calls even when /g was supplied.
  assert.equal(delimited.regex?.test("gemini-4-carbon-low"), true);
  assert.equal(delimited.regex?.test("gemini-4-carbon-low"), true);

  const broken = compileModelRegex("-(low|");
  assert.equal(broken.regex, undefined);
  assert.equal(typeof broken.error, "string");
});

test("Vim navigation keys move cursor accurately in normal mode", () => {
  const ctrl = new ProviderModelsController(SAMPLE_MODELS, [], 4);

  assert.equal(ctrl.cursor, 0);
  ctrl.handleNormalOrVisualKey("j");
  ctrl.handleNormalOrVisualKey("j");
  assert.equal(ctrl.cursor, 2);

  ctrl.handleNormalOrVisualKey("k");
  assert.equal(ctrl.cursor, 1);

  ctrl.handleNormalOrVisualKey("G");
  assert.equal(ctrl.cursor, SAMPLE_MODELS.length - 1);

  // Single 'g' followed by non-'g' does not jump; 'gg' jumps to top.
  ctrl.handleNormalOrVisualKey("g");
  ctrl.handleNormalOrVisualKey("k");
  assert.equal(ctrl.cursor, SAMPLE_MODELS.length - 2);
  ctrl.handleNormalOrVisualKey("g");
  ctrl.handleNormalOrVisualKey("g");
  assert.equal(ctrl.cursor, 0);

  // Half-page Ctrl+d / Ctrl+u (maxVisible=4 -> halfPage=2)
  ctrl.handleNormalOrVisualKey("\x04"); // Ctrl+d
  assert.equal(ctrl.cursor, 2);
  ctrl.handleNormalOrVisualKey("\x04"); // Ctrl+d
  assert.equal(ctrl.cursor, 4);
  ctrl.handleNormalOrVisualKey("\x15"); // Ctrl+u
  assert.equal(ctrl.cursor, 2);
});

test("regex search and 1-key bulk actions disable, enable, and invert matched models", () => {
  const ctrl = new ProviderModelsController(SAMPLE_MODELS);

  // Filter thinking-level suffix variants with '$' anchor on model.id
  ctrl.setQuery("-(low|high|xhigh)$");
  assert.deepEqual(
    ctrl.filteredModels.map((model) => model.id),
    [
      "claude-opus-5-5-low",
      "gemini-4-carbon-high",
      "gemini-4-carbon-low",
      "gemini-4-neon-xhigh",
    ],
  );

  // Bulk disable all regex-matched models with 'x'
  ctrl.handleNormalOrVisualKey("x");
  assert.deepEqual(ctrl.getDisabledModels(), [
    "claude-opus-5-5-low",
    "gemini-4-carbon-high",
    "gemini-4-carbon-low",
    "gemini-4-neon-xhigh",
  ]);
  assert.equal(ctrl.enabledCount(), SAMPLE_MODELS.length - 4);

  // Clear filter with 'C', verify non-matched stayed enabled
  ctrl.handleNormalOrVisualKey("C");
  assert.equal(ctrl.filteredModels.length, SAMPLE_MODELS.length);
  assert.equal(ctrl.isEnabled("gemini-4-carbon"), true);
  assert.equal(ctrl.isEnabled("gemini-4-carbon-low"), false);

  // Filter gemini-4-carbon* and invert ('i')
  ctrl.setQuery("^gemini-4-carbon");
  ctrl.handleNormalOrVisualKey("i");
  assert.equal(ctrl.isEnabled("gemini-4-carbon"), false);
  assert.equal(ctrl.isEnabled("gemini-4-carbon-high"), true);
  assert.equal(ctrl.isEnabled("gemini-4-carbon-low"), true);

  // Re-enable all matched with 'a'
  ctrl.handleNormalOrVisualKey("a");
  assert.equal(ctrl.isEnabled("gemini-4-carbon"), true);
  assert.equal(ctrl.isEnabled("gemini-4-carbon-high"), true);
  assert.equal(ctrl.isEnabled("gemini-4-carbon-low"), true);

  // Reset entire provider to enabled with 'R'
  ctrl.handleNormalOrVisualKey("R");
  assert.deepEqual(ctrl.getDisabledModels(), []);
});

test("visual range mode selects contiguous rows and applies bulk disable/enable", () => {
  const ctrl = new ProviderModelsController(SAMPLE_MODELS);

  // Move to index 2 (gemini-4-carbon), start visual mode, move down 2 rows -> [2..4]
  ctrl.moveCursor(2);
  ctrl.handleNormalOrVisualKey("v");
  assert.equal(ctrl.mode, "visual");
  ctrl.handleNormalOrVisualKey("j");
  ctrl.handleNormalOrVisualKey("j");
  assert.equal(ctrl.visualSelectionCount(), 3);
  assert.equal(ctrl.isInVisualRange(1), false);
  assert.equal(ctrl.isInVisualRange(2), true);
  assert.equal(ctrl.isInVisualRange(4), true);

  // Disable visual selection with 'd' -> exits visual mode automatically
  ctrl.handleNormalOrVisualKey("d");
  assert.equal(ctrl.mode, "normal");
  assert.deepEqual(ctrl.getDisabledModels(), [
    "gemini-4-carbon",
    "gemini-4-carbon-high",
    "gemini-4-carbon-low",
  ]);
});

test("multi-mark across distinct regex filters bulk-disables marked models and clears marks", () => {
  const ctrl = new ProviderModelsController(SAMPLE_MODELS);

  ctrl.setQuery("^claude-.*-low$");
  ctrl.handleNormalOrVisualKey("*");
  ctrl.setQuery("^gemini-.*-xhigh$");
  ctrl.handleNormalOrVisualKey("*");

  assert.equal(ctrl.markedIds.size, 2);
  ctrl.setQuery("");
  ctrl.handleNormalOrVisualKey("d");

  assert.equal(ctrl.markedIds.size, 0);
  assert.deepEqual(ctrl.getDisabledModels(), [
    "claude-opus-5-5-low",
    "gemini-4-neon-xhigh",
  ]);

  const outcome = ctrl.handleNormalOrVisualKey("w");
  assert.deepEqual(outcome, {
    action: "save",
    disabledModels: ["claude-opus-5-5-low", "gemini-4-neon-xhigh"],
  });
});

test("invalid regex yields zero matches without throwing or mutating disabled state", () => {
  const ctrl = new ProviderModelsController(SAMPLE_MODELS, ["grok-4.7"]);
  ctrl.setQuery("[unterminated");

  assert.equal(typeof ctrl.regexError, "string");
  assert.equal(ctrl.filteredModels.length, 0);
  // Bulk disable while regex is invalid does nothing destructive.
  ctrl.handleNormalOrVisualKey("x");
  assert.deepEqual(ctrl.getDisabledModels(), ["grok-4.7"]);
});

test("TUI component propagates focus in search mode, respects width, and saves via w", () => {
  const outcomes: any[] = [];
  let renderRequests = 0;
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;

  const component = new ProviderModelsSelectorComponent({
    providerConfig: { ...DEFAULT_CONFIG, providerName: "cpb", apiInterface: "google-generative-ai" },
    models: SAMPLE_MODELS,
    theme,
    requestRender: () => { renderRequests += 1; },
    done: (outcome) => outcomes.push(outcome),
  });

  component.focused = true;
  // Enter search mode ('/'), type regex "-low$", press Enter to lock filter, press 'x' to disable matched, press 'w' to save.
  component.handleInput("/");
  assert.equal(component.controller.mode, "search");
  for (const ch of "-low$") component.handleInput(ch);
  const searchLines = component.render(72);
  for (const line of searchLines) {
    assert.ok(visibleWidth(line) <= 72, `line exceeded width 72: ${visibleWidth(line)}`);
  }

  component.handleInput("\r"); // Enter locks filter -> normal mode
  assert.equal(component.controller.mode, "normal");
  assert.equal(component.controller.filteredModels.length, 2);

  component.handleInput("x"); // disable matched
  component.handleInput("w"); // save

  assert.ok(renderRequests > 0);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0], {
    action: "save",
    disabledModels: ["claude-opus-5-5-low", "gemini-4-carbon-low"],
  });

  // Also verify Ctrl+S (\x13) saves directly from search mode.
  component.handleInput("/");
  component.handleInput("\x13");
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[1].action, "save");
  assert.equal(Key.ctrl("s"), "ctrl+s");
});

test("supports Kitty CSI-u keyboard sequences, clears searchInput on C, and renders narrow widths cleanly", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as any;
  const component = new ProviderModelsSelectorComponent({
    providerConfig: { ...DEFAULT_CONFIG, providerName: "cpb" },
    models: SAMPLE_MODELS,
    theme,
    requestRender: () => {},
    done: () => {},
  });

  // Kitty CSI-u key repeat 'j' (\x1b[106;1:2u), CapsLock 'j' (\x1b[106;129u), shifted 'G' (\x1b[103:71;2u), shifted '*' (\x1b[56:42;2u)
  component.handleInput("\x1b[106;1:2u");
  assert.equal(component.controller.cursor, 1);
  component.handleInput("\x1b[106;129u");
  assert.equal(component.controller.cursor, 2);
  component.handleInput("\x1b[103:71;2u");
  assert.equal(component.controller.cursor, SAMPLE_MODELS.length - 1);
  component.handleInput("\x1b[56:42;2u");
  assert.equal(component.controller.markedIds.size, SAMPLE_MODELS.length);
  component.handleInput("u");
  assert.equal(component.controller.markedIds.size, 0);

  // Search -> lock -> clear with 'C' -> re-enter '/' must have empty input (not stale text)
  component.handleInput("/");
  for (const ch of "gemini") component.handleInput(ch);
  const searchRendered = component.render(40).join("\n");
  assert.doesNotMatch(searchRendered, / \/> /);
  component.handleInput("\r");
  assert.equal(component.controller.query, "gemini");
  component.handleInput("C");
  assert.equal(component.controller.query, "");
  component.handleInput("/");
  component.handleInput("x");
  assert.equal(component.controller.query, "x");

  // Narrow width (< 12) never exceeds supplied width
  for (const line of component.render(8)) {
    assert.ok(visibleWidth(line) <= 8);
  }
});

test("negative and structure-anchored ID regexes ignore hidden display names, and filter changes exit visual mode", () => {
  const models: SelectableProviderModel[] = [
    { id: "0xdev/claude-sonnet-4-6", name: "Claude Sonnet 4.6", api: "anthropic-messages", reasoning: true, contextWindow: 200000, available: true },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", api: "anthropic-messages", reasoning: true, contextWindow: 200000, available: true },
  ];
  const ctrl = new ProviderModelsController(models);

  ctrl.handleNormalOrVisualKey("v");
  assert.equal(ctrl.mode, "visual");

  // `^[^/]+$` must ONLY match the unprefixed ID, not `0xdev/claude-sonnet-4-6` via its hidden display name.
  ctrl.setQuery("^[^/]+$");
  assert.equal(ctrl.mode, "normal");
  assert.equal(ctrl.visualAnchor, undefined);
  assert.deepEqual(ctrl.filteredModels.map((m) => m.id), ["claude-sonnet-4-6"]);
});

test("openProviderModelsManager persists disabledModels and updates live runtime without reload", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-cpa-provider-ui-home-"));
  const originalHome = process.env.HOME;

  try {
    process.env.HOME = home;
    const providerConfig = {
      ...DEFAULT_CONFIG,
      providerName: "cpb",
      baseUrl: "http://localhost:8317/v1beta",
      apiInterface: "google-generative-ai" as const,
      authRequired: false,
      authHeader: false,
    };
    const builtModels = [
      {
        id: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        api: "google-generative-ai" as const,
        reasoning: true,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 32768,
      },
      {
        id: "gemini-4-carbon-low",
        name: "Gemini 4 Carbon Low",
        api: "google-generative-ai" as const,
        reasoning: true,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 32768,
      },
    ];
    const snapshot = {
      cpaModels: builtModels.map((model) => ({ id: model.id })),
      metadata: {},
      metadataSource: "bundled" as const,
      gpt56ContextWindow: "canonical" as const,
      built: {
        models: builtModels,
        stats: { total: 2, enriched: 2, unmatched: 0, matchMethods: {} as any, unmatchedModelIds: [] },
      },
    };
    const registrations: Array<{ name: string; models: string[] }> = [];
    const catalog = {
      current: () => snapshot,
      load: async () => snapshot,
      updateConfig: () => snapshot,
    } as any;
    const runtime = new ProviderRuntime({
      pi: {
        registerProvider: (name: string, cfg: any) =>
          registrations.push({ name, models: cfg.models.map((m: any) => m.id) }),
      } as any,
      config: providerConfig,
      catalog,
    });
    await runtime.start();
    assert.deepEqual(registrations.at(-1), {
      name: "cpb",
      models: ["gemini-4-carbon", "gemini-4-carbon-low"],
    });

    const notifications: string[] = [];
    await openProviderModelsManager(
      {
        cwd: home,
        mode: "tui",
        hasUI: true,
        ui: {
          notify: (msg: string) => notifications.push(msg),
          custom: async (factory: any) => {
            let outcome: any;
            const comp = factory(
              { requestRender: () => {} },
              { fg: (_c: string, s: string) => s, bold: (s: string) => s },
              {},
              (res: any) => { outcome = res; },
            );
            comp.handleInput("/");
            for (const ch of "-low$") comp.handleInput(ch);
            comp.handleInput("\r");
            comp.handleInput("x");
            comp.handleInput("w");
            return outcome;
          },
        },
      } as any,
      providerConfig,
      catalog,
      runtime,
    );

    // Runtime re-registered immediately without reload, hiding gemini-4-carbon-low.
    assert.deepEqual(registrations.at(-1), {
      name: "cpb",
      models: ["gemini-4-carbon"],
    });

    // Persisted in global config.json and reloaded cleanly.
    const raw = JSON.parse(await readFile(join(home, ".pi", "agent", "pi-cliproxyapi-provider", "config.json"), "utf8"));
    assert.deepEqual(raw.disabledModels, ["gemini-4-carbon-low"]);
    const loaded = loadProvidersConfig(home, {}, join(home, ".pi", "agent"));
    assert.deepEqual(loaded[0]?.disabledModels, ["gemini-4-carbon-low"]);
    assert.match(notifications.at(-1) ?? "", /1\/2 enabled, 1 disabled/);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("buildSelectableModels preserves stale disabled IDs as unavailable so users can re-enable them", () => {
  const selectable = buildSelectableModels(
    [{
      id: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 32768,
    }],
    ["stale-removed-model"],
  );

  assert.equal(selectable.length, 2);
  assert.equal(selectable.find((m) => m.id === "stale-removed-model")?.available, false);
});
