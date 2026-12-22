/**
 * Translate between the harness message vocabulary and the Anthropic Messages
 * API wire format used by the claude provider: request message assembly, tool
 * schema mapping, and a push-model SSE-event → StreamChunk state machine
 * ({@link AnthropicStreamTranslator}) so tests need no streams.
 */

import { createHash } from 'node:crypto'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../compat.js'
import { subscriptionError } from '../llm-error.js'
import type {
  ContentBlock,
  StreamChunk,
  TokenUsage,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { parseSse } from './sse.js'
import { toolResultImagesLabel } from './resolved.js'
import type {
  ResolvedToolResultBlock,
  TranslatableMessage,
} from './resolved.js'

/**
 * The Claude Code identity block. The subscription endpoint rejects requests
 * that do not present as Claude Code, so this block is REQUIRED as the first
 * system entry on every request.
 */
export const CLAUDE_CODE_IDENTITY =
  "You are Claude Code, Anthropic's official CLI for Claude."

/** Tags wrapping a mid-conversation system message where it sits in the history. */
export const SYSTEM_REMINDER_OPEN = '<system-reminder>'
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

/**
 * How far apart consecutive message breakpoints sit, in content blocks.
 *
 * A breakpoint looks back at most 20 blocks for an entry an earlier request
 * wrote, so marks must stay closer than that: one agentic turn can append a
 * dozen tool_use/tool_result blocks at once, and a single trailing mark would
 * silently fall out of range and rebuild the whole prefix.
 */
export const CACHE_BLOCK_STRIDE = 15

/**
 * Message breakpoints per request. Anthropic allows four in total and the
 * last `system` block takes the fourth, so three are left for the history —
 * enough to tolerate a turn appending roughly {@link CACHE_BLOCK_STRIDE} × 3
 * blocks before a read is lost.
 */
export const MESSAGE_CACHE_BREAKPOINTS = 3

/**
 * How long Anthropic keeps a cache entry after its last use: five minutes
 * (the API default) or one hour. A one-hour entry is written at twice the base
 * input price instead of 1.25×, and reads cost the same either way.
 */
export type PromptCacheTtl = '5m' | '1h'

/** The API default; a marker at this TTL carries no `ttl` field at all. */
export const DEFAULT_PROMPT_CACHE_TTL: PromptCacheTtl = '5m'

/**
 * Build one `cache_control` marker.
 *
 * Five minutes is spelled by omitting `ttl`, so a request that does not opt in
 * stays byte-identical to what earlier releases sent.
 * @param ttl - cache lifetime; defaults to five minutes.
 * @returns a fresh marker object (callers attach it to one block each).
 */
export function cacheControl(
  ttl: PromptCacheTtl = DEFAULT_PROMPT_CACHE_TTL,
): Record<string, unknown> {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

/** One Anthropic request message. */
export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: Record<string, unknown>[]
}

/**
 * Preserve native image blocks, retaining the existing text-only wire shape.
 *
 * On a successful result, whitespace is part of what the tool returned and is
 * sent verbatim; the API accepts it here, also as a text block of its own
 * beside an image. Only zero-length text, which has nothing to preserve, gets
 * no block. A failed result does not send its text through this shape: see
 * {@link toolResultBlocks}, which replaces blank failed text with a fixed
 * sentence and moves images outside the `tool_result`.
 */
function toolResultContent(
  block: ResolvedToolResultBlock,
): string | Record<string, unknown>[] {
  if (
    !block.content.some((part) => part.type === 'image' && 'dataBase64' in part)
  ) {
    return block.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('')
  }
  const content: Record<string, unknown>[] = []
  for (const part of block.content) {
    if (part.type === 'text' && part.text.length > 0)
      content.push({ type: 'text', text: part.text })
    if (part.type === 'image' && 'dataBase64' in part) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.mediaType,
          data: part.dataBase64,
        },
      })
    }
  }
  return content
}

/**
 * Whether text holds nothing but whitespace, or nothing at all.
 *
 * Blank system, user and assistant text is never sent: it says nothing, and
 * the Messages API refuses the whole request over it (HTTP 400: "text content
 * blocks must be non-empty", "text content blocks must contain non-whitespace
 * text"). A tool result is data, not something said, and follows its own rule
 * ({@link toolResultBlocks}).
 */
