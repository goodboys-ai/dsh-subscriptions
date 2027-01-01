/**
 * Same-subscription account pools: aggregation by catalog wire id, member
 * selection (priority failover and quota-aware urgency with sticky
 * hysteresis), stream failover (switch before the first chunk, never after),
 * extra tier listing, and capability intersection. Members are fake adapters.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import {
  LlmAdapter,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { subscriptionError } from '../src/llm-error.js'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PoolAdapter } from '../src/providers/pool.js'
import { unionAccountCatalogs } from '../src/providers/accounts.js'
import { buildAccountPools, poolKey } from '../src/providers/pool-family.js'
import type {
  PoolDefinition,
  PoolMemberRef,
  ProviderPoolSource,
} from '../src/providers/pool-family.js'
import {
  accountKey,
  MAX_QUOTA_COOLDOWN_MS,
  memberKey,
  PoolHealthRegistry,
} from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { httpLlmError, OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage } from '../src/providers/common.js'
import type { ProviderId } from '../src/auth/store.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'

/** Brand a string as a GenerateOptions sessionId (the loop-stamped session identity). */
const SessionId = (id: string): NonNullable<GenerateOptions['sessionId']> =>
  id as NonNullable<GenerateOptions['sessionId']>

const OPTIONS: GenerateOptions = { provider: 'codex', model: 'm', messages: [] }

test('pool canonicalizes legacy aliases before deduplication', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  const pool = new PoolAdapter({
    adapters: { codex: adapter },
    health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority',
    switchMargin: 2,
    defaultAccount: async () => 'canonical',
    resolveAccount: async (_provider, account) =>
      account === 'legacy' ? 'canonical' : account,
    families: async () =>
      new Map([
        [
          poolKey('codex', 'm'),
          {
            members: [
              { provider: 'codex', model: 'm', account: 'legacy' },
              { provider: 'codex', model: 'm', account: 'canonical' },
            ],
          },
        ],
      ]),
    tiers: {},
    onWarn: () => {},
  })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['canonical'])
})

test('pool context intersects each account and each model, including same-provider tiers', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  const visited: string[] = []
  adapter.resolveOwnModel = async (
    provider: string,
    model: string,
    account?: string,
  ) => {
    visited.push(`${model}/${account}`)
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: account === 'small' ? 300000 : 872000 },
    }
  }
  const pool = new PoolAdapter({
    adapters: { codex: adapter },
    health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority',
    switchMargin: 2,
    defaultAccount: async () => 'large',
    onWarn: () => {},
    families: async () =>
      new Map([
        [
          poolKey('codex', 'm'),
          {
            members: [
              { provider: 'codex', model: 'm', account: 'large' },
              { provider: 'codex', model: 'm', account: 'small' },
            ],
          },
        ],
      ]),
    tiers: {},
  })
  assert.equal(
    (await pool.resolveModel('codex', 'm')).context?.contextWindow,
    300000,
  )
  assert.deepEqual(visited, ['m/large', 'm/small'])
})

/** A scripted member adapter: serves chunks from `serve`, counts calls and the accounts used. */
class FakeAdapter extends LlmAdapter implements AccountAwareAdapter {
  calls = 0
  readonly accounts: string[] = []
  /** resolveModel calls that bypassed the own-model seam (must stay zero from the pool). */
  directResolves = 0

  constructor(
    private readonly serve: (
      options: GenerateOptions,
      account: string,
    ) => AsyncIterable<StreamChunk>,
    private readonly resolved: Partial<LlmResolvedModelInfo> = {},
  ) {
    super()
  }

  override resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    this.directResolves += 1
    return this.resolveOwnModel(provider, model)
  }

  resolveOwnModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...this.resolved,
    })
  }

  listOwnModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  clearAccountCatalog(): void {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamCore(options, 'default')
  }

  streamAccount(
    options: GenerateOptions,
    account: string,
  ): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(
    options: GenerateOptions,
    account: string,
  ): AsyncIterable<StreamChunk> {
    this.calls += 1
    this.accounts.push(account)
    yield* this.serve(options, account)
  }
}

async function* serveOk(text = 'hi'): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

// eslint-disable-next-line require-yield -- the failure is the first event, before a chunk
async function* serveFail(error: LlmError): AsyncIterable<StreamChunk> {
  throw error
}

async function* servePartial(error: LlmError): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'partial' }
  throw error
}

async function* serveEmpty(): AsyncIterable<StreamChunk> {
  // A stream that ends without a single chunk.
}

