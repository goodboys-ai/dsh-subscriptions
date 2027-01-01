/**
 * PoolUsageTracker's negative cache: a fetch failure must gate retries the
 * same way a success does, or a progressively rate-limited usage endpoint
 * (Anthropic's `/oauth/usage`: 429 with a `retry-after` that grows on every
 * hit inside the window) never gets a chance to recover — see upstream
 * issue #46. Credential failures are the one exception: they cost no
 * network round trip and must stay live so a fixed login rejoins instantly.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage, UsageWindow } from '../src/providers/common.js'
import {
  normalizedWindowUrgency,
  PoolUsageTracker,
} from '../src/providers/pool-usage.js'
import type { ProviderId } from '../src/auth/store.js'

const MEMBER = {
  provider: 'claude' as const,
  account: 'a1',
  model: 'claude-opus-5',
}

const OK_USAGE: ProviderUsage = {
  supported: true,
  windows: [{ kind: 'session', usedPercent: 10 }],
}

/** A tracker whose sole fetcher counts calls and answers from a script. */
function trackerOf(
  fetcher: () => Promise<ProviderUsage>,
  ttlMs?: number,
): { tracker: PoolUsageTracker; calls: { count: number } } {
  const calls = { count: 0 }
  const tracker = new PoolUsageTracker(
    (provider: ProviderId, account: string) =>
      provider === MEMBER.provider && account === MEMBER.account
        ? () => {
            calls.count += 1
            return fetcher()
          }
        : undefined,
    ttlMs,
  )
  return { tracker, calls }
}

test('quotaFor: a 429 with retry-after is cached — the second call within the window skips the network', async () => {
  const error = new OAuthEndpointError(
    'claude usage token endpoint error (HTTP 429)',
    429,
    undefined,
    60_000,
  )
  const { tracker, calls } = trackerOf(() => Promise.reject(error))
  const first = await tracker.quotaFor(MEMBER)
  assert.deepEqual(first, {
    available: true,
    exhausted: false,
    urgency: 0,
    fetchedAt: 0,
  })
  const second = await tracker.quotaFor(MEMBER)
  assert.deepEqual(second, {
    available: true,
    exhausted: false,
    urgency: 0,
    fetchedAt: 0,
  })
  assert.equal(calls.count, 1, 'the cooling-down failure must not be retried')
})

test('quotaFor: a failure with no retry-after falls back to the default TTL', async () => {
  const { tracker, calls } = trackerOf(
    () => Promise.reject(new Error('network blip')),
    50,
  )
  await tracker.quotaFor(MEMBER)
  await tracker.quotaFor(MEMBER)
  assert.equal(calls.count, 1, 'still within the default TTL')
  await new Promise((resolve) => setTimeout(resolve, 60))
  await tracker.quotaFor(MEMBER)
  assert.equal(calls.count, 2, 'the TTL expired, so this call retries')
})

test('quotaFor: a missing/invalid credential is never negative-cached, so recovery is immediate', async () => {
  let broken = true
  const { tracker, calls } = trackerOf(() =>
    broken
      ? Promise.reject(new LlmError('logged out', 'MISSING_CREDENTIAL'))
      : Promise.resolve(OK_USAGE),
  )
  const first = await tracker.quotaFor(MEMBER)
  assert.deepEqual(first, {
    available: false,
    exhausted: false,
    urgency: 0,
    fetchedAt: 0,
  })
  broken = false
  const second = await tracker.quotaFor(MEMBER)
  assert.equal(second.available, true)
  assert.equal(
    calls.count,
    2,
    'every call re-checks credentials live, no cooldown',
  )
})

test('quotaFor: a stale success still serves cached data while a background refresh runs', async () => {
  const { tracker, calls } = trackerOf(() => Promise.resolve(OK_USAGE), 10)
  await tracker.quotaFor(MEMBER)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const stale = await tracker.quotaFor(MEMBER)
  assert.equal(stale.available, true)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(
    calls.count,
    2,
    'the stale read triggered exactly one background refresh',
  )
})

