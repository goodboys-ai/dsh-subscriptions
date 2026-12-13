# Claude fast mode

Claude fast mode is an opt-in Speed choice for Claude Opus 5.5, Fable 5.2, Mythos 5.2, and Opus 5. Bare aliases and `-YYYYMMDD` snapshots are supported. The `/v1/models` response does not advertise this capability, so the adapter uses that fixed model list rather than inferring support from catalog metadata.

## Wire and billing

Fast requests add `speed: "fast"` to the Messages body and `fast-mode-2026-02-01` to `anthropic-beta`, preserving every existing beta flag. Standard requests keep the existing body and beta header. Compaction, session-title, and other requests carrying a `purpose` always use Standard.

On Pro, Max, and Ultra plans, fast mode bills usage credits even when plan usage remains. Enabling it in the middle of a conversation bills the whole context again at the uncached fast price. The Speed menu and `/fast` show this cost in English and Chinese before the user enables it.

Choices share `model-speeds.json` with Codex and are keyed by the underlying model id. They survive model switches and restarts. Independent account entries inherit that model choice, but their refusals and cooldowns remain account-specific.

## Refusal fallback and cooldown

A refused fast request is sent once more at Standard. HTTP 429 and 529 always qualify. HTTP 400, 402, and 403 qualify only when a bounded private copy of the response body names fast mode, speed, usage credits, extra usage, or `credits_required`. An unrelated error and a request that was already Standard do not retry; a Standard error is never cloned or classified. `ACCOUNT_SUSPENDED` keeps priority over fast fallback.

The original response retains the ordinary full-body `httpLlmError` behavior. Fast classification starts reading a clone concurrently with that path. The 16 KiB cap applies only to classification text; it does not limit reading or memory in the original error branch. Provider text never enters the warning or thrown error.

A refusal cools Fast for that account and model. Rate/capacity refusals use 60 seconds by default, or the provider retry hint clamped between 15 seconds and five minutes; entitlement refusals use five minutes. Other models and accounts are unaffected. An authentication change clears that account's cooldowns. Explicitly selecting Fast clears the matching cooldown, including selecting Fast again in the composer; selecting Fast on an independent entry clears only that account and model.

## Catalog and subagents

Speed catalog discovery resolves each account's cache quietly. A cold discovery failure returns no fast models and emits no warning, so the toggle hides rather than falling back to a static catalog while offline. A previously resolved catalog can still serve the model list during a later offline refresh.

Claude subagents start at Standard rather than inheriting the parent's choice or the durable model choice. An explicit Speed selection in the child session can enable Fast, and that model-persisted choice can carry into a subsequent ordinary session; sibling subagent sessions without an explicit or model-persisted choice still use Standard. Saved **Subagent default speed** values remain Codex-only, including a same-named Claude model id manually placed in the Codex map.

The protocol port deliberately excludes Claude thinking replay and thinking-binding changes. The decision and verification boundary are recorded in the [Claude fast mode Agent Note](../.agents/notes/implemented/provider/2026-12-13-claude-fast-mode.md).