async function collect(
  iterable: AsyncIterable<StreamChunk>,
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

/** Two Codex accounts of one catalog model (the default account-pool shape). */
const freshAccounts = (): Map<string, PoolDefinition> =>
  new Map([
    [
      poolKey('codex', 'm'),
      {
        members: [
          { provider: 'codex', account: 'a1', model: 'm' },
          { provider: 'codex', account: 'a2', model: 'm' },
        ],
      },
    ],
  ])

interface PoolHarness {
  pool: PoolAdapter
  health: PoolHealthRegistry
  usage: PoolUsageTracker
  warnings: string[]
}

function makePool(
  adapters: Partial<Record<ProviderId, FakeAdapter>>,
  options: {
    strategy?: 'priority' | 'quota_aware' | 'quota_normalized'
    switchMargin?: number
    usage?: (
      provider: ProviderId,
      account: string,
    ) => (() => Promise<ProviderUsage>) | undefined
    usageTtlMs?: number
    families?: Map<string, PoolDefinition>
    tiers?: Record<string, PoolMemberRef[]>
    defaultAccount?: string
    familiesFn?: (provider?: ProviderId) => Promise<Map<string, PoolDefinition>>
  } = {},
): PoolHarness {
  const health = new PoolHealthRegistry()
  const usage = new PoolUsageTracker(
    options.usage ?? (() => undefined),
    options.usageTtlMs,
  )
  const warnings: string[] = []
  const pool = new PoolAdapter({
    adapters,
    health,
    usage,
    strategy: options.strategy ?? 'priority',
    switchMargin: options.switchMargin ?? 2,
    defaultAccount: () => Promise.resolve(options.defaultAccount ?? 'a1'),
    families:
      options.familiesFn ??
      (() => Promise.resolve(options.families ?? freshAccounts())),
    tiers: options.tiers ?? {},
    onWarn: (message) => {
      warnings.push(message)
    },
  })
  return { pool, health, usage, warnings }
}

/** A one-or-more-account pool source (every account sees the same catalog). */
function source(
  provider: ProviderId,
  ids: string[],
  accounts: readonly string[] = ['a1'],
): ProviderPoolSource {
  const models = ids.map((id) => ({ provider, id, name: id }))
  return { catalogs: accounts.map((account) => ({ account, models })) }
}

test("unionAccountCatalogs keeps the first account's row and appends unique ids", async () => {
  const models = await unionAccountCatalogs(['plus', 'max'], (account) =>
    Promise.resolve(
      account === 'plus'
        ? [{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }]
        : [
            { provider: 'claude', id: 'sonnet', name: 'Sonnet from Max' },
            { provider: 'claude', id: 'opus', name: 'Opus' },
          ],
    ),
  )
  assert.deepEqual(
    models.map((model) => model.id),
    ['sonnet', 'opus'],
  )
  assert.equal(models[0].name, 'Sonnet')
})

test('unionAccountCatalogs reorders by catalog priority after the merge', async () => {
  const models = await unionAccountCatalogs(['plus', 'pro'], (account) =>
    Promise.resolve(
      account === 'plus'
        ? [
            {
              provider: 'codex',
              id: 'gpt-5.6-terra',
              name: 'Terra',
              priority: 2,
            } as LlmModelInfo,
            {
              provider: 'codex',
              id: 'gpt-5.6-luna',
              name: 'Luna',
              priority: 3,
            } as LlmModelInfo,
            {
              provider: 'codex',
              id: 'gpt-5.5',
              name: 'GPT-5.5',
              priority: 7,
            } as LlmModelInfo,
            {
              provider: 'codex',
              id: 'gpt-5.4-mini',
              name: 'Mini',
              priority: 23,
            } as LlmModelInfo,
          ]
        : [
            {
              provider: 'codex',
              id: 'gpt-5.6-sol',
              name: 'Sol',
              priority: 1,
            } as LlmModelInfo,
            {
              provider: 'codex',
              id: 'gpt-5.6-terra',
              name: 'Terra',
              priority: 2,
            } as LlmModelInfo,
            {
              provider: 'codex',
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              priority: 8,
            } as LlmModelInfo,
          ],
    ),
  )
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

test('unionAccountCatalogs sits out an account that throws so siblings still list', async () => {
  const models = await unionAccountCatalogs(['expired', 'ok'], (account) =>
    account === 'ok'
      ? Promise.resolve([
          { provider: 'codex', id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
        ])
      : Promise.reject(new Error('refresh failed')),
  )
  assert.deepEqual(
    models.map((model) => model.id),
    ['gpt-5.6-sol'],
  )
})

test('unionAccountCatalogs sits out an account that exceeds the timeout', async () => {
  const started = Date.now()
  const models = await unionAccountCatalogs(
    ['plus', 'max'],
    (account, signal) => {
      if (account === 'plus') {
        return Promise.resolve([
          { provider: 'claude', id: 'sonnet', name: 'Sonnet' },
        ])
      }
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
    },
    { timeoutMs: 20 },
  )
  assert.deepEqual(
    models.map((model) => model.id),
    ['sonnet'],
  )
  assert.ok(Date.now() - started < 500)
})

test('buildAccountPools pools two accounts of one provider under the wire id', () => {
  const pools = buildAccountPools({
    claude: source('claude', ['claude-sonnet-4-5-20250929'], ['alice', 'bob']),
  })
  assert.deepEqual(
    pools.get(poolKey('claude', 'claude-sonnet-4-5-20250929'))?.members,
    [
      {
        provider: 'claude',
        account: 'alice',
        model: 'claude-sonnet-4-5-20250929',
      },
      {
        provider: 'claude',
        account: 'bob',
        model: 'claude-sonnet-4-5-20250929',
      },
    ],
  )
})

test('buildAccountPools does not cross providers or invent a family key', () => {
  const pools = buildAccountPools({
    copilot: source('copilot', ['gpt-5.4', 'claude-sonnet-4.5']),
    codex: source('codex', ['gpt-5.4']),
    claude: source('claude', ['claude-sonnet-4-5-20250929']),
  })
  // Each model stays on its own provider — even when the wire id matches.
  assert.deepEqual(
    pools
      .get(poolKey('codex', 'gpt-5.4'))
      ?.members.map((member) => member.provider),
    ['codex'],
  )
  assert.deepEqual(
    pools
      .get(poolKey('copilot', 'gpt-5.4'))
      ?.members.map((member) => member.provider),
    ['copilot'],
  )
  assert.equal(pools.has(poolKey('claude', 'claude-sonnet-4.5')), false)
  assert.equal(pools.has(poolKey('claude', 'claude-sonnet-4-5-20250929')), true)
})

test('buildAccountPools only pools accounts whose catalog lists the model', () => {
  const pools = buildAccountPools({
    claude: {
      catalogs: [
        {
          account: 'plus',
          models: [{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }],
        },
        {
          account: 'max',
          models: [
            { provider: 'claude', id: 'sonnet', name: 'Sonnet' },
            { provider: 'claude', id: 'opus', name: 'Opus' },
          ],
        },
      ],
    },
  })
  assert.deepEqual(pools.get(poolKey('claude', 'sonnet'))?.members, [
    { provider: 'claude', account: 'plus', model: 'sonnet' },
    { provider: 'claude', account: 'max', model: 'sonnet' },
  ])
  // Only the Max account lists Opus — pinned to Max, still in the picker.
  assert.deepEqual(pools.get(poolKey('claude', 'opus'))?.members, [
    { provider: 'claude', account: 'max', model: 'opus' },
  ])
})

test('buildAccountPools records a single-account model as a one-member route', () => {
  const pools = buildAccountPools({
    claude: source('claude', ['claude-sonnet-5'], ['alice']),
    codex: source('codex', ['gpt-5.4'], ['a1', 'a2']),
  })
  assert.deepEqual(pools.get(poolKey('claude', 'claude-sonnet-5'))?.members, [
    { provider: 'claude', account: 'alice', model: 'claude-sonnet-5' },
  ])
  assert.equal(pools.get(poolKey('codex', 'gpt-5.4'))?.members.length, 2)
})

test('modelsForProvider lists only extra tiers, not account pools', async () => {
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    {
      tiers: { smart: [{ provider: 'codex', account: 'a1', model: 'other' }] },
    },
  )
  const extras = await pool.modelsForProvider('codex')
  assert.deepEqual(
    extras.map((model) => model.id),
    ['smart'],
  )
  assert.equal(extras[0].provider, 'codex')
  // The account pool reuses the catalog row — it is not listed again.
  assert.equal(
    extras.some((model) => model.id === 'm'),
    false,
  )
  assert.deepEqual(await pool.modelsForProvider('claude'), [])
})

test('a model listed by one account is pinned to that account', async () => {
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'pro-only'),
      {
        members: [{ provider: 'codex', account: 'max', model: 'pro-only' }],
      },
    ],
  ])
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, { families: family })
  assert.equal(await pool.owns('codex', 'pro-only'), true)
  const chunks = await collect(
    pool.stream({ provider: 'codex', model: 'pro-only', messages: [] }),
  )
  assert.equal((chunks[0] as { text: string }).text, 'max')
  assert.deepEqual(codex.accounts, ['max'])
})

test('owns recognizes the account pool on its provider and catalog id', async () => {
  const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) })
  assert.equal(await pool.owns('codex', 'm'), true)
  assert.equal(await pool.owns('claude', 'm'), false)
  assert.equal(await pool.owns('codex', 'unknown'), false)
})

test('a tier overriding an account-pool id wins with a single warning', async () => {
  const { pool, warnings } = makePool(
    {
      codex: new FakeAdapter(() => serveOk()),
      claude: new FakeAdapter(() => serveOk()),
    },
    { tiers: { m: [{ provider: 'codex', account: 'a1', model: 'other' }] } },
  )
  const extras = await pool.modelsForProvider('codex')
  assert.deepEqual(
    extras.map((model) => model.id),
    ['m'],
  )
  await pool.modelsForProvider('codex')
  assert.equal(
    warnings.filter((message) => message.includes('overrides')).length,
    1,
  )
})

test('pool assembly is scoped per provider so a failing sibling cannot block a route', async () => {
  const reads: (ProviderId | undefined)[] = []
  const familiesFn = async (
    provider?: ProviderId,
  ): Promise<Map<string, PoolDefinition>> => {
    reads.push(provider)
    if (provider === 'copilot') throw new Error('copilot discovery is down')
    return new Map([
      [
        'codex/m',
        { members: [{ provider: 'codex', model: 'm', account: 'a1' }] },
      ],
    ])
  }
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    { familiesFn },
  )
  assert.equal(await pool.owns('codex', 'm'), true)
  assert.deepEqual(
    reads,
    ['codex'],
    'only the requested provider is discovered',
  )
  // The sibling's discovery failure rejects its own snapshot only.
  await assert.rejects(
    () => pool.owns('copilot', 'm'),
    /copilot discovery is down/,
  )
  assert.deepEqual(reads, ['codex', 'copilot'])
  assert.equal(await pool.owns('codex', 'm'), true)
  assert.deepEqual(
    reads,
    ['codex', 'copilot'],
    'the codex snapshot survives the sibling failure',
  )
})

