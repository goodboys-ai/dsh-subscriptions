import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerHooks } from 'node:module'
// These badge tests do not render the host primitives. Its published entry
// imports browser-only dependencies that are not shipped as runtime deps, so
// replace that unused import alongside the CSS modules for Node rendering.
const primitivesStub = `data:text/javascript,${encodeURIComponent(`
  export const IconDataOutlineRegular = () => null
  export const IconLoadingOutlineRegular = () => null
  export const IconWarningOutlineRegular = () => null
  export const useAnchoredPosition = () => ({})
  export const useDismissOnOutsidePointer = () => {}
`)}`
const css = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === '@deepseek-ai/dsh-client-ui-primitives'
      ? { url: primitivesStub, shortCircuit: true }
      : nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    return url.endsWith('.css')
      ? { format: 'module', source: 'export default {}', shortCircuit: true }
      : nextLoad(url, context)
  },
})
const {
  AccountMeta,
  AccountWindows,
  CodexExhaustionNotice,
  compactSegment,
  compactQuotaRows,
  compactQuotaColor,
  budgetTargetTone,
  createCurrentModelReader,
  creditObservationStale,
  currentDisplay,
  previewWindows,
  collapsedDisplays,
  expandedDisplays,
  retainSubscriptionSelection,
  rotatingDisplay,
  SubscriptionUsageBadge,
  usageBadgeIcon,
  groupUsageDisplays,
  loadBadgeRoster,
  usageOf,
} = await import('../src/client/SubscriptionUsageBadge.js')
css.deregister()
const { latestSubagentSubscriptionModel, SubagentSubscriptionUsageBadge } =
  await import('../src/client/SubagentSubscriptionUsageBadge.js')
import type {
  ProviderUsageDisplay,
  UsageRosterEntry,
} from '../src/client/SubscriptionUsageBadge.js'
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { UsageWindow } from '../src/client/SubscriptionsSection.js'
import { en, zh } from '../src/client/locales.js'
import { visibleUsageWindows } from '../src/client/usage-window-filter.js'
import { fetchMiniMaxUsage } from '../src/providers/minimax-usage.js'
import { fetchKimiCodeUsage } from '../src/providers/external-usage.js'
import { externalUsageWindowLabel } from '../src/client/ExternalUsageCards.js'

const windows: UsageWindow[] = Array.from({ length: 60 }, (_, i) => ({
  kind: 'other',
  scope: `gemini-model-${i}`,
  usedPercent: i,
}))
function display(
  provider: ProviderUsageDisplay['provider'] = 'antigravity',
  values = windows,
): ProviderUsageDisplay {
  return {
    provider,
    name: provider === 'antigravity' ? 'Antigravity' : 'Codex',
    accounts: [{ key: 'default', isDefault: true, windows: values }],
  }
}

test('Codex exhaustion notice requires known exhaustion on every displayed account', () => {
  const d = display('codex', [
    { kind: 'session', usedPercent: 100 },
    { kind: 'weekly', usedPercent: 20 },
  ])
  d.accounts.push({
    key: 'second',
    isDefault: false,
    windows: [
      { kind: 'session', usedPercent: 105 },
      { kind: 'weekly', usedPercent: 20 },
    ],
  })
  for (const dictionary of [en, zh]) {
    const translate = (key: keyof typeof en) => dictionary[key]
    const render = () =>
      renderToStaticMarkup(
        createElement(CodexExhaustionNotice, { display: d, translate }),
      )
    assert.match(render(), /role="status"/)
    assert.ok(
      render().includes(
        dictionary.usageBadgeAllCodexExhausted.replaceAll('>', '&gt;'),
      ),
    )
    d.accounts[1]!.windows[0]!.usedPercent = 99.99
    assert.equal(render(), '', 'a rounded 100% is not known exhaustion')
    d.accounts[1]!.windows[0]!.usedPercent = Infinity
    assert.equal(render(), '', 'non-finite telemetry is not known exhaustion')
    d.accounts[1]!.windows = []
    assert.equal(render(), '', 'unknown usage is not known exhaustion')
    d.accounts[1]!.windows = [{ kind: 'session', usedPercent: 105 }]
  }
  assert.equal(
    renderToStaticMarkup(
      createElement(CodexExhaustionNotice, {
        display: display('claude', [{ kind: 'weekly', usedPercent: 100 }]),
        translate: (key) => en[key],
      }),
    ),
    '',
  )
})

