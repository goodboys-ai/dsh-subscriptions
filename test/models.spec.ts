/**
 * Login-gated model catalogs and live discovery: `listModels` returns [] when
 * logged out, maps discovered catalogs when logged in (via an injected fetch,
 * no network), and falls back to the static catalog with a warning on
 * discovery failure.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { LlmError, MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import {
  CodexAdapter,
  codexRequestBody,
  fetchCodexModels,
  isCodexPermanentRefreshError,
} from '../src/providers/codex.js'
import type { PoolAdapter } from '../src/providers/pool.js'
import { toResponsesInput } from '../src/translate/responses.js'
import { resolveImages } from '../src/translate/resolved.js'
import { GrokAdapter } from '../src/providers/grok.js'
import {
  ClaudeAdapter,
  claudeRequestBody,
  fetchClaudeModels,
} from '../src/providers/claude.js'
import { Config } from '../src/index.js'
import { CopilotAdapter, fetchCopilotModels } from '../src/providers/copilot.js'
import {
  CATALOG_FAILURE_COOLDOWN_MAX_MS,
  CATALOG_FAILURE_COOLDOWN_MIN_MS,
  CatalogCooldownError,
  discoverOrRetryAuth,
  ModelCatalogCache,
  OAuthEndpointError,
  withCallerCancellation,
} from '../src/providers/common.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type {
  CatalogPersistence,
  CatalogSnapshot,
  FetchFn,
} from '../src/providers/common.js'
import type {
  ClaudeSession,
  CodexSession,
  CopilotSession,
  GrokSession,
} from '../src/auth/store.js'
import { oauthEndpointError, withTimeout } from '../src/providers/common.js'

const STATIC_CODEX = [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }]
const STATIC_CLAUDE = [{ id: 'claude-opus-4-5', name: 'Claude Opus 4.5' }]
const STATIC_GROK = [{ id: 'grok-4', name: 'Grok 4' }]

test('Codex projects current harness tool messages into correlated Responses outputs', async () => {
  const messages = await resolveImages(
    [
      {
        id: MessageId('tool-message'),
        role: 'tool',
        toolCallId: 'call-current',
        source: { kind: 'tool', callId: 'call-current' },
        content: [{ type: 'text', text: 'done' }],
        isError: false,
      } as unknown as Message,
    ],
    undefined,
  )
  assert.deepEqual(toResponsesInput(messages).input, [
    { type: 'function_call_output', call_id: 'call-current', output: 'done' },
  ])
})

test('Codex context overrides clamp per account, restore defaults, and distrust missing maxima', async () => {
  let requested: number | undefined = 512_000
  const sessions = {
    pro: {
      accessToken: 'pro',
      refreshToken: 'r',
      accountId: 'pro',
      expiresAt: Date.now() + 3600000,
    },
    plus: {
      accessToken: 'plus',
      refreshToken: 'r',
      accountId: 'plus',
      expiresAt: Date.now() + 3600000,
    },
  }
  const adapter = new CodexAdapter({
    models: [],
    discovery: true,
    tokens: memoryAccounts(sessions),
    streamIdleTimeoutMs: 1000,
    contextWindowOf: () => requested,
    fetchFn: (async (_url, init) =>
      new Response(
        JSON.stringify({
          models: [
            {
              slug: 'm',
              context_window: 272000,
              max_context_window:
                new Headers(init?.headers).get('chatgpt-account-id') === 'pro'
                  ? 872000
                  : 300000,
            },
            { slug: 'unknown-max', context_window: 272000 },
          ],
        }),
      )) as FetchFn,
  })
  assert.equal(
    (await adapter.resolveOwnModel('codex', 'm', 'pro')).context?.contextWindow,
    512000,
  )
  assert.equal(
    (await adapter.resolveOwnModel('codex', 'm', 'plus')).context
      ?.contextWindow,
    300000,
  )
  assert.equal(
    (await adapter.resolveOwnModel('codex', 'unknown-max', 'pro')).context
      ?.contextWindow,
    272000,
  )
  requested = undefined
  // No explicit override follows the conservative local default, not the API max.
  assert.equal(
    (await adapter.resolveOwnModel('codex', 'm', 'pro')).context?.contextWindow,
    128000,
  )
  requested = 128000
  assert.equal(
    (await adapter.resolveOwnModel('codex', 'm', 'pro')).context?.contextWindow,
    128000,
  )
})

test('Codex local output reserve defaults to 8192 and explicit model limits still win', async () => {
  const adapter = new CodexAdapter({
    models: [],
    discovery: false,
    tokens: memoryAccounts({}),
    streamIdleTimeoutMs: 1000,
  })
  const resolved = await adapter.resolveModel('codex', 'm')
  assert.equal(resolved.defaultMaxTokens, 8192)
  assert.equal(resolved.context?.contextWindow, 128000)
  const custom = new CodexAdapter({
    models: [{ id: 'm', maxTokens: 32768, contextWindow: 200000 }],
    discovery: false,
    tokens: memoryAccounts({}),
    streamIdleTimeoutMs: 1000,
  })
  const overridden = await custom.resolveModel('codex', 'm')
  assert.equal(overridden.defaultMaxTokens, 32768)
  assert.equal(overridden.context?.contextWindow, 200000)
})

const codexSession: CodexSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  accountId: 'acct-1',
}
const claudeSession: ClaudeSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  scopes: 'scope',
}
const grokSession: GrokSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: Date.now() + 3_600_000,
  tokenEndpoint: 'https://auth.x.ai/token',
}
const copilotSession: CopilotSession = {
  accessToken: 'copilot-at',
  refreshToken: 'gh-token',
  expiresAt: Date.now() + 3_600_000,
}

/** An AccountTokenManager over several in-memory sessions (insertion order = default first). */
function memoryAccounts<
  S extends { accessToken: string; refreshToken: string; expiresAt: number },
>(accounts: Record<string, S>): AccountTokenManager<S> {
  const stored = new Map(Object.entries(accounts))
  return new AccountTokenManager<S>({
    provider: 'codex',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (session) => Promise.resolve(session),
      isPermanent: () => false,
    }),
    io: {
      list: () =>
        Promise.resolve(
          [...stored.entries()].map(([key, session]) => ({ key, session })),
        ),
      get: (account) =>
        Promise.resolve(
          account === undefined
            ? stored.values().next().value
            : stored.get(account),
        ),
      save: (account, session) => {
        stored.set(account, session)
        return Promise.resolve()
      },
      remove: (account) => {
        stored.delete(account)
        return Promise.resolve()
      },
    },
  })
}

/** An AccountTokenManager over an in-memory session; refresh never fires in these tests. */
function memoryTokens<
  S extends { accessToken: string; refreshToken: string; expiresAt: number },
>(initial: S | undefined): AccountTokenManager<S> {
  let stored = initial
  return new AccountTokenManager<S>({
    provider: 'codex',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (session) => Promise.resolve(session),
      isPermanent: () => false,
    }),
    io: {
      list: () =>
        Promise.resolve(
          stored === undefined ? [] : [{ key: 'acct', session: stored }],
        ),
      get: () => Promise.resolve(stored),
      save: (_account, session) => {
        stored = session
        return Promise.resolve()
      },
      remove: () => {
        stored = undefined
        return Promise.resolve()
      },
    },
  })
}

/** A fetch implementation answering one JSON payload; records invocation count. */
function fakeFetch(
  payload: unknown,
  status = 200,
): { fetchFn: FetchFn; calls: () => number } {
  let calls = 0
  const fetchFn: FetchFn = (() => {
    calls += 1
    return Promise.resolve(new Response(JSON.stringify(payload), { status }))
  }) as FetchFn
  return { fetchFn, calls: () => calls }
}

function codexAdapter(overrides: {
  session?: CodexSession
  discovery?: boolean
  fetchFn?: FetchFn
  warnings?: string[]
  defaultEffortOf?: (model: string) => string | undefined
}): CodexAdapter {
  return new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(overrides.session),
    discovery: overrides.discovery ?? true,
    ...(overrides.fetchFn === undefined ? {} : { fetchFn: overrides.fetchFn }),
    ...(overrides.warnings === undefined
      ? {}
      : {
          onWarn: (message: string) => {
            overrides.warnings?.push(message)
          },
        }),
    ...(overrides.defaultEffortOf === undefined
      ? {}
      : { defaultEffortOf: overrides.defaultEffortOf }),
  })
}

const CODEX_MODELS_PAYLOAD = {
  models: [
    {
      slug: 'gpt-5.2-codex',
      display_name: 'GPT-5.2 Codex',
      description: 'newest',
      context_window: 500_000,
      supported_reasoning_levels: [
        { effort: 'low', description: 'fast' },
        { effort: 'high', description: 'thorough' },
        { effort: 'ultra', description: 'client-side delegation mode' },
      ],
      default_reasoning_level: 'high',
      visibility: 'list',
      priority: 2,
    },
    {
      slug: 'gpt-5.1-codex',
      display_name: 'GPT-5.1 Codex',
      visibility: 'list',
      priority: 1,
    },
    {
      slug: 'gpt-hidden',
      display_name: 'Hidden',
      visibility: 'hide',
      priority: 0,
    },
    { slug: 'gpt-none', display_name: 'None', visibility: 'none', priority: 0 },
  ],
}

test('listModels returns [] when logged out (codex, claude, grok)', async () => {
  const codex = codexAdapter({})
  assert.deepEqual(await codex.listModels('codex'), [])
  const claude = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens<ClaudeSession>(undefined),
    discovery: false,
  })
  assert.deepEqual(await claude.listModels('claude'), [])
  const grok = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens<GrokSession>(undefined),
    discovery: true,
    fetchFn: fakeFetch({ data: [{ id: 'grok-9' }] }).fetchFn,
  })
  assert.deepEqual(await grok.listModels('grok'), [])
})

test('codex catalog version gates GPT-6 and supports an explicit compatibility override', async () => {
  const seen: string[] = []
  const fetchFn: FetchFn = async (input) => {
    const version =
      new URL(String(input)).searchParams.get('client_version') ?? ''
    seen.push(version)
    return new Response(
      JSON.stringify({
        models:
          version === '0.147.0'
            ? [{ slug: 'gpt-5.6-sol' }]
            : [
                {
                  slug: 'gpt-6-astra',
                  visibility: 'list',
                  supported_reasoning_levels: [{ effort: 'max' }],
                },
                { slug: 'hidden', visibility: 'hide' },
              ],
      }),
    )
  }
  assert.deepEqual(
    (await fetchCodexModels(codexSession, fetchFn)).map((model) => model.id),
    ['gpt-6-astra'],
  )
  assert.deepEqual(
    (await fetchCodexModels(codexSession, fetchFn, undefined, '0.147.0')).map(
      (model) => model.id,
    ),
    ['gpt-5.6-sol'],
  )
  assert.deepEqual(seen, ['0.153.4', '0.147.0'])
  await assert.rejects(
    () => fetchCodexModels(codexSession, fetchFn, undefined, '0.153.4&bad=1'),
    /codexClientVersion/,
  )
  assert.equal(seen.length, 2, 'invalid versions must not reach the network')
})

test('codex catalog refresh invalidates all accounts and preserves configured version', async () => {
  let fresh = false
  const calls: string[] = []
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    discovery: true,
    clientVersion: '0.154.0-alpha.3',
    resolveClientVersion: async () => {
      throw new Error('explicit version must bypass lookup')
    },
    tokens: memoryAccounts({
      first: codexSession,
      second: { ...codexSession, accountId: 'second' },
    }),
    fetchFn: async (input) => {
      assert.equal(
        new URL(String(input)).searchParams.get('client_version'),
        '0.154.0-alpha.3',
      )
      calls.push(String(input))
      return new Response(
        JSON.stringify({
          models: [{ slug: fresh ? 'gpt-6-astra' : 'gpt-5.6-sol' }],
        }),
      )
    },
  })
  assert.deepEqual(
    (await adapter.listModels('codex')).map((model) => model.id),
    ['gpt-5.6-sol'],
  )
  fresh = true
  assert.deepEqual(
    (await adapter.listModels('codex')).map((model) => model.id),
    ['gpt-5.6-sol'],
  )
  assert.equal(calls.length, 2)
  adapter.clearAccountCatalog()
  assert.deepEqual(
    (await adapter.listModels('codex')).map((model) => model.id),
    ['gpt-6-astra'],
  )
  assert.equal(
    calls.length,
    4,
    'both accounts are fetched again within the TTL',
  )
})

test('codex adapter uses the automatic compatibility version for catalog requests', async () => {
  let lookups = 0
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    discovery: true,
    tokens: memoryTokens(codexSession),
    resolveClientVersion: async () => {
      lookups++
      return '0.155.0'
    },
    fetchFn: async (input) => {
      assert.equal(
        new URL(String(input)).searchParams.get('client_version'),
        '0.155.0',
      )
      return Response.json({ models: [{ slug: 'gpt-6-astra' }] })
    },
  })
  assert.deepEqual(
    (await adapter.listModels('codex')).map((model) => model.id),
    ['gpt-6-astra'],
  )
  await adapter.listModels('codex')
  assert.equal(lookups, 1, 'a cached model list needs no version lookup')
})

