# Agent Note: Claude fast mode without raw provider diagnostics

Status: implemented

## Problem

Upstream PR #259 added Claude fast mode, but its final implementation classifies entitlement refusals through provider text in `LlmError.message`. This fork deliberately removes provider-controlled text from public errors. Copying that implementation would silently disable the 400/402/403 fallback or require undoing the diagnostic security boundary. The upstream request and tests also assume Claude thinking replay and binding, which this fork has not ported.

## Decision

The final semantics of upstream `bbe48cc` and `482126e` are reimplemented on the fork's adapter rather than cherry-picked. Supported models send `speed: "fast"` with `fast-mode-2026-02-01`; Standard and auxiliary-purpose requests keep the existing wire. Only the fast attempt can fall back, once, to Standard.

Only a fast 400/402/403 is cloned for classification; a Standard error is never cloned or classified. The bounded clone read starts before `httpLlmError` and completes concurrently with it through `Promise.all`. The 16 KiB cap applies only to classification text: the original error branch retains the existing full-body reading and memory behavior. Warnings and thrown errors retain the fork's local, sanitized summaries, and a 403 classified as `ACCOUNT_SUSPENDED` never falls back.

Cooldowns are scoped by account and model. Authentication changes and explicit Fast selections clear them, including a repeated Claude Fast selection in the composer; Standard repeated selections remain a no-op. Independent account entries share the underlying model's persisted choice but not their cooldowns. Claude subagent defaults are Standard and cannot inherit a same-named entry in the Codex defaults map, while an explicit child override still works.

The owning contract is [docs/claude-fast-mode.md](../../../../docs/claude-fast-mode.md). The implementation does not bring in thinking replay, thinking binding, the upstream documentation tree, or upstream README snapshots.

## Alternatives considered

**Cherry-pick both upstream commits.** The provider, SpeedSelect, tests, and documentation have all diverged. This would drop the fork's model watcher, stale-write and callable-locale defenses, duplicate the existing `claudeAdapter`, and import the replay baseline.

**Restore raw provider text in public errors.** That makes the upstream matcher work by weakening the fork's guarantee that provider-controlled text cannot echo credentials or prompts into the UI. Private bounded classification preserves both the fallback and that guarantee.

**Port thinking replay as a prerequisite.** Replay is a separate pending cluster with its own prefix, reset, and refusal-classification decisions. Fast mode does not require it, so bundling them would expand risk without improving the requested feature.

**Return the static catalog after cold discovery failures.** The upstream final contract intentionally returns no fast models and no warning in that state. An offline static Speed toggle would be a separate product decision.

## Consequences

Fast is opt-in and Standard remains the default, including for auxiliary requests and Claude subagents. Users see the usage-credit charge before enabling it. A refusal does not strand the turn, and later turns avoid repeating the same refused fast attempt until the cooldown ends or the user re-enables it.

The refusal classifier still depends on provider wording for 400/402/403; a new wording is not grounds for retrying arbitrary errors. Cold offline discovery hides the toggle even for a statically supported model. No live provider response or billing behavior is established by the fixtures.

## Verification

Hermetic tests exercise the real adapter and plugin RPC with synthetic responses: fast and Standard wire fields, all supported aliases and snapshots, purpose restrictions, status and text refusal classification, bounded-body and secret-redaction checks, account/model isolation, fake-clock cooldown boundaries, authentication and RPC clears, silent cold/warm catalogs, independent accounts, and Claude child overrides. Component tests cover provider-aware stale protections, bilingual credit copy, and the repeated-Fast write. Existing Claude, Codex, and Speed suites plus the full build are the regression gates; host/browser matrices and live provider behavior remain separate verification layers.
