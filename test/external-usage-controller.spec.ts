import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ExternalUsageController } from '../src/providers/external-usage-controller.js'

test('usage-only status reports configured refs without returning their values', async () => {
  const refs = new Map([['OPENCODE_GO_API_KEY', 'go-secret']])
  const controller = new ExternalUsageController(
    async (name) => {
      const value = refs.get(name)
      return value === undefined ? undefined : { value }
    },
    (async () => {
      throw new Error('Magpie is offline in this fixture')
    }) as typeof fetch,
  )
  assert.deepEqual(await controller.status(), {
    'opencode-go': { configured: true },
    'kimi-code': { configured: false },
    minimax: { configured: false },
    'minimax-cn': { configured: false },
    'ollama-cloud': { configured: false },
    magpie: { configured: false },
  })
  assert.ok(!JSON.stringify(await controller.status()).includes('go-secret'))
  await assert.rejects(() => controller.usage('kimi-code'), /not configured/)
})

test('Kimi Code resolves the credential name used by the DSH base install', async () => {
  const seen: string[] = []
  const controller = new ExternalUsageController(async (name) => {
    seen.push(name)
    return name === 'KIMI_CODING_API_KEY' ? { value: 'kimi-secret' } : undefined
  })
  assert.deepEqual((await controller.status())['kimi-code'], {
    configured: true,
  })
  assert.ok(seen.includes('KIMI_CODING_API_KEY'))
  assert.ok(!JSON.stringify(await controller.status()).includes('kimi-secret'))
})

test('Kimi Code usage sends the resolved key to the Kimi usages endpoint', async () => {
  let calls = 0
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    calls += 1
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer kimi-secret',
    )
    assert.equal(init?.redirect, 'error')
    if (String(url) === 'https://api.kimi.com/coding/v1/me')
      return new Response('profile failure omitted', { status: 503 })
    assert.equal(String(url), 'https://api.kimi.com/coding/v1/usages')
    return Response.json({
      usages: {
        limit_7d: { usedRatio: 0.25, resetAt: '2026-10-01T00:00:00Z' },
      },
    })
  }) as typeof fetch
  const controller = new ExternalUsageController(async (name) => {
    assert.equal(name, 'KIMI_CODING_API_KEY')
    return { value: 'kimi-secret' }
  }, http)
  assert.deepEqual(await controller.usage('kimi-code'), {
    supported: true,
    plan: 'Kimi Code',
    windows: [
      {
        kind: 'weekly',
        usedPercent: 25,
        fixedWindow: true,
        windowDurationMs: 604_800_000,
        resetsAt: Date.parse('2026-10-01T00:00:00Z'),
      },
    ],
  })
  assert.equal(calls, 2, 'the optional profile failure does not hide usage')
})

test('Kimi controller results never reflect the credential through display fields', async () => {
  const secret = 'kimi-secret'
  const http = (async (url: string | URL | Request) => {
    if (String(url) === 'https://api.kimi.com/coding/v1/me')
      return Response.json({ user_level_name: secret })
    return Response.json({
      usages: { limit_5h: { used_ratio: 0.25 } },
      user: { membership: { level: secret } },
      boosterWallet: {
        status: 'STATUS_ACTIVE',
        balance: { type: 'BOOSTER', amountLeft: 1200 },
        monthlyChargeLimit: { currency: `CNY-${secret}` },
      },
    })
  }) as typeof fetch
  const controller = new ExternalUsageController(
    async () => ({ value: secret }),
    http,
  )
  const result = await controller.usage('kimi-code')
  assert.equal(result.plan, 'Kimi Code')
  assert.deepEqual(result.credits, [
    { label: 'Extra Usage', text: '0.01', kind: 'balance' },
  ])
  assert.ok(!JSON.stringify(result).includes(secret))
})

test('MiniMax regions resolve subscription refs and forward cancellation', async () => {
  const signal = new AbortController().signal
  for (const [source, ref, domain] of [
    ['minimax', 'MINIMAX_API_KEY', 'io'],
    ['minimax-cn', 'MINIMAX_CN_API_KEY', 'cn'],
  ] as const) {
    const http = (async (url: string | URL | Request, init?: RequestInit) => {
      assert.equal(
        String(url),
        `https://www.minimax.${domain}/v1/token_plan/remains`,
      )
      assert.equal(init?.signal, signal)
      assert.equal(
        (init?.headers as Record<string, string>).authorization,
        'Bearer secret',
      )
      return Response.json({
        model_remains: [
          {
            model_name: 'M',
            current_interval_total_count: 100,
            current_interval_usage_count: 25,
          },
        ],
      })
    }) as typeof fetch
    const controller = new ExternalUsageController(
      async (name) => (name === ref ? { value: 'secret' } : undefined),
      http,
    )
    assert.equal((await controller.status())[source].configured, true)
    assert.ok(!JSON.stringify(await controller.status()).includes('secret'))
    assert.equal(
      (await controller.usage(source, signal)).windows![0]!.usedPercent,
      75,
    )
  }
})

