import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SubscriptionUsageBadge } from '../src/client/SubscriptionUsageBadge.js'
import type { SubscriptionUsageBadgeInjected } from '../src/client/SubscriptionUsageBadge.js'
import { UsageBadgeDisplaySetting } from '../src/client/UsageBadgeDisplaySetting.js'
import { writeUsageCache } from '../src/client/usage-cache.js'
import { en, zh } from '../src/client/locales.js'

type Call = { endpoint: string; payload: Record<string, unknown> }
type Fixture = {
  percent: number
  fail?: string
  fallback: boolean
  aged: boolean
  hold: boolean
}
const fixture: Fixture = {
  percent: 13,
  fallback: false,
  aged: false,
  hold: false,
}
const calls: Call[] = []
const held: (() => void)[] = []
let modelReads = 0

function usage(
  percent = fixture.percent,
): Parameters<typeof writeUsageCache>[2] {
  const now = Date.now()
  return {
    supported: true,
    observedAt: fixture.aged ? now - 6 * 60_000 : now,
    stale: fixture.fallback || fixture.aged,
    refreshFailed: fixture.fallback,
    windows: [
      {
        kind: 'session',
        usedPercent: percent,
        resetsAt: now + 3 * 3600_000,
        windowDurationMs: 5 * 3600_000,
        fixedWindow: true,
      },
      {
        kind: 'weekly',
        usedPercent: Math.max(0, percent - 10),
        startsAt: now - 3.5 * 24 * 3600_000,
        resetsAt: now + 3.5 * 24 * 3600_000,
      },
    ],
  }
}

const rpc = {
  call: async (
    _channel: string,
    method: string,
    payload: Record<string, unknown>,
  ) => {
    const endpoint = method.split('.').at(-1) ?? method
    calls.push({ endpoint, payload: structuredClone(payload) })
    if (endpoint === 'status') {
      return {
        ok: true,
        value: {
          providers: {
            codex: { accounts: [{ key: 'a', isDefault: true }] },
            claude: { accounts: [] },
            grok: { accounts: [] },
            copilot: { accounts: [] },
            antigravity: { accounts: [] },
          },
        },
      }
    }
    if (endpoint === 'externalStatus') {
      return {
        ok: true,
        value: Object.fromEntries(
          [
            'opencode-go',
            'kimi-code',
            'minimax',
            'minimax-cn',
            'ollama-cloud',
            'magpie',
          ].map((source) => [source, { configured: false }]),
        ),
      }
    }
    if (endpoint === 'usage') {
      if (fixture.hold) await new Promise<void>((resolve) => held.push(resolve))
      if (fixture.fail !== undefined) {
        return { ok: false, error: { code: 'internal', message: fixture.fail } }
      }
      return { ok: true, value: usage() }
    }
    throw new Error(`Unexpected fixture endpoint ${endpoint}`)
  },
} as unknown as SubscriptionUsageBadgeInjected['rpc']

const browserFixture = {
  fixture,
  calls,
  release: () => {
    fixture.hold = false
    for (const resolve of held.splice(0)) resolve()
  },
  publish: () => writeUsageCache(rpc, 'codex:a', usage()),
  resetCalls: () => {
    calls.splice(0)
  },
}
;(window as unknown as { usageRefresh: typeof browserFixture }).usageRefresh =
  browserFixture

const currentModel = async () => {
  modelReads += 1
  document.documentElement.dataset.modelReads = String(modelReads)
  return { provider: 'codex', model: 'gpt-test' }
}

function App() {
  const [locale, setLocale] = useState<'en' | 'zh'>('en')
  const [dark, setDark] = useState(false)
  const dictionary = locale === 'en' ? en : zh
  const t = (key: keyof typeof en, params?: Record<string, unknown>) =>
    dictionary[key].replace(/\{(\w+)\}/g, (_, name) =>
      String(params?.[name] ?? ''),
    )
  const colors = dark
    ? {
        page: '#151517',
        menu: '#2c2c2e',
        label: '#f5f5f5',
        secondary: '#ddd',
        tertiary: '#bbb',
        border: '#555',
        success: '#35bd75',
        warn: '#ffbf47',
        error: '#ff7078',
      }
    : {
        page: '#f5f6f8',
        menu: '#fff',
        label: '#171717',
        secondary: '#444',
        tertiary: '#666',
        border: '#d4d4d8',
        success: '#198754',
        warn: '#9a6700',
        error: '#cf222e',
      }
  return (
    <div
      style={{
        minHeight: '100vh',
        padding: 16,
        boxSizing: 'border-box',
        background: colors.page,
        color: colors.label,
      }}
    >
      <style>{`:root { font-family: system-ui; --dsw-alias-bg-layer-1: ${colors.page}; --dsw-alias-bg-layer-2: ${colors.menu}; --dsw-specific-menu: ${colors.menu}; --dsw-elevation-prominent: 0 4px 20px #0004; --dsw-menu-backdrop-filter: none; --dsw-alias-label-primary: ${colors.label}; --dsw-alias-label-secondary: ${colors.secondary}; --dsw-alias-label-tertiary: ${colors.tertiary}; --dsw-alias-label-dimmed: ${colors.tertiary}; --dsw-alias-border-l2: ${colors.border}; --dsw-alias-border-l4: ${colors.border}; --dsw-alias-settings-card-fill: ${colors.menu}; --dsw-alias-settings-card-stroke: ${colors.border}; --dsw-alias-state-success-primary: ${colors.success}; --dsw-alias-state-error-primary: ${colors.error}; --dsw-alias-state-warn-label: ${colors.warn}; --dsw-alias-interactive-bg-hover: ${colors.border}; } body { margin: 0; } button, select { font: inherit; }`}</style>
      <button onClick={() => setLocale(locale === 'en' ? 'zh' : 'en')}>
        Locale
      </button>
      <button onClick={() => setDark(!dark)}>Theme</button>
      <UsageBadgeDisplaySetting t={t} />
      <div style={{ marginTop: 16 }}>
        <div data-composer-stats />
        <SubscriptionUsageBadge rpc={rpc} currentModel={currentModel} t={t} />
      </div>
      <div data-sibling style={{ display: 'none' }}>
        <SubscriptionUsageBadge
          rpc={rpc}
          selectedModel={{ provider: 'codex', model: 'gpt-test' }}
          headerPlacement
          t={t}
        />
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