test('snapshotFor: a live failure cooldown is never bypassed, even by a forced (manual refresh) call', async () => {
  const error = new OAuthEndpointError(
    'claude usage token endpoint error (HTTP 429)',
    429,
    undefined,
    60_000,
  )
  const { tracker, calls } = trackerOf(() => Promise.reject(error))
  await assert.rejects(tracker.snapshotFor('claude', 'a1'), error)
  await assert.rejects(tracker.snapshotFor('claude', 'a1', true), error)
  assert.equal(
    calls.count,
    1,
    'force must not punch through an active cooldown',
  )
})

test('snapshotFor: force bypasses a fresh SUCCESS cache for an honest re-check', async () => {
  const { tracker, calls } = trackerOf(() => Promise.resolve(OK_USAGE))
  await tracker.snapshotFor('claude', 'a1')
  await tracker.snapshotFor('claude', 'a1')
  assert.equal(calls.count, 1, 'plain calls reuse the fresh cache')
  await tracker.snapshotFor('claude', 'a1', true)
  assert.equal(
    calls.count,
    2,
    'a forced call re-fetches regardless of freshness',
  )
})

test('snapshotFor: a provider without a usage fetcher answers supported:false', async () => {
  const tracker = new PoolUsageTracker(() => undefined)
  const usage = await tracker.snapshotFor('grok', 'a1')
  assert.deepEqual(usage, { supported: false })
})

test('snapshotFor: a rate limit after a prior success serves the stale snapshot instead of throwing', async () => {
  let rateLimited = false
  const { tracker, calls } = trackerOf(() => {
    if (rateLimited) {
      return Promise.reject(
        new OAuthEndpointError(
          'claude usage token endpoint error (HTTP 429)',
          429,
          undefined,
          60_000,
        ),
      )
    }
    return Promise.resolve(OK_USAGE)
  }, 10)

  const first = await tracker.snapshotFor('claude', 'a1')
  assert.deepEqual(first.windows, OK_USAGE.windows)
  assert.equal(first.stale, false)
  assert.equal(typeof first.observedAt, 'number')

  // Past the 10ms TTL, so the next call re-fetches instead of serving the
  // fresh-cache fast path.
  await new Promise((resolve) => setTimeout(resolve, 20))
  rateLimited = true
  const second = await tracker.snapshotFor('claude', 'a1')
  const { refreshFailed, retryAt, ...snapshot } = second
  assert.deepEqual(snapshot, { ...first, stale: true })
  assert.equal(refreshFailed, true)
  assert.equal(typeof retryAt, 'number')
  assert.equal(calls.count, 2)

  // Still cooling down: repeat calls (forced or not) keep serving the
  // stale snapshot rather than re-hitting the endpoint or throwing.
  const third = await tracker.snapshotFor('claude', 'a1')
  const forced = await tracker.snapshotFor('claude', 'a1', true)
  assert.deepEqual(third, second)
  assert.deepEqual(forced, second)
  assert.equal(
    calls.count,
    2,
    'the live cooldown must not be bypassed even by a forced call',
  )
})