test('codex discovery maps, filters hidden entries, and sorts by priority', async () => {
  const { fetchFn, calls } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex', 'gpt-5.2-codex'],
  )
  assert.equal(models[1].name, 'GPT-5.2 Codex')
  assert.equal(models[1].description, 'newest')
  // The TTL cache serves the second call without another fetch.
  await adapter.listModels('codex')
  assert.equal(calls(), 1)
})

test('resolveModel prefers discovered context window and reasoning efforts', async () => {
  const { fetchFn } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  await adapter.listModels('codex')
  const resolved = await adapter.resolveModel('codex', 'gpt-5.2-codex')
  assert.equal(resolved.context?.contextWindow, 128_000)
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'high'],
    'the client-only ultra mode is dropped',
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
  // A model the catalog did not advertise falls back to static defaults.
  const fallback = await adapter.resolveModel('codex', 'gpt-unknown')
  assert.equal(fallback.context?.contextWindow, 128_000)
  assert.equal(fallback.reasoning?.efforts.length, 5)
})

test('a configured default effort wins over the discovered one (codex)', async () => {
  const { fetchFn } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({
    session: codexSession,
    fetchFn,
    defaultEffortOf: (model) => (model === 'gpt-5.2-codex' ? 'low' : undefined),
  })
  await adapter.listModels('codex')
  const resolved = await adapter.resolveModel('codex', 'gpt-5.2-codex')
  assert.equal(resolved.reasoning?.defaultEffort, 'low')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'high'],
  )
  // Unconfigured models keep the built-in default, untouched by the override.
  const other = await adapter.resolveModel('codex', 'gpt-5.1-codex')
  assert.equal(other.reasoning?.defaultEffort, 'high')
})

test('a configured default the discovered catalog dropped does not reach the wire (codex)', async () => {
  // The discovered catalog is the truth about what the model accepts, so a
  // stale override (a level the backend stopped advertising) must fall back to
  // the provider's own default instead of riding on every request.
  const { fetchFn } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({
    session: codexSession,
    fetchFn,
    defaultEffortOf: () => 'max',
  })
  await adapter.listModels('codex')
  const resolved = await adapter.resolveModel('codex', 'gpt-5.2-codex')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'high'],
    'an unadvertised level is not invented into the capability set',
  )
  assert.equal(
    resolved.reasoning?.defaultEffort,
    'high',
    'the discovered default stands',
  )
})

test('a configured default extends only the built-in fallback list (codex)', async () => {
  // With no discovered catalog the static list is a known-stale fallback, so a
  // configured level it omits still has to be selectable — otherwise a newly
  // shipped tier could never be chosen.
  const adapter = codexAdapter({
    session: codexSession,
    fetchFn: fakeFetch(CODEX_MODELS_PAYLOAD).fetchFn,
    discovery: false,
    defaultEffortOf: () => 'ultra',
  })
  const resolved = await adapter.resolveModel('codex', 'gpt-5.2-codex')
  const ids: string[] = (resolved.reasoning?.efforts ?? []).map((effort) =>
    String(effort.id),
  )
  assert.ok(
    ids.includes('ultra'),
    'the configured level joins the fallback set',
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'ultra')
  assert.ok(ids.includes('high'), 'the fallback levels survive alongside it')
})

test('a configured default cannot invent a reasoning block for claude', async () => {
  // Claude advertises efforts only through its live catalog; a model it does
  // not cover exposes none, so the harness rejects an explicit effort before
  // provider I/O rather than letting the API 400. A configured default must
  // not manufacture the capability.
  const claude = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: false,
    defaultEffortOf: () => 'high',
  })
  assert.equal(
    (await claude.resolveModel('claude', 'claude-opus-4-5')).reasoning,
    undefined,
  )
  // Same with no configured default at all: unchanged from before the feature.
  const plain = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: false,
  })
  assert.equal(
    (await plain.resolveModel('claude', 'claude-opus-4-5')).reasoning,
    undefined,
  )
})

test('codex discovery failure falls back to the static catalog with a warning', async () => {
  const warnings: string[] = []
  const { fetchFn } = fakeFetch({ error: 'boom' }, 500)
  const adapter = codexAdapter({ session: codexSession, fetchFn, warnings })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex'],
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /codex model discovery failed/)
})

test('codex config override wins over discovery entirely', async () => {
  const { fetchFn, calls } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({
    session: codexSession,
    fetchFn,
    discovery: false,
  })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex'],
  )
  assert.equal(calls(), 0)
})

test('grok discovery maps the data array', async () => {
  const { fetchFn } = fakeFetch({
    data: [{ id: 'grok-4-1' }, { id: 'grok-code-2' }, { nope: true }],
  })
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn,
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.id),
    ['grok-4-1', 'grok-code-2'],
  )
})

test('claude logged in returns the static catalog', async () => {
  const claude = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: false,
  })
  const models = await claude.listModels('claude')
  assert.deepEqual(
    models.map((model) => model.id),
    ['claude-opus-4-5'],
  )
})

// The subscription endpoint advertises each model's limits (#101).
const CLAUDE_MODELS_PAYLOAD = {
  data: [
    {
      type: 'model',
      id: 'claude-opus-5-5',
      display_name: 'Claude Opus 5.5',
      max_input_tokens: 1_000_000,
      max_tokens: 128_000,
    },
    {
      type: 'model',
      id: 'claude-opus-4-5',
      display_name: 'Claude Opus 4.5',
      max_input_tokens: 200_000,
      max_tokens: 64_000,
    },
    { type: 'model', id: 'claude-bare', display_name: 'Bare' },
    {
      type: 'model',
      id: 'claude-odd',
      display_name: 'Odd',
      max_input_tokens: '1e6',
      max_tokens: -5,
    },
  ],
}

test('fetchClaudeModels carries the advertised context window and output cap', async () => {
  const models = await fetchClaudeModels(
    claudeSession,
    fakeFetch(CLAUDE_MODELS_PAYLOAD).fetchFn,
  )
  assert.deepEqual(models, [
    {
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    },
    {
      id: 'claude-opus-4-5',
      name: 'Claude Opus 4.5',
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
    },
    { id: 'claude-bare', name: 'Bare' },
    // Malformed limits are dropped rather than poisoning the catalog.
    { id: 'claude-odd', name: 'Odd' },
  ])
})

test('claude resolveModel serves discovered limits for models newer than the bundled catalog', async () => {
  const claude = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: true,
    fetchFn: fakeFetch(CLAUDE_MODELS_PAYLOAD).fetchFn,
  })
  // Not in the configured catalog: the endpoint's numbers win over the 200k/32k fallbacks.
  const fresh = await claude.resolveModel('claude', 'claude-opus-5-5')
  assert.equal(fresh.context?.contextWindow, 1_000_000)
  assert.equal(fresh.defaultMaxTokens, 128_000)
  // Discovered but silent on limits: the fallbacks still apply.
  const bare = await claude.resolveModel('claude', 'claude-bare')
  assert.equal(bare.context?.contextWindow, 200_000)
  assert.equal(bare.defaultMaxTokens, 32_000)
  // Unknown to discovery and configuration alike: unchanged behaviour.
  const unknown = await claude.resolveModel('claude', 'claude-unknown')
  assert.equal(unknown.context?.contextWindow, 200_000)
  assert.equal(unknown.defaultMaxTokens, 32_000)
})

test('claude configured output cap may lower but never exceed the discovered ceiling', async () => {
  const configured = [
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', maxTokens: 16_000 },
    {
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      maxTokens: 256_000,
      contextWindow: 400_000,
    },
  ]
  const claude = new ClaudeAdapter({
    models: configured,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: true,
    fetchFn: fakeFetch(CLAUDE_MODELS_PAYLOAD).fetchFn,
  })
  assert.equal(
    (await claude.resolveModel('claude', 'claude-opus-4-5')).defaultMaxTokens,
    16_000,
  )
  const capped = await claude.resolveModel('claude', 'claude-opus-5-5')
  assert.equal(capped.defaultMaxTokens, 128_000)
  assert.equal(
    capped.context?.contextWindow,
    1_000_000,
    'discovery outranks a stale configured window',
  )
})

test('fetchCodexModels tolerates entries without visibility or priority', async () => {
  const models = await fetchCodexModels(
    codexSession,
    fakeFetch({
      models: [{ slug: 'bare', display_name: 'Bare' }],
    }).fetchFn,
  )
  assert.deepEqual(models, [{ id: 'bare', name: 'Bare' }])
})

test('codex discovery flags models whose catalog advertises a fast service tier', async () => {
  const models = await fetchCodexModels(
    codexSession,
    fakeFetch({
      models: [
        {
          slug: 'gpt-5.2-codex',
          display_name: 'GPT-5.2 Codex',
          service_tiers: [
            {
              id: 'priority',
              name: 'Fast',
              description: 'Priority processing.',
            },
          ],
          priority: 1,
        },
        // The legacy catalog spelling (codex-rs additional_speed_tiers).
        {
          slug: 'gpt-5.2-codex-spark',
          display_name: 'Spark',
          additional_speed_tiers: ['fast'],
          priority: 2,
        },
        // A model without a fast tier gets no flag.
        { slug: 'gpt-5.1-codex', display_name: 'GPT-5.1 Codex', priority: 3 },
      ],
    }).fetchFn,
  )
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.2-codex', 'gpt-5.2-codex-spark', 'gpt-5.1-codex'],
  )
  assert.deepEqual(
    models.map((model) => model.fastTier ?? false),
    [true, true, false],
  )

  const { fetchFn } = fakeFetch({
    models: [
      {
        slug: 'gpt-5.2-codex',
        service_tiers: [{ id: 'priority' }],
        priority: 1,
      },
      { slug: 'gpt-5.1-codex', priority: 2 },
    ],
  })
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  assert.deepEqual(await adapter.fastCapableModels(), ['gpt-5.2-codex'])
  assert.equal(await adapter.supportsFastTier('gpt-5.2-codex'), true)
  assert.equal(await adapter.supportsFastTier('gpt-5.1-codex'), false)
  // Discovery off (config override): no fast capability is claimed.
  const staticAdapter = codexAdapter({
    session: codexSession,
    discovery: false,
  })
  assert.deepEqual(await staticAdapter.fastCapableModels(), [])
  assert.equal(await staticAdapter.supportsFastTier('gpt-5.1-codex'), false)
  // Logged out: no fast models, so the Speed toggle hides after logout.
  const loggedOut = codexAdapter({ fetchFn })
  assert.deepEqual(await loggedOut.fastCapableModels(), [])
})

test('codexRequestBody sends service_tier priority only on the fast tier', () => {
  const base = codexRequestBody(
    { provider: 'codex', model: 'gpt-5.1-codex', messages: [] },
    { input: [] },
    false,
  )
  assert.equal(base.model, 'gpt-5.1-codex')
  assert.equal('service_tier' in base, false)

  const fast = codexRequestBody(
    {
      provider: 'codex',
      model: 'gpt-5.1-codex',
      messages: [],
      reasoningEffort: ReasoningEffortId('high'),
    },
    { input: [] },
    true,
  )
  assert.equal(fast.model, 'gpt-5.1-codex')
  assert.equal(fast.service_tier, 'priority')
  assert.deepEqual(fast.reasoning, { effort: 'high', summary: 'auto' })
})

test('codexRequestBody lowers the client-only "ultra" effort to "max" on the wire', () => {
  // A preference saved before discovery stopped listing "ultra" must not
  // reach the Responses API verbatim (HTTP 400); Codex itself sends "max".
  const ultra = codexRequestBody(
    {
      provider: 'codex',
      model: 'gpt-6-sol',
      messages: [],
      reasoningEffort: ReasoningEffortId('ultra'),
    },
    { input: [] },
    false,
  )
  assert.deepEqual(ultra.reasoning, { effort: 'max', summary: 'auto' })

  // Every other effort is forwarded unchanged.
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const body = codexRequestBody(
      {
        provider: 'codex',
        model: 'gpt-6-sol',
        messages: [],
        reasoningEffort: ReasoningEffortId(effort),
      },
      { input: [] },
      false,
    )
    assert.deepEqual(body.reasoning, { effort, summary: 'auto' })
  }
})

