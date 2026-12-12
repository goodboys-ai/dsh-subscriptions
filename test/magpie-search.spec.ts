import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import {
  MAGPIE_SEARCH_PROVIDER_ID,
  MagpieWebFetchProvider,
  MagpieWebSearchProvider,
  magpieWebSearchURL,
  normalizeMagpieSearchResponse,
} from '../src/providers/magpie-search.js'
import { DEFAULT_MAGPIE_BASE_URL } from '../src/providers/magpie-usage.js'

const searchText = [
  '1. DeepSeek Harness — https://www.deepseek.com/harness/en/',
  'Crawled: last month; Harness documentation',
  '2. [DSH repository](https://github.com/deepseek-ai/deepseek-harness)',
  'Source text',
].join('\n')

function mcpResponse(text = searchText): Response {
  return Response.json({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }], isError: false },
  })
}

function provider(
  fetchFn: typeof fetch,
  options: {
    apiKey?: () => Promise<string | undefined>
    baseURL?: string
    enabled?: () => boolean
    requestTimeoutMs?: number
  } = {},
): MagpieWebSearchProvider {
  return new MagpieWebSearchProvider({
    apiKey: options.apiKey ?? (async () => undefined),
    baseURL: options.baseURL ?? DEFAULT_MAGPIE_BASE_URL,
    enabled: options.enabled ?? (() => true),
    fetchFn,
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  })
}

test('Magpie search calls the MCP tool and preserves text with citations', async () => {
  let captured: RequestInit | undefined
  const search = provider(async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:3425/mcp/magpie/web-search')
    captured = init
    return mcpResponse()
  })
  const result = await search.search({
    query: 'DeepSeek Harness',
    maxResults: 2,
  })
  assert.equal(captured?.method, 'POST')
  assert.equal(captured?.redirect, 'error')
  assert.equal(new Headers(captured?.headers).get('authorization'), null)
  assert.deepEqual(JSON.parse(String(captured?.body)), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'web_search',
      arguments: { query: 'DeepSeek Harness', count: 2 },
    },
  })
  assert.deepEqual(result, {
    content: searchText,
    sources: [
      {
        url: 'https://www.deepseek.com/harness/en/',
        title: 'DeepSeek Harness',
      },
      {
        url: 'https://github.com/deepseek-ai/deepseek-harness',
        title: 'DSH repository',
      },
    ],
    truncated: false,
  })
})

test('DSH WebRuntime can pin Magpie and cap its native search citations', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: MAGPIE_SEARCH_PROVIDER_ID })
  ctx.web.registerSearchProvider(provider(async () => mcpResponse()))
  const result = await ctx.web.search({ query: 'q', maxResults: 1 })
  assert.deepEqual(result.sources, [
    {
      url: 'https://www.deepseek.com/harness/en/',
      title: 'DeepSeek Harness',
    },
  ])
  assert.equal(result.truncated, true)
  await ctx.fiber.dispose()
})

test('a disabled Magpie stays out of the host selection entirely', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  ctx.web.registerSearchProvider(
    provider(async () => mcpResponse(), { enabled: () => false }),
  )
  ctx.web.registerSearchProvider({
    id: 'another-search',
    available: () => true,
    search: async () => ({ sources: [], truncated: false }),
  })
  ctx.web.registerFetchProvider(
    new MagpieWebFetchProvider({
      apiKey: async () => undefined,
      baseURL: DEFAULT_MAGPIE_BASE_URL,
      enabled: () => false,
      fetchFn: async () => mcpResponse(),
    }),
  )
  ctx.web.registerFetchProvider({
    id: 'another-fetch',
    available: () => true,
    fetch: async () => ({
      url: 'https://example.com',
      statusCode: 200,
      body: { kind: 'text', content: '' },
      truncated: false,
    }),
  })
  // The opt-in gate is what keeps an unconfigured profile unchanged: the host
  // still sees exactly one usable provider and selects it.
  const searched = await ctx.web.search({ query: 'q' })
  assert.deepEqual(searched.sources, [])
  const fetched = await ctx.web.fetch({ url: 'https://example.com' })
  assert.equal(fetched.statusCode, 200)
  await ctx.fiber.dispose()
})