function isBlankText(text: string): boolean {
  return text.trim().length === 0
}

/**
 * Whether Anthropic accepts a `cache_control` on a wire block; it rejects one
 * on blank text (HTTP 400). This fork replays no thinking blocks, so blank text
 * is the only block a mark cannot land on.
 */
function canCarryCacheMark(block: Record<string, unknown>): boolean {
  return !(block.type === 'text' && isBlankText(String(block.text)))
}

/**
 * Sent as the text of a failed tool result that has none, or only whitespace,
 * when the request is built. That is after `resolveImages`, which adds a
 * reference line to every image: a stored result of only images has that line
 * as its text and does not get this one. Requests already sent depend on this
 * exact text: a change rewrites the cached prefix.
 */
const EMPTY_ERROR_RESULT_TEXT =
  'The tool call failed. No text is available from its result.'

/**
 * Put between the text blocks of a failed tool result, which are sent as one
 * string. A tool can store its error message and its output as separate blocks
 * without a line break at the end of either. Requests already sent depend on
 * this exact separator: a change rewrites the cached prefix.
 */
const ERROR_RESULT_TEXT_SEPARATOR = '\n'

/**
 * The wire blocks one tool result is sent as.
 *
 * The Messages API accepts only text in a failed result, and requires some
 * (HTTP 400: "all content must be type `text` if `is_error` is true", "content
 * cannot be empty if `is_error` is true"). Whether it accepts a text block of
 * only whitespace there is not known, so the text of a failed result is sent
 * as one string, which is never blank. Its images follow it in the same user
 * message, under the label `withToolResultImages` uses on wires whose tool
 * results are always text; {@link leadWithToolResults} then moves them behind
 * every result of the turn. A successful result keeps its images inside.
 * @param block - the tool result with resolved images.
 * @param toolUseId - the wire id of the call it answers.
 * @returns the `tool_result` block, then any images sent outside it.
 */
function toolResultBlocks(
  block: ResolvedToolResultBlock,
  toolUseId: string,
): Record<string, unknown>[] {
  const content = toolResultContent(block)
  if (block.isError !== true)
    return [{ type: 'tool_result', tool_use_id: toolUseId, content }]
  const text = block.content
    .flatMap((part) =>
      part.type === 'text' && part.text.length > 0 ? [part.text] : [],
    )
    .join(ERROR_RESULT_TEXT_SEPARATOR)
  const images =
    typeof content === 'string'
      ? []
      : content.filter((part) => part.type === 'image')
  return [
    {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: text.trim().length > 0 ? text : EMPTY_ERROR_RESULT_TEXT,
      is_error: true,
    },
    ...(images.length > 0
      ? [{ type: 'text', text: toolResultImagesLabel(toolUseId) }, ...images]
      : []),
  ]
}

/** Parse a tool call's raw JSON arguments into Anthropic's object-shaped `input`. */
function parseToolInput(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    // The model produced malformed JSON; an empty object keeps the request valid.
    return {}
  }
}

/** The Messages API accepts only these characters in tool_use/tool_result ids. */
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/
const GENERATED_TOOL_ID_MAX_LENGTH = 64
const GENERATED_TOOL_ID_DIGEST = 16

/** The call id a tool-role message answers, across supported history shapes. */
function toolMessageCallId(message: TranslatableMessage): string | undefined {
  return (
    message.toolCallId ??
    message.tool_call_id ??
    (message.source?.kind === 'tool'
      ? String(message.source.callId)
      : undefined)
  )
}

/** Build a deterministic, bounded id from a refused id and collision attempt. */
function generatedToolId(id: string, attempt: number): string {
  const digest = createHash('sha256')
    .update(attempt === 0 ? id : `${attempt}\u0000${id}`)
    .digest('base64url')
  const stem = id
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, GENERATED_TOOL_ID_MAX_LENGTH - GENERATED_TOOL_ID_DIGEST - 1)
  return `${stem}_${digest.slice(0, GENERATED_TOOL_ID_DIGEST)}`
}