test('a stale pool assembly settlement does not detach the newer in-flight assembly', async () => {
  const resolvers: ((pools: Map<string, PoolDefinition>) => void)[] = []
  const familiesFn = (
    _provider?: ProviderId,
  ): Promise<Map<string, PoolDefinition>> =>
    new Promise((resolve) => {
      resolvers.push(resolve)
    })
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    { familiesFn },
  )
  const definition = new Map<string, PoolDefinition>([
    [
      'codex/m',
      { members: [{ provider: 'codex', model: 'm', account: 'a1' }] },
    ],
  ])
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const first = pool.owns('codex', 'm')
  await flush()
  assert.equal(resolvers.length, 1)
  pool.invalidate()
  const second = pool.owns('codex', 'm')
  await flush()
  assert.equal(resolvers.length, 2)
  // The invalidated assembly settles late: it must not delete the newer
  // in-flight slot, or the next read would assemble a third time.
  resolvers[0](new Map())
  assert.equal(await first, false)
  const third = pool.owns('codex', 'm')
  await flush()
  assert.equal(resolvers.length, 2, 'the third read joins the newer assembly')
  resolvers[1](definition)
  assert.equal(await second, true)
  assert.equal(await third, true)
})

test('invalidate drops the pools snapshot so the next read reassembles', async () => {
  let reads = 0
  const familiesFn = async (): Promise<Map<string, PoolDefinition>> => {
    reads += 1
    return freshAccounts()
  }
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    { familiesFn },
  )
  await pool.owns('codex', 'm')
  await pool.owns('codex', 'm')
  assert.equal(reads, 1)
  pool.invalidate()
  await pool.owns('codex', 'm')
  assert.equal(reads, 2)
})

test('priority: the first healthy account serves', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(codex.calls, 1)
})

test('priority: a configured member without an account uses the default account', async () => {
  const codex = new FakeAdapter(() => serveOk('codex'))
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'm'),
      {
        members: [
          { provider: 'codex', model: 'm' },
          { provider: 'codex', account: 'bob', model: 'm' },
        ],
      },
    ],
  ])
  const { pool } = makePool(
    { codex },
    { families: family, defaultAccount: 'alice' },
  )
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['alice'])
})

test('priority: a cooling account is skipped', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2'])
})

test('priority: a sticky session keeps its account after the leader recovers', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  const options = { ...OPTIONS, sessionId: SessionId('s1') }
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])
  health.clear('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2', 'a2'])
})

/** Usage fetchers reading a mutable snapshot, keyed by provider or provider/account. */
function usageFetchers(data: Record<string, ProviderUsage>) {
  return (
    provider: ProviderId,
    account: string,
  ): (() => Promise<ProviderUsage>) | undefined => {
    const snapshot = data[`${provider}/${account}`] ?? data[provider]
    return snapshot === undefined ? undefined : () => Promise.resolve(snapshot)
  }
}

/** A usage snapshot with one session window of `usedPercent`, resetting in `horizonMs`. */
function windowUsage(usedPercent: number, horizonMs: number): ProviderUsage {
  return {
    supported: true,
    windows: [
      { kind: 'session', usedPercent, resetsAt: Date.now() + horizonMs },
    ],
  }
}

test('quota_aware: the most urgent window (soon reset, plenty left) wins', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool(
    { codex },
    {
      strategy: 'quota_aware',
      usage: usageFetchers({
        'codex/a1': windowUsage(50, 5 * 60 * 60_000),
        'codex/a2': windowUsage(10, 30 * 60_000),
      }),
    },
  )
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

for (const strategy of ['quota_aware', 'quota_normalized'] as const) {
  test(`${strategy}: mixed session and weekly windows use their own scoring units`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool } = makePool(
      { codex },
      {
        strategy,
        usage: usageFetchers({
          'codex/a1': {
            supported: true,
            windows: [
              {
                kind: 'session',
                windowDurationMs: 18_000_000,
                usedPercent: 20,
                resetsAt: Date.now() + 3 * 60 * 60_000,
              },
              {
                kind: 'weekly',
                windowDurationMs: 604_800_000,
                usedPercent: 10,
                resetsAt: Date.now() + 6 * 24 * 60 * 60_000,
              },
            ],
          },
          'codex/a2': {
            supported: true,
            windows: [
              {
                kind: 'session',
                windowDurationMs: 18_000_000,
                usedPercent: 0,
                resetsAt: Date.now() + 5 * 60 * 60_000,
              },
              {
                kind: 'weekly',
                windowDurationMs: 604_800_000,
                usedPercent: 5,
                resetsAt: Date.now() + 36 * 60 * 60_000,
              },
            ],
          },
        }),
      },
    )
    const chunks = await collect(pool.stream(OPTIONS))
    assert.equal(
      (chunks[0] as { text: string }).text,
      strategy === 'quota_aware' ? 'a1' : 'a2',
    )
  })
}

test('quota_aware: a near-full account is deferred behind a healthy account', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool(
    { codex },
    {
      strategy: 'quota_aware',
      usage: usageFetchers({
        'codex/a1': windowUsage(50, 5 * 60 * 60_000),
        'codex/a2': windowUsage(96, 30 * 60_000),
      }),
    },
  )
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a1'])
})

for (const strategy of [
  'priority',
  'quota_aware',
  'quota_normalized',
] as const) {
  for (const full of [100, 105])
    test(`${strategy}: ${full}% never spends credits ahead of 95%`, async () => {
      const codex = new FakeAdapter((_options, account) => serveOk(account))
      const { pool } = makePool(
        { codex },
        {
          strategy,
          usage: usageFetchers({
            'codex/a1': windowUsage(full, 60_000),
            'codex/a2': windowUsage(95, 86_400_000),
          }),
        },
      )
      for (let i = 0; i < 3; i++)
        await collect(
          pool.stream({ ...OPTIONS, sessionId: SessionId('credits') }),
        )
      assert.deepEqual(codex.accounts, ['a2', 'a2', 'a2'])
    })

  test(`${strategy}: all exhausted accounts stop with an actionable quota notice`, async () => {
    const codex = new FakeAdapter(() => serveOk('would spend credits'))
    const { pool, warnings } = makePool(
      { codex },
      {
        strategy,
        usage: usageFetchers({
          'codex/a1': windowUsage(100, 60_000),
          'codex/a2': windowUsage(105, 120_000),
        }),
      },
    )
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'QUOTA')
      assert.match(
        error.message,
        /all currently usable accounts.*exhausted subscription quota/,
      )
      assert.match(error.message, /paid credits/)
      assert.match(error.message, /Settings > Subscriptions/)
      return true
    })
    assert.deepEqual(codex.accounts, [])
    assert.ok(
      warnings.some((message) =>
        message.includes('exhausted subscription quota'),
      ),
    )
  })

  test(`${strategy}: a failed forced refresh cannot re-enable an exhausted account`, async () => {
    let failFirst = false
    const codex = new FakeAdapter(() => serveOk('would spend credits'))
    const { pool, usage } = makePool(
      { codex },
      {
        strategy,
        usage: (_provider, account) => async () => {
          if (account === 'a1' && failFirst)
            throw new Error('usage endpoint offline')
          return windowUsage(100, 60_000)
        },
      },
    )
    await assert.rejects(collect(pool.stream(OPTIONS)), { code: 'QUOTA' })
    failFirst = true
    const stale = await usage.snapshotFor('codex', 'a1', true)
    assert.equal(stale.stale, true)
    assert.equal(stale.windows?.[0]?.usedPercent, 100)
    await assert.rejects(collect(pool.stream(OPTIONS)), { code: 'QUOTA' })
    assert.deepEqual(codex.accounts, [])
  })

  test(`${strategy}: sticky account loses eligibility once exhausted and returns after reset`, async () => {
    let firstUsed = 10
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool(
      { codex },
      {
        strategy,
        usage: (_provider, account) => async () =>
          windowUsage(account === 'a1' ? firstUsed : 96, 60_000),
      },
    )
    const options = { ...OPTIONS, sessionId: SessionId('sticky-reset') }
    await collect(pool.stream(options))
    firstUsed = 100
    usage.invalidate('codex', 'a1')
    await collect(pool.stream(options))
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    firstUsed = 0
    usage.invalidate('codex', 'a1')
    await collect(
      pool.stream({ ...OPTIONS, sessionId: SessionId('after-reset') }),
    )
    assert.equal(codex.accounts.at(-1), 'a1')
  })
}

