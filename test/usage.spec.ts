/**
 * Subscription usage lookups: fetchCodexUsage / fetchClaudeUsage payload
 * mapping (via an injected fetch, no network) and the `/subscriptions-auth`
 * `usage` endpoint answering `{ supported: false }` for providers without a
 * usage fetcher and an error result for a logged-out provider.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { elapsedPercent, usageColorState } from '../src/client/usage-pace.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createFakeConnection } from './fake-connection.js'
import type { FakeConnectionHandler } from './fake-connection.js'

process.env.DSH_HOME ??= mkdtempSync(join(tmpdir(), 'router-usage-test-'))

// Imports after the env override so the store path resolves under the temp home.
const { fetchCodexUsage, fetchCodexResetCredits } =
  await import('../src/providers/codex.js')
const { fetchClaudeUsage } = await import('../src/providers/claude.js')
const { fetchGrokUsage, grokTierName } =
  await import('../src/providers/grok.js')
const plugin = await import('../src/index.js')
const { SubscriptionsAuthController } = plugin
const { registerAuthRpc } = await import('../src/auth/rpc.js')
const { ResetRedemption } = await import('../src/providers/reset-redemption.js')
const { OAuthFlowManager } = await import('../src/auth/oauth-flow.js')
const { DeviceFlowManager } = await import('../src/auth/device-flow.js')
const { PoolUsageTracker } = await import('../src/providers/pool-usage.js')

import { OAuthEndpointError } from '../src/providers/common.js'
import type { FetchFn, ProviderUsage } from '../src/providers/common.js'
import type {
  ClaudeSession,
  CodexSession,
  GrokSession,
} from '../src/auth/store.js'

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

/** A fetch implementation answering one JSON payload; records the request. */
function fakeFetch(
  payload: unknown,
  status = 200,
): {
  fetchFn: FetchFn
  requests: { url: string; headers: Record<string, string> }[]
} {
  const requests: { url: string; headers: Record<string, string> }[] = []
  const fetchFn: FetchFn = ((
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    requests.push({ url: String(url), headers })
    return Promise.resolve(new Response(JSON.stringify(payload), { status }))
  }) as FetchFn
  return { fetchFn, requests }
}