/**
 * Map every stored tool-call id to a unique Messages API wire id for one request.
 * Accepted ids stay verbatim. Refused ids get deterministic digest-suffixed ids;
 * accepted ids are reserved first so normalization cannot collide with them.
 * The mapping changes only the request, never stored history.
 */
function anthropicToolIds(
  messages: readonly TranslatableMessage[],
): (id: string) => string {
  const stored = new Set<string>()
  for (const message of messages) {
    const answered =
      message.role === 'tool' ? toolMessageCallId(message) : undefined
    if (answered !== undefined) stored.add(answered)
    for (const block of message.content) {
      if (block.type === 'tool-call') stored.add(String(block.id))
      else if (block.type === 'tool-result')
        stored.add(String(block.toolCallId))
    }
  }
  const taken = new Set([...stored].filter((id) => ANTHROPIC_TOOL_ID.test(id)))
  const generated = new Map<string, string>()
  for (const id of stored) {
    if (ANTHROPIC_TOOL_ID.test(id)) continue
    let attempt = 0
    let wire = generatedToolId(id, attempt)
    while (taken.has(wire)) wire = generatedToolId(id, ++attempt)
    taken.add(wire)
    generated.set(id, wire)
  }
  return (id) => generated.get(id) ?? id
}

/**
 * Move a user message's `tool_result` blocks into one contiguous run at the
 * front, preserving the relative order of both groups.
 *
 * Anthropic answers every `tool_use` against the blocks that *lead* the next
 * message, so a block of any other kind before or between the results reads
 * as a call left unanswered and the request is rejected. The harness merges
 * everything queued for one user turn into a single message, and a parallel
 * tool batch arrives as one result message per call, so any context spliced
 * mid-batch lands between two results. Restoring the run here keeps that
 * independent of delivery order. Order *among* the results does not matter.
 * @param message - one assembled user message, reordered in place.
 */
function leadWithToolResults(message: AnthropicMessage): void {
  const firstOther = message.content.findIndex(
    (block) => block.type !== 'tool_result',
  )
  if (firstOther === -1) return
  if (
    !message.content
      .slice(firstOther)
      .some((block) => block.type === 'tool_result')
  )
    return
  message.content = [
    ...message.content.filter((block) => block.type === 'tool_result'),
    ...message.content.filter((block) => block.type !== 'tool_result'),
  ]
}

/**
 * Index of the first non-system message; `messages.length` when every message
 * is a system one.
 *
 * A system message before the conversation starts is the operator's opening
 * instruction and belongs in the `system` slot. One that arrives later is
 * mid-conversation context, and hoisting it into `system` would move bytes in
 * front of the whole history — invalidating every cached turn behind it — so
 * it stays where it is, as a reminder block in `messages`.
 * @param messages - ordered conversation messages.
 * @returns the boundary index separating the two.
 */
function conversationStart(messages: readonly TranslatableMessage[]): number {
  const index = messages.findIndex((message) => message.role !== 'system')
  return index === -1 ? messages.length : index
}

/** The messages to send, plus which stored messages they came from. */
export interface AnthropicMessagesAssembly {
  messages: AnthropicMessage[]
  /** Indexes of the stored messages with at least one block in {@link messages}; a leading system message is never one. */
  sent: ReadonlySet<number>
}

/**
 * Convert harness messages into Anthropic messages. Consecutive same-role
 * messages merge into one message with multiple content blocks; tool results
 * arrive as user messages with `tool_result` blocks, which a merged user
 * message keeps in one leading run ({@link leadWithToolResults}); system-role
 * messages before the conversation starts are handled by
 * {@link toAnthropicSystem} and skipped here, while a later one rides in
 * place as a user-role `<system-reminder>` block.
 * Blank system, user and assistant text is left out, so a message left with
 * nothing is omitted; a tool result is data and is always sent.
 * Reasoning blocks are not replayed (v1). Tool-call ids from other providers
 * are normalized only on the wire; accepted ids and stored history stay unchanged.
 * Images must arrive pre-resolved ({@link TranslatableMessage}); an unresolved
 * ImageBlock is skipped because its bytes are unreachable here.
 * @param messages - ordered conversation messages with resolved images.
 * @returns Anthropic messages in conversation order, and the stored indexes they came from.
 */
