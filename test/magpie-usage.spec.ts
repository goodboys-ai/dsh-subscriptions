import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MAGPIE_BASE_URL,
  fetchMagpieUsage,
  magpieHelloURL,
  magpieRequiresCredential,
  normalizeMagpieBaseURL,
  probeMagpie,
} from '../src/providers/magpie-usage.js'
import {
  displayStartPercent,
  elapsedPercent,
} from '../src/client/usage-pace.js'

const quotaFixture = {
  object: 'list',
  data: [
    {
      provider: 'claude',
      name: 'Claude Code',
      kind: 'subscription',
      plan: 'ultra',
      user: 'person@example.invalid',
      windows: [
        {
          name: '5 hours',
          used: 25,
          remaining: 75,
          resetsAt: '2026-11-23T18:00:00Z',
        },
        { name: '7 days · Fable', used: 10, remaining: 90 },
        { name: 'Extra usage', used: 100, remaining: 0, text: true },
        { name: 'Unlimited', used: 0, remaining: 100, unlimited: true },
      ],
      readAt: '2026-11-23T12:00:00Z',
      lastServedAt: '2026-11-23T13:00:00Z',
    },
    {
      provider: 'claude',
      name: 'Claude Code',
      kind: 'subscription',
      plan: 'team',
      user: 'second@example.invalid',
      windows: [{ name: '5 hours', used: 60, remaining: 40 }],
      readAt: '2026-11-23T10:00:00Z',
    },
    {
      provider: 'codex',
      name: 'Codex',
      kind: 'subscription',
      plan: 'pro',
      alias: 'Work',
      last: true,
      windows: [
        { name: '7 days', used: 50, remaining: 50 },
        {
          name: 'Shared · 5 hours',
          used: 20,
          remaining: 80,
          pool: 'Shared',
        },
        {
          name: 'Premium requests',
          used: 75,
          remaining: 25,
          pool: 'Shared',
        },
        {
          name: 'Image generation',
          used: 0,
          remaining: 100,
          text: true,
          lane: 'images',
        },
        { name: 'Wallet', used: 0, remaining: 100, balance: 12 },
        { name: 'Broken', used: '25', remaining: 75 },
      ],
      readAt: '2026-11-23T11:00:00Z',
      lastServedAt: '2026-11-23T14:00:00Z',
    },
  ],
}

test('Magpie groups accounts by actual provider and windows by model or pool', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-23T13:00:00Z'))
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), `${DEFAULT_MAGPIE_BASE_URL}/magpie/quotas`)
    const headers = init?.headers as Record<string, string>
    assert.equal(headers.authorization, undefined)
    assert.equal(init?.redirect, 'error')
    return Response.json(quotaFixture)
  }) as typeof fetch

  assert.deepEqual(
    await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http),
    {
      supported: true,
      providers: [
        {
          id: 'codex',
          name: 'Codex',
          accounts: [
            {
              key: 'subscription:Work:pro',
              kind: 'subscription',
              account: 'Work',
              supported: true,
              windows: [
                {
                  kind: 'weekly',
                  usedPercent: 50,
                  fixedWindow: true,
                  windowDurationMs: 7 * 86_400_000,
                },
                {
                  kind: 'session',
                  scope: 'Shared',
                  usedPercent: 20,
                  fixedWindow: true,
                  windowDurationMs: 5 * 60 * 60_000,
                },
                {
                  kind: 'other',
                  scope: 'Premium requests · Shared',
                  usedPercent: 75,
                },
              ],
              credits: [{ label: 'Wallet', text: '12', kind: 'balance' }],
              plan: 'pro',
              observedAt: Date.parse('2026-11-23T11:00:00Z'),
            },
          ],
        },
        {
          id: 'claude',
          name: 'Claude Code',
          accounts: [
            {
              key: 'subscription:person@example.invalid:ultra',
              kind: 'subscription',
              account: 'person@example.invalid',
              supported: true,
              windows: [
                {
                  kind: 'session',
                  usedPercent: 25,
                  resetsAt: Date.parse('2026-11-23T18:00:00Z'),
                  fixedWindow: true,
                  windowDurationMs: 5 * 60 * 60_000,
                },
                {
                  kind: 'weekly',
                  scope: 'Fable',
                  usedPercent: 10,
                  fixedWindow: true,
                  windowDurationMs: 7 * 86_400_000,
                },
              ],
              plan: 'ultra',
              observedAt: Date.parse('2026-11-23T12:00:00Z'),
            },
            {
              key: 'subscription:second@example.invalid:team',
              kind: 'subscription',
              account: 'second@example.invalid',
              supported: true,
              windows: [
                {
                  kind: 'session',
                  usedPercent: 60,
                  fixedWindow: true,
                  windowDurationMs: 5 * 60 * 60_000,
                },
              ],
              plan: 'team',
              observedAt: Date.parse('2026-11-23T10:00:00Z'),
            },
          ],
        },
      ],
    },
  )
})

