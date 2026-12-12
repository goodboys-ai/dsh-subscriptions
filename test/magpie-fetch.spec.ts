import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import {
  MAGPIE_SEARCH_PROVIDER_ID,
  MagpieWebFetchProvider,
  normalizeMagpieFetchResponse,
} from '../src/providers/magpie-search.js'
import { DEFAULT_MAGPIE_BASE_URL } from '../src/providers/magpie-usage.js'

const pageText = [
  'URL: https://example.com/final',
  'Title: Example page',
  '',
  '# Example',
  '',
  'Markdown body',
  '',
  '[500 more characters: call web_fetch with offset=500 to read on]',
].join('\n')

function mcpResponse(text = pageText): Response {
  return Response.json({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }], isError: false },
  })
}

function provider(
  fetchFn: typeof fetch,
  enabled: () => boolean = () => true,
): MagpieWebFetchProvider {
  return new MagpieWebFetchProvider({
    apiKey: async () => undefined,
    baseURL: DEFAULT_MAGPIE_BASE_URL,
    enabled,
    fetchFn,
  })
}

test('Magpie fetch calls web_fetch and normalizes the final URL, Markdown, and truncation', async () => {
  let captured: RequestInit | undefined
  const search = provider(async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:3425/mcp/magpie/web-search')
    captured = init
    return mcpResponse()
  })
  const result = await search.fetch({ url: 'https://example.com/start' })
  assert.deepEqual(JSON.parse(String(captured?.body)), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'web_fetch',
      arguments: { url: 'https://example.com/start' },
    },
  })
  assert.deepEqual(result, {
    url: 'https://example.com/final',
    statusCode: 200,
    body: { kind: 'text', content: pageText },
    truncated: true,
  })
})

test('DSH WebRuntime can pin Magpie for native web_fetch', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { fetchProvider: MAGPIE_SEARCH_PROVIDER_ID })
  ctx.web.registerFetchProvider(provider(async () => mcpResponse()))
  const result = await ctx.web.fetch({ url: 'https://example.com/start' })
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.kind, 'text')
  assert.equal(result.truncated, true)
  await ctx.fiber.dispose()
})

test('Magpie fetch falls back to the request URL and reports no pagination', () => {
  const content = '# No metadata here'
  const result = normalizeMagpieFetchResponse(
    {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: content }] },
    },
    'https://example.com/start',
  )
  assert.deepEqual(result, {
    url: 'https://example.com/start',
    statusCode: 200,
    body: { kind: 'text', content },
    truncated: false,
  })
})

test('Magpie fetch rejects upstream and malformed replies without leaking text', async () => {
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
    ).fetch({ url: 'https://example.com' }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'MAGPIE_FETCH_UPSTREAM')
      assert.doesNotMatch(String(error), /private upstream diagnostic/)
      return true
    },
  )
  await assert.rejects(
    provider(async () => new Response('not JSON')).fetch({
      url: 'https://example.com',
    }),
    (error: unknown) =>
      (error as { code?: string }).code === 'MAGPIE_FETCH_RESPONSE',
  )
})