test('quota_aware: near-full accounts rank by remaining quota rather than pool order', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool(
    { codex },
    {
      strategy: 'quota_aware',
      usage: usageFetchers({
        'codex/a1': windowUsage(99, 86_400_000),
        'codex/a2': windowUsage(95, 86_400_000),
      }),
    },
  )
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: fallback failure never falls through to a known exhausted account', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveOk('would spend credits')
      : serveFail(new LlmError('offline', 'TRANSPORT')),
  )
  const { pool } = makePool(
    { codex },
    {
      strategy: 'quota_aware',
      usage: usageFetchers({
        'codex/a1': windowUsage(100, 60_000),
        'codex/a2': windowUsage(95, 60_000),
      }),
    },
  )
  await assert.rejects(collect(pool.stream(OPTIONS)))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: an account without telemetry sinks behind a measured one', async () => {
  const copilot = new FakeAdapter((_options, account) => serveOk(account))
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('copilot', 'm'),
      {
        members: [
          { provider: 'copilot', account: 'a1', model: 'm' },
          { provider: 'copilot', account: 'a2', model: 'm' },
        ],
      },
    ],
  ])
  const { pool } = makePool(
    { copilot },
    {
      strategy: 'quota_aware',
      families: family,
      // a1 has no fetcher (urgency 0); a2 is measured — even 90% used wins.
      usage: usageFetchers({ 'copilot/a2': windowUsage(90, 60 * 60_000) }),
    },
  )
  await collect(pool.stream({ ...OPTIONS, provider: 'copilot' }))
  assert.deepEqual(copilot.accounts, ['a2'])
})

test('quota_aware: hysteresis holds the sticky account until the margin is beaten', async () => {
  const data: Record<string, ProviderUsage> = {
    'codex/a1': windowUsage(0, 100 * 60_000),
    'codex/a2': windowUsage(0, 10 * 60_000),
  }
  const usage = usageFetchers(data)
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, usage: tracker } = makePool(
    { codex },
    { strategy: 'quota_aware', switchMargin: 2, usage },
  )
  const options = { ...OPTIONS, sessionId: SessionId('s1') }

  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])

  data['codex/a2'] = windowUsage(0, 100 * 60_000)
  data['codex/a1'] = windowUsage(0, 60 * 60_000)
  tracker.invalidate('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')

  data['codex/a1'] = windowUsage(0, 30 * 60_000)
  tracker.invalidate('codex')
  const switched = await collect(pool.stream(options))
  assert.equal((switched[0] as { text: string }).text, 'a1')
})

test('stream: a pre-chunk quota failure cools the whole account and fails over', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(
          new LlmError('limited', 'RATE_LIMIT', {
            providerRetryAfterMs: 42_000,
          }),
        )
      : serveOk('a2'),
  )
  const { pool, health, usage, warnings } = makePool(
    { codex },
    {
      usage: (provider, account) => {
        if (provider !== 'codex' || account !== 'a1') return undefined
        return () => {
          usageCalls.push(account)
          return Promise.resolve(windowUsage(10, 60 * 60_000))
        }
      },
    },
  )
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a1', 'a2'])
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  assert.equal(health.isMemberAvailable('codex', 'a1', 'other-model'), false)
  assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
  assert.equal(
    warnings.some((message) => message.includes('trying the next member')),
    true,
  )
  await usage.quotaFor(member)
  // Selection and the attempt-level recheck share one fresh snapshot.
  assert.equal(usageCalls.length, 2)
})

test('stream: a claude quota failure cools only the failing member', async () => {
  const claude = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('lane full', 'QUOTA'))
      : serveOk('a2'),
  )
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('claude', 'claude-opus-5'),
      {
        members: [
          { provider: 'claude', account: 'a1', model: 'claude-opus-5' },
          { provider: 'claude', account: 'a2', model: 'claude-opus-5' },
        ],
      },
    ],
  ])
  const { pool, health } = makePool({ claude }, { families: family })
  await collect(
    pool.stream({ provider: 'claude', model: 'claude-opus-5', messages: [] }),
  )
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-opus-5'), false)
  assert.equal(
    health.isMemberAvailable('claude', 'a1', 'claude-sonnet-5'),
    true,
  )
})

test('stream: a transient failure does not invalidate the usage snapshot', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('boom', 'SERVER'))
      : serveOk('a2'),
  )
  const { pool, usage } = makePool(
    { codex },
    {
      usage: (provider, account) => {
        if (provider !== 'codex' || account !== 'a1') return undefined
        return () => {
          usageCalls.push(account)
          return Promise.resolve(windowUsage(10, 60 * 60_000))
        }
      },
    },
  )
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  await collect(pool.stream(OPTIONS))
  await usage.quotaFor(member)
  // A fresh snapshot is reused by selection and the attempt-level recheck.
  assert.equal(usageCalls.length, 1)
})

test('stream: quota_aware selection never re-hits a usage endpoint still cooling down from a 429 (issue #46)', async () => {
  // Every quota_aware stream() re-consults quotaFor for every usable member
  // (see select() above), so a real completion loop calls it once per
  // request. Anthropic's usage endpoint rate-limits progressively — each hit
  // inside the retry-after window pushes the next one further out — so
  // retrying it on every request permanently locks the account out.
  const usageCalls: string[] = []
  const error = new OAuthEndpointError(
    'claude usage token endpoint error (HTTP 429)',
    429,
    undefined,
    60_000,
  )
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool(
    { codex },
    {
      strategy: 'quota_aware',
      usage: (provider, account) => {
        if (provider !== 'codex' || account !== 'a1') return undefined
        return () => {
          usageCalls.push(account)
          return Promise.reject(error)
        }
      },
    },
  )
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  assert.equal(
    usageCalls.length,
    1,
    'three requests in a row must cost at most one usage-endpoint hit',
  )
})

test('stream: a caller abandoning the stream closes the member stream', async () => {
  let closed = false
  async function* longServe(): AsyncIterable<StreamChunk> {
    try {
      yield { type: 'text-delta', index: 0, text: 'a' }
      yield { type: 'text-delta', index: 0, text: 'b' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      closed = true
    }
  }
  const { pool } = makePool({ codex: new FakeAdapter(() => longServe()) })
  for await (const chunk of pool.stream(OPTIONS)) {
    void chunk
    break
  }
  assert.equal(closed, true)
})

test('stream: a post-chunk failure propagates without switching accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? servePartial(new LlmError('boom', 'SERVER'))
      : serveOk('a2'),
  )
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => error instanceof LlmError && error.code === 'SERVER',
  )
  assert.deepEqual(codex.accounts, ['a1'])
})

test('stream: request-fault failures rethrow without trying other accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('too long', 'CONTEXT_WINDOW_EXCEEDED'))
      : serveOk('a2'),
  )
  const { pool, health } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) =>
      error instanceof LlmError && error.code === 'CONTEXT_WINDOW_EXCEEDED',
  )
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(health.isAvailable(memberKey('codex', 'a1', 'm')), true)
})

test('stream: an empty completion fails over without parking the member', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('empty response', 'EMPTY_RESPONSE'))
      : serveOk('a2'),
  )
  const { pool, health } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
})