test('Codex keeps Persistent in discovery but sends disabled on the wire', async () => {
  const model = 'gpt-6.3-astra'
  const { fetchFn } = fakeFetch({
    models: [
      { slug: model, supported_reasoning_levels: [{ effort: 'persistent' }] },
    ],
  })
  const [discovered] = await fetchCodexModels(codexSession, fetchFn)
  const reasoningEffort = discovered.reasoning?.efforts[0]?.id
  assert.equal(reasoningEffort, 'persistent')
  const continuation = [
    { type: 'function_call', call_id: 'call_1', name: 'echo', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
  ]
  for (const input of [[], continuation]) {
    const body = codexRequestBody(
      { provider: 'codex', model, messages: [], reasoningEffort },
      { input },
      false,
    )
    assert.deepEqual(body.reasoning, { effort: 'disabled', summary: 'auto' })
    assert.deepEqual(body.input, input)
  }
})

test('codexRequestBody reconciles orphaned tool calls before dispatch', () => {
  const missing = codexRequestBody(
    { provider: 'codex', model: 'gpt-5.6-sol', messages: [] },
    {
      input: [
        {
          type: 'function_call',
          call_id: 'call-missing',
          name: 'lookup',
          arguments: '{}',
        },
        {
          type: 'function_call_output',
          call_id: 'call-orphan',
          output: 'stale',
        },
        {
          type: 'function_call',
          call_id: 'call-ok',
          name: 'read',
          arguments: '{}',
        },
        { type: 'function_call_output', call_id: 'call-ok', output: 'done' },
      ],
    },
    false,
  )
  const input = missing.input as Record<string, unknown>[]
  assert.equal(input.length, 4)
  assert.equal(input[0].type, 'function_call')
  assert.equal(input[0].call_id, 'call-missing')
  assert.equal(input[1].type, 'function_call_output')
  assert.equal(input[1].call_id, 'call-missing')
  assert.match(String(input[1].output), /outcome is unknown/)
  assert.equal(input[2].call_id, 'call-ok')
  assert.equal(input[3].type, 'function_call_output')
  assert.equal(input[3].call_id, 'call-ok')

  const balanced = codexRequestBody(
    { provider: 'codex', model: 'gpt-5.6-sol', messages: [] },
    {
      input: [
        {
          type: 'function_call',
          call_id: 'call-1',
          name: 'lookup',
          arguments: '{}',
        },
        { type: 'function_call_output', call_id: 'call-1', output: 'done' },
      ],
    },
    false,
  )
  assert.equal((balanced.input as Record<string, unknown>[]).length, 2)
})

test('codexRequestBody bounds tool-call ids without losing their pairings', () => {
  const short = 'call-short'
  const sharedPrefix = `call_${'x'.repeat(60)}`
  const longA = `${sharedPrefix}-a`
  const longB = `${sharedPrefix}-b`
  const resolved = {
    input: [
      { type: 'function_call', call_id: short, name: 'short', arguments: '{}' },
      { type: 'function_call_output', call_id: short, output: 'short result' },
      {
        type: 'function_call',
        call_id: longA,
        name: 'long_a',
        arguments: '{}',
      },
      { type: 'function_call_output', call_id: longA, output: 'long A result' },
      {
        type: 'function_call',
        call_id: longB,
        name: 'long_b',
        arguments: '{}',
      },
      { type: 'function_call_output', call_id: longB, output: 'long B result' },
    ],
  }
  const options = { provider: 'codex', model: 'gpt-5.1-codex', messages: [] }
  const first = codexRequestBody(options, resolved, false)
  const second = codexRequestBody(options, resolved, false)
  const ids = (first.input as Record<string, unknown>[]).map((item) =>
    String(item.call_id),
  )

  assert.equal(ids[0], short)
  assert.equal(ids[1], short)
  assert.ok(ids.every((id) => id.length <= 64))
  assert.equal(ids[2], ids[3])
  assert.equal(ids[4], ids[5])
  assert.notEqual(ids[2], ids[4])
  assert.deepEqual(second.input, first.input)

  const reserved = ids[2]
  const collision = codexRequestBody(
    options,
    {
      input: [
        {
          type: 'function_call',
          call_id: reserved,
          name: 'reserved',
          arguments: '{}',
        },
        {
          type: 'function_call',
          call_id: longA,
          name: 'long_a',
          arguments: '{}',
        },
        {
          type: 'function_call_output',
          call_id: longA,
          output: 'long A result',
        },
      ],
    },
    false,
  )
  const collisionIds = (collision.input as Record<string, unknown>[]).map(
    (item) => String(item.call_id),
  )
  // The orphaned reserved call now carries a repaired output of its own, so
  // the id pairs are [reserved, reserved] then [hash, hash] instead of the
  // pre-repair adjacency [reserved, hash, hash].
  assert.equal(collisionIds[0], reserved)
  assert.equal(collisionIds[1], reserved)
  assert.equal(collisionIds[2], collisionIds[3])
  assert.notEqual(collisionIds[0], collisionIds[2])
})

/** One text-only conversation message for request-body assembly. */
type ConversationMessage = Extract<
  Message,
  { role: 'system' | 'user' | 'assistant' }
>
function claudeMessage(
  id: string,
  role: 'system' | 'user' | 'assistant',
  text: string,
): ConversationMessage {
  const messageId = MessageId(id)
  const content = [{ type: 'text' as const, text }]
  if (role === 'system')
    return { id: messageId, role, content, source: { kind: 'system-prompt' } }
  if (role === 'assistant')
    return {
      id: messageId,
      role,
      content,
      source: { kind: 'model', provider: 'claude', model: 'claude-opus-5' },
    }
  return { id: messageId, role, content, source: { kind: 'user' } }
}

test('claudeRequestBody ships the cache breakpoints and never exceeds four', () => {
  const history: ConversationMessage[] = [
    claudeMessage('s0', 'system', 'opening'),
  ]
  for (let turn = 0; turn < 16; turn++) {
    history.push(claudeMessage(`u${turn}`, 'user', `q${turn}`))
    history.push(claudeMessage(`a${turn}`, 'assistant', `r${turn}`))
  }
  history.push(claudeMessage('u16', 'user', 'q16'))
  const body = claudeRequestBody(
    {
      provider: 'claude',
      model: 'claude-opus-5',
      messages: history,
      system: 'explicit',
      tools: [
        {
          name: 'write',
          description: 'write a file',
          parameters: { type: 'object' },
        },
        { name: 'bash', description: 'run', parameters: { type: 'object' } },
      ],
    },
    history,
    32_000,
    { type: 'adaptive', display: 'summarized' },
    'high',
  )
  const system = body.system as Record<string, unknown>[]
  const messages = body.messages as { content: Record<string, unknown>[] }[]
  const marked = [
    ...system,
    ...messages.flatMap((entry) => entry.content),
  ].filter((block) => block.cache_control !== undefined)
  assert.equal(
    marked.length,
    4,
    "one on system plus three across the history is Anthropic's maximum",
  )
  assert.deepEqual(
    system[system.length - 1].cache_control,
    { type: 'ephemeral' },
    'the tools+system prefix is cached',
  )
  assert.deepEqual(
    (body.tools as { name: string }[]).map((tool) => tool.name),
    ['bash', 'write'],
    'tools ride in name order',
  )
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(body.output_config, { effort: 'high' })
  assert.equal(body.stream, true)
})

/** A long enough history that the request places all four breakpoints. */
function claudeHistory(turns: number): Message[] {
  const history: Message[] = [claudeMessage('s0', 'system', 'opening')]
  for (let turn = 0; turn < turns; turn++) {
    history.push(claudeMessage(`u${turn}`, 'user', `q${turn}`))
    history.push(claudeMessage(`a${turn}`, 'assistant', `r${turn}`))
  }
  history.push(claudeMessage(`u${turns}`, 'user', `q${turns}`))
  return history
}

/** Cache markers in wire order: tools, system, then messages. */
function cacheMarkers(body: Record<string, unknown>): unknown[] {
  const system = body.system as Record<string, unknown>[]
  const messages = body.messages as { content: Record<string, unknown>[] }[]
  return [...system, ...messages.flatMap((entry) => entry.content)]
    .filter((block) => block.cache_control !== undefined)
    .map((block) => block.cache_control)
}

test('claudeRequestBody without a TTL is byte-identical to the five-minute request', () => {
  const history = claudeHistory(16)
  const options = {
    provider: 'claude',
    model: 'claude-opus-5',
    messages: history,
    system: 'explicit',
  }
  const implicit = claudeRequestBody(options, history, 32_000)
  const explicit = claudeRequestBody(
    options,
    history,
    32_000,
    undefined,
    undefined,
    '5m',
  )
  assert.equal(
    JSON.stringify(explicit),
    JSON.stringify(implicit),
    'opting in to 5m changes nothing on the wire',
  )
  assert.deepEqual(cacheMarkers(implicit), Array(4).fill({ type: 'ephemeral' }))
  assert.equal(
    JSON.stringify(implicit).includes('"ttl"'),
    false,
    'no ttl field is sent by default',
  )
})

test('claudeRequestBody marks every breakpoint one-hour when asked, and only the marker changes', () => {
  const history = claudeHistory(16)
  const options = {
    provider: 'claude',
    model: 'claude-opus-5',
    messages: history,
    system: 'explicit',
  }
  const short = claudeRequestBody(options, history, 32_000)
  const long = claudeRequestBody(
    options,
    history,
    32_000,
    undefined,
    undefined,
    '1h',
  )
  assert.deepEqual(
    cacheMarkers(long),
    Array(4).fill({ type: 'ephemeral', ttl: '1h' }),
  )
  // Dropping the ttl field must give back exactly the five-minute request, so
  // nothing else about the body (tools, ordering, thinking, metadata) moved.
  assert.equal(
    JSON.stringify(long).replaceAll(',"ttl":"1h"', ''),
    JSON.stringify(short),
  )
})

test('claudeRequestBody never puts a one-hour mark after a five-minute one', () => {
  // Anthropic rejects that ordering; every mark must share the request TTL.
  for (const ttl of ['5m', '1h'] as const) {
    const history = claudeHistory(16)
    const body = claudeRequestBody(
      {
        provider: 'claude',
        model: 'claude-opus-5',
        messages: history,
        system: 'explicit',
      },
      history,
      32_000,
      undefined,
      undefined,
      ttl,
    )
    const ttls = new Set(
      cacheMarkers(body).map(
        (marker) => (marker as { ttl?: string }).ttl ?? '5m',
      ),
    )
    assert.deepEqual([...ttls], [ttl])
  }
})

test('claudeRequestBody keeps auxiliary calls (compaction, session titles) on five minutes even when 1h is set', () => {
  // Preserve the auxiliary-request TTL rather than applying the 1h option.
  for (const purpose of ['compaction', 'session-title'] as const) {
    const history = claudeHistory(16)
    const body = claudeRequestBody(
      {
        provider: 'claude',
        model: 'claude-opus-5',
        messages: history,
        system: 'explicit',
        purpose,
      },
      history,
      32_000,
      undefined,
      undefined,
      '1h',
    )
    assert.deepEqual(
      cacheMarkers(body),
      Array(4).fill({ type: 'ephemeral' }),
      purpose,
    )
  }
  const history = claudeHistory(16)
  const ordinary = claudeRequestBody(
    {
      provider: 'claude',
      model: 'claude-opus-5',
      messages: history,
      system: 'explicit',
    },
    history,
    32_000,
    undefined,
    undefined,
    '1h',
  )
  assert.deepEqual(
    cacheMarkers(ordinary),
    Array(4).fill({ type: 'ephemeral', ttl: '1h' }),
    'ordinary requests still get 1h',
  )
})

test('the plugin Config accepts 5m and 1h for claudePromptCacheTtl, defaults to 5m, and rejects the rest', () => {
  const parse = Config as unknown as (value: unknown) => {
    claudePromptCacheTtl?: string
  }
  assert.equal(parse({}).claudePromptCacheTtl, '5m')
  assert.equal(parse({ claudePromptCacheTtl: '5m' }).claudePromptCacheTtl, '5m')
  assert.equal(parse({ claudePromptCacheTtl: '1h' }).claudePromptCacheTtl, '1h')
  for (const invalid of ['2h', '1H', '60m', '', 3600, true]) {
    assert.throws(
      () => parse({ claudePromptCacheTtl: invalid }),
      /claudePromptCacheTtl/,
      `rejects ${JSON.stringify(invalid)}`,
    )
  }
})

test('claudeRequestBody omits tools, thinking and effort when the request carries none', () => {
  const history: ConversationMessage[] = [claudeMessage('u0', 'user', 'hi')]
  const body = claudeRequestBody(
    { provider: 'claude', model: 'claude-opus-5', messages: history },
    history,
    32_000,
  )
  assert.equal('tools' in body, false)
  assert.equal('thinking' in body, false)
  assert.equal('output_config' in body, false)
  assert.equal('metadata' in body, false)
  assert.equal(body.max_tokens, 32_000)
})

test('modalities: codex and claude declare image input; grok gates text-only models', async () => {
  const codex = codexAdapter({ session: codexSession, discovery: false })
  const codexModels = await codex.listModels('codex')
  assert.deepEqual(codexModels[0].inputModalities, ['text', 'image'])
  const codexResolved = await codex.resolveModel('codex', 'gpt-5.1-codex')
  assert.deepEqual(codexResolved.inputModalities, ['text', 'image'])

  const claude = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: false,
  })
  assert.deepEqual((await claude.listModels('claude'))[0].inputModalities, [
    'text',
    'image',
  ])

  const grok = new GrokAdapter({
    models: [
      { id: 'grok-4' },
      { id: 'grok-code-fast-1' },
      { id: 'grok-embedding-1' },
    ],
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: false,
  })
  const grokModels = await grok.listModels('grok')
  assert.deepEqual(grokModels[0].inputModalities, ['text', 'image'])
  assert.deepEqual(grokModels[1].inputModalities, ['text'])
  assert.deepEqual(grokModels[2].inputModalities, ['text'])
  assert.deepEqual(
    (await grok.resolveModel('grok', 'grok-4.6')).inputModalities,
    ['text', 'image'],
  )
  assert.deepEqual(
    (await grok.resolveModel('grok', 'grok-code-fast-1')).inputModalities,
    ['text'],
  )
})

test('modalities: config entry inputModalities win over the provider default', async () => {
  const adapter = new CodexAdapter({
    models: [{ id: 'gpt-5.1-codex', inputModalities: ['text'] }],
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: false,
  })
  assert.deepEqual((await adapter.listModels('codex'))[0].inputModalities, [
    'text',
  ])
  assert.deepEqual(
    (await adapter.resolveModel('codex', 'gpt-5.1-codex')).inputModalities,
    ['text'],
  )
})