test('snapshotFor: the stale snapshot is carried across consecutive failure cooldowns', async () => {
  const FRESH_USAGE: ProviderUsage = {
    supported: true,
    windows: [{ kind: 'session', usedPercent: 42 }],
  }
  let answer: ProviderUsage | 'rate-limited' = OK_USAGE
  const { tracker, calls } = trackerOf(() => {
    if (answer === 'rate-limited') {
      // A short retry-after so the cooldown expires within the test.
      return Promise.reject(
        new OAuthEndpointError(
          'claude usage token endpoint error (HTTP 429)',
          429,
          undefined,
          10,
        ),
      )
    }
    return Promise.resolve(answer)
  }, 10)

  const original = await tracker.snapshotFor('claude', 'a1')
  assert.deepEqual(original.windows, OK_USAGE.windows)
  await new Promise((resolve) => setTimeout(resolve, 20))
  answer = 'rate-limited'

  // First failure: the snapshot on record is carried onto the failure entry.
  const firstFailure = await tracker.snapshotFor('claude', 'a1')
  assert.equal(firstFailure.stale, true)
  assert.equal(firstFailure.refreshFailed, true)
  assert.equal(typeof firstFailure.retryAt, 'number')
  assert.deepEqual(firstFailure.windows, original.windows)
  assert.equal(calls.count, 2)

  // The cooldown expires and the retry fails AGAIN. The entry being replaced
  // is now a failure entry, not a snapshot — its carried snapshot must be
  // carried forward once more rather than dropped.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const secondFailure = await tracker.snapshotFor('claude', 'a1')
  assert.equal(secondFailure.stale, true)
  assert.equal(secondFailure.refreshFailed, true)
  assert.deepEqual(secondFailure.windows, original.windows)
  assert.equal(calls.count, 3, 'the expired cooldown allowed one retry')
  assert.deepEqual(
    await tracker.snapshotFor('claude', 'a1'),
    secondFailure,
    'and the new cooldown keeps serving it',
  )
  assert.equal(calls.count, 3)

  // A later success replaces the stale snapshot for real.
  await new Promise((resolve) => setTimeout(resolve, 20))
  answer = FRESH_USAGE
  const recovered = await tracker.snapshotFor('claude', 'a1')
  assert.deepEqual(recovered.windows, FRESH_USAGE.windows)
  assert.equal(recovered.stale, false)
  assert.ok(recovered.observedAt! > original.observedAt!)
  assert.equal(calls.count, 4)
})

test('snapshotFor: a rate limit with no prior success still throws (nothing to fall back to)', async () => {
  const error = new OAuthEndpointError(
    'claude usage token endpoint error (HTTP 429)',
    429,
    undefined,
    60_000,
  )
  const { tracker } = trackerOf(() => Promise.reject(error))
  await assert.rejects(tracker.snapshotFor('claude', 'a1'), error)
})

test('snapshotFor: an invalidate during a fetch neither repopulates the cache nor joins the old poll', async () => {
  // Both outcomes: a stale success and a stale failure must be discarded, or a
  // redeemed credit's forced refresh would re-cache pre-redemption numbers.
  for (const staleFails of [false, true]) {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const percent = (value: number): ProviderUsage => ({
      supported: true,
      windows: [
        {
          kind: 'weekly',
          usedPercent: value,
          resetsAt: Date.now() + 3_600_000,
        },
      ],
    })
    const tracker = new PoolUsageTracker(() => async () => {
      calls += 1
      if (calls === 1) {
        await gate
        throw_if(staleFails)
      }
      return percent(11)
    })
    const throw_if = (fails: boolean): void => {
      if (fails) throw new Error('boom')
    }
    const stale = tracker.snapshotFor('claude', 'a1', true)
    // The caller learns the world changed (a redeemed credit) mid-poll.
    tracker.invalidate('claude', 'a1')
    release()
    await assert.rejects(stale, /boom/).catch(() => undefined)
    const fresh = await tracker.snapshotFor('claude', 'a1', true)
    assert.equal(fresh.windows?.[0]?.usedPercent, 11)
    assert.equal(
      calls,
      2,
      'the forced read after the invalidation must fetch again',
    )
    const cached = await tracker.snapshotFor('claude', 'a1')
    assert.equal(
      cached.windows?.[0]?.usedPercent,
      11,
      'the abandoned result must not be cached',
    )
  }
})