test('fetchCodexUsage maps windows, plan, and reset timestamps', async () => {
  const { fetchFn, requests } = fakeFetch({
    plan_type: 'plus',
    rate_limit: {
      primary_window: {
        used_percent: 27,
        limit_window_seconds: 18000,
        reset_at: 1_782_770_922,
      },
      secondary_window: {
        used_percent: 4,
        limit_window_seconds: 604800,
        reset_at: 1_783_357_722,
      },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    plan: 'plus',
    windows: [
      {
        kind: 'session',
        usedPercent: 27,
        resetsAt: 1_782_770_922_000,
        windowDurationMs: 18_000_000,
        fixedWindow: true,
      },
      {
        kind: 'weekly',
        usedPercent: 4,
        resetsAt: 1_783_357_722_000,
        windowDurationMs: 604_800_000,
        fixedWindow: true,
      },
    ],
  })
  assert.equal(requests.length, 1)
  assert.match(requests[0].url, /backend-api\/wham\/usage/)
  assert.equal(requests[0].headers['chatgpt-account-id'], 'acct-1')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchCodexResetCredits maps only available Codex reset credits', async () => {
  const { fetchFn, requests } = fakeFetch({
    credits: [
      {
        id: 'credit-1',
        reset_type: 'codex_rate_limits',
        status: 'available',
        granted_at: '2026-09-20T00:00:00Z',
        expires_at: '2026-10-20T00:00:00Z',
      },
      { id: 'credit-2', reset_type: 'codex_rate_limits', status: 'redeemed' },
      { id: 'credit-3', reset_type: 'other', status: 'available' },
      {
        id: 'credit-4',
        reset_type: 'codex_rate_limits',
        status: 'available',
        expires_at: null,
      },
    ],
  })
  const credits = await fetchCodexResetCredits(codexSession, fetchFn)
  assert.deepEqual(credits, [
    {
      id: 'credit-1',
      grantedAt: Date.parse('2026-09-20T00:00:00Z'),
      expiresAt: Date.parse('2026-10-20T00:00:00Z'),
    },
    { id: 'credit-4' },
  ])
  assert.equal(requests.length, 1)
  assert.ok(requests[0].url.includes('/rate-limit-reset-credits'))
  assert.equal(requests[0].headers.authorization, 'Bearer at')
  assert.equal(requests[0].headers['chatgpt-account-id'], 'acct-1')
})

test('fetchCodexResetCredits reports malformed payloads and endpoint errors', async () => {
  const { fetchFn } = fakeFetch({ available_count: 0 })
  await assert.rejects(
    fetchCodexResetCredits(codexSession, fetchFn),
    /missing credits array/,
  )
  const { fetchFn: empty } = fakeFetch({ credits: [] })
  assert.deepEqual(await fetchCodexResetCredits(codexSession, empty), [])
  const { fetchFn: failing } = fakeFetch({ error: 'nope' }, 500)
  await assert.rejects(
    fetchCodexResetCredits(codexSession, failing),
    /codex reset credits/,
  )
})

test('fetchCodexUsage classifies a weekly primary window by duration', async () => {
  const { fetchFn } = fakeFetch({
    plan_type: 'plus',
    rate_limit: {
      primary_window: {
        used_percent: 39,
        limit_window_seconds: 604800,
        reset_at: 1_783_357_722,
      },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    {
      kind: 'weekly',
      usedPercent: 39,
      resetsAt: 1_783_357_722_000,
      windowDurationMs: 604_800_000,
      fixedWindow: true,
    },
  ])
})

test('fetchCodexUsage maps unrecognized durations to other, not a fixed label', async () => {
  const { fetchFn } = fakeFetch({
    rate_limit: {
      primary_window: { used_percent: 10, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 5, limit_window_seconds: 3600 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    {
      kind: 'session',
      usedPercent: 10,
      windowDurationMs: 18_000_000,
      fixedWindow: true,
    },
    {
      kind: 'other',
      usedPercent: 5,
      windowDurationMs: 3_600_000,
      fixedWindow: true,
    },
  ])
})

test('fetchCodexUsage falls back to slot-based kind when duration is absent', async () => {
  const { fetchFn } = fakeFetch({
    rate_limit: {
      primary_window: { used_percent: 10 },
      secondary_window: { used_percent: 4 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 10 },
    { kind: 'weekly', usedPercent: 4 },
  ])
})

test('fetchCodexUsage falls back to reset_after_seconds and tolerates missing windows', async () => {
  const before = Date.now()
  const { fetchFn } = fakeFetch({
    rate_limit: {
      primary_window: { used_percent: 10, reset_after_seconds: 100 },
    },
  })
  const usage = await fetchCodexUsage(codexSession, fetchFn)
  assert.equal(usage.supported, true)
  assert.equal(usage.plan, undefined)
  assert.equal(usage.windows?.length, 1)
  const [window] = usage.windows ?? []
  assert.equal(window.kind, 'session')
  assert.equal(window.usedPercent, 10)
  assert.ok(
    window.resetsAt !== undefined && window.resetsAt >= before + 100_000,
  )
})

test('Claude and Codex adapter windows enable pace, not just duration labels', async () => {
  const now = Date.now()
  const reset = now + 4 * 60 * 60_000
  const codex = await fetchCodexUsage(
    codexSession,
    fakeFetch({
      rate_limit: {
        primary_window: {
          used_percent: 40,
          limit_window_seconds: 18000,
          reset_at: reset / 1000,
        },
      },
    }).fetchFn,
  )
  const claude = await fetchClaudeUsage(
    claudeSession,
    fakeFetch({
      five_hour: { utilization: 40, resets_at: new Date(reset).toISOString() },
    }).fetchFn,
  )
  for (const usage of [codex, claude]) {
    const window = usage.windows![0]!
    assert.equal(elapsedPercent(window, now), 20)
    assert.equal(
      usageColorState(
        window.usedPercent,
        elapsedPercent(window, now),
        'standard',
        true,
      ),
      'yellow',
    )
  }
})

test('fetchCodexUsage: non-2xx response throws', async () => {
  const { fetchFn } = fakeFetch({ error: 'nope' }, 500)
  await assert.rejects(fetchCodexUsage(codexSession, fetchFn), /codex usage/)
})

test('fetchClaudeUsage maps legacy buckets and skips null ones', async () => {
  const { fetchFn, requests } = fakeFetch({
    five_hour: { utilization: 6, resets_at: '2026-04-08T18:59:59Z' },
    seven_day: { utilization: 35, resets_at: '2026-04-14T16:59:59Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 21, resets_at: null },
  })
  const usage = await fetchClaudeUsage(claudeSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    windows: [
      {
        kind: 'session',
        usedPercent: 6,
        windowDurationMs: 18_000_000,
        fixedWindow: true,
        resetsAt: Date.parse('2026-04-08T18:59:59Z'),
      },
      {
        kind: 'weekly',
        usedPercent: 35,
        windowDurationMs: 604_800_000,
        fixedWindow: true,
        resetsAt: Date.parse('2026-04-14T16:59:59Z'),
      },
      {
        kind: 'weekly',
        scope: 'Sonnet',
        usedPercent: 21,
        windowDurationMs: 604_800_000,
        fixedWindow: true,
      },
    ],
  })
  assert.equal(requests[0].headers['anthropic-beta'], 'oauth-2025-04-20')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchClaudeUsage: a 429 carries the retry-after header as retryAfterMs (issue #46)', async () => {
  const fetchFn: FetchFn = ((
    _url: string | URL | Request,
    _init?: RequestInit,
  ) =>
    Promise.resolve(
      new Response(JSON.stringify({}), {
        status: 429,
        headers: { 'retry-after': '462' },
      }),
    )) as FetchFn
  await assert.rejects(
    fetchClaudeUsage(claudeSession, fetchFn),
    (error: unknown) => {
      assert.ok(error instanceof OAuthEndpointError)
      assert.equal(error.status, 429)
      assert.equal(error.retryAfterMs, 462_000)
      return true
    },
  )
})

test('fetchClaudeUsage prefers the modern limits array when present', async () => {
  const { fetchFn } = fakeFetch({
    five_hour: null,
    seven_day: null,
    limits: [
      { kind: 'session', percent: 12, resets_at: '2026-04-08T18:59:59Z' },
      { kind: 'weekly_all', percent: 40, resets_at: '2026-04-14T16:59:59Z' },
      {
        kind: 'weekly_scoped',
        percent: 7,
        resets_at: '2026-04-14T16:59:59Z',
        scope: { model: { display_name: 'Opus' } },
      },
      { kind: 'weekly_scoped' }, // no percent → skipped
    ],
  })
  const usage = await fetchClaudeUsage(claudeSession, fetchFn)
  assert.deepEqual(usage.windows, [
    {
      kind: 'session',
      usedPercent: 12,
      windowDurationMs: 18_000_000,
      fixedWindow: true,
      resetsAt: Date.parse('2026-04-08T18:59:59Z'),
    },
    {
      kind: 'weekly',
      usedPercent: 40,
      windowDurationMs: 604_800_000,
      fixedWindow: true,
      resetsAt: Date.parse('2026-04-14T16:59:59Z'),
    },
    {
      kind: 'weekly',
      scope: 'Opus',
      usedPercent: 7,
      windowDurationMs: 604_800_000,
      fixedWindow: true,
      resetsAt: Date.parse('2026-04-14T16:59:59Z'),
    },
  ])
})

test('fetchGrokUsage maps the credits-config shape (weekly percent + reset)', async () => {
  const { fetchFn, requests } = fakeFetch({
    config: {
      creditUsagePercent: 2,
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-08-11T10:14:00Z',
        end: '2026-08-18T10:14:00Z',
      },
    },
    subscriptionTier: 'SuperGrok Heavy',
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage, {
    supported: true,
    plan: 'SuperGrok Heavy',
    windows: [
      {
        kind: 'weekly',
        usedPercent: 2,
        startsAt: Date.parse('2026-08-11T10:14:00Z'),
        resetsAt: Date.parse('2026-08-18T10:14:00Z'),
        windowDurationMs: 7 * 24 * 60 * 60_000,
      },
    ],
  })
  assert.match(
    requests[0].url,
    /cli-chat-proxy\.grok\.com\/v1\/billing\?format=credits/,
  )
  assert.equal(requests[0].headers['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal(requests[0].headers.authorization, 'Bearer at')
})

test('fetchGrokUsage derives the percent from the legacy cent-valued shape', async () => {
  const { fetchFn } = fakeFetch({
    config: {
      monthlyLimit: { val: 2000 },
      used: { val: 500 },
      billingPeriodEnd: '2026-09-01T00:00:00Z',
    },
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage.windows, [
    {
      kind: 'other',
      usedPercent: 25,
      resetsAt: Date.parse('2026-09-01T00:00:00Z'),
    },
  ])
})

/** Build an unsigned JWT with the given payload (header.payload.sig, base64url). */
function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(payload)}.sig`
}

test('grokTierName maps the JWT tier claim to display names', () => {
  assert.equal(grokTierName(unsignedJwt({ tier: 0 })), 'Free')
  assert.equal(grokTierName(unsignedJwt({ tier: 1 })), 'SuperGrok')
  assert.equal(grokTierName(unsignedJwt({ tier: 3 })), 'X Premium')
  assert.equal(grokTierName(unsignedJwt({ tier: 5 })), 'SuperGrok Heavy')
  // Unknown numeric tiers surface as the raw number.
  assert.equal(grokTierName(unsignedJwt({ tier: 42 })), '42')
  // Missing/non-numeric claims and non-JWT tokens yield nothing.
  assert.equal(grokTierName(unsignedJwt({})), undefined)
  assert.equal(grokTierName(unsignedJwt({ tier: 'pro' })), undefined)
  assert.equal(grokTierName('opaque-token'), undefined)
})

test('fetchGrokUsage falls back to the access-token tier when billing omits subscriptionTier', async () => {
  const session: GrokSession = {
    ...grokSession,
    accessToken: unsignedJwt({ tier: 5 }),
  }
  const { fetchFn } = fakeFetch({
    config: {
      creditUsagePercent: 2,
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        end: '2026-08-18T10:14:00Z',
      },
    },
  })
  const usage = await fetchGrokUsage(session, fetchFn)
  assert.equal(usage.plan, 'SuperGrok Heavy')
})

test('fetchGrokUsage tolerates a null config and non-2xx responses', async () => {
  const { fetchFn } = fakeFetch({ config: null })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage, { supported: true, windows: [] })
  const { fetchFn: failing } = fakeFetch({ error: 'nope' }, 403)
  await assert.rejects(fetchGrokUsage(grokSession, failing), /grok billing/)
})

test('fetchGrokUsage never invents 0% when currentPeriod has no creditUsagePercent', async () => {
  const { fetchFn } = fakeFetch({
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        end: '2026-09-10T12:00:00Z',
      },
    },
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage.windows, [])
})

test('fetchGrokUsage never invents 0% for a legacy limit without used', async () => {
  const { fetchFn } = fakeFetch({
    config: {
      monthlyLimit: { val: 50 },
      billingPeriodEnd: '2026-09-10T12:00:00Z',
    },
  })
  const usage = await fetchGrokUsage(grokSession, fetchFn)
  assert.deepEqual(usage.windows, [])
})

/** Mount the plugin with fake llm/connection; return the RPC handler. */
async function mount(): Promise<FakeConnectionHandler> {
  const ctx = new Context()
  ctx.provide('llm', {
    registerAdapter: () => Object.assign(() => {}, { replace: () => {} }),
  })
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  ctx.plugin(plugin, { providers: ['codex'] })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the subscriptions-auth routes were registered')
  return fake.handler
}

test('usage endpoint: provider without a usage fetcher answers supported:false', async () => {
  const handler = await mount()
  // Only codex is registered, so grok never got a usage fetcher.
  const result = await handler(
    'usage',
    { provider: 'grok', account: 'a1' },
    new AbortController().signal,
  )
  assert.deepEqual(result, { ok: true, value: { supported: false } })
})

test('usage endpoint: logged-out provider answers an error result', async () => {
  const handler = await mount()
  const result = await handler(
    'usage',
    { provider: 'codex', account: 'a1' },
    new AbortController().signal,
  )
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error.code, 'internal')
    assert.match(result.error.message, /not logged in/)
  }
})

test('usage endpoint: payload validation rejects unknown providers', async () => {
  const handler = await mount()
  const result = await handler(
    'usage',
    { provider: 'gemini' },
    new AbortController().signal,
  )
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'bad-request')
})

test('usage endpoint: payload validation rejects a non-boolean force flag', async () => {
  const handler = await mount()
  const result = await handler(
    'usage',
    { provider: 'codex', account: 'a1', force: 'yes' },
    new AbortController().signal,
  )
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'bad-request')
})

test('usage endpoint: resetPoolHealth must be a boolean when present', async () => {
  const handler = await mount()
  for (const value of [null, 'false', 0, {}]) {
    const result = await handler(
      'usage',
      { provider: 'codex', account: 'a1', resetPoolHealth: value },
      new AbortController().signal,
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error.code, 'bad-request')
  }
})

// ---------------------------------------------------------------------------
// SubscriptionsAuthController.usage(): delegation to the pool's usage cache.
// The RPC and mount() tests above only exercise the "no pool tracker yet"
// (logged-out) path; these construct the controller directly, the way
// login.spec.ts does, to prove the actual wiring fixed by issue #46 — a
// failing usage fetch must not be retried through an active cooldown, and a
// manual (forced) refresh must bypass a fresh cache without bypassing that
// cooldown.
// ---------------------------------------------------------------------------

/** A usage fetcher the delegation tests assert is never reached once a pool tracker is wired in. */
function unreachableFetcher(): Promise<ProviderUsage> {
  throw new Error(
    'the raw fetcher must not be called once the pool usage cache is wired in',
  )
}

test('usage(): delegates to the pool usage cache, which withholds retries through a 429 cooldown', async () => {
  let calls = 0
  const error = new OAuthEndpointError(
    'claude usage token endpoint error (HTTP 429)',
    429,
    undefined,
    60_000,
  )
  const poolUsage = new PoolUsageTracker((provider, account) =>
    provider === 'codex' && account === 'a1'
      ? () => {
          calls += 1
          return Promise.reject(error)
        }
      : undefined,
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    poolUsage,
  )
  await assert.rejects(
    controller.usage('codex', 'a1', new AbortController().signal),
    error,
  )
  assert.equal(calls, 1)
  await assert.rejects(
    controller.usage('codex', 'a1', new AbortController().signal),
    error,
  )
  assert.equal(
    calls,
    1,
    'a second call inside the retry-after window must not hit the network again',
  )
})

test('usage(): a manual (forced) refresh bypasses a fresh cached snapshot, not a live cooldown', async () => {
  let calls = 0
  const usage: ProviderUsage = { supported: true, windows: [] }
  const poolUsage = new PoolUsageTracker((provider, account) =>
    provider === 'codex' && account === 'a1'
      ? () => {
          calls += 1
          return Promise.resolve(usage)
        }
      : undefined,
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    poolUsage,
  )
  await controller.usage('codex', 'a1', new AbortController().signal)
  await controller.usage('codex', 'a1', new AbortController().signal)
  assert.equal(calls, 1, 'a plain call reuses the fresh cache')
  await controller.usage('codex', 'a1', new AbortController().signal, true)
  assert.equal(calls, 2, 'a forced call re-checks despite the fresh cache')
})

test('usage(): a forced refresh fires the onUsageForced callback once with (provider, account)', async () => {
  // The plugin wires this to the pool health registry so a manual "Refresh"
  // clears the account's cooldowns; a background poll must not disturb them.
  const forced: string[] = []
  const poolUsage = new PoolUsageTracker(
    () => () => Promise.resolve({ supported: true, windows: [] }),
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    poolUsage,
    {},
    {},
    undefined,
    (provider, account) => {
      forced.push(`${provider}/${account}`)
    },
  )
  const signal = new AbortController().signal
  await controller.usage('codex', 'a1', signal)
  await controller.usage('codex', 'a1', signal, false)
  assert.deepEqual(forced, [], 'an unforced lookup must not fire the callback')
  await controller.usage('codex', 'a1', signal, true)
  assert.deepEqual(forced, ['codex/a1'])
})

test('usage(): badge force preserves inference health while Settings keeps retry-now', async () => {
  const forced: string[] = []
  const poolUsage = new PoolUsageTracker(
    () => () => Promise.resolve({ supported: true, windows: [] }),
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    poolUsage,
    {},
    {},
    undefined,
    (provider, account) => forced.push(`${provider}/${account}`),
  )
  const signal = new AbortController().signal
  await controller.usage('codex', 'a1', signal, false, false)
  assert.deepEqual(forced, [], 'a plain read never clears health')
  await controller.usage('codex', 'a1', signal, true, false)
  assert.deepEqual(forced, [], 'a badge recheck preserves health')
  await controller.usage('codex', 'a1', signal, true)
  assert.deepEqual(forced, ['codex/a1'], 'Settings retains retry-now')
})

test('usage(): a forced refresh fires the callback before the fetch and even when the fetch fails', async () => {
  // A stale cooldown must be lifted even if the re-check itself fails; the
  // next real request re-proves health and re-marks the cooldown if the
  // account is still failing.
  const forced: string[] = []
  const failure = new OAuthEndpointError('usage endpoint error (HTTP 500)', 500)
  // The flag is read INSIDE the fetcher, so a callback that only fired in a
  // `finally` (after the fetch) would leave it false.
  let firedBeforeFetch = false
  const poolUsage = new PoolUsageTracker((provider, account) =>
    provider === 'codex' && account === 'a1'
      ? () => {
          firedBeforeFetch = forced.length > 0
          return Promise.reject(failure)
        }
      : undefined,
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    poolUsage,
    {},
    {},
    undefined,
    (provider, account) => {
      forced.push(`${provider}/${account}`)
    },
  )
  await assert.rejects(
    controller.usage('codex', 'a1', new AbortController().signal, true),
    (error: unknown) => error === failure,
  )
  assert.equal(
    firedBeforeFetch,
    true,
    'the callback had already fired when the fetch ran',
  )
  assert.deepEqual(
    forced,
    ['codex/a1'],
    'the cooldown was lifted before the failing fetch',
  )
})

test('usage(): the controller preserves reset credits and optional lookup errors', async () => {
  let snapshot: ProviderUsage = {
    supported: true,
    windows: [],
    resetCredits: [{ expiresAt: 1791152194306 }],
  }
  const tracker = new PoolUsageTracker(() => async () => snapshot)
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    { codex: unreachableFetcher },
    undefined,
    tracker,
  )
  const signal = new AbortController().signal
  assert.deepEqual(
    (await controller.usage('codex', 'a1', signal)).resetCredits,
    snapshot.resetCredits,
  )
  assert.deepEqual(
    (await controller.usage('codex', 'a1', signal)).resetCredits,
    snapshot.resetCredits,
  )
  snapshot = { supported: true, windows: [], resetCreditsError: 'HTTP 403' }
  assert.equal(
    (await controller.usage('codex', 'a1', signal, true)).resetCreditsError,
    'HTTP 403',
  )
})

test('usage(): with no pool tracker (pool disabled), every call hits the raw fetcher directly', async () => {
  let calls = 0
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    {
      codex: async () => {
        calls += 1
        return { supported: true, windows: [] }
      },
    },
  )
  await controller.usage('codex', 'a1', new AbortController().signal)
  await controller.usage('codex', 'a1', new AbortController().signal)
  assert.equal(
    calls,
    2,
    'unchanged prior behavior when the pool usage cache is unavailable',
  )
})

// Drive the same exact POST route and controller as the browser, with only
// redemption I/O replaced. No provider or credential store participates.
test('reset RPC requires a prepared account-bound ticket and surfaces ambiguous outcomes', async () => {
  let submissions = 0
  let ambiguous = false
  let noop = false
  let invalidations = 0
  const redemption = new ResetRedemption(
    async () => ({
      supported: true,
      plan: 'plus',
      windows: [
        { kind: 'weekly', usedPercent: 92, resetsAt: Date.now() + 120_000 },
      ],
      resetCredits: [{ id: 'credit', expiresAt: Date.now() + 120_000 }],
    }),
    async (account, credit, request, signal) => {
      assert.equal(account, 'a1')
      assert.equal(credit, 'credit')
      assert.match(request, /^[0-9a-f-]{36}$/)
      assert.equal(signal.aborted, false)
      submissions++
      if (noop) return 'nothing_to_reset'
      if (ambiguous) throw new Error('lost response')
      return 'reset'
      return 'reset'
    },
    () => {
      invalidations++
    },
    async (account) => account,
  )
  const controller = new SubscriptionsAuthController(
    new OAuthFlowManager(),
    new DeviceFlowManager(),
    () => {},
    () => undefined,
    {},
    undefined,
    undefined,
    {},
    {},
    redemption,
  )
  const ctx = new Context()
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  registerAuthRpc(ctx, controller, {
    speed: async () => ({ tier: 'standard', fastModels: [] }),
    setSpeed: async () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(fake.registered(), 'the reset routes were registered')
  const signal = new AbortController().signal
  const unprepared = await fake.handler(
    'consumeReset',
    { account: 'a1', ticket: 'invented' },
    signal,
  )
  assert.equal(unprepared.ok, false)
  assert.equal(submissions, 0)
  const invalid = await fake.handler('prepareReset', { account: '' }, signal)
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.equal(invalid.error.code, 'bad-request')
  const prepared = await fake.handler('prepareReset', { account: 'a1' }, signal)
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  const confirmation = prepared.value as {
    ticket: string
    weeklyUsedPercent: number
    expiresAt: number
  }
  assert.equal(confirmation.weeklyUsedPercent, 92)
  assert.ok(confirmation.expiresAt > Date.now())
  assert.deepEqual(
    await fake.handler(
      'consumeReset',
      { account: 'a1', ticket: confirmation.ticket },
      signal,
    ),
    { ok: true, value: { ok: true, outcome: 'reset' } },
  )
  assert.equal(submissions, 1)
  assert.equal(invalidations, 1)
  const again = await fake.handler('prepareReset', { account: 'a1' }, signal)
  assert.equal(again.ok, true)
  if (!again.ok) return
  noop = true
  assert.deepEqual(
    await fake.handler(
      'consumeReset',
      { account: 'a1', ticket: (again.value as { ticket: string }).ticket },
      signal,
    ),
    { ok: true, value: { ok: true, outcome: 'nothing_to_reset' } },
  )
  assert.equal(invalidations, 2)
  // The no-op did not park the account, so a later reset can be prepared.
  noop = false
  ambiguous = true
  const third = await fake.handler('prepareReset', { account: 'a1' }, signal)
  assert.equal(third.ok, true)
  if (!third.ok) return
  const failed = await fake.handler(
    'consumeReset',
    { account: 'a1', ticket: (third.value as { ticket: string }).ticket },
    signal,
  )
  assert.equal(failed.ok, false)
  if (!failed.ok) assert.match(failed.error.message, /Do not retry or restart/)
  const blocked = await fake.handler('prepareReset', { account: 'a1' }, signal)
  assert.equal(blocked.ok, false)
  if (!blocked.ok) assert.match(blocked.error.message, /uncertain/)
  assert.equal(submissions, 3)
  assert.equal(invalidations, 3)
})