test('stream: empty completions in one session do not stall another session', async () => {
  const codex = new FakeAdapter((options, account) =>
    options.sessionId === SessionId('poison')
      ? serveFail(new LlmError('empty response', 'EMPTY_RESPONSE'))
      : serveOk(account),
  )
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream({ ...OPTIONS, sessionId: SessionId('poison') })),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'EMPTY_RESPONSE')
      assert.equal(error.failure.providerRetryAfterMs, undefined)
      return true
    },
  )
  const chunks = await collect(
    pool.stream({ ...OPTIONS, sessionId: SessionId('healthy') }),
  )
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1', 'a2', 'a1'])
})

for (const strategy of [
  'priority',
  'quota_aware',
  'quota_normalized',
] as const) {
  test(`stream: ${strategy} gives no wait when an empty member can retry at once`, async () => {
    let empties = 0
    const codex = new FakeAdapter((_options, account) => {
      if (account === 'a1')
        return serveFail(
          new LlmError('usage limit', 'RATE_LIMIT', {
            providerRetryAfterMs: 3 * 24 * 60 * 60_000,
          }),
        )
      return empties++ === 0
        ? serveFail(new LlmError('empty response', 'EMPTY_RESPONSE'))
        : serveOk(account)
    })
    const { pool, health } = makePool({ codex }, { strategy })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'EMPTY_RESPONSE')
      assert.equal(error.failure.providerRetryAfterMs, undefined)
      return true
    })
    assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
    const chunks = await collect(pool.stream(OPTIONS))
    assert.equal((chunks[0] as { text: string }).text, 'a2')
    assert.deepEqual(codex.accounts, ['a1', 'a2', 'a2'])
  })
}

test('stream: an empty first stream counts as a transient failure', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveEmpty() : serveOk('a2'),
  )
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

test('stream: pool failure reporting preserves a single member failure', async () => {
  for (const code of [
    'TRANSPORT',
    'AUTH',
    'INVALID_CREDENTIAL',
    'MISSING_CREDENTIAL',
    'SERVER',
    'TIMEOUT',
    'HTTP_402',
    'HTTP_404',
  ]) {
    const cause = new OAuthEndpointError(
      'token refresh refused',
      401,
      'invalid_grant',
    )
    const failure = subscriptionError(`member failed: ${code}`, code, {
      cause,
      status: 503,
    })
    const codex = new FakeAdapter(() => serveFail(failure))
    const families = new Map<string, PoolDefinition>([
      [
        poolKey('codex', 'm'),
        {
          members: [{ provider: 'codex', account: 'a1', model: 'm' }],
        },
      ],
    ])
    const { pool, health } = makePool({ codex }, { families })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.equal(error, failure)
      assert.equal(failure.code, code)
      assert.equal(failure.message, `member failed: ${code}`)
      assert.equal(failure.cause, cause)
      assert.equal(failure.failure.status, 503)
      return true
    })
    assert.equal(
      health.isMemberAvailable('codex', 'a1', 'm'),
      code === 'TRANSPORT',
    )
    assert.deepEqual(codex.accounts, ['a1'])
  }
})

test('stream: recovery hint revision uses scoped recovery before the member hint without replacing the error', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  for (const [code, ownHint, expected] of [
    ['SERVER', undefined, 60_000],
    ['SERVER', 10_000, 10_000],
    ['SERVER', 60_000, 60_000],
    ['SERVER', 90_000, 90_000],
    ['TRANSPORT', 10_000, 10_000],
    ['TRANSPORT', undefined, undefined],
  ] as const) {
    const cause = new Error('fixture connection failure')
    const failure = new LlmError('member failed', code, {
      status: 503,
      cause,
      ...(ownHint === undefined ? {} : { providerRetryAfterMs: ownHint }),
    })
    const originalFacts = failure.failure
    const families = new Map<string, PoolDefinition>([
      [
        poolKey('codex', 'm'),
        {
          members: [{ provider: 'codex', account: 'a1', model: 'm' }],
        },
      ],
    ])
    const { pool, health } = makePool(
      { codex: new FakeAdapter(() => serveFail(failure)) },
      { families },
    )
    // An unrelated pool's sooner recovery must not supply or replace this hint.
    health.markUnavailable(
      memberKey('codex', 'unrelated', 'other'),
      1000,
      'SERVER',
    )
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.equal(error, failure)
      assert.equal(failure.code, code)
      assert.equal(failure.message, 'member failed')
      assert.equal(failure.failure.status, 503)
      assert.equal(failure.cause, cause)
      assert.equal(failure.failure.providerRetryAfterMs, expected)
      assert.equal(Object.isFrozen(failure.failure), true)
      assert.equal(originalFacts.providerRetryAfterMs, ownHint)
      return true
    })
  }
})

test('stream: recovery hint revision uses the earliest member recovery despite a late AUTH cooldown', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  for (const earliest of [120_000, 30_000]) {
    const cause = new Error('fixture outage')
    const failure = new LlmError('provider temporarily unavailable', 'SERVER', {
      status: 503,
      cause,
      providerRetryAfterMs: 120_000,
    })
    const codex = new FakeAdapter(() => serveFail(failure))
    const families = freshAccounts()
    if (earliest === 30_000) {
      families.set(poolKey('codex', 'm'), {
        members: [
          ...families.get(poolKey('codex', 'm'))!.members,
          { provider: 'codex', account: 'a3', model: 'm' },
        ],
      })
    }
    const { pool, health } = makePool({ codex }, { families })
    health.markUnavailable(
      memberKey('codex', 'a1', 'm'),
      24 * 60 * 60_000,
      'AUTH',
    )
    if (earliest === 30_000)
      health.markUnavailable(memberKey('codex', 'a3', 'm'), 30_000, 'SERVER')
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.equal(error, failure)
      assert.equal(failure.failure.providerRetryAfterMs, earliest)
      assert.equal(failure.cause, cause)
      return true
    })
    assert.deepEqual(codex.accounts, ['a2'])
  }
})

test('stream: a single member keeps the shared safe message and gains the pool recovery hint', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  // Real shared error conversion, fake Response only: no network and no pool-local
  // sanitizer. The shared converter owns the message text, the pool owns the hint.
  const secret = 'customer-input SHORT_SECRET!'
  const token = 'sk-fixture-only-not-a-real-token'
  const body = JSON.stringify({ message: secret, access_token: token })
  let failure: LlmError | undefined
  const codex = new FakeAdapter(
    // eslint-disable-next-line require-yield -- the stream fails as soon as the error is classified
    async function* () {
      failure = await httpLlmError(
        new Response(body, { status: 503 }),
        'codex API',
      )
      throw failure
    },
  )
  const families = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'm'),
      {
        members: [{ provider: 'codex', account: 'a1', model: 'm' }],
      },
    ],
  ])
  const { pool } = makePool({ codex }, { families })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error, failure)
    assert.equal(error.code, 'SERVER')
    assert.equal(
      error.message,
      'codex API error (HTTP 503, SERVER): [provider response body omitted]',
    )
    assert.equal(error.failure.message, error.message)
    // The shared converter must not leak the body, and neither must the pass-through.
    // The marker is the contract, so a return to excerpting fails here rather than
    // passing because the fixture happens to use a recognisable token shape.
    for (const text of [error.message, error.failure.message]) {
      assert.equal(text.includes(secret), false)
      assert.equal(text.includes(token), false)
      assert.match(text, /provider response body omitted/)
    }
    assert.equal(error.failure.status, 503)
    assert.equal(error.cause, undefined)
    // A per-attempt quota recheck costs a millisecond before the hint is rebuilt.
    assert.ok(Math.abs((error.failure.providerRetryAfterMs ?? 0) - 60_000) <= 5)
    return true
  })
  assert.deepEqual(codex.accounts, ['a1'])
})

