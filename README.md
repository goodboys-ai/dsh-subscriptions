# DSH Subscriptions

[![npm version](https://img.shields.io/npm/v/dsh-subscriptions)](https://www.npmjs.com/package/dsh-subscriptions) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Bring your AI subscriptions into [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). One plugin adds their models to the native picker and puts account controls and reported quota in **Settings → Subscriptions**.

## What it adds

- **Five subscription model sources:** Connect ChatGPT/Codex, Claude, Grok, GitHub Copilot, or Google Antigravity and choose their models in DSH's picker. These routes use account sign-in, without provider API keys.
- **Ollama Cloud key route:** Add the `ollama-cloud` route with an `OLLAMA_API_KEY` credential. The route ships no model catalog: configure it on the Settings → Subscriptions card, which fetches the cloud list, ticks the models to keep, and edits each one's display name, order, default reasoning effort, and local context window. The picker shows exactly the ticked list, so an unconfigured route offers no model. The card also edits the base URL, the credential reference, and the web search/fetch switch, and persists them under the DSH home directory. No OAuth sign-in. A hand-written `llm-pi-ai` route with the same id collides with this one: delete the manual block when enabling the plugin route. Stop sequences are unsupported on this route, consistent with the other adapters. Web search/fetch stay off until the card's switch is on (or a profile sets `ollama.web`), so untouched installs keep their existing web provider; a profile still pins them to `ollama-cloud`. Not ported from the standalone plugin: its transient-error reclassification, per-image request quotas, and per-model usage counts. See the [key-route note](.agents/notes/implemented/provider/2026-10-10-ollama-cloud-key-route.md).
- **Account and model control:** Refresh catalogs and choose visible models. For Codex, Claude, Grok, Copilot, and Antigravity, manage multiple accounts and same-provider pools. Pools can use available quota to select an account and fail over before a reply starts. See [account management](docs/account-management.md).
- **Quota while you work:** See reported usage windows and reset times on provider cards and in an optional session-footer pill. The same view reads OpenCode Go and Kimi Code usage through keys already configured in **Settings → Models** (their model routes remain built into DSH), Ollama Cloud usage through its `OLLAMA_API_KEY` credential (its route ships in this plugin), and Magpie's subscription allowances through its gateway. Kimi membership level and Extra Usage wallet appear when reported; an optional profile lookup never hides valid quota or swallows cancellation. The direct GitHub Copilot adapter has no usage endpoint.
- **Provider tools:** Use Codex web search, Magpie-routed web search, Grok X search, ChatGPT or Grok image generation and editing, and Grok video generation when the matching provider is enabled.

## Screenshots

Captured against DSH 0.2.0-rc.2 and 0.2.1-rc.5 in the web UI with a local stub serving frozen provider responses, so each image shows a product state rather than a real account. Identities in the images are fabricated, and the quota percentages, catalogs, and reset countdowns are sample data.

### Subscriptions

Per-provider quota windows, account controls, and the status-bar display preference live in **Settings → Subscriptions**.

![Subscriptions settings page](docs/images/subscriptions.png)

### Model selection

Logged-in providers join the session model picker with their live catalogs.

![Model picker with subscription models](docs/images/model-picker.png)

Models that advertise reasoning levels get an **Effort** selector in the same menu. Levels and defaults come from the provider's live catalog; without discovery Codex falls back to a built-in list, and a configured default overrides either.

![Reasoning effort selector](docs/images/model-effort.png)

Codex models whose catalog advertises the fast tier get a **Speed** toggle in the composer's tool row: Standard or Fast, remembered separately for each model across restarts. Claude Opus 5.5, Fable 5.2, Mythos 5.2, and Opus 5 (including dated snapshots) offer the same toggle and `/fast` command. Claude Fast uses `speed: "fast"` and bills usage credits; refusals fall back to Standard with a per-account, per-model cooldown. See [Claude fast mode](docs/claude-fast-mode.md).

![Speed toggle with the Standard/Fast menu open](docs/images/speed-toggle.png)

**Settings → Subscriptions → provider → Manage** edits account aliases, pool participation, model allowlists, and the per-model effort, subagent speed, context, and tool settings. A context value only lowers the window a session plans against, never above what the provider advertises; Codex and Claude support it, and it does not enlarge the API's capacity. Without an override, Codex uses a 128k local context budget and reserves 8192 tokens for output; neither value is sent as a new Codex API limit.

For Codex, **Subagent default speed** applies to subsequent subagent requests using that model, regardless of the parent model. An explicit Speed choice in the subagent session overrides the saved default, and a parent's choice never propagates. Claude subagents start at Standard unless explicitly overridden in that child session; the saved subagent defaults remain Codex-only. The default and model-bound composer choices survive restart; legacy model-less session overrides do not. Fast still requires current model support. Model-persisted choices can carry into subsequent sessions, while sibling subagent sessions without an explicit or model-persisted choice use Standard.

![Model settings](docs/images/model-settings.png)

![Provider tools](docs/images/provider-tools.png)

Final Antigravity `inlineData` images become durable, attachment-backed image blocks in both streaming and JSON responses, with ordered text and replay signatures. Intermediate thought sketches are not answer attachments. Image output requires the host attachment store; malformed images, disabled media types, missing storage, and host admission failures stop the attempt instead of being silently discarded or charged as an account failure. See [Antigravity output images](docs/antigravity-output-images.md).

### Quota while you work

The composer's stats row gains a **provider usage** pill showing the used percentage and reset window for the provider of the session's current model. It shows at most one provider; switching to a non-subscription model keeps the most recent subscription selected in the mounted conversation view, or stays hidden if there is none. **Always show** instead rotates through the providers that report usage every 10 seconds while the current model has no quota source, so the pill never disappears.

One-shot and continuable subagent sessions show the same pill in the session header. It follows the last aggregated provider/model route reported by the latest completed turn-tail and hides when that attribution is missing instead of retaining or rotating to another provider. Host aggregation can fold A→B→A into A→B, so this is not necessarily the request's literal final model. The route does not identify the account that served the request; the collapsed pill keeps the default-account and Magpie display rules described below. The header respects **Hidden** and does not use the composer's model-directory poll.

![Provider usage pill in the stats row](docs/images/usage-pill.png)

Click the pill to expand every provider and account that reports usage — the default account is starred, and the current provider is listed first. A provider with no usage endpoint, such as GitHub Copilot, has no row, and neither do accounts without a usage window. Antigravity previews only the current model's windows; the other model windows stay in a closed disclosure.

Opening or closing the pill checks every signed-in account with usage support. At most one cache-bypassing round starts per minute per account, including across tabs; concurrent views join the same round, and an idle repeat click reads the connection-local cache. Usage retry delays still apply, and badge checks never clear inference-pool health cooldowns. The Settings **Refresh** button remains the explicit retry-now action for one account. The pill shows a spinner while a round runs. A rejected check or a fulfilled snapshot marked `refreshFailed` keeps the last values with a warning until the affected accounts recover.

**Settings → Subscriptions → Status-bar style** keeps **Text percentages** as the default. **Compact quota bars** show only the explicit default account's unscoped 5-hour and 7-day windows with verified standard duration; other providers, model quotas, invalid percentages, and credit-only accounts retain the text display. The optional **Linear spending target** uses only a disclosed start or provider-verified fixed duration plus the next reset. Stale, aged, or failed observations hide the target without changing the last fill. Fill and marker colors follow the existing theme tokens and Standard, Relaxed, or Remaining preset.

Quota bars include a dark elapsed-time cursor whenever the provider's timing places the window in time, including at 0% used and for stale or old readings. Compare the colored fill (quota used) with the cursor (time elapsed); hover for the percentages and reset countdown. Standard coloring turns the fill orange when a fresh reading leads elapsed time by 10 points, and Relaxed uses 15; 90% used turns it red and takes priority. Windows without known timing omit the cursor, and a stale or old reading keeps its cursor without a pace warning. Choose Standard, Relaxed, or Remaining colors in **Settings → Subscriptions**. The separate **Quota percentages** preference switches Settings and the status bar between used and remaining values. Warning colors always describe the raw used share; missing, non-finite, or out-of-range readings stay unknown.

![Usage dialog with elapsed-time cursors](docs/images/usage-badge.png)

#### Codex usage limit resets

The Codex account card shows banked full-reset credits and their expirations in a closed disclosure. A failed optional lookup reports an error without hiding ordinary quota windows. **Use…** selects the earliest-expiring available credit and requires a fresh unscoped weekly reading of at least 80%, or, on Plus, Team, or Business Standard, a fully exhausted 5-hour allowance with the selected credit expiring within 72 hours. Pro plans use the weekly reading only, Go plans the monthly reading only, and an unknown plan is refused. Confirmation expires after 60 seconds; the server rechecks the same credit, plan, expiry, and fresh usage before submission, and `nothing_to_reset` is reported without locking later attempts.

One reset consumes one credit and resets the plan-covered allowance: the weekly limit on Plus, Team, Business, or Pro; the 5-hour limit on Plus, Team, or Business Standard when the 5-hour exception applies; and the monthly window on Go. This interface cannot undo it. An unconfirmed outcome blocks further redemption for that account in the current host process. Restarting clears that block, but must not be used to bypass it: check credits and limits in Codex before retrying, because the first submission may already have spent a credit. The private endpoint is covered by offline fakes, not live-account checks. See the [manual reset decision](.agents/notes/implemented/provider/2026-10-04-codex-manual-reset.md) for the retry boundary and verification limits.

#### Claude usage limit resets

The Claude account card shows banked limit resets from Anthropic's `cedar_ember` program, in the same closed disclosure Codex uses. It lists one row per grant, not one per credit, and the summary counts remaining resets by summing `resetsLeft` over grants that are neither expired nor paused. Each row states whether that grant is available, not yet usable, paused, exhausted, or expired, with its remaining count and when it lapses. That time is the grant's expiry: it is not a window reset and does not move the elapsed-time cursor.

This is **display only**. `claimable` is shown as data on a text row, and the page has no control that spends a Claude reset, because the response shape is not an Anthropic contract. An ineligible account, a grant-less block, or a rejected optional query leaves ordinary session and weekly windows untouched and shows no list; a failed lookup shows a fixed sentence rather than the provider's text. No live account was used to verify what Anthropic returns. See [the evidence and limits](docs/claude-banked-resets.md) and the [display decision](.agents/notes/implemented/provider/2026-10-08-claude-banked-reset-display.md).

## Install

Current source is tested with DSH `0.1.7-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.4`, and `0.3.0-rc.5`. The package's peers admit `>=0.1.7-rc.2 <0.4.0-0`: untested versions inside that range install but are unsupported, and versions outside it need an explicit `dsh plugin allow-version` exemption. `dsh plugin add` checks those ranges with `includePrerelease` semantics, so the admitted set covers every host build from `0.1.7-rc.2` through the whole `0.3.x` line, prereleases included, and blocks the `0.4.0` line. See [docs/compatibility.md](docs/compatibility.md) for the support window and [docs/testing.md](docs/testing.md) for the test layers. With `dsh` available, install the plugin into the web profile from npm:

```sh
dsh plugin --profile web add dsh-subscriptions
```

Or from GitHub source:

```sh
dsh plugin --profile web add github:goodboys-ai/dsh-subscriptions
```

Git installs run this package's `prepare` script to build the host and browser bundles. If a Git install stops with `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` (DSH `0.1.7-rc.2` does this by default), add this package to the web profile's `pnpm-workspace.yaml` (`~/.dsh/profiles/web/` unless `DSH_HOME` is set) and repeat the command:

```yaml
allowBuilds:
  'dsh-subscriptions': true
```

(If a previous Git install used the old scoped name, replace its `allowBuilds` key with the one above.)

Restart `dsh web` after installation. Open **Settings → Subscriptions** to connect providers, manage accounts and model lists, and inspect available quota. The session footer quota pill can be shown or hidden there for the current browser. OpenCode Go, Kimi Code, and Ollama Cloud cards show usage when their API keys are configured. Magpie-backed provider cards appear when its local gateway answers, or when a remote gateway key is configured.

To update an installation, run the same `dsh plugin --profile web add` command again and restart `dsh web`.

Without a version suffix, the npm command installs the `latest` dist-tag and the GitHub command installs the current default branch at install time. Pin a release by appending `@<version>` to the npm spec or the tag to the GitHub spec (`#vX.Y.Z`); see the [release policy](docs/compatibility.md#plugin-versioning).

## Verification and limits

CI builds, tests, and boots a packed tarball on all supported DSH versions; it does not run the GitHub source install's `prepare` step. Offline provider tests check recorded API responses, so a passing CI run cannot prove that a provider still accepts live sign-in or model requests. See [testing](docs/testing.md) for the checks and their limits.

- **ChatGPT/Codex, Claude, Grok, GitHub Copilot, and Google Antigravity:** The port includes the tool-message and icon fixes tracked in [upstream issue #117](https://github.com/V1ki/dsh-plugin-subscriptions/issues/117). A manual check in an isolated `0.1.7-rc.2` web profile found the client bundle served and the auth and usage-status RPCs answering. Live sign-in and model requests on the supported DSH lines remain to be checked.
- **OpenCode Go and Kimi Code:** Live usage responses were verified. Their API keys stay on the DSH host; the browser receives configured status and quota windows, not the keys.
- **Ollama Cloud:** Unit and fixture coverage only (chat wire, discovery mapping and wire-id normalization, the settings store and its RPC endpoints, usage parsing, web providers, host E2E fixtures). The card's rendering has no browser test. Live chat, listing, usage, and web calls against `ollama.com` remain to be verified with a real key.
- **Magpie:** Offline tests and the host E2E use fabricated gateway responses. The reader also parsed a local Magpie `0.1.4340` quota reply successfully, and the built search provider returned content and a native citation through a local Magpie `0.1.5860` gateway. Remote gateway keys and restricted-key permissions were not exercised. The browser receives account labels and quota windows, never the gateway key or Magpie's upstream vendor credentials.

The plugin follows DSH network settings. Its former proxy configuration and UI have been retired; an old plugin proxy config file is ignored.

## Claude prompt-cache TTL

Set `claudePromptCacheTtl: '5m'` (default) or `'1h'` in the plugin config and restart DSH. The Claude **Manage** dialog can override this for the Claude route: its "Prompt cache lifetime" picker offers Follow config, 5 minutes, or 1 hour, and a saved choice applies from the next request without a restart. Follow config leaves the config value in charge. This affects Claude only; other providers keep their own caching. Five minutes omits the wire `ttl` field, preserving the existing request. One hour adds `ttl: "1h"` to the tools+system prefix and up to three conversation breakpoints. All marks share one TTL: Anthropic rejects a one-hour mark after a five-minute mark. Requests classified with `purpose` as compaction or session-title keep five minutes. Unclassified calls, including subagents and calls from hosts that do not supply `purpose`, follow the configured TTL. The TTL setting does not require a newer host capability or dependency.

Cache reads have the same API price for either TTL. One-hour writes are priced at 2× base input instead of 1.25×. They may pay off with reusable prefixes and 5–60-minute pauses; benefits depend on the workload and do not establish subscription quota savings. Frequent reuse within five minutes may not offset the higher write price. Claude Code requests one hour for its main subscription conversation; see [Claude Code's prompt-caching notes](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets).

Changing TTL on a cached conversation may rewrite the prefix. Upstream testing found that the first one-hour request after five-minute writes rewrote a conversation-tail prefix, while a system-only breakpoint could hit. A five-minute request can read a one-hour entry; a one-hour-marked read does not upgrade an existing five-minute entry's lifetime. These observations are not live-account verification of this fork.

## Claude request text and failed tool results

The Messages API rejects a request that carries empty or whitespace-only text, or a cache mark on such text. A failed `tool_result` must contain text and nothing else; whether the API accepts whitespace-only text there is not established, so this plugin sends a failed result as one non-blank string. Blank system, user, and assistant text is left out of the request, and a cache mark that would land on blank text moves to the nearest earlier block that can carry it. A tool result is data: a successful result keeps its whitespace, and a failed result's images are placed after the `tool_result` blocks of the same user message. A conversation the API cannot answer as it was meant is refused locally with `INVALID_REQUEST` and is not posted: one with no content, one whose blank first or last user-side turn would leave an assistant message at that end, one that ends with an assistant message a Claude 4.6 or later model refuses, or one whose last assistant text ends with whitespace, on every model. A blank-only block is omitted; a non-blank block that merely ends with whitespace is kept and, when it is the last sent text of a prefill, triggers that refusal. Stored history is not modified. These rules do not replay thinking blocks; that remains a separate pending decision.

## Usage coloring

**Settings → Subscriptions → Usage coloring** offers one browser-local dropdown:

- **Standard** (default): yellow when used quota leads elapsed time by at least 10 percentage points.
- **Relaxed**: yellow at a lead of at least 15 points.
- **Remaining quota only**: no yellow pace warnings.

Every preset shows reported usage of 90% or more in red, before considering pace. For example, 40% used after 25% of a window is a 15-point lead, not a consumption forecast. Preferences apply to all meters, survive reloads and synchronize across tabs of the same origin. They change display only, never account routing or quota enforcement.

A vertical marker shows elapsed time for an explicit valid start/end interval, a provider-verified fixed duration, or a display-only start inferred from an explicitly named period. Inferred starts draw only the marker and never enable pace coloring. A session/weekly label alone does not establish a fixed window; rolling or otherwise unknown intervals have no marker. Claude's recognized five-hour/seven-day buckets and Codex's reported quota durations supply fixed-window metadata. Unknown timing falls back to green below 90%, without a marker or yellow warning.

The marker depends on the window's timing alone, not on the reading: it stays at 0% used, for an invalid percentage, and when a refresh failed or the reading is more than five minutes old. Such a reading is not set against the current time, so it gets no yellow pace warning and its tooltip omits the ahead/behind comparison. It retains the last reported green/red color with an accessible stale label; refresh to confirm it. Once the reset time has passed the window has no position and the marker disappears. Invalid percentages show an unavailable state without a fabricated fill. Tooltips explain remaining quota, time progress and reset countdown where available. See the [decision record](.agents/notes/implemented/architecture/2026-10-01-usage-pace-colors.md) and the [cursor note](.agents/notes/implemented/architecture/2026-10-06-usage-cursor-timing-only.md) for rationale and verification limits.

### MiniMax subscription usage

Configure `MINIMAX_API_KEY` for the global service or `MINIMAX_CN_API_KEY` for China, using DSH's standard model-key configuration. The plugin reuses those credential references; no separate subscription ref is required. Quota reads require subscription keys, not `sk-api-*` pay-as-you-go keys. The plugin reads the region's `/v1/token_plan/remains` endpoint and displays finite per-model quotas with API-provided start/end times. It does not add model routing or OAuth login. Rows are labelled with the model name, and the plugin shows the windows the API returns for each model. MiniMax documents a five-hour and a weekly window for non-video models and only a weekly one for video. Standard (non-video) models on time-based plans report an explicit remaining percentage beside zero counts, and that percentage is enough for a row. Unlimited, boosted-above-100% and unsupported quotas are omitted (a status-3 row also covers a model the plan does not include); if none remain, the card reports unavailable rather than inventing a percentage. Explicit remaining percentages take priority; older responses follow the official CLI's remaining-count compatibility convention. No live-account response was used in verification, so a missing model may still come from the account or the plan rather than from this plugin.

### Magpie subscription usage

The plugin reads `GET /v1/magpie/quotas` and groups the reply by Magpie's actual provider ids. Settings renders one card per provider, such as **Codex (Magpie)** or **Claude Code (Magpie)**, with that provider's accounts, plans, and read failures below it. Per-account observation times drive meter freshness. Window labels retain only model or shared-pool scope; they do not repeat the provider and account. The same hierarchy joins the status-bar usage dialog, which reuses one Magpie reply for every account. A current Magpie model selects the most recently serving provider for the compact pill.

Settings previews four rows per account and keeps the rest in an accessible disclosure. Refreshing any Magpie-backed provider uses `asked=1` to refresh the gateway's whole allowance report; polling still uses the ordinary cached path. The integration adds no model route and never reads Magpie's upstream vendor credentials. Magpie owns vendor access and quota caching. Balances, split credits, text statuses, and counted allowances appear as text rather than fabricated percentage meters. Unlimited and invalid percentage rows have no meter. Gateway-provided labels, balances, and credit text reject C0 control characters and values longer than 1000 characters; a long provider error still marks the read failed without being copied into the UI.

A reported `startsAt` drives the real window cursor when available. Explicit numeric periods such as five hours, seven days, and 24 hours supply fixed-window metadata for the cursor and pace coloring. Month uses a 30-day display-only start for its cursor but never enables pace. `resetSecs` supplies a reset time when `resetsAt` is absent. Custom windows without a disclosed or named duration keep their reset and credit information but have no fabricated cursor.

A running gateway at `http://127.0.0.1:3425` is detected through `/api/hello` and needs no key. The default base URL is `http://127.0.0.1:3425/v1`. For a remote gateway, set the plugin's `magpie.baseURL` (with or without `/v1`) and configure `MAGPIE_GATEWAY_KEY` in DSH credentials. `magpie.apiKeyRef` overrides that credential reference. A remote read requires HTTPS and its gateway key; if the key has model, account, or budget restrictions, Magpie must also allow it to see quotas. URLs with embedded credentials, query strings, or fragments are rejected, and redirects are not followed.

Set `magpie.web: true` in the plugin config to offer **Magpie** as a native DSH web-search and page-fetch provider, then select it in **Settings → Web search and fetch**. Without that opt-in the providers stay registered but report unavailable, so DSH keeps selecting whatever provider the profile already used. Selecting Magpie attempts the configured gateway directly and reports any connection failure at search time; remote gateways remain configuration-gated. Once enabled, a profile that leaves `searchProvider` unset while several providers are available must choose one explicitly because DSH reports `WEB_PROVIDER_AMBIGUOUS`.

The provider calls Magpie's `/mcp/magpie/web-search` endpoint and leaves upstream search routing and vendor credentials to Magpie. It uses the same base URL and gateway credential as quota reads; a remote key must also have web-search MCP access, and non-loopback search gateways must use HTTPS. Both JSON and finite SSE MCP replies are accepted; SSE is read to EOF, so a long-lived stream that stays open after answering is not yet incremental.

Magpie currently returns search results as text with numbered HTTP(S) citations. The adapter preserves that text and extracts citations it recognizes; an unfamiliar layout can therefore produce fewer source cards without discarding the answer. The same provider is also registered for `web_fetch`, preserving the final page URL, Markdown body, and Magpie's long-page truncation marker.

See the [gateway decision record](.agents/notes/implemented/provider/2026-11-23-magpie-usage-gateway.md) for the aggregation and security boundaries, and the [native search decision record](.agents/notes/implemented/provider/2026-12-09-magpie-native-web-search.md) for the MCP and citation-mapping choices.

## Development

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR workflow, test boundaries, and isolated DSH checks.

The tests and checks (unit and integration tests, the host-export and host contract checks, the boot smoke, and the host E2E) are documented in [docs/testing.md](docs/testing.md); the DSH support window and release process in [docs/compatibility.md](docs/compatibility.md).

The package is published to npm as `dsh-subscriptions`, starting with the first release under the new name (GitHub source installation remains supported). The `cordis.patch.yml` bundle entry and browser module ID use the same package name. Earlier releases were published as `@goodboys-ai/dsh-subscription-hub`; that name is deprecated and points here. If the old scoped package is installed, remove it before adding the new one — installing both registers the same adapters twice and breaks plugin load.

## Origins

This project started from [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions) at `090d964` under its MIT license and now includes upstream `0.9.5` (`75a8346`). The upstream English and Chinese READMEs are kept in [`docs/upstream-README.md`](docs/upstream-README.md) and [`docs/upstream-README.zh.md`](docs/upstream-README.zh.md).