export function assembleAnthropicMessages(
  messages: readonly TranslatableMessage[],
): AnthropicMessagesAssembly {
  const toolId = anthropicToolIds(messages)
  const out: AnthropicMessage[] = []
  /** Stored message index of each block, so what was sent can be read off the final messages. */
  const origins = new Map<Record<string, unknown>, number>()
  const start = conversationStart(messages)
  for (const [index, message] of messages.entries()) {
    // A leading system message is an opening instruction; toAnthropicSystem
    // owns those. A later one rides here so the cached prefix ahead of it
    // stays byte-identical.
    if (message.role === 'system' && index < start) continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks: Record<string, unknown>[] = []
    if (message.role === 'tool') {
      const id =
        message.toolCallId ??
        message.tool_call_id ??
        (message.source?.kind === 'tool'
          ? String(message.source.callId)
          : undefined)
      if (id === undefined)
        throw new LlmError('tool result has no call id', 'INVALID_REQUEST')
      const result = toolResultBlocks(
        {
          type: 'tool-result',
          toolCallId: ToolCallId(id),
          content: message.content,
          ...(message.isError === undefined
            ? {}
            : { isError: message.isError }),
        },
        toolId(id),
      )
      for (const block of result) origins.set(block, index)
      const last = out[out.length - 1]
      if (last?.role === 'user') last.content.push(...result)
      else out.push({ role: 'user', content: result })
      continue
    }
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          // Other providers store a response that only calls tools with an
          // empty text block beside the call.
          if (isBlankText(block.text)) break
          blocks.push({
            type: 'text',
            text:
              message.role === 'system'
                ? `${SYSTEM_REMINDER_OPEN}${block.text}${SYSTEM_REMINDER_CLOSE}`
                : block.text,
          })
          break
        case 'tool-call':
          // Anthropic accepts `tool_use` only in assistant messages, and only
          // when a matching `tool_result` follows. A tool call in any other
          // role is replayed narrative — a settled subagent's closing message
          // spliced into the parent as a user-role notice carries the calls it
          // died holding, which no result will ever answer — so it rides as
          // descriptive text instead of a call the API would reject.
          blocks.push(
            role === 'assistant'
              ? {
                  type: 'tool_use',
                  id: toolId(String(block.id)),
                  name: block.name,
                  input: parseToolInput(block.arguments),
                }
              : {
                  type: 'text',
                  text: `[tool call ${block.name}: ${block.arguments}]`,
                },
          )
          break
        case 'tool-result':
          blocks.push(
            ...toolResultBlocks(block, toolId(String(block.toolCallId))),
          )
          break
        case 'image':
          if ('dataBase64' in block) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: block.mediaType,
                data: block.dataBase64,
              },
            })
          }
          // An unresolved ImageBlock carries only an attachment reference; the
          // adapter resolves images before translation, so this is skipped.
          break
        default:
          // reasoning (not replayed), unknown blocks.
          break
      }
    }
    if (blocks.length === 0) continue
    for (const block of blocks) origins.set(block, index)
    const last = out[out.length - 1]
    if (last !== undefined && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  }
  for (const message of out) {
    if (message.role === 'user') leadWithToolResults(message)
  }
  const sent = new Set<number>()
  for (const message of out) {
    for (const block of message.content) sent.add(origins.get(block)!)
  }
  return { messages: out, sent }
}

/** The messages {@link assembleAnthropicMessages} sends, in conversation order. */
export function toAnthropicMessages(
  messages: readonly TranslatableMessage[],
): AnthropicMessage[] {
  return assembleAnthropicMessages(messages).messages
}