test('Google dialog previews and disclosure counts include only selected models', () => {
  const filtered = visibleUsageWindows('antigravity', windows, [
    'gemini-model-1',
    'gemini-model-59',
  ])
  const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
    en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows: filtered,
      model: 'gemini-model-59',
      provider: 'antigravity',
      translate,
    }),
  )
  assert.equal((html.match(/<dt /g) ?? []).length, 2)
  assert.ok(html.includes(translate('usageBadgeMoreWindows', { count: 1 })))
  assert.ok(html.includes(translate('quotaUsedPercent', { percent: 59 })))
  assert.equal(
    renderToStaticMarkup(
      createElement(AccountWindows, {
        windows: visibleUsageWindows('antigravity', windows, []),
        model: 'gemini-model-59',
        provider: 'antigravity',
        translate,
      }),
    ).includes(en.usageNoVisibleModels),
    true,
  )
})

test('Antigravity compact readout selects exact current model, not the entire catalog', () => {
  const d = display('antigravity', [
    ...windows,
    { kind: 'weekly', scope: 'gemini-model-59', usedPercent: 81 },
  ])
  assert.equal(
    compactSegment(d, 'gemini-model-59'),
    'Antigravity Window 59% · Weekly 81%',
  )
  assert.equal(
    compactSegment(d, 'gemini-model-59', undefined, 'remaining'),
    'Antigravity Window 41% · Weekly 19%',
  )
  assert.equal(compactSegment(d), 'Antigravity 60 model quotas')
  assert.equal(
    compactSegment(d, 'missing'),
    'Antigravity Current model quota unavailable',
  )
  assert.ok(compactSegment(d, 'gemini-model-1').length < 60)
})

test('compact summary uses default account and preserves bounded non-Antigravity windows', () => {
  const d = display('codex', [
    { kind: 'session', usedPercent: 13 },
    { kind: 'weekly', usedPercent: 25 },
  ])
  d.accounts.unshift({
    key: 'other',
    isDefault: false,
    windows: [{ kind: 'session', usedPercent: 99 }],
  })
  assert.equal(compactSegment(d), 'Codex 5h 13% · Wk 25%')
  assert.equal(
    compactSegment(d, undefined, undefined, 'remaining'),
    'Codex 5h 87% · Wk 75%',
  )
  assert.ok(compactSegment(display('codex')).endsWith('+58'))
})

test('an unusable percentage shows the no-data state instead of a clamped number', () => {
  for (const usedPercent of [NaN, -1, 101, Infinity]) {
    assert.equal(
      compactSegment(display('codex', [{ kind: 'session', usedPercent }])),
      'Codex 5h —',
    )
    assert.equal(
      compactSegment(
        display('antigravity', [
          { kind: 'other', scope: 'gemini-model-1', usedPercent },
        ]),
        'gemini-model-1',
      ),
      'Antigravity Window —',
    )
  }
  // The dialog row matches the meter's unavailable state rather than clamping to 100%.
  for (const dictionary of [en, zh]) {
    const translate = (
      key: keyof typeof en,
      params?: Record<string, unknown>,
    ) =>
      dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) =>
        String(params?.[name] ?? ''),
      )
    const html = renderToStaticMarkup(
      createElement(AccountWindows, {
        windows: [{ kind: 'session', usedPercent: 150 }],
        model: undefined,
        translate,
      }),
    )
    assert.ok(html.includes(translate('usageMeterInvalid')), html)
    assert.ok(!html.includes('150%'), html)
  }
})

test('expired windows say they await refresh in both display directions', () => {
  const d = display('codex', [
    { kind: 'session', usedPercent: 25, resetsAt: Date.now() - 1 },
  ])
  assert.equal(compactSegment(d), `Codex ${en.quotaExpiredWindow} 25%`)
  assert.equal(
    compactSegment(d, undefined, undefined, 'remaining'),
    `Codex ${en.quotaExpiredWindow} 75%`,
  )
})

test('preview promotes current-model windows without losing, merging, or mutating data', () => {
  const original = structuredClone(windows)
  const { shown, hidden } = previewWindows(windows, 'gemini-model-59')
  assert.equal(shown.length, 4)
  assert.equal(hidden.length, 56)
  assert.equal(shown[0]?.scope, 'gemini-model-59')
  assert.equal(new Set([...shown, ...hidden]).size, 60)
  assert.deepEqual(windows, original)
  assert.deepEqual(previewWindows([]), { shown: [], hidden: [] })
  assert.deepEqual(previewWindows(windows.slice(0, 2)).hidden, [])
})

