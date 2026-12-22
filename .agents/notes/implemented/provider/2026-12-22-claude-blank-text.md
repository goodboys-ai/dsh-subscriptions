# Agent Note: Claude requests omit blank text and refuse unusable conversations

Status: implemented

## Problem

Anthropic's Messages API rejects a request whose system, user, or assistant text is empty or only whitespace, or a `cache_control` mark on such text. A failed `tool_result` must contain text and nothing else; whether whitespace-only text is accepted there is not established. DSH records a withdrawn prompt section as an empty text block, and other providers store blank text beside tool calls. A refused result stays in the history, so every later turn fails too. This fork's Claude translator is a rewrite of upstream's and does not replay thinking blocks, so the upstream commits cannot be cherry-picked.

## Decision

The final semantics of upstream `562c5d2`, `5e3dd0a`, `5bda72d`, `ceb7a06`, `e8bd37d`, `a18341c`, and `41e803c` are reimplemented on the fork's translator and request builder. Blank system, user, and assistant text is left out; other text is sent verbatim. A message left with nothing is omitted, and same-role neighbours merge. A tool result is always sent. A successful result keeps its whitespace. A failed result is sent as one string, which is this plugin's conservative serialization rather than a documented API requirement: its non-empty text blocks joined by line breaks, or the fixed sentence `The tool call failed. No text is available from its result.` when that text is blank. Its images follow it in the same user message, under a label naming the wire call id, and `leadWithToolResults` then moves them behind every result of the turn.

A cache mark that would land on blank text moves to the nearest earlier block that can carry it. The request builder refuses, with `INVALID_REQUEST` and without posting, a conversation that has no content, one whose blank first or last user-side turn would leave an assistant message at that end, and one that ends with an assistant message when the model is Claude 4.6 or later or the last sent text ends with whitespace. No content is invented to fill a gap. Stored history is not modified.

Signed thinking beside blank text is not part of this change. This fork still does not replay thinking blocks, and that cluster stays a separate pending decision.

## Alternatives considered

**Cherry-pick the upstream commits.** The fork's `anthropic.ts` and `claude.ts` have diverged, and upstream's assembly also decides which signed thinking blocks to replay. A cherry-pick would import that replay machinery or fail to apply.

**Replace blank text with a placeholder instead of omitting it.** A placeholder would change the conversation the model sees and the cached prefix. Omitting blank text keeps every non-blank block byte-identical.

**Send a failed result's images inside the `tool_result`.** The API accepts only text there when `is_error` is true. Moving the images out is what makes an already-stored failed image result sendable on the next turn.

**Refuse every conversation that ends with an assistant message.** Models before Claude 4.6 accept a prefill. Refusing those would break a request the API still answers, so the refusal is limited to models documented to reject it, plus the whitespace rule the API documents for every model.

## Consequences

A withdrawn prompt section or a blank tool-call neighbour no longer fails the Claude route. A failed screenshot result can stay in the history without poisoning later turns. The cost is a local refusal for conversations the API could not answer as they were meant, and a changed cached prefix for any request that previously sent blank text or a failed result's images inside the result.

The fixed failed-result sentence and the line-break separator are part of the cached prefix. Changing either rewrites prefixes of requests already sent.

## Verification

`test/claude-blank-blocks.spec.ts` covers blank system text, cache-mark movement, blank history text, refused conversations, and that a refused history is never posted. `test/claude-error-tool-results.spec.ts` covers successful results left unchanged, failed results sent as one string with images moved out, parallel results, compaction, cache marks on moved images, and results that pass through `resolveImages`. Both use synthetic histories and a stubbed fetch. No live Claude request was made.