/**
 * Mark the conversation's cache breakpoints in place: the last content block,
 * then one every {@link CACHE_BLOCK_STRIDE} blocks backwards, {@link
 * MESSAGE_CACHE_BREAKPOINTS} in total.
 *
 * The history is append-only, so the block one request marks last is
 * byte-identical in the next — that entry is what the next request reads.
 * Marks are counted across the flattened block sequence, not per message,
 * because the lookback window Anthropic walks counts blocks the same way.
 * Anthropic rejects a `cache_control` on an empty text block (HTTP 400), so a
 * mark that would land on one moves to the nearest earlier block that can
 * carry it; the prefix it caches still includes the skipped block, which the
 * next mark's lookback spans either way.
 * @param messages - assembled Anthropic messages, marked in place.
 * @param ttl - cache lifetime for every mark; defaults to five minutes.
 */
export function markMessageCache(
  messages: readonly AnthropicMessage[],
  ttl?: PromptCacheTtl,
): void {
  const blocks = messages.flatMap((message) => message.content)
  let floor = blocks.length
  for (let mark = 0; mark < MESSAGE_CACHE_BREAKPOINTS; mark++) {
    let at = Math.min(blocks.length - 1 - mark * CACHE_BLOCK_STRIDE, floor - 1)
    while (at >= 0 && !canCarryCacheMark(blocks[at])) at -= 1
    if (at < 0) return
    blocks[at].cache_control = cacheControl(ttl)
    floor = at
  }
}

/**
 * Build the Anthropic `system` array: the mandatory Claude Code identity
 * block, then the explicit system prompt, then any system-role messages.
 *
 * Blank text is left out. DSH records a withdrawn prompt section as a text
 * block with empty text and leaves dropping it to the adapter; Anthropic
 * rejects the `cache_control` the last block carries when its text is empty
 * (HTTP 400). Other text is sent verbatim. The identity block is never blank,
 * so there is always a block to mark.
 * @param system - explicit system prompt, when set.
 * @param messages - conversation messages; the system-role text preceding the
 * conversation is appended, and a later one is left to {@link toAnthropicMessages}.
 * @param ttl - cache lifetime for the tools+system mark; defaults to five minutes.
 * @returns the system content blocks.
 */
export function toAnthropicSystem(
  system?: string,
  messages?: readonly TranslatableMessage[],
  ttl?: PromptCacheTtl,
): Record<string, unknown>[] {
  const texts = [CLAUDE_CODE_IDENTITY, system ?? '']
  const history = messages ?? []
  for (const message of history.slice(0, conversationStart(history))) {
    for (const block of message.content) {
      if (block.type === 'text') texts.push(block.text)
    }
  }
  const blocks: Record<string, unknown>[] = texts
    .filter((text) => !isBlankText(text))
    .map((text) => ({ type: 'text', text }))
  // `tools` renders ahead of `system`, so this one marker caches both. It is
  // deliberately separate from the message marks: a tool_choice or thinking
  // change invalidates the messages tier only, and this entry survives it.
  //
  // Anthropic processes `tools`, `system`, then `messages`, and rejects a
  // one-hour mark that follows a five-minute one (HTTP 400). This mark and the
  // message marks therefore share one TTL, which can never hit that ordering.
  blocks[blocks.length - 1].cache_control = cacheControl(ttl)
  return blocks
}

/**
 * Map harness tool schemas to Anthropic tools, in name order.
 *
 * `tools` renders at position 0 of the cached prefix, so any reordering
 * invalidates every cache entry behind it — `system` and the whole
 * conversation included. Registration order belongs to the caller and plugin
 * load order can differ between processes, so the wire order is fixed here
 * instead. Anthropic selects a tool by name; the array order carries nothing.
 * @param tools - tool schemas from the request.
 * @returns Anthropic `tools` array entries, ordered by tool name.
 */
export function toAnthropicTools(
  tools: readonly ToolSchema[],
): Record<string, unknown>[] {
  return [...tools]
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }))
}

/** The subset of Anthropic SSE event shapes this translator reads. */
export interface AnthropicStreamEvent {
  type: string
  index?: number
  message?: {
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }
  }
  content_block?: {
    type?: string
    id?: string
    name?: string
  }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    partial_json?: string
    stop_reason?: string
  }
  usage?: { output_tokens?: number }
  error?: { type?: string; message?: string }
}