test('rendered account keeps other windows in a closed native disclosure with localized labels', () => {
  for (const dictionary of [en, zh]) {
    const translate = (
      key: keyof typeof en,
      params?: Record<string, unknown>,
    ) =>
      dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) =>
        String(params?.[name] ?? ''),
      )
    const html = renderToStaticMarkup(
      createElement(AccountWindows, {
        windows,
        model: 'gemini-model-59',
        translate,
      }),
    )
    assert.ok(html.includes('<details'))
    assert.ok(!html.includes('open=""'))
    assert.ok(html.includes(translate('usageBadgeMoreWindows', { count: 56 })))
    assert.ok(html.includes(translate('usageBadgeCurrent')))
    assert.ok(html.indexOf('gemini-model-59') < html.indexOf('<details'))
    assert.ok(html.includes('gemini-model-58'))
  }
})

test('provider ordering stays independent from model-window filtering', () => {
  const all = [display('codex'), display()]
  assert.deepEqual(collapsedDisplays(all, 'antigravity'), [all[1]])
  assert.deepEqual(expandedDisplays(all, 'antigravity'), [all[1], all[0]])
  assert.deepEqual(collapsedDisplays(all, undefined), [])
  assert.deepEqual(collapsedDisplays(all, 'deepseek'), [])
  assert.deepEqual(collapsedDisplays(all, 'grok'), [])
})

test('non-subscription selections retain only the last subscription and its model scope', () => {
  const codex = { provider: 'codex', model: 'gpt-test' }
  const anti = { provider: 'antigravity', model: 'gemini-model-59' }
  const api = { provider: 'deepseek', model: 'deepseek-chat' }
  assert.equal(retainSubscriptionSelection(undefined, api), undefined)
  assert.equal(retainSubscriptionSelection(undefined, undefined), undefined)
  assert.equal(retainSubscriptionSelection(undefined, codex), codex)
  assert.equal(retainSubscriptionSelection(codex, api), codex)
  assert.equal(retainSubscriptionSelection(codex, anti), anti)
  assert.equal(retainSubscriptionSelection(anti, api), anti)
  assert.equal(retainSubscriptionSelection(anti, undefined), anti)
  assert.deepEqual(
    collapsedDisplays(
      [display('codex'), display()],
      retainSubscriptionSelection(anti, api)?.provider,
    ).map((d) => d.provider),
    ['antigravity'],
  )
  assert.deepEqual(collapsedDisplays([display('codex')], anti.provider), [])
})

test('built-in key providers participate in the session quota selection', () => {
  for (const provider of ['opencode-go', 'kimi-coding'] as const) {
    const selected = { provider, model: 'sample' }
    assert.deepEqual(retainSubscriptionSelection(undefined, selected), selected)
    assert.equal(
      collapsedDisplays([display('codex'), display(provider)], provider)[0]
        ?.provider,
      provider,
    )
  }
})

test('always mode pins the current provider and rotates the rest in display order', () => {
  const all = [display('codex'), display('grok'), display()]
  const pick = (step: number) => rotatingDisplay(all, 'grok', step)[0]?.provider
  // A provider with usage keeps the badge pinned no matter the tick.
  for (const step of [0, 1, 2, 3, 7]) assert.equal(pick(step), 'grok')
  // Without a matching provider the rotation walks the display order and wraps.
  const rotate = (steps: number[]) =>
    steps.map((step) => rotatingDisplay(all, undefined, step)[0]?.provider)
  assert.deepEqual(rotate([0, 1, 2, 3, 4, 5]), [
    'codex',
    'grok',
    'antigravity',
    'codex',
    'grok',
    'antigravity',
  ])
  assert.deepEqual(rotate([-1, -2, -3]), ['antigravity', 'grok', 'codex'])
  // A shrinking roster keeps every provider reachable: the modulo re-bases as rows drop out.
  const two = [display('codex'), display('grok')]
  assert.deepEqual(
    [0, 1, 2, 3].map(
      (step) => rotatingDisplay(two, undefined, step)[0]?.provider,
    ),
    ['codex', 'grok', 'codex', 'grok'],
  )
  // No usage anywhere means no badge; unusable steps stay put on the first row.
  assert.deepEqual(rotatingDisplay([], undefined, 3), [])
  assert.equal(
    rotatingDisplay(all, 'deepseek', Number.NaN)[0]?.provider,
    'codex',
  )
  // A roster change at one step re-bases the index: in range, but the
  // provider under the tick may shift — the modulo bounds, it does not anchor.
  assert.equal(rotatingDisplay(all, undefined, 3)[0]?.provider, 'codex')
  assert.equal(rotatingDisplay(two, undefined, 3)[0]?.provider, 'grok')
  // A provider gaining usage while current stops the rotation at once.
  assert.equal(
    rotatingDisplay([display('grok')], 'grok', 5)[0]?.provider,
    'grok',
  )
})

