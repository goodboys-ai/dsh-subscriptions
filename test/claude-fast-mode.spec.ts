/** Claude fast-mode wire, refusal, and cooldown checks with synthetic responses. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { LlmError, MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  ACCOUNT_SUSPENDED_CODE,
  CATALOG_FAILURE_COOLDOWN_MIN_MS,
  httpLlmError,
} from '../src/providers/common.js'
import {
  CLAUDE_BETA_FALLBACK,
  CLAUDE_FAST_MODE_BETA,
  CLAUDE_FAST_REFUSAL_BODY_LIMIT,
  ClaudeAdapter,
  claudeSupportsFastMode,
} from '../src/providers/claude.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ClaudeSession } from '../src/auth/store.js'

const MODEL = 'claude-opus-5-5'
const OTHER_MODEL = 'claude-fable-5-2'

function tokens(accounts: readonly string[] = ['acct']) {
  const sessions = Object.fromEntries(
    accounts.map((key) => [
      key,
      {
        accessToken: `synthetic-${key}`,
        refreshToken: 'synthetic-refresh',
        expiresAt: Date.now() + 3_600_000,
        scopes: 'scope',
      } satisfies ClaudeSession,
    ]),
  )
  return new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (session) => Promise.resolve(session),
      isPermanent: () => false,
    }),
    io: {
      list: () =>
        Promise.resolve(
          accounts.map((key) => ({ key, session: sessions[key]! })),
        ),
      get: (key) => Promise.resolve(sessions[key ?? accounts[0]!]!),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
}

const SUCCESS = [
  {
    type: 'message_start',
    message: { usage: { input_tokens: 3, output_tokens: 1 } },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'OK' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('')

interface Sent {
  body: Record<string, unknown>
  beta: string
}

function request(
  model: string,
  purpose?: GenerateOptions['purpose'],
): GenerateOptions {
  return {
    provider: 'claude',
    model,
    system: 'be brief',
    messages: [
      {
        id: MessageId('m'),
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'user' },
      },
    ],
    maxTokens: 1_000,
    sessionId: 'session' as NonNullable<GenerateOptions['sessionId']>,
    ...(purpose === undefined ? {} : { purpose }),
  }
}

const refusal =
  (status: number, message: string, headers?: HeadersInit) => () =>
    new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message },
      }),
      { status, ...(headers === undefined ? {} : { headers }) },
    )

async function turn(options: {
  model: string
  fast: boolean | undefined
  purpose?: GenerateOptions['purpose']
  responses?: (() => Response)[]
}): Promise<{
  sent: Sent[]
  ok: boolean
  warnings: string[]
  error?: unknown
}> {
  const original = globalThis.fetch
  const sent: Sent[] = []
  const responses = options.responses ?? [() => new Response(SUCCESS)]
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    sent.push({
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      beta: headers.get('anthropic-beta') ?? '',
    })
    return responses[Math.min(sent.length - 1, responses.length - 1)]()
  }) as typeof globalThis.fetch
  const warnings: string[] = []
  try {
    const adapter = new ClaudeAdapter({
      models: [{ id: options.model, name: options.model }],
      streamIdleTimeoutMs: 1_000,
      tokens: tokens(),
      discovery: false,
      resolveCliVersion: async () => '2.1.999',
      onWarn: (message) => {
        warnings.push(message)
      },
      ...(options.fast === undefined ? {} : { speedFor: () => options.fast! }),
    })
    try {
      for await (const _chunk of adapter.stream(
        request(options.model, options.purpose),
      )) {
        // Drain the real adapter.
      }
      return { sent, ok: true, warnings }
    } catch (error) {
      return { sent, ok: false, warnings, error }
    }
  } finally {
    globalThis.fetch = original
  }
}

test('fast mode adds speed and its beta while preserving every existing beta', async () => {
  const result = await turn({ model: MODEL, fast: true })
  assert.equal(result.ok, true)
  assert.equal(result.sent.length, 1)
  assert.equal(result.sent[0].body.speed, 'fast')
  const betas = result.sent[0].beta.split(',')
  for (const beta of CLAUDE_BETA_FALLBACK.split(','))
    assert.ok(betas.includes(beta))
  assert.ok(betas.includes(CLAUDE_FAST_MODE_BETA))
})

test('standard, unsupported, compaction, and session-title requests stay standard', async () => {
  for (const scenario of [
    { model: MODEL, fast: false },
    { model: MODEL, fast: undefined },
    { model: 'claude-sonnet-5-5', fast: true },
    {
      model: MODEL,
      fast: true,
      purpose: 'compaction' as unknown as GenerateOptions['purpose'],
    },
    {
      model: MODEL,
      fast: true,
      purpose: 'session-title' as unknown as GenerateOptions['purpose'],
    },
  ]) {
    const result = await turn(scenario)
    assert.equal(result.ok, true, JSON.stringify(scenario))
    assert.equal(result.sent[0].body.speed, undefined)
    assert.equal(result.sent[0].beta, CLAUDE_BETA_FALLBACK)
  }
})

test('only a refused fast attempt retries once at standard speed', async () => {
  for (const refused of [
    refusal(429, 'Fast mode rate limit exceeded'),
    refusal(529, 'Overloaded'),
    refusal(400, 'Fast mode requires usage credits'),
    refusal(402, 'Payment required: credits_required'),
    refusal(403, 'Fast mode has been disabled by your organization'),
    refusal(400, 'speed: unsupported value'),
    refusal(400, 'Extra usage is required'),
  ]) {
    const result = await turn({
      model: MODEL,
      fast: true,
      responses: [refused, () => new Response(SUCCESS)],
    })
    assert.equal(result.ok, true)
    assert.equal(result.sent.length, 2)
    assert.equal(result.sent[0].body.speed, 'fast')
    assert.equal(result.sent[1].body.speed, undefined)
    assert.equal(result.sent[1].beta, CLAUDE_BETA_FALLBACK)
    assert.match(result.warnings.join('\n'), /fast mode was refused/)
  }
})

test('unrelated failures, standard requests, and suspended accounts do not fall back', async () => {
  const unrelated = await turn({
    model: MODEL,
    fast: true,
    responses: [refusal(400, 'messages: field required')],
  })
  assert.equal(unrelated.ok, false)
  assert.equal(unrelated.sent.length, 1)
  const standard = await turn({
    model: MODEL,
    fast: false,
    responses: [refusal(400, 'Fast mode requires usage credits')],
  })
  assert.equal(standard.ok, false)
  assert.equal(standard.sent.length, 1)
  const suspended = await turn({
    model: MODEL,
    fast: true,
    responses: [
      () =>
        new Response(
          JSON.stringify({
            error: {
              message: 'Fast mode disabled; synthetic-secret',
              details: [{ reason: 'TOS_VIOLATION' }],
            },
          }),
          { status: 403 },
        ),
    ],
  })
  assert.equal(suspended.ok, false)
  assert.equal(suspended.sent.length, 1)
  assert.ok(suspended.error instanceof LlmError)
  assert.equal(suspended.error.code, ACCOUNT_SUSPENDED_CODE)
  assert.doesNotMatch(String(suspended.error), /synthetic-secret/)
})

test('Standard marker errors never clone or classify while fast still falls back', async () => {
  const original = Response.prototype.clone
  let clones = 0
  Response.prototype.clone = function (this: Response): Response {
    clones += 1
    return original.call(this)
  }
  try {
    const standard = await turn({
      model: MODEL,
      fast: false,
      responses: [refusal(400, 'Fast mode requires usage credits')],
    })
    assert.equal(standard.ok, false)
    assert.equal(standard.sent.length, 1)
    assert.equal(clones, 0)

    const fast = await turn({
      model: MODEL,
      fast: true,
      responses: [
        refusal(400, 'Fast mode requires usage credits'),
        () => new Response(SUCCESS),
      ],
    })
    assert.equal(fast.ok, true)
    assert.equal(fast.sent.length, 2)
    assert.equal(fast.sent[1].body.speed, undefined)
    assert.equal(clones, 1)
  } finally {
    Response.prototype.clone = original
  }
})

test('refusal classification is bounded and never leaks the inspected body', async () => {
  const secret = 'synthetic-secret'
  const within = await turn({
    model: MODEL,
    fast: true,
    responses: [
      refusal(402, `Fast mode requires usage credits: ${secret}`),
      () => new Response(SUCCESS),
    ],
  })
  assert.equal(within.ok, true)
  assert.equal(within.sent.length, 2)
  assert.doesNotMatch(within.warnings.join('\n'), new RegExp(secret))
  const beyondLimit = await turn({
    model: MODEL,
    fast: true,
    responses: [
      () =>
        new Response('x'.repeat(CLAUDE_FAST_REFUSAL_BODY_LIMIT) + 'fast mode', {
          status: 400,
        }),
    ],
  })
  assert.equal(beyondLimit.ok, false)
  assert.equal(beyondLimit.sent.length, 1)
  assert.ok(beyondLimit.error instanceof LlmError)
  assert.doesNotMatch(
    beyondLimit.error.message,
    /fast mode|provider response text/i,
  )
})

test('fast model support includes all documented aliases and dated snapshots', () => {
  for (const model of [
    'claude-opus-5-5',
    'claude-opus-5-5-20260901',
    'claude-fable-5-2',
    'claude-fable-5-2-20261115',
    'claude-mythos-5-2',
    'claude-mythos-5-2-20261115',
    'claude-opus-5',
    'claude-opus-5-20260601',
  ])
    assert.equal(claudeSupportsFastMode(model), true, model)
  for (const model of [
    'claude-sonnet-5-5',
    'claude-sonnet-5-5-20260901',
    'claude-haiku-5-5',
    'claude-opus-4-8',
    'claude-opus-4-7-20260101',
    'claude-opus-5-5-fast',
  ])
    assert.equal(claudeSupportsFastMode(model), false, model)
})

test('sanitized public errors still support private refusal classification', async () => {
  const response = refusal(402, 'Fast mode requires credits_required')()
  const error = await httpLlmError(response, 'claude API')
  assert.match(error.message, /provider response body omitted/)
  const adapter = new ClaudeAdapter({
    models: [{ id: MODEL }],
    streamIdleTimeoutMs: 1_000,
    tokens: tokens(),
    discovery: false,
  })
  const classified = await (
    adapter as unknown as {
      failure(
        response: Response,
        fast: boolean,
      ): Promise<{ fastRefusal: boolean }>
    }
  ).failure(refusal(402, 'Fast mode requires credits_required')(), true)
  assert.equal(classified.fastRefusal, true)
})

interface CooldownSent {
  account: string
  model: string
  speed: unknown
}

async function cooldownHarness(models = [MODEL, OTHER_MODEL]) {
  const originalFetch = globalThis.fetch
  const originalNow = Date.now
  const accounts = ['a', 'b']
  const sent: CooldownSent[] = []
  const refusals = new Map<string, (() => Response)[]>()
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const authorization = headers.get('authorization')
    const account =
      accounts.find((key) => authorization === `Bearer synthetic-${key}`) ??
      'unknown'
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    const model = String(body.model)
    sent.push({ account, model, speed: body.speed })
    const key = `${account}\0${model}`
    const next = body.speed === 'fast' ? refusals.get(key)?.shift() : undefined
    return next ? next() : new Response(SUCCESS)
  }) as typeof globalThis.fetch
  const adapter = new ClaudeAdapter({
    models: models.map((id) => ({ id, name: id })),
    streamIdleTimeoutMs: 1_000,
    tokens: tokens(accounts),
    discovery: false,
    resolveCliVersion: async () => '2.1.999',
    speedFor: () => true,
  })
  return {
    adapter,
    sent,
    refuse(account: string, model: string, response: () => Response) {
      const key = `${account}\0${model}`
      refusals.set(key, [...(refusals.get(key) ?? []), response])
    },
    async run(account: string, model: string) {
      for await (const _chunk of adapter.streamAccount(
        request(model),
        account,
      )) {
        // Drain the real account-scoped path.
      }
    },
    restore() {
      globalThis.fetch = originalFetch
      Date.now = originalNow
    },
  }
}

function speeds(sent: CooldownSent[], start: number): unknown[] {
  return sent.slice(start).map((entry) => entry.speed)
}

test('cooldown isolates accounts/models, expires, and separates catalog refresh from explicit clears', async () => {
  const harness = await cooldownHarness()
  let now = 1_000_000
  Date.now = () => now
  try {
    harness.refuse('a', MODEL, refusal(400, 'Fast mode requires usage credits'))
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, 0), ['fast', undefined])
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, 2), [undefined])
    await harness.run('a', OTHER_MODEL)
    assert.deepEqual(speeds(harness.sent, 3), ['fast'])
    await harness.run('b', MODEL)
    assert.deepEqual(speeds(harness.sent, 4), ['fast'])
    assert.equal(harness.sent[4].account, 'b')

    now += 299_999
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, 5), [undefined])
    now += 1
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, 6), ['fast'])

    harness.refuse('a', MODEL, refusal(400, 'Fast mode requires usage credits'))
    await harness.run('a', MODEL)
    harness.refuse('b', MODEL, refusal(400, 'Fast mode requires usage credits'))
    await harness.run('b', MODEL)
    harness.adapter.clearAccountCatalog('a')
    let start = harness.sent.length
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, start), [undefined])
    start = harness.sent.length
    await harness.run('b', MODEL)
    assert.deepEqual(speeds(harness.sent, start), [undefined])

    // The explicit account-scoped clear is separate from catalog invalidation.
    harness.adapter.clearFastCooldown('a')
    start = harness.sent.length
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, start), ['fast'])
    start = harness.sent.length
    await harness.run('b', MODEL)
    assert.deepEqual(speeds(harness.sent, start), [undefined])

    harness.refuse('a', MODEL, refusal(400, 'Fast mode requires usage credits'))
    await harness.run('a', MODEL)
    harness.adapter.clearFastCooldown('a', MODEL)
    start = harness.sent.length
    await harness.run('a', MODEL)
    assert.deepEqual(speeds(harness.sent, start), ['fast'])
  } finally {
    harness.restore()
  }
})

test('429 cooldown uses default, minimum, and maximum time boundaries', async () => {
  for (const scenario of [
    { retryAfter: undefined, expected: 60_000 },
    { retryAfter: '1', expected: 15_000 },
    { retryAfter: '999', expected: 300_000 },
  ]) {
    const harness = await cooldownHarness([MODEL])
    let now = 2_000_000
    Date.now = () => now
    try {
      harness.refuse(
        'a',
        MODEL,
        refusal(429, 'Fast mode rate limit exceeded', {
          ...(scenario.retryAfter === undefined
            ? {}
            : { 'retry-after': scenario.retryAfter }),
        }),
      )
      await harness.run('a', MODEL)
      assert.deepEqual(speeds(harness.sent, 0), ['fast', undefined])
      now += scenario.expected - 1
      let start = harness.sent.length
      await harness.run('a', MODEL)
      assert.deepEqual(speeds(harness.sent, start), [undefined])
      now += 1
      start = harness.sent.length
      await harness.run('a', MODEL)
      assert.deepEqual(speeds(harness.sent, start), ['fast'])
    } finally {
      harness.restore()
    }
  }
})

test('fastCapableModels is silent on cold errors and reuses a warm catalog offline', async () => {
  const originalFetch = globalThis.fetch
  const originalNow = Date.now
  let now = 3_000_000
  Date.now = () => now
  const warnings: string[] = []
  try {
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as typeof globalThis.fetch
    const cold = new ClaudeAdapter({
      models: [{ id: MODEL, name: MODEL }],
      streamIdleTimeoutMs: 1_000,
      tokens: tokens(),
      discovery: true,
      resolveCliVersion: async () => '2.1.999',
      onWarn: (message) => {
        warnings.push(message)
      },
    })
    assert.deepEqual(await cold.fastCapableModels(), [])
    assert.deepEqual(await cold.fastCapableModels('acct'), [])
    assert.deepEqual(warnings, [])

    // A cold discovery failure now enters a short cooldown, so an immediate
    // retry stays silent instead of re-hitting the dead endpoint on every
    // poll. Past that window the next read discovers normally again.
    now += CATALOG_FAILURE_COOLDOWN_MIN_MS
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: MODEL, display_name: MODEL },
            { id: 'claude-sonnet-5-5', display_name: 'Sonnet' },
          ],
        }),
      )) as typeof globalThis.fetch
    assert.deepEqual(await cold.fastCapableModels(), [MODEL])
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as typeof globalThis.fetch
    now += 24 * 60 * 60_000
    assert.deepEqual(await cold.fastCapableModels(), [MODEL])
    assert.deepEqual(warnings, [])
    // Let the stale-while-revalidate rejection settle before restoring fetch.
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    globalThis.fetch = originalFetch
    Date.now = originalNow
  }
})

test('a hung cold account aborts without blocking another account catalog', async () => {
  const originalFetch = globalThis.fetch
  let aborted = false
  let sawSignal = false
  const warnings: string[] = []
  try {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const authorization = new Headers(init?.headers).get('authorization')
      if (authorization === 'Bearer synthetic-a') {
        sawSignal = init?.signal !== undefined
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true
          },
          { once: true },
        )
        // Deliberately never settle, even after the abort event fires.
        return new Promise<Response>(() => {})
      }
      return new Response(
        JSON.stringify({ data: [{ id: MODEL, display_name: MODEL }] }),
      )
    }) as typeof globalThis.fetch
    const adapter = new ClaudeAdapter({
      models: [{ id: MODEL, name: MODEL }],
      streamIdleTimeoutMs: 1_000,
      tokens: tokens(['a', 'b']),
      discovery: true,
      discoveryTimeoutMs: 10,
      resolveCliVersion: async () => '2.1.999',
      onWarn: (message) => {
        warnings.push(message)
      },
    })
    const pending = adapter.fastCapableModels()
    assert.deepEqual(await pending, [MODEL])
    assert.equal(sawSignal, true)
    assert.equal(aborted, true)
    assert.deepEqual(warnings, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})
