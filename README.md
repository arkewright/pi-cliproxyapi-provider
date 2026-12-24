# pi-cliproxyapi-provider

`pi-cliproxyapi-provider` registers one or more [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) provider configurations (for example `cpa`, `cpb`, `cpc`) as isolated pi model providers. It discovers models from CLIProxyAPI (`/v1/models` or `/v1beta/models`) and enriches them with provider-specific metadata from [models.dev](https://models.dev/). In `auto` API interface mode, Gemini models (`gemini-*`) route to Google Generative AI (`/v1beta`), Claude models (`claude-*`) route to Anthropic Messages (`/v1/messages`), Codex GPT (`gpt-5.3-codex`+, `gpt-6*`) and Grok (`grok-*`) models route to OpenAI Responses (`/v1/responses`), and remaining models use OpenAI Completions (`/v1/chat/completions`). Each provider can also pin a single raw API interface (`openai-completions`, `openai-responses`, `anthropic-messages`, or `google-generative-ai`) and selectively enable or disable models via `/cliproxyapi provider`.

## Install

Requires Pi 0.87.0 or later. Pi 0.86 kept tool declarations in transcript system messages and could drop them after a context handler or compaction, leaving the model without built-in tools. Pi 0.87.0 restores the full tool state ([#9846](https://github.com/earendil-works/pi/pull/9846)).

Install from npm:

```bash
pi install npm:pi-cliproxyapi-provider
```

Or install from GitHub:

```bash
pi install git:github.com/0xRichardH/pi-cliproxyapi-provider@master
```

You can omit `@master`, but pinning a branch, tag, or commit makes Git installs reproducible:

```bash
pi install git:github.com/0xRichardH/pi-cliproxyapi-provider@a28f326
```

Restart pi after installing, then run:

```text
/cliproxyapi config
/login cpa
/model
```

## Install for local testing

From this repository:

```bash
pi -e .
```

List models without installing:

```bash
CLIPROXYAPI_BASE_URL=http://localhost:8317/v1 \
CLIPROXYAPI_API_KEY=your-key \
pi -e . --list-models cpa
```

## Configure

Run the interactive command:

```text
/cliproxyapi config
```

It writes global connection/auth and isolated multi-provider config to:

```text
~/.pi/agent/pi-cliproxyapi-provider/config.json
```

Use `/cliproxyapi config` (or `/cliproxyapi config add`) to add isolated providers such as `cpa`, `cpb`, and `cpc` with distinct endpoints, API interfaces, authentication, Codex context-window modes, display settings, and disabled-model denylists:

```json
{
  "providers": {
    "cpa": {
      "baseUrl": "http://localhost:8317/v1",
      "apiInterface": "auto",
      "authRequired": true,
      "authHeader": true,
      "gpt56ContextWindow": "canonical",
      "showStrictMode": false,
      "disabledModels": ["gemini-4-carbon-low"]
    },
    "cpb": {
      "baseUrl": "http://localhost:8317/v1beta",
      "apiInterface": "google-generative-ai",
      "authRequired": true,
      "authHeader": true
    }
  }
}
```

Legacy single-provider `config.json` files continue to load without manual migration.

Supported `apiInterface` values per provider:

- `"auto"` (default): route `gemini-*` to `google-generative-ai` (`/v1beta`), `claude-*` to `anthropic-messages` (`/v1/messages`), Codex GPT and `grok-*` to `openai-responses` (`/v1/responses`), and other models to `openai-completions`.
- `"openai-completions"`: route all models in the provider through OpenAI Chat Completions.
- `"openai-responses"`: route all models in the provider through OpenAI Responses.
- `"anthropic-messages"`: route all models in the provider through Anthropic Messages (`/v1/messages`).
- `"google-generative-ai"`: discover from `/v1beta/models` and route all models through Google Generative AI (`/v1beta`).

Environment variables override config:

```text
CLIPROXYAPI_BASE_URL
CLIPROXYAPI_PROVIDER_NAME
CLIPROXYAPI_API_INTERFACE
CLIPROXYAPI_AUTH_REQUIRED
CLIPROXYAPI_AUTH_HEADER
CLIPROXYAPI_MODELS_DEV_ENABLED
CLIPROXYAPI_METADATA_FALLBACK_PROVIDER
```

Set `CLIPROXYAPI_METADATA_FALLBACK_PROVIDER=none` to disable unresolved-model metadata fallback.

Project config supports `metadataFallbackProvider`, metadata aliases, and bounded per-model overrides. Set `metadataFallbackProvider` to `null` or `"none"` to disable fallback. Connection and auth settings such as `baseUrl`, `providerName`, `authRequired`, `authHeader`, and `headers` must be set in global config or environment variables.

### Codex GPT context window

The provider advertises a conservative context window for the models CLIProxyAPI serves from Codex OAuth credentials, so compaction behavior matches Pi's native definitions and no assumption is made that every CLIProxyAPI route enables the provider's full long-context limit:

| Models | Default context window |
| --- | --- |
| `gpt-5.3-codex-spark` | `128000` |
| `gpt-5.4`, `gpt-5.5`, `gpt-5.6`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra` | `272000` |
| `gpt-6-astra`, `gpt-6-luna`, `gpt-6-sol` | `272000` |
| `gpt-5.6-cyber` | `400000` |
| `gpt-6.1-sol`, `gpt-6.1-terra` | `500000` |
| `gpt-5.3-codex`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.4-pro`, `gpt-5.5-pro` | models.dev limit |

These values mirror Pi's native `openai` and `openai-codex` catalogs.

To opt into the full context limit reported by models.dev (currently `1050000` tokens for the OpenAI Codex GPT models), add this package-specific setting to global `~/.pi/agent/settings.json`:

```json
{
  "pi-cliproxyapi-provider": {
    "gpt56ContextWindow": "full"
  }
}
```

The same setting can be placed in project `.pi/settings.json`; project settings override global settings. Supported values are:

- `"canonical"` (default): advertise `272000` tokens and compact at Pi's conservative boundary.
- `"full"`: advertise the models.dev context limit, allowing Pi to retain substantially more history before compaction.

Use `"full"` only when the selected CLIProxyAPI route and upstream account actually support that limit. Requests above `272000` input tokens also use the higher models.dev context-pricing tier where one is defined.

### Model and display configuration

Run `/cliproxyapi config` in Pi TUI mode to select a configured provider (or `+ Add new provider`) and edit its isolated `Connection`, `Models`, and `Display` settings in `~/.pi/agent/pi-cliproxyapi-provider/config.json`. Global `~/.pi/agent/settings.json` and project `.pi/settings.json` remain supported for shared defaults and project-scoped overrides:

```json
{
  "pi-cliproxyapi-provider": {
    "gpt56ContextWindow": "canonical",
    "showStrictMode": false
  }
}
```

`showStrictMode` defaults to `false` because the selector stays compact for normal use. Enable it when diagnosing tool-schema behavior; model details always show `Strict tool schema` explicitly. Saving through `/cliproxyapi config` reloads Pi. Select `Connection` to open the endpoint, API interface, and authentication editor.

## Thinking levels

Claude models use the Anthropic Messages API, where Pi sends thinking effort per turn. Pi offers `xhigh` and `max` only when a model publishes a `thinkingLevelMap`, and hides every level that the map sets to `null`.

CLIProxyAPI's `/v1/models` response carries no effort data, so the provider derives the map from models.dev `reasoning_options` for Claude models only. It prefers the `anthropic/` entry named by `canonical_model_id`. Listed efforts map to themselves and any Pi level the model omits maps to `null`.

An entry with only effort values means thinking cannot be disabled, so `off` maps to `null`. When the entry lists a `toggle` or `budget_tokens` option, `off` stays available. A budget-only entry leaves the map unset and keeps Pi's default budget mapping.

GPT-5.3 Codex, GPT-5.4, GPT-5.5, GPT-5.6, and GPT-6 keep their hand-written maps, mirroring Pi's native `openai` catalog.

## Authenticate

Use pi's normal API-key login flow:

```text
/login cpa
```

If you changed the provider name, use that name instead:

```text
/login 0xdev
```

For non-interactive runs, optionally set `apiKey` in the global CPA config to a Pi credential expression. The command must be one of `bw get`, `op read`, `cat`, `secret-tool lookup`, `gpg --decrypt` (`-d`), `pass show`, or `security find-generic-password` (`find-internet-password`), for example `"apiKey": "!cat ~/.config/cpa-key"` or `"apiKey": "!op read op://Private/CLIProxyAPI/credential"`. Pi resolves the expression; saved or runtime credentials take precedence. Project config cannot set this field. When omitted, the legacy environment variable below is used. With `authRequired: false`, the configured expression is not used. Shell operators, other executables, and other subcommands are rejected when the config loads.

Keep secrets out of the command text. Pi includes the command verbatim in resolver errors, so a command that embeds a token can leak it into logs and notifications. Read the key from a file or a credential manager instead.

Alternatively, set:

```bash
export CLIPROXYAPI_API_KEY=your-key
```

## Commands

```text
/cliproxyapi config [provider|add]        # select/add/delete providers & edit isolated settings
/cliproxyapi config connection [provider] # open endpoint, API interface, and auth editor
/cliproxyapi provider [provider]          # enable/disable models (Vim shortcuts + regex bulk selection)
/cliproxyapi status [provider]            # show snapshots, API interface, capabilities, and counts
/cliproxyapi refresh [provider]           # refresh models and metadata, then update pi immediately
/cliproxyapi refresh models [provider]    # refresh CLIProxyAPI availability only
/cliproxyapi refresh metadata             # refresh models.dev metadata only
/cliproxyapi aliases [provider]           # show unmatched model IDs for metadata aliases
/cliproxyapi models [provider]            # inspect effective model settings and set bounded overrides
```

## Enable and disable models (`/cliproxyapi provider`)

Run `/cliproxyapi provider` (or `/cliproxyapi provider cpb`) in Pi TUI mode to enable or disable models for a provider. Disabled models are stored in that provider's `disabledModels` denylist, so newly discovered upstream models default to enabled.

Vim and regex shortcuts:

- Navigation: `j`/`k` (down/up), `gg`/`G` (top/bottom), `Ctrl+d`/`Ctrl+u` (half-page), `H`/`M`/`L` (viewport top/mid/bottom), `n`/`N` (next/previous match).
- Regex filter: `/` enters live regex mode (supports smart-case patterns like `-(low|medium|high|xhigh)$` or `/pattern/flags`); `Enter` locks the filter into Normal mode; `Esc` clears the filter; `C` clears the active filter in Normal mode.
- Visual & multi-mark selection: `v`/`V` selects a contiguous visual range; `m`/`Tab` marks rows across searches; `*`/`Ctrl+a` marks all matched rows; `u` clears marks.
- Toggle & bulk actions: `Space`/`Enter` toggles target (visual range, marked rows, or cursor); `e`/`d` enables or disables target; `a` enables all regex-matched rows; `x` disables all regex-matched rows; `i` inverts all regex-matched rows; `R` enables every model in the provider.
- Save & exit: `w`, `s`, or `Ctrl+s` saves to global config and updates the live Pi provider immediately without requiring `/reload`; `q` or `Esc` exits.

## Metadata aliases

Aliases affect metadata only. The package still sends the original CLIProxyAPI model ID to the proxy.

When `/v1/models` reports a canonical owner such as `openai`, the package uses that provider's metadata even if models.dev lists the model under several providers. Noncanonical owners can embed a provider hint, so `feedmob-opencode-go` resolves to `opencode-go` when that provider publishes the model. If ownership is still unresolved, the package uses OpenRouter metadata by default when there is exactly one matching OpenRouter entry. Set `metadataFallbackProvider` to another models.dev provider ID, or to `null`/`"none"` to disable this fallback. Legacy metadata caches without source-provider identity are ignored in favor of the bundled provider-qualified catalog until metadata is refreshed. Add an alias when CLIProxyAPI's reported owner or fallback does not match the provider whose limits and pricing apply to your setup.

Add global aliases to:

```text
~/.pi/agent/pi-cliproxyapi-provider/config.json
```

Add project aliases manually to:

```text
.pi/pi-cliproxyapi-provider/config.json
```

Project config reads `metadataFallbackProvider`, `modelAliases`, and `modelOverrides`; other fields are ignored.

```json
{
  "metadataFallbackProvider": "openrouter",
  "modelAliases": {
    "claude-opus-4-6-thinking": "anthropic/claude-opus-4-6",
    "gpt-5.6-sol": "openai/gpt-5.6-sol"
  },
  "modelOverrides": {
    "gpt-5.6-sol": {
      "contextWindow": 512000,
      "maxTokens": 32768
    }
  }
}
```

## Model inspector and overrides

Run `/cliproxyapi models` in Pi TUI mode to inspect the models in the current CPA snapshot. The selector shows the effective API, reasoning mode, and context window. The detail view also shows input modalities, cost, thinking levels, and the compatibility values that Pi will publish.

Only `reasoning`, `contextWindow`, and `maxTokens` are editable. Values are constrained to safe presets; choose `auto` to remove an override and restore the derived value after reload. API routing and compatibility stay provider-owned: Codex GPT models remain on `openai-responses` and Claude models on `anthropic-messages`, while the CLIProxyAPI workaround publishes `supportsStrictMode: false`.

For CPA Responses requests, the extension also applies the Codex-compatible function-tool wire contract used by `pi-codex-conversion`: each function tool explicitly carries `strict: null`. This preserves optional tool arguments such as `interactive_shell.listBackground` without replacing CPA authentication, transport, discovery, or streaming with the ChatGPT-backed `openai-codex-responses` provider.

Saving writes the project config and reloads Pi. Project overrides take precedence over global overrides field by field; choose `auto` to remove an override.

## Snapshots and startup

```text
CPA /v1/models:      local snapshot at startup, then a background refresh
models.dev metadata: persistent local snapshot, refreshed manually
```

Snapshots live under:

```text
~/.cache/pi-cliproxyapi-provider/
```

Startup registers the provider immediately from the last-known-good local snapshots. It then refreshes CLIProxyAPI availability in the background with a short timeout and updates the provider dynamically if the model list changed. On a first run, Pi registers a placeholder until background discovery succeeds. Startup never fetches `models.dev`; it uses the persistent local metadata snapshot or `data/models-dev-fallback.json` when no snapshot exists.

Manual refreshes update the running provider immediately; `/reload` is not required. Failed refreshes retain the last-known-good data independently for each source.

A scheduled GitHub Actions workflow checks the bundled fallback catalog daily. When it changes, the workflow validates the package, bumps the patch version, commits the update, and starts the normal release workflow. Maintainers can also update the catalog locally with:

```bash
npm run update:models-dev
```

## Test

```bash
npm test
```

## Release

Changing the `package.json` version on `master` automatically creates a matching Git tag and GitHub Release, generates release notes, and publishes the package to npm. Changed daily models.dev catalogs also produce automatic patch releases through the same workflow. See [RELEASING.md](RELEASING.md) for authentication, versioning, verification, and troubleshooting.