test('one Magpie reply becomes dynamic provider groups with per-account preloaded usage', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  const rpc = {
    call: async (_channel: string, endpoint: string, payload: unknown) => {
      calls.push({ endpoint, payload })
      if (endpoint.endsWith('.status'))
        throw new Error('OAuth status unavailable')
      if (endpoint.endsWith('.externalStatus'))
        return {
          ok: true,
          value: {
            'opencode-go': { configured: true },
            'kimi-code': { configured: true },
            magpie: { configured: true },
          },
        }
      if (
        endpoint.endsWith('.externalUsage') &&
        (payload as { source?: string }).source === 'magpie'
      ) {
        return {
          ok: true,
          value: {
            supported: true,
            providers: [
              {
                id: 'claude',
                name: 'Claude Code',
                accounts: [
                  {
                    key: 'a',
                    kind: 'subscription',
                    account: 'a@example.invalid',
                    plan: 'ultra',
                    supported: true,
                    windows: [{ kind: 'session', usedPercent: 10 }],
                  },
                  {
                    key: 'b',
                    kind: 'subscription',
                    account: 'b@example.invalid',
                    supported: true,
                    windows: [{ kind: 'weekly', usedPercent: 20 }],
                  },
                ],
              },
              {
                id: 'codex',
                name: 'Codex',
                accounts: [
                  {
                    key: 'c',
                    kind: 'subscription',
                    supported: true,
                    windows: [{ kind: 'weekly', usedPercent: 30 }],
                  },
                ],
              },
            ],
          },
        }
      }
      return {
        ok: true,
        value: {
          supported: true,
          windows: [{ kind: 'other', usedPercent: 20 }],
        },
      }
    },
  } satisfies Pick<ClientConnectionRpc, 'call'> as ClientConnectionRpc
  const { roster, refreshed, preloadedUsage, magpieState } =
    await loadBadgeRoster(rpc)
  assert.equal(magpieState, 'loaded')
  assert.deepEqual(
    roster.map((entry) => entry.provider),
    [
      'opencode-go',
      'kimi-coding',
      'magpie-claude',
      'magpie-claude',
      'magpie-codex',
    ],
  )
  assert.equal(refreshed.has('codex'), false)
  assert.equal(refreshed.has('magpie-codex'), true)
  assert.equal(preloadedUsage.size, 3)
  assert.ok(
    roster
      .filter((entry) => entry.provider.startsWith('magpie-'))
      .every(
        (entry) =>
          !entry.account.isDefault && entry.account.kind === 'subscription',
      ),
  )

  const windowsOf = new Map<string, UsageWindow[]>()
  for (const entry of roster) {
    const key = `${entry.provider}:${entry.account.key}`
    const preloaded = preloadedUsage.get(key)
    const usage = preloaded ?? (await usageOf(rpc, entry))
    if (usage.windows) windowsOf.set(key, usage.windows)
  }
  const displays = groupUsageDisplays(roster, windowsOf, new Map())
  assert.deepEqual(
    displays.slice(2).map((entry) => [entry.name, entry.accounts.length]),
    [
      ['Claude Code (Magpie)', 2],
      ['Codex (Magpie)', 1],
    ],
  )
  assert.deepEqual(
    collapsedDisplays(displays, 'magpie').map((entry) => entry.name),
    ['Claude Code (Magpie)'],
  )
  assert.equal(
    expandedDisplays(displays, 'magpie-responses')[0]?.name,
    'Claude Code (Magpie)',
  )
  // The initial all-provider read is reused; only fixed key providers fetch separately.
  assert.deepEqual(calls.slice(2), [
    {
      endpoint: 'subscriptions-auth.externalUsage',
      payload: { source: 'magpie' },
    },
    {
      endpoint: 'subscriptions-auth.externalUsage',
      payload: { source: 'opencode-go' },
    },
    {
      endpoint: 'subscriptions-auth.externalUsage',
      payload: { source: 'kimi-code' },
    },
  ])
})

