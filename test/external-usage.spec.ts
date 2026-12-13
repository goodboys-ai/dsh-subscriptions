import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fetchKimiCodeUsage,
  fetchOllamaUsage,
  fetchOpenCodeGoUsage,
} from '../src/providers/external-usage.js'

test('OpenCode Go usage maps all three windows and sends the key only upstream', async () => {
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'https://opencode.ai/zen/go/v1/usage')
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer secret',
    )
    assert.equal(init?.redirect, undefined)
    return Response.json({
      usage: {
        rolling: {
          status: 'ok',
          percent: 25,
          resetsAt: '2026-09-28T08:00:00Z',
        },
        weekly: { status: 'ok', percent: 50, resetsAt: '2026-10-01T00:00:00Z' },
        monthly: {
          status: 'ok',
          percent: 75,
          resetsAt: '2026-10-28T00:00:00Z',
        },
      },
    })
  }) as typeof fetch
  assert.deepEqual(await fetchOpenCodeGoUsage('secret', http), {
    supported: true,
    plan: 'OpenCode Go',
    windows: [
      {
        kind: 'session',
        usedPercent: 25,
        fixedWindow: true,
        windowDurationMs: 18_000_000,
        resetsAt: Date.parse('2026-09-28T08:00:00Z'),
      },
      {
        kind: 'weekly',
        usedPercent: 50,
        fixedWindow: true,
        windowDurationMs: 604_800_000,
        resetsAt: Date.parse('2026-10-01T00:00:00Z'),
      },
      {
        kind: 'other',
        scope: 'Monthly',
        usedPercent: 75,
        resetsAt: Date.parse('2026-10-28T00:00:00Z'),
        displayStartsAt: Math.min(
          Date.parse('2026-10-28T00:00:00Z') - 30 * 86_400_000,
          Date.now(),
        ),
      },
    ],
  })
})

test('OpenCode Go HTTP errors do not disclose the key', async () => {
  const http = (async () => new Response('', { status: 401 })) as typeof fetch
  await assert.rejects(
    () => fetchOpenCodeGoUsage('go-secret', http),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /HTTP 401/)
      assert.ok(!error.message.includes('go-secret'))
      return true
    },
  )
})

test('OpenCode Go rejects a malformed response instead of showing empty quota', async () => {
  const http = (async () =>
    Response.json({ usage: { rolling: { percent: '25' } } })) as typeof fetch
  await assert.rejects(
    () => fetchOpenCodeGoUsage('secret', http),
    /no valid windows/,
  )
})

test('Kimi Code usage maps present ratio pools and tolerates absent windows', async () => {
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer sk-kimi-secret',
    )
    assert.equal(init?.redirect, 'error')
    if (url === 'https://api.kimi.com/coding/v1/me') return Response.json({})
    assert.equal(url, 'https://api.kimi.com/coding/v1/usages')
    return Response.json({
      usages: {
        limit_5h: { used_ratio: 0, reset_time: '2026-09-28T08:00:00Z' },
        limit_month_total: {
          used_ratio: 0.42,
          reset_time: '2026-10-17T00:00:00Z',
        },
        limit_month_code: {
          used_ratio: 0.7,
          reset_time: '2026-10-17T00:00:00Z',
        },
      },
    })
  }) as typeof fetch
  assert.deepEqual(await fetchKimiCodeUsage('sk-kimi-secret', http), {
    supported: true,
    plan: 'Kimi Code',
    windows: [
      {
        kind: 'session',
        usedPercent: 0,
        resetsAt: Date.parse('2026-09-28T08:00:00Z'),
      },
      {
        kind: 'other',
        scope: 'Monthly',
        usedPercent: 42,
        resetsAt: Date.parse('2026-10-17T00:00:00Z'),
        displayStartsAt: Math.min(
          Date.parse('2026-10-17T00:00:00Z') - 30 * 86_400_000,
          Date.now(),
        ),
      },
    ],
  })
})