test('grok discovery drops generation and embedding models', async () => {
  const { fetchFn } = fakeFetch({
    data: [
      { id: 'grok-4.6' },
      { id: 'grok-build-0.1' },
      { id: 'grok-imagine-image' },
      { id: 'grok-imagine-image-2.0' },
      { id: 'grok-imagine-video-1.5' },
      { id: 'grok-embedding-1' },
    ],
  })
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn,
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.id),
    ['grok-4.6', 'grok-build-0.1'],
  )
})

/** The api.x.ai model list: authoritative for which models exist. */
const GROK_API_PAYLOAD = {
  data: [{ id: 'grok-4.6' }, { id: 'grok-4.5' }, { id: 'grok-build-0.1' }],
}
/**
 * The CLI catalog: contributes reasoning/name/context per model. grok-4.6
 * marks two levels `default: true` like the live payload does, so the test
 * proves the top-level `reasoning_effort` field wins.
 */
const GROK_CLI_PAYLOAD = {
  data: [
    {
      id: 'grok-4.6',
      name: 'Grok 4.6',
      description: 'frontier',
      context_window: 500_000,
      supports_reasoning_effort: true,
      reasoning_effort: 'high',
      reasoning_efforts: [
        { value: 'xhigh', label: 'Extra High Effort', default: true },
        {
          value: 'high',
          label: 'High Effort',
          description: 'extensive reasoning',
          default: true,
        },
        { value: 'medium', label: 'Medium Effort' },
        { value: 'low', label: 'Low Effort' },
      ],
    },
    {
      id: 'grok-4.5',
      name: 'Grok 4.5',
      context_window: 500_000,
      supports_reasoning_effort: true,
      reasoning_effort: 'high',
      reasoning_efforts: [
        { value: 'high', label: 'High Effort', default: true },
        { value: 'medium', label: 'Medium Effort' },
        { value: 'low', label: 'Low Effort' },
      ],
    },
  ],
}

/** A fetch dispatching on URL: the CLI catalog host vs the api.x.ai list. */
function grokDualFetch(
  cliPayload: unknown = GROK_CLI_PAYLOAD,
  cliStatus = 200,
): FetchFn {
  return ((url: unknown) => {
    const isCliCatalog = String(url).includes('cli-chat-proxy')
    return Promise.resolve(
      new Response(
        JSON.stringify(isCliCatalog ? cliPayload : GROK_API_PAYLOAD),
        { status: isCliCatalog ? cliStatus : 200 },
      ),
    )
  }) as FetchFn
}

test('grok discovery merges CLI-catalog reasoning metadata by model id', async () => {
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch(),
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.name),
    ['Grok 4.6', 'Grok 4.5', 'grok-build-0.1'],
  )
  assert.equal(models[0].description, 'frontier')

  const g46 = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    g46.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high', 'xhigh'],
  )
  assert.equal(g46.reasoning?.efforts[2].name, 'High Effort')
  assert.equal(g46.reasoning?.efforts[2].description, 'extensive reasoning')
  // The top-level reasoning_effort wins over the double default flags.
  assert.equal(g46.reasoning?.defaultEffort, 'high')
  assert.equal(g46.context?.contextWindow, 500_000)

  const g45 = await adapter.resolveModel('grok', 'grok-4.5')
  assert.deepEqual(
    g45.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high'],
  )

  // A model the CLI catalog does not cover exposes no efforts.
  const build = await adapter.resolveModel('grok', 'grok-build-0.1')
  assert.equal(build.reasoning, undefined)
  assert.equal(build.context?.contextWindow, 256_000)
})

test('grok discovery orders unknown efforts last without prototype-key lookups', async () => {
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch({
      data: [
        {
          id: 'grok-4.6',
          supports_reasoning_effort: true,
          reasoning_effort: 'high',
          reasoning_efforts: [
            { value: 'turbo' },
            { value: 'max' },
            { value: 'constructor' },
            { value: 'xhigh' },
            { value: 'high' },
            { value: 'minimal' },
            { value: 'medium' },
            { value: 'low' },
          ],
        },
      ],
    }),
  })
  await adapter.listModels('grok')
  const resolved = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    [
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'turbo',
      'constructor',
    ],
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
})

test('grok discovery survives a CLI catalog failure with a warning', async () => {
  const warnings: string[] = []
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch({ error: 'boom' }, 500),
    onWarn: (message) => warnings.push(message),
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.id),
    ['grok-4.6', 'grok-4.5', 'grok-build-0.1'],
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /CLI catalog fetch failed/)
  assert.equal(
    (await adapter.resolveModel('grok', 'grok-4.6')).reasoning,
    undefined,
  )
})

test('grok discovery keeps last-known reasoning when the CLI catalog fails', async () => {
  const warnings: string[] = []
  const store = memoryCatalogStore({
    at: Date.now() - 3_600_000,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        contextWindow: 500_000,
        reasoning: {
          efforts: [
            { id: ReasoningEffortId('xhigh'), name: 'Extra High Effort' },
            { id: ReasoningEffortId('high'), name: 'High Effort' },
          ],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    ],
  })
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch({ error: 'boom' }, 500),
    onWarn: (message) => warnings.push(message),
    catalogStore: store,
  })
  await adapter.listModels('grok')
  const resolved = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['xhigh', 'high'],
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
  assert.equal(resolved.context?.contextWindow, 500_000)
  assert.match(warnings[0], /keeping last-known reasoning efforts/)
  await settle()
  assert.equal(
    store.saved()?.models.find((model) => model.id === 'grok-4.6')?.reasoning
      ?.defaultEffort,
    'high',
  )
})

test('grok discovery keeps last-known reasoning when the CLI catalog omits a model', async () => {
  const store = memoryCatalogStore({
    at: Date.now() - 3_600_000,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        reasoning: {
          efforts: [
            { id: ReasoningEffortId('xhigh'), name: 'Extra High Effort' },
            { id: ReasoningEffortId('high'), name: 'High Effort' },
          ],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    ],
  })
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch({
      data: GROK_CLI_PAYLOAD.data.filter((entry) => entry.id === 'grok-4.5'),
    }),
    catalogStore: store,
  })
  await adapter.listModels('grok')
  const g46 = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    g46.reasoning?.efforts.map((effort) => effort.id),
    ['xhigh', 'high'],
  )
  const g45 = await adapter.resolveModel('grok', 'grok-4.5')
  assert.deepEqual(
    g45.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high'],
  )
})

test('grok entries without reasoning support expose no efforts', async () => {
  const cliPayload = {
    data: [
      { id: 'grok-4.6', supports_reasoning_effort: false },
      {
        id: 'grok-4.5',
        supports_reasoning_effort: true,
        reasoning_efforts: [],
      },
    ],
  }
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch(cliPayload),
  })
  await adapter.listModels('grok')
  assert.equal(
    (await adapter.resolveModel('grok', 'grok-4.6')).reasoning,
    undefined,
  )
  assert.equal(
    (await adapter.resolveModel('grok', 'grok-4.5')).reasoning,
    undefined,
  )
})

test('empty discovery payload falls back to the static catalog with a warning', async () => {
  const warnings: string[] = []
  const { fetchFn } = fakeFetch({ models: [] })
  const adapter = codexAdapter({ session: codexSession, fetchFn, warnings })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex'],
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /empty catalog/)
})

/** An in-memory CatalogPersistence fake with a snapshot inspection hook. */
function memoryCatalogStore(initial?: CatalogSnapshot): CatalogPersistence & {
  saved: () => CatalogSnapshot | undefined
} {
  let stored = initial
  return {
    load: () => Promise.resolve(stored),
    save: (snapshot) => {
      stored = snapshot
      return Promise.resolve()
    },
    clear: () => {
      stored = undefined
      return Promise.resolve()
    },
    saved: () => stored,
  }
}