test('Magpie accounts without aliases render distinct localized kind identities', () => {
  for (const dictionary of [en, zh]) {
    const translate = (
      key: keyof typeof en,
      params?: Record<string, unknown>,
    ) =>
      dictionary[key].replace(/\{(\w+)\}/g, (_, name: string) =>
        String(params?.[name] ?? ''),
      )
    const render = (kind: string) =>
      renderToStaticMarkup(
        createElement(AccountMeta, {
          account: { key: kind, kind, isDefault: false, windows: [] },
          translate,
        }),
      )
    const subscription = render('subscription')
    const plan = render('plan')
    assert.ok(subscription.includes(dictionary.magpieKindSubscription))
    assert.ok(plan.includes(dictionary.magpieKindPlan))
    assert.notEqual(subscription, plan)
  }
})

test('all Magpie model routes resolve the same current dynamic provider group', () => {
  const direct = display('codex')
  const magpie = display('magpie-claude')
  magpie.name = 'Claude Code (Magpie)'
  for (const provider of ['magpie', 'magpie-responses', 'magpie-anthropic']) {
    assert.equal(currentDisplay([direct, magpie], provider), magpie)
  }
  assert.equal(currentDisplay([direct, magpie], 'codex'), direct)
})

test('credit-only Magpie accounts stay in the badge with balances and text details', () => {
  const provider = 'magpie-deepseek'
  const account = {
    key: 'balance',
    kind: 'balance',
    isDefault: false,
  }
  const credits = [
    { text: '$12.34', kind: 'balance' as const },
    { label: 'Granted', text: '$5.00', kind: 'balance' as const },
  ]
  const rows = groupUsageDisplays(
    [{ provider, account, providerName: 'DeepSeek (Magpie)' }],
    new Map(),
    new Map(),
    new Map([['magpie-deepseek:balance', credits]]),
  )
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]?.accounts[0]?.windows, [])
  assert.equal(compactSegment(rows[0]!), 'DeepSeek (Magpie) $12.34')
  const translate = (key: keyof typeof en) => en[key]
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows: [],
      credits,
      model: undefined,
      observedAt: Date.now(),
      stale: true,
      translate,
    }),
  )
  assert.match(html, /Balance/)
  assert.match(html, /Granted/)
  assert.match(html, /\$12\.34/)
  assert.match(html, /\$5\.00/)
  assert.match(html, new RegExp(en.usageMeterStale))
  assert.ok(!html.includes(en.usageNoVisibleModels))
  const now = Date.now()
  assert.equal(creditObservationStale(Number.NaN, false, now), true)
  assert.equal(creditObservationStale(Infinity, false, now), true)
  assert.equal(creditObservationStale(now + 1, false, now), true)
  assert.equal(creditObservationStale(now, false, now), false)
  assert.equal(creditObservationStale(now - 60_000, false, now), false)
})

test("grouping merges a provider's accounts into one row in roster order and drops accounts without windows", () => {
  const roster: UsageRosterEntry[] = [
    {
      provider: 'codex',
      account: {
        key: 'a',
        isDefault: true,
        account: 'a@example.invalid',
        plan: 'plus',
      },
    },
    { provider: 'claude', account: { key: 'c', isDefault: true } },
    { provider: 'codex', account: { key: 'b', isDefault: false } },
    { provider: 'kimi-coding', account: { key: 'kimi-code', isDefault: true } },
  ]
  const session: UsageWindow[] = [{ kind: 'session', usedPercent: 10 }]
  const weekly: UsageWindow[] = [{ kind: 'weekly', usedPercent: 20 }]
  const rows = groupUsageDisplays(
    roster,
    new Map<string, UsageWindow[]>([
      ['codex:a', session],
      ['codex:b', weekly],
      ['kimi-coding:kimi-code', session],
    ]),
    new Map([['codex:b', 'pro']]),
  )
  // Claude has no windows, so it has no row; Codex's second account joins
  // the first row instead of opening a new one.
  assert.deepEqual(rows, [
    {
      provider: 'codex',
      name: 'Codex',
      accounts: [
        {
          key: 'a',
          isDefault: true,
          account: 'a@example.invalid',
          plan: 'plus',
          windows: session,
        },
        { key: 'b', isDefault: false, plan: 'pro', windows: weekly },
      ],
    },
    {
      provider: 'kimi-coding',
      name: 'Kimi Code',
      accounts: [{ key: 'kimi-code', isDefault: true, windows: session }],
    },
  ])
  // A plan reported by the usage call outranks the one on the roster.
  assert.equal(
    groupUsageDisplays(
      roster.slice(0, 1),
      new Map([['codex:a', session]]),
      new Map([['codex:a', 'pro']]),
    )[0]?.accounts[0]?.plan,
    'pro',
  )
})

