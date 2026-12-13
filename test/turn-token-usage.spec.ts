import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type {
  AssistantStreamRecord,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client'
import {
  ResponsesStreamTranslator,
  type ResponsesUsage,
} from '../src/translate/responses.js'
import {
  ChatCompletionsStreamTranslator,
  type ChatCompletionsUsage,
} from '../src/translate/chat-completions.js'
import {
  AntigravityStreamTranslator,
  type AntigravityResponseEvent,
} from '../src/translate/antigravity.js'

interface Attempt {
  provider: string
  model: string
  message: ReturnType<BlockAssembler['message']>
  usage: TokenUsage
  stream: AssistantStreamRecord[]
}

/** Use the real DSH assembler exactly as the agent loop does before persistence. */
function assembleAttempt(
  provider: string,
  model: string,
  chunks: readonly StreamChunk[],
): Attempt {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  const usage = assembler.usage
  assert.ok(usage, 'the protocol fixture must report usage')
  return {
    provider,
    model,
    message: assembler.message({ provider, model }),
    usage,
    stream: chunks.map((chunk) => ({ type: 'chunk', time: 0, chunk })),
  }
}

/** Build one complete durable turn: start/step/message/end for every attempt. */
function turnEvents(
  attempts: readonly Attempt[],
): Parameters<typeof deriveTurnTokenUsage>[0] {
  const events: unknown[] = [{ type: 'turn/start', data: { turn: 1 } }]
  for (const [index, attempt] of attempts.entries()) {
    const step = index + 1
    events.push(
      { type: 'step/start', data: { turn: 1, step } },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step,
          message: attempt.message,
          usage: attempt.usage,
          stream: attempt.stream,
        },
      },
      { type: 'step/end', data: { turn: 1, step } },
    )
  }
  events.push({
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  return events.map((event, index) => ({
    ...(event as { type: string; data: unknown }),
    seq: index + 1,
    time: index,
  })) as unknown as Parameters<typeof deriveTurnTokenUsage>[0]
}

function responsesAttempt(
  provider: string,
  model: string,
  usage: ResponsesUsage,
): Attempt {
  const translator = new ResponsesStreamTranslator()
  const item = {
    type: 'message',
    id: `message-${provider}`,
    status: 'completed',
    content: [{ type: 'output_text', text: 'OK' }],
  }
  const chunks = [
    ...translator.push({ type: 'response.output_item.done', item }),
    ...translator.push({
      type: 'response.completed',
      response: { status: 'completed', output: [item], usage },
    }),
  ]
  return assembleAttempt(provider, model, chunks)
}

function chatCompletionsAttempt(usage: ChatCompletionsUsage): Attempt {
  const translator = new ChatCompletionsStreamTranslator()
  const chunks = [
    ...translator.push({ choices: [{ delta: { content: 'OK' } }] }),
    ...translator.push({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    ...translator.push({ choices: [], usage }),
  ]
  return assembleAttempt('copilot', 'gpt-4o', chunks)
}

type AntigravityUsage = NonNullable<
  NonNullable<AntigravityResponseEvent['response']>['usageMetadata']
>

async function antigravityAttempt(
  usageMetadata: AntigravityUsage,
): Promise<Attempt> {
  const translator = new AntigravityStreamTranslator()
  const chunks = await translator.push({
    response: {
      candidates: [
        {
          content: { parts: [{ text: 'OK' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata,
    },
  })
  return assembleAttempt('antigravity', 'gemini-3-flash', chunks)
}

test('Responses total_tokens reveals Codex and Grok single routes; omission stays hidden', () => {
  for (const [provider, model] of [
    ['codex', 'gpt-test'],
    ['grok', 'grok-test'],
  ] as const) {
    const wire = { input_tokens: 10, output_tokens: 5 }
    assert.equal(
      deriveTurnTokenUsage(
        turnEvents([responsesAttempt(provider, model, wire)]),
      ),
      undefined,
      `${provider} must not invent a total from disjoint counters`,
    )
    const usage = deriveTurnTokenUsage(
      turnEvents([
        responsesAttempt(provider, model, { ...wire, total_tokens: 15 }),
      ]),
    )
    assert.deepEqual(usage, {
      uncachedInputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      routes: [{ provider, model }],
    })
  }
})

test('Responses Codex → Grok → Codex folds to [Codex, Grok] and sums exact attempts', () => {
  const codex = (
    input_tokens: number,
    output_tokens: number,
    reasoning_tokens: number,
  ) =>
    responsesAttempt('codex', 'gpt-test', {
      input_tokens,
      output_tokens,
      total_tokens: input_tokens + output_tokens,
      output_tokens_details: { reasoning_tokens },
    })
  const usage = deriveTurnTokenUsage(
    turnEvents([
      codex(10, 5, 2),
      responsesAttempt('grok', 'grok-test', {
        input_tokens: 20,
        output_tokens: 7,
        total_tokens: 27,
        output_tokens_details: { reasoning_tokens: 1 },
      }),
      codex(3, 2, 1),
    ]),
  )
  assert.deepEqual(usage, {
    uncachedInputTokens: 33,
    outputTokens: 14,
    totalTokens: 47,
    reasoningTokens: 4,
    routes: [
      { provider: 'codex', model: 'gpt-test' },
      { provider: 'grok', model: 'grok-test' },
    ],
  })
})

test('Chat Completions total_tokens exposes a route without deriving from disjoint counters', () => {
  const wire = { prompt_tokens: 10, completion_tokens: 5 }
  assert.equal(
    deriveTurnTokenUsage(turnEvents([chatCompletionsAttempt(wire)])),
    undefined,
  )
  assert.deepEqual(
    deriveTurnTokenUsage(
      turnEvents([chatCompletionsAttempt({ ...wire, total_tokens: 15 })]),
    ),
    {
      uncachedInputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      routes: [{ provider: 'copilot', model: 'gpt-4o' }],
    },
  )
})

test('Antigravity keeps thoughts within output and preserves their exact full-call total', async () => {
  const wire = {
    promptTokenCount: 10,
    cachedContentTokenCount: 2,
    candidatesTokenCount: 4,
    thoughtsTokenCount: 1,
  }
  assert.equal(
    deriveTurnTokenUsage(turnEvents([await antigravityAttempt(wire)])),
    undefined,
  )

  const attempt = await antigravityAttempt({ ...wire, totalTokenCount: 15 })
  assert.ok(attempt.usage.reasoningTokens !== undefined)
  assert.ok(attempt.usage.reasoningTokens <= attempt.usage.outputTokens)
  assert.deepEqual(attempt.usage, {
    inputTokens: 8,
    outputTokens: 5,
    totalTokens: 15,
    cacheReadTokens: 2,
    reasoningTokens: 1,
  })
  assert.deepEqual(deriveTurnTokenUsage(turnEvents([attempt])), {
    uncachedInputTokens: 8,
    outputTokens: 5,
    totalTokens: 15,
    cacheReadTokens: 2,
    reasoningTokens: 1,
    routes: [{ provider: 'antigravity', model: 'gemini-3-flash' }],
  })
})