/** Let fire-and-forget promise chains (background refresh, write-through) settle. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test('ModelCatalogCache serves the last-known catalog while a refresh runs or fails', async () => {
  // ttlMs 0 makes every entry instantly stale, so each resolve exercises the
  // stale-while-revalidate path.
  const originalNow = Date.now
  let now = 40_000_000
  Date.now = () => now
  try {
    const cache = new ModelCatalogCache(undefined, 0)
    let calls = 0
    const counting = <T>(value: T): Promise<T> => {
      calls += 1
      return Promise.resolve(value)
    }
    const failing = (message: string): Promise<never> => {
      calls += 1
      return Promise.reject(new Error(message))
    }
    const first = await cache.resolve(() => counting([{ id: 'a', name: 'A' }]))
    assert.deepEqual(
      first?.map((model) => model.id),
      ['a'],
    )
    // A stale entry answers immediately even when the background refresh fails.
    const second = await cache.resolve(() => failing('offline'))
    assert.deepEqual(
      second?.map((model) => model.id),
      ['a'],
    )
    await settle()
    assert.equal(calls, 2)
    // That failure opened a cooldown: warm resolves keep answering last-known
    // models without starting another fetch until the window expires.
    const during = await cache.resolve(() => counting([{ id: 'x', name: 'X' }]))
    assert.deepEqual(
      during?.map((model) => model.id),
      ['a'],
    )
    await settle()
    assert.equal(calls, 2, 'no background refetch during the failure cooldown')
    // Past the window a successful background refresh serves the NEXT resolve.
    now += CATALOG_FAILURE_COOLDOWN_MIN_MS
    const third = await cache.resolve(() => counting([{ id: 'b', name: 'B' }]))
    assert.deepEqual(
      third?.map((model) => model.id),
      ['a'],
    )
    await settle()
    assert.equal(calls, 3)
    const fourth = await cache.resolve(() => failing('unused'))
    assert.deepEqual(
      fourth?.map((model) => model.id),
      ['b'],
    )
  } finally {
    Date.now = originalNow
  }
})

test('ModelCatalogCache resolve on a cold cache without persistence awaits one fetch', async () => {
  const cache = new ModelCatalogCache()
  assert.equal(
    await cache.resolve(() => Promise.reject(new Error('offline'))),
    undefined,
  )
  // A cold-cache failure enters a short cooldown; an explicit invalidate
  // (login/logout, or a 401 that survived a forced refresh) clears it.
  cache.invalidate()
  const models = await cache.resolve(() =>
    Promise.resolve([{ id: 'a', name: 'A' }]),
  )
  assert.deepEqual(
    models?.map((model) => model.id),
    ['a'],
  )
})

test('ModelCatalogCache lastKnown ignores TTL', async () => {
  const cache = new ModelCatalogCache(undefined, 0)
  assert.equal(cache.lastKnown(), undefined)
  await cache.get(() => Promise.resolve([{ id: 'a', name: 'A' }]))
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['a'],
  )
  assert.equal(cache.cached(), undefined)
})

test('ModelCatalogCache failure cooldown stops cold rebuilds and an explicit clear resets it', async () => {
  const cache = new ModelCatalogCache()
  let calls = 0
  const failing = (): Promise<never> => {
    calls += 1
    return Promise.reject(new Error('offline'))
  }
  await assert.rejects(() => cache.get(failing), /offline/)
  assert.equal(calls, 1)
  // A cached miss must not re-hit the dead endpoint on every pool rebuild.
  await assert.rejects(() => cache.get(failing), CatalogCooldownError)
  await assert.rejects(() => cache.get(failing), CatalogCooldownError)
  assert.equal(calls, 1)
  cache.invalidate()
  await assert.rejects(() => cache.get(failing), /offline/)
  assert.equal(calls, 2)
})

test('ModelCatalogCache failure cooldown uses exponential backoff capped at five minutes', async () => {
  const originalNow = Date.now
  let now = 10_000_000
  Date.now = () => now
  try {
    const cache = new ModelCatalogCache()
    let calls = 0
    const failing = (): Promise<never> => {
      calls += 1
      return Promise.reject(new Error('offline'))
    }
    const windows = [
      CATALOG_FAILURE_COOLDOWN_MIN_MS,
      CATALOG_FAILURE_COOLDOWN_MIN_MS * 2,
      CATALOG_FAILURE_COOLDOWN_MIN_MS * 4,
      CATALOG_FAILURE_COOLDOWN_MIN_MS * 8,
      CATALOG_FAILURE_COOLDOWN_MAX_MS,
    ]
    for (const cooldownMs of windows) {
      await assert.rejects(() => cache.get(failing), /offline/)
      now += cooldownMs - 1
      const before = calls
      await assert.rejects(() => cache.get(failing), CatalogCooldownError)
      assert.equal(calls, before, 'still inside the cooldown window')
      now += 1
    }
    await assert.rejects(() => cache.get(failing), /offline/)
    assert.equal(calls, windows.length + 1)
  } finally {
    Date.now = originalNow
  }
})

test('ModelCatalogCache honors retryAfterMs, capped at the maximum cooldown', async () => {
  const originalNow = Date.now
  let now = 20_000_000
  Date.now = () => now
  try {
    const cache = new ModelCatalogCache()
    let calls = 0
    const rateLimited = (): Promise<never> => {
      calls += 1
      return Promise.reject(
        new OAuthEndpointError('slow down', 429, 'rate_limited', 60_000),
      )
    }
    await assert.rejects(() => cache.get(rateLimited), /slow down/)
    now += 59_999
    await assert.rejects(() => cache.get(rateLimited), CatalogCooldownError)
    assert.equal(calls, 1)
    now += 1
    await assert.rejects(() => cache.get(rateLimited), /slow down/)
    assert.equal(calls, 2)

    // A far-future Retry-After must not lock the catalog out for hours.
    const lockedOut = new ModelCatalogCache()
    let lockedCalls = 0
    const huge = (): Promise<never> => {
      lockedCalls += 1
      return Promise.reject(
        new OAuthEndpointError('slow down', 429, 'rate_limited', 30 * 60_000),
      )
    }
    await assert.rejects(() => lockedOut.get(huge), /slow down/)
    now += CATALOG_FAILURE_COOLDOWN_MAX_MS - 1
    await assert.rejects(() => lockedOut.get(huge), CatalogCooldownError)
    assert.equal(lockedCalls, 1)
    now += 1
    await assert.rejects(() => lockedOut.get(huge), /slow down/)
    assert.equal(lockedCalls, 2)
  } finally {
    Date.now = originalNow
  }
})

test('ModelCatalogCache caller aborts and missing credentials stay immediately retryable', async () => {
  const cache = new ModelCatalogCache()
  const aborted = new Error('aborted')
  aborted.name = 'AbortError'
  await assert.rejects(() => cache.get(() => Promise.reject(aborted)))
  assert.equal(cache.failureCooldownActive(), false)
  await assert.rejects(() =>
    cache.get(() =>
      Promise.reject(new LlmError('no session', 'MISSING_CREDENTIAL')),
    ),
  )
  assert.equal(cache.failureCooldownActive(), false)
  let reads = 0
  const models = await cache.get(async () => {
    reads += 1
    return [{ id: 'fresh', name: 'Fresh' }]
  })
  assert.equal(reads, 1)
  assert.deepEqual(
    models.map((model) => model.id),
    ['fresh'],
  )
})

test('ModelCatalogCache resolve serves undefined during a cold failure cooldown without refetching', async () => {
  const cache = new ModelCatalogCache()
  let calls = 0
  const failing = (): Promise<never> => {
    calls += 1
    return Promise.reject(new Error('offline'))
  }
  assert.equal(await cache.resolve(failing), undefined)
  assert.equal(calls, 1)
  assert.equal(await cache.resolve(failing), undefined)
  assert.equal(calls, 1, 'the cold path must not re-fetch during the cooldown')
  cache.invalidate()
  const models = await cache.resolve(() =>
    Promise.resolve([{ id: 'a', name: 'A' }]),
  )
  assert.deepEqual(
    models?.map((model) => model.id),
    ['a'],
  )
})

test('ModelCatalogCache resolve serves last-known models without refetching during a failure cooldown', async () => {
  // TTL 0: every get() refetches, so a warm cache can still fail a refresh.
  const cache = new ModelCatalogCache(undefined, 0)
  let calls = 0
  const count = <T>(models: T): Promise<T> => {
    calls += 1
    return Promise.resolve(models)
  }
  await cache.get(() => count([{ id: 'last-known', name: 'Last Known' }]))
  await assert.rejects(
    () =>
      cache.get(() => {
        calls += 1
        return Promise.reject(
          new OAuthEndpointError('slow down', 429, 'rate_limited', 60_000),
        )
      }),
    /slow down/,
  )
  const before = calls
  const failing = (): Promise<never> => {
    calls += 1
    return Promise.reject(new Error('must not be called during the cooldown'))
  }
  // A warm resolve must not start a background refetch on every call while
  // the failure window is active: that would defeat the negative cache.
  assert.deepEqual(
    (await cache.resolve(failing))?.map((model) => model.id),
    ['last-known'],
  )
  await settle()
  assert.deepEqual(
    (await cache.resolve(failing))?.map((model) => model.id),
    ['last-known'],
  )
  await settle()
  assert.equal(calls, before)
})

test('ModelCatalogCache leaves an unconfirmed single 401 immediately retryable', async () => {
  // A lone 401 usually means an expired token, not a revoked login. Caching it
  // would stop the refresh-aware path from renewing that token, so it must not
  // enter the negative cache — only a double 401 (via invalidate) does.
  const cache = new ModelCatalogCache()
  let calls = 0
  await assert.rejects(() =>
    cache.get(() => {
      calls += 1
      return Promise.reject(new OAuthEndpointError('expired', 401))
    }),
  )
  assert.equal(cache.failureCooldownActive(), false)
  const models = await cache.get(async () => {
    calls += 1
    return [{ id: 'fresh', name: 'Fresh' }]
  })
  assert.equal(calls, 2)
  assert.deepEqual(
    models.map((model) => model.id),
    ['fresh'],
  )
})

test('ModelCatalogCache classifies caller cancellation at the executing fetcher', async () => {
  const cache = new ModelCatalogCache()
  // A custom abort reason is not named AbortError. The executing fetcher
  // normalizes it before the cache records anything, so the next healthy poll
  // is live; a joining caller never gets a discard hook that could erase its
  // owner's window.
  const controller = new AbortController()
  const reason = new Error('view closed')
  controller.abort(reason)
  await assert.rejects(
    () =>
      cache.get(() =>
        withCallerCancellation(() => Promise.reject(reason), controller.signal),
      ),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(cache.failureCooldownActive(), false)
  let reads = 0
  const models = await cache.get(async () => {
    reads += 1
    return [{ id: 'fresh', name: 'Fresh' }]
  })
  assert.equal(reads, 1)
  assert.deepEqual(
    models.map((model) => model.id),
    ['fresh'],
  )

  // A timeout remains a real discovery miss even when the caller's signal
  // fired, and an unrelated caller cancellation cannot erase that record.
  const timeoutCache = new ModelCatalogCache()
  const timeoutController = new AbortController()
  const timeout = new Error('timed out')
  timeout.name = 'TimeoutError'
  timeoutController.abort(timeout)
  await assert.rejects(() =>
    timeoutCache.get(() =>
      withCallerCancellation(
        () => Promise.reject(timeout),
        timeoutController.signal,
      ),
    ),
  )
  assert.equal(timeoutCache.failureCooldownActive(), true)
  const other = new AbortController()
  other.abort(new Error('other view closed'))
  await assert.rejects(() =>
    withCallerCancellation(
      () => Promise.reject(new Error('other view closed')),
      other.signal,
    ),
  )
  assert.equal(timeoutCache.failureCooldownActive(), true)
})

test('ModelCatalogCache ignores a stale failure after invalidate', async () => {
  const cache = new ModelCatalogCache()
  let failFirst!: (error: Error) => void
  const first = assert.rejects(
    cache.get(
      () =>
        new Promise((_resolve, reject) => {
          failFirst = reject
        }),
    ),
    /old transport failure/,
  )
  await settle()
  cache.invalidate()
  failFirst(new Error('old transport failure'))
  await first
  assert.equal(cache.failureCooldownActive(), false)
  let reads = 0
  const fresh = await cache.get(async () => {
    reads += 1
    return [{ id: 'fresh', name: 'Fresh' }]
  })
  assert.equal(reads, 1)
  assert.deepEqual(
    fresh.map((model) => model.id),
    ['fresh'],
  )
})

test('ModelCatalogCache stale settlement does not detach a new in-flight refresh', async () => {
  const cache = new ModelCatalogCache(undefined, 0)
  let finishFirst!: (models: { id: string; name: string }[]) => void
  let finishSecond!: (models: { id: string; name: string }[]) => void
  const first = cache.get(
    () =>
      new Promise((resolve) => {
        finishFirst = resolve
      }),
  )
  await settle()
  cache.invalidate()
  const second = cache.get(
    () =>
      new Promise((resolve) => {
        finishSecond = resolve
      }),
  )
  await settle()
  finishFirst([{ id: 'stale', name: 'Stale' }])
  await first
  // The invalidated fetch must not clear the newer in-flight refresh: a third
  // read joins it instead of issuing a third request.
  let thirdReads = 0
  const third = cache.get(async () => {
    thirdReads += 1
    return [{ id: 'unexpected', name: 'Unexpected' }]
  })
  await settle()
  finishSecond([{ id: 'fresh', name: 'Fresh' }])
  const [, joined] = await Promise.all([second, third])
  assert.equal(thirdReads, 0)
  assert.deepEqual(
    joined.map((model) => model.id),
    ['fresh'],
  )
})

test('ModelCatalogCache invalidate with a stale generation cannot clear a newer catalog', async () => {
  const cache = new ModelCatalogCache()
  await cache.get(async () => [{ id: 'newer', name: 'Newer' }])
  const generation = cache.currentGeneration
  // An obsolete caller (its fetch was invalidated in the meantime) must not
  // drop the catalog a newer refresh produced.
  cache.invalidate({
    failure: new Error('obsolete 401'),
    expectedGeneration: generation + 1,
  })
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['newer'],
  )
  assert.equal(cache.failureCooldownActive(), false)
  cache.invalidate({ expectedGeneration: generation })
  assert.equal(cache.lastKnown(), undefined)
})

test('discoverOrRetryAuth retries a 401 after a forced refresh inside the cache fetcher', async () => {
  const cache = new ModelCatalogCache()
  let reads = 0
  let forced = 0
  const models = await cache.get(() =>
    discoverOrRetryAuth(
      (force) => {
        if (force) forced += 1
        return Promise.resolve({})
      },
      cache,
      () => {
        reads += 1
        return reads === 1
          ? Promise.reject(new OAuthEndpointError('expired', 401))
          : Promise.resolve([{ id: 'fresh', name: 'Fresh' }])
      },
    ),
  )
  assert.equal(reads, 2, 'the explicit token-refresh retry must re-fetch')
  assert.equal(forced, 1)
  assert.deepEqual(
    models.map((model) => model.id),
    ['fresh'],
  )
  assert.equal(cache.failureCooldownActive(), false)
})

test('discoverOrRetryAuth seeds one terminal failure window when the 401 survives a forced refresh', async () => {
  // TTL 0 so the warm entry is stale and the discovery really refetches.
  const cache = new ModelCatalogCache(undefined, 0)
  await cache.get(async () => [{ id: 'cached', name: 'Cached' }])
  let reads = 0
  await assert.rejects(
    cache.get(() =>
      discoverOrRetryAuth(
        () => Promise.resolve({}),
        cache,
        () => {
          reads += 1
          return Promise.reject(new OAuthEndpointError('revoked', 401))
        },
      ),
    ),
    /revoked/,
  )
  assert.equal(reads, 2, 'one attempt and one forced-refresh retry')
  assert.equal(cache.lastKnown(), undefined, 'the revoked catalog is dropped')
  assert.equal(cache.failureCooldownActive(), true)
  // The logical miss is recorded once: the invalidate bumps the generation, so
  // the refresh's own failure recording skips it instead of doubling the delay.
  assert.equal(
    cache.failureCooldownActive(Date.now() + CATALOG_FAILURE_COOLDOWN_MIN_MS),
    false,
    'the window is the minimum cooldown, not a doubled one',
  )
  const before = reads
  await assert.rejects(
    () => cache.get(async () => [{ id: 'never', name: 'Never' }]),
    (error: unknown) =>
      error instanceof CatalogCooldownError && error.terminalAuth,
  )
  assert.equal(reads, before, 'the double-401 cooldown suppresses a re-fetch')
})

test('discoverOrRetryAuth preserves last-known models when token renewal fails transiently', async () => {
  const cache = new ModelCatalogCache(undefined, 0)
  await cache.get(async () => [{ id: 'cached', name: 'Cached' }])
  let refreshed = 0
  // The resource really returned 401, but the token endpoint is temporarily
  // unavailable. That is not a second credential rejection: the catalog and
  // persisted snapshot must survive and no terminal window may be recorded.
  await assert.rejects(
    cache.get(() =>
      discoverOrRetryAuth(
        (force) => {
          if (force) {
            refreshed += 1
            return Promise.reject(new LlmError('token refresh failed', 'AUTH'))
          }
          return Promise.resolve({})
        },
        cache,
        () => Promise.reject(new OAuthEndpointError('expired', 401)),
      ),
    ),
    /token refresh failed/,
  )
  assert.equal(refreshed, 1)
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['cached'],
  )
  assert.equal(cache.failureCooldownActive(), false)

  // A transient AUTH renewal error from the second resource attempt likewise
  // must not be misclassified as an actual repeated HTTP 401.
  let attempts = 0
  await assert.rejects(
    cache.get(() =>
      discoverOrRetryAuth(
        () => Promise.resolve({}),
        cache,
        () => {
          attempts += 1
          return attempts === 1
            ? Promise.reject(new OAuthEndpointError('expired', 401))
            : Promise.reject(new LlmError('token refresh failed', 'AUTH'))
        },
      ),
    ),
    /token refresh failed/,
  )
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['cached'],
  )
  assert.equal(cache.failureCooldownActive(), false)

  // A response-less initial renewal AUTH is not a resource rejection at all:
  // it neither starts the confirmation retry nor contributes to a later
  // double-401 classification.
  const initialOnly = new ModelCatalogCache(undefined, 0)
  await initialOnly.get(async () => [{ id: 'cached', name: 'Cached' }])
  let initialForced = 0
  await assert.rejects(
    initialOnly.get(() =>
      discoverOrRetryAuth(
        (force) => {
          if (force) initialForced += 1
          return Promise.resolve({})
        },
        initialOnly,
        () => Promise.reject(new LlmError('initial renewal failed', 'AUTH')),
      ),
    ),
    /initial renewal failed/,
  )
  assert.equal(initialForced, 0)
  assert.deepEqual(
    initialOnly.lastKnown()?.map((model) => model.id),
    ['cached'],
  )
  initialOnly.invalidate({
    failure: new LlmError('transient renewal failed', 'AUTH'),
  })
  assert.equal(initialOnly.failureCooldownActive(), false)
})

test('codex serves last-known models when a 401 is followed by transient renewal failure', async () => {
  const tokens = memoryTokens(codexSession)
  let forced = 0
  const session = tokens.session.bind(tokens)
  tokens.session = ((account?: string, force?: boolean) => {
    if (force) {
      forced += 1
      return Promise.reject(new LlmError('token refresh failed', 'AUTH'))
    }
    return session(account, force)
  }) as typeof tokens.session
  let calls = 0
  const warnings: string[] = []
  const fetchFn: FetchFn = (() => {
    calls += 1
    return calls === 1
      ? Promise.resolve(new Response('{}', { status: 401 }))
      : Promise.resolve(
          new Response(JSON.stringify(CODEX_MODELS_PAYLOAD), { status: 200 }),
        )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: true,
    fetchFn,
    catalogStore: memoryCatalogStore({
      at: 1,
      models: [{ id: 'prior', name: 'Prior' }],
    }),
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  // The token endpoint's transient failure is not a revoked login: retain the
  // prior rows on this call and let the next healthy poll renew normally.
  const first = await adapter.listOwnModels('codex', 'acct')
  assert.deepEqual(
    first.map((model) => model.id),
    ['prior'],
  )
  assert.equal(
    warnings.some((message) => /rejected the login/.test(message)),
    false,
  )
  const second = await adapter.listOwnModels('codex', 'acct')
  assert.equal(
    second.some((model) => model.id === 'gpt-5.2-codex'),
    true,
  )
  assert.equal(calls, 2)
  assert.equal(forced, 1)
})

test('a list joining a resolve-originated 401 inherits its token renewal', async () => {
  const tokens = memoryTokens(codexSession)
  let forced = 0
  const session = tokens.session.bind(tokens)
  tokens.session = ((account?: string, force?: boolean) => {
    if (force) forced += 1
    return session(account, force)
  }) as typeof tokens.session
  let calls = 0
  let rejectFirst!: (error: unknown) => void
  const warnings: string[] = []
  const fetchFn: FetchFn = (() => {
    calls += 1
    if (calls === 1)
      return new Promise((_resolve, reject) => {
        rejectFirst = reject
      })
    return Promise.resolve(
      new Response(JSON.stringify(CODEX_MODELS_PAYLOAD), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: true,
    fetchFn,
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  // Speed starts the shared resolve first. listOwnModels joins that same
  // promise, so its auth-aware fetcher must still renew and retry: a raw
  // resolve fetcher here would make the joined list hide the account instead.
  const speed = adapter.fastCapableModels()
  await settle()
  const listed = adapter.listOwnModels('codex', 'acct')
  rejectFirst(new OAuthEndpointError('expired', 401))
  const [, models] = await Promise.all([speed, listed])
  assert.equal(calls, 2, 'one shared 401 and one renewed resource attempt')
  assert.equal(forced, 1)
  assert.equal(
    models.some((model) => model.id === 'gpt-5.2-codex'),
    true,
  )
  assert.equal(
    warnings.some((message) => /rejected the login/.test(message)),
    false,
  )
})

test('discoverOrRetryAuth cannot write back or erase a newer failure window after an invalidation during the forced refresh', async () => {
  const cache = new ModelCatalogCache(undefined, 0)
  let releaseSession!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseSession = resolve
  })
  let reads = 0
  const pending = cache.get(() =>
    discoverOrRetryAuth(
      (force) => (force ? gate : Promise.resolve({})),
      cache,
      () => {
        reads += 1
        return reads === 1
          ? Promise.reject(new OAuthEndpointError('expired', 401))
          : Promise.resolve([{ id: 'old-account', name: 'Old account' }])
      },
    ),
  )
  await settle()
  assert.equal(reads, 1)
  // While the token refresh is paused, the account changes: the catalog is
  // invalidated and a newer request records its own failure window.
  cache.invalidate()
  cache.invalidate({
    failure: new OAuthEndpointError('slow down', 429, 'rate_limited', 60_000),
  })
  assert.equal(cache.failureCooldownActive(), true)
  releaseSession()
  const models = await pending
  assert.deepEqual(
    models.map((model) => model.id),
    ['old-account'],
    'the caller still gets its own result',
  )
  assert.equal(
    cache.lastKnown(),
    undefined,
    'the obsolete fetch must not write into the newer generation',
  )
  assert.equal(
    cache.failureCooldownActive(),
    true,
    'the newer failure window is not erased by the old retry',
  )
})

test('ModelCatalogCache invalidate drops in-flight work so it cannot write back', async () => {
  const cache = new ModelCatalogCache()
  let finishFirst!: (models: { id: string; name: string }[]) => void
  const first = cache.get(
    () =>
      new Promise((resolve) => {
        finishFirst = resolve
      }),
  )
  await settle()
  cache.invalidate()
  const second = cache.get(() =>
    Promise.resolve([{ id: 'good', name: 'Good' }]),
  )
  finishFirst([{ id: 'expired', name: 'Expired' }])
  assert.deepEqual(
    (await first).map((model) => model.id),
    ['expired'],
  )
  assert.deepEqual(
    (await second).map((model) => model.id),
    ['good'],
  )
  assert.deepEqual(
    cache.lastKnown()?.map((model) => model.id),
    ['good'],
  )
})

test('grok resolveModel on a cold cache fetches the catalog itself', async () => {
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch(),
  })
  // No listModels first: after a restart, a resumed session's prepareCall can
  // be the first caller.
  const resolved = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high', 'xhigh'],
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
})

test('grok resolveModel falls back to the persisted catalog when discovery fails', async () => {
  const store = memoryCatalogStore({
    // One hour old: well past the TTL, so only the fallback path can serve it.
    at: Date.now() - 3_600_000,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        contextWindow: 500_000,
        reasoning: {
          efforts: [
            { id: ReasoningEffortId('high'), name: 'High Effort' },
            { id: ReasoningEffortId('low'), name: 'Low Effort' },
          ],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    ],
  })
  const failing: FetchFn = () => Promise.reject(new Error('offline'))
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: failing,
    catalogStore: store,
  })
  const resolved = await adapter.resolveModel('grok', 'grok-4.6')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['high', 'low'],
  )
  assert.equal(resolved.context?.contextWindow, 500_000)
})

test('grok resolveModel survives discovery failure with no persisted catalog', async () => {
  const failing: FetchFn = () => Promise.reject(new Error('offline'))
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: failing,
  })
  const resolved = await adapter.resolveModel('grok', 'grok-4.6')
  assert.equal(resolved.reasoning, undefined)
  assert.equal(resolved.context?.contextWindow, 256_000)
})

test('grok discovery writes the fetched catalog through to the store', async () => {
  const store = memoryCatalogStore()
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn: grokDualFetch(),
    catalogStore: store,
  })
  await adapter.listModels('grok')
  await settle()
  const snapshot = store.saved()
  assert.notEqual(snapshot, undefined)
  const g46 = snapshot?.models.find((model) => model.id === 'grok-4.6')
  assert.equal(g46?.reasoning?.defaultEffort, 'high')
})

test('grok listModels retries a 401 after a forced refresh before invalidating', async () => {
  const store = memoryCatalogStore({
    at: Date.now() - 3_600_000,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        reasoning: {
          efforts: [{ id: ReasoningEffortId('high'), name: 'High Effort' }],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    ],
  })
  let modelsCalls = 0
  const fetchFn: FetchFn = ((url: unknown) => {
    const isCli = String(url).includes('cli-chat-proxy')
    if (isCli) {
      return Promise.resolve(
        new Response(JSON.stringify(GROK_CLI_PAYLOAD), { status: 200 }),
      )
    }
    modelsCalls += 1
    if (modelsCalls === 1) {
      return Promise.resolve(new Response('{}', { status: 401 }))
    }
    return Promise.resolve(
      new Response(JSON.stringify(GROK_API_PAYLOAD), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn,
    catalogStore: store,
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.id),
    ['grok-4.6', 'grok-4.5', 'grok-build-0.1'],
  )
  assert.equal(modelsCalls, 2)
  await settle()
  assert.notEqual(store.saved(), undefined)
  assert.equal(
    (await adapter.resolveModel('grok', 'grok-4.6')).reasoning?.defaultEffort,
    'high',
  )
})

test('grok listModels invalidates the catalog after a 401 that survives forced refresh', async () => {
  const store = memoryCatalogStore({
    at: Date.now() - 3_600_000,
    models: [
      {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        reasoning: {
          efforts: [{ id: ReasoningEffortId('high'), name: 'High Effort' }],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    ],
  })
  const fetchFn: FetchFn = ((url: unknown) => {
    const isCli = String(url).includes('cli-chat-proxy')
    return Promise.resolve(
      new Response(JSON.stringify(isCli ? GROK_CLI_PAYLOAD : {}), {
        status: isCli ? 200 : 401,
      }),
    )
  }) as FetchFn
  const adapter = new GrokAdapter({
    models: STATIC_GROK,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(grokSession),
    discovery: true,
    fetchFn,
    catalogStore: store,
  })
  const models = await adapter.listModels('grok')
  assert.deepEqual(
    models.map((model) => model.id),
    ['grok-4'],
  )
  await settle()
  assert.equal(store.saved(), undefined)
})

test('codex resolveModel on a cold cache fetches the catalog itself', async () => {
  const { fetchFn } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  const resolved = await adapter.resolveModel('codex', 'gpt-5.2-codex')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'high'],
  )
  assert.equal(resolved.context?.contextWindow, 128_000)
})

const STATIC_COPILOT = [
  {
    id: 'gpt-4o',
    name: 'GPT-4o',
    inputModalities: ['text', 'image'] as ('text' | 'image')[],
  },
]

function copilotAdapter(overrides: {
  session?: CopilotSession
  discovery?: boolean
  fetchFn?: FetchFn
  warnings?: string[]
}): CopilotAdapter {
  return new CopilotAdapter({
    models: STATIC_COPILOT,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(overrides.session),
    discovery: overrides.discovery ?? true,
    ...(overrides.fetchFn === undefined ? {} : { fetchFn: overrides.fetchFn }),
    ...(overrides.warnings === undefined
      ? {}
      : {
          onWarn: (message: string) => {
            overrides.warnings?.push(message)
          },
        }),
  })
}

const COPILOT_MODELS_PAYLOAD = {
  data: [
    {
      id: 'gpt-4.1',
      name: 'GPT-4.1',
      model_picker_enabled: true,
      policy: { state: 'enabled' },
      supported_endpoints: ['/chat/completions'],
      capabilities: {
        supports: { vision: true, tool_calls: true },
        limits: { max_context_window_tokens: 1_000_000 },
      },
    },
    {
      id: 'o4-mini',
      name: 'o4 Mini',
      model_picker_enabled: true,
      policy: { state: 'enabled' },
      supported_endpoints: ['/chat/completions', '/responses'],
      capabilities: {
        supports: {
          vision: false,
          reasoning_effort: ['low', 'medium', 'high'],
        },
      },
    },
    {
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      model_picker_enabled: true,
      policy: { state: 'enabled' },
      // The newer GPT families only list the Responses endpoint.
      supported_endpoints: ['/responses', 'ws:/responses'],
      capabilities: {
        supports: {
          vision: true,
          reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
        },
        limits: { max_context_window_tokens: 1_050_000 },
      },
    },
    {
      id: 'picker-hidden',
      model_picker_enabled: false,
      policy: { state: 'enabled' },
    },
    {
      id: 'policy-disabled',
      model_picker_enabled: true,
      policy: { state: 'disabled' },
    },
    {
      id: 'ws-only',
      model_picker_enabled: true,
      policy: { state: 'enabled' },
      supported_endpoints: ['ws:/responses'],
    },
  ],
}

test('copilot listModels returns [] when logged out', async () => {
  const adapter = copilotAdapter({})
  assert.deepEqual(await adapter.listModels('copilot'), [])
})

test('copilot listModels maps the discovered catalog and filters unusable entries', async () => {
  const { fetchFn } = fakeFetch(COPILOT_MODELS_PAYLOAD)
  const adapter = copilotAdapter({ session: copilotSession, fetchFn })
  const models = await adapter.listModels('copilot')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-4.1', 'o4-mini', 'gpt-5.6-sol'],
  )
  // Vision support from the catalog becomes the model's input modalities.
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  assert.deepEqual(models[1].inputModalities, ['text'])
  assert.deepEqual(models[2].inputModalities, ['text', 'image'])
  assert.equal(models[0].name, 'GPT-4.1')
})

test('copilot discovery records the wire protocol per model', async () => {
  const { fetchFn } = fakeFetch(COPILOT_MODELS_PAYLOAD)
  const discovered = await fetchCopilotModels(copilotSession, fetchFn)
  assert.deepEqual(
    discovered.map((model) => [
      model.id,
      model.copilotWire ?? 'chat-completions',
    ]),
    [
      ['gpt-4.1', 'chat-completions'],
      // Both endpoints listed → the chat wire (models listing both accept it),
      // with /responses availability recorded for the tools+effort reroute.
      ['o4-mini', 'chat-completions'],
      ['gpt-5.6-sol', 'responses'],
    ],
  )
  // The dual-protocol flag rides only entries listing /responses.
  assert.equal(discovered[0]?.copilotResponses, undefined)
  assert.equal(discovered[1]?.copilotResponses, true)
  assert.equal(discovered[2]?.copilotResponses, true)
  assert.equal(discovered[2]?.contextWindow, 1_050_000)
})

test('copilot discovery maps the supports.reasoning_effort array into efforts', async () => {
  const { fetchFn } = fakeFetch(COPILOT_MODELS_PAYLOAD)
  const discovered = await fetchCopilotModels(copilotSession, fetchFn)
  // A model without the array (or with null/empty) exposes no efforts.
  assert.equal(discovered[0]?.reasoning, undefined)
  const o4 = discovered[1]?.reasoning
  assert.deepEqual(
    o4?.efforts.map((effort) => [effort.id, effort.name]),
    [
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
    ],
  )
  assert.equal(o4?.defaultEffort, undefined)
  const sol = discovered[2]?.reasoning
  assert.equal(sol?.efforts[3]?.name, 'Extra High')
})

test('copilot discovery tolerates duplicate, empty, and null effort entries', async () => {
  const models = await fetchCopilotModels(
    copilotSession,
    fakeFetch({
      data: [
        {
          id: 'gpt-5.1',
          name: 'GPT-5.1',
          model_picker_enabled: true,
          policy: { state: 'enabled' },
          supported_endpoints: ['/chat/completions'],
          capabilities: {
            supports: { reasoning_effort: ['high', 'high', '', 'max'] },
          },
        },
        {
          id: 'claude-opus-4-5',
          name: 'Claude Opus 4.5',
          model_picker_enabled: true,
          policy: { state: 'enabled' },
          supported_endpoints: ['/chat/completions'],
          capabilities: { supports: { reasoning_effort: null } },
        },
      ],
    }).fetchFn,
  )
  // Duplicates collapse and empty strings drop (the harness rejects duplicate
  // effort ids); "max" survives with a display name.
  assert.deepEqual(
    models[0]?.reasoning?.efforts.map((effort) => [effort.id, effort.name]),
    [
      ['high', 'High'],
      ['max', 'Max'],
    ],
  )
  assert.equal(models[1]?.reasoning, undefined)
})

test('copilot resolveModel serves discovered reasoning efforts', async () => {
  const { fetchFn } = fakeFetch(COPILOT_MODELS_PAYLOAD)
  const adapter = copilotAdapter({ session: copilotSession, fetchFn })
  await adapter.listModels('copilot')
  const resolved = await adapter.resolveModel('copilot', 'o4-mini')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high'],
  )
  const sol = await adapter.resolveModel('copilot', 'gpt-5.6-sol')
  assert.deepEqual(
    sol.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high', 'xhigh'],
  )
  // A model the catalog listed without efforts (and one it filtered out,
  // falling back to static metadata) claims no reasoning at all: the harness
  // then rejects explicit efforts before the API can 400.
  assert.equal(
    (await adapter.resolveModel('copilot', 'gpt-4.1')).reasoning,
    undefined,
  )
  assert.equal(
    (await adapter.resolveModel('copilot', 'policy-disabled')).reasoning,
    undefined,
  )
})

test('copilot resolveModel serves discovered context windows and modalities', async () => {
  const { fetchFn } = fakeFetch(COPILOT_MODELS_PAYLOAD)
  const adapter = copilotAdapter({ session: copilotSession, fetchFn })
  const resolved = await adapter.resolveModel('copilot', 'gpt-4.1')
  assert.equal(resolved.context?.contextWindow, 1_000_000)
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.defaultMaxTokens, 16_000)
  // A model the catalog filtered out falls back to static/defaults.
  const missing = await adapter.resolveModel('copilot', 'policy-disabled')
  assert.equal(missing.context?.contextWindow, 128_000)
  assert.deepEqual(missing.inputModalities, ['text'])
  assert.equal(missing.defaultMaxTokens, 16_000)
})

test('copilot discovery reads max_output_tokens and clamps defaultMaxTokens', async () => {
  const payload = {
    data: [
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        model_picker_enabled: true,
        policy: { state: 'enabled' },
        supported_endpoints: ['/chat/completions'],
        capabilities: {
          supports: { vision: true },
          limits: {
            max_context_window_tokens: 1_000_000,
            max_output_tokens: 8_192,
          },
        },
      },
      {
        id: 'claude-sonnet-5.5',
        name: 'Claude Sonnet 5.5',
        model_picker_enabled: true,
        policy: { state: 'enabled' },
        supported_endpoints: ['/chat/completions'],
        capabilities: {
          supports: { vision: true },
          limits: {
            max_context_window_tokens: 200_000,
            max_output_tokens: 64_000,
          },
        },
      },
      {
        id: 'odd-cap',
        name: 'Odd Cap',
        model_picker_enabled: true,
        policy: { state: 'enabled' },
        supported_endpoints: ['/chat/completions'],
        capabilities: {
          limits: { max_output_tokens: -10 },
        },
      },
    ],
  }
  const discovered = await fetchCopilotModels(
    copilotSession,
    fakeFetch(payload).fetchFn,
  )
  assert.equal(discovered[0]?.maxOutputTokens, 8_192)
  assert.equal(discovered[1]?.maxOutputTokens, 64_000)
  assert.equal(discovered[2]?.maxOutputTokens, undefined)

  const adapter = new CopilotAdapter({
    models: [
      { id: 'gemini-4-hydrogen', maxTokens: 32_000 },
      { id: 'claude-sonnet-5.5', maxTokens: 12_000 },
    ],
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(copilotSession),
    discovery: true,
    fetchFn: fakeFetch(payload).fetchFn,
  })
  assert.equal(
    (await adapter.resolveModel('copilot', 'gemini-4-hydrogen'))
      .defaultMaxTokens,
    8_192,
    'discovered max_output_tokens clamps a higher configured cap',
  )
  assert.equal(
    (await adapter.resolveModel('copilot', 'claude-sonnet-5.5'))
      .defaultMaxTokens,
    12_000,
    'configured maxTokens may lower below discovered max_output_tokens',
  )
  assert.equal(
    (await adapter.resolveModel('copilot', 'odd-cap')).defaultMaxTokens,
    16_000,
    'invalid/missing max_output_tokens falls back to default',
  )
})

test('copilot listModels falls back to the static catalog on discovery failure', async () => {
  const { fetchFn } = fakeFetch({ message: 'boom' }, 500)
  const warnings: string[] = []
  const adapter = copilotAdapter({ session: copilotSession, fetchFn, warnings })
  const models = await adapter.listModels('copilot')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-4o'],
  )
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  assert.equal(warnings.length, 1)
})

test('copilot listModels treats an empty discovered catalog as a failure', async () => {
  const { fetchFn } = fakeFetch({ data: [] })
  const warnings: string[] = []
  const adapter = copilotAdapter({ session: copilotSession, fetchFn, warnings })
  const models = await adapter.listModels('copilot')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-4o'],
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /empty catalog/)
})

test('copilot listModels without discovery serves the static catalog', async () => {
  const adapter = copilotAdapter({ session: copilotSession, discovery: false })
  const models = await adapter.listModels('copilot')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-4o'],
  )
})

test('a member adapter keeps catalog rows and delegates pooled / extra ids', async () => {
  // Account pools reuse the catalog wire id; configured tiers append extra
  // picker rows. resolve/stream for an owned id go to the pool.
  const delegated: string[] = []
  const fakePool = {
    modelsForProvider: (provider: string) =>
      Promise.resolve([{ provider, id: 'smart', name: 'smart' }]),
    owns: (_provider: string, model: string) =>
      Promise.resolve(model === 'smart' || model === 'gpt-5.1-codex'),
    resolveModel: (provider: string, model: string) => {
      delegated.push(`resolve:${model}`)
      return Promise.resolve({
        provider,
        id: model,
        name: model,
        context: { contextWindow: 1000 },
      })
    },
    stream: (options: { model: string }) => {
      delegated.push(`stream:${options.model}`)
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: 'pooled' } as const
      })()
    },
  }
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: false,
    pool: () =>
      fakePool satisfies Pick<
        PoolAdapter,
        'modelsForProvider' | 'owns' | 'resolveModel' | 'stream'
      > as unknown as PoolAdapter,
  })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex', 'smart'],
  )
  const resolved = await adapter.resolveModel('codex', 'gpt-5.1-codex')
  assert.equal(resolved.context?.contextWindow, 1000)
  const chunks: { type: string }[] = []
  for await (const chunk of adapter.stream({
    provider: 'codex',
    model: 'smart',
    messages: [],
  }))
    chunks.push(chunk)
  assert.deepEqual(chunks, [{ type: 'text-delta', index: 0, text: 'pooled' }])
  assert.deepEqual(delegated, ['resolve:gpt-5.1-codex', 'stream:smart'])
})

/** A fetch that hangs until `init.signal` aborts, then rejects. */
function abortableHang(): { fetchFn: FetchFn; signals: AbortSignal[] } {
  const signals: AbortSignal[] = []
  const fetchFn = ((_url: string, init?: RequestInit) => {
    const signal = init?.signal ?? undefined
    if (signal !== undefined) signals.push(signal)
    return new Promise<Response>((_resolve, reject) => {
      if (signal === undefined) return
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        return
      }
      signal.addEventListener(
        'abort',
        () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        },
        { once: true },
      )
    })
  }) as FetchFn
  return { fetchFn, signals }
}