test('data icon supports both DSH export names without requiring either named import', (t) => {
  // The empty case is a host contract miss, which warns once; keep it off the test output.
  const warn = t.mock.method(console, 'warn', () => {})
  const modern = () => createElement('svg', { 'data-version': 'modern' })
  const legacy = () => createElement('svg', { 'data-version': 'legacy' })
  assert.equal(
    usageBadgeIcon({
      IconDataOutlineRegular: modern,
      IconDataOutline16: legacy,
    }),
    modern,
  )
  assert.equal(usageBadgeIcon({ IconDataOutlineRegular: modern }), modern)
  assert.equal(usageBadgeIcon({ IconDataOutline16: legacy }), legacy)
  assert.match(
    renderToStaticMarkup(
      createElement(usageBadgeIcon({ IconDataOutlineRegular: modern })),
    ),
    /data-version="modern"/,
  )
  assert.equal(renderToStaticMarkup(createElement(usageBadgeIcon({}))), '')
  assert.equal(warn.mock.callCount(), 1)
})

test('Antigravity previews only the exact current model, retaining all hidden windows', () => {
  const original = structuredClone(windows)
  assert.deepEqual(previewWindows(windows, undefined, 'antigravity'), {
    shown: [],
    hidden: windows,
  })
  assert.deepEqual(previewWindows(windows, 'missing', 'antigravity'), {
    shown: [],
    hidden: windows,
  })
  const current = previewWindows(windows, 'gemini-model-59', 'antigravity')
  assert.equal(current.shown.length, 1)
  assert.equal(current.shown[0]?.scope, 'gemini-model-59')
  assert.equal(current.hidden.length, 59)
  const multiple: UsageWindow[] = [
    ...windows,
    { kind: 'weekly', scope: 'gemini-model-59', usedPercent: 81 },
    { kind: 'session', scope: 'gemini-model-59', usedPercent: 25 },
  ]
  const bounded = previewWindows(multiple, 'gemini-model-59', 'antigravity')
  assert.deepEqual(
    bounded.shown.map((w) => w.usedPercent),
    [59, 81],
  )
  assert.equal(
    new Set([...bounded.shown, ...bounded.hidden]).size,
    multiple.length,
  )
  assert.deepEqual(windows, original)
  for (const provider of ['codex', 'grok', 'claude'] as const) {
    assert.equal(previewWindows(windows, undefined, provider).shown.length, 4)
  }
})

test('inactive Antigravity renders every model inside a closed disclosure', () => {
  const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
    en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows,
      model: undefined,
      provider: 'antigravity',
      translate,
    }),
  )
  assert.ok(html.indexOf('<details') < html.indexOf('gemini-model-0'))
  assert.ok(html.includes(translate('usageBadgeMoreWindows', { count: 60 })))
  assert.ok(!html.includes('open=""'))
})

test('model reader observes switches within the same provider and handles missing directories', async () => {
  let model = 'one'
  const read = createCurrentModelReader(
    () => ({
      directoryFor: (sessionId) => {
        assert.equal(sessionId, 'session')
        return {
          load: async () => ({ current: { provider: 'antigravity', model } }),
        }
      },
    }),
    'session',
  )
  assert.deepEqual(await read(), { provider: 'antigravity', model: 'one' })
  model = 'two'
  assert.deepEqual(await read(), { provider: 'antigravity', model: 'two' })
  assert.equal(
    await createCurrentModelReader(() => undefined, 'session')(),
    undefined,
  )
  assert.equal(
    await createCurrentModelReader(
      () => ({
        directoryFor: () => ({ load: async () => ({ current: null }) }),
      }),
      'session',
    )(),
    undefined,
  )
})

test('MiniMax pill and dialog show the standard model, not only video', async () => {
  // The standard model's windows carry explicit percentages with zero counts.
  const start = Date.now() - 3_600_000
  const rows = [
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
  ]
  const usage = await fetchMiniMaxUsage('key', 'global', (async () =>
    Response.json({ model_remains: rows })) as typeof fetch)
  const d = display('minimax', usage.windows!)
  d.name = 'MiniMax'
  // The pill reads the first two windows in the API's order: the standard model's two.
  const pill = compactSegment(d)
  assert.match(pill, /^MiniMax \S+ 6% · \S+ 2% · \+2$/)
  const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
    en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows: usage.windows!,
      model: undefined,
      provider: 'minimax',
      translate,
    }),
  )
  for (const label of [
    '5-hour window · general',
    'Weekly · general',
    'Weekly · video',
  ]) {
    assert.ok(html.includes(label), label)
  }
})