test('Kimi Code exposes plan and wallet, accepts numeric strings, and never clamps ratios', async () => {
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer key',
    )
    if (url === 'https://api.kimi.com/coding/v1/me')
      return Response.json({ user_level_name: 'Allegretto' })
    assert.equal(url, 'https://api.kimi.com/coding/v1/usages')
    return Response.json({
      usages: {
        limit_5h: { used_ratio: '0.25' },
        // Out-of-range strings stay invalid; they are not clamped to 100%.
        limit_month_total: { used_ratio: '1.5' },
        // The separate Code pool remains outside this change's scope.
        limit_month_code: { used_ratio: '0.75' },
      },
      user: { membership: { level: 'Membership fallback' } },
      boosterWallet: {
        status: 'STATUS_ACTIVE',
        balance: { type: 'BOOSTER', amountLeft: '1200' },
        monthlyChargeLimit: { currency: 'CNY' },
      },
    })
  }) as typeof fetch
  assert.deepEqual(await fetchKimiCodeUsage('key', http), {
    supported: true,
    plan: 'Allegretto',
    windows: [{ kind: 'session', usedPercent: 25 }],
    credits: [{ label: 'Extra Usage', text: '0.01 CNY', kind: 'balance' }],
  })
})

test('Kimi display fields never reflect the API key', async () => {
  const secret = 'sk-synthetic-display-secret'
  for (const { membership, profile, currency, plan, credit } of [
    {
      membership: `membership-${secret}`,
      profile: undefined,
      currency: `CNY-${secret}`,
      plan: 'Kimi Code',
      credit: '0.01',
    },
    {
      membership: 'Membership',
      profile: `tier-${secret}`,
      currency: 'CNY',
      plan: 'Membership',
      credit: '0.01 CNY',
    },
    {
      membership: 'Membership fallback',
      profile: 'Allegretto',
      currency: 'CNY',
      plan: 'Allegretto',
      credit: '0.01 CNY',
    },
  ]) {
    const http = (async (url: string | URL | Request) => {
      if (url === 'https://api.kimi.com/coding/v1/me') {
        return profile === undefined
          ? new Response(null, { status: 404 })
          : Response.json({ user_level_name: profile })
      }
      return Response.json({
        usages: { limit_5h: { used_ratio: 0.25 } },
        user: { membership: { level: membership } },
        boosterWallet: {
          status: 'STATUS_ACTIVE',
          balance: { type: 'BOOSTER', amountLeft: 1200 },
          monthlyChargeLimit: { currency },
        },
      })
    }) as typeof fetch
    const usage = await fetchKimiCodeUsage(secret, http)
    assert.equal(usage.plan, plan)
    assert.deepEqual(usage.credits, [
      { label: 'Extra Usage', text: credit, kind: 'balance' },
    ])
    assert.ok(!JSON.stringify(usage).includes(secret))
  }
})

test('Kimi display fields reject controls and overlong text but retain legal values', async () => {
  for (const { membership, profile, currency, plan, credit } of [
    {
      membership: 'Bad\nPlan',
      profile: undefined,
      currency: 'CNY',
      plan: 'Kimi Code',
      credit: '0.01 CNY',
    },
    {
      membership: 'Bad\u202ePlan',
      profile: undefined,
      currency: 'CNY',
      plan: 'Kimi Code',
      credit: '0.01 CNY',
    },
    {
      membership: 'Membership',
      profile: 'x'.repeat(121),
      currency: 'CNY',
      plan: 'Membership',
      credit: '0.01 CNY',
    },
    {
      membership: 'Membership',
      profile: 'Allegretto',
      currency: 'CNY\n',
      plan: 'Allegretto',
      credit: '0.01',
    },
    {
      membership: 'Membership',
      profile: 'Allegretto',
      currency: 'C'.repeat(121),
      plan: 'Allegretto',
      credit: '0.01',
    },
    {
      membership: 'M'.repeat(120),
      profile: undefined,
      currency: 'CNY',
      plan: 'M'.repeat(120),
      credit: '0.01 CNY',
    },
  ]) {
    const http = (async (url: string | URL | Request) => {
      if (url === 'https://api.kimi.com/coding/v1/me') {
        return profile === undefined
          ? new Response(null, { status: 404 })
          : Response.json({ user_level_name: profile })
      }
      return Response.json({
        usages: { limit_5h: { used_ratio: 0.25 } },
        user: { membership: { level: membership } },
        boosterWallet: {
          status: 'STATUS_ACTIVE',
          balance: { type: 'BOOSTER', amountLeft: 1200 },
          monthlyChargeLimit: { currency },
        },
      })
    }) as typeof fetch
    const usage = await fetchKimiCodeUsage('key', http)
    assert.equal(usage.plan, plan)
    assert.deepEqual(usage.credits, [
      { label: 'Extra Usage', text: credit, kind: 'balance' },
    ])
  }
})