test('stream: pool failure reporting distinguishes no resolved account from a rate limit', async () => {
  const codex = new FakeAdapter(() => serveOk())
  const pool = new PoolAdapter({
    adapters: { codex },
    health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined),
    strategy: 'priority',
    switchMargin: 2,
    defaultAccount: async () => undefined,
    families: async () =>
      new Map([
        [
          poolKey('codex', 'm'),
          {
            members: [{ provider: 'codex', model: 'm' }],
          },
        ],
      ]),
    tiers: {},
    onWarn: () => {},
  })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'NO_ADAPTER')
    assert.equal(
      error.message,
      'pool "m" has no usable member: no account could be resolved',
    )
    assert.equal(error.failure.providerRetryAfterMs, undefined)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal(codex.calls, 0)
})

test('stream: pool failure reporting pins quota exhaustion on the first and cooling requests', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  for (const code of [QUOTA_EXCEEDED_CODE, 'RATE_LIMIT']) {
    const failure = subscriptionError('usage window exhausted', code, {
      providerRetryAfterMs: 42_000,
    })
    const codex = new FakeAdapter(() => serveFail(failure))
    const families = new Map<string, PoolDefinition>([
      [
        poolKey('codex', 'm'),
        {
          members: [{ provider: 'codex', account: 'a1', model: 'm' }],
        },
      ],
    ])
    const { pool, health } = makePool({ codex }, { families })
    for (let request = 0; request < 2; request += 1) {
      await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
        assert.ok(error instanceof LlmError)
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(
          error.message,
          'pool "m" exhausted: every member is unavailable or failed',
        )
        const retryAfter = error.failure.providerRetryAfterMs
        assert.equal(retryAfter, 42_000)
        assert.equal(error.cause, request === 0 ? failure : undefined)
        return true
      })
    }
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
    assert.equal(health.isMemberAvailable('codex', 'a1', 'other-model'), false)
    assert.deepEqual(codex.accounts, ['a1'])
  }
})

test('stream: pool failure reporting uses non-quota cooldown reasons without retrying members', async () => {
  for (const code of ['AUTH', 'SERVER']) {
    const codex = new FakeAdapter(() => serveOk())
    const { pool, health } = makePool({ codex })
    for (const account of ['a1', 'a2'])
      health.markUnavailable(memberKey('codex', account, 'm'), 60_000, code)
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, code)
      assert.match(error.message, /2 members are cooling down/)
      assert.ok(error.message.includes(code))
      assert.ok(error.failure.providerRetryAfterMs !== undefined)
      return true
    })
    assert.equal(codex.calls, 0)
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  }
})

test('stream: terminal exhaustion is warned once, naming the pool model and the thrown error', async () => {
  // Per-member failovers already warn; the exhaustion that ENDS the failover
  // must reach dsh.log too, carrying the same code/message the caller sees.
  const failure = new LlmError('socket hang up', 'TRANSPORT')
  const codex = new FakeAdapter(() => serveFail(failure))
  const single = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'm'),
      { members: [{ provider: 'codex', account: 'a1', model: 'm' }] },
    ],
  ])
  const { pool, warnings } = makePool({ codex }, { families: single })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'TRANSPORT')
    assert.equal(error.message, 'socket hang up')
    return true
  })
  const exhaustion = warnings.filter((message) => message.includes('exhausted'))
  assert.equal(exhaustion.length, 1, 'exactly one terminal-exhaustion line')
  assert.match(
    exhaustion[0]!,
    /^pool "m": exhausted \(TRANSPORT: socket hang up\)$/,
  )
})

test('stream: exhaustion from cooling members is warned with the thrown error', async () => {
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health, warnings } = makePool({ codex })
  for (const account of ['a1', 'a2'])
    health.markUnavailable(memberKey('codex', account, 'm'), 60_000, 'SERVER')
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'SERVER')
    assert.match(error.message, /2 members are cooling down/)
    return true
  })
  assert.equal(codex.calls, 0)
  const exhaustion = warnings.filter((message) => message.includes('exhausted'))
  assert.equal(exhaustion.length, 1, 'exactly one terminal-exhaustion line')
  assert.ok(
    exhaustion[0]!.startsWith(
      'pool "m": exhausted (SERVER: pool "m" unavailable:',
    ),
  )
})

test('stream: pool failure reporting summarizes distinct failures and retains every cause', async () => {
  for (const codes of [
    ['AUTH', 'SERVER', 'RATE_LIMIT'],
    ['RATE_LIMIT', 'SERVER', 'AUTH'],
  ]) {
    const failures = codes.map((code) =>
      subscriptionError(`provider failure: ${code}`, code),
    )
    const codex = new FakeAdapter((_options, account) =>
      serveFail(failures[Number(account)]),
    )
    const families = new Map<string, PoolDefinition>([
      [
        poolKey('codex', 'm'),
        {
          members: failures.map((_error, index) => ({
            provider: 'codex',
            account: String(index),
            model: 'm',
          })),
        },
      ],
    ])
    const { pool } = makePool({ codex }, { families })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(
        error.code,
        codes.filter((code) => code !== 'RATE_LIMIT').at(-1),
      )
      assert.match(error.message, /3 members failed/)
      assert.match(error.message, /AUTH: authentication failed/)
      assert.match(error.message, /SERVER: provider server failed/)
      assert.match(error.message, /RATE_LIMIT: provider rate limit reached/)
      assert.ok(error.cause instanceof AggregateError)
      assert.deepEqual(error.cause.errors, failures)
      return true
    })
    assert.deepEqual(codex.accounts, ['0', '1', '2'])
  }
})

test('stream: pool failure reporting bounds summaries without copying payloads or nested credentials', async () => {
  const secret = 'fixture-secret-not-for-display'
  const failures = Array.from(
    { length: 20 },
    (_value, index) =>
      new LlmError(
        `provider payload ${secret} ${'x'.repeat(10_000)}`,
        index % 2 === 0 ? 'AUTH' : 'SERVER',
        { cause: new OAuthEndpointError(`access_token=${secret}`, 401) },
      ),
  )
  const codex = new FakeAdapter((_options, account) =>
    serveFail(failures[Number(account)]),
  )
  const families = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'm'),
      {
        members: failures.map((_error, index) => ({
          provider: 'codex',
          account: String(index),
          model: 'm',
        })),
      },
    ],
  ])
  const { pool } = makePool({ codex }, { families })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.match(error.message, /20 members failed/)
    assert.match(error.message, /15 more/)
    assert.ok(error.message.length < 500)
    assert.equal(error.message.includes(secret), false)
    assert.equal(error.message.includes('provider payload'), false)
    assert.ok(error.cause instanceof AggregateError)
    assert.deepEqual(error.cause.errors, failures)
    return true
  })
})

test('stream: mixed cooldowns do not turn a fresh quota failure into pure rate-limit exhaustion', async () => {
  const failure = new LlmError('window full', 'RATE_LIMIT', {
    providerRetryAfterMs: 42_000,
  })
  const codex = new FakeAdapter(() => serveFail(failure))
  const { pool, health } = makePool({ codex })
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'AUTH')
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /1 member failed/)
    assert.match(error.message, /AUTH: authentication failed/)
    assert.match(error.message, /RATE_LIMIT: provider rate limit reached/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.deepEqual(codex.accounts, ['a2'])
})

test('Codex stream overload preserves retry seconds through pool exhaustion', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { ResponsesStreamTranslator } =
    await import('../src/translate/responses.js')
  const codex = new FakeAdapter(
    // eslint-disable-next-line require-yield -- the Responses failure throws before any chunk
    async function* () {
      new ResponsesStreamTranslator().push({
        type: 'response.failed',
        response: {
          error: {
            code: 'server_is_overloaded',
            message: 'busy',
            headers: { 'retry-after-ms': null, 'retry-after': '120' },
          },
        },
      })
    },
  )
  const { pool } = makePool({ codex })
  for (const expected of [120000, 30000]) {
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'SERVER')
      assert.equal(error.failure.providerRetryAfterMs, expected)
      return true
    })
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    t.mock.timers.tick(90000)
  }
})