test('listModels keeps a healthy account catalog when the default account is expired', async () => {
  const expired = {
    ...codexSession,
    accountId: 'expired',
    expiresAt: Date.now() - 1_000,
  }
  const good = { ...codexSession, accountId: 'good' }
  const solPayload = {
    models: [
      {
        slug: 'gpt-5.6-sol',
        display_name: 'GPT-5.6 Sol',
        visibility: 'list',
        priority: 1,
      },
    ],
  }
  const fetchFn = ((_url: string, init?: RequestInit) => {
    const accountId = new Headers(init?.headers).get('chatgpt-account-id')
    if (accountId === 'expired') {
      return Promise.reject(new Error('refresh failed'))
    }
    return Promise.resolve(
      new Response(JSON.stringify(solPayload), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryAccounts({ expired, good }),
    discovery: true,
    fetchFn,
    discoveryTimeoutMs: 50,
  })
  const models = await adapter.listModels('codex')
  assert.ok(
    models.some((model) => model.id === 'gpt-5.6-sol'),
    models.map((model) => model.id).join(','),
  )
})

test('listModels orders the account union by catalog priority', async () => {
  const plus = { ...codexSession, accountId: 'plus' }
  const pro = { ...codexSession, accountId: 'pro' }
  const plusPayload = {
    models: [
      {
        slug: 'gpt-5.6-terra',
        display_name: 'Terra',
        visibility: 'list',
        priority: 2,
      },
      {
        slug: 'gpt-5.6-luna',
        display_name: 'Luna',
        visibility: 'list',
        priority: 3,
      },
      {
        slug: 'gpt-5.5',
        display_name: 'GPT-5.5',
        visibility: 'list',
        priority: 7,
      },
      {
        slug: 'gpt-5.4-mini',
        display_name: 'Mini',
        visibility: 'list',
        priority: 23,
      },
    ],
  }
  const proPayload = {
    models: [
      {
        slug: 'gpt-5.6-sol',
        display_name: 'Sol',
        visibility: 'list',
        priority: 1,
      },
      {
        slug: 'gpt-5.6-terra',
        display_name: 'Terra',
        visibility: 'list',
        priority: 2,
      },
      {
        slug: 'gpt-5.4',
        display_name: 'GPT-5.4',
        visibility: 'list',
        priority: 8,
      },
    ],
  }
  const fetchFn = ((_url: string, init?: RequestInit) => {
    const accountId = new Headers(init?.headers).get('chatgpt-account-id')
    const payload = accountId === 'pro' ? proPayload : plusPayload
    return Promise.resolve(
      new Response(JSON.stringify(payload), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryAccounts({ plus, pro }),
    discovery: true,
    fetchFn,
  })
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
    ],
  )
})

test('resolveModel and Speed use a non-default account catalog for a model only that account lists', async () => {
  const plus = { ...codexSession, accountId: 'plus' }
  const pro = { ...codexSession, accountId: 'pro' }
  const plusPayload = {
    models: [
      {
        slug: 'gpt-5.6-terra',
        display_name: 'Terra',
        visibility: 'list',
        priority: 2,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        default_reasoning_level: 'high',
      },
    ],
  }
  const proPayload = {
    models: [
      {
        slug: 'gpt-5.6-sol',
        display_name: 'Sol',
        visibility: 'list',
        priority: 1,
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
          { effort: 'max' },
        ],
        default_reasoning_level: 'medium',
        service_tiers: [{ id: 'priority' }],
      },
    ],
  }
  const fetchFn = ((_url: string, init?: RequestInit) => {
    const accountId = new Headers(init?.headers).get('chatgpt-account-id')
    const payload = accountId === 'pro' ? proPayload : plusPayload
    return Promise.resolve(
      new Response(JSON.stringify(payload), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryAccounts({ plus, pro }),
    discovery: true,
    fetchFn,
  })
  const resolved = await adapter.resolveModel('codex', 'gpt-5.6-sol')
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  )
  assert.equal(await adapter.supportsFastTier('gpt-5.6-sol'), true)
  assert.equal(await adapter.supportsFastTier('gpt-5.6-sol', 'pro'), true)
  assert.equal(await adapter.supportsFastTier('gpt-5.6-sol', 'plus'), false)
  assert.deepEqual(await adapter.fastCapableModels(), ['gpt-5.6-sol'])
})

test('listModels sits out a hanging non-default account instead of blocking the picker', async () => {
  const plus = { ...codexSession, accountId: 'plus' }
  const max = { ...codexSession, accountId: 'max' }
  const fetchFn = ((_url: string, init?: RequestInit) => {
    const accountId = new Headers(init?.headers).get('chatgpt-account-id')
    if (accountId === 'max') {
      const signal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        if (signal === undefined) return
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
    }
    return Promise.resolve(
      new Response(JSON.stringify(CODEX_MODELS_PAYLOAD), { status: 200 }),
    )
  }) as FetchFn
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryAccounts({ plus, max }),
    discovery: true,
    fetchFn,
    discoveryTimeoutMs: 20,
  })
  const started = Date.now()
  const models = await adapter.listModels('codex')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.1-codex', 'gpt-5.2-codex'],
  )
  assert.ok(Date.now() - started < 500)
})

