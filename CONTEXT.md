# Pi CLIProxyAPI Provider

This context defines the language for the pi package that registers one or more CLIProxyAPI providers as pi model providers. It keeps each provider's available model IDs separate from the metadata used to describe them in pi.

## Language

**CLIProxyAPI instance**:
One CLIProxyAPI server at a base URL exposing OpenAI, Gemini (`/v1beta`), Anthropic (`/v1/messages`), Codex/Grok (`/v1/responses`), or mixed compatible API interfaces.
_Avoid_: Backend, proxy group, provider fleet

**provider name**:
The pi registry name for an isolated CLIProxyAPI provider configuration (such as `cpa`, `cpb`, `cpc`), defaulting to `cpa`. Each configured provider has an isolated endpoint, API interface, authentication, model filter, and options.
_Avoid_: Instance name, package name

**model discovery endpoint**:
The `GET <baseUrl>/models` (or `GET <root>/v1beta/models` when pinned to `google-generative-ai`) endpoint on the CLIProxyAPI instance.
_Avoid_: Management API, config API

**available model**:
A model ID returned by the model discovery endpoint. Newly discovered models default to enabled unless listed in the provider's `disabledModels` denylist.
_Avoid_: Supported model, known model

**model metadata**:
Capability, limit, modality, and cost facts about a model. The package gets model metadata from models.dev and explicit config, not from CLIProxyAPI discovery.
_Avoid_: Model config, model data

**metadata alias**:
A config entry that maps an available model ID to a models.dev canonical ID for metadata lookup only. It never changes the model ID sent to CLIProxyAPI.
_Avoid_: Rename, route alias

**registered pi model**:
An available model enriched with model metadata and passed to `pi.registerProvider()`. Its `id` remains the original CLIProxyAPI model ID.
_Avoid_: models.dev model, alias model

**CPA model snapshot**:
The last successful response from the model discovery endpoint. Startup registers it immediately, then attempts a short background refresh and dynamically updates the provider when availability changes.
_Avoid_: Provider cache, model metadata cache

**model metadata snapshot**:
The persisted `models.dev/models.json` catalog. It does not expire automatically and changes only through an explicit refresh. When no snapshot exists, startup uses the bundled snapshot.
_Avoid_: CPA cache, discovery cache
