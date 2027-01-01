# Changelog

## v0.8.2 — 2027-01-01

- **A failing provider's model discovery no longer slows down the others.** Pool assembly is scoped per provider and cached per provider, so `owns`, `resolveModel`, and `stream` for Claude/Codex no longer wait on an unrelated provider's catalog. A discovery miss is remembered with exponential backoff (30s doubling to a 5-minute cap, honoring the endpoint's `Retry-After`), so a dead endpoint is not re-hit on every pool rebuild or picker poll. Caller aborts and missing/invalid credentials stay immediately retryable, a successful refresh clears the window, and a cached miss falls back silently to the last-known or built-in catalog instead of repeating the same warning. The Copilot VS Code version feed gets its own fixed five-minute failure window, bounded by a timeout because the resolve is shared across callers.
- **Catalog refreshes are guarded against stale completions.** A refresh that was invalidated in flight can no longer write back or seed a failure window onto a newer catalog, and the in-flight slot is only cleared by the request that owns it. Every shared catalog fetcher runs its token-refresh retry inside the coalesced promise, so a list joining a resolve-originated 401 inherits the renewal, a forced refresh can neither be swallowed by the negative cache nor write back after an invalidation, and one logical miss is recorded once. A transient token-endpoint failure is not a revoked login: it preserves last-known models and never clears the persisted catalog, and only two actual resource HTTP 401 responses confirm revocation.
- **Cached misses stay faithful to their cause.** A revoked Codex login keeps hiding its route through cached terminal misses, and a rejected Ollama key stays hidden on every poll, while a lone expired-token 401 stays immediately retryable so the token can be renewed. Fresh and cached failures return the same rows (last-known first, built-in only when nothing was discovered) and only the live failure warns, so the picker and pool membership agree within one outage. Caller cancellation never cools a provider down, even with a custom abort reason.
- **A stale usage rejection cannot clear a newer rate-limit marker.** `PoolUsageTracker` only deletes its `lastLimitedForceAt` marker when the rejecting request still owns the in-flight slot, so an old logged-out rejection no longer lets an extra forced refresh through the badge's minimum interval.
- **Upstream review advanced to `ea0354d` (2026-12-30).** Upstream's soft catalog expiry on the Settings force-refresh is deliberately not adopted: trying it here left non-default accounts serving stale catalogs after a forced refresh, so both Settings sites keep the hard clear. The usage quota-snapshot stack, per-account pool usage limits, and their dialog text stay pending an independent design. Upstream's usage stale-settlement commit was mostly already covered by this fork's `PoolUsageTracker` generation and sequence checks; its in-flight identity guard for the rate-limit marker deletion is the piece ported above.

## v0.8.1 — 2026-12-29

- **DSH 0.4.0-rc.2 support.** The gated window is now `0.2.2-rc.5`, `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2`; `0.4.0-rc.1` stays as the newest minor line's transition entry. DSH peers remain `>=0.2.2-rc.5 <0.5.0-0`, and the `cordis` and `schemastery` peers are unchanged because `0.4.0-rc.2` declares the same floors as `0.4.0-rc.1`. All four versions passed the full build/test/host-export/host-contract matrix and the same tarball's boot smoke and host E2E.

## v0.8.0 — 2026-12-27

- **DSH 0.4.0-rc.1 support.** The gated window is now `0.2.2-rc.5`, `0.3.0-rc.5`, and `0.4.0-rc.1`: a fourth minor line arrives, so the oldest line `0.1.7-rc.2` leaves the window and this release drops DSH support, which is why it is a minor. `0.3.0-rc.4` also leaves, because a middle minor line keeps only its newest gated RC. Peers move to `>=0.2.2-rc.5 <0.5.0-0`; `0.4.0-rc.1` declares cordis `~4.3.0` and schemastery `~3.21.0`, which the pin check requires verbatim. Development dependencies are pinned at the new floor `0.2.2-rc.5`.
- **The host contract accepts a service owner that moved between host generations.** DSH 0.4 moved the `commandUi` service's declaration from `dsh-client-ui-commands` to the new `dsh-client-commands` package, which `dsh-client-ui-commands` still provides through its base class. The manifest names both packages, the check accepts either and skips an owner the version does not ship, and the runtime is unchanged: the plugin still injects `commandUi` and still imports `CommandUiContract` through `dsh-client-ui-commands`'s re-export. This closes the nightly `next-host` finding (issue #94).
- **Upstream review advanced to `6032ca2` (2026-12-27).** The in-place `lib/` build fix was already this fork's behavior; the usage-dashboard hover memoization stays pending with that dashboard's design; upstream's own 0.4.0 admission and its lightning Speed-menu toggle are not adopted, since this fork versions on its bounded-range policy and its Speed control is its own implementation.

## v0.7.4 — 2026-12-23

- **DSH 0.3.0-rc.5 support.** The gated window is now `0.1.7-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.4`, and `0.3.0-rc.5`; `0.3.0-rc.3` leaves it because the newest minor line keeps at most two gated RCs. DSH peers remain `>=0.1.7-rc.2 <0.4.0-0`, and the `cordis` and `schemastery` peers are unchanged because `0.3.0-rc.5` declares the same floors as `0.3.0-rc.4`. All four versions passed the full build/test/host-export/host-contract matrix and the same tarball's boot smoke and host E2E.
- **Codex Persistent maps to the subscription wire effort `disabled`.** Persistent stays in discovery and the picker, matching the Codex CLI, but the Responses request sends `disabled`. Saved `ultra` selections still send `max`.
- **A premature chat-completions `[DONE]` is `STREAM_CLOSED`.** `[DONE]` without a finish chunk is the same truncated stream as EOF: open blocks no longer close silently. Streams that carry a finish chunk terminate unchanged.
- **Upstream review advanced to `95526aa` (2026-12-23).** The system-proxy feature and its follow-up fixes are not applicable because this fork uses host-managed network routing. The Google AI Ultra usage display stays pending with that provider's migration design; the `formatCompactTokens` unit-promotion helper has no counterpart in this fork's rewritten client.

## v0.7.3 — 2026-12-22

- **Claude requests no longer send blank text or illegal failed tool results.** Empty or whitespace-only system, user, and assistant text is left out of the Messages request. A cache mark that would land on blank text moves to the nearest earlier block that can carry it. A failed tool result is sent as one non-blank string, and its images follow the `tool_result` blocks of the same user message. A conversation the API cannot answer as it was meant — no content, a blank first or last user turn that would leave an assistant message at that end, a prefill a Claude 4.6+ model refuses, or a prefill whose last assistant text ends with whitespace on any model — fails locally with `INVALID_REQUEST` and is not posted. Stored history is not modified.
- **Upstream review advanced to `9f3e48d` (2026-12-22).** The twelve non-merge commits in `6e925757..9f3e48d` are Claude wire fixes and their tests; the three merge commits add no independent change. Thinking-replay behavior stays a separate pending decision, because this fork still does not replay thinking blocks.

## v0.7.2 — 2026-12-18

- **DSH 0.3.0-rc.4 support.** The gated window is now `0.1.7-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.3`, and `0.3.0-rc.4`; `0.3.0-rc.2` leaves it because the newest minor line keeps at most two gated RCs. DSH peers remain `>=0.1.7-rc.2 <0.4.0-0`, and the `cordis` and `schemastery` peers are unchanged because `0.3.0-rc.4` declares the same floors as `0.3.0-rc.3`. All four versions passed the full build/test/host-export/host-contract matrix and the same tarball's boot smoke and host E2E.

## v0.7.1 — 2026-12-16

- **DSH 0.3.0-rc.3 support.** The gated window is now `0.1.7-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.2`, and `0.3.0-rc.3`; `0.3.0-rc.1` leaves it because the newest minor line keeps at most two gated RCs. DSH peers remain `>=0.1.7-rc.2 <0.4.0-0`, with no dependency floor changes. The `cordis` and `schemastery` peers explicitly list `~4.2.1` and `~3.20.1`, the floors DSH `0.3.0-rc.3` declares: the pin check requires every gated host's complete tilde range verbatim, and the resolved SemVer set is unchanged because `~4.2.0` and `~3.20.0` already covered those patches. All four versions passed the full build/test/host-export/host-contract matrix and the same tarball's boot smoke and host E2E.

## v0.7.0 — 2026-12-14

- **Copilot image requests recover from HTTP 413.** Both Copilot wires cap and downscale outgoing images, cancel the rejected response body, and hand the host an image-offload request. Multi-image requests offload at most N−1, choosing the oldest images whose bytes cover roughly half the retained budget, so the newest image retries alone; four equal images therefore offload two, not three. Each further 413 repeats this reduction through 8→4→2→1→0; an image set with nothing left returns the original HTTP 413. Claude's proactive budget and replay behavior are unchanged.
- **Long quota cooldowns are re-examined with fresh usage.** Account-wide quota parking is capped internally at one hour while the provider's real reset stays the retry hint. Only fresh, applicable post-failure evidence clears a long park, with record identity and a post-lookup health recheck; short bursts, model-scoped, authentication, and mixed blockers stay in force. Every attempt rechecks health and current exhaustion, so an account that becomes 100% during a slow sibling lookup is never called. Paid-credit spillover remains disabled.
- **Codex reset credits use the selected card and its plan coverage.** The 5-hour exception requires an exhausted 5-hour window, a selected credit expiring within 72 hours, and Plus/Business coverage; Pro is weekly-only, Go monthly-only, and unknown plans fail closed. The ticket is rechecked against the same credit, expiry, plan, and fresh usage before submission, and `nothing_to_reset` is a non-locking no-op.
- **Settings reopen cannot act on stale state.** A cold or pending status disables account actions and reads no usage; a failed status drops the preview and clears any acknowledged reset; switching connections discards the old preview, ticket, and late responses.
- **Usage checks are coordinated and optionally compact.** Opening or closing the pill starts at most one cache-bypassing round per account per minute, shared by sibling views and across tabs, with a spinner, warning, and last-known values on failure. Badge checks no longer clear inference health. An optional compact bar style uses only the explicit default account, verified 5-hour/7-day timing, and hides targets on stale or failed readings.
- **Upstream review advanced to `6e925757` (2026-12-14).** The Usage Dashboard, sidebar preference, Google AI Ultra migration, GLM/Qwen vertical slices, and the optional pool-cooldown switch remain separate pending decisions.

## v0.6.1 — 2026-12-14

- **DSH 0.3.0-rc.2 support.** The gated window is now `0.1.7-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.1`, and `0.3.0-rc.2`; `0.3.0-rc.1` stays as the newest minor line's transition entry. Peers remain `>=0.1.7-rc.2 <0.4.0-0`, with no dependency floor changes. All four versions passed the full build/test/host-export/host-contract matrix and the same tarball's boot smoke and host E2E.

## v0.6.0 — 2026-12-13

- **Claude Fast mode.** Opus 5.5, Fable 5.2, Mythos 5.2, Opus 5, and dated snapshots offer the Speed toggle and `/fast`. Fast requests use `speed: "fast"` and the required beta, while auxiliary purposes stay standard. Refusals fall back once to standard with account/model cooldowns; bounded private response classification preserves redacted errors and account-suspension priority. Claude subagents default to Standard, independently of Codex defaults.
- **Subagent usage headers.** One-shot and continuable subagent sessions can show the usage pill and dialog from the latest completed turn-tail's last aggregated route. Missing or empty attribution hides the header instead of retaining or rotating to another provider; the composer's existing behavior remains intact.
- **Kimi plan and wallet.** Usage cards and badges can show membership level and Extra Usage balance. Optional profile metadata never hides valid quota or cancels the request silently, numeric strings accept only decimal forms, and reset arithmetic must stay finite and safe.
- **Upstream review advanced to `f36de34a`.** Release-only commits and the sidebar preference are not adopted. Google AI Ultra migration and the GLM/Qwen provider vertical slices remain pending designs; Antigravity and the existing Kimi route stay unchanged.

## v0.5.0 — 2026-12-12

- **DSH 0.3.0-rc.1 support.** The gated window is now `0.1.7-rc.2`, `0.2.2-rc.5`, and `0.3.0-rc.1`; `0.2.0-rc.2` and `0.2.1-rc.5` leave it under the sliding-window rule, so this release drops DSH support and uses a minor version. Peers move to `>=0.1.7-rc.2 <0.4.0-0`, with `cordis` and `schemastery` covering all three supported minor lines.
- **Image requests.** DSH 0.3.0-rc.1 and the 0.2.3 alphas require both a hard byte limit and a preferred target. Older hosts still receive `maxBytes`. An explicit hard-limit failure stops the request before the original image can be sent.
- **Client compatibility.** The host contract check verifies the shell table and modules registered by the default Web composition. It checks public exports in the browser entry, including dynamically loaded primitives.
- **CI.** Each version builds with its CLI's Cordis and Schemastery minimums and the corresponding React runtime and types. The packed plugin still builds once against the window floor.

## v0.4.0 — 2026-12-10

- **Magpie allowance reporting joins Settings and the status bar.** Gateway replies are grouped by actual provider and account, with plan, reset, balance, text-credit, observation, and elapsed-window details preserved. Refreshes, stale states, and account disclosures use the same shared reply without exposing vendor credentials.
- **Magpie can supply native web search and page fetch, behind an opt-in.** Set `magpie.web: true` to let DSH route `web_search` and `web_fetch` through Magpie's MCP endpoint, with citations, Markdown pages, and long-page truncation state. Without that opt-in the providers stay registered but report unavailable, so a profile that never enabled Magpie keeps the host's existing provider selection. Once enabled, a profile that leaves provider selection unset while several providers are available must choose one explicitly because DSH reports `WEB_PROVIDER_AMBIGUOUS`.
- **Gateway handling is hardened.** Non-loopback gateways require HTTPS and a key with the required permissions, redirects are refused, credentials and upstream error text are redacted, and display labels and credit text reject control characters and oversized values. Remote cleartext credentials and duplicate account-key suffixes are rejected. Provider descriptions are available in English and Chinese.
- **Coverage includes the full DSH support window.** Tests exercise gateway response mapping, native provider registration and selection, MCP transport, cancellation, response limits, UI states, and host E2E fixtures.

## v0.3.13 — 2026-11-30

- **Copilot cross-provider histories are sanitized at the adapter boundary.** Chat Completions and Responses requests now reconcile missing, orphan, and duplicate tool calls, preserve tool-result pairing through spliced messages, normalize ids and JSON object arguments, drop empty messages, and honor discovered output-token ceilings without changing durable history.
- **Copilot Gemini accepts DSH tool schemas.** A Gemini-only schema sanitizer handles nullable unions, nested objects, local references, unsupported keywords, and duplicate tool names without mutating caller schemas or changing other Copilot models.
- **Upstream review advanced to `a48f740`.** Both Copilot fixes are ported while preserving redacted diagnostics and `hostFetch`. Upstream release mechanics are not adopted.

## v0.3.12 — 2026-11-27

- **Claude CLI absence is quiet again.** When no local Claude Code executable exists, version detection falls back to the bundled floor without logging the raw spawn error object or stack trace. CLI version and request behavior are unchanged.
- **Upstream review advanced to `3381cc1`.** DSH alpha support and its peer, development-floor, and new attachment-field changes are not adopted. The upstream bilingual documentation reorganization is snapshot-only here.

## v0.3.11 — 2026-11-24

- **Claude accepts tool-call ids imported from other providers.** Messages API requests now normalize refused ids to deterministic, bounded ids while preserving accepted ids and every tool_use/tool_result pairing. Normalization is request-local, collision-safe, and leaves stored history unchanged.
- **Model settings cannot hang on account context discovery.** Codex and Claude per-account context-limit lookups now use the same discovery timeout as the rest of the provider-settings RPC.
- **Upstream review advanced to `407256c`.** The Usage Dashboard, Grok window picker, unified settings page, and Antigravity default-disable feature remain pending designs. Grouped-model allowlist fixes, upstream release mechanics, and credit-funded routing changes do not apply to this fork.

## v0.3.10 — 2026-11-21

- **Responses output is preserved safely.** Explicit empty text is valid silent output, while declared but unassembled function calls now fail with `MALFORMED_RESPONSE` instead of being hidden by an empty text block.
- **Device authorization tolerates bounded transport failures.** Initial device-code requests retry up to three times and polling survives up to five consecutive transport failures. HTTP responses, cancellation, and malformed JSON are not retried; provider response text remains omitted.
- **Antigravity suspension is distinct from bad credentials.** Structured `TOS_VIOLATION` responses map to `ACCOUNT_SUSPENDED` with account-scoped pool cooldown, without exposing the provider body.
- **Codex local budgeting is less compaction-prone.** The default local output reservation is 8192 tokens and the default context window is 128k. Explicit per-model limits still win within account/catalog maxima; no new wire limit is sent to Codex.
- **Claude screenshots use a soft byte threshold.** Stored images above 1MB get a same-size request projection even when their edges already fit the 2000px hard limit. Stored attachments and offloaded history are not rewritten.
- **Badge and reset state survive visibility changes.** Hiding or emptying the badge closes its dialog without reopening it when accounts return. A reset completion message keeps its disclosure mounted after the last credit is used.
- **Upstream review advanced to `c58464c`.** Claude signed-thinking replay and deferred tools remain pending design work rather than an unsafe partial port; the upstream UI tabs/redesign and independent release mechanics are not absorbed into this fork.

## v0.3.9 — 2026-11-19

- **DSH 0.2.2-rc.5 support.** The gated window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.5`; RC4 leaves the window under the existing four-entry policy. Peers remain `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies remain pinned to `0.1.7-rc.2`. No runtime code or provider behavior changed.

## v0.3.8 — 2026-11-18

- **DSH 0.2.2-rc.4 support.** The gated window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.4`; RC3 leaves the window under the existing four-entry policy. Peers remain `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies remain pinned to `0.1.7-rc.2`. No runtime code or provider behavior changed.

## v0.3.7 — 2026-11-17

- **Media tool-call titles support incremental arguments.** Image and video toolviews read DSH RC3's incremental `args` while running, including prompt text and image-reference counts, and retain the legacy raw-JSON fallback on older hosts. Missing arguments produce an empty prompt, while malformed legacy JSON keeps its truncated raw first line.
- **Upstream review updated.** The ledger and bilingual source snapshots now cover `e2ed02b9`. Antigravity's `xhigh` grouping remains pending with the provider-native grouped-catalog design; the fork has no corresponding grouped model-registry path to patch independently.

## v0.3.6 — 2026-11-13

- **DSH 0.2.2-rc.3 support.** The gated window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.3`; RC2 leaves the window under the existing four-entry policy. Peers remain `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies remain pinned to `0.1.7-rc.2`. No runtime code or provider behavior changed.

## v0.3.5 — 2026-11-12

- **DSH 0.2.2-rc.2 support.** The gated window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.2`; RC1 leaves the window under the existing four-entry policy. Peers remain `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies remain pinned to `0.1.7-rc.2`.
- **Host positioning compatibility.** DSH RC2 removes the primitives `useAnchoredPosition` export. The usage dialog now uses the host hook when available and otherwise a local measured fallback that tracks scrolling, resizing, and panel size changes without crashing. Contract checks now accept all JavaScript quote styles for slot outlets and service registration; the other previously reported RC2 removals were checker false positives. A shared `subscriptionError()` boundary also keeps custom failure codes working when RC2 narrows the `LlmError` constructor's declared code type; runtime codes and error instances are unchanged.

## v0.3.4 — 2026-11-11

- **Upstream review recorded; no provider behavior changes.** The ledger and bilingual upstream README snapshots now cover `9d1415c0`. Antigravity's new grouped catalog and native quota-summary architecture remain an explicit open design decision. Codex automatic credit-funded routing after included quota exhaustion is deliberately not adopted: the fork has no user opt-in for paid spillover and keeps its existing >=100% account exclusion and failure-cache protections.

## v0.3.3 — 2026-11-08

- **Used or remaining quota display.** A browser-local **Quota percentages** preference switches Settings, meters, the compact badge, and expanded dialog between used and remaining values. It persists independently of visibility and color settings. Warning colors still use the raw used share; missing, non-finite, and out-of-range telemetry remains unknown rather than appearing as 0% used or 100% remaining.
- **Existing freshness semantics retained.** The port keeps the fork's `observedAt`, stale/failure retention, server-side cache sharing, and default account window summaries instead of adopting upstream's parallel client cache or replacing multi-account percentages with an account count.

## v0.3.2 — 2026-11-06

- **Antigravity output images.** SSE and JSON responses now persist final `inlineData` images as host attachment-backed blocks before emitting them, preserving order, thought signatures, replay, usage, and completion reasons. Intermediate thought sketches stay out of answers and replay. Invalid images, missing storage, and host admission failures report explicit errors.
- **Composer Speed persists per model.** Standard/Fast choices survive restart independently for each Codex model, separately from subagent defaults. Loading and saving reject stale model selections; legacy model-less RPC callers retain session-only overrides.
- **Pool failover honors empty responses and retry hints.** Empty completions switch without parking the member or leaking another member's wait into the terminal error, including an initial usage chunk. Codex Responses errors keep valid `retry-after` / `retry-after-ms` hints through member cooldowns without exposing provider text.
- **Opt-in normalized quota pacing.** `pool.strategy: quota_normalized` compares remaining quota against each window's elapsed-time fraction using reported durations. The default `quota_aware` strategy and absolute burn-rate scoring remain unchanged; all strategies preserve exhaustion and stale-cache guards.
- **Catalog and storage robustness.** Grok reasoning efforts sort weakest-first, Gemini labels are corrected only when the catalog ID and wire enum agree, and plugin-owned JSON stores accept a leading UTF-8 BOM without changing their malformed-file error paths.

## v0.3.1 — 2026-11-04

- **DSH 0.2.2-rc.1 support.** The gated support window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.1`. The older `0.2.1-rc.2` transition entry leaves the window under the four-entry policy. The peer range stays `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies stay pinned to the `0.1.7-rc.2` window floor.
- **Google dialog follows visible models.** The subscription usage dialog now applies the same Antigravity model visibility filter as Settings to previews, disclosure counts, and every account. Raw cached quotas remain available when visibility is restored after a failed refresh.
- **Known exhausted pool accounts cannot spend credits.** Both pool strategies skip members with an applicable usage window at 100% or above, including sticky members and post-failure fallbacks. Near-full members remain ordered fallbacks; when every usable candidate is exhausted, the request stops with refresh guidance. The expanded usage dialog warns when all displayed Codex accounts are exhausted.

## v0.3.0 — 2026-11-02

- **Cursor support removed (breaking).** The Cursor model route, Settings card, quota reader, account RPCs, model settings, and `cursor-transport` package export are no longer included. Install `dsh-subscriptions@0.2.3` to pin the last release with Cursor support.

## v0.2.3 — 2026-10-31

- **DSH 0.2.1-rc.5 support.** The gated support window now covers DSH `0.1.7-rc.2`, `0.2.0-rc.2`, `0.2.1-rc.2`, and `0.2.1-rc.5`. The previous `0.2.1-rc.2` release remains as a transition entry. The peer range stays `>=0.1.7-rc.2 <0.3.0-0`, and development dependencies stay pinned to the `0.1.7-rc.2` window floor.
- **Gemini 4 tool-call replay.** Antigravity now adds the required thought signature placeholder to unsigned foreign tool-call steps on Gemini 4 as well as Gemini 3, avoiding an HTTP 400 after a model switch. Model matching ignores case and surrounding whitespace and remains limited to verified versions.
- **Google usage follows visible models.** Settings hides Antigravity model-scoped quota windows for models removed from the picker while retaining account-wide windows. A distinct message distinguishes an empty filtered view from a provider that returned no usage windows.
- **Per-model subagent Speed defaults.** Codex model settings can save Standard or Fast for subsequent subagent requests. Explicit child choices override the default, parent choices do not propagate, and Fast remains subject to current model support. Saved defaults survive restart; session overrides do not.
- **Honest empty model lists.** Manage distinguishes no connected account, failed discovery, a genuinely empty catalog, and a filter with no matches. Saved visibility and subagent-speed rows remain editable when discovery is empty, and Manage stays closed while login or cancellation is busy.

## v0.2.2 — 2026-10-17

- **Composer Speed toggle stops polling.** The control calls `subscriptions-auth.speed` when the composer mounts, when its menu opens, when the session's selected model changes, and after `/fast` writes a tier. The model directory store pushes selection changes. A host without the store re-reads the directory locally and calls `speed` only after the selection identity changes. A mount that runs before the model service exists, or whose first read fails, tries again until that read succeeds, and stops after four attempts. A session whose model selection is unavailable stays hidden after one read. No provider protocol changed. The PR gate was green for build, tests, boot smoke, and host E2E on the supported window.

## v0.2.1 — 2026-10-17

- **DSH 0.2.1 support.** The gated support window moves to DSH `0.1.7-rc.2`, `0.2.0-rc.2`, and `0.2.1-rc.2`; `0.2.0-rc.1` leaves the window but still installs under the unchanged peer range `>=0.1.7-rc.2 <0.3.0-0`. DSH 0.2.1 renders its composer stats pills as dock entries instead of one shared stats row; the usage badge's own dock entry already shares that row, so the badge now sits beside the pills in place on 0.2.1 and keeps rendering into the stats row on older hosts.

## v0.2.0 — 2026-10-13

- **New provider: Ollama Cloud.** Add the `ollama-cloud` route with an `OLLAMA_API_KEY` credential. Chat, live model discovery, quota, and web search and fetch all run against `ollama.com`, with no OAuth sign-in. An unconfigured route offers no models.
- **The route ships no built-in models (breaking).** The picker shows only the models you tick on the Settings card, so an install that used the built-in three must tick them once; a profile can still pin a list with `Config.ollama.models`. The card fetches the cloud list and edits each model's display name, order, default reasoning effort, and local context window, plus the base URL, the credential reference, and the web switch.
- **Ollama Cloud quota reads `GET /api/balance`** as one Credits window.
- **Local context windows for Ollama Cloud and Claude.** A per-model value lowers the window a session plans against and is capped at the value the provider advertises; blank follows the provider. Claude resolves that cap per account, so a pooled model uses its smallest member's window. Codex already worked this way. The setting controls local history and compaction, not the API's capacity.
- **Time cursors for more key-provider windows.** OpenCode Go's monthly pool, Kimi's legacy monthly total, and Kimi's weekly summary row now show a cursor. These are display estimates (30 days, and 7 days for the Kimi summary), so the pace warning still reads only provider-verified timing. The Kimi weekly span comes from the official CLI's "Weekly limit" label plus one account whose summary reset matched `usages.limit_7d`.
- **Reasoning defaults** follow your choice, then the vendor's, then the family fallback, always inside the levels the model advertises. A saved default the endpoint no longer offers shows as unavailable instead of quietly following the provider.
- Live-provider gaps: no real key exercised Ollama Cloud chat, listing, usage, or web calls, and the new dialog was not checked in a browser. CI ran the per-version build, tests, host E2E, and boot smoke. Kimi's usage response was read once with a real key, structure only.

## v0.1.5 — 2026-10-09

The release date is set when the tag is cut.

### What is fixed

- OAuth callbacks validate `state` before they act on an `error` parameter. An uncorrelated request to the loopback port can no longer cancel a login in progress. This defect is not new in v0.1.4: the callback handler had this ordering in v0.1.0 (`src/auth/oauth-flow.ts`, commit `0103c53`), and every release since carried it.
- Provider response text no longer reaches these failure paths: the OAuth callback page and error, the device-code and token-poll failures, the video-generation tool's failure and unexpected-status errors, every JSON parse failure on a provider response, the Grok OIDC discovery rejection, the Cursor stream's provider-derived failures (with the exceptions listed under "What is not fixed"), and the `Codex Web Search` invalid-JSON error. A provider can echo a credential, and matching known token shapes cannot be relied on to catch every form, so the text is dropped rather than filtered.
- The Grok OIDC discovery check rejects a non-`x.ai` endpoint with `grok OIDC discovery returned a non-x.ai <field>`, naming the field (`authorization_endpoint` or `token_endpoint`) and not the discovered URL. The URL came from the provider's discovery document. This was one of the paths the v0.1.4 notes said the next patch would address.
- JSON parse failures on provider responses go through one reader, `parseProviderJson`. Node's `Unexpected token` message quotes about ten characters of the input, so a body that began with a credential leaked those characters. The reader throws a `SyntaxError` that names the local endpoint and says the body was omitted, with no `cause`. `Codex Web Search` parses its own bounded text and no longer attaches the original error as `cause`, because the host prints causes recursively and that only moved the excerpt.
- Cursor receives no provider text on any failure. Most local failures now keep their own text and code, and the ones that are still relabelled as omitted provider text are listed under "What is not fixed" — that labelling is wrong, but it drops text rather than leaking it.
- The release is checked against the version it names: `package.json` is now `0.1.5`, and `scripts/check-compat-docs.mjs` fails when `docs/compatibility.md` states another plugin version.

### What is not fixed

- Provider-controlled text is still displayed on the successful paths. The image tool shows the provider's `revised_prompt` in its result text and value. The video tool shows the temporary provider URL (`Temporary provider URL`). Both are content the user asked for, and neither is filtered.
- **The v0.1.4 promise on the Cursor stream is only partly kept.** The v0.1.4 release notes ended: "The next patch is planned to address the OAuth state-ordering defect above and the remaining provider-text paths listed in this section." That list named the video tool, the device-code and OAuth login failures, the Cursor stream, JSON parse failures and the Grok OIDC discovery URL. This release delivers the OAuth ordering fix and all of those paths except the Cursor stream, which it delivers in part: Cursor failures whose message can quote provider text are replaced, and the rest of the Cursor path is not fixed as described in the next item. This release does not meet the promise for Cursor, and nothing here should be read as saying it does.
- Cursor: some failures that are probably local are still shown as `<code> [provider response text omitted]`, although no provider text was involved.
  - A transport failure that carries no operating-system network code. TLS and certificate failures (measured: a self-signed certificate on the endpoint gives `CURSOR_ERROR [provider response text omitted]`) and HTTP/2 protocol errors are in this class. The vendor derives its `TRANSPORT` code from words in the message text (`network`, `connection`, `socket`, `fetch`, `ECONN`, `http2`), and a provider's end-stream message or `grpc-message` can contain any of them, so the code alone cannot say the failure is local, and this release does not trust it alone. It keeps a transport failure only when the thrown error, or its `cause`, carries a socket-layer code: `ECONNREFUSED`, `ECONNRESET`, `ECONNABORTED`, `ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT`, `ENETUNREACH`, `ENETDOWN`, `EHOSTUNREACH`, `EHOSTDOWN` or `EPIPE`. Extending that check to TLS and HTTP/2 error codes is possible and was not done or verified.
  - Any other plain error the vendor raises whose message is not one of the literals listed under "What you may notice". A new vendor message would be replaced until it is added to the list.
  - A network error whose code is not in the list above.
- The video request id is displayed in failure messages. It must match `[A-Za-z0-9_-]{1,128}`, which rules out prose and message excerpts, but a credential-shaped string matches it. It is a bounded provider value shown for support correlation, not an absence of provider text.
- "No provider text" means no provider-controlled free text in the failure paths audited here. It does not mean no secret exists anywhere in the process, and model output, tool output and stream content are out of scope.
- Parse sites that still call `.json()` or `JSON.parse` directly and are not covered by these tests: the best-effort Antigravity, Copilot and Claude profile lookups, the VS Code release feed, the npm version lookup (all swallow the failure and show nothing), and the local files the plugin reads (auth, catalog, settings and model-defaults stores). The local-file sites were not part of this audit.

### What you may notice

- Video failures no longer show the provider's reason. A failed or expired generation reports `generation failed (request <id>): [provider response body omitted]`.
- Login failures no longer show the provider's description. An OAuth error callback shows `authorization failed (<category>): [provider message omitted]`, where the category is one of the RFC 6749 error codes. A device login failure shows its HTTP status and the same omission marker.
- An OAuth error callback that carries no `state`, or the wrong one, no longer fails the login at once. It is answered with `state mismatch` and the login waits for its timeout (180 seconds by default). RFC 6749 requires a provider to echo `state` on an error redirect; whether every provider here does was not checked against a live account.
- A video submit response whose `request_id` is outside the shape above now fails with `no usable request_id`. The submission has already been sent by then, so the generation may continue on the provider without being tracked.
- A malformed provider response is reported as `<endpoint>: invalid JSON: [provider response body omitted]` in Settings and in errors, instead of Node's message.
- Cursor: a failure that can quote provider text is shown as `<code> [provider response text omitted]`, for example `RATE_LIMIT [provider response text omitted]`: a response with an unexpected content type, a `grpc-message` trailer, an end-stream error, a frame-reader error not listed below, and a transport-coded failure without a socket-layer code. The code and retry behavior are unchanged. These failures keep their own text and code, because the message is a local literal or an operating-system error:
  - the auth service: not signed in, sign-in needs to be renewed, token-refresh status;
  - the vendor's request validation: an unsupported option or content, and the tool-round limit (`TOOL_LIMIT`);
  - the vendor's fixed messages, matched exactly: `Cursor agent returned HTTP <status>` (so `HTTP 429` and `HTTP 401` read as such), `Cursor HTTP response timeout`, `Cursor HTTP stream closed before response`, `Cursor agent bridge closed before accepting the request`, `Cursor tool continuation bridge closed before accepting the result`, `Cursor sent an unreadable compressed frame`, `Cursor stream idle timeout`, `Cursor stream progress timeout: no content for <n>ms`, and an invalid Cursor setting (`cursor-subscription: retryCount must be ...`). A provider that echoed one of these sentences would only make you read a local literal;
  - a failure to read an image from the host attachment store;
  - a network error from the operating system, such as `connect ECONNREFUSED` when there is no network or `getaddrinfo ENOTFOUND` when DNS fails. These are local, and reading them as if Cursor had replied was the most misleading case. The match is on the thrown error's own code or its cause's, which a provider cannot set; the vendor's `TRANSPORT` code is not used for it. A message that only contains one of these sentences, or extends it, is not matched and stays replaced.
- Cursor classification: the vendor derives a stream failure's code from the message text. A corrupt stored credential used to be classified from the body excerpt in Node's parse message, so one beginning with `quota` came out as `RATE_LIMIT`. It now fails with the local parse message and the code `CURSOR_ERROR`.

### Test coverage

- Guarded: every one of the 34 `parseProviderJson` call sites, plus the `Codex Web Search` `cause`. Each call was reverted to the bare `.json()` (the stored Cursor credential, which parses a string, to `JSON.parse`) one at a time, and the suite failed on every one of the 34. The sites with no guard before this release were the device-code request, the device token poll, Cursor usage, external (OpenCode Go and Kimi Code) usage, image generation, video submit and `x_search`.
- Two guards are narrower than they look. Cursor usage reads two dashboard endpoints and swallows one failing alone, so the test fails both. The `Codex Web Search` test asserts the absence of `cause`, not the host's rendering of it.
- Cursor failure classes were measured against the real vendored `AgentRun` on a loopback HTTP/2 server or a closed loopback port, not only against fakes: HTTP 429 and 401, the response timeout, a stream closed before a response, the idle and progress timeouts, and a refused connection. The closed-bridge, compressed-frame, settings and attachment-read failures, and the `TOOL_LIMIT` pass-through, use fakes because no loopback server produces them. A DNS failure (`ENOTFOUND`) and a TLS failure were measured by hand against the real vendor and are not in the suite; the suite covers the `ENOTFOUND` code with a synthetic error.
- Not covered: the sites listed under "What is not fixed"; and any vendor plain-error message not listed under "What you may notice".
- No live provider was used. The Cursor stream was exercised against fakes and loopback servers, never the real Cursor service; the OAuth callback and the device login were exercised only against injected fakes.

### Maintenance

- Removed uncalled code: `deriveModelDefaultsView`, `shouldFetchModelDefaults`, `modelDefaultsSignature` and the filter threshold from `src/client/SubscriptionsSection.tsx`, and `antigravityGenerateURL` from `src/providers/antigravity.ts`. None was reachable through the package's exports. The model-defaults tests now drive the editor that runs.
- The per-PR CI step runs `check-upstream-ports.mjs --local-only`. A new scheduled and manually dispatched workflow, `upstream-audit.yml`, fetches upstream and enumerates its commits with `--require-upstream`.
- That workflow has never run, and its first run is expected to fail. As of 2026-10-09 upstream `main` is five commits past the ledger's reviewed point (`85e6c6c9`), including its v0.9.9 release, and none of them is classified in `docs/upstream-ports.json`. Each will be reported as an unclassified upstream commit until it is ported or declined. A failure to fetch upstream is reported separately as a setup failure.

## v0.1.4 — 2026-10-08

- Codex accounts can spend a banked usage-limit reset from the account card, and the card shows how many are left. The reset is confirmed before it is sent, and an ambiguous response parks the account until you check it, so a retry cannot spend a second credit.
- Claude accounts show their banked limit resets, with the remaining count and when each one lapses. This is display only: the shape comes from an independent implementation rather than a published contract, and spending a credit is irreversible, so no control is offered.
- A Claude request whose images exceed the provider limit now hands them to the host's compaction image offload instead of failing the turn. This fixes oversized-image requests that previously failed with an HTTP error.
- The model catalog no longer loses one account's models when two accounts save at the same time. Each save now merges onto the latest on-disk state.
- A failed account-pool member reports its own failure instead of a synthetic rate limit, so a revoked credential or a provider outage no longer reads as quota exhaustion. Genuine quota exhaustion keeps its existing message, recovery hint and retry behavior.
- Antigravity tool results keep their error flag on every path. A failed tool call whose output was JSON previously reached the model looking successful.
- Provider response text is no longer placed in user-visible error messages. Errors keep their local classification, HTTP status and recovery hint, and say that the provider's response body was omitted. This is deliberate: a provider can echo back a credential, and matching known token shapes cannot be relied on to catch every form.
- A mid-session account switch no longer reuses the previous account's signed replay, and an abandoned SSE stream now cancels its body instead of leaving it unread.
- Settings and the usage dialog follow the host's native controls and theme, including dark mode. Prompt-cache TTL is configurable, and the status-bar quota display can pin one provider or rotate through them.
- The repository now carries a checked ledger of what was taken from upstream, what was declined and why. CI fails if the ledger drifts from the tree, and a decline that rests on a host capability is re-verified against the published package, which is the specific mistake that produced this ledger.
- Live-provider gaps, not verified by this release: no live account was used to exercise the Codex reset endpoint or Claude's banked-reset block, so what those endpoints actually return remains unconfirmed. Native confirmation dialog focus, Escape and cancel handling, and the always-show rotation timer were not checked in a running browser. The Settings panel and the Claude reset row were checked by eye in the light and dark themes.

### Corrections to this entry, added after the release

These are corrections to what the entry above claimed, not changes to what the tag contains. The fixes themselves are in v0.1.5.

- Retracted: "Provider response text is no longer placed in user-visible error messages." It was wider than the code. The tag removed provider text from the shared HTTP and OAuth converters, the rate-limit warning, the two translate failure helpers and the four malformed-SSE handlers. It still showed provider text from the video-generation tool, the device-code login failure, the OAuth callback page, the Cursor stream, every `Response.json()` parse failure, and the Grok OIDC discovery URL.
- Retracted: "A mid-session account switch no longer reuses the previous account's signed replay." Replay captured by v0.1.4 is wrapped with concrete provider, account and model identity. Legacy unwrapped replay, including histories captured before upgrading, carries no account identity, so as upstream does it is still passed through when its provider and model match the concrete route: a same-provider, same-model account switch can reuse it. See [the port report](docs/replay-sse-port-verification.md).
- Clarified: the ambiguous-response block on a Codex reset is process-local, not a durable limit. Restarting the host clears it, and a lost success may already have spent a credit, so check the account in Codex before retrying. The entry said the account stays parked "until you check it".
- Clarified: CI at the tag checked only the upstream ledger's local half (fork ancestry, evidence paths, the prose summary, host-capability claims). It did not enumerate upstream commits, and "CI fails if the ledger drifts from the tree" overstated that.
- Two defects shipped in v0.1.4: the OAuth callback handled `error` before validating `state`, and the provider-text paths named in the first retraction. The OAuth defect is older than v0.1.4; see v0.1.5.

## v0.1.3 — 2026-10-08

- Usage bars keep their elapsed-time cursor whenever the provider's timing places the current window, including at 0% used, after a failed refresh, and for stale or unobserved readings. Only a current reading drives the pace warning; an ended, future-starting, or reset-only window still shows no cursor, and an unusable percentage still shows no fill.
- MiniMax standard (non-video) quotas that report a remaining percentage beside zero counts appear again next to the count-backed video quotas. Settings rows and the badge keep the model name, and a status-2 row without a usable reading does not imply an exhausted bar.
- Settings → Subscriptions → Status-bar quota display gains **Always show**, which rotates through the providers that report usage every 10 seconds while the current model has no quota source, so the pill never disappears.
- README screenshots show the current pill and dialog.

## v0.1.2 — 2026-10-02

- Usage meters show elapsed-time markers and Standard, Relaxed, or Remaining coloring presets. Provider timing and MiniMax usage handling were fixed.
- Built-in Codex and Copilot fallback catalogs include GPT-6-era models; live provider discovery remains authoritative.
- The subscription usage dialog uses the host's backdrop blur alongside its translucent menu fill, keeping the transcript behind it from showing sharply.
- The Plugin Manager card and the Settings plugin inventory now show a localized title and description (`DSH Subscriptions` / `订阅中心`) instead of falling back to the English package description, and the plugin card shows a dedicated icon.
- Live-provider canaries are optional rather than a stable-release gate; remaining live-provider gaps must be disclosed in release notes.

## v0.1.1 — 2026-10-01

- Settings shows the CLI version Codex and Claude present, with its source (npm latest / local CLI / built-in / configured), ported from upstream `f6e1b3f` so a failed npm lookup no longer reads as a plan limit.
- Renamed the npm package from `@goodboys-ai/dsh-subscription-hub` to `dsh-subscriptions`. Install with `dsh plugin --profile web add dsh-subscriptions`; if the old scoped package is installed, remove it first — installing both registers the same adapters twice and breaks plugin load. The GitHub repository moved to `goodboys-ai/dsh-subscriptions` (the old slug redirects); the scoped package was deprecated with a pointer to the new name.

## v0.1.0 — 2026-09-30

- First release. DSH support window and bounded peer range: see docs/compatibility.md.
- Published to npm as `@goodboys-ai/dsh-subscription-hub` (trusted publishing; prereleases on the alpha dist-tag).