test('clearAccountCatalog drops a non-default account cache so the next list refetches', async () => {
  const plus = { ...codexSession, accountId: 'plus' }
  const max = { ...codexSession, accountId: 'max' }
  const { fetchFn, calls } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryAccounts({ plus, max }),
    discovery: true,
    fetchFn,
  })
  const first = await adapter.listOwnModels('codex', 'max')
  assert.deepEqual(
    first.map((model) => model.id),
    ['gpt-5.1-codex', 'gpt-5.2-codex'],
  )
  await adapter.listOwnModels('codex', 'max')
  assert.equal(calls(), 1)
  adapter.clearAccountCatalog('max')
  await adapter.listOwnModels('codex', 'max')
  assert.equal(calls(), 2)
})

test('clearAccountCatalog invalidates the default persisted catalog', async () => {
  const { fetchFn, calls } = fakeFetch(CODEX_MODELS_PAYLOAD)
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  await adapter.listOwnModels('codex', 'acct')
  await adapter.listOwnModels('codex', 'acct')
  assert.equal(calls(), 1)
  adapter.clearAccountCatalog('acct')
  await adapter.listOwnModels('codex', 'acct')
  assert.equal(calls(), 2)
})

test('fetchCodexModels forwards the abort signal and rejects when it fires', async () => {
  const { fetchFn, signals } = abortableHang()
  const controller = new AbortController()
  const pending = fetchCodexModels(codexSession, fetchFn, controller.signal)
  controller.abort()
  await assert.rejects(pending)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, true)
})