/** One open harness block under assembly. */
interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  callId: string
  name?: string
}

/** Assemble the final ContentBlock for one open block. */
function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'reasoning':
      return { type: 'reasoning', text: block.text }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: ToolCallId(block.callId),
        name: block.name ?? '',
        arguments: block.text,
      }
  }
}

/**
 * Classify an Anthropic `error` event into a thrown LlmError.
 * @param error - the wire error object.
 * @returns the mapped error.
 */
export function anthropicFailure(
  error: { type?: string; message?: string } | undefined,
): LlmError {
  // Safe here means this diagnostic path carries no provider-controlled free text,
  // not that no secret can exist anywhere. Raw values remain local classification inputs.
  const type = error?.type ?? 'unknown_error'
  const message = error?.message ?? `Anthropic reported ${type}`
  let classification: LlmError['code'] = 'SERVER'
  if (type === 'invalid_request_error' && /prompt is too long/i.test(message)) {
    classification = CONTEXT_WINDOW_EXCEEDED_CODE
  } else if (type === 'rate_limit_error') {
    classification = 'RATE_LIMIT'
  } else if (type === 'authentication_error') {
    classification = 'AUTH'
  }
  return subscriptionError(
    `Anthropic failure (${classification}): [provider response body omitted]`,
    classification,
  )
}

/**
 * Push-model Anthropic SSE translator: feed each parsed event object to
 * {@link push} and collect the emitted harness StreamChunks. Block indexes
 * are allocated in first-seen order; `usage` is emitted before the terminal
 * `finish`, and nothing is emitted after it. `error` events throw
 * {@link LlmError}.
 */
export class AnthropicStreamTranslator {
  private blocks = new Map<number, OpenBlock>()
  private nextIndex = 0
  private sawAnyBlock = false
  private pendingUsage:
    | {
        inputTokens: number
        cacheReadTokens?: number
        cacheWriteTokens?: number
      }
    | undefined
  private outputTokens: number | undefined
  private stopReason: 'stop' | 'tool-calls' | 'max-tokens' = 'stop'
  private usageEmitted = false
  /** Set once `message_stop` produced the terminal finish chunk. */
  terminated = false