test('Magpie accepts a bare list and keeps per-account failures free of provider text', async () => {
  const secret = 'vendor-secret-and-customer-text'
  const http = (async () =>
    Response.json([
      {
        provider: 'claude',
        name: 'Claude Code',
        kind: 'subscription',
        user: 'person@example.invalid',
        asOf: '2026-11-23T10:00:00Z',
        readError: secret,
        windows: [{ name: '7 days', used: 40, remaining: 60 }],
      },
    ])) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, 'http://localhost:3425', http)
  const account = usage.providers?.[0]?.accounts[0]
  assert.equal(account?.stale, true)
  assert.equal(account?.readFailed, true)
  assert.equal(account?.observedAt, Date.parse('2026-11-23T10:00:00Z'))
  assert.deepEqual(account?.windows, [
    {
      kind: 'weekly',
      usedPercent: 40,
      fixedWindow: true,
      windowDurationMs: 7 * 86_400_000,
    },
  ])
  assert.ok(!JSON.stringify(usage).includes(secret))
})

test('Magpie asOf supplies observation time without forcing a fresh read stale', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-23T12:00:00Z'))
  const http = (async () =>
    Response.json([
      {
        provider: 'agy-cli',
        name: 'Antigravity',
        kind: 'subscription',
        asOf: '2026-11-23T12:00:00Z',
        readAt: '2026-11-23T12:00:00Z',
        windows: [{ name: '5 hours', used: 20, remaining: 80 }],
      },
    ])) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const account = usage.providers?.[0]?.accounts[0]
  assert.equal(account?.observedAt, Date.parse('2026-11-23T12:00:00Z'))
  assert.equal(account?.stale, undefined)
  assert.equal(account?.readFailed, undefined)
})

test('Magpie account keys do not collide with plan suffixes', async () => {
  const http = (async () =>
    Response.json([
      {
        provider: 'codex',
        kind: 'subscription',
        user: 'person@example.invalid',
        plan: '2',
        windows: [],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        user: 'person@example.invalid',
        windows: [],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        user: 'person@example.invalid',
        windows: [],
      },
    ])) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const keys =
    usage.providers?.[0]?.accounts.map((account) => account.key) ?? []
  assert.deepEqual(keys, [
    'subscription:person@example.invalid:2',
    'subscription:person@example.invalid',
    'subscription:person@example.invalid:3',
  ])
  assert.equal(new Set(keys).size, keys.length)
})