test('Kimi window scopes use the same display safety boundary', async () => {
  const secret = 'sk-synthetic-display-secret'
  for (const scope of [
    `scope-${secret}`,
    'Bad\nScope',
    'Bad\u202eScope',
    'S'.repeat(121),
  ]) {
    const usage = await fetchKimiCodeUsage(secret, (async (
      url: string | URL | Request,
    ) => {
      if (url === 'https://api.kimi.com/coding/v1/me')
        return new Response(null, { status: 404 })
      return Response.json({
        limits: [
          {
            name: scope,
            window: { duration: 300, timeUnit: 'MINUTE' },
            detail: { limit: 100, used: 25 },
          },
        ],
      })
    }) as typeof fetch)
    assert.deepEqual(usage.windows, [
      { kind: 'session', usedPercent: 25, windowDurationMs: 18_000_000 },
    ])
    assert.ok(!JSON.stringify(usage).includes(secret))
  }

  const legal = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      limits: [
        {
          name: 'Coding',
          window: { duration: 300, timeUnit: 'MINUTE' },
          detail: { limit: 100, used: 25 },
        },
      ],
    })
  }) as typeof fetch)
  assert.deepEqual(legal.windows, [
    {
      kind: 'session',
      scope: 'Coding',
      usedPercent: 25,
      windowDurationMs: 18_000_000,
    },
  ])
})

test('Kimi relative resets reject overflow without inventing a display start', async () => {
  const usage = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      limits: [
        {
          window: { duration: 300, timeUnit: 'MINUTE' },
          detail: {
            limit: 100,
            used: 25,
            reset_in: `1${'0'.repeat(307)}`,
          },
        },
      ],
    })
  }) as typeof fetch)
  assert.deepEqual(usage.windows, [
    { kind: 'session', usedPercent: 25, windowDurationMs: 18_000_000 },
  ])

  const valid = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      limits: [
        {
          window: { duration: 300, timeUnit: 'MINUTE' },
          detail: { limit: 100, used: 25, reset_in: '300' },
        },
      ],
    })
  }) as typeof fetch)
  const window = valid.windows![0]!
  assert.ok(Number.isSafeInteger(window.resetsAt))
  assert.equal(window.displayStartsAt, window.resetsAt! - 18_000_000)
})

test('Kimi duration and reset timestamps stay within the valid Date range', async () => {
  const cases = [
    {
      window: { duration: `1${'0'.repeat(307)}`, timeUnit: 'HOUR' },
      reset_in: '3600',
      expectReset: true,
      expectDuration: false,
    },
    {
      window: { duration: 1, timeUnit: 'HOUR' },
      reset_in: '8800000000000',
      expectReset: false,
      expectDuration: true,
    },
  ]
  for (const { window, reset_in, expectReset, expectDuration } of cases) {
    const usage = await fetchKimiCodeUsage('key', (async (
      url: string | URL | Request,
    ) => {
      if (url === 'https://api.kimi.com/coding/v1/me')
        return new Response(null, { status: 404 })
      return Response.json({
        limits: [{ window, detail: { limit: 100, used: 25, reset_in } }],
      })
    }) as typeof fetch)
    const result = usage.windows![0]!
    assert.equal(result.kind, 'other')
    assert.equal(result.usedPercent, 25)
    if (expectDuration) assert.equal(result.windowDurationMs, 3_600_000)
    else assert.equal(result.windowDurationMs, undefined)
    assert.equal(result.displayStartsAt, undefined)
    assert.equal(result.resetsAt !== undefined, expectReset)
  }
})

test('Kimi Code keeps valid usage and membership when the profile lookup fails', async () => {
  for (const failure of [
    () => new Response('sk-live-profile-secret', { status: 503 }),
    () => new Response('not json'),
    () => Promise.reject(new Error('sk-live-profile-secret')),
  ]) {
    const http = (async (url: string | URL | Request) => {
      if (url === 'https://api.kimi.com/coding/v1/me') return failure()
      return Response.json({
        usages: { limit_7d: { usedRatio: '0.25' } },
        user: { membership: { level: 'Membership' } },
      })
    }) as typeof fetch
    const usage = await fetchKimiCodeUsage('key', http)
    assert.equal(usage.plan, 'Membership')
    assert.deepEqual(usage.windows, [
      {
        kind: 'weekly',
        usedPercent: 25,
        fixedWindow: true,
        windowDurationMs: 604_800_000,
      },
    ])
    assert.ok(!JSON.stringify(usage).includes('sk-live-profile-secret'))
  }
})