test('quotaFor: 95% remains a fallback but 100% is exhausted', async () => {
  for (const [usedPercent, available, exhausted] of [
    [95, false, false],
    [100, false, true],
    [105, false, true],
  ] as const) {
    const { tracker } = trackerOf(async () => ({
      supported: true,
      windows: [
        { kind: 'session', usedPercent, resetsAt: Date.now() + 60_000 },
      ],
    }))
    const quota = await tracker.quotaFor(MEMBER)
    assert.equal(quota.available, available)
    assert.equal(quota.exhausted, exhausted)
  }
})

test('quotaFor: exhaustion on another model scope does not block this member', async () => {
  const { tracker } = trackerOf(async () => ({
    supported: true,
    windows: [
      {
        kind: 'other',
        scope: 'sonnet',
        usedPercent: 100,
        resetsAt: Date.now() + 60_000,
      },
      {
        kind: 'other',
        scope: 'opus',
        usedPercent: 20,
        resetsAt: Date.now() + 60_000,
      },
    ],
  }))
  const quota = await tracker.quotaFor(MEMBER)
  assert.equal(quota.exhausted, false)
  assert.equal(quota.available, true)
})

test('quotaFor: near-full members retain urgency for fallback ordering', async () => {
  const now = Date.now()
  const { tracker } = trackerOf(async () => ({
    supported: true,
    windows: [
      { kind: 'weekly', usedPercent: 95, resetsAt: now + 86_400_000 },
      { kind: 'other', usedPercent: 99, resetsAt: now + 10_000 },
    ],
  }))
  const quota = await tracker.quotaFor(MEMBER)
  assert.equal(quota.available, false)
  assert.equal(quota.exhausted, false)
  assert.ok(quota.urgency > 0.05 / 86_400_000)
  assert.ok(quota.urgency >= 0.01 / 10_000)
  assert.ok(quota.urgency < 0.01)
})

test('quotaFor: stale cached 100% revalidates exhaustion before routing', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { tracker, calls } = trackerOf(
    () =>
      calls.count === 1
        ? Promise.resolve({
            supported: true,
            windows: [
              {
                kind: 'session',
                usedPercent: 100,
                resetsAt: Date.now() + 60_000,
              },
            ],
          })
        : gate.then(() => OK_USAGE),
    10,
  )
  const first = await tracker.quotaFor(MEMBER)
  assert.equal(first.exhausted, true)
  await new Promise((resolve) => setTimeout(resolve, 15))
  const pending = tracker.quotaFor(MEMBER)
  assert.equal(
    calls.count,
    2,
    'the stale exhaustion started a blocking revalidation',
  )
  release()
  const revalidated = await pending
  assert.equal(revalidated.exhausted, false)
  assert.equal(revalidated.available, true)
})

test('quotaFor: failed forced refresh retains cached exhaustion but not urgency', async () => {
  let fail = false
  const now = Date.now()
  const { tracker, calls } = trackerOf(() => {
    if (fail) return Promise.reject(new Error('usage endpoint offline'))
    return Promise.resolve({
      supported: true,
      windows: [
        { kind: 'session', usedPercent: 100, resetsAt: now + 60_000 },
        { kind: 'weekly', usedPercent: 95, resetsAt: now + 86_400_000 },
      ],
    })
  })
  const first = await tracker.quotaFor(MEMBER)
  assert.equal(first.exhausted, true)
  assert.ok(first.urgency > 0)
  fail = true
  const stale = await tracker.snapshotFor('claude', 'a1', true)
  assert.equal(stale.stale, true)
  assert.equal(stale.windows?.[0]?.usedPercent, 100)
  assert.deepEqual(await tracker.quotaFor(MEMBER), {
    available: false,
    exhausted: true,
    urgency: 0,
    fetchedAt: 0,
  })
  assert.equal(calls.count, 2, 'routing joins the fresh failure cooldown')
})

