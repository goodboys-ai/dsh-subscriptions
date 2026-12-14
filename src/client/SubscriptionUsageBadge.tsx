/**
 * Subscription usage badge: a stats pill in the composer's dock
 * (`conversation.composer.dock`), modelled on the host's own token-usage
 * pill. Collapsed, it shows the rate-limit windows of the provider behind the
 * session's CURRENT model (a GPT model → Codex usage, a Claude model → Claude
 * usage); clicking it opens a trigger-anchored dialog listing every logged-in
 * account of every provider, with long window lists collapsed into previews,
 * the current provider first and the default account (starred) first within
 * a provider. Model-scoped Antigravity usage follows the current model.
 *
 * Usage rides the `subscriptions-auth` usage endpoints on a slow poll (the
 * server shares its cache across UI surfaces). The composer polls
 * `modelDirectories` for model switches; a subagent header receives the actual
 * completed-turn route from chat history instead. Renders nothing when no
 * connected provider reports usage.
 *
 * The collapsed pill reads only the default account — the same account
 * direct (non-pool) routes serve — so it stays one short segment even for a
 * provider with several accounts connected; the dialog shows them all.
 * Every color resolves through a `--dsw-*` design token, the dialog wears the
 * host's menu material (its translucent fill plus its backdrop blur), and
 * every user-visible string goes through the locale `t` of the
 * 'settings.subscriptions' namespace.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, CSSProperties } from 'react'
import { subscriptionChromeCss } from './provider-settings-styles.js'
import { createPortal } from 'react-dom'
import type {
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import { useSubscriptionAnchoredPosition } from './useSubscriptionAnchoredPosition.js'
import { callSubscriptionsAuth } from './SubscriptionsSection.js'
import { messageOf } from './subscriptions-rpc.js'
import {
  failUsage,
  readUsageCache,
  readUsageCacheVersion,
  subscribeUsage,
} from './usage-cache.js'
import {
  emptyUsageRefreshErrors,
  recordAccountRefreshResults,
  recordStatusRefreshError,
  resolveUsageRefreshFailure,
  SharedUsageRefresh,
  type UsageAccountFailure,
  type UsageRefreshErrorState,
} from './usage-refresh.js'
import { UsageMeter } from './UsageMeter.js'
import { quotaPercent, quotaText, useQuotaClock } from './quota-display.js'
import type { QuotaDisplayMode } from './usage-badge-preferences.js'
import type {
  AccountStatus,
  ProviderStatus,
  ProviderUsage,
  SubscriptionProvider,
  UsageCredit,
  UsageWindow,
} from './SubscriptionsSection.js'
import type { ModelDirectoriesLike } from './SpeedSelect.js'
import type { MagpieUsage } from '../providers/magpie-usage.js'
import { en } from './locales.js'
import type { SubscriptionsKey } from './locales.js'
import { hostIcon } from './host-icons.js'
import { HOST_CONTRACT, markerSelector } from './host-contract.js'
import {
  USAGE_BADGE_REFRESH_EVENT,
  useBudgetTargetLine,
  useUsageBadgeMode,
  useUsageBadgeStyle,
  useQuotaDisplayMode,
} from './usage-badge-preferences.js'
import { visibleUsageWindows } from './usage-window-filter.js'
import { magpieAccountKindLabel, magpieCreditLabel } from './magpie-display.js'
import {
  elapsedPercent,
  isUsageFresh,
  USAGE_FRESHNESS_MS,
  usageBarColor,
  validUsage,
} from './usage-pace.js'
import type { UsageColorPreset } from './usage-color-preferences.js'
import { useUsageColorPreset } from './usage-color-preferences.js'

/** DSH renamed the data icon in 0.1.7; retain older supported hosts too. */
export function usageBadgeIcon(icons: {
  IconDataOutlineRegular?: ComponentType
  IconDataOutline16?: ComponentType
}): ComponentType {
  return hostIcon(icons, 'DataOutline')
}
const UsageBadgeIcon = usageBadgeIcon(primitives)
const RefreshingIcon = hostIcon(primitives, 'LoadingOutline')
const RefreshFailedIcon = hostIcon(primitives, 'WarningOutline')

export type UsageRefreshState = 'idle' | 'refreshing' | 'error'

/** How often the badge re-reads usage; the server also shares its own cache/negative-cache across UI surfaces. */
const USAGE_POLL_INTERVAL_MS = 15 * 60_000

/** How often the badge re-reads the session's current model (model switches arrive only by asking). */
const MODEL_POLL_INTERVAL_MS = 3000

/** How long the rotation holds one provider in `always` mode (a display cadence, not a data poll). */
const BADGE_ROTATION_INTERVAL_MS = 10_000

/** Distance between the trigger's top edge and the dialog's bottom (host stat dialogs use the same). */
const PANEL_GAP = 8

/** Distance kept between the dialog and each viewport edge. */
const PANEL_MARGIN = 12

/** Injected dependencies (slot `inject`, session-bound). */
export interface SubscriptionUsageBadgeInjected {
  /** Connection RPC caller to reach the `subscriptions-auth` endpoints. */
  rpc: ConnectionHandle['rpc']
  /** Resolve the session's effective provider and model together. */
  currentModel: () => Promise<{ provider: string; model: string } | undefined>
}

/** Props delivered by the slot outlet + inject + the locale seat. */
export type SubscriptionUsageBadgeProps =
  PropsRuntime<'conversation.composer.dock'> &
    Partial<SubscriptionUsageBadgeInjected> &
    Partial<PropsLocale<'settings.subscriptions'>> &
    /** Override the rotation cadence (tests only; the slot never passes it). */
    { rotationMs?: number }

type BadgeProps = Pick<
  SubscriptionUsageBadgeProps,
  'rpc' | 'currentModel' | 't' | 'rotationMs'
> & {
  /** Render in the session header instead of the composer dock. */
  headerPlacement?: boolean
  /** Reactive route supplied by a subagent header when no model reader exists. */
  selectedModel?: ModelSelection | undefined
}

/** One logged-in account's usage windows, as listed in the expanded dialog. */
export interface AccountUsageDisplay {
  /** Account key (the `usage` endpoint's `account` argument). */
  key: string
  /** Display handle (email / login), when the provider reports one. */
  account?: string
  plan?: string
  kind?: string
  /** The account direct routes serve; the collapsed pill reads this one. */
  isDefault: boolean
  windows: UsageWindow[]
  credits?: UsageCredit[]
  observedAt?: number | undefined
  stale?: boolean | undefined
  refreshFailed?: boolean | undefined
}

/** One provider's usage snapshot: every logged-in account that reports windows. */
export interface ProviderUsageDisplay {
  provider: BadgeProvider
  name: string
  /** Default account first, then the rest in the `status` endpoint's order. */
  accounts: AccountUsageDisplay[]
}

/** The account the collapsed pill reads: the default one, else the first listed. */
export function pillAccountOf(d: ProviderUsageDisplay): AccountUsageDisplay {
  return d.accounts.find((a) => a.isDefault) ?? d.accounts[0]!
}

type BaseBadgeProvider =
  | SubscriptionProvider
  | 'opencode-go'
  | 'kimi-coding'
  | 'minimax'
  | 'minimax-cn'
  | 'ollama-cloud'

/** Magpie providers are discovered at runtime and keep their own display rows. */
export type BadgeProvider = BaseBadgeProvider | `magpie-${string}`

const PROVIDER_NAMES: Record<BaseBadgeProvider, string> = {
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
  'opencode-go': 'OpenCode Go',
  'kimi-coding': 'Kimi Code',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax CN',
  'ollama-cloud': 'Ollama Cloud',
}

export function isMagpieBadgeProvider(
  provider: string,
): provider is `magpie-${string}` {
  return provider.startsWith('magpie-')
}

function isMagpieModelProvider(provider: string | undefined): boolean {
  return (
    provider === 'magpie' ||
    provider === 'magpie-responses' ||
    provider === 'magpie-anthropic'
  )
}