test('Kimi Code optional profile lookup propagates cancellation', async () => {
  const abort = new DOMException('profile cancelled', 'AbortError')
  const controller = new AbortController()
  let profileCalls = 0
  const http = (async (url: string | URL | Request) => {
    if (url === 'https://api.kimi.com/coding/v1/me') {
      profileCalls += 1
      controller.abort(abort)
      throw abort
    }
    return Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } })
  }) as typeof fetch
  await assert.rejects(
    fetchKimiCodeUsage('key', http, controller.signal),
    (error) => error === abort,
  )
  assert.equal(profileCalls, 1)

  const alreadyAborted = new AbortController()
  profileCalls = 0
  const abortBeforeProfile = (async (url: string | URL | Request) => {
    if (url === 'https://api.kimi.com/coding/v1/me') {
      profileCalls += 1
      return Response.json({ user_level_name: 'must not win' })
    }
    alreadyAborted.abort(new DOMException('stop', 'AbortError'))
    return Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } })
  }) as typeof fetch
  await assert.rejects(
    fetchKimiCodeUsage('key', abortBeforeProfile, alreadyAborted.signal),
    (error) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(profileCalls, 0, 'an aborted signal skips the profile request')

  const transportAbort = new DOMException('transport cancelled', 'AbortError')
  const transportHttp = (async (url: string | URL | Request) => {
    if (url === 'https://api.kimi.com/coding/v1/me') throw transportAbort
    return Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } })
  }) as typeof fetch
  await assert.rejects(
    fetchKimiCodeUsage('key', transportHttp),
    (error) => error === transportAbort,
  )
})

test('Kimi optional profile lookup times out locally without cancelling usage', async () => {
  const parent = new AbortController()
  const guard = setTimeout(
    () => parent.abort(new DOMException('test deadline', 'AbortError')),
    4000,
  )
  let profileSignal: AbortSignal | undefined
  const started = Date.now()
  try {
    const http = (async (url: string | URL | Request, init?: RequestInit) => {
      if (url === 'https://api.kimi.com/coding/v1/me') {
        assert.equal(init?.redirect, 'error')
        profileSignal = init?.signal ?? undefined
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          )
        })
      }
      return Response.json({
        usages: { limit_5h: { used_ratio: 0.25 } },
        user: { membership: { level: 'Membership' } },
      })
    }) as typeof fetch
    const usage = await fetchKimiCodeUsage('key', http, parent.signal)
    assert.equal(usage.plan, 'Membership')
    assert.deepEqual(usage.windows, [{ kind: 'session', usedPercent: 25 }])
    assert.ok(
      Date.now() - started < 4000,
      'the optional lookup has its own deadline',
    )
    assert.equal(parent.signal.aborted, false)
    assert.equal(profileSignal?.aborted, true)
  } finally {
    clearTimeout(guard)
  }
})

test('Kimi numeric strings reject non-decimal ratio, reset, and wallet inputs', async () => {
  const legacy = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      usages: { limit_5h: { used_ratio: '0x1' } },
      boosterWallet: {
        status: 'STATUS_ACTIVE',
        balance: { type: 'BOOSTER', amountLeft: '0x1' },
      },
    })
  }) as typeof fetch)
  assert.deepEqual(legacy.windows, [])
  assert.equal(legacy.credits, undefined)

  const modern = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      limits: [
        {
          window: { duration: '300', timeUnit: 'MINUTE' },
          detail: { limit: '100', used: '25', reset_in: '0x1' },
        },
      ],
    })
  }) as typeof fetch)
  assert.deepEqual(modern.windows, [
    { kind: 'session', usedPercent: 25, windowDurationMs: 18_000_000 },
  ])
})

test('Kimi Extra Usage uses fixed-point amounts and rounds a positive sub-cent up', async () => {
  for (const [amountLeft, expected] of [
    [0, '0.00'],
    [1200, '0.01'],
    [19_000, '0.02'],
    [12_340_000, '12.34'],
  ] as const) {
    const http = (async (url: string | URL | Request) => {
      if (url === 'https://api.kimi.com/coding/v1/me')
        return new Response(null, { status: 404 })
      return Response.json({
        usages: {},
        boosterWallet: {
          status: 'STATUS_ACTIVE',
          balance: { type: 'BOOSTER', amountLeft },
          monthlyChargeLimit: { currency: 'CNY' },
        },
      })
    }) as typeof fetch
    const usage = await fetchKimiCodeUsage('key', http)
    assert.deepEqual(usage.windows, [])
    assert.deepEqual(usage.credits, [
      { label: 'Extra Usage', text: `${expected} CNY`, kind: 'balance' },
    ])
  }
})