test('normalizedWindowUrgency uses reported duration only when timing is valid', () => {
  const now = Date.now()
  const base: UsageWindow = {
    kind: 'session',
    usedPercent: 20,
    windowDurationMs: 5 * 60 * 60_000,
    resetsAt: now + 60 * 60_000,
  }
  assert.ok(Math.abs(normalizedWindowUrgency(base, now) - 4) < 0.001)
  const withoutDuration = { ...base }
  delete withoutDuration.windowDurationMs
  const withoutReset = { ...base }
  delete withoutReset.resetsAt
  assert.equal(normalizedWindowUrgency(withoutDuration, now), 0.8)
  assert.equal(normalizedWindowUrgency(withoutReset, now), 0.8)
  assert.equal(
    normalizedWindowUrgency({ ...base, windowDurationMs: -1 }, now),
    0.8,
  )
  assert.equal(
    normalizedWindowUrgency({ ...base, resetsAt: now - 1 }, now),
    800,
  )
})

test('snapshotFor: a discarded fetch that fails after a newer success cannot cache its cooldown', async () => {
  // A starts, an invalidate abandons it, B starts and succeeds, then A rejects
  // late. A must not bury B's fresh numbers under a negative cache.
  let releaseA!: () => void
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve
  })
  let calls = 0
  let rejectA!: (error: Error) => void
  const failureA = new Promise<never>((_resolve, reject) => {
    rejectA = reject
  })
  const fresh: ProviderUsage = {
    supported: true,
    windows: [
      { kind: 'weekly', usedPercent: 11, resetsAt: Date.now() + 3_600_000 },
    ],
  }
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    if (calls === 1) {
      await gateA
      return failureA
    }
    return fresh
  })
  const stale = tracker.snapshotFor('claude', 'a1', true).catch(() => undefined)
  tracker.invalidate('claude', 'a1')
  const newer = await tracker.snapshotFor('claude', 'a1', true)
  assert.equal(newer.windows?.[0]?.usedPercent, 11)
  releaseA()
  rejectA(new Error('late 429'))
  await stale
  // The cached entry must still be the newer success, not a cooldown.
  const cached = await tracker.snapshotFor('claude', 'a1')
  assert.equal(
    cached.windows?.[0]?.usedPercent,
    11,
    'the late failure must not displace the fresh success',
  )
})

test('quotaFor: freshEvidence requires a successful snapshot with an applicable window', async () => {
  const success = trackerOf(async () => OK_USAGE)
  const quota = await success.tracker.quotaFor(MEMBER, false, { fresh: true })
  assert.equal(quota.freshEvidence, true)

  const unsupported = trackerOf(async () => ({ supported: false }))
  assert.equal(
    (await unsupported.tracker.quotaFor(MEMBER, false, { fresh: true }))
      .freshEvidence,
    undefined,
  )

  const unrelated = trackerOf(async () => ({
    supported: true,
    windows: [{ kind: 'other', scope: 'another-model', usedPercent: 10 }],
  }))
  assert.equal(
    (await unrelated.tracker.quotaFor(MEMBER, false, { fresh: true }))
      .freshEvidence,
    undefined,
  )

  const failed = trackerOf(async () => {
    throw new Error('usage endpoint offline')
  })
  assert.equal(
    (await failed.tracker.quotaFor(MEMBER, false, { fresh: true }))
      .freshEvidence,
    undefined,
  )
})

test('quotaFor: fresh mode awaits revalidation instead of serving a stale snapshot', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const tracker = new PoolUsageTracker(
    () => async () => {
      calls += 1
      return calls === 1 ? OK_USAGE : gate.then(() => OK_USAGE)
    },
    10,
  )
  await tracker.quotaFor(MEMBER)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const pending = tracker.quotaFor(MEMBER, false, { fresh: true })
  assert.equal(calls, 2, 'fresh mode started a blocking revalidation')
  release()
  const quota = await pending
  assert.equal(quota.freshEvidence, true)
})

