import { DynamicBorder, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  decodeKittyPrintable,
  type Focusable,
  Input,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ProviderCatalog } from "./catalog.ts";
import { saveProviderDisabledModels } from "./config.ts";
import { normalizeProviderModels } from "./registration.ts";
import type { ProviderRuntime } from "./runtime.ts";
import type { CpaProviderConfig, ProviderModelConfigLike } from "./types.ts";

export type ProviderModelsUiMode = "normal" | "visual" | "search";

export interface SelectableProviderModel {
  id: string;
  name: string;
  api: string;
  reasoning: boolean;
  contextWindow: number;
  available: boolean;
}

export interface CompiledModelRegex {
  regex?: RegExp;
  error?: string;
}

export type ProviderModelsOutcome =
  | { action: "save"; disabledModels: string[] }
  | { action: "cancel" };

const VALID_REGEX_FLAGS = /^[dgimsuvy]*$/u;

export function compileModelRegex(rawQuery: string): CompiledModelRegex {
  const query = rawQuery.trim();
  if (!query) return {};

  let source = query;
  let flags = /[A-Z]/u.test(query) ? "" : "i";

  if (query.startsWith("/") && query.length > 1) {
    let closingSlash = -1;
    for (let index = query.length - 1; index > 0; index -= 1) {
      if (query[index] !== "/") continue;
      let backslashes = 0;
      for (let cursor = index - 1; cursor >= 0 && query[cursor] === "\\"; cursor -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 === 0) {
        closingSlash = index;
        break;
      }
    }
    if (closingSlash > 0) {
      const candidateFlags = query.slice(closingSlash + 1);
      if (VALID_REGEX_FLAGS.test(candidateFlags)) {
        source = query.slice(1, closingSlash);
        // Strip stateful g/y flags so .test() is pure across rows.
        flags = candidateFlags.replace(/[gy]/gu, "");
      }
    }
  }

  if (!source) return {};

  try {
    return { regex: new RegExp(source, flags) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function buildSelectableModels(
  builtModels: readonly ProviderModelConfigLike[],
  disabledModels: readonly string[] = [],
): SelectableProviderModel[] {
  const byId = new Map<string, SelectableProviderModel>();
  for (const model of builtModels) {
    byId.set(model.id, {
      id: model.id,
      name: model.name,
      api: model.api ?? "openai-completions",
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      available: true,
    });
  }
  for (const rawId of disabledModels) {
    const id = rawId.trim();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      id,
      name: id,
      api: "unavailable",
      reasoning: false,
      contextWindow: 0,
      available: false,
    });
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export class ProviderModelsController {
  readonly allModels: SelectableProviderModel[];
  readonly maxVisible: number;
  mode: ProviderModelsUiMode = "normal";
  cursor = 0;
  scrollOffset = 0;
  visualAnchor?: number;
  pendingG = false;
  query = "";
  regexError?: string;
  filteredModels: SelectableProviderModel[];
  readonly markedIds = new Set<string>();
  private readonly disabledIds: Set<string>;
  private readonly initialDisabledKey: string;

  constructor(
    models: readonly SelectableProviderModel[],
    initialDisabledModels: readonly string[] = [],
    maxVisible = 12,
  ) {
    this.allModels = [...models];
    this.maxVisible = Math.max(3, maxVisible);
    this.disabledIds = new Set(
      initialDisabledModels
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    );
    this.initialDisabledKey = JSON.stringify(this.getDisabledModels());
    this.filteredModels = [...this.allModels];
    this.syncScroll();
  }

  isEnabled(modelId: string): boolean {
    return !this.disabledIds.has(modelId);
  }

  isMarked(modelId: string): boolean {
    return this.markedIds.has(modelId);
  }

  isInVisualRange(index: number): boolean {
    if (this.mode !== "visual" || this.visualAnchor === undefined) return false;
    const low = Math.min(this.visualAnchor, this.cursor);
    const high = Math.max(this.visualAnchor, this.cursor);
    return index >= low && index <= high;
  }

  visualSelectionCount(): number {
    if (this.mode !== "visual" || this.visualAnchor === undefined || this.filteredModels.length === 0) return 0;
    return Math.abs(this.cursor - this.visualAnchor) + 1;
  }

  isDirty(): boolean {
    return JSON.stringify(this.getDisabledModels()) !== this.initialDisabledKey;
  }

  availableCount(): number {
    let count = 0;
    for (const model of this.allModels) {
      if (model.available) count += 1;
    }
    return count;
  }

  enabledCount(): number {
    let count = 0;
    for (const model of this.allModels) {
      if (model.available && !this.disabledIds.has(model.id)) count += 1;
    }
    return count;
  }

  getDisabledModels(): string[] {
    return [...this.disabledIds].sort((left, right) => left.localeCompare(right));
  }

  setQuery(nextQuery: string, resetCursor = true): void {
    this.query = nextQuery;
    const compiled = compileModelRegex(nextQuery);
    this.regexError = compiled.error;
    if (compiled.error) {
      this.filteredModels = [];
    } else if (!compiled.regex) {
      this.filteredModels = [...this.allModels];
    } else {
      const regex = compiled.regex;
      // Match strictly against visible model.id so anchored/negative ID patterns
      // (e.g. `^[^/]+$`, `^(?!0xdev/)`, `^(?!.*-thinking$)`) are never defeated
      // by hidden metadata display names.
      this.filteredModels = this.allModels.filter((model) => regex.test(model.id));
    }
    if (resetCursor) this.cursor = 0;
    else this.cursor = Math.min(this.cursor, Math.max(0, this.filteredModels.length - 1));
    // Always exit visual range selection when the filtered view changes so a
    // filtered anchor index never clamps onto an unrelated unfiltered row.
    this.visualAnchor = undefined;
    if (this.mode === "visual") this.mode = "normal";
    this.syncScroll();
  }

  moveCursor(nextIndex: number): void {
    if (this.filteredModels.length === 0) {
      this.cursor = 0;
      this.scrollOffset = 0;
      return;
    }
    this.cursor = Math.max(0, Math.min(this.filteredModels.length - 1, nextIndex));
    this.syncScroll();
  }

  private syncScroll(): void {
    if (this.filteredModels.length <= this.maxVisible) {
      this.scrollOffset = 0;
      return;
    }
    if (this.cursor < this.scrollOffset) {
      this.scrollOffset = this.cursor;
    } else if (this.cursor >= this.scrollOffset + this.maxVisible) {
      this.scrollOffset = this.cursor - this.maxVisible + 1;
    }
    const maxOffset = Math.max(0, this.filteredModels.length - this.maxVisible);
    this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset));
  }

  private visualRangeModels(): SelectableProviderModel[] {
    if (this.visualAnchor === undefined || this.filteredModels.length === 0) return [];
    const low = Math.min(this.visualAnchor, this.cursor);
    const high = Math.max(this.visualAnchor, this.cursor);
    return this.filteredModels.slice(low, high + 1);
  }

  private resolveActionTargets(): { models: SelectableProviderModel[]; clearMarks: boolean; exitVisual: boolean } {
    if (this.mode === "visual") {
      return { models: this.visualRangeModels(), clearMarks: false, exitVisual: true };
    }
    if (this.markedIds.size > 0) {
      const marked = this.allModels.filter((model) => this.markedIds.has(model.id));
      return { models: marked, clearMarks: true, exitVisual: false };
    }
    const current = this.filteredModels[this.cursor];
    return { models: current ? [current] : [], clearMarks: false, exitVisual: false };
  }

  private finishTargetAction(meta: { clearMarks: boolean; exitVisual: boolean }): void {
    if (meta.exitVisual) {
      this.mode = "normal";
      this.visualAnchor = undefined;
    }
    if (meta.clearMarks) {
      this.markedIds.clear();
    }
  }

  toggleTarget(): void {
    const target = this.resolveActionTargets();
    for (const model of target.models) {
      if (this.disabledIds.has(model.id)) this.disabledIds.delete(model.id);
      else this.disabledIds.add(model.id);
    }
    this.finishTargetAction(target);
  }

  setTargetEnabled(enabled: boolean): void {
    const target = this.resolveActionTargets();
    for (const model of target.models) {
      if (enabled) this.disabledIds.delete(model.id);
      else this.disabledIds.add(model.id);
    }
    this.finishTargetAction(target);
  }

  setMatchedEnabled(enabled: boolean): void {
    for (const model of this.filteredModels) {
      if (enabled) this.disabledIds.delete(model.id);
      else this.disabledIds.add(model.id);
    }
    if (this.mode === "visual") {
      this.mode = "normal";
      this.visualAnchor = undefined;
    }
  }

  invertMatched(): void {
    for (const model of this.filteredModels) {
      if (this.disabledIds.has(model.id)) this.disabledIds.delete(model.id);
      else this.disabledIds.add(model.id);
    }
    if (this.mode === "visual") {
      this.mode = "normal";
      this.visualAnchor = undefined;
    }
  }

  enableAllInProvider(): void {
    this.disabledIds.clear();
    this.markedIds.clear();
    if (this.mode === "visual") {
      this.mode = "normal";
      this.visualAnchor = undefined;
    }
  }

  toggleMark(): void {
    if (this.mode === "visual") {
      const range = this.visualRangeModels();
      const allMarked = range.length > 0 && range.every((model) => this.markedIds.has(model.id));
      for (const model of range) {
        if (allMarked) this.markedIds.delete(model.id);
        else this.markedIds.add(model.id);
      }
      this.mode = "normal";
      this.visualAnchor = undefined;
      return;
    }
    const current = this.filteredModels[this.cursor];
    if (!current) return;
    if (this.markedIds.has(current.id)) this.markedIds.delete(current.id);
    else this.markedIds.add(current.id);
    this.moveCursor(this.cursor + 1);
  }

  toggleMarkAllMatched(): void {
    if (this.filteredModels.length === 0) return;
    const allMarked = this.filteredModels.every((model) => this.markedIds.has(model.id));
    for (const model of this.filteredModels) {
      if (allMarked) this.markedIds.delete(model.id);
      else this.markedIds.add(model.id);
    }
  }

  clearMarks(): void {
    this.markedIds.clear();
    if (this.mode === "visual") {
      this.mode = "normal";
      this.visualAnchor = undefined;
    }
  }

  /**
   * Handle a raw key sequence in normal or visual mode, including Kitty CSI-u
   * printable sequences (shifted keys, key repeat, CapsLock/NumLock).
   */
  handleNormalOrVisualKey(data: string): ProviderModelsOutcome | undefined {
    const ch = decodeKittyPrintable(data) ?? data;

    if (this.pendingG) {
      this.pendingG = false;
      if (ch === "g") {
        this.moveCursor(0);
        return undefined;
      }
    }

    const halfPage = Math.max(1, Math.floor(this.maxVisible / 2));

    if (ch === "j" || matchesKey(data, Key.down)) {
      this.moveCursor(this.cursor + 1);
      return undefined;
    }
    if (ch === "k" || matchesKey(data, Key.up)) {
      this.moveCursor(this.cursor - 1);
      return undefined;
    }
    if (ch === "g") {
      this.pendingG = true;
      return undefined;
    }
    if (ch === "G" || matchesKey(data, Key.end)) {
      this.moveCursor(this.filteredModels.length - 1);
      return undefined;
    }
    if (matchesKey(data, Key.home)) {
      this.moveCursor(0);
      return undefined;
    }
    if (matchesKey(data, Key.ctrl("d")) || matchesKey(data, Key.pageDown)) {
      this.moveCursor(this.cursor + halfPage);
      return undefined;
    }
    if (matchesKey(data, Key.ctrl("u")) || matchesKey(data, Key.pageUp)) {
      this.moveCursor(this.cursor - halfPage);
      return undefined;
    }
    if (ch === "H") {
      this.moveCursor(this.scrollOffset);
      return undefined;
    }
    if (ch === "M") {
      const visibleCount = Math.min(this.maxVisible, this.filteredModels.length - this.scrollOffset);
      this.moveCursor(this.scrollOffset + Math.floor(Math.max(0, visibleCount - 1) / 2));
      return undefined;
    }
    if (ch === "L") {
      const visibleEnd = Math.min(this.filteredModels.length - 1, this.scrollOffset + this.maxVisible - 1);
      this.moveCursor(visibleEnd);
      return undefined;
    }
    if (ch === "n" && this.filteredModels.length > 0) {
      this.moveCursor((this.cursor + 1) % this.filteredModels.length);
      return undefined;
    }
    if (ch === "N" && this.filteredModels.length > 0) {
      this.moveCursor((this.cursor - 1 + this.filteredModels.length) % this.filteredModels.length);
      return undefined;
    }

    if (ch === "/") {
      this.mode = "search";
      this.visualAnchor = undefined;
      return undefined;
    }
    if (ch === "C" || ch === "\\") {
      this.setQuery("", true);
      return undefined;
    }

    if (ch === "v" || ch === "V") {
      if (this.mode === "visual") {
        this.mode = "normal";
        this.visualAnchor = undefined;
      } else if (this.filteredModels.length > 0) {
        this.mode = "visual";
        this.visualAnchor = this.cursor;
      }
      return undefined;
    }

    if (ch === "m" || matchesKey(data, Key.tab)) {
      this.toggleMark();
      return undefined;
    }
    if (ch === "*" || matchesKey(data, Key.ctrl("a"))) {
      this.toggleMarkAllMatched();
      return undefined;
    }
    if (ch === "u" || ch === "U") {
      this.clearMarks();
      return undefined;
    }

    if (ch === " " || matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      this.toggleTarget();
      return undefined;
    }
    if (ch === "e") {
      this.setTargetEnabled(true);
      return undefined;
    }
    if (ch === "d") {
      this.setTargetEnabled(false);
      return undefined;
    }
    if (ch === "a") {
      this.setMatchedEnabled(true);
      return undefined;
    }
    if (ch === "x") {
      this.setMatchedEnabled(false);
      return undefined;
    }
    if (ch === "i") {
      this.invertMatched();
      return undefined;
    }
    if (ch === "R") {
      this.enableAllInProvider();
      return undefined;
    }

    if (ch === "w" || ch === "s" || matchesKey(data, Key.ctrl("s"))) {
      return { action: "save", disabledModels: this.getDisabledModels() };
    }
    if (ch === "q") {
      return { action: "cancel" };
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      if (this.mode === "visual") {
        this.mode = "normal";
        this.visualAnchor = undefined;
        return undefined;
      }
      if (this.markedIds.size > 0) {
        this.markedIds.clear();
        return undefined;
      }
      return { action: "cancel" };
    }

    return undefined;
  }

  /**
   * Handle control keys while in `"search"` mode. Returns `"handled"` when consumed,
   * an outcome if saving, or `undefined` if the key should go to the text `Input`.
   */
  handleSearchControlKey(data: string, syncInput: (value: string) => void): ProviderModelsOutcome | "handled" | undefined {
    if (matchesKey(data, Key.ctrl("s"))) {
      return { action: "save", disabledModels: this.getDisabledModels() };
    }
    if (matchesKey(data, Key.enter)) {
      this.mode = "normal";
      return "handled";
    }
    if (matchesKey(data, Key.escape)) {
      syncInput("");
      this.setQuery("", true);
      this.mode = "normal";
      return "handled";
    }
    if (matchesKey(data, Key.ctrl("c"))) {
      if (this.query) {
        syncInput("");
        this.setQuery("", true);
      } else {
        this.mode = "normal";
      }
      return "handled";
    }
    if (matchesKey(data, Key.down) || matchesKey(data, Key.ctrl("n"))) {
      this.moveCursor(this.cursor + 1);
      return "handled";
    }
    if (matchesKey(data, Key.up) || matchesKey(data, Key.ctrl("p"))) {
      this.moveCursor(this.cursor - 1);
      return "handled";
    }
    return undefined;
  }
}

export class ProviderModelsSelectorComponent implements Component, Focusable {
  readonly controller: ProviderModelsController;
  private readonly providerConfig: CpaProviderConfig;
  private readonly searchInput = new Input();
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private readonly theme: Parameters<Parameters<ExtensionCommandContext["ui"]["custom"]>[0]>[1];
  private readonly requestRender: () => void;
  private readonly done: (outcome: ProviderModelsOutcome) => void;
  private _focused = false;

  constructor(options: {
    providerConfig: CpaProviderConfig;
    models: readonly SelectableProviderModel[];
    theme: Parameters<Parameters<ExtensionCommandContext["ui"]["custom"]>[0]>[1];
    requestRender: () => void;
    done: (outcome: ProviderModelsOutcome) => void;
  }) {
    this.providerConfig = options.providerConfig;
    this.controller = new ProviderModelsController(options.models, options.providerConfig.disabledModels ?? [], 12);
    this.theme = options.theme;
    this.requestRender = options.requestRender;
    this.done = options.done;
    this.topBorder = new DynamicBorder((text) => this.theme.fg("border", text));
    this.bottomBorder = new DynamicBorder((text) => this.theme.fg("border", text));
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value && this.controller.mode === "search";
  }

  private syncInputFocus(): void {
    this.searchInput.focused = this._focused && this.controller.mode === "search";
  }

  invalidate(): void {
    this.topBorder.invalidate();
    this.bottomBorder.invalidate();
    this.searchInput.invalidate();
  }

  handleInput(data: string): void {
    if (this.controller.mode === "search") {
      const control = this.controller.handleSearchControlKey(data, (next) => this.searchInput.setValue(next));
      if (control === "handled") {
        this.syncInputFocus();
        this.requestRender();
        return;
      }
      if (control) {
        this.done(control);
        return;
      }
      const before = this.searchInput.getValue();
      this.searchInput.handleInput(data);
      const after = this.searchInput.getValue();
      if (after !== before) {
        this.controller.setQuery(after, true);
      }
      this.syncInputFocus();
      this.requestRender();
      return;
    }

    const outcome = this.controller.handleNormalOrVisualKey(data);
    if (this.searchInput.getValue() !== this.controller.query) {
      this.searchInput.setValue(this.controller.query);
    }
    this.syncInputFocus();
    if (outcome) {
      this.done(outcome);
      return;
    }
    this.requestRender();
  }

  render(width: number): string[] {
    const t = this.theme;
    const ctrl = this.controller;
    const lines: string[] = [];

    lines.push(...this.topBorder.render(width));

    const iface = this.providerConfig.apiInterface ?? "auto";
    const dirtyTag = ctrl.isDirty() ? ` ${t.fg("warning", "(unsaved)")}` : "";
    lines.push(
      ` ${t.fg("accent", t.bold(`CLIProxyAPI provider: ${this.providerConfig.providerName}`))} ${t.fg("muted", `(${this.providerConfig.baseUrl} · ${iface})`)}${dirtyTag}`,
    );

    const modeBadge = ctrl.mode === "search"
      ? t.fg("accent", t.bold("[SEARCH]"))
      : ctrl.mode === "visual"
        ? t.fg("warning", t.bold(`[VISUAL ${ctrl.visualSelectionCount()}]`))
        : t.fg("muted", "[NORMAL]");
    const availableTotal = ctrl.availableCount();
    const unavailableCount = ctrl.allModels.length - availableTotal;
    const counts = `${ctrl.enabledCount()}/${availableTotal} enabled${unavailableCount > 0 ? ` · ${unavailableCount} unavailable` : ""} · ${ctrl.filteredModels.length} matched${ctrl.markedIds.size > 0 ? ` · ${ctrl.markedIds.size} marked` : ""}`;

    if (ctrl.mode === "search") {
      lines.push(` ${modeBadge} ${t.fg("muted", "Regex (/pat/flags or smart-case):")} ${t.fg("dim", counts)}`);
      const inputWidth = Math.max(1, width - 1);
      for (const inputLine of this.searchInput.render(inputWidth)) {
        lines.push(` ${inputLine}`);
      }
    } else {
      const filterText = ctrl.query
        ? `${t.fg("accent", `/${ctrl.query}`)} ${t.fg("dim", "(C clear)")}`
        : t.fg("dim", "/ to search regex");
      lines.push(` ${modeBadge} ${filterText}  ${t.fg("muted", counts)}`);
    }

    if (ctrl.regexError) {
      lines.push(` ${t.fg("warning", `Invalid regex: ${ctrl.regexError}`)}`);
    }

    lines.push(t.fg("border", "─".repeat(Math.max(0, width))));

    if (ctrl.filteredModels.length === 0) {
      lines.push(` ${t.fg("muted", ctrl.regexError ? "Fix regex pattern to match models." : "No models match the current regex filter.")}`);
    } else {
      const idWidth = Math.min(
        Math.max(16, Math.floor(width * 0.48)),
        Math.max(...ctrl.filteredModels.map((model) => visibleWidth(model.id))),
      );
      const apiWidth = Math.max(...ctrl.filteredModels.map((model) => visibleWidth(model.api)));
      const pad = (value: string, target: number) => `${value}${" ".repeat(Math.max(0, target - visibleWidth(value)))}`;

      const start = ctrl.scrollOffset;
      const end = Math.min(ctrl.filteredModels.length, start + ctrl.maxVisible);
      for (let index = start; index < end; index += 1) {
        const model = ctrl.filteredModels[index]!;
        const isCursor = index === ctrl.cursor;
        const inVisual = ctrl.isInVisualRange(index);
        const isMarked = ctrl.isMarked(model.id);
        const enabled = ctrl.isEnabled(model.id);

        const pointer = isCursor
          ? t.fg("accent", "→")
          : inVisual
            ? t.fg("warning", "┃")
            : " ";
        const mark = isMarked ? t.fg("warning", "*") : " ";
        const check = enabled ? t.fg("accent", "[✓]") : t.fg("dim", "[ ]");
        const paddedId = pad(truncateToWidth(model.id, idWidth, "…"), idWidth);
        const idText = !model.available
          ? t.fg("dim", `${paddedId} [unavailable]`)
          : isCursor || inVisual
            ? t.fg("accent", enabled ? t.bold(paddedId) : paddedId)
            : enabled
              ? paddedId
              : t.fg("dim", paddedId);
        const meta = model.available
          ? `${pad(model.api, apiWidth)}  ${pad(model.reasoning ? "reasoning" : "standard", 9)}  ${String(model.contextWindow).padStart(7)} ctx`
          : "not in snapshot";
        lines.push(` ${pointer}${mark} ${check} ${idText}  ${t.fg("muted", meta)}`);
      }

      if (ctrl.filteredModels.length > ctrl.maxVisible) {
        lines.push(` ${t.fg("dim", `(${ctrl.cursor + 1}/${ctrl.filteredModels.length})`)}`);
      }
    }

    lines.push(t.fg("border", "─".repeat(Math.max(0, width))));
    if (ctrl.mode === "search") {
      lines.push(` ${t.fg("dim", "Enter lock filter · ↑↓ move · Ctrl+C clear · Esc clear & normal · Ctrl+S save")}`);
    } else if (ctrl.mode === "visual") {
      lines.push(` ${t.fg("dim", "j/k/gg/G range · Space toggle · e/d enable/disable · m mark · Esc/v exit visual")}`);
    } else {
      lines.push(` ${t.fg("dim", "j/k/gg/G move · / regex · v visual · m/* mark · Space toggle · e/d on/off · a/x/i bulk matched · w/Ctrl+S save · q quit")}`);
    }
    lines.push(...this.bottomBorder.render(width));

    return lines.map((line) => truncateToWidth(line, width, ""));
  }
}

export async function openProviderModelsManager(
  ctx: ExtensionCommandContext,
  providerConfig: CpaProviderConfig,
  catalog: ProviderCatalog,
  runtime?: ProviderRuntime,
  onConfigUpdated?: (nextConfig: CpaProviderConfig) => Promise<void> | void,
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("/cliproxyapi provider requires interactive TUI mode.", "warning");
    return;
  }

  let snapshot = catalog.current() ?? await catalog.load();
  let discoveryError: unknown;
  if (snapshot.built.models.length === 0 && runtime) {
    const getApiKey = () => ctx.modelRegistry.getApiKeyForProvider(providerConfig.providerName);
    const refreshed = await runtime.refresh("models", "manual", getApiKey);
    snapshot = refreshed.snapshot;
    discoveryError = refreshed.models.error;
  }

  const normalized = normalizeProviderModels(
    snapshot.built.models,
    providerConfig.baseUrl,
    providerConfig.apiInterface ?? "auto",
  );
  const selectable = buildSelectableModels(normalized, providerConfig.disabledModels ?? []);
  if (selectable.length === 0) {
    const errorSuffix = discoveryError
      ? ` Discovery failed: ${discoveryError instanceof Error ? discoveryError.message : String(discoveryError)}.`
      : "";
    ctx.ui.notify(
      `No available models in CLIProxyAPI provider "${providerConfig.providerName}".${errorSuffix} Run /login ${providerConfig.providerName} and /cliproxyapi refresh models ${providerConfig.providerName} first.`,
      "warning",
    );
    return;
  }

  let activeController: ProviderModelsController | undefined;
  let outcome = await ctx.ui.custom<ProviderModelsOutcome>((tui, theme, _keybindings, done) => {
    const component = new ProviderModelsSelectorComponent({
      providerConfig,
      models: selectable,
      theme,
      requestRender: () => tui.requestRender(),
      done,
    });
    activeController = component.controller;
    return component;
  });

  if (
    outcome?.action === "cancel"
    && activeController?.isDirty()
    && typeof (ctx.ui as { confirm?: unknown }).confirm === "function"
  ) {
    const saveBeforeClose = await ctx.ui.confirm(
      `Save unsaved model changes for "${providerConfig.providerName}"?`,
      "Choose yes to save and apply your changes, or no to discard them.",
    );
    if (saveBeforeClose) {
      outcome = { action: "save", disabledModels: activeController.getDisabledModels() };
    }
  }

  if (!outcome || outcome.action !== "save") return;

  try {
    const saved = saveProviderDisabledModels(providerConfig.providerName, outcome.disabledModels);
    const nextConfig: CpaProviderConfig = {
      ...providerConfig,
      disabledModels: saved.disabledModels,
    };
    if (onConfigUpdated) {
      await onConfigUpdated(nextConfig);
    } else if (typeof runtime?.reloadConfig === "function") {
      await runtime.reloadConfig(nextConfig);
    } else {
      runtime?.updateConfig(nextConfig);
    }
    const availableModels = selectable.filter((model) => model.available);
    const enabledCount = availableModels.filter((model) => !saved.disabledModels.includes(model.id)).length;
    const staleDisabled = saved.disabledModels.length - (availableModels.length - enabledCount);
    const staleNote = staleDisabled > 0 ? `, ${staleDisabled} unavailable disabled` : "";
    ctx.ui.notify(
      `Saved ${providerConfig.providerName} models (${enabledCount}/${availableModels.length} enabled, ${saved.disabledModels.length} disabled${staleNote}) to ${saved.path}.`,
      "info",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Could not save ${providerConfig.providerName} model selection: ${message}`, "error");
  }
}