test('Kimi official CLI shape: summary assumes weekly, explicit durations win', async () => {
  const http = (async () =>
    Response.json({
      usage: {
        limit: '100',
        remaining: '60',
        reset_at: '2026-10-01T00:00:00Z',
      },
      limits: [
        {
          window: { duration: 300, timeUnit: 'MINUTE' },
          detail: { limit: 100, used: 25 },
        },
        {
          window: { duration: 7, timeUnit: 'DAY' },
          detail: { limit: 100, remaining: 50 },
        },
      ],
    })) as typeof fetch
  const usage = await fetchKimiCodeUsage('key', http)
  assert.deepEqual(usage.windows, [
    // No period fields: the official CLI labels this summary the weekly limit.
    // Its marker assumes seven days back from the reset (display only).
    {
      kind: 'weekly',
      usedPercent: 40,
      resetsAt: Date.parse('2026-10-01T00:00:00Z'),
      displayStartsAt: Date.parse('2026-10-01T00:00:00Z') - 604_800_000,
    },
    { kind: 'session', usedPercent: 25, windowDurationMs: 18_000_000 },
    {
      kind: 'weekly',
      usedPercent: 50,
      windowDurationMs: 604_800_000,
      fixedWindow: true,
    },
  ])
})

test('Kimi Code HTTP errors do not disclose the key', async () => {
  const http = (async () => new Response('', { status: 401 })) as typeof fetch
  await assert.rejects(
    () => fetchKimiCodeUsage('sk-kimi-secret', http),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /HTTP 401/)
      assert.ok(!error.message.includes('secret'))
      return true
    },
  )
})

for (const [name, read] of [
  ['OpenCode Go', fetchOpenCodeGoUsage],
  ['Kimi Code', fetchKimiCodeUsage],
] as const) {
  test(`${name} usage rejects a malformed body without quoting it`, async () => {
    const http = (async () =>
      new Response(
        'sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      )) as typeof fetch
    await assert.rejects(
      () => read('secret', http),
      (error: unknown) => {
        assert.ok(error instanceof SyntaxError)
        assert.equal(error.cause, undefined)
        assert.equal(
          error.message,
          'external usage: invalid JSON: [provider response body omitted]',
        )
        return true
      },
    )
  })
}

test('Ollama Cloud usage maps the included allowance against its balance', async () => {
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'https://ollama.com/api/balance')
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      'Bearer secret',
    )
    // Shape per the official balance endpoint.
    return Response.json({
      included: {
        balance_usd: 12,
        allowance_usd: 100,
        period: { from: '2026-09-15T09:30:00Z', until: '2026-10-15T09:30:00Z' },
      },
    })
  }) as typeof fetch
  assert.deepEqual(
    await fetchOllamaUsage('secret', 'https://ollama.com/api', http),
    {
      supported: true,
      plan: 'Ollama Cloud',
      windows: [
        {
          kind: 'other',
          scope: 'Credits',
          usedPercent: 88,
          resetsAt: Date.parse('2026-10-15T09:30:00Z'),
          startsAt: Date.parse('2026-09-15T09:30:00Z'),
        },
      ],
    },
  )
})

test('Ollama Cloud 404 means unsupported, other errors throw without the key', async () => {
  const missing = (async () =>
    new Response('', { status: 404 })) as typeof fetch
  assert.deepEqual(
    await fetchOllamaUsage('secret', 'https://ollama.com/api', missing),
    { supported: false },
  )
  const denied = (async () => new Response('', { status: 401 })) as typeof fetch
  await assert.rejects(
    () => fetchOllamaUsage('ollama-secret', 'https://ollama.com/api', denied),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /HTTP 401/)
      assert.ok(!error.message.includes('ollama-secret'))
      return true
    },
  )
})

test('a balance reply in the E2E fixture shape parses to its percent', async () => {
  // Same shape the E2E fixture serves; if either side drifts, this fails.
  // Fixture rule: served percent = allowance − balance; percent 88.
  const http = (async () =>
    Response.json({
      included: { balance_usd: 12, allowance_usd: 100 },
    })) as typeof fetch
  const usage = await fetchOllamaUsage('secret', 'https://ollama.com/api', http)
  assert.equal(usage.windows?.[0]?.usedPercent, 88)
})