test('quotaFor: an inference-expired lookup cannot provide fresh reconciliation evidence', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    return calls === 1 ? OK_USAGE : gate.then(() => OK_USAGE)
  })
  assert.equal((await tracker.quotaFor(MEMBER)).freshEvidence, true)
  const pending = tracker.quotaFor(MEMBER, false, {
    fresh: true,
    minFetchedAt: Date.now() + 1000,
  })
  tracker.expire(MEMBER.provider, MEMBER.account)
  release()
  const expired = await pending
  assert.equal(expired.freshEvidence, undefined)
})

test('quotaFor: a lookup invalidated while pending routes on the replacement snapshot', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    if (calls === 1) {
      await gate
      return { supported: true, windows: [{ kind: 'weekly', usedPercent: 20 }] }
    }
    return { supported: true, windows: [{ kind: 'weekly', usedPercent: 100 }] }
  })
  const pending = tracker.quotaFor(MEMBER, false, { fresh: true })
  tracker.invalidate(MEMBER.provider, MEMBER.account)
  const replacement = await tracker.snapshotFor(
    MEMBER.provider,
    MEMBER.account,
    true,
  )
  assert.equal(replacement.windows?.[0]?.usedPercent, 100)
  release()
  const quota = await pending
  assert.equal(quota.exhausted, true)
})

test('quotaFor: an invalidated lookup with no replacement stays conservative', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tracker = new PoolUsageTracker(() => async () => {
    await gate
    return { supported: true, windows: [{ kind: 'weekly', usedPercent: 20 }] }
  })
  const pending = tracker.quotaFor(MEMBER, false, { fresh: true })
  tracker.invalidate(MEMBER.provider, MEMBER.account)
  release()
  const quota = await pending
  assert.equal(quota.exhausted, true)
  assert.equal(quota.available, false)
})

test('snapshotFor: badge force pacing is per account and leaves Settings force independent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  let callsA = 0
  let callsB = 0
  let percent = 10
  const tracker = new PoolUsageTracker((provider, account) => {
    if (provider !== 'claude') return undefined
    if (account === 'a')
      return async () => {
        callsA += 1
        return {
          supported: true,
          windows: [{ kind: 'session', usedPercent: percent }],
        }
      }
    if (account === 'b')
      return async () => {
        callsB += 1
        return { supported: true, windows: [] }
      }
    return undefined
  })
  await tracker.snapshotFor('claude', 'a')
  assert.equal(callsA, 1)
  percent = 20
  await tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 60_000 })
  assert.equal(callsA, 2)
  percent = 30
  await tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 60_000 })
  assert.equal(callsA, 2, 'the second badge click reads the fresh cache')
  await tracker.snapshotFor('claude', 'b', true, { minForceIntervalMs: 60_000 })
  assert.equal(callsB, 1, 'another account has an independent floor')
  await tracker.snapshotFor('claude', 'a', true)
  assert.equal(callsA, 3, 'Settings force is not rate limited by the badge')
  t.mock.timers.tick(60_000)
  await tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 60_000 })
  assert.equal(callsA, 4, 'the next interval permits a fresh badge check')
})

test('snapshotFor: a stale missing-credential rejection cannot clear a newer force limiter', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  let calls = 0
  let rejectFirst!: (error: unknown) => void
  const tracker = new PoolUsageTracker(() => () => {
    calls += 1
    if (calls === 1)
      return new Promise<ProviderUsage>((_resolve, reject) => {
        rejectFirst = reject
      })
    return Promise.resolve({ supported: true, windows: [] })
  })
  const first = tracker
    .snapshotFor('claude', 'a', true, { minForceIntervalMs: 30_000 })
    .catch(() => undefined)
  assert.equal(calls, 1)
  // The account changes while that forced read is in flight; the next forced
  // read owns the slot and records its own rate-limit marker.
  tracker.invalidate('claude', 'a')
  const second = tracker.snapshotFor('claude', 'a', true, {
    minForceIntervalMs: 30_000,
  })
  assert.equal(calls, 2)
  rejectFirst(new LlmError('logged out', 'MISSING_CREDENTIAL'))
  await first
  await second
  // The old rejection must not delete the newer marker: an immediate third
  // forced read still honors minForceIntervalMs instead of fetching again.
  await tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 30_000 })
  assert.equal(calls, 2, 'the newer force limiter survives the stale rejection')
})