test('stream: an exhausted pool throws RATE_LIMIT with the earliest recovery hint', async (t) => {
  t.mock.method(Date, 'now', () => 1000)
  const failures = [
    new LlmError('first window full', 'RATE_LIMIT', {
      providerRetryAfterMs: 42_000,
    }),
    new LlmError('second window full', 'RATE_LIMIT', {
      providerRetryAfterMs: 90_000,
    }),
  ]
  const codex = new FakeAdapter((_options, account) =>
    serveFail(failures[account === 'a1' ? 0 : 1]),
  )
  const { pool } = makePool({ codex })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(
      error.message,
      'pool "m" exhausted: every member is unavailable or failed',
    )
    assert.ok(error.cause instanceof AggregateError)
    assert.deepEqual(error.cause.errors, failures)
    assert.match(error.cause.message, /2 pool members failed/)
    const retryAfter = error.failure.providerRetryAfterMs
    assert.equal(retryAfter, 42_000)
    return true
  })
})

test('resolveModel uses the pool display name', async () => {
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'm'),
      {
        members: [
          { provider: 'codex', account: 'a1', model: 'm' },
          { provider: 'codex', account: 'a2', model: 'm' },
        ],
        name: 'GPT-5.4',
        description: 'Latest frontier model.',
      },
    ],
  ])
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()) },
    { families: family },
  )
  const resolved = await pool.resolveModel('codex', 'm')
  assert.equal(resolved.name, 'GPT-5.4')
  assert.equal(resolved.description, 'Latest frontier model.')
})

test('resolveModel intersects member capabilities conservatively', async () => {
  const first = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 200_000 },
    defaultMaxTokens: 128_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    },
    inputModalities: ['text', 'image'],
  })
  const second = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 100_000 },
    defaultMaxTokens: 64_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('medium'),
    },
    inputModalities: ['text'],
  })
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'smart'),
      {
        members: [
          { provider: 'codex', account: 'a1', model: 'big' },
          { provider: 'claude', account: 'a1', model: 'small' },
        ],
        extra: true,
      },
    ],
  ])
  const { pool } = makePool(
    { codex: first, claude: second },
    { families: family },
  )
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(resolved.defaultMaxTokens, 64_000)
  assert.deepEqual(
    resolved.reasoning?.efforts.map((effort) => effort.id),
    ['medium', 'high'],
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
  assert.deepEqual(resolved.inputModalities, ['text'])
})

/** A member whose resolveModel always fails (misconfigured id, logged out). */
class FailingResolveAdapter extends FakeAdapter {
  constructor() {
    super(() => serveOk())
  }

  override resolveOwnModel(): Promise<LlmResolvedModelInfo> {
    return Promise.reject(new LlmError('logged out', 'AUTH'))
  }
}

test('resolveModel skips a member that fails to resolve and warns once', async () => {
  const ok = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 200_000 },
  })
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'smart'),
      {
        members: [
          { provider: 'codex', account: 'a1', model: 'm' },
          { provider: 'claude', account: 'a1', model: 'm' },
        ],
      },
    ],
  ])
  const { pool, warnings } = makePool(
    { codex: ok, claude: new FailingResolveAdapter() },
    { families: family },
  )
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 200_000)
  await pool.resolveModel('codex', 'smart')
  assert.equal(
    warnings.filter((message) => message.includes('failed to resolve')).length,
    1,
  )
})

test('resolveModel throws NO_ADAPTER only when every member fails to resolve', async () => {
  const { pool } = makePool({
    codex: new FailingResolveAdapter(),
  })
  await assert.rejects(
    pool.resolveModel('codex', 'm'),
    (error: unknown) =>
      error instanceof LlmError && error.code === 'NO_ADAPTER',
  )
})

test('resolveModel reports unknown modalities when members share none', async () => {
  const family = new Map<string, PoolDefinition>([
    [
      poolKey('codex', 'smart'),
      {
        members: [
          { provider: 'codex', account: 'a1', model: 'vision' },
          { provider: 'claude', account: 'a1', model: 'text' },
        ],
      },
    ],
  ])
  const { pool } = makePool(
    {
      codex: new FakeAdapter(() => serveOk(), { inputModalities: ['image'] }),
      claude: new FakeAdapter(() => serveOk(), { inputModalities: ['text'] }),
    },
    { families: family },
  )
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.inputModalities, undefined)
})

test('resolveModel: a pool id equal to the catalog wire id cannot recurse', async () => {
  const codex = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 100_000 },
  })
  const { pool } = makePool({ codex })
  const resolved = await pool.resolveModel('codex', 'm')
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(
    codex.directResolves,
    0,
    'member resolution went through resolveOwnModel',
  )
})

function singleFamily(): Map<string, PoolDefinition> {
  return new Map([
    [
      poolKey('codex', 'm'),
      { members: [{ provider: 'codex', account: 'a1', model: 'm' }] },
    ],
  ])
}

test('select: fresh usage releases a contradicted long account park and rejoins failover', async () => {
  const codex = new FakeAdapter(async function* (_options, account) {
    if (account === 'a2')
      yield* serveFail(new LlmError('secondary unavailable', 'TRANSPORT'))
    else yield* serveOk(account)
  })
  const { pool, health, warnings } = makePool(
    { codex },
    {
      usage: usageFetchers({
        'codex/a1': windowUsage(30, 4 * 24 * 60 * 60_000),
        'codex/a2': windowUsage(80, 4 * 24 * 60 * 60_000),
      }),
    },
  )
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  const chunks = await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2', 'a1'])
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
  assert.ok(
    warnings.some(
      (message) => message.includes('released') && message.includes('a1'),
    ),
  )
})

test('select: corroborated exhaustion, auth and mixed blockers stay in force', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  for (const reason of ['RATE_LIMIT', 'AUTH'] as const) {
    const { pool, health } = makePool(
      { codex },
      {
        usage: usageFetchers({
          'codex/a1': windowUsage(
            reason === 'RATE_LIMIT' ? 100 : 0,
            4 * 24 * 60 * 60_000,
          ),
          'codex/a2': windowUsage(10, 4 * 24 * 60 * 60_000),
        }),
      },
    )
    health.markUnavailable(
      accountKey('codex', 'a1'),
      MAX_QUOTA_COOLDOWN_MS,
      reason,
      Date.now(),
      {
        retryAfterMs: 41 * 3_600_000,
      },
    )
    const chunks = await collect(pool.stream(OPTIONS))
    assert.equal((chunks[0] as { text: string }).text, 'a2')
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  }
  const { pool, health } = makePool({ codex })
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'SERVER')
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(
    health
      .unavailableReasons(
        new Set([accountKey('codex', 'a1'), memberKey('codex', 'a1', 'm')]),
      )
      .sort(),
    ['RATE_LIMIT', 'SERVER'],
  )
})

test('select: a short burst and missing fresh evidence cannot lift a long park', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  for (const scenario of ['short', 'unsupported'] as const) {
    const { pool, health } = makePool(
      { codex },
      {
        families: singleFamily(),
        ...(scenario === 'unsupported'
          ? { usage: () => async () => ({ supported: false }) }
          : {}),
      },
    )
    health.markUnavailable(
      accountKey('codex', 'a1'),
      scenario === 'short' ? 90_000 : MAX_QUOTA_COOLDOWN_MS,
      'RATE_LIMIT',
      Date.now(),
      scenario === 'short'
        ? {}
        : {
            retryAfterMs: 41 * 3_600_000,
          },
    )
    await assert.rejects(collect(pool.stream(OPTIONS)))
    assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
    assert.equal(codex.accounts.length, 0)
  }
})