test('Magpie rejects control characters and oversized gateway display text', async () => {
  const oversized = 'x'.repeat(1001)
  const http = (async () =>
    Response.json({
      data: [
        {
          provider: 'codex',
          name: oversized,
          kind: 'subscription',
          user: 'person@example.invalid',
          alias: 'bad\nalias',
          plan: oversized,
          balance: oversized,
          error: oversized,
          windows: [
            {
              name: 'Credits',
              display: oversized,
              label: 'bad\nlabel',
              unit: 'bad\nunit',
              text: true,
            },
          ],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const provider = usage.providers?.[0]
  const account = provider?.accounts[0]
  assert.equal(provider?.name, 'codex')
  assert.equal(account?.account, 'person@example.invalid')
  assert.equal(account?.plan, undefined)
  assert.equal(account?.credits, undefined)
  assert.equal(
    account?.readFailed,
    true,
    'long errors still mark the read failed',
  )
  assert.ok(!JSON.stringify(usage).includes(oversized))
  assert.ok(!JSON.stringify(usage).includes('bad\n'))
})

test('Magpie preserves balances, split credits, text rows, and counted allowances', async () => {
  const http = (async () =>
    Response.json({
      data: [
        {
          provider: 'codex',
          name: 'Codex',
          kind: 'subscription',
          balance: '4321.00 credits',
          windows: [
            {
              name: 'Image generation',
              display: 'Unknown',
              text: true,
              lane: 'images',
            },
            {
              name: 'Requests',
              amount: 250,
              limit: 500,
              unit: 'credits',
              used: 50,
            },
          ],
        },
        {
          provider: 'deepseek',
          name: 'DeepSeek',
          kind: 'balance',
          balance: '$12.34',
          balanceSplit: [
            { label: 'Granted', text: '$5.00' },
            { label: 'Topped up', text: '$7.34' },
          ],
          windows: [],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const codex = usage.providers?.find((provider) => provider.id === 'codex')
    ?.accounts[0]
  assert.deepEqual(codex?.credits, [
    { text: '4321.00 credits', kind: 'balance' },
    { label: 'Image generation', text: 'Unknown', kind: 'text' },
    { label: 'Requests', text: '250 / 500 credits', kind: 'text' },
  ])
  assert.equal(codex?.windows?.length, 1)
  const deepseek = usage.providers?.find(
    (provider) => provider.id === 'deepseek',
  )?.accounts[0]
  assert.deepEqual(deepseek?.credits, [
    { text: '$12.34', kind: 'balance' },
    { label: 'Granted', text: '$5.00', kind: 'balance' },
    { label: 'Topped up', text: '$7.34', kind: 'balance' },
  ])
  assert.deepEqual(deepseek?.windows, [])
})

test('Magpie numeric periods enable pace while Month stays display-only', async (t) => {
  const now = Date.parse('2026-11-23T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const http = (async () =>
    Response.json({
      data: [
        {
          provider: 'fixture',
          name: 'Fixture',
          kind: 'subscription',
          windows: [
            {
              name: '5 hours',
              used: 1,
              resetsAt: new Date(now + 2 * 60 * 60_000).toISOString(),
            },
            {
              name: '7 days',
              used: 2,
              resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
            },
            {
              name: 'Video · 24 hours',
              used: 3,
              resetsAt: new Date(now + 6 * 60 * 60_000).toISOString(),
            },
            {
              name: 'Month',
              used: 4,
              resetsAt: new Date(now + 10 * 86_400_000).toISOString(),
            },
            {
              name: 'Cursor Models',
              used: 5,
              resetsAt: new Date(now + 86_400_000).toISOString(),
            },
            { name: '5 hours', used: 6, resetSecs: 7200 },
            {
              name: '5 hours',
              used: 7,
              startsAt: new Date(now - 60 * 60_000).toISOString(),
              resetsAt: new Date(now + 2 * 60 * 60_000).toISOString(),
            },
          ],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const windows = usage.providers?.[0]?.accounts[0]?.windows ?? []
  assert.equal(windows.length, 7)
  assert.deepEqual(windows[0], {
    kind: 'session',
    usedPercent: 1,
    resetsAt: now + 2 * 60 * 60_000,
    fixedWindow: true,
    windowDurationMs: 5 * 60 * 60_000,
  })
  assert.equal(windows[1]?.fixedWindow, true)
  assert.equal(windows[1]?.windowDurationMs, 7 * 86_400_000)
  assert.equal(windows[2]?.fixedWindow, true)
  assert.equal(windows[2]?.windowDurationMs, 24 * 60 * 60_000)
  assert.equal(windows[3]?.displayStartsAt, now - 20 * 86_400_000)
  assert.equal(windows[3]?.fixedWindow, undefined)
  assert.equal(windows[4]?.resetsAt, now + 86_400_000)
  assert.equal(windows[4]?.displayStartsAt, undefined)
  assert.equal(windows[5]?.resetsAt, now + 2 * 60 * 60_000)
  assert.equal(windows[5]?.fixedWindow, true)
  assert.equal(windows[6]?.startsAt, now - 60 * 60_000)
  assert.equal(windows[6]?.fixedWindow, undefined)
  assert.equal(elapsedPercent(windows[0]!, now), 60)
  assert.equal(displayStartPercent(windows[0]!, now), undefined)
  assert.equal(elapsedPercent(windows[3]!, now), undefined)
  assert.ok(Math.abs((elapsedPercent(windows[6]!, now) ?? 0) - 100 / 3) < 1e-9)
})

test('5h and 7d shorthand retain fixed pace metadata', async (t) => {
  const now = Date.parse('2026-11-23T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const http = (async () =>
    Response.json({
      data: [
        {
          provider: 'fixture',
          name: 'Fixture',
          kind: 'subscription',
          windows: [
            {
              name: '5h',
              used: 10,
              resetsAt: new Date(now + 2 * 60 * 60_000).toISOString(),
            },
            {
              name: '7d',
              used: 20,
              resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
            },
          ],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const windows = usage.providers?.[0]?.accounts[0]?.windows ?? []
  assert.equal(windows[0]?.windowDurationMs, 5 * 60 * 60_000)
  assert.equal(windows[1]?.windowDurationMs, 7 * 86_400_000)
  assert.equal(windows[0]?.fixedWindow, true)
  assert.equal(windows[1]?.fixedWindow, true)
  assert.equal(elapsedPercent(windows[0]!, now), 60)
  assert.ok(
    Math.abs((elapsedPercent(windows[1]!, now) ?? 0) - (4 / 7) * 100) < 1e-9,
  )
})

test('bare Session and Weekly labels never invent fixed pace windows', async () => {
  const now = Date.now()
  const http = (async () =>
    Response.json({
      data: [
        {
          provider: 'fixture',
          name: 'Fixture',
          kind: 'subscription',
          windows: [
            {
              name: 'Session',
              used: 10,
              resetsAt: new Date(now + 60_000).toISOString(),
            },
            {
              name: 'Weekly',
              used: 20,
              resetsAt: new Date(now + 60_000).toISOString(),
            },
          ],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, http)
  const windows = usage.providers?.[0]?.accounts[0]?.windows ?? []
  assert.equal(windows.length, 2)
  for (const window of windows) {
    assert.equal(window.fixedWindow, undefined)
    assert.equal(window.windowDurationMs, undefined)
    assert.equal(window.displayStartsAt, undefined)
    assert.equal(elapsedPercent(window), undefined)
  }
})

test('Magpie normalizes remote base URLs and sends only the gateway key', async () => {
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(
      String(url),
      'https://gateway.example.invalid/proxy/v1/magpie/quotas',
    )
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer gateway-secret',
    )
    return Response.json({ data: [] })
  }) as typeof fetch
  assert.deepEqual(
    await fetchMagpieUsage(
      'gateway-secret',
      'https://gateway.example.invalid/proxy/',
      http,
    ),
    { supported: true, providers: [] },
  )
  assert.equal(
    normalizeMagpieBaseURL('https://gateway.example.invalid/v1/'),
    'https://gateway.example.invalid/v1',
  )
  assert.equal(magpieRequiresCredential(DEFAULT_MAGPIE_BASE_URL), false)
  assert.equal(
    magpieRequiresCredential('https://gateway.example.invalid/v1'),
    true,
  )
})

test('Magpie rejects unsafe base URLs and requires a key off loopback', async () => {
  for (const baseURL of [
    'file:///tmp/magpie',
    'https://key@gateway.example.invalid/v1',
    'https://gateway.example.invalid/v1?key=secret',
    'https://gateway.example.invalid/v1#secret',
  ]) {
    assert.throws(() => normalizeMagpieBaseURL(baseURL), /baseURL/)
  }
  await assert.rejects(
    () =>
      fetchMagpieUsage(
        undefined,
        'https://gateway.example.invalid/v1',
        (async () => {
          throw new Error('must not fetch')
        }) as typeof fetch,
      ),
    /not configured/,
  )
  let fetched = false
  await assert.rejects(
    () =>
      fetchMagpieUsage(
        'gateway-secret',
        'http://gateway.example.invalid/v1',
        (async () => {
          fetched = true
          return Response.json({ data: [] })
        }) as typeof fetch,
      ),
    /requires HTTPS/,
  )
  assert.equal(
    fetched,
    false,
    'a remote cleartext gateway must not receive the key',
  )
})

test('Magpie HTTP and malformed-body errors do not quote secrets', async () => {
  const secret = 'gateway-secret'
  const denied = (async () =>
    new Response(secret, { status: 403 })) as typeof fetch
  await assert.rejects(
    () =>
      fetchMagpieUsage(secret, 'https://gateway.example.invalid/v1', denied),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /HTTP 403/)
      assert.ok(!error.message.includes(secret))
      return true
    },
  )
  const malformed = (async () => new Response(secret)) as typeof fetch
  await assert.rejects(
    () => fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, malformed),
    (error) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Magpie usage response is not JSON')
      assert.ok(!error.message.includes(secret))
      return true
    },
  )
})

test('Magpie reports unsupported gateways and isolated empty account failures', async () => {
  const missing = (async () =>
    new Response('', { status: 404 })) as typeof fetch
  assert.deepEqual(
    await fetchMagpieUsage(undefined, DEFAULT_MAGPIE_BASE_URL, missing),
    { supported: false },
  )
  const failed = (async () =>
    Response.json({
      data: [
        {
          provider: 'codex',
          name: 'Codex',
          kind: 'subscription',
          user: 'person@example.invalid',
          error: 'provider-controlled-secret',
          windows: [],
        },
      ],
    })) as typeof fetch
  const usage = await fetchMagpieUsage(
    undefined,
    DEFAULT_MAGPIE_BASE_URL,
    failed,
  )
  assert.equal(usage.providers?.[0]?.accounts[0]?.readFailed, true)
  assert.deepEqual(usage.providers?.[0]?.accounts[0]?.windows, [])
  assert.ok(!JSON.stringify(usage).includes('provider-controlled-secret'))
})

test('Magpie probe identifies only a loopback Magpie service', async () => {
  const calls: string[] = []
  const http = (async (url: string | URL | Request) => {
    calls.push(String(url))
    return Response.json({ name: 'magpie', version: '0.1.4340' })
  }) as typeof fetch
  assert.equal(await probeMagpie(DEFAULT_MAGPIE_BASE_URL, http), true)
  assert.deepEqual(calls, ['http://127.0.0.1:3425/api/hello'])
  assert.equal(
    await probeMagpie('https://gateway.example.invalid/v1', http),
    false,
  )
  assert.equal(calls.length, 1, 'a remote probe must not send a request')
  assert.equal(
    magpieHelloURL('http://127.0.0.1:3425/proxy/v1'),
    'http://127.0.0.1:3425/proxy/api/hello',
  )
  assert.equal(await probeMagpie('http://127.0.0.1:3425/proxy/v1', http), true)
  assert.deepEqual(calls, [
    'http://127.0.0.1:3425/api/hello',
    'http://127.0.0.1:3425/proxy/api/hello',
  ])
  const wrongService = (async () =>
    Response.json({ name: 'other' })) as typeof fetch
  assert.equal(await probeMagpie(DEFAULT_MAGPIE_BASE_URL, wrongService), false)
})