test('snapshotFor: concurrent limited forced reads join one in-flight fetch', async () => {
  let calls = 0
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    await pending
    return { supported: true, windows: [] }
  })
  const first = tracker.snapshotFor('claude', 'a', true, {
    minForceIntervalMs: 60_000,
  })
  const second = tracker.snapshotFor('claude', 'a', true, {
    minForceIntervalMs: 60_000,
  })
  assert.equal(calls, 1)
  release()
  await Promise.all([first, second])
})

test('snapshotFor: fulfilled failure fallbacks carry refreshFailed and retryAt through cooldown', async () => {
  let fail = false
  let calls = 0
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    if (fail)
      throw new OAuthEndpointError('usage HTTP 429', 429, undefined, 60_000)
    return {
      supported: true,
      windows: [{ kind: 'session', usedPercent: 13 }],
    }
  })
  await tracker.snapshotFor('claude', 'a')
  fail = true
  const fallback = await tracker.snapshotFor('claude', 'a', true, {
    minForceIntervalMs: 60_000,
  })
  assert.equal(fallback.stale, true)
  assert.equal(fallback.refreshFailed, true)
  assert.ok((fallback.retryAt ?? 0) > Date.now())
  const cooling = await tracker.snapshotFor('claude', 'a', true, {
    minForceIntervalMs: 60_000,
  })
  assert.equal(cooling.refreshFailed, true)
  assert.equal(calls, 2)
})

test('snapshotFor: a missing login releases the next limited forced slot', async () => {
  let calls = 0
  const tracker = new PoolUsageTracker(() => async () => {
    calls += 1
    if (calls === 1) throw new LlmError('logged out', 'MISSING_CREDENTIAL')
    return { supported: true, windows: [] }
  })
  await assert.rejects(
    tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 60_000 }),
  )
  await tracker.snapshotFor('claude', 'a', true, { minForceIntervalMs: 60_000 })
  assert.equal(calls, 2)
})

test('quotaFor: freshEvidence rejects expired, out-of-range, and undisclosed percentages', async () => {
  const now = Date.now()
  const valid = trackerOf(async () => ({
    supported: true,
    windows: [{ kind: 'weekly', usedPercent: 30, resetsAt: now + 60_000 }],
  }))
  assert.equal(
    (await valid.tracker.quotaFor(MEMBER, false, { fresh: true }))
      .freshEvidence,
    true,
  )
  const windows: UsageWindow[] = [
    { kind: 'weekly', usedPercent: 30, resetsAt: now - 1 },
    { kind: 'weekly', usedPercent: -1, resetsAt: now + 60_000 },
    { kind: 'weekly', usedPercent: 101, resetsAt: now + 60_000 },
    { kind: 'weekly', resetsAt: now + 60_000 } as UsageWindow,
  ]
  for (const window of windows) {
    const { tracker } = trackerOf(async () => ({
      supported: true,
      windows: [window],
    }))
    const quota = await tracker.quotaFor(MEMBER, false, { fresh: true })
    assert.equal(quota.freshEvidence, undefined)
  }
})

test('quotaFor: minFetchedAt still gates fresh evidence after a successful refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { tracker } = trackerOf(async () => OK_USAGE)
  await tracker.quotaFor(MEMBER)
  t.mock.timers.tick(1000)
  const quota = await tracker.quotaFor(MEMBER, false, {
    fresh: true,
    minFetchedAt: 3000,
  })
  assert.equal(quota.freshEvidence, undefined)
})