test('a named Kimi limit is labelled the same on the settings card and in the dialog', async () => {
  // Kimi's `limits[]` entries may carry a `name`; the parser keeps it as the
  // window's scope. The dialog has always shown it, and the external card now
  // does too, so the two surfaces must not disagree.
  const usage = await fetchKimiCodeUsage('key', (async () =>
    Response.json({
      limits: [
        {
          name: 'Coding',
          window: { duration: 300, timeUnit: 'MINUTE' },
          detail: { limit: 100, used: 10 },
        },
        {
          window: { duration: 7, timeUnit: 'DAY' },
          detail: { limit: 100, used: 20 },
        },
      ],
    })) as typeof fetch)
  const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
    en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
      String(params?.[name] ?? ''),
    )
  const cardLabels = usage.windows!.map((window) =>
    externalUsageWindowLabel(translate, window),
  )
  assert.deepEqual(cardLabels, ['5-hour window · Coding', 'Weekly'])
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows: usage.windows!,
      model: undefined,
      provider: 'kimi-coding',
      translate,
    }),
  )
  for (const label of cardLabels) assert.ok(html.includes(`>${label}<`), label)
})

test('a Kimi wallet renders as a native badge credit row without an empty-state message', async () => {
  const usage = await fetchKimiCodeUsage('key', (async (
    url: string | URL | Request,
  ) => {
    if (url === 'https://api.kimi.com/coding/v1/me')
      return new Response(null, { status: 404 })
    return Response.json({
      usages: {},
      boosterWallet: {
        status: 'STATUS_ACTIVE',
        balance: { type: 'BOOSTER', amountLeft: 1200 },
        monthlyChargeLimit: { currency: 'CNY' },
      },
    })
  }) as typeof fetch)
  const html = renderToStaticMarkup(
    createElement(AccountWindows, {
      windows: usage.windows!,
      credits: usage.credits,
      model: undefined,
      provider: 'kimi-coding',
      translate: (key) => en[key],
      observedAt: Date.now(),
    }),
  )
  assert.ok(html.includes('Extra Usage'))
  assert.ok(html.includes('0.01 CNY'))
  assert.ok(!html.includes(en.usageNoVisibleModels))
})

function turnTail(anchorSeq: number, routes: unknown) {
  return { kind: 'turn-tail', anchorSeq, data: { tokenUsage: { routes } } }
}

const previousRoute = { provider: 'claude', model: 'claude-opus-5-5' }
const latestRoute = { provider: 'codex', model: 'gpt-test' }

test('subagent route uses the last route of the highest-sequence tail regardless of node order', () => {
  const nodes = [
    turnTail(200, [previousRoute, latestRoute]),
    { ...turnTail(300, [previousRoute]), kind: 'message' },
    turnTail(100, [previousRoute]),
  ]
  assert.deepEqual(
    latestSubagentSubscriptionModel({ nodes: { values: () => nodes } }),
    latestRoute,
  )
})

test('missing or empty subagent routes never fall back to an earlier route or turn', () => {
  assert.equal(latestSubagentSubscriptionModel(null), undefined)
  for (const routes of [
    undefined,
    [],
    [previousRoute, { ...latestRoute, provider: '' }],
    [previousRoute, { ...latestRoute, model: '' }],
    [previousRoute, { provider: 'codex' }],
    [previousRoute, { model: 'gpt-test' }],
  ]) {
    const nodes = [turnTail(1, [previousRoute]), turnTail(2, routes)]
    assert.equal(
      latestSubagentSubscriptionModel({ nodes: { values: () => nodes } }),
      undefined,
    )
  }
  assert.equal(
    latestSubagentSubscriptionModel({
      nodes: {
        values: () => [
          turnTail(1, [previousRoute]),
          { kind: 'turn-tail', anchorSeq: 2, data: {} },
        ],
      },
    }),
    undefined,
  )
})

function renderHeader(subagent: object | null | undefined, origin: string) {
  const selections: unknown[] = []
  let conversationCalls = 0
  const props = {
    sessionId: 'session',
    useSession: (select: (snapshot: unknown) => unknown) =>
      select({ subagent }),
    useSessions: (select: (state: unknown) => unknown) =>
      select({ byId: { session: { origin } } }),
    useConversation: (select: (state: unknown) => unknown) => {
      conversationCalls += 1
      const chat = { nodes: { values: () => [turnTail(1, [latestRoute])] } }
      const key = select({ views: new Map([['chat', chat]]) })
      selections.push(key)
      return key
    },
  } as unknown as Parameters<typeof SubagentSubscriptionUsageBadge>[0]
  const html = renderToStaticMarkup(
    createElement(SubagentSubscriptionUsageBadge, props),
  )
  return { html, selections, conversationCalls }
}