  private open(
    wireIndex: number,
    kind: OpenBlock['kind'],
    chunks: StreamChunk[],
    callId = '',
    name?: string,
  ): OpenBlock {
    const block: OpenBlock = {
      index: this.nextIndex++,
      kind,
      text: '',
      callId,
      ...(name === undefined ? {} : { name }),
    }
    this.blocks.set(wireIndex, block)
    this.sawAnyBlock = true
    chunks.push({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  private emitUsage(chunks: StreamChunk[]): void {
    if (this.usageEmitted) return
    this.usageEmitted = true
    const usage: TokenUsage = {
      inputTokens: this.pendingUsage?.inputTokens ?? 0,
      outputTokens: this.outputTokens ?? 0,
      ...(this.pendingUsage?.cacheReadTokens !== undefined
        ? { cacheReadTokens: this.pendingUsage.cacheReadTokens }
        : {}),
      ...(this.pendingUsage?.cacheWriteTokens !== undefined
        ? { cacheWriteTokens: this.pendingUsage.cacheWriteTokens }
        : {}),
    }
    chunks.push({ type: 'usage', usage })
  }

  /**
   * Process one parsed Anthropic SSE event.
   * @param event - the parsed event object.
   * @returns the StreamChunks this event produced (possibly none).
   */
  push(event: AnthropicStreamEvent): StreamChunk[] {
    if (this.terminated) return []
    const chunks: StreamChunk[] = []
    switch (event.type) {
      case 'message_start': {
        const usage = event.message?.usage
        if (usage !== undefined) {
          this.pendingUsage = {
            inputTokens: usage.input_tokens ?? 0,
            ...(usage.cache_read_input_tokens !== undefined
              ? { cacheReadTokens: usage.cache_read_input_tokens }
              : {}),
            ...(usage.cache_creation_input_tokens !== undefined
              ? { cacheWriteTokens: usage.cache_creation_input_tokens }
              : {}),
          }
          this.outputTokens = usage.output_tokens ?? this.outputTokens
        }
        return chunks
      }
      case 'content_block_start': {
        const wireIndex = event.index ?? 0
        const block = event.content_block
        switch (block?.type) {
          case 'text':
            this.open(wireIndex, 'text', chunks)
            break
          case 'thinking':
            this.open(wireIndex, 'reasoning', chunks)
            break
          case 'tool_use': {
            const opened = this.open(
              wireIndex,
              'tool-call',
              chunks,
              block.id ?? '',
              block.name,
            )
            chunks.push({
              type: 'tool-call-delta',
              index: opened.index,
              id: ToolCallId(opened.callId),
              ...(block.name === undefined ? {} : { name: block.name }),
              argumentsDelta: '',
            })
            break
          }
          default:
            break
        }
        return chunks
      }
      case 'content_block_delta': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        const delta = event.delta
        if (block === undefined || delta === undefined) return chunks
        switch (delta.type) {
          case 'text_delta':
            block.text += delta.text ?? ''
            chunks.push({
              type: 'text-delta',
              index: block.index,
              text: delta.text ?? '',
            })
            break
          case 'thinking_delta':
            block.text += delta.thinking ?? ''
            chunks.push({
              type: 'reasoning-delta',
              index: block.index,
              text: delta.thinking ?? '',
            })
            break
          case 'input_json_delta':
            block.text += delta.partial_json ?? ''
            chunks.push({
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              ...(block.name === undefined ? {} : { name: block.name }),
              argumentsDelta: delta.partial_json ?? '',
            })
            break
          default:
            // signature_delta and future deltas carry no harness content.
            break
        }
        return chunks
      }
      case 'content_block_stop': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        if (block === undefined) return chunks
        this.blocks.delete(wireIndex)
        chunks.push({
          type: 'block-end',
          index: block.index,
          block: closeBlock(block),
        })
        return chunks
      }
      case 'message_delta': {
        if (event.usage?.output_tokens !== undefined)
          this.outputTokens = event.usage.output_tokens
        switch (event.delta?.stop_reason) {
          case 'end_turn':
          case 'stop_sequence':
            this.stopReason = 'stop'
            break
          case 'tool_use':
            this.stopReason = 'tool-calls'
            break
          case 'max_tokens':
            this.stopReason = 'max-tokens'
            break
          default:
            break
        }
        return chunks
      }
      case 'message_stop': {
        this.terminated = true
        for (const [wireIndex, block] of [...this.blocks]) {
          this.blocks.delete(wireIndex)
          chunks.push({
            type: 'block-end',
            index: block.index,
            block: closeBlock(block),
          })
        }
        this.emitUsage(chunks)
        if (this.stopReason === 'stop' && !this.sawAnyBlock) {
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: 'model returned a completed response with no content',
                code: EMPTY_RESPONSE_CODE,
              },
            },
          })
        } else {
          chunks.push({ type: 'finish', reason: { kind: this.stopReason } })
        }
        return chunks
      }
      case 'error':
        throw anthropicFailure(event.error)
      default:
        // ping and future event types carry no harness content.
        return chunks
    }
  }
}

/**
 * Consume an Anthropic SSE byte stream and yield harness StreamChunks.
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @returns the chunk stream; throws when the stream ends before `message_stop`.
 */
export async function* streamAnthropic(
  stream: ReadableStream<Uint8Array>,
  onActivity?: () => void,
): AsyncGenerator<StreamChunk> {
  const translator = new AnthropicStreamTranslator()
  for await (const sseEvent of parseSse(stream, onActivity)) {
    let event: AnthropicStreamEvent
    try {
      event = JSON.parse(sseEvent.data) as AnthropicStreamEvent
    } catch {
      throw new LlmError(
        'malformed SSE payload (MALFORMED_RESPONSE): [provider response body omitted]',
        'MALFORMED_RESPONSE',
      )
    }
    yield* translator.push(event)
    if (translator.terminated) return
  }
  throw new LlmError(
    'Anthropic SSE stream ended before message_stop',
    'STREAM_CLOSED',
  )
}