function magpieBadgeProvider(provider: string): `magpie-${string}` {
  return `magpie-${encodeURIComponent(provider)}`
}

export interface UsageRosterEntry {
  provider: BadgeProvider
  account: AccountStatus
  /** Required for dynamic Magpie providers; fixed providers use their brand table. */
  providerName?: string
}

/** Key of one account's cached windows: `provider:accountKey`. */
function usageKeyOf(provider: BadgeProvider, account: AccountStatus): string {
  return `${provider}:${account.key}`
}

/**
 * Group per-account usage into the badge's provider rows, in roster order
 * (the `status` provider order, default account first) so rows don't jump
 * around as polls settle at different times. An account without windows is
 * left out, and so is a provider whose accounts all lack windows.
 * @param roster - accounts from {@link loadBadgeRoster}.
 * @param windowsOf - each account's windows, keyed `provider:accountKey`.
 * @param plans - the plan each usage call reported, same keys; the roster's plan is the fallback.
 * @returns one display per provider with at least one account that has windows.
 */
export function groupUsageDisplays(
  roster: readonly UsageRosterEntry[],
  windowsOf: ReadonlyMap<string, UsageWindow[]>,
  plans: ReadonlyMap<string, string>,
  creditsOf: ReadonlyMap<string, UsageCredit[]> = new Map(),
): ProviderUsageDisplay[] {
  const byProvider = new Map<BadgeProvider, ProviderUsageDisplay>()
  for (const { provider, account, providerName } of roster) {
    const key = usageKeyOf(provider, account)
    const windows = windowsOf.get(key)
    const credits = creditsOf.get(key)
    if (windows === undefined && credits === undefined) continue
    const plan = plans.get(key) ?? account.plan
    const row: AccountUsageDisplay = {
      key: account.key,
      isDefault: account.isDefault,
      ...(account.account === undefined ? {} : { account: account.account }),
      ...(plan === undefined ? {} : { plan }),
      ...(account.kind === undefined ? {} : { kind: account.kind }),
      windows: windows ?? [],
      ...(credits === undefined ? {} : { credits }),
    }
    const display = byProvider.get(provider)
    if (display === undefined)
      byProvider.set(provider, {
        provider,
        name:
          providerName ??
          (Object.hasOwn(PROVIDER_NAMES, provider)
            ? PROVIDER_NAMES[provider as BaseBadgeProvider]
            : provider),
        accounts: [row],
      })
    else display.accounts.push(row)
  }
  return [...byProvider.values()]
}

/** Read each source independently; one Magpie response supplies all its providers at once. */
export async function loadBadgeRoster(
  rpc: ConnectionHandle['rpc'],
  force = false,
): Promise<{
  roster: UsageRosterEntry[]
  refreshed: Set<BadgeProvider>
  visibleModels: Map<BadgeProvider, string[]>
  preloadedUsage: Map<string, ProviderUsage>
  magpieState: 'loaded' | 'cleared' | 'unavailable'
  statusError?: string
}> {
  const [subscriptions, external] = await Promise.allSettled([
    callSubscriptionsAuth<{
      providers: Record<SubscriptionProvider, ProviderStatus>
    }>(rpc, 'status', {}),
    callSubscriptionsAuth<
      Record<
        | 'opencode-go'
        | 'kimi-code'
        | 'minimax'
        | 'minimax-cn'
        | 'ollama-cloud'
        | 'magpie',
        { configured: boolean }
      >
    >(rpc, 'externalStatus', {}),
  ])
  const roster: UsageRosterEntry[] = []
  const refreshed = new Set<BadgeProvider>()
  const visibleModels = new Map<BadgeProvider, string[]>()
  const preloadedUsage = new Map<string, ProviderUsage>()
  let magpieState: 'loaded' | 'cleared' | 'unavailable' = 'unavailable'
  let statusError: string | undefined
  if (subscriptions.status === 'rejected')
    statusError = messageOf(subscriptions.reason)
  if (external.status === 'rejected') statusError ??= messageOf(external.reason)
  if (subscriptions.status === 'fulfilled') {
    for (const provider of [
      'codex',
      'claude',
      'grok',
      'copilot',
      'antigravity',
    ] as const) {
      refreshed.add(provider)
      const visible = subscriptions.value.providers[provider]?.visibleModels
      if (visible !== undefined) visibleModels.set(provider, visible)
      for (const account of accountsOf(subscriptions.value.providers[provider]))
        roster.push({ provider, account })
    }
  }
  if (external.status === 'fulfilled') {
    for (const [source, provider] of [
      ['opencode-go', 'opencode-go'],
      ['kimi-code', 'kimi-coding'],
      ['minimax', 'minimax'],
      ['minimax-cn', 'minimax-cn'],
      ['ollama-cloud', 'ollama-cloud'],
    ] as const) {
      refreshed.add(provider)
      if (external.value[source]?.configured)
        roster.push({
          provider,
          account: { key: source, isDefault: true },
        })
    }
    if (external.value.magpie?.configured !== true) {
      magpieState = 'cleared'
    } else {
      try {
        const value = await callSubscriptionsAuth<MagpieUsage>(
          rpc,
          'externalUsage',
          { source: 'magpie', ...(force ? { force: true } : {}) },
        )
        magpieState = value.supported ? 'loaded' : 'cleared'
        if (value.supported) {
          for (const provider of value.providers ?? []) {
            const badgeProvider = magpieBadgeProvider(provider.id)
            refreshed.add(badgeProvider)
            const providerName = `${provider.name} (Magpie)`
            for (const account of provider.accounts) {
              const status: AccountStatus = {
                key: account.key,
                isDefault: false,
                ...(account.account === undefined
                  ? {}
                  : { account: account.account }),
                ...(account.plan === undefined ? {} : { plan: account.plan }),
                kind: account.kind,
              }
              roster.push({
                provider: badgeProvider,
                account: status,
                providerName,
              })
              preloadedUsage.set(usageKeyOf(badgeProvider, status), account)
            }
          }
        }
      } catch (error) {
        // Preserve the previous dynamic providers and mark them stale below.
        magpieState = 'unavailable'
        statusError ??= messageOf(error)
      }
    }
  }
  return {
    roster,
    refreshed,
    visibleModels,
    preloadedUsage,
    magpieState,
    ...(statusError === undefined ? {} : { statusError }),
  }
}

export async function usageOf(
  rpc: ConnectionHandle['rpc'],
  { provider, account }: UsageRosterEntry,
  force = false,
): Promise<ProviderUsage> {
  if (isMagpieBadgeProvider(provider)) {
    const value = await callSubscriptionsAuth<MagpieUsage>(
      rpc,
      'externalUsage',
      { source: 'magpie' },
    )
    const providerId = decodeURIComponent(provider.slice('magpie-'.length))
    const accountUsage = value.providers
      ?.find((entry) => entry.id === providerId)
      ?.accounts.find((entry) => entry.key === account.key)
    if (accountUsage === undefined)
      throw new Error('Magpie account is no longer available')
    return accountUsage
  }
  if (
    provider === 'opencode-go' ||
    provider === 'kimi-coding' ||
    provider === 'minimax' ||
    provider === 'minimax-cn' ||
    provider === 'ollama-cloud'
  ) {
    return callSubscriptionsAuth(rpc, 'externalUsage', {
      source: provider === 'kimi-coding' ? 'kimi-code' : provider,
      ...(force ? { force: true } : {}),
    })
  }
  return callSubscriptionsAuth(rpc, 'usage', {
    provider,
    account: account.key,
    ...(force ? { force: true, resetPoolHealth: false } : {}),
  })
}