test('usage-only keys are resolved on every read so DSH credential changes take effect', async () => {
  let key = 'first'
  const headers: string[] = []
  const http = (async (_url: string | URL | Request, init?: RequestInit) => {
    headers.push((init?.headers as Record<string, string>).authorization)
    return Response.json({ usage: { rolling: { percent: 10 } } })
  }) as typeof fetch
  const controller = new ExternalUsageController(
    async () => ({ value: key }),
    http,
  )
  await controller.usage('opencode-go')
  key = 'second'
  await controller.usage('opencode-go')
  assert.deepEqual(headers, ['Bearer first', 'Bearer second'])
})

test('MiniMax returns the standard model beside video for both regions', async () => {
  // Shaped after the public MiniMax-AI/cli quota fixtures: the standard model
  // carries explicit remaining percentages with zero counts, video carries counts.
  const start = Date.now() - 3_600_000
  const body = {
    base_resp: { status_code: 0 },
    model_remains: [
      {
        model_name: 'general',
        start_time: start,
        end_time: start + 18_000_000,
        weekly_start_time: start,
        weekly_end_time: start + 604_800_000,
        current_interval_total_count: 0,
        current_interval_usage_count: 0,
        current_interval_remaining_percent: 94,
        current_weekly_total_count: 0,
        current_weekly_usage_count: 0,
        current_weekly_remaining_percent: 98,
      },
      {
        model_name: 'video',
        start_time: start,
        end_time: start + 86_400_000,
        weekly_start_time: start,
        weekly_end_time: start + 604_800_000,
        current_interval_total_count: 3,
        current_interval_usage_count: 3,
        current_interval_remaining_percent: 100,
        current_weekly_total_count: 21,
        current_weekly_usage_count: 21,
        current_weekly_remaining_percent: 100,
      },
    ],
  }
  for (const [source, ref] of [
    ['minimax', 'MINIMAX_API_KEY'],
    ['minimax-cn', 'MINIMAX_CN_API_KEY'],
  ] as const) {
    const http = (async () => Response.json(body)) as typeof fetch
    const controller = new ExternalUsageController(
      async (name) => (name === ref ? { value: 'secret' } : undefined),
      http,
    )
    const usage = await controller.usage(source)
    assert.deepEqual(
      usage.windows!.map((w) => `${w.scope}/${w.kind}=${w.usedPercent}`),
      [
        'general/session=6',
        'general/weekly=2',
        'video/other=0',
        'video/weekly=0',
      ],
    )
    assert.ok(!JSON.stringify(usage).includes('secret'))
  }
})

test('Ollama Cloud honors a custom credential ref override', async () => {
  const seen: string[] = []
  const controller = new ExternalUsageController(
    async (name) => {
      seen.push(name)
      return name === 'CUSTOM_OLLAMA_REF' ? { value: 'k' } : undefined
    },
    (async () => {
      throw new Error('Magpie is offline in this fixture')
    }) as typeof fetch,
    { 'ollama-cloud': 'CUSTOM_OLLAMA_REF' },
  )
  assert.deepEqual(await controller.status(), {
    'opencode-go': { configured: false },
    'kimi-code': { configured: false },
    minimax: { configured: false },
    'minimax-cn': { configured: false },
    'ollama-cloud': { configured: true },
    magpie: { configured: false },
  })
  assert.ok(seen.includes('CUSTOM_OLLAMA_REF'))
})

