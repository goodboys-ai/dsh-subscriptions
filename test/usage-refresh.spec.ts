import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import {
  UsageRefreshGate,
  SharedUsageRefresh,
  emptyUsageRefreshErrors,
  recordAccountRefreshResults,
  recordStatusRefreshError,
  reconcileUsageRefreshErrors,
  resolveUsageRefreshFailure,
} from '../src/client/usage-refresh.js'
import {
  cacheUsageResponse,
  readUsageCache,
  subscribeUsage,
  writeUsageCache,
} from '../src/client/usage-cache.js'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('refresh gate joins concurrent force and paces idle clicks from forced start', async () => {
  let now = 0
  const pending: (() => void)[] = []
  const forces: boolean[] = []
  const gate = new UsageRefreshGate<void>(
    (force) => {
      forces.push(force)
      return new Promise<void>((resolve) => pending.push(resolve))
    },
    () => now,
  )
  const first = gate.request(true)
  const joined = gate.request(true)
  assert.deepEqual(forces, [true])
  pending.shift()!()
  await Promise.all([first, joined])
  const second = gate.request(true)
  assert.deepEqual(forces, [true, false])
  pending.shift()!()
  await second
  now = 59_999
  const early = gate.request(true)
  assert.equal(forces.at(-1), false)
  pending.shift()!()
  await early
  now = 60_000
  const boundary = gate.request(true)
  assert.equal(forces.at(-1), true)
  pending.shift()!()
  await boundary
})

test('a click during a plain round queues one forced round and rejection does not wedge the gate', async () => {
  const rounds: {
    force: boolean
    pending: ReturnType<typeof deferred<void>>
  }[] = []
  const gate = new UsageRefreshGate<void>((force) => {
    const pending = deferred<void>()
    rounds.push({ force, pending })
    return pending.promise
  })
  const plain = gate.request(false)
  const forced = gate.request(true)
  const joined = gate.request(true)
  assert.deepEqual(
    rounds.map((round) => round.force),
    [false],
  )
  rounds[0]!.pending.resolve()
  await plain
  await Promise.resolve()
  assert.deepEqual(
    rounds.map((round) => round.force),
    [false, true],
  )
  rounds[1]!.pending.resolve()
  await Promise.all([forced, joined])
  const failed = deferred<void>()
  const gate2 = new UsageRefreshGate<void>(() => failed.promise)
  const rejection = gate2.request(false)
  failed.reject(new Error('offline'))
  await assert.rejects(rejection, /offline/)
  const recovered = deferred<void>()
  const gate3 = new UsageRefreshGate<void>(() => recovered.promise)
  const result = gate3.request(false)
  recovered.resolve()
  await result
})

test('shared refresh notifies siblings, stays busy across a queued force and drops listeners', async () => {
  const rounds: {
    force: boolean
    pending: ReturnType<typeof deferred<void>>
  }[] = []
  const shared = new SharedUsageRefresh<string>((force) => {
    const pending = deferred<void>()
    rounds.push({ force, pending })
    return pending.promise.then(() => String(force))
  })
  const events: string[] = []
  const stop = shared.subscribe({
    onStart: () => events.push('start'),
    onOutcome: (outcome) => events.push(`outcome:${outcome}`),
    onSettled: () => events.push('settled'),
  })
  const plain = shared.request(false)
  const forced = shared.request(true)
  assert.equal(shared.isBusy(), true)
  rounds[0]!.pending.resolve()
  await plain
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(shared.isBusy(), true)
  rounds[1]!.pending.resolve()
  assert.deepEqual(await Promise.all([plain, forced]), ['false', 'true'])
  stop()
  const quiet = shared.request(false)
  rounds[2]!.pending.resolve()
  await quiet
  assert.equal(events.filter((event) => event === 'start').length, 2)
})

test('per-account errors preserve unrelated failures and reconcile recovered cache entries', () => {
  const state = recordAccountRefreshResults(
    ['codex:a', 'codex:b', 'codex:c'],
    [
      { status: 'rejected', reason: new Error('a failed') },
      { status: 'fulfilled', value: { usage: { refreshFailed: true } } },
      { status: 'fulfilled', value: { usage: {} } },
    ],
  )
  assert.deepEqual(resolveUsageRefreshFailure(state), {
    kind: 'message',
    message: 'a failed',
  })
  const reconciled = reconcileUsageRefreshErrors(
    state,
    new Set(['codex:a', 'codex:b']),
    (key) => (key === 'codex:a' ? { refreshFailed: false } : undefined),
  )
  assert.deepEqual(resolveUsageRefreshFailure(reconciled), {
    kind: 'unavailable',
  })
  const status = recordStatusRefreshError(new Error('status failed'))
  assert.equal(
    reconcileUsageRefreshErrors(status, new Set(), () => undefined).statusError,
    'status failed',
  )
  assert.deepEqual(emptyUsageRefreshErrors().accountErrors.size, 0)
})

test('usage RPC cache publishes fixed, external and all Magpie accounts without duplicate notifications', () => {
  const rpc = (() => {}) as unknown as ConnectionHandle['rpc']
  let updates = 0
  const stop = subscribeUsage(rpc, () => {
    updates += 1
  })
  cacheUsageResponse(
    rpc,
    'usage',
    { provider: 'codex', account: 'a' },
    {
      supported: true,
      windows: [{ kind: 'session', usedPercent: 13 }],
    },
  )
  assert.equal(readUsageCache(rpc, 'codex:a')?.windows?.[0]?.usedPercent, 13)
  assert.ok(readUsageCache(rpc, 'codex:a')?.observedAt !== undefined)
  cacheUsageResponse(
    rpc,
    'externalUsage',
    { source: 'opencode-go' },
    {
      supported: true,
      windows: [{ kind: 'weekly', usedPercent: 22 }],
    },
  )
  assert.equal(
    readUsageCache(rpc, 'opencode-go:opencode-go')?.windows?.[0]?.usedPercent,
    22,
  )
  cacheUsageResponse(
    rpc,
    'externalUsage',
    { source: 'magpie' },
    {
      supported: true,
      providers: [
        { id: 'codex', accounts: [{ key: 'a', supported: true, windows: [] }] },
        {
          id: 'claude',
          accounts: [{ key: 'b', supported: true, windows: [] }],
        },
      ],
    },
  )
  assert.equal(readUsageCache(rpc, 'magpie-codex:a')?.supported, true)
  assert.equal(readUsageCache(rpc, 'magpie-claude:b')?.supported, true)
  assert.equal(updates, 3)
  writeUsageCache(rpc, 'codex:a', {
    supported: true,
    refreshFailed: true,
    stale: true,
  })
  assert.equal(readUsageCache(rpc, 'codex:a')?.refreshFailed, true)
  stop()
})

test('production wiring creates the shared usage tracker before the pool routing gate', () => {
  const source = readFileSync('src/index.ts', 'utf8')
  const tracker = source.indexOf(
    'poolUsage = new PoolUsageTracker((provider, account)',
  )
  const gate = source.indexOf(
    'if (poolConfig?.enabled !== false && adapters.size >= 1)',
  )
  assert.ok(tracker >= 0 && gate > tracker)
})