type BadgeRosterSnapshot = Awaited<ReturnType<typeof loadBadgeRoster>>
type BadgeRoundOutcome =
  | (BadgeRosterSnapshot & {
      kind: 'completed'
      results: readonly PromiseSettledResult<{
        provider: BadgeProvider
        account: AccountStatus
        usage: ProviderUsage
      }>[]
      failureVersions: ReadonlyMap<string, number>
    })
  | { kind: 'status-error'; error: unknown }

const sharedBadgeRefreshes = new WeakMap<
  ConnectionHandle['rpc'],
  SharedUsageRefresh<BadgeRoundOutcome>
>()

function sharedBadgeRefresh(
  rpc: ConnectionHandle['rpc'],
): SharedUsageRefresh<BadgeRoundOutcome> {
  let shared = sharedBadgeRefreshes.get(rpc)
  if (shared === undefined) {
    shared = new SharedUsageRefresh<BadgeRoundOutcome>(async (force) => {
      try {
        const snapshot = await loadBadgeRoster(rpc, force)
        const failureVersions = new Map<string, number>()
        const results = await Promise.allSettled(
          snapshot.roster.map(async ({ provider, account }) => {
            const key = usageKeyOf(provider, account)
            try {
              const preloaded = snapshot.preloadedUsage.get(key)
              const usage =
                preloaded === undefined
                  ? await usageOf(rpc, { provider, account }, force)
                  : (readUsageCache(rpc, key) ?? preloaded)

              const finalUsage = readUsageCache(rpc, key) ?? usage
              if (finalUsage.refreshFailed === true)
                failureVersions.set(key, readUsageCacheVersion(rpc, key))
              return {
                provider,
                account,
                usage: finalUsage,
              }
            } catch (error) {
              failureVersions.set(key, readUsageCacheVersion(rpc, key))
              throw error
            }
          }),
        )
        return { kind: 'completed', ...snapshot, results, failureVersions }
      } catch (error) {
        return { kind: 'status-error', error }
      }
    })
    sharedBadgeRefreshes.set(rpc, shared)
  }
  return shared
}

/**
 * The `currentModel` half of the inject face: the session's effective
 * model selection through ui-model-selection's `modelDirectories` service,
 * resolved lazily per call (the service may register after this plugin, and
 * a shell without it reports "unknown"; the badge keeps the most recent
 * subscription selected in this view, or stays hidden).
 */
export function createCurrentModelReader(
  models: () => ModelDirectoriesLike | undefined,
  sessionId: string,
): SubscriptionUsageBadgeInjected['currentModel'] {
  return async () => {
    const directories = models()
    if (directories === undefined) return undefined
    const { current } = await directories.directoryFor(sessionId).load()
    return current ?? undefined
  }
}

/**
 * Compact time-remaining label derived from the window's `resetsAt` timestamp:
 * "6d18h" (days+hours), "1h58m" (hours+minutes), or "42m" (minutes only).
 * Falls back to the scope/kind abbreviation when no reset time is known.
 */
