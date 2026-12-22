/** Exercise the real plugin: Claude Speed RPC choices reach the request wire. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'
import { accountModelId } from '../src/providers/account-preferences.js'
import { saveAccountSession } from '../src/auth/store.js'
import * as plugin from '../src/index.js'
import { createFakeConnection } from './fake-connection.js'

const MODEL = 'claude-opus-5-5'
const SNAPSHOT = 'claude-opus-5-5-20260901'
const SONNET = 'claude-sonnet-5-5'
const HISTORY: Message[] = [
  {
    id: MessageId('u0'),
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user' },
  },
]
const SUCCESS = [
  {
    type: 'message_start',
    message: { usage: { input_tokens: 3, output_tokens: 1 } },
  },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('')

test('Claude Speed RPC covers persistence, subagents, accounts, and cooldown clears', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-speed-rpc-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const requests: { body: Record<string, unknown>; account: string }[] = []
  const refusals = new Map<string, (() => Response)[]>()
  t.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('https://api.anthropic.com/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: MODEL, display_name: 'Claude Opus 5.5' },
              { id: SNAPSHOT, display_name: 'Claude Opus 5.5 snapshot' },
              { id: SONNET, display_name: 'Claude Sonnet 5.5' },
            ],
          }),
        )
      }
      if (url.startsWith('https://api.anthropic.com/v1/messages')) {
        const headers = new Headers(init?.headers)
        const authorization = headers.get('authorization')
        const account =
          ['a', 'b'].find(
            (key) => authorization === `Bearer synthetic-${key}`,
          ) ?? 'unknown'
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        requests.push({ body, account })
        const next =
          body.speed === 'fast' ? refusals.get(account)?.shift() : undefined
        return next ? next() : new Response(SUCCESS)
      }
      if (url.includes('registry.npmjs.org')) {
        return new Response(JSON.stringify({ version: '2.1.999' }))
      }
      if (url.includes('/codex/models')) {
        return new Response(JSON.stringify({ models: [] }))
      }
      throw new Error(`Unexpected outbound request: ${url}`)
    },
  )
  let runtime: { dispose(): unknown } | undefined
  try {
    for (const account of ['a', 'b'])
      await saveAccountSession('claude', account, {
        accessToken: `synthetic-${account}`,
        refreshToken: 'synthetic-refresh',
        expiresAt: Date.now() + 86_400_000,
        scopes: 'scope',
      })
    const ctx = new Context()
    const agents = new AgentRegistry(ctx)
    const adapters = new Map<string, AccountAwareAdapter>()
    ctx.provide('llm', {
      registerAdapter: (routes: string[], adapter: AccountAwareAdapter) => {
        for (const route of routes) adapters.set(route, adapter)
        return Object.assign(() => {}, { replace: () => {} })
      },
    })
    const connection = createFakeConnection()
    ctx.provide('connection', connection.connection)
    runtime = ctx.plugin(plugin, {
      providers: ['claude', 'codex'],
      codexClientVersion: '0.100.0',
      pool: { enabled: false },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const call = (endpoint: string, payload: unknown) =>
      connection.handler(endpoint, payload, new AbortController().signal)
    const register = (id: string) => {
      const agent = {
        id,
        ctx,
        options: { provider: 'claude' },
        session: {
          id,
          header: { id, origin: 'subagent', parentSession: 'main' },
        },
      } as unknown as Agent
      ;(agents.enter as unknown as (agent: Agent) => void).call(agents, agent)
    }
    for (const id of ['child', 'nested', 'restored']) register(id)
    const stream = async (model: string, sessionId = 'main') => {
      for await (const chunk of adapters.get('claude')!.stream({
        provider: 'claude',
        model,
        messages: HISTORY,
        sessionId: sessionId as NonNullable<GenerateOptions['sessionId']>,
      }))
        void chunk
      return requests.at(-1)!.body.speed
    }
    const setSpeed = async (
      sessionId: string,
      model: string | undefined,
      tier: 'standard' | 'fast',
    ) => {
      assert.equal(
        (await call('setSpeed', { sessionId, model, tier })).ok,
        true,
      )
    }
    const tier = async (sessionId: string, model: string) =>
      (await call('speed', { sessionId, model })) as {
        value: { tier: string; fastModels: string[] }
      }

    const initial = await tier('main', MODEL)
    assert.deepEqual(initial, {
      ok: true,
      value: { tier: 'standard', fastModels: [MODEL, SNAPSHOT] },
    })
    assert.equal(await stream(MODEL), undefined)
    await setSpeed('main', MODEL, 'fast')
    assert.equal(await stream(MODEL), 'fast')
    assert.equal((await tier('fresh', MODEL)).value.tier, 'fast')

    // Even a manually planted same-named Codex default cannot affect Claude.
    assert.equal(
      (
        await call('setProviderSettings', {
          provider: 'codex',
          settings: { subagentSpeeds: { [MODEL]: 'fast' } },
        })
      ).ok,
      true,
    )
    for (const child of ['child', 'nested', 'restored']) {
      assert.equal((await tier(child, MODEL)).value.tier, 'standard')
      assert.equal(await stream(MODEL, child), undefined)
    }
    await setSpeed('child', MODEL, 'fast')
    assert.equal((await tier('child', MODEL)).value.tier, 'fast')
    assert.equal(await stream(MODEL, 'child'), 'fast')

    // Independent account entries share the underlying model choice, not an account cooldown.
    assert.equal(
      (
        await call('setProviderSettings', {
          provider: 'claude',
          settings: {
            accounts: {
              a: { independentEntry: true },
              b: { independentEntry: true },
            },
          },
        })
      ).ok,
      true,
    )
    const aModel = accountModelId('a', MODEL)
    const bModel = accountModelId('b', MODEL)
    const listed = await tier('fresh', aModel)
    assert.equal(listed.value.tier, 'fast')
    assert.deepEqual(listed.value.fastModels, [
      MODEL,
      SNAPSHOT,
      aModel,
      accountModelId('a', SNAPSHOT),
      bModel,
      accountModelId('b', SNAPSHOT),
    ])
    assert.equal(await stream(aModel, 'fresh'), 'fast')
    assert.equal(requests.at(-1)!.account, 'a')
    assert.equal(await stream(bModel, 'fresh'), 'fast')
    assert.equal(requests.at(-1)!.account, 'b')
    await setSpeed('main', SNAPSHOT, 'fast')
    assert.equal(await stream(SNAPSHOT), 'fast')
    await setSpeed('main', undefined, 'fast')
    assert.equal(await stream(SONNET), undefined)
    await setSpeed('main', MODEL, 'standard')
    assert.equal(await stream(MODEL), undefined)

    // A refusal cools the default account; an explicit Fast RPC clears it.
    await setSpeed('main', MODEL, 'fast')
    refusals.set('a', [
      () =>
        new Response(
          JSON.stringify({ error: { message: 'Fast mode: credits_required' } }),
          { status: 402 },
        ),
    ])
    let before = requests.length
    assert.equal(await stream(MODEL), undefined)
    assert.equal(requests.length, before + 2)
    assert.equal(requests.at(-2)!.body.speed, 'fast')
    assert.equal(requests.at(-1)!.body.speed, undefined)
    before = requests.length
    assert.equal(await stream(MODEL), undefined)
    assert.equal(requests.length, before + 1)
    await setSpeed('main', MODEL, 'fast')
    assert.equal(await stream(MODEL), 'fast')

    // Clearing account A must not clear account B's independent-entry cooldown.
    for (const account of ['a', 'b'])
      refusals.set(account, [
        () =>
          new Response(
            JSON.stringify({
              error: { message: 'Fast mode: credits_required' },
            }),
            { status: 402 },
          ),
      ])
    await stream(aModel, 'fresh')
    await stream(bModel, 'fresh')
    await setSpeed('fresh', aModel, 'fast')
    let start = requests.length
    assert.equal(await stream(aModel, 'fresh'), 'fast')
    assert.equal(requests.length, start + 1)
    start = requests.length
    assert.equal(await stream(bModel, 'fresh'), undefined)
    assert.equal(requests.length, start + 1)
    assert.equal(requests.at(-1)!.account, 'b')

    // A pure catalog refresh must not clear B's cooldown (PR #87 regression).
    assert.equal(
      (await call('providerSettings', { provider: 'claude', force: true })).ok,
      true,
    )
    start = requests.length
    assert.equal(await stream(bModel, 'fresh'), undefined)
    assert.equal(requests.length, start + 1)

    // Cool A too, then log out only B. Restoring B's fixture session after the
    // real logout lets the next request prove that its cooldown was cleared.
    refusals.set('a', [
      () =>
        new Response(
          JSON.stringify({ error: { message: 'Fast mode: credits_required' } }),
          { status: 402 },
        ),
    ])
    await stream(aModel, 'fresh')
    assert.equal(
      (await call('logout', { provider: 'claude', account: 'b' })).ok,
      true,
    )
    await saveAccountSession('claude', 'b', {
      accessToken: 'synthetic-b',
      refreshToken: 'synthetic-refresh',
      expiresAt: Date.now() + 86_400_000,
      scopes: 'scope',
    })
    start = requests.length
    assert.equal(await stream(bModel, 'fresh'), 'fast')
    assert.equal(requests.length, start + 1)
    assert.equal(requests.at(-1)!.account, 'b')
    // B's auth transition must not clear A's independent cooldown.
    start = requests.length
    assert.equal(await stream(aModel, 'fresh'), undefined)
    assert.equal(requests.length, start + 1)
    assert.equal(requests.at(-1)!.account, 'a')
  } finally {
    await runtime?.dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