test('usage snapshots ref and host before the first await', async () => {
  // Regression for the cross-save race: a slow credential resolver must
  // not let a mid-flight save send the old ref's key to the new host.
  const seen: { url: string; auth: string }[] = []
  const controller = new ExternalUsageController(
    async (name) => {
      if (name === 'SLOW') {
        await new Promise((resolve) => setTimeout(resolve, 30))
        return { value: 'slow-key' }
      }
      return { value: 'fast-key' }
    },
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        auth: String((init?.headers as Record<string, string>).authorization),
      })
      return Response.json({
        included: { balance_usd: 50, allowance_usd: 100 },
      })
    }) as typeof fetch,
    { 'ollama-cloud': 'SLOW' },
    'http://host-a/api',
  )
  const first = controller.usage('ollama-cloud')
  // Save switches host and ref while the first resolve is still pending.
  ;(controller as unknown as { refs: Record<string, () => string> }).refs[
    'ollama-cloud'
  ] = () => 'FAST'
  ;(controller as unknown as { ollamaBaseURL: () => string }).ollamaBaseURL =
    () => 'http://host-b/api'
  const second = controller.usage('ollama-cloud')
  await first
  await second
  // Pairings must hold regardless of completion order: the first call
  // keeps slow-key on the old host; the second rides the new pairing.
  assert.deepEqual(
    seen.find((call) => call.url === 'http://host-a/api/balance'),
    { url: 'http://host-a/api/balance', auth: 'Bearer slow-key' },
  )
  assert.deepEqual(
    seen.find((call) => call.url === 'http://host-b/api/balance'),
    { url: 'http://host-b/api/balance', auth: 'Bearer fast-key' },
  )
})

test('Magpie discovers a keyless loopback gateway before reading quotas', async () => {
  const calls: string[] = []
  const signal = new AbortController().signal
  const controller = new ExternalUsageController(async () => undefined, (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push(String(url))
    if (String(url).endsWith('/api/hello')) {
      return Response.json({ name: 'magpie', version: '0.1.4340' })
    }
    assert.equal(String(url), 'http://127.0.0.1:3425/v1/magpie/quotas')
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(init?.signal?.aborted, false)
    return Response.json({ data: [] })
  }) as typeof fetch)
  assert.equal((await controller.status()).magpie.configured, true)
  assert.equal(
    (await controller.status()).magpie.configured,
    true,
    'a fresh probe is reused instead of repeating the request',
  )
  assert.deepEqual(await controller.usage('magpie', signal), {
    supported: true,
    providers: [],
  })
  assert.deepEqual(calls, [
    'http://127.0.0.1:3425/api/hello',
    'http://127.0.0.1:3425/v1/magpie/quotas',
  ])
})

test('Magpie manual remote usage uses asked=1 with its custom ref and cancellation', async () => {
  const signal = new AbortController().signal
  let calls = 0
  const controller = new ExternalUsageController(
    async (name) =>
      name === 'CUSTOM_MAGPIE_REF' ? { value: 'gateway-secret' } : undefined,
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls += 1
      assert.equal(
        String(url),
        'https://gateway.example.invalid/v1/magpie/quotas?asked=1',
      )
      assert.equal(
        (init?.headers as Record<string, string>).authorization,
        'Bearer gateway-secret',
      )
      assert.ok(init?.signal instanceof AbortSignal)
      assert.equal(init?.signal?.aborted, false)
      return Response.json({ data: [] })
    }) as typeof fetch,
    { magpie: 'CUSTOM_MAGPIE_REF' },
    undefined,
    'https://gateway.example.invalid/v1',
  )
  assert.equal((await controller.status()).magpie.configured, true)
  assert.equal(calls, 0, 'a configured remote key needs no loopback probe')
  await controller.usage('magpie', signal, true)
  assert.equal(calls, 1)
})

test('Magpie explicit refreshes share one asked=1 round per minute across connections', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const urls: string[] = []
  const controller = new ExternalUsageController(
    async () => ({ value: 'gateway-secret' }),
    (async (url: string | URL | Request) => {
      urls.push(String(url))
      return Response.json({ data: [] })
    }) as typeof fetch,
    { magpie: 'CUSTOM_MAGPIE_REF' },
    undefined,
    'https://gateway.example.invalid/v1',
  )
  const signal = new AbortController().signal
  await controller.usage('magpie', signal, true)
  await controller.usage('magpie', signal, true)
  assert.deepEqual(urls, [
    'https://gateway.example.invalid/v1/magpie/quotas?asked=1',
    'https://gateway.example.invalid/v1/magpie/quotas',
  ])
  t.mock.timers.tick(60_000)
  await controller.usage('magpie', signal, true)
  assert.equal(
    urls[2],
    'https://gateway.example.invalid/v1/magpie/quotas?asked=1',
  )
})