test('a disabled Magpie reports unavailable and never becomes ready', async () => {
  const search = provider(async () => mcpResponse(), { enabled: () => false })
  const fetchProvider = new MagpieWebFetchProvider({
    apiKey: async () => undefined,
    baseURL: DEFAULT_MAGPIE_BASE_URL,
    enabled: () => false,
    fetchFn: async () => mcpResponse(),
  })
  assert.equal(search.available(), false)
  assert.equal(await search.ready(), false)
  assert.equal(fetchProvider.available(), false)
  assert.equal(await fetchProvider.ready(), false)
})

test('enabled Magpie alongside another provider is intentionally ambiguous', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {})
  ctx.web.registerSearchProvider(provider(async () => mcpResponse()))
  ctx.web.registerSearchProvider({
    id: 'another-search',
    available: () => true,
    search: async () => ({ sources: [], truncated: false }),
  })
  ctx.web.registerFetchProvider(
    new MagpieWebFetchProvider({
      apiKey: async () => undefined,
      baseURL: DEFAULT_MAGPIE_BASE_URL,
      enabled: () => true,
      fetchFn: async () => mcpResponse(),
    }),
  )
  ctx.web.registerFetchProvider({
    id: 'another-fetch',
    available: () => true,
    fetch: async () => ({
      url: 'https://example.com',
      statusCode: 200,
      body: { kind: 'text', content: '' },
      truncated: false,
    }),
  })
  // Opting in is deliberate: an unset provider plus multiple available backends
  // requires an explicit choice, not a hidden Magpie fallback.
  await assert.rejects(ctx.web.search({ query: 'q' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'WEB_PROVIDER_AMBIGUOUS')
    return true
  })
  await assert.rejects(
    ctx.web.fetch({ url: 'https://example.com' }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'WEB_PROVIDER_AMBIGUOUS')
      return true
    },
  )
  await ctx.fiber.dispose()
})

test('remote Magpie preserves a proxy prefix and requires its gateway credential', async () => {
  const baseURL = 'https://gateway.example.invalid/proxy/v1'
  assert.equal(
    magpieWebSearchURL(baseURL),
    'https://gateway.example.invalid/proxy/mcp/magpie/web-search',
  )
  let fetched = false
  const missing = provider(
    async () => {
      fetched = true
      return mcpResponse()
    },
    { baseURL },
  )
  assert.equal(missing.available(), true)
  assert.equal(await missing.ready(), false)
  await assert.rejects(
    missing.search({ query: 'q' }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_AUTH_REQUIRED',
  )
  assert.equal(fetched, false)

  const authenticated = provider(
    async (url, init) => {
      assert.equal(
        String(url),
        'https://gateway.example.invalid/proxy/mcp/magpie/web-search',
      )
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer secret',
      )
      return mcpResponse()
    },
    { baseURL, apiKey: async () => 'secret' },
  )
  assert.equal(await authenticated.ready(), true)
  assert.equal((await authenticated.search({ query: 'q' })).content, searchText)
})

test('Magpie response normalization rejects upstream and malformed replies without leaking text', async () => {
  await assert.rejects(
    provider(async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'private upstream diagnostic' }],
        },
      }),
    ).search({ query: 'q' }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'MAGPIE_SEARCH_UPSTREAM')
      assert.doesNotMatch(String(error), /private upstream diagnostic/)
      return true
    },
  )
  assert.throws(
    () => normalizeMagpieSearchResponse({ jsonrpc: '2.0', id: 1, result: {} }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_SEARCH_RESPONSE',
  )
  await assert.rejects(
    provider(async () => new Response('not JSON')).search({ query: 'q' }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_SEARCH_RESPONSE',
  )
})

test('Magpie maps unsupported, authentication, and rate-limit responses', async (t) => {
  const cases = [
    [404, 'MAGPIE_SEARCH_UNSUPPORTED'],
    [403, 'MAGPIE_AUTH_REQUIRED'],
    [429, 'MAGPIE_SEARCH_RATE_LIMIT'],
    [503, 'MAGPIE_SEARCH_UPSTREAM'],
  ] as const
  for (const [status, code] of cases) {
    await t.test(`${status} → ${code}`, async () => {
      await assert.rejects(
        provider(async () => new Response(null, { status })).search({
          query: 'q',
        }),
        (error: unknown) => (error as { code?: string }).code === code,
      )
    })
  }
})

test('Magpie accepts an SSE MCP response', async () => {
  let accept: string | null = null
  const search = provider(async (_url, init) => {
    accept = new Headers(init?.headers).get('accept')
    return new Response(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: searchText }],
          isError: false,
        },
      })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  const result = await search.search({ query: 'q' })
  assert.equal(accept, 'application/json, text/event-stream')
  assert.equal(result.content, searchText)
  assert.equal(result.sources.length, 2)
})