test('select: reconciliation cannot erase a newer auth block installed during lookup', async () => {
  let started!: () => void
  const lookupStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool(
    { codex },
    {
      usage: () => () => {
        started()
        return gate.then(() => windowUsage(30, 4 * 24 * 60 * 60_000))
      },
    },
  )
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  const streaming = collect(pool.stream(OPTIONS))
  await lookupStarted
  health.markUnavailable(accountKey('codex', 'a1'), 24 * 60 * 60_000, 'AUTH')
  release()
  const chunks = await streaming
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.equal(health.coolingRecord(accountKey('codex', 'a1'))?.reason, 'AUTH')
})

test('select: concurrent reconciliations of one record both complete without NO_ADAPTER', async () => {
  let started!: () => void
  const lookupStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool(
    { codex },
    {
      families: singleFamily(),
      usage: () => () => {
        started()
        return gate.then(() => windowUsage(30, 4 * 24 * 60 * 60_000))
      },
    },
  )
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  const first = collect(pool.stream(OPTIONS))
  const second = collect(pool.stream(OPTIONS))
  await lookupStarted
  release()
  await Promise.all([first, second])
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
  assert.deepEqual(codex.accounts, ['a1', 'a1'])
})

test('stream: a 41h quota hint survives the capped internal re-probe', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 })
  const resetMs = 41 * 3_600_000
  const codex = new FakeAdapter(() =>
    serveFail(
      new LlmError('limited', 'RATE_LIMIT', {
        providerRetryAfterMs: resetMs,
      }),
    ),
  )
  const { pool } = makePool(
    { codex },
    {
      families: singleFamily(),
      usage: () => async () => {
        throw new Error('usage endpoint unavailable')
      },
    },
  )
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      assert.equal(error.failure.providerRetryAfterMs, resetMs)
      return true
    })
    t.mock.timers.tick(MAX_QUOTA_COOLDOWN_MS)
  }
  assert.deepEqual(codex.accounts, ['a1', 'a1'])
})

test('stream: recovery takes the latest member blocker before the earliest pool recovery', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  const now = Date.now()
  health.markUnavailable(
    accountKey('codex', 'a1'),
    41 * 3_600_000,
    'RATE_LIMIT',
    now,
  )
  health.markUnavailable(
    memberKey('codex', 'a1', 'm'),
    2 * MAX_QUOTA_COOLDOWN_MS,
    'SERVER',
    now,
  )
  health.markUnavailable(accountKey('codex', 'a2'), 60_000, 'RATE_LIMIT', now)
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.ok(Math.abs((error.failure.providerRetryAfterMs ?? 0) - 60_000) <= 5)
    return true
  })
  assert.equal(codex.calls, 0)
})

test('select: fresh evidence of 100% exhaustion stops all attempts even with displayed credits', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool(
    { codex },
    {
      usage: usageFetchers({
        codex: {
          ...windowUsage(100, 4 * 24 * 60 * 60_000),
          credits: [{ text: '100', kind: 'balance' }],
        },
      }),
    },
  )
  for (const account of ['a1', 'a2']) {
    // The fork deliberately has no paid-spillover route; credits do not weaken this guard.
    health.markUnavailable(
      accountKey('codex', account),
      MAX_QUOTA_COOLDOWN_MS,
      'RATE_LIMIT',
      Date.now(),
      {
        retryAfterMs: 41 * 3_600_000,
      },
    )
  }
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, QUOTA_EXCEEDED_CODE)
    return true
  })
  assert.equal(codex.calls, 0)
})

for (const code of ['RATE_LIMIT', 'AUTH', 'TRANSPORT'] as const) {
  test(`stream: an account-level ${code} blocks the next same-account model before its request`, async () => {
    const attempts: string[] = []
    const codex = new FakeAdapter((options, account) => {
      attempts.push(`${account}/${options.model}`)
      if (options.model === 'first') {
        return serveFail(
          new LlmError('first model rejected', code, {
            providerRetryAfterMs: 41 * 3_600_000,
          }),
        )
      }
      return serveOk(account)
    })
    const { pool } = makePool(
      { codex },
      {
        tiers: {
          tier: [
            { provider: 'codex', account: 'a', model: 'first' },
            { provider: 'codex', account: 'a', model: 'second' },
            { provider: 'codex', account: 'b', model: 'm' },
          ],
        },
      },
    )
    await collect(pool.stream({ ...OPTIONS, model: 'tier' }))
    assert.deepEqual(
      attempts,
      code === 'TRANSPORT' ? ['a/first', 'a/second'] : ['a/first', 'b/m'],
    )
  })
}

test('stream: an account that becomes exhausted after release is filtered before calling', async () => {
  let usageCalls = 0
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health, usage } = makePool(
    { codex },
    {
      families: singleFamily(),
      usage: () => async () =>
        windowUsage(usageCalls++ === 0 ? 30 : 100, 4 * 24 * 60 * 60_000),
    },
  )
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  await usage.quotaFor({ provider: 'codex', account: 'a1', model: 'm' }, false)
  usage.invalidate('codex', 'a1')
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, QUOTA_EXCEEDED_CODE)
    return true
  })
  assert.equal(codex.calls, 0)
})

test('stream: the next candidate becoming 100 after the first failure is not called', async () => {
  let b = 20
  let invalidate = (): void => {}
  const codex = new FakeAdapter((_options, account) => {
    if (account === 'a1') {
      b = 100
      invalidate()
      return serveFail(new LlmError('first failed', 'TRANSPORT'))
    }
    return serveOk(account)
  })
  const { pool, usage } = makePool(
    { codex },
    {
      usage: (_provider, account) => async () =>
        windowUsage(account === 'a2' ? b : 30, 4 * 24 * 60 * 60_000),
    },
  )
  invalidate = () => usage.invalidate('codex', 'a2')
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'TRANSPORT')
    return true
  })
  assert.deepEqual(codex.accounts, ['a1'])
})

test('stream: a released account becoming 100 during a slow sibling lookup is never called', async () => {
  let a = 30
  let started!: () => void
  const lookupStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const hooks = { invalidate: (): void => {} }
  const codex = new FakeAdapter((_options, account) => {
    if (account === 'a2')
      return serveFail(new LlmError('sibling failed', 'TRANSPORT'))
    return serveOk(account)
  })
  const { pool, health, usage } = makePool(
    { codex },
    {
      usage: (_provider, account) => async () => {
        if (account === 'a1') return windowUsage(a, 4 * 24 * 60 * 60_000)
        started()
        await gate
        return windowUsage(20, 4 * 24 * 60 * 60_000)
      },
    },
  )
  hooks.invalidate = () => usage.invalidate('codex', 'a1')
  health.markUnavailable(
    accountKey('codex', 'a1'),
    MAX_QUOTA_COOLDOWN_MS,
    'RATE_LIMIT',
    Date.now(),
    {
      retryAfterMs: 41 * 3_600_000,
    },
  )
  const response = collect(pool.stream(OPTIONS))
  await lookupStarted
  a = 100
  hooks.invalidate()
  release()
  await assert.rejects(response, (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'TRANSPORT')
    return true
  })
  assert.deepEqual(codex.accounts, ['a2'])
})

for (const lag of [false, true]) {
  test(`stream: an SWR candidate cannot use a stale 15% snapshot after it becomes 100 (slow sibling=${lag})`, async () => {
    const a = 15
    let started!: () => void
    const lookupStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool(
      { codex },
      {
        usageTtlMs: 10,
        usage: (_provider, account) => async () => {
          if (account === 'a') return windowUsage(a, 4 * 24 * 60 * 60_000)
          if (lag) {
            started()
            await gate
          }
          return windowUsage(100, 4 * 24 * 60 * 60_000)
        },
      },
    )
    await usage.snapshotFor('codex', 'a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const response = collect(pool.stream(OPTIONS))
    if (lag) {
      await lookupStarted
      release()
    }
    await assert.rejects(response, (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, QUOTA_EXCEEDED_CODE)
      return true
    })
    assert.equal(codex.calls, 0)
  })
}