export function windowLabel(w: UsageWindow): string {
  if (w.resetsAt === undefined || !Number.isFinite(w.resetsAt)) {
    if (w.scope !== undefined && w.scope !== '') return w.scope
    switch (w.kind) {
      case 'session':
        return '5h'
      case 'weekly':
        return 'Wk'
      default:
        return 'W'
    }
  }
  const ms = Math.max(0, w.resetsAt - Date.now())
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d${hours % 24}h`
  if (hours > 0) return `${hours}h${minutes % 60}m`
  return `${Math.max(1, minutes)}m`
}

/**
 * One compact segment piece (`6d1h 25%`); an unusable provider percentage
 * renders as the no-data dash, consistent with the meter's unavailable state.
 */
function windowSegment(
  label: string,
  w: UsageWindow,
  mode: QuotaDisplayMode,
): string {
  const percent = quotaPercent(w.usedPercent, mode)
  return percent === undefined ? `${label} —` : `${label} ${percent}%`
}

/** Keep model quotas separate: matching percentages do not imply a shared pool. */
export function prioritizeWindows(
  windows: readonly UsageWindow[],
  model?: string,
): UsageWindow[] {
  return model === undefined
    ? [...windows]
    : [
        ...windows.filter((w) => w.scope === model),
        ...windows.filter((w) => w.scope !== model),
      ]
}

/** Small previews keep a live model catalog from taking over the dialog. */
export const WINDOW_PREVIEW_LIMIT = 4
export function previewWindows(
  windows: readonly UsageWindow[],
  model?: string,
  provider?: BadgeProvider,
) {
  const ordered = prioritizeWindows(windows, model)
  // Antigravity has many model-specific quotas: preview only the current model.
  const limit =
    provider === 'antigravity'
      ? Math.min(
          2,
          model === undefined
            ? 0
            : windows.filter((w) => w.scope === model).length,
        )
      : WINDOW_PREVIEW_LIMIT
  return { shown: ordered.slice(0, limit), hidden: ordered.slice(limit) }
}

/** Bounded readout; Antigravity quotas belong to individual models, not the account. */
export function compactSegment(
  d: ProviderUsageDisplay,
  model?: string,
  t: Translate = fallbackTranslate,
  mode: QuotaDisplayMode = 'used',
): string {
  const account = pillAccountOf(d)
  const windows = account.windows
  if (windows.length === 0 && (account.credits?.length ?? 0) > 0) {
    return `${d.name} ${account.credits![0]!.text}`
  }
  if (d.provider === 'antigravity') {
    const matching =
      model === undefined ? [] : windows.filter((w) => w.scope === model)
    if (matching.length === 0) {
      return `${d.name} ${t(
        model === undefined
          ? 'usageBadgeModelCount'
          : 'usageBadgeModelUnavailable',
        {
          count: new Set(windows.map((w) => w.scope).filter(Boolean)).size,
        },
      )}`
    }
    const parts = matching
      .slice(0, 2)
      .map((w) =>
        windowSegment(
          w.resetsAt !== undefined && w.resetsAt <= Date.now()
            ? t('quotaExpiredWindow')
            : w.kind === 'weekly'
              ? t('usageWeekly')
              : t('usageWindow'),
          w,
          mode,
        ),
      )
    return `${d.name} ${parts.join(' · ')}`
  }
  const parts = windows
    .slice(0, 2)
    .map((w) =>
      windowSegment(
        w.resetsAt !== undefined && w.resetsAt <= Date.now()
          ? t('quotaExpiredWindow')
          : windowLabel(w),
        w,
        mode,
      ),
    )
  if (windows.length > 2) parts.push(`+${windows.length - 2}`)
  return `${d.name} ${parts.join(' · ')}`
}

export interface CompactQuotaRow {
  kind: 'session' | 'weekly'
  shortLabel: '5h' | '7d'
  usedPercent: number
  remainingPercent: number
  elapsed?: number
  target?: number
  fresh: boolean
}

const compactDurations = {
  session: 5 * 3600_000,
  weekly: 7 * 24 * 3600_000,
} as const

function standardCompactDuration(window: UsageWindow): number | undefined {
  const expected = compactDurations[window.kind as 'session' | 'weekly']
  const explicit =
    window.startsAt !== undefined &&
    window.resetsAt !== undefined &&
    Number.isFinite(window.startsAt) &&
    Number.isFinite(window.resetsAt)
      ? window.resetsAt - window.startsAt
      : undefined
  const duration =
    explicit ??
    (window.fixedWindow === true ? window.windowDurationMs : undefined)
  if (
    duration === undefined ||
    !Number.isFinite(duration) ||
    duration < expected * 0.95 ||
    duration > expected * 1.05
  )
    return undefined
  return duration
}

/** Strict default-account, shared, verified standard windows; never clamp or aggregate. */
export function compactQuotaRows(
  display: ProviderUsageDisplay,
  now = Date.now(),
  targetEnabled = false,
): CompactQuotaRow[] {
  const account = display.accounts.find((entry) => entry.isDefault)
  if (account === undefined) return []
  return (['session', 'weekly'] as const).flatMap((kind) => {
    const window = account.windows.find(
      (entry) =>
        entry.kind === kind &&
        (entry.scope === undefined || entry.scope === '') &&
        validUsage(entry.usedPercent) &&
        standardCompactDuration(entry) !== undefined,
    )
    if (window === undefined) return []
    const elapsed = elapsedPercent(window, now)
    const fresh = isUsageFresh(window, account, now)
    const target =
      targetEnabled && fresh && !account.refreshFailed && elapsed !== undefined
        ? Math.max(0, Math.min(100, 100 - elapsed))
        : undefined
    return [
      {
        kind,
        shortLabel: kind === 'session' ? '5h' : '7d',
        usedPercent: window.usedPercent,
        remainingPercent: 100 - window.usedPercent,
        ...(elapsed === undefined ? {} : { elapsed }),
        ...(target === undefined ? {} : { target }),
        fresh,
      },
    ]
  })
}

export function budgetTargetTone(
  remainingPercent: number,
  targetPercent: number,
  preset: UsageColorPreset,
): 'over' | 'near' | 'safe' {
  if (preset === 'remaining') return 'safe'
  if (remainingPercent < targetPercent) return 'over'
  const allowance = preset === 'relaxed' ? 15 : 10
  return remainingPercent - targetPercent <= allowance ? 'near' : 'safe'
}

export function compactQuotaColor(
  row: CompactQuotaRow,
  preset: UsageColorPreset,
): string {
  return usageBarColor(row.usedPercent, row.elapsed, preset, row.fresh)
}

export type ModelSelection = { provider: string; model: string }

export function currentDisplay(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
): ProviderUsageDisplay | undefined {
  if (isMagpieModelProvider(current)) {
    // The server puts the most recently serving Magpie provider first.
    return displays.find((display) => isMagpieBadgeProvider(display.provider))
  }
  return displays.find((display) => display.provider === current)
}

/** Remember only the most recent subscription in this view, including its model scope. */
export function retainSubscriptionSelection(
  previous: ModelSelection | undefined,
  current: ModelSelection | undefined,
): ModelSelection | undefined {
  return current !== undefined &&
    (Object.hasOwn(PROVIDER_NAMES, current.provider) ||
      isMagpieModelProvider(current.provider))
    ? current
    : previous
}

/** At most one provider; no known selection or no usage means no badge. */
export function collapsedDisplays(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
): readonly ProviderUsageDisplay[] {
  const match = currentDisplay(displays, current)
  return match === undefined ? [] : [match]
}

/**
 * `always` mode: the current model's provider while it reports usage,
 * otherwise the rotation steps through the providers that do, in display
 * order, wrapping around. The index is taken modulo the current provider
 * count, so providers appearing or dropping out stay inside range; the
 * sequence itself may shift when the roster changes. Unlike `recent`, the
 * retained subscription does not pin the pill — that retention is exactly
 * what this mode exists to escape.
 * @param displays - providers with usage, in display order.
 * @param current - the provider of the session's current model.
 * @param step - rotation tick; consecutive ticks advance one provider.
 */
export function rotatingDisplay(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
  step: number,
): readonly ProviderUsageDisplay[] {
  if (displays.length === 0) return []
  const match = currentDisplay(displays, current)
  if (match !== undefined) return [match]
  const index = Number.isFinite(step) ? Math.floor(step) : 0
  return [
    displays[((index % displays.length) + displays.length) % displays.length]!,
  ]
}

/** Order for the expanded dialog: the current provider first, the rest in poll order. */
export function expandedDisplays(
  displays: readonly ProviderUsageDisplay[],
  current: string | undefined,
): readonly ProviderUsageDisplay[] {
  const match = currentDisplay(displays, current)
  return match === undefined
    ? displays
    : [match, ...displays.filter((d) => d !== match)]
}

/**
 * A provider's logged-in accounts, the effective default first. When no
 * account is flagged default the first listed stands in, matching what
 * direct routes fall back to.
 */
function accountsOf(status: ProviderStatus | undefined): AccountStatus[] {
  if (status === undefined || status.accounts.length === 0) return []
  // Do not promote the first listed account to "default": compact bars must
  // require an explicit default, while pillAccountOf still falls back to the
  // first listed account for the text row.
  return [...status.accounts].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  )
}

/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate(
  key: SubscriptionsKey,
  params?: Record<string, unknown>,
): string {
  return en[key].replace(/\{(\w+)\}/g, (_, name: string) =>
    String(params?.[name] ?? ''),
  )
}

type Translate = (
  key: SubscriptionsKey,
  params?: Record<string, unknown>,
) => string

/** Localized label of one usage window (kind, plus the model scope when named). */
function usageWindowLabel(t: Translate, window: UsageWindow): string {
  const base =
    window.kind === 'session'
      ? t('usageSession')
      : window.kind === 'weekly'
        ? t('usageWeekly')
        : t('usageWindow')
  return window.scope !== undefined && window.scope !== ''
    ? `${base} · ${window.scope}`
    : base
}

/**
 * The composer subscription-usage badge: a pill reading e.g.
 * `Codex 6d1h 25%` for the current model's provider, opening a dialog with
 * every provider's accounts and their windows. Returns null when no data is
 * available.
 */
const STATS_ROW_SELECTOR = markerSelector(
  HOST_CONTRACT.markers.composerStats.row,
)
const STATS_DOCK_SELECTOR = markerSelector(
  HOST_CONTRACT.markers.composerStats.dock,
)

export function SubscriptionUsageBadge({
  rpc,
  currentModel,
  selectedModel,
  t,
  rotationMs,
  headerPlacement = false,
}: BadgeProps) {
  const translate: Translate = t ?? fallbackTranslate
  const [displays, setDisplays] = useState<ProviderUsageDisplay[]>([])
  const [polledModel, setPolledModel] = useState<ModelSelection | undefined>(
    undefined,
  )
  const pollModel = currentModel !== undefined && !headerPlacement
  const selection = pollModel ? polledModel : selectedModel
  const [lastSubscription, setLastSubscription] = useState<
    ModelSelection | undefined
  >(undefined)
  const displayMode = useUsageBadgeMode()
  const quotaMode = useQuotaDisplayMode()
  const styleMode = useUsageBadgeStyle()
  const budgetTargetEnabled = useBudgetTargetLine()
  const colorPreset = useUsageColorPreset()
  const quotaNow = useQuotaClock()
  const now = Math.max(quotaNow, Date.now())
  const current = selection?.provider
  // A child header follows its last aggregated route, including an unknown or
  // non-subscription route; retention and rotation belong to the composer.
  const badgeSelection = headerPlacement
    ? selection
    : retainSubscriptionSelection(lastSubscription, selection)
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  // Rotation tick for the composer's `always` mode; headers never rotate.
  const [rotation, setRotation] = useState(0)
  // The provider the pill showed when the dialog opened; an open dialog
  // keeps leading with it while the rotation keeps ticking underneath.
  const [dialogLead, setDialogLead] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailure, setRefreshFailure] = useState<UsageAccountFailure>()
  const cacheSyncRequested = useRef(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  // Composer-only invisible marker locates the host stats row even while the
  // pill itself is portaled. A header has no dock seat.
  const seatRef = useRef<HTMLSpanElement | null>(null)
  // The inject face may be re-evaluated (new callback identities) on
  // re-render; the composer model poll reads through this ref.
  const currentRef = useRef(currentModel)
  currentRef.current = currentModel
  // Last-known-good windows per account (keyed `provider:accountKey`), kept
  // across a failed poll (e.g. a 429 during the server's own negative-cache
  // cooldown) so a row doesn't flicker away — it only disappears once the
  // account actually logs out or a fetch succeeds but reports the window as
  // unsupported. Observation metadata (freshness) shares this lifecycle: an
  // entry is dropped wherever its windows are dropped.
  const lastKnownRef = useRef(new Map<string, UsageWindow[]>())
  const lastCreditsRef = useRef(new Map<string, UsageCredit[]>())
  const observationsRef = useRef(
    new Map<
      string,
      {
        observedAt?: number | undefined
        stale: boolean
        refreshFailed?: boolean
      }
    >(),
  )
  const plansRef = useRef(new Map<string, string>())
  const lastRoundRef = useRef<
    Extract<BadgeRoundOutcome, { kind: 'completed' }> | undefined
  >(undefined)
  const failureVersionsRef = useRef(new Map<string, number>())
  const errorStateRef = useRef<UsageRefreshErrorState>(
    emptyUsageRefreshErrors(),
  )

  const updateDisplays = useCallback((snapshot: BadgeRosterSnapshot): void => {
    const { roster, refreshed, visibleModels, magpieState } = snapshot
    setDisplays((previous) => [
      ...groupUsageDisplays(
        roster,
        lastKnownRef.current,
        plansRef.current,
        lastCreditsRef.current,
      ).map((display) => ({
        ...display,
        accounts: display.accounts.map((account) => ({
          ...account,
          // Filter only the display row, not last-known usage.
          windows: visibleUsageWindows(
            display.provider,
            account.windows,
            visibleModels.get(display.provider),
          ),
          ...observationsRef.current.get(`${display.provider}:${account.key}`),
        })),
      })),
      ...previous
        .filter(
          (display) =>
            !refreshed.has(display.provider) &&
            !(
              magpieState !== 'unavailable' &&
              isMagpieBadgeProvider(display.provider)
            ),
        )
        .map((display) => ({
          ...display,
          accounts: display.accounts.map((account) => ({
            ...account,
            stale: true,
          })),
        })),
    ])
  }, [])

  const applyUsage = useCallback(
    (provider: BadgeProvider, account: AccountStatus, usage: ProviderUsage) => {
      const key = usageKeyOf(provider, account)
      if (usage.plan !== undefined) plansRef.current.set(key, usage.plan)
      else plansRef.current.delete(key)
      const hasCredits = usage.credits !== undefined && usage.credits.length > 0
      if (hasCredits) lastCreditsRef.current.set(key, usage.credits!)
      else lastCreditsRef.current.delete(key)
      if (!usage.supported) {
        lastKnownRef.current.delete(key)
        lastCreditsRef.current.delete(key)
        observationsRef.current.delete(key)
        return
      }
      if (!usage.windows || usage.windows.length === 0) {
        lastKnownRef.current.delete(key)
        if (hasCredits) {
          observationsRef.current.set(key, {
            observedAt: usage.observedAt ?? Date.now(),
            stale: usage.stale === true,
            refreshFailed: usage.refreshFailed === true,
          })
        } else observationsRef.current.delete(key)
        return
      }
      lastKnownRef.current.set(key, usage.windows)
      observationsRef.current.set(key, {
        observedAt: usage.observedAt ?? Date.now(),
        stale: usage.stale === true,
        refreshFailed: usage.refreshFailed === true,
      })
    },
    [],
  )

  const applyRoundOutcome = useCallback(
    (outcome: BadgeRoundOutcome): void => {
      if (outcome.kind === 'status-error') {
        for (const key of lastKnownRef.current.keys()) failUsage(rpc!, key)
        for (const [key, observation] of observationsRef.current) {
          observationsRef.current.set(key, {
            ...observation,
            stale: true,
            refreshFailed: true,
          })
        }
        errorStateRef.current = recordStatusRefreshError(outcome.error)
        for (const key of lastKnownRef.current.keys())
          failureVersionsRef.current.set(key, readUsageCacheVersion(rpc!, key))
        setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
        setDisplays((previous) =>
          previous.map((display) => ({
            ...display,
            accounts: display.accounts.map((account) => ({
              ...account,
              stale: true,
            })),
          })),
        )
        return
      }
      lastRoundRef.current = outcome
      const { roster, refreshed, magpieState, results } = outcome
      const live = new Set(
        roster.map(({ provider, account }) => usageKeyOf(provider, account)),
      )
      for (const key of lastKnownRef.current.keys()) {
        const provider = key.split(':', 1)[0] as BadgeProvider
        const removedMagpieProvider =
          magpieState !== 'unavailable' && isMagpieBadgeProvider(provider)
        if (
          (refreshed.has(provider) || removedMagpieProvider) &&
          !live.has(key)
        ) {
          lastKnownRef.current.delete(key)
          lastCreditsRef.current.delete(key)
          observationsRef.current.delete(key)
          plansRef.current.delete(key)
        }
      }
      for (const { provider, account } of roster) {
        const key = usageKeyOf(provider, account)
        observationsRef.current.set(key, {
          ...observationsRef.current.get(key),
          stale: true,
        })
      }
      for (const result of results) {
        if (result.status === 'fulfilled') {
          const { provider, account, usage } = result.value
          applyUsage(provider, account, usage)
        }
      }
      const keys = roster.map(({ provider, account }) =>
        usageKeyOf(provider, account),
      )
      errorStateRef.current = recordAccountRefreshResults(keys, results)
      failureVersionsRef.current = new Map(outcome.failureVersions)
      if (outcome.statusError !== undefined)
        errorStateRef.current.statusError = outcome.statusError
      setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
      updateDisplays(outcome)
    },
    [applyUsage, rpc, updateDisplays],
  )

  // A new connection may reuse account keys for a different user.
  useEffect(() => {
    lastRoundRef.current = undefined
    lastKnownRef.current.clear()
    lastCreditsRef.current.clear()
    observationsRef.current.clear()
    plansRef.current.clear()
    errorStateRef.current = emptyUsageRefreshErrors()
    failureVersionsRef.current.clear()
    cacheSyncRequested.current = false
    setRefreshFailure(undefined)
    setDisplays([])
    setOpen(false)
  }, [rpc])

  const syncFromCache = useCallback((): void => {
    if (rpc === undefined) return
    if (sharedBadgeRefresh(rpc).isBusy()) {
      cacheSyncRequested.current = true
      return
    }
    const snapshot = lastRoundRef.current
    if (snapshot === undefined) return
    for (const { provider, account } of snapshot.roster) {
      const key = usageKeyOf(provider, account)
      const cached = readUsageCache(rpc, key)
      const failure = errorStateRef.current.accountErrors.get(key)
      if (failure !== undefined) {
        const version = readUsageCacheVersion(rpc, key)
        const failedAt = failureVersionsRef.current.get(key) ?? version
        if (
          cached === undefined ||
          version <= failedAt ||
          cached.refreshFailed === true
        )
          continue
        errorStateRef.current.accountErrors.delete(key)
        failureVersionsRef.current.delete(key)
      } else if (errorStateRef.current.statusError !== undefined) {
        continue
      }
      if (cached !== undefined) applyUsage(provider, account, cached)
    }
    setRefreshFailure(resolveUsageRefreshFailure(errorStateRef.current))
    updateDisplays(snapshot)
  }, [applyUsage, rpc, updateDisplays])

  useEffect(() => {
    if (rpc === undefined || displayMode === 'hidden') return
    const sync = (): void => syncFromCache()
    const unsubscribe = subscribeUsage(rpc, sync)
    window.addEventListener('focus', sync)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', sync)
    }
  }, [rpc, displayMode, syncFromCache])

  // Subscribe before requesting so sibling mounts join one round and receive
  // its outcome without retaining unmounted component closures.
  useEffect(() => {
    if (rpc === undefined || displayMode === 'hidden') return
    let active = true
    const shared = sharedBadgeRefresh(rpc)
    const unsubscribe = shared.subscribe({
      onStart: () => {
        if (active) setRefreshing(true)
      },
      onOutcome: (outcome) => {
        if (active) applyRoundOutcome(outcome)
      },
      onSettled: () => {
        if (!active) return
        setRefreshing(false)
        if (cacheSyncRequested.current) {
          cacheSyncRequested.current = false
          syncFromCache()
        }
      },
    })
    if (shared.isBusy()) setRefreshing(true)
    const request = (): void => {
      void shared.request(false)
    }
    window.addEventListener(USAGE_BADGE_REFRESH_EVENT, request)
    void shared.request(false)
    const timer = setInterval(request, USAGE_POLL_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener(USAGE_BADGE_REFRESH_EVENT, request)
      unsubscribe()
      setRefreshing(false)
    }
  }, [rpc, displayMode, applyRoundOutcome, syncFromCache])

  useEffect(() => {
    if (!pollModel) return
    let cancelled = false
    let inflight = false
    const reload = (): void => {
      const read = currentRef.current
      if (read === undefined || inflight) return
      inflight = true
      void read()
        .then(
          (model) => {
            if (cancelled) return
            setLastSubscription((previous) =>
              retainSubscriptionSelection(previous, model),
            )
            setPolledModel(model)
          },
          () => {
            /* keep the last known provider; the next tick retries */
          },
        )
        .finally(() => {
          inflight = false
        })
    }
    reload()
    const timer = setInterval(reload, MODEL_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [pollModel])

  const pos = useSubscriptionAnchoredPosition({
    open,
    anchorRef: rootRef,
    panelRef,
    side: 'top',
    gap: PANEL_GAP,
    margin: PANEL_MARGIN,
  })
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // Sit on the host's stats row when there is one. Hosts through 0.2.0 render
  // their time/token pills in a row apart from the dock, marked
  // `data-composer-stats`; every dock entry is its own row in the composer
  // bar, so a badge rendered in place lands under those pills, and rendering
  // into the row makes it a third pill on their line. The marker is watched
  // (the row mounts only once the session has steps or tokens, and unmounts
  // with them). From 0.2.1 the shipped pills are dock entries like this
  // badge, each anchored `data-composer-stat`, so the in-place seat already
  // shares their row; seeing a docked anchor ends the watch for a row that
  // will not appear.
  const [statsRow, setStatsRow] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const seat = seatRef.current
    if (seat === null || headerPlacement) return
    const scope = statsScopeOf(seat)
    if (scope === null) return
    const find = (): HTMLElement | null =>
      scope.querySelector<HTMLElement>(STATS_ROW_SELECTOR)
    const settle = (): void => {
      const row = find()
      setStatsRow(row)
      if (row === null && scope.querySelector(STATS_DOCK_SELECTOR) !== null)
        observer.disconnect()
    }
    const observer = new MutationObserver(settle)
    observer.observe(scope, { childList: true, subtree: true })
    settle()
    return () => {
      observer.disconnect()
    }
  }, [headerPlacement])

  // `always` mode advances the rotation on its own cadence; other modes
  // never advance, so the pill never changes on its own.
  useEffect(() => {
    if (displayMode !== 'always' || headerPlacement) return
    const interval =
      rotationMs !== undefined && Number.isFinite(rotationMs) && rotationMs > 0
        ? rotationMs
        : BADGE_ROTATION_INTERVAL_MS
    const timer = setInterval(() => {
      setRotation((step) => step + 1)
    }, interval)
    return () => {
      clearInterval(timer)
    }
  }, [displayMode, rotationMs, headerPlacement])

  const seat = headerPlacement ? null : (
    <span ref={seatRef} style={styles.seat} aria-hidden />
  )
  // `always` follows the live model, not the retained subscription: the
  // retention pins the pill in `recent`, which is what this mode escapes.
  const collapsed = headerPlacement
    ? collapsedDisplays(displays, badgeSelection?.provider)
    : displayMode === 'always'
      ? rotatingDisplay(displays, current, rotation)
      : collapsedDisplays(displays, badgeSelection?.provider)
  const visible = displayMode !== 'hidden' && collapsed.length > 0
  // Reset the dialog whenever its badge is hidden or has no visible accounts,
  // so restored data cannot reopen a stale panel without a new user action.
  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])
  if (!visible) return seat

  // Model scope only while the pill shows the current model's provider;
  // a rotated provider has no live model, so it reads at account level.
  const pillModel = headerPlacement
    ? badgeSelection?.model
    : displayMode === 'always'
      ? current === collapsed[0]?.provider
        ? selection?.model
        : undefined
      : badgeSelection?.model
  const label = compactSegment(collapsed[0]!, pillModel, translate, quotaMode)
  const compactRows =
    styleMode === 'compact'
      ? compactQuotaRows(collapsed[0]!, now, budgetTargetEnabled)
      : []
  const compact = compactRows.length > 0
  const compactSummary = compactRows
    .map((row) => {
      const target =
        row.target === undefined
          ? ''
          : `, ${translate('budgetTargetValue', {
              percent: Math.round(
                quotaMode === 'used' ? 100 - row.target : row.target,
              ),
            })}`
      return `${row.shortLabel}: ${quotaText(row.usedPercent, quotaMode, translate)}${target}`
    })
    .join(' · ')
  const accessibleLabel = compact
    ? [
        collapsed[0]!.name,
        translate('quotaDefaultAccount'),
        compactSummary,
      ].join(' · ')
    : label
  // The dialog opens from the badge, so it follows the provider and model the
  // badge shows (a retained subscription when the current model is not one).
  // In `always` mode the pill moves under the cursor, so an open dialog keeps
  // the provider that was showing when it opened instead of reordering live.
  const dialogProvider = headerPlacement
    ? badgeSelection?.provider
    : open && displayMode === 'always'
      ? dialogLead
      : badgeSelection?.provider
  const dialogModel = headerPlacement
    ? badgeSelection?.model
    : open && displayMode === 'always'
      ? dialogLead === current
        ? selection?.model
        : undefined
      : badgeSelection?.model
  const expanded = expandedDisplays(displays, dialogProvider)
  const dialogModelProvider = currentDisplay(expanded, dialogProvider)?.provider
  // A retained or rotated provider leads the dialog and owns its model-scope
  // preview, but only the live route earns the current tag.
  const currentTagProvider = currentDisplay(expanded, current)?.provider
  const title = translate('usageBadgeTitle')
  const refreshState: UsageRefreshState = refreshing
    ? 'refreshing'
    : refreshFailure === undefined
      ? 'idle'
      : 'error'
  const refreshErrorText =
    refreshFailure?.kind === 'message'
      ? refreshFailure.message
      : translate('usageBadgeLatestQuotaUnavailable')
  const refreshNote =
    refreshState === 'refreshing'
      ? translate('usageBadgeRefreshing')
      : refreshState === 'error'
        ? translate('usageBadgeRefreshFailed', {
            message: refreshErrorText,
          })
        : undefined
  const PillIcon =
    refreshState === 'refreshing'
      ? RefreshingIcon
      : refreshState === 'error'
        ? RefreshFailedIcon
        : UsageBadgeIcon

  const toggle = (): void => {
    setDialogLead(collapsed[0]?.provider)
    setOpen(!open)
    if (rpc !== undefined) {
      const shared = sharedBadgeRefresh(rpc)
      // Unlike pooled OAuth usage, several external sources fetch even on a
      // plain read. An idle ineligible click must therefore use local cache.
      if (!shared.isBusy() && !shared.allowsForce()) syncFromCache()
      else void shared.request(true)
    }
  }

  const pill = (
    <span ref={rootRef} style={styles.anchor}>
      <style>{subscriptionChromeCss}</style>
      <button
        type="button"
        className="dsh-subscription-usage-pill"
        data-subscription-quota-style={compact ? 'compact' : 'text'}
        style={{
          ...styles.pill,
          ...(compact ? styles.compactPill : {}),
          ...(hover || open ? styles.pillActive : {}),
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={refreshing || undefined}
        aria-label={[title, accessibleLabel, refreshNote]
          .filter(Boolean)
          .join(' · ')}
        title={[title, compact ? accessibleLabel : undefined, refreshNote]
          .filter(Boolean)
          .join(' · ')}
        data-refresh-state={refreshState}
        onMouseEnter={() => {
          setHover(true)
        }}
        onMouseLeave={() => {
          setHover(false)
        }}
        onClick={toggle}
      >
        <span
          className="dsh-subscription-usage-pill-icon"
          style={refreshState === 'error' ? styles.iconError : styles.icon}
        >
          <PillIcon />
        </span>
        {compact ? (
          <>
            <span style={styles.label} aria-hidden="true">
              {collapsed[0]!.name}
            </span>
            <span style={styles.compactStack} aria-hidden="true">
              {compactRows.map((row) => {
                const tone =
                  row.target === undefined
                    ? undefined
                    : budgetTargetTone(
                        row.remainingPercent,
                        row.target,
                        colorPreset,
                      )
                return (
                  <span
                    key={row.kind}
                    style={styles.compactLine}
                    data-subscription-quota-row={row.kind}
                  >
                    <span style={styles.compactShortLabel}>
                      {row.shortLabel}
                    </span>
                    <span
                      style={styles.compactTrack}
                      data-subscription-quota-track={row.kind}
                    >
                      <span
                        data-subscription-quota-fill={row.kind}
                        data-subscription-quota-remaining={Math.round(
                          row.remainingPercent,
                        )}
                        data-subscription-quota-displayed={Math.round(
                          quotaMode === 'used'
                            ? row.usedPercent
                            : row.remainingPercent,
                        )}
                        style={{
                          ...styles.compactFill,
                          width: `${quotaMode === 'used' ? row.usedPercent : row.remainingPercent}%`,
                          background: compactQuotaColor(row, colorPreset),
                        }}
                      />
                      {row.target !== undefined && (
                        <span
                          data-subscription-budget-target={row.kind}
                          data-subscription-budget-percent={Math.round(
                            row.target,
                          )}
                          data-subscription-budget-tone={tone}
                          style={{
                            ...styles.budgetTargetMarker,
                            left: `clamp(1px, ${quotaMode === 'used' ? 100 - row.target : row.target}%, calc(100% - 1px))`,
                            background:
                              tone === 'over'
                                ? 'var(--dsw-alias-state-error-primary)'
                                : tone === 'near'
                                  ? 'var(--dsw-alias-state-warn-label)'
                                  : 'var(--dsw-alias-label-primary)',
                          }}
                        />
                      )}
                    </span>
                  </span>
                )
              })}
            </span>
          </>
        ) : (
          <span style={styles.label}>{label}</span>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={title}
            className="dsh-subscription-usage-panel"
            style={{ ...styles.panel, ...(pos ?? MEASURE_STYLE) }}
          >
            <div style={styles.title}>
              <span style={styles.titleLabel}>
                <UsageBadgeIcon />
                {title}
              </span>
              {refreshState === 'refreshing' && (
                <span style={styles.titleStatus}>{refreshNote}</span>
              )}
            </div>
            <div style={styles.titleRule} aria-hidden />
            {refreshState === 'error' && (
              <div role="status" style={styles.refreshError}>
                {refreshNote}
              </div>
            )}
            {expanded.map((d, index) => (
              <section
                key={d.provider}
                style={index === 0 ? undefined : styles.section}
              >
                <div style={styles.providerRow}>
                  <span style={styles.providerName}>
                    {d.name}
                    {d.provider === currentTagProvider && (
                      <span style={styles.currentTag}>
                        {translate('usageBadgeCurrent')}
                      </span>
                    )}
                  </span>
                  {d.accounts.length === 1 && (
                    <AccountMeta
                      account={d.accounts[0]!}
                      translate={translate}
                    />
                  )}
                </div>
                <CodexExhaustionNotice display={d} translate={translate} />
                {d.accounts.map((account, accountIndex) => (
                  <div
                    key={account.key}
                    style={accountIndex === 0 ? undefined : styles.accountBlock}
                  >
                    {d.accounts.length > 1 && (
                      <div style={styles.accountRow}>
                        <AccountMeta account={account} translate={translate} />
                      </div>
                    )}
                    <AccountWindows
                      key={`${d.provider}:${dialogModel ?? ''}`}
                      windows={account.windows}
                      credits={account.credits}
                      observedAt={account.observedAt}
                      stale={account.stale}
                      model={
                        d.provider === dialogModelProvider
                          ? dialogModel
                          : undefined
                      }
                      provider={d.provider}
                      translate={translate}
                    />
                  </div>
                ))}
              </section>
            ))}
          </div>,
          document.body,
        )}
    </span>
  )

  if (headerPlacement) return pill
  return (
    <>
      {seat}
      {statsRow !== null && statsRow.isConnected
        ? createPortal(pill, statsRow)
        : pill}
    </>
  )
}

/** How far statsScopeOf walks looking for `composerStats.row`. */
const LEGACY_STATS_SCOPE_DEPTH = 4

/**
 * Scope for the legacy stats row. The nearest ancestor within
 * LEGACY_STATS_SCOPE_DEPTH that contains `composerStats.row`, so a badge
 * does not adopt another composer's pills. When none does, the seat's
 * parent: the slot outlet, which holds sibling `composerStats.dock` anchors
 * on hosts whose pills are dock entries.
 */
function statsScopeOf(seat: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = seat.parentElement
  for (
    let depth = 0;
    node !== null && depth < LEGACY_STATS_SCOPE_DEPTH;
    depth++
  ) {
    if (node.querySelector(STATS_ROW_SELECTOR) !== null) return node
    node = node.parentElement
  }
  return seat.parentElement
}

/** Warn only when every displayed Codex account has a known exhausted window. */
export function CodexExhaustionNotice({
  display,
  translate,
}: {
  display: ProviderUsageDisplay
  translate: Translate
}) {
  if (
    display.provider !== 'codex' ||
    display.accounts.length === 0 ||
    display.accounts.some(
      (account) =>
        account.windows.length === 0 ||
        !account.windows.some(
          (window) =>
            Number.isFinite(window.usedPercent) && window.usedPercent >= 100,
        ),
    )
  )
    return null
  return (
    <p role="status" style={{ ...styles.providerMeta, margin: '8px 0 0' }}>
      {translate('usageBadgeAllCodexExhausted')}
    </p>
  )
}

/**
 * One account's handle, Magpie kind, and plan. The kind is a fallback identity
 * for gateway accounts without an alias, so parallel rows never render empty.
 */
export function AccountMeta({
  account,
  translate,
}: {
  account: AccountUsageDisplay
  translate: Translate
}) {
  const parts = [
    account.account,
    account.kind === undefined
      ? undefined
      : magpieAccountKindLabel(translate, account.kind),
    account.plan === undefined
      ? undefined
      : translate('usagePlan', { plan: account.plan }),
  ].filter((part): part is string => part !== undefined && part !== '')
  return (
    <span style={styles.providerMeta} title={account.account}>
      {account.isDefault && (
        <span style={styles.defaultStar} aria-label="default">
          ★{' '}
        </span>
      )}
      {parts.join(' · ')}
    </span>
  )
}

export function creditObservationStale(
  observedAt: number | undefined,
  stale: boolean | undefined,
  now: number,
): boolean {
  return (
    stale === true ||
    observedAt === undefined ||
    !Number.isFinite(observedAt) ||
    observedAt > now ||
    now - observedAt > USAGE_FRESHNESS_MS
  )
}

/** Preview each account independently; remaining visible quotas stay accessible. */
export function AccountWindows({
  windows,
  credits = [],
  model,
  provider,
  translate,
  observedAt,
  stale,
}: {
  windows: readonly UsageWindow[]
  credits?: readonly UsageCredit[] | undefined
  model: string | undefined
  provider?: BadgeProvider
  translate: Translate
  observedAt?: number | undefined
  stale?: boolean | undefined
}) {
  const now = useQuotaClock()
  const creditsStale = creditObservationStale(observedAt, stale, now)
  const creditRows = credits.length > 0 && (
    <dl style={styles.details}>
      {credits.map((credit, index) => (
        <Fragment key={index}>
          <dt style={styles.dt}>{magpieCreditLabel(translate, credit)}</dt>
          <dd style={styles.dd}>
            {credit.text}
            {creditsStale ? ` · ${translate('usageMeterStale')}` : ''}
          </dd>
        </Fragment>
      ))}
    </dl>
  )
  if (windows.length === 0)
    return (
      creditRows || (
        <p style={styles.providerMeta}>{translate('usageNoVisibleModels')}</p>
      )
    )
  const { shown, hidden } = previewWindows(windows, model, provider)
  const rows = (items: readonly UsageWindow[]) => (
    <dl style={styles.details}>
      {items.map((w, i) => (
        <WindowRow
          key={i}
          label={`${usageWindowLabel(translate, w)}${model !== undefined && w.scope === model ? ` · ${translate('usageBadgeCurrent')}` : ''}`}
          window={w}
          t={translate}
          observedAt={observedAt}
          stale={stale}
        />
      ))}
    </dl>
  )
  return (
    <>
      {creditRows}
      {rows(shown)}
      {hidden.length > 0 && (
        <details style={styles.moreWindows}>
          <summary style={styles.moreSummary}>
            {translate('usageBadgeMoreWindows', { count: hidden.length })}
          </summary>
          {rows(hidden)}
        </details>
      )}
    </>
  )
}

/** One `dt`/`dd` pair: window name → `25% · 6d1h`, with the bar underneath. */
function WindowRow({
  label,
  window: w,
  t,
  observedAt,
  stale,
}: {
  label: string
  window: UsageWindow
  t: Translate
  observedAt?: number | undefined
  stale?: boolean | undefined
}) {
  const quotaMode = useQuotaDisplayMode()
  return (
    <>
      <dt style={styles.dt}>{label}</dt>
      <dd style={styles.dd}>
        {quotaText(w.usedPercent, quotaMode, t)}
        {w.resetsAt !== undefined && Number.isFinite(w.resetsAt) && (
          <span style={styles.reset}>
            {' · '}
            {w.resetsAt <= Date.now()
              ? t('quotaExpiredWindow')
              : windowLabel(w)}
          </span>
        )}
      </dd>
      <UsageMeter
        window={w}
        t={t}
        style={styles.bar}
        observedAt={observedAt}
        stale={stale}
      />
    </>
  )
}

/**
 * Unplaced portal panel: hidden but laid out so the clamp measures real
 * dimensions (the `useAnchoredPosition` measure pass).
 */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

const styles: Record<string, CSSProperties> = {
  seat: { display: 'none' },
  anchor: { minWidth: 0, maxWidth: '100%', display: 'inline-flex' },
  // Mirrors the host StatsPills pill so the badge reads as a sibling of the
  // shipped time/token pills.
  pill: {
    boxSizing: 'border-box',
    maxWidth: '100%',
    color: 'var(--dsw-alias-label-tertiary)',
    font: 'inherit',
    fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
    whiteSpace: 'nowrap',
    background: 'transparent',
    border: 'none',
    borderRadius: 999,
    alignItems: 'center',
    gap: 6,
    padding: '1px 8px',
    display: 'inline-flex',
    cursor: 'pointer',
  },
  compactPill: {
    minHeight: 28,
    padding: '2px 4px',
    gap: 5,
    justifyContent: 'center',
  },
  compactStack: {
    display: 'inline-flex',
    flexShrink: 0,
    flexDirection: 'column',
    justifyContent: 'center',
    gap: 3,
  },
  compactLine: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 9,
  },
  compactShortLabel: {
    width: 18,
    minWidth: 18,
    textAlign: 'right',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 9,
    lineHeight: '10px',
  },
  compactTrack: {
    width: 48,
    height: 6,
    display: 'block',
    position: 'relative',
    borderRadius: 999,
    overflow: 'visible',
    background: 'var(--dsw-alias-border-l2)',
  },
  compactFill: {
    display: 'block',
    height: '100%',
    borderRadius: 'inherit',
  },
  budgetTargetMarker: {
    position: 'absolute',
    top: -1,
    height: 8,
    width: 2,
    borderRadius: 999,
    transform: 'translateX(-50%)',
    boxShadow: '0 0 0 1px var(--dsw-alias-bg-layer-1)',
    pointerEvents: 'none',
  },
  pillActive: {
    background: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-secondary)',
  },
  label: { textOverflow: 'ellipsis', minWidth: 0, overflow: 'hidden' },
  icon: { display: 'inline-flex', flexShrink: 0 },
  iconError: {
    display: 'inline-flex',
    flexShrink: 0,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  // Mirrors the host stat-dialog panel. The menu fill is translucent by
  // design and only the host's backdrop blur keeps it readable as a surface:
  // without the blur the transcript behind the dialog stays sharp and shows
  // through the fill.
  panel: {
    position: 'fixed',
    zIndex: 1100,
    boxSizing: 'border-box',
    background: 'var(--dsw-specific-menu)',
    backdropFilter: 'var(--dsw-menu-backdrop-filter)',
    width: 'max-content',
    minWidth: 'min(300px, 100vw - 24px)',
    maxWidth: 'min(440px, 100vw - 24px)',
    maxHeight: 'min(560px, 100dvh - 24px)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    boxShadow: 'var(--dsw-elevation-prominent)',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'default',
    border: 0,
    borderRadius: 'var(--dsw-radius-lg, 16px)',
    padding: 16,
    fontSize: 12,
    lineHeight: '18px',
  },
  title: {
    color: 'var(--dsw-alias-label-primary)',
    display: 'flex',
    justifyContent: 'space-between',
    gap: 16,
    marginBottom: 8,
    fontWeight: 500,
  },
  titleLabel: {
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    display: 'inline-flex',
  },
  titleRule: {
    borderTop: '0.5px solid var(--dsw-alias-border-l2)',
    marginBottom: 10,
  },
  titleStatus: {
    color: 'var(--dsw-alias-label-tertiary)',
    fontWeight: 400,
    whiteSpace: 'nowrap',
  },
  refreshError: {
    color: 'var(--dsw-alias-state-error-primary)',
    marginBottom: 10,
    overflowWrap: 'anywhere',
  },
  section: {
    marginTop: 12,
    paddingTop: 10,
    borderTop: '0.5px solid var(--dsw-alias-border-l2)',
  },
  providerRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 16,
    marginBottom: 6,
  },
  providerName: {
    color: 'var(--dsw-alias-label-primary)',
    fontWeight: 500,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  currentTag: {
    fontSize: 10,
    lineHeight: '14px',
    fontWeight: 400,
    padding: '0 5px',
    borderRadius: 7,
    color: 'var(--dsw-alias-label-secondary)',
    background: 'var(--dsw-alias-interactive-bg-hover)',
  },
  providerMeta: {
    color: 'var(--dsw-alias-label-tertiary)',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  // Same star and color as the default-account marker in Settings → 订阅.
  defaultStar: { color: 'var(--dsw-alias-state-warn-label)' },
  accountBlock: { marginTop: 8 },
  accountRow: { display: 'flex', marginBottom: 4 },
  details: {
    color: 'var(--dsw-alias-label-tertiary)',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) max-content',
    gap: '4px 16px',
    margin: 0,
  },
  moreWindows: { marginTop: 8 },
  moreSummary: {
    cursor: 'pointer',
    color: 'var(--dsw-alias-label-secondary)',
    marginBottom: 8,
  },
  dt: { minWidth: 0, margin: 0, overflowWrap: 'anywhere' },
  dd: {
    minWidth: 0,
    margin: 0,
    color: 'var(--dsw-alias-label-secondary)',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
  },
  reset: { color: 'var(--dsw-alias-label-tertiary)' },
  bar: {
    gridColumn: '1 / -1',
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
    background: 'var(--dsw-alias-border-l2)',
    marginBottom: 2,
  },
}