test('Magpie citation parsing handles punctuation, parentheses, duplicates, and unsafe URLs', () => {
  const text = [
    '1. Example — https://example.com/article.',
    '2. [Wikipedia](https://en.wikipedia.org/wiki/Function_(mathematics))',
    '3. Duplicate — https://example.com/article',
    '4. Unsafe — javascript:alert(1)',
  ].join('\n')
  const result = normalizeMagpieSearchResponse({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }] },
  })
  assert.deepEqual(result.sources, [
    { url: 'https://example.com/article', title: 'Example' },
    {
      url: 'https://en.wikipedia.org/wiki/Function_(mathematics)',
      title: 'Wikipedia',
    },
  ])
})

test('Magpie rejects malformed and cleartext-remote credentials without leaking them', async () => {
  let fetched = false
  const malformed = provider(
    async () => {
      fetched = true
      return mcpResponse()
    },
    {
      baseURL: 'https://gateway.example.invalid/v1',
      apiKey: async () => 'secret\nbad',
    },
  )
  await assert.rejects(malformed.search({ query: 'q' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'MAGPIE_AUTH_REQUIRED')
    assert.doesNotMatch(String(error), /secret|bad/)
    return true
  })
  assert.equal(fetched, false)

  const insecure = provider(
    async () => {
      fetched = true
      return mcpResponse()
    },
    {
      baseURL: 'http://gateway.example.invalid/v1',
      apiKey: async () => 'secret',
    },
  )
  assert.equal(insecure.available(), false)
  assert.equal(await insecure.ready(), false)
  await assert.rejects(
    insecure.search({ query: 'q' }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_INSECURE_GATEWAY',
  )
  assert.equal(fetched, false)
})

test('Magpie credential resolution honors pre-abort and its own timeout', async () => {
  let resolved = 0
  const controller = new AbortController()
  controller.abort()
  const cancelled = provider(async () => mcpResponse(), {
    apiKey: async () => {
      resolved += 1
      return undefined
    },
  })
  await assert.rejects(
    cancelled.search({ query: 'q' }, controller.signal),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_SEARCH_CANCELLED',
  )
  assert.equal(resolved, 0)

  const timed = provider(async () => mcpResponse(), {
    apiKey: () => new Promise<string | undefined>(() => {}),
    requestTimeoutMs: 10,
  })
  await assert.rejects(
    timed.search({ query: 'q' }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_SEARCH_TIMEOUT',
  )
})

test('Magpie classifies cancellation and timeout while reading the MCP body', async (t) => {
  const stalled = (init?: RequestInit): Response => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener(
          'abort',
          () => controller.error(init.signal?.reason),
          { once: true },
        )
      },
    })
    return new Response(body, {
      headers: { 'content-type': 'application/json' },
    })
  }
  await t.test('timeout', async () => {
    const search = provider(async (_url, init) => stalled(init), {
      requestTimeoutMs: 10,
    })
    await assert.rejects(
      search.search({ query: 'q' }),
      (error: unknown) =>
        (error as { code?: string }).code === 'MAGPIE_SEARCH_TIMEOUT',
    )
  })
  await t.test('caller cancellation', async () => {
    const controller = new AbortController()
    const search = provider(async (_url, init) => {
      setTimeout(() => controller.abort(), 10)
      return stalled(init)
    })
    await assert.rejects(
      search.search({ query: 'q' }, controller.signal),
      (error: unknown) =>
        (error as { code?: string }).code === 'MAGPIE_SEARCH_CANCELLED',
    )
  })
})

test('Magpie attempts a selected loopback gateway and reports transport failure', async () => {
  let calls = 0
  const search = provider(async () => {
    calls += 1
    throw new Error('offline')
  })
  assert.equal(search.available(), true)
  assert.equal(await search.ready(), true)
  await assert.rejects(
    search.search({ query: 'q' }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_SEARCH_TRANSPORT',
  )
  assert.equal(calls, 1)
})

test('Magpie availability validates configuration without a network probe', async () => {
  const invalid = provider(async () => mcpResponse(), {
    baseURL: 'file:///tmp/magpie',
  })
  assert.equal(invalid.available(), false)
  assert.equal(await invalid.ready(), false)
})