test('listOwnModels rethrows abort instead of falling back to the static catalog', async () => {
  const warnings: string[] = []
  const { fetchFn } = abortableHang()
  const adapter = codexAdapter({ session: codexSession, fetchFn, warnings })
  const controller = new AbortController()
  const pending = adapter.listOwnModels('codex', 'acct', controller.signal)
  controller.abort()
  await assert.rejects(pending)
  assert.deepEqual(warnings, [])
})

test('withTimeout returns undefined and aborts a hanging catalog fetch', async () => {
  const { fetchFn, signals } = abortableHang()
  const adapter = codexAdapter({ session: codexSession, fetchFn })
  const models = await withTimeout(
    (signal) => adapter.listOwnModels('codex', 'acct', signal),
    20,
  )
  assert.equal(models, undefined)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, true)
})

test('withTimeout still settles when work ignores the abort signal', async () => {
  const models = await withTimeout(
    () => new Promise<string>(() => undefined),
    20,
  )
  assert.equal(models, undefined)
})

test('withTimeout returns the value when work finishes in time', async () => {
  const models = await withTimeout(async () => ['ok'], 50)
  assert.deepEqual(models, ['ok'])
})

const STALE_CODEX_SNAPSHOT: CatalogSnapshot = {
  at: 1,
  models: [
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', priority: 1 },
    { id: 'gpt-5.5', name: 'GPT-5.5', priority: 12 },
  ],
}

test('codex discovery failure serves the last discovered catalog instead of the built-in one', async () => {
  // The default account's persisted snapshot is stale (TTL lapsed), so the
  // list refetches; the network is down. The account listed gpt-6-astra
  // last time, and the built-in catalog does not know that model at all:
  // demoting to it would fail every request with "No eligible account".
  const warnings: string[] = []
  const { fetchFn } = fakeFetch({ error: 'boom' }, 500)
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: true,
    fetchFn,
    catalogStore: memoryCatalogStore(STALE_CODEX_SNAPSHOT),
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  const models = await adapter.listOwnModels('codex', 'acct')
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-6-astra', 'gpt-5.5'],
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /using the last discovered catalog/)
  assert.deepEqual(
    await adapter
      .lastKnownOwnModels('codex', 'acct')
      .then((known) => known?.map((model) => model.id)),
    ['gpt-6-astra', 'gpt-5.5'],
  )
})

test('codex hides an account whose token is rejected again after a forced refresh', async () => {
  // A revoked login: the refresh grant still answers, but /models rejects
  // the new token too. Listing the built-in catalog would route requests to
  // the dead account and show phantom rows in the picker.
  const warnings: string[] = []
  const { fetchFn, calls } = fakeFetch(
    { error: { code: 'token_revoked' } },
    401,
  )
  const store = memoryCatalogStore(STALE_CODEX_SNAPSHOT)
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: true,
    fetchFn,
    catalogStore: store,
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  assert.deepEqual(await adapter.listOwnModels('codex', 'acct'), [])
  assert.equal(calls(), 2, 'one attempt, one retry after the forced refresh')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /rejected the login/)
  assert.equal(
    store.saved(),
    undefined,
    'the invalidated catalog is dropped from disk too',
  )
  assert.equal(await adapter.lastKnownOwnModels('codex', 'acct'), undefined)
})

test('claude listModels uses one fallback for fresh and cached discovery failures', async () => {
  const warnings: string[] = []
  const { fetchFn, calls } = fakeFetch({ error: 'boom' }, 500)
  const adapter = new ClaudeAdapter({
    models: STATIC_CLAUDE,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(claudeSession),
    discovery: true,
    fetchFn,
    catalogStore: memoryCatalogStore({
      at: 1,
      models: [{ id: 'prior', name: 'Prior' }],
    }),
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  // A live failure keeps the last discovered catalog instead of demoting the
  // account to the built-in rows, and the cached miss that follows it must
  // present exactly the same rows — otherwise the picker and pool membership
  // disagree within one outage.
  const first = await adapter.listOwnModels('claude', 'acct')
  assert.deepEqual(
    first.map((model) => model.id),
    ['prior'],
  )
  const second = await adapter.listOwnModels('claude', 'acct')
  assert.deepEqual(
    second.map((model) => model.id),
    ['prior'],
  )
  assert.equal(warnings.length, 1, 'only the live failure warns')
  assert.match(warnings[0], /last discovered catalog/)
  assert.equal(calls(), 1, 'the cached miss does not refetch')
})

test('codex keeps hiding a revoked login while its failure cooldown is active', async () => {
  // A double 401 drops the catalog and seeds the failure cooldown. The next
  // poll gets the cached miss, not a fresh 401: it must still hide the
  // account instead of resurrecting the built-in route for a dead login.
  const warnings: string[] = []
  const { fetchFn, calls } = fakeFetch(
    { error: { code: 'token_revoked' } },
    401,
  )
  const adapter = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: true,
    fetchFn,
    catalogStore: memoryCatalogStore(STALE_CODEX_SNAPSHOT),
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  assert.deepEqual(await adapter.listOwnModels('codex', 'acct'), [])
  const fetches = calls()
  assert.equal(warnings.length, 1)
  assert.deepEqual(
    await adapter.listOwnModels('codex', 'acct'),
    [],
    'a cached double-401 miss must keep hiding the revoked account',
  )
  assert.deepEqual(await adapter.listOwnModels('codex'), [])
  assert.equal(calls(), fetches, 'the cooldown suppresses another fetch')
  assert.equal(warnings.length, 1, 'the cached miss must not re-warn')
  assert.equal(await adapter.lastKnownOwnModels('codex', 'acct'), undefined)
})

test('codex persists a non-default account catalog and reads it back when discovery fails', async () => {
  const stores = new Map<string, ReturnType<typeof memoryCatalogStore>>()
  const storeFor = (account: string): ReturnType<typeof memoryCatalogStore> => {
    const existing = stores.get(account)
    if (existing !== undefined) return existing
    const store = memoryCatalogStore()
    stores.set(account, store)
    return store
  }
  const live = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: true,
    fetchFn: fakeFetch(CODEX_MODELS_PAYLOAD).fetchFn,
    catalogStore: memoryCatalogStore(),
    accountCatalogStore: storeFor,
  })
  // 'other' is not the default ('acct'), so its snapshot lands in its own store.
  const discovered = await live.listOwnModels('codex', 'other')
  assert.ok(discovered.length > 0)
  assert.deepEqual(
    stores
      .get('other')
      ?.saved()
      ?.models.map((model) => model.id),
    discovered.map((model) => model.id),
  )
  assert.equal(
    stores.has('acct'),
    false,
    'the default account keeps using the provider entry',
  )

  // A restart with the network down: the persisted snapshot is stale, the
  // refetch fails, and the account still lists what it listed before.
  const warnings: string[] = []
  stores.get('other')!.save({ ...stores.get('other')!.saved()!, at: 1 })
  const restarted = new CodexAdapter({
    models: STATIC_CODEX,
    streamIdleTimeoutMs: 1000,
    tokens: memoryTokens(codexSession),
    discovery: true,
    fetchFn: fakeFetch({ error: 'boom' }, 500).fetchFn,
    catalogStore: memoryCatalogStore(),
    accountCatalogStore: storeFor,
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  assert.deepEqual(
    (await restarted.listOwnModels('codex', 'other')).map((model) => model.id),
    discovered.map((model) => model.id),
  )
  assert.match(warnings[0], /last discovered catalog/)

  // Logging the account out drops its snapshot from disk as well.
  restarted.clearAccountCatalog('other')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stores.get('other')?.saved(), undefined)
})

test('codex lastKnownOwnModels is empty before any discovery and after logout', async () => {
  const adapter = codexAdapter({
    session: codexSession,
    fetchFn: fakeFetch(CODEX_MODELS_PAYLOAD).fetchFn,
  })
  assert.equal(await adapter.lastKnownOwnModels('codex', 'acct'), undefined)
  await adapter.listOwnModels('codex', 'acct')
  assert.ok((await adapter.lastKnownOwnModels('codex', 'acct'))!.length > 0)
  const loggedOut = codexAdapter({
    fetchFn: fakeFetch(CODEX_MODELS_PAYLOAD).fetchFn,
  })
  assert.equal(await loggedOut.lastKnownOwnModels('codex', 'acct'), undefined)
})

test('oauthEndpointError reads the code from both the RFC 6749 and the OpenAI envelope shapes', async () => {
  const rfc = await oauthEndpointError(
    new Response(
      JSON.stringify({ error: 'invalid_grant', error_description: 'gone' }),
      { status: 400 },
    ),
    'codex',
  )
  assert.equal(rfc.oauthCode, 'invalid_grant')
  assert.equal(
    rfc.message,
    'codex token endpoint error (HTTP 400): [provider response body omitted]',
  )
  assert.doesNotMatch(rfc.message, /gone|invalid_grant/)
  assert.equal(isCodexPermanentRefreshError(rfc), true)

  // auth.openai.com answers a burned refresh token like this (observed
  // 2026-09-24); the plugin must log the account out instead of retrying
  // "token refresh failed" forever.
  const envelope = await oauthEndpointError(
    new Response(
      JSON.stringify({
        error: {
          message:
            'Your refresh token has already been used to generate a new access token. Please try signing in again.',
          type: 'invalid_request_error',
          param: null,
          code: 'refresh_token_reused',
        },
      }),
      { status: 401 },
    ),
    'codex',
  )
  assert.equal(envelope.oauthCode, 'refresh_token_reused')
  assert.equal(
    envelope.message,
    'codex token endpoint error (HTTP 401): [provider response body omitted]',
  )
  assert.doesNotMatch(
    envelope.message,
    /already been used|refresh_token_reused/,
  )
  assert.equal(isCodexPermanentRefreshError(envelope), true)

  const ended = await oauthEndpointError(
    new Response(
      JSON.stringify({
        error: {
          message: 'Your session has ended. Please log in again.',
          code: 'refresh_token_invalidated',
        },
      }),
      { status: 401 },
    ),
    'codex',
  )
  assert.equal(isCodexPermanentRefreshError(ended), true)

  // A transient rejection or an unparsable body stays non-permanent.
  const transient = await oauthEndpointError(
    new Response(JSON.stringify({ error: { code: 'token_expired' } }), {
      status: 401,
    }),
    'codex',
  )
  assert.equal(transient.oauthCode, 'token_expired')
  assert.equal(isCodexPermanentRefreshError(transient), false)
  const garbage = await oauthEndpointError(
    new Response('<html>', { status: 502 }),
    'codex',
  )
  assert.equal(garbage.oauthCode, undefined)
  assert.equal(
    garbage.message,
    'codex token endpoint error (HTTP 502): [provider response body omitted]',
  )
})