test('root headers return before subscribing to conversation on current and older hosts', () => {
  for (const subagent of [null, undefined]) {
    assert.deepEqual(renderHeader(subagent, 'root'), {
      html: '',
      selections: [],
      conversationCalls: 0,
    })
  }
})

test('addressed and listed subagents subscribe with a stable primitive route selector', () => {
  for (const result of [
    renderHeader({}, 'root'),
    renderHeader(undefined, 'subagent'),
  ]) {
    assert.equal(result.conversationCalls, 1)
    assert.deepEqual(result.selections, [JSON.stringify(latestRoute)])
  }
})

test('an invisible header reserves no seat while the composer keeps its locator', () => {
  assert.equal(
    renderToStaticMarkup(
      createElement(SubscriptionUsageBadge, {
        headerPlacement: true,
        selectedModel: latestRoute,
      }),
    ),
    '',
  )
  assert.match(
    renderToStaticMarkup(createElement(SubscriptionUsageBadge, {})),
    /<span[^>]*aria-hidden/,
  )
})

const compactNow = 2_000_000_000_000
function verifiedCompactDisplay() {
  const d = display('codex', [
    {
      kind: 'session',
      usedPercent: 65,
      resetsAt: compactNow + 2 * 3600_000,
      windowDurationMs: 5 * 3600_000,
      fixedWindow: true,
    },
    {
      kind: 'weekly',
      usedPercent: 40,
      startsAt: compactNow - 3.5 * 24 * 3600_000,
      resetsAt: compactNow + 3.5 * 24 * 3600_000,
    },
  ])
  d.accounts[0]!.observedAt = compactNow
  return d
}

test('compact rows require an explicit default and verified standard shared windows', () => {
  const d = verifiedCompactDisplay()
  const rows = compactQuotaRows(d, compactNow, true)
  assert.deepEqual(
    rows.map((row) => [row.shortLabel, row.usedPercent, row.target]),
    [
      ['5h', 65, 40],
      ['7d', 40, 50],
    ],
  )
  d.accounts[0]!.isDefault = false
  assert.deepEqual(compactQuotaRows(d, compactNow, true), [])
})

test('compact rows reject invalid percentages, scope and inferred or nonstandard durations', () => {
  const invalid = display('codex', [
    {
      kind: 'session',
      usedPercent: 110,
      fixedWindow: true,
      windowDurationMs: 5 * 3600_000,
    },
    {
      kind: 'session',
      usedPercent: -4,
      fixedWindow: true,
      windowDurationMs: 5 * 3600_000,
    },
    {
      kind: 'session',
      usedPercent: 10,
      scope: 'model',
      fixedWindow: true,
      windowDurationMs: 5 * 3600_000,
    },
    {
      kind: 'session',
      usedPercent: 10,
      fixedWindow: true,
      windowDurationMs: 2 * 3600_000,
    },
    { kind: 'weekly', usedPercent: 10, windowDurationMs: 7 * 24 * 3600_000 },
  ])
  invalid.accounts[0]!.observedAt = compactNow
  assert.deepEqual(compactQuotaRows(invalid, compactNow, true), [])
})

test('compact targets hide for stale or failed observations without changing the fill', () => {
  const d = verifiedCompactDisplay()
  for (const observation of [
    { stale: true },
    { refreshFailed: true },
    { observedAt: compactNow - 6 * 60_000 },
  ]) {
    Object.assign(d.accounts[0]!, observation)
    const row = compactQuotaRows(d, compactNow, true)[0]!
    assert.equal(row.usedPercent, 65)
    assert.equal(row.remainingPercent, 35)
    assert.equal(row.target, undefined)
  }
})

test('compact target tone and fill use fork presets and theme tokens', () => {
  assert.equal(budgetTargetTone(40, 60, 'standard'), 'over')
  assert.equal(budgetTargetTone(72, 60, 'standard'), 'safe')
  assert.equal(budgetTargetTone(72, 60, 'relaxed'), 'near')
  assert.equal(budgetTargetTone(40, 60, 'remaining'), 'safe')
  const row = compactQuotaRows(verifiedCompactDisplay(), compactNow, true)[0]!
  assert.match(compactQuotaColor(row, 'standard'), /^var\(--dsw-/)
  assert.equal(
    compactQuotaColor({ ...row, usedPercent: 95 }, 'standard'),
    'var(--dsw-alias-state-error-primary)',
  )
})
