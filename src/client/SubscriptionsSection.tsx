/**
 * Subscriptions settings section: one card per subscription provider with an
 * OAuth login/logout flow driven by the node half's
 * `/api/subscriptions-auth.<endpoint>` RPC routes. Login state lives server-side; the page polls `status` only while
 * a login attempt is busy, so an idle page never polls. All state is local
 * React state — the page has no store.
 *
 * Every color resolves through a `--dsw-alias-*` design token (the ui-theme
 * design-platform.css values flip under `body[data-ds-dark-theme]`), and
 * every user-visible string goes through the locale-bound `t` of the
 * 'settings.subscriptions' namespace. Buttons and inputs take the
 * native settings vocabulary with shared, scoped control states.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import { en } from './locales.js'
import {
  resetActionBlock,
  resetActionTarget,
  resetConfirmationPercents,
  resetConfirmationWarningKey,
  resetConsumeMessageKey,
} from './reset-action.js'
import type { ResetConfirmationDetails } from './reset-action.js'
import { visibleUsageWindows } from './usage-window-filter.js'
import { ProviderAccountManager } from './ProviderAccountManager.js'
import { providerSettingsCss } from './provider-settings-styles.js'
import { ExternalUsageCards } from './ExternalUsageCards.js'
import { OllamaCard } from './OllamaCard.js'
import { MagpieUsageCards } from './MagpieUsageCards.js'
import { UsageMeter } from './UsageMeter.js'
import { quotaText, useQuotaClock } from './quota-display.js'
import {
  ResetCreditsDisclosure,
  ResetCreditsErrorLine,
  showsResetCredits,
} from './reset-credits-view.js'
import { UsageBadgeDisplaySetting } from './UsageBadgeDisplaySetting.js'
import {
  USAGE_BADGE_REFRESH_EVENT,
  useQuotaDisplayMode,
} from './usage-badge-preferences.js'
import { subscriptionCardStyles as cardStyles } from './subscription-card-styles.js'
import type { SubscriptionsKey } from './locales.js'

import {
  callSubscriptionsAuth,
  messageOf,
  SubscriptionsAuthError,
} from './subscriptions-rpc.js'
export { callSubscriptionsAuth } from './subscriptions-rpc.js'

/** Poll cadence while a provider login attempt is busy. */
const POLL_INTERVAL_MS = 2000

/** Subscription provider ids, fixed by the node half's OAuth adapters. */
export type SubscriptionProvider =
  'codex' | 'claude' | 'grok' | 'copilot' | 'antigravity'

/** One logged-in account as answered by the `status` endpoint. */
export interface AccountStatus {
  key: string
  account?: string
  expiresAt?: number
  plan?: string
  /** Magpie card kind, when this account came through the gateway. */
  kind?: string
  isDefault: boolean
}

/** One provider's login state as answered by the `status` endpoint. */
export interface ProviderStatus {
  /** Picker selection; absent follows discovery, [] hides all model quotas. */
  visibleModels?: string[]
  busy: boolean
  accounts: AccountStatus[]
  detail?: string
  /** The CLI version the route presents (Codex, Claude), and where it came from. */
  clientVersion?: { version: string; source: ClientVersionSource }
}

/** Where a presented CLI version came from; the tag names the source so a stale one is visible. */
export type ClientVersionSource = 'npm' | 'local' | 'fallback' | 'config'

const CLIENT_VERSION_SOURCES: Record<ClientVersionSource, SubscriptionsKey> = {
  npm: 'clientVersionNpm',
  local: 'clientVersionLocal',
  fallback: 'clientVersionFallback',
  config: 'clientVersionConfig',
}

/** `status` endpoint value: the node half owns this shape. */
interface StatusResponse {
  providers: Record<SubscriptionProvider, ProviderStatus>
}

interface StatusPreview {
  providers?: StatusResponse['providers']
}

/** Last displayable status per RPC identity, held only in browser memory. */
const statusPreviews = new WeakMap<
  SubscriptionsSectionInjected['rpc'],
  StatusPreview
>()
const pendingStatuses: Partial<Record<SubscriptionProvider, ProviderStatus>> =
  {}

/** One rate-limit window as answered by the `usage` endpoint. */
export interface UsageWindow {
  kind: 'session' | 'weekly' | 'other'
  scope?: string
  usedPercent: number
  resetsAt?: number
  startsAt?: number
  windowDurationMs?: number
  fixedWindow?: boolean
  /** Display-only assumed start; the marker rides it, never pace. */
  displayStartsAt?: number
}

export interface UsageCredit {
  label?: string
  text: string
  kind?: 'balance' | 'text'
}

/** `usage` endpoint value: the node half owns this shape. */
export interface ProviderUsage {
  observedAt?: number
  stale?: boolean
  refreshFailed?: boolean
  retryAt?: number
  supported: boolean
  windows?: UsageWindow[]
  credits?: UsageCredit[]
  plan?: string
  /**
   * Banked limit-reset grants. Codex entries carry id/expiry only. Claude
   * entries are one row per grant: `expiresAt` is when the grant expires, not
   * a window reset, and `resetsLeft` is the remaining credit count.
   */
  resetCredits?: ResetCreditView[]
  resetCreditsError?: string
}

/** One banked reset grant as the usage RPC returns it. */
export interface ResetCreditView {
  id?: string
  grantedAt?: number
  /** Epoch milliseconds when the grant expires. Never a periodic window reset. */
  expiresAt?: number
  resetsTotal?: number
  resetsLeft?: number
  usableNow?: boolean
  paused?: boolean
  /** Server metadata only. Claude has no redemption control. */
  claimable?: boolean
  /** Epoch milliseconds until which the grant is visible but not usable. */
  cooldownUntil?: number
}

/** `login` endpoint value: the URL the user completes OAuth at. */
interface LoginResponse {
  authorizeUrl: string
  /** Device-flow providers (copilot): the code the user types at authorizeUrl. */
  userCode?: string
}

/** Injected dependencies of {@link SubscriptionsSection} (slot `inject`). */
export interface SubscriptionsSectionInjected {
  /** Generic logical-RPC caller over the Connection transport. */
  rpc: ConnectionHandle['rpc']
  /** Section copy: translate a 'settings.subscriptions' key with `{name}` template params. */
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
}

/**
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
 */
export type SubscriptionsSectionProps = Partial<SubscriptionsSectionInjected>

/** Card display metadata, in page order (names are brand names, not translated). */
const PROVIDERS: readonly { id: SubscriptionProvider; name: string }[] = [
  { id: 'codex', name: 'Codex (ChatGPT)' },
  { id: 'claude', name: 'Claude' },
  { id: 'grok', name: 'Grok (X Premium)' },
  { id: 'copilot', name: 'GitHub Copilot' },
  { id: 'antigravity', name: 'Google Antigravity' },
]

/** Copy a keyed map without the entries whose key is not in `live`. */
function dropStale<T>(
  map: Record<string, T>,
  live: ReadonlySet<string>,
): Record<string, T> {
  const stale = Object.keys(map).filter((key) => !live.has(key))
  if (stale.length === 0) return map
  const next = { ...map }
  for (const key of stale) delete next[key]
  return next
}

/**
 * English-dictionary fallback for a missing inject `t` (standalone renders);
 * the slot inject always supplies the locale-bound one.
 * @param key - dictionary key.
 * @param params - `{name}` template params.
 * @returns the template with params substituted.
 */
function fallbackTranslate(
  key: SubscriptionsKey,
  params?: Record<string, unknown>,
): string {
  let text: string = en[key]
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replaceAll(`{${name}}`, String(value))
  }
  return text
}

const styles: Record<string, CSSProperties> = {
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    maxWidth: 560,
    color: 'var(--dsw-alias-label-primary)',
  },
  intro: {
    margin: 0,
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 14,
    lineHeight: '22px',
  },
  card: {
    ...cardStyles.card,
    border:
      '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))',
    borderRadius: 'var(--dsw-radius-xl, 20px)',
    background:
      'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))',
  },
  cardHeader: cardStyles.header,
  dot: cardStyles.dot,
  name: cardStyles.name,
  statusLine: cardStyles.status,
  clientVersion: {
    fontSize: 12,
    lineHeight: '18px',
    color: 'var(--dsw-alias-label-tertiary)',
    fontVariantNumeric: 'tabular-nums',
  },
  errorLine: cardStyles.error,
  actions: cardStyles.actions,
  usage: {
    ...cardStyles.usage,
    borderTop: '0.5px solid var(--dsw-alias-border-l2)',
  },
  usageHeader: cardStyles.usageHeader,
  usageTitle: cardStyles.usageTitle,
  usagePlan: cardStyles.usagePlan,
  usageRefresh: {
    minHeight: 22,
    height: 22,
    padding: '0 8px',
    marginLeft: 'auto',
  },
  usageRow: cardStyles.usageRow,
  usageMeta: cardStyles.usageMeta,
  accountRow: {
    ...cardStyles.account,
    border: '0.5px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-lg, 16px)',
  },
  accountHeader: cardStyles.accountHeader,
  accountName: cardStyles.accountName,
  starButton: {
    border: 'none',
    padding: 0,
    width: 28,
    font: 'inherit',
    fontSize: 14,
    lineHeight: '20px',
    cursor: 'pointer',
    color: 'var(--dsw-alias-state-warn-label)',
  },
  deviceCode: {
    marginTop: 4,
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    border: '0.5px solid var(--dsw-alias-border-l2)',
    borderRadius: 'var(--dsw-radius-lg, 16px)',
    padding: '10px 12px',
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  deviceCodeText: {
    fontFamily: 'monospace',
    fontSize: 18,
    lineHeight: '24px',
    letterSpacing: 2,
    color: 'var(--dsw-alias-label-primary)',
    userSelect: 'all',
  },
  manual: { fontSize: 13, lineHeight: '20px' },
  manualRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 8,
    alignItems: 'center',
    marginTop: 8,
  },
  manualInput: { flex: '1 1 200px', minWidth: 0 },
  modalOverlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    background: 'var(--dsw-alias-bg-mask-1, #0006)',
    backdropFilter: 'var(--dsw-mask-blur, none)',
  },
  modal: {
    width: 460,
    maxWidth: '100%',
    maxHeight: '90vh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    padding: '16px 18px',
    borderRadius: 'var(--dsw-radius-panel, 28px)',
    background: 'var(--dsw-alias-bg-layer-2)',
    border: 0,
    boxShadow: 'var(--dsw-elevation-prominent)',
  },
  modalHeader: { display: 'flex', alignItems: 'center', gap: 8 },
  modalTitle: {
    fontWeight: 500,
    fontSize: 16,
    lineHeight: '24px',
    color: 'var(--dsw-alias-label-primary)',
  },
}

/** Status dot color for one provider state. */
function dotColor(status: ProviderStatus | undefined): string {
  if (status?.busy === true) return 'var(--dsw-alias-state-warn-label)'
  if ((status?.accounts.length ?? 0) > 0)
    return 'var(--dsw-alias-state-success-primary)'
  return 'var(--dsw-alias-label-dimmed)'
}

/**
 * One-line status text for one provider state.
 * @param t - section translate.
 * @param status - the provider's last reported state.
 * @returns the localized status line.
 */
function statusText(
  t: SubscriptionsSectionInjected['t'],
  status: ProviderStatus | undefined,
): string {
  if (status === undefined) return t('checking')
  if (status.busy) return t('loginInProgress')
  if (status.accounts.length > 0)
    return t('loggedInCount', { count: status.accounts.length })
  return t('notLoggedIn')
}

/**
 * The CLI version a route presents, beside the provider name; nothing for
 * routes without one. The source word (npm / local / built-in / configured)
 * is the fix for upstream issue #108: a failed npm lookup must read as a
 * fallback, never as a plan limit.
 */
export function clientVersionText(
  t: SubscriptionsSectionInjected['t'],
  clientVersion: ProviderStatus['clientVersion'],
): string {
  if (clientVersion === undefined) return ''
  return t('clientVersion', {
    version: clientVersion.version,
    source: t(CLIENT_VERSION_SOURCES[clientVersion.source]),
  })
}

/**
 * Localized label of one usage window (kind, plus the model scope when named).
 * @param t - section translate.
 * @param window - the reported window.
 * @returns e.g. "5-hour window" or "Weekly · Opus".
 */
function usageWindowLabel(
  t: SubscriptionsSectionInjected['t'],
  window: UsageWindow,
): string {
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

/** Meter fill color lives with the pace logic: fresh 90%+ is red, pace presets add a yellow lead threshold. */
export { usageBarColor } from './usage-pace.js'

/**
 * The Subscriptions settings page component.
 * @param props - the slot inject face ({@link SubscriptionsSectionInjected}).
 * @returns the section body, or a notice while the RPC face is absent.
 */
export function SubscriptionsSection(props: SubscriptionsSectionProps) {
  const { rpc } = props
  const t = props.t ?? fallbackTranslate
  const quotaMode = useQuotaDisplayMode()
  const quotaNow = useQuotaClock()
  const operationEpochRef = useRef(0)
  const previousRpcRef = useRef(rpc)
  const rpcChanged = previousRpcRef.current !== rpc
  const [statuses, setStatuses] = useState(pendingStatuses)
  const statusPending = statuses === pendingStatuses || rpcChanged
  const preview = useMemo(() => {
    if (rpc === undefined) return {}
    const existing = statusPreviews.get(rpc) ?? {}
    statusPreviews.set(rpc, existing)
    return existing
  }, [rpc])
  const displayedStatuses = statusPending
    ? rpcChanged
      ? {}
      : (preview.providers ?? statuses)
    : statuses
  const [errors, setErrors] = useState<
    Partial<Record<SubscriptionProvider, string>>
  >({})
  const [manualDrafts, setManualDrafts] = useState<
    Record<SubscriptionProvider, string>
  >({
    codex: '',
    claude: '',
    grok: '',
    copilot: '',
    antigravity: '',
  })
  /** Pending device-flow codes (copilot), shown while the attempt polls. */
  const [deviceCodes, setDeviceCodes] = useState<
    Partial<
      Record<
        SubscriptionProvider,
        { userCode: string; verificationUrl: string }
      >
    >
  >({})
  const [copiedCode, setCopiedCode] = useState<
    SubscriptionProvider | undefined
  >(undefined)
  /** Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows. */
  const [usages, setUsages] = useState<Record<string, ProviderUsage>>({})
  const [observedAt, setObservedAt] = useState<Record<string, number>>({})
  const [usageErrors, setUsageErrors] = useState<Record<string, string>>({})
  const [usageLoading, setUsageLoading] = useState<Record<string, boolean>>({})
  const [resetConfirmation, setResetConfirmation] = useState<
    ResetConfirmationDetails & {
      account: string
      ticket: string
      expiresAt: number
      creditExpiresAt?: number
    }
  >()
  const [resetBusy, setResetBusy] = useState(false)
  const [resetAcknowledged, setResetAcknowledged] = useState(false)
  const [resetMessage, setResetMessage] = useState('')
  const [resetAccount, setResetAccount] = useState<string>()
  const resetDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (resetConfirmation) resetDialogRef.current?.showModal()
    else resetDialogRef.current?.close()
  }, [resetConfirmation])
  const resetInflight = useRef(false)
  const mountedRef = useRef(true)
  const pollersRef = useRef(
    new Map<SubscriptionProvider, ReturnType<typeof setInterval>>(),
  )
  /** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
  /** In-flight usage reads per key, holding the promise so a forced read can wait one out. */
  const usageInflightRef = useRef(new Map<string, Promise<void>>())
  const usageRosterSignatureRef = useRef<string | undefined>(undefined)
  const [managedProvider, setManagedProvider] = useState<{
    id: SubscriptionProvider
    name: string
  }>()
  const invalidateTransient = useCallback((connectionChange: boolean) => {
    operationEpochRef.current += 1
    setStatuses(pendingStatuses)
    setResetConfirmation(undefined)
    setResetAcknowledged(false)
    setResetBusy(false)
    setResetAccount(undefined)
    setResetMessage('')
    resetInflight.current = false
    setManagedProvider(undefined)
    setUsages({})
    setObservedAt({})
    setUsageErrors({})
    setUsageLoading({})
    usageInflightRef.current.clear()
    usageRosterSignatureRef.current = undefined
    if (connectionChange) {
      setManualDrafts({
        codex: '',
        claude: '',
        grok: '',
        copilot: '',
        antigravity: '',
      })
      setDeviceCodes({})
      setCopiedCode(undefined)
      setErrors({})
    }
  }, [])

  useEffect(() => {
    if (previousRpcRef.current === rpc) return
    const previous = previousRpcRef.current
    previousRpcRef.current = rpc
    if (previous !== undefined) statusPreviews.delete(previous)
    for (const poller of pollersRef.current.values()) clearInterval(poller)
    pollersRef.current.clear()
    invalidateTransient(true)
  }, [rpc, invalidateTransient])

  const setProviderError = useCallback(
    (provider: SubscriptionProvider, message: string | undefined): void => {
      if (!mountedRef.current) return
      setErrors((prev) => {
        const next = { ...prev }
        if (message === undefined) delete next[provider]
        else next[provider] = message
        return next
      })
    },
    [],
  )

  const stopPolling = useCallback((provider: SubscriptionProvider): void => {
    const poller = pollersRef.current.get(provider)
    if (poller !== undefined) {
      clearInterval(poller)
      pollersRef.current.delete(provider)
    }
  }, [])

  /** Refetch every provider's status; stop a provider's poller once its attempt settles. */
  const refresh = useCallback(async (): Promise<void> => {
    if (rpc === undefined) return
    const epoch = operationEpochRef.current
    let response: StatusResponse
    try {
      response = await callSubscriptionsAuth<StatusResponse>(rpc, 'status', {})
    } catch (error) {
      // A failed poll must not kill the page; busy providers keep polling and
      // the action paths report their own errors. But staying silent turns a
      // persistent failure into an endless "Checking…" — show it instead.
      const message = error instanceof Error ? error.message : String(error)
      if (epoch !== operationEpochRef.current) return
      if (!mountedRef.current) return
      delete preview.providers
      invalidateTransient(false)
      for (const { id } of PROVIDERS) setProviderError(id, message)
      return
    }
    if (epoch !== operationEpochRef.current) return
    if (!mountedRef.current) return
    preview.providers = response.providers
    setStatuses(response.providers)
    const signature = PROVIDERS.map(
      ({ id }) =>
        `${id}:${response.providers[id].accounts
          .map((account) => `${account.key}:${account.isDefault}`)
          .join(',')}`,
    ).join(';')
    if (signature !== usageRosterSignatureRef.current) {
      usageRosterSignatureRef.current = signature
      window.dispatchEvent(new Event(USAGE_BADGE_REFRESH_EVENT))
    }
    // The poll recovered: drop any error line a previous failed poll left.
    for (const { id } of PROVIDERS) setProviderError(id, undefined)
    for (const { id } of PROVIDERS) {
      const status = response.providers[id]
      if (status.accounts.length > 0 || !status.busy) {
        stopPolling(id)
        // The attempt settled (success, timeout, or cancel): drop the code card.
        setDeviceCodes((prev) => {
          if (prev[id] === undefined) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    }
  }, [rpc, preview, stopPolling, setProviderError, invalidateTransient])

  const startPolling = useCallback(
    (provider: SubscriptionProvider): void => {
      if (pollersRef.current.has(provider)) return
      pollersRef.current.set(
        provider,
        setInterval(() => {
          void refresh()
        }, POLL_INTERVAL_MS),
      )
    },
    [refresh],
  )

  // Initial load; every busy provider (e.g. an attempt started before a page
  // reload) resumes polling. Teardown clears pollers and the mounted guard.
  useEffect(() => {
    mountedRef.current = true
    void refresh().then(() => {
      if (!mountedRef.current) return
      setStatuses((current) => {
        for (const { id } of PROVIDERS) {
          if (current[id]?.busy === true) startPolling(id)
        }
        return current
      })
    })
    return () => {
      mountedRef.current = false
      // The ref holds pollers started after this effect began. Copying .current
      // at setup would clear an empty set and leave those intervals running.
      // eslint-disable-next-line react-hooks/exhaustive-deps -- read the live set at unmount
      for (const poller of pollersRef.current.values()) clearInterval(poller)
      pollersRef.current.clear()
    }
  }, [refresh, startPolling])

  const loadUsage = useCallback(
    async (
      provider: SubscriptionProvider,
      account: string,
      force = false,
    ): Promise<void> => {
      if (rpc === undefined) return
      const key = `${provider}:${account}`
      const epoch = operationEpochRef.current
      const pending = usageInflightRef.current.get(key)
      // A forced read must never be dropped behind a poll that started before the
      // state changed. The refresh after a credit redemption is the only thing
      // that picks up the new numbers, and the next automatic poll is minutes
      // away, so waiting the earlier read out is cheaper than showing a stale
      // percentage next to a success message.
      if (pending !== undefined) {
        if (!force) return
        await pending
      }
      if (rpc === undefined || usageInflightRef.current.has(key)) return
      if (epoch !== operationEpochRef.current) return
      const read = (async () => {
        setUsageLoading((prev) => ({ ...prev, [key]: true }))
        try {
          const usage = await callSubscriptionsAuth<ProviderUsage>(
            rpc,
            'usage',
            { provider, account, ...(force ? { force: true } : {}) },
          )
          if (epoch !== operationEpochRef.current || !mountedRef.current) return
          setUsages((prev) => ({ ...prev, [key]: usage }))
          setObservedAt((prev) => ({
            ...prev,
            [key]: usage.observedAt ?? Date.now(),
          }))
          setUsageErrors((prev) => {
            const next = { ...prev }
            delete next[key]
            return next
          })
        } catch (error) {
          if (epoch === operationEpochRef.current && mountedRef.current)
            setUsageErrors((prev) => ({ ...prev, [key]: messageOf(error) }))
        }
      })()
      usageInflightRef.current.set(key, read)
      try {
        await read
      } finally {
        if (usageInflightRef.current.get(key) === read)
          usageInflightRef.current.delete(key)
        if (epoch === operationEpochRef.current && mountedRef.current)
          setUsageLoading((prev) => ({ ...prev, [key]: false }))
      }
    },
    [rpc],
  )

  async function prepareReset(account: string): Promise<void> {
    if (!rpc || resetInflight.current) return
    const epoch = operationEpochRef.current
    resetInflight.current = true
    setResetBusy(true)
    setResetAccount(account)
    setResetConfirmation(undefined)
    setResetMessage('')
    try {
      const result = await callSubscriptionsAuth<
        Omit<NonNullable<typeof resetConfirmation>, 'account'>
      >(rpc, 'prepareReset', { account })
      if (epoch !== operationEpochRef.current) return
      setResetAcknowledged(false)
      setResetConfirmation({ ...result, account })
    } catch (error) {
      if (epoch === operationEpochRef.current) setResetMessage(messageOf(error))
    } finally {
      if (epoch === operationEpochRef.current) {
        resetInflight.current = false
        setResetBusy(false)
      }
    }
  }

  async function consumeReset(): Promise<void> {
    if (
      !rpc ||
      !resetConfirmation ||
      !resetAcknowledged ||
      resetInflight.current
    )
      return
    const { account, ticket } = resetConfirmation
    const epoch = operationEpochRef.current
    resetInflight.current = true
    setResetBusy(true)
    setResetConfirmation(undefined)
    try {
      const result = await callSubscriptionsAuth<{
        ok?: boolean
        outcome?: 'reset' | 'nothing_to_reset'
      }>(rpc, 'consumeReset', { account, ticket })
      if (epoch !== operationEpochRef.current) return
      setResetMessage(t(resetConsumeMessageKey(result)))
    } catch (error) {
      if (epoch === operationEpochRef.current) setResetMessage(messageOf(error))
    } finally {
      if (epoch === operationEpochRef.current) {
        await loadUsage('codex', account, true)
        resetInflight.current = false
        setResetBusy(false)
      }
    }
  }

  // Fetch usage once an account is logged in; drop the snapshots of accounts
  // that vanished so a re-login refetches. A failed lookup does not auto-retry
  // — the per-account Refresh button is the retry path.
  useEffect(() => {
    const live = new Set<string>()
    for (const { id } of PROVIDERS) {
      for (const account of statuses[id]?.accounts ?? []) {
        const key = `${id}:${account.key}`
        live.add(key)
        if (usages[key] === undefined && usageErrors[key] === undefined)
          void loadUsage(id, account.key)
      }
    }
    setUsages((prev) => dropStale(prev, live))
    setUsageErrors((prev) => dropStale(prev, live))
  }, [statuses, usages, usageErrors, loadUsage])

  const login = useCallback(
    async (
      provider: SubscriptionProvider,
      method?: 'oauth' | 'keychain',
    ): Promise<void> => {
      if (rpc === undefined) return
      const epoch = operationEpochRef.current
      setProviderError(provider, undefined)
      try {
        const response = await callSubscriptionsAuth<LoginResponse>(
          rpc,
          'login',
          {
            provider,
            ...(method === undefined ? {} : { method }),
          },
        )
        if (epoch !== operationEpochRef.current) return
        if (
          typeof response.authorizeUrl === 'string' &&
          response.authorizeUrl === ''
        ) {
          // Instant login (e.g. imported from Claude Code credentials)
          if (epoch === operationEpochRef.current) await refresh()
          return
        }
        if (typeof response.authorizeUrl !== 'string') {
          throw new SubscriptionsAuthError(t('loginMissingUrl'))
        }
        if (!mountedRef.current) return
        // Optimistic busy so Cancel and the manual fallback appear before the first poll tick.
        setStatuses((prev) => ({
          ...prev,
          [provider]: {
            accounts: prev[provider]?.accounts ?? [],
            ...prev[provider],
            busy: true,
          },
        }))
        if (
          typeof response.userCode === 'string' &&
          response.userCode.length > 0
        ) {
          // Device flow: show the code card instead of opening the page blind —
          // the user copies the code first, then opens the verification page.
          setDeviceCodes((prev) => ({
            ...prev,
            [provider]: {
              userCode: response.userCode as string,
              verificationUrl: response.authorizeUrl,
            },
          }))
        } else {
          window.open(response.authorizeUrl, '_blank', 'noopener')
        }
        startPolling(provider)
      } catch (error) {
        if (epoch === operationEpochRef.current)
          setProviderError(provider, messageOf(error))
      }
    },
    [rpc, t, setProviderError, startPolling, refresh],
  )

  const cancel = useCallback(
    async (provider: SubscriptionProvider): Promise<void> => {
      if (rpc === undefined) return
      const epoch = operationEpochRef.current
      stopPolling(provider)
      try {
        await callSubscriptionsAuth<{ ok: true }>(rpc, 'cancel', { provider })
      } catch (error) {
        if (epoch === operationEpochRef.current)
          setProviderError(provider, messageOf(error))
      }
      if (epoch === operationEpochRef.current) await refresh()
    },
    [rpc, stopPolling, setProviderError, refresh],
  )

  const submitManual = useCallback(
    async (provider: SubscriptionProvider): Promise<void> => {
      if (rpc === undefined) return
      const epoch = operationEpochRef.current
      const input = manualDrafts[provider].trim()
      if (input === '') return
      setProviderError(provider, undefined)
      try {
        await callSubscriptionsAuth<{ ok: true }>(rpc, 'manual', {
          provider,
          input,
        })
        if (epoch === operationEpochRef.current && mountedRef.current)
          setManualDrafts((prev) => ({ ...prev, [provider]: '' }))
      } catch (error) {
        if (epoch === operationEpochRef.current)
          setProviderError(provider, messageOf(error))
      }
      if (epoch === operationEpochRef.current) await refresh()
    },
    [rpc, manualDrafts, setProviderError, refresh],
  )

  const logout = useCallback(
    async (
      provider: SubscriptionProvider,
      account: string,
      display: string,
      name: string,
    ): Promise<void> => {
      if (rpc === undefined) return
      const epoch = operationEpochRef.current
      if (
        !window.confirm(
          t('logoutAccountConfirm', { provider: name, account: display }),
        )
      )
        return
      setProviderError(provider, undefined)
      try {
        await callSubscriptionsAuth<{ ok: true }>(rpc, 'logout', {
          provider,
          account,
        })
      } catch (error) {
        if (epoch === operationEpochRef.current)
          setProviderError(provider, messageOf(error))
      }
      if (epoch === operationEpochRef.current) await refresh()
    },
    [rpc, t, setProviderError, refresh],
  )

  const setDefault = useCallback(
    async (provider: SubscriptionProvider, account: string): Promise<void> => {
      if (rpc === undefined) return
      const epoch = operationEpochRef.current
      setProviderError(provider, undefined)
      try {
        await callSubscriptionsAuth<{ ok: true }>(rpc, 'setDefault', {
          provider,
          account,
        })
      } catch (error) {
        if (epoch === operationEpochRef.current)
          setProviderError(provider, messageOf(error))
      }
      if (epoch === operationEpochRef.current) await refresh()
    },
    [rpc, setProviderError, refresh],
  )

  const copyDeviceCode = useCallback(
    (provider: SubscriptionProvider, userCode: string): void => {
      void navigator.clipboard
        ?.writeText(userCode)
        .then(() => {
          if (!mountedRef.current) return
          setCopiedCode(provider)
          setTimeout(() => {
            if (mountedRef.current) {
              setCopiedCode((current) =>
                current === provider ? undefined : current,
              )
            }
          }, 1500)
        })
        .catch(() => undefined)
    },
    [],
  )

  if (rpc === undefined) {
    return <p style={styles.intro}>{t('unavailable')}</p>
  }

  return (
    <div className="dsh-subscriptions-settings" style={styles.section}>
      <style>{providerSettingsCss}</style>
      <p style={styles.intro}>{t('intro')}</p>
      <UsageBadgeDisplaySetting t={t} />
      {PROVIDERS.map(({ id, name }) => {
        const status = displayedStatuses[id]
        const busy = status?.busy === true
        const deviceCode = deviceCodes[id]
        const accounts = status?.accounts ?? []
        return (
          <fieldset
            key={id}
            disabled={statusPending}
            aria-busy={statusPending && errors[id] === undefined}
            style={{ ...styles.card, minWidth: 0, margin: 0 }}
          >
            <div style={styles.cardHeader}>
              <span style={{ ...styles.dot, background: dotColor(status) }} />
              <span style={styles.name}>{name}</span>
              {status?.clientVersion !== undefined && (
                <span
                  style={styles.clientVersion}
                  title={t('clientVersionHint')}
                >
                  {clientVersionText(t, status.clientVersion)}
                </span>
              )}
            </div>
            <p style={styles.statusLine}>{statusText(t, status)}</p>
            {status?.detail !== undefined && status.detail !== '' && (
              <p style={styles.statusLine}>{status.detail}</p>
            )}
            {errors[id] !== undefined && (
              <p style={styles.errorLine}>{errors[id]}</p>
            )}
            {accounts.map((account) => {
              const usageKey = `${id}:${account.key}`
              const usage = usages[usageKey]
              const shownWindows = visibleUsageWindows(
                id,
                usage?.windows,
                status?.visibleModels,
              )
              const usageError = usageErrors[usageKey]
              const display = account.account ?? account.key
              const sortedCredits = [...(usage?.resetCredits ?? [])].sort(
                (a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
              )
              const now = Date.now()
              const nextReset = resetActionTarget(sortedCredits, now)
              const resetBlock = usage
                ? resetActionBlock(usage, now)
                : 'resetUseRefresh'
              const resetDisabled = resetBusy || resetBlock !== undefined
              // Providers without a usage endpoint answer supported:false — no block.
              const showUsage =
                usage?.supported !== false &&
                (usage !== undefined ||
                  usageError !== undefined ||
                  usageLoading[usageKey] === true)
              return (
                <div key={account.key} style={styles.accountRow}>
                  <div style={styles.accountHeader}>
                    <button
                      type="button"
                      style={styles.starButton}
                      title={
                        account.isDefault ? t('defaultBadge') : t('setDefault')
                      }
                      onClick={() => {
                        if (!account.isDefault) void setDefault(id, account.key)
                      }}
                    >
                      {account.isDefault ? '★' : '☆'}
                    </button>
                    <span style={styles.accountName}>{display}</span>
                    {account.plan !== undefined && (
                      <span style={styles.usagePlan}>{account.plan}</span>
                    )}
                    {account.expiresAt !== undefined && (
                      <span style={styles.statusLine}>
                        {t('accountExpires', {
                          date: new Date(account.expiresAt).toLocaleString(),
                        })}
                      </span>
                    )}
                    <button
                      type="button"
                      style={{ marginLeft: 'auto', flexShrink: 0 }}
                      onClick={() => {
                        void logout(id, account.key, display, name)
                      }}
                    >
                      {t('logout')}
                    </button>
                  </div>
                  {showUsage && (
                    <div style={styles.usage}>
                      <div style={styles.usageHeader}>
                        <span style={styles.usageTitle}>{t('usageTitle')}</span>
                        {usage?.plan !== undefined && (
                          <span style={styles.usagePlan}>
                            {t('usagePlan', { plan: usage.plan })}
                          </span>
                        )}
                        <button
                          type="button"
                          style={styles.usageRefresh}
                          disabled={usageLoading[usageKey] === true}
                          onClick={() => {
                            void loadUsage(id, account.key, true)
                          }}
                        >
                          {t('usageRefresh')}
                        </button>
                      </div>
                      {usage === undefined && usageError === undefined && (
                        <p style={styles.statusLine}>{t('usageLoading')}</p>
                      )}
                      {usageError !== undefined && (
                        <p style={styles.errorLine}>
                          {t('usageError', { message: usageError })}
                        </p>
                      )}
                      {usage?.windows !== undefined &&
                        usage.windows.length === 0 && (
                          <p style={styles.statusLine}>{t('usageEmpty')}</p>
                        )}
                      {usage?.windows !== undefined &&
                        usage.windows.length > 0 &&
                        shownWindows.length === 0 && (
                          <p style={styles.statusLine}>
                            {t('usageNoVisibleModels')}
                          </p>
                        )}
                      {shownWindows.map((window, index) => {
                        return (
                          <div key={index} style={styles.usageRow}>
                            <div style={styles.usageMeta}>
                              <span>{usageWindowLabel(t, window)}</span>
                              <span>
                                {quotaText(window.usedPercent, quotaMode, t)}
                                {window.resetsAt !== undefined &&
                                  ` · ${t('usageResets', { date: new Date(window.resetsAt).toLocaleString() })}`}
                                {window.resetsAt !== undefined &&
                                  window.resetsAt <= quotaNow &&
                                  ` · ${t('quotaExpiredWindow')}`}
                              </span>
                            </div>
                            <UsageMeter
                              window={window}
                              t={t}
                              observedAt={observedAt[usageKey]}
                              stale={
                                usageError !== undefined || usage.stale === true
                              }
                            />
                          </div>
                        )
                      })}
                      {(id === 'codex' || id === 'claude') &&
                        usage?.resetCreditsError !== undefined && (
                          <ResetCreditsErrorLine
                            provider={id}
                            message={usage.resetCreditsError}
                            t={t}
                          />
                        )}
                      {(id === 'codex' || id === 'claude') &&
                        (showsResetCredits(id, usage?.resetCredits) ||
                          (resetAccount === account.key &&
                            resetMessage !== '')) && (
                          <ResetCreditsDisclosure
                            mode={id === 'claude' ? 'grants' : 'credits'}
                            credits={sortedCredits}
                            t={t}
                            {...(nextReset !== undefined
                              ? { nextCredit: nextReset }
                              : {})}
                            {...(id === 'codex'
                              ? {
                                  useAction: {
                                    accountKey: account.key,
                                    busy:
                                      resetBusy && resetAccount === account.key,
                                    disabled: resetDisabled,
                                    title: t(
                                      resetBusy
                                        ? 'resetUseChecking'
                                        : (resetBlock ?? 'resetUseReady'),
                                    ),
                                    label: t('resetUseButton'),
                                    onUse: () => {
                                      if (!resetDisabled)
                                        void prepareReset(account.key)
                                    },
                                  },
                                }
                              : {})}
                            {...(resetAccount === account.key &&
                            resetMessage !== ''
                              ? { statusMessage: resetMessage }
                              : {})}
                          />
                        )}
                    </div>
                  )}
                </div>
              )
            })}
            <div style={styles.actions}>
              {!busy && accounts.length === 0 && (
                <button
                  type="button"
                  onClick={() => {
                    void login(id)
                  }}
                >
                  {t('login')}
                </button>
              )}
              {!busy && accounts.length > 0 && id === 'claude' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      void login(id, 'oauth')
                    }}
                  >
                    {t('addAccountOAuth')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void login(id, 'keychain')
                    }}
                  >
                    {t('addAccountKeychain')}
                  </button>
                </>
              )}
              {!busy && accounts.length > 0 && id !== 'claude' && (
                <button
                  type="button"
                  onClick={() => {
                    void login(id)
                  }}
                >
                  {t('addAccount')}
                </button>
              )}
              {/* Login and cancellation must not race a second settings writer. */}
              {!busy && (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setManagedProvider({ id, name })}
                >
                  {t('accountsManage')}
                </button>
              )}
              {busy && (
                <button
                  type="button"
                  onClick={() => {
                    void cancel(id)
                  }}
                >
                  {t('cancel')}
                </button>
              )}
            </div>
            {!busy && accounts.length > 0 && (
              <p style={styles.statusLine}>{t('addAccountHint')}</p>
            )}

            {busy && deviceCode !== undefined && (
              <div style={styles.deviceCode}>
                <span style={styles.statusLine}>{t('deviceCodePrompt')}</span>
                <span style={styles.deviceCodeText}>{deviceCode.userCode}</span>
                <div style={styles.actions}>
                  <button
                    type="button"
                    onClick={() => {
                      copyDeviceCode(id, deviceCode.userCode)
                    }}
                  >
                    {copiedCode === id
                      ? t('deviceCodeCopied')
                      : t('deviceCodeCopy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      window.open(
                        deviceCode.verificationUrl,
                        '_blank',
                        'noopener',
                      )
                    }}
                  >
                    {t('deviceCodeOpenPage')}
                  </button>
                </div>
              </div>
            )}
            {busy && deviceCode === undefined && (
              <details style={styles.manual}>
                <summary>{t('manualSummary')}</summary>
                <div style={styles.manualRow}>
                  <input
                    style={styles.manualInput}
                    value={manualDrafts[id]}
                    placeholder={t('manualPlaceholder')}
                    onChange={(event) =>
                      setManualDrafts((prev) => ({
                        ...prev,
                        [id]: event.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void submitManual(id)
                    }}
                  >
                    {t('submit')}
                  </button>
                </div>
              </details>
            )}
          </fieldset>
        )
      })}
      <OllamaCard rpc={rpc} t={t} />
      <MagpieUsageCards rpc={rpc} t={t} />
      <ExternalUsageCards rpc={rpc} t={t} />
      {managedProvider && (
        <ProviderAccountManager
          provider={managedProvider.id}
          name={managedProvider.name}
          rpc={rpc}
          t={t}
          onClose={() => {
            setManagedProvider(undefined)
            void refresh()
          }}
        />
      )}
      <style>
        {
          '.subscriptions-reset-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, #0006); backdrop-filter: var(--dsw-mask-blur, none); }'
        }
      </style>
      <dialog
        ref={resetDialogRef}
        className="subscriptions-reset-dialog"
        aria-labelledby="subscriptions-reset-title"
        onCancel={() => setResetConfirmation(undefined)}
        onClose={() => setResetConfirmation(undefined)}
        style={{
          ...styles.modal,
          display: resetConfirmation ? 'flex' : 'none',
          margin: 'auto',
          color: 'var(--dsw-alias-label-primary)',
        }}
      >
        {resetConfirmation && (
          <>
            <h3
              id="subscriptions-reset-title"
              style={{ ...styles.modalTitle, margin: 0 }}
            >
              {t('resetUseConfirmTitle')}
            </h3>
            <p style={{ ...styles.statusLine, overflowWrap: 'anywhere' }}>
              {statuses.codex?.accounts.find(
                (a) => a.key === resetConfirmation.account,
              )?.account ?? resetConfirmation.account}
            </p>
            {resetConfirmationPercents(resetConfirmation).map((row) => (
              <div key={row.labelKey} style={{ ...styles.usageMeta, gap: 12 }}>
                <span>{t(row.labelKey)}</span>
                <strong>{Math.round(row.usedPercent)}%</strong>
              </div>
            ))}
            <div style={styles.usageMeta}>
              <span>
                {resetConfirmation.creditExpiresAt === undefined
                  ? t('resetCreditExpiryUnknown')
                  : t('resetCreditExpires', {
                      date: new Date(
                        resetConfirmation.creditExpiresAt,
                      ).toLocaleString(),
                    })}
              </span>
            </div>
            <p style={{ ...styles.statusLine, margin: '4px 0' }}>
              {t(resetConfirmationWarningKey(resetConfirmation))}
            </p>
            <label
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                fontSize: 12,
              }}
            >
              <input
                type="checkbox"
                checked={resetAcknowledged}
                onChange={(e) => setResetAcknowledged(e.target.checked)}
              />
              {t('resetUseAcknowledge')}
            </label>
            <div
              className="dsh-subscription-dialog-actions"
              style={{
                ...styles.actions,
                justifyContent: 'flex-end',
                marginTop: 8,
              }}
            >
              <button
                type="button"
                autoFocus
                onClick={() => setResetConfirmation(undefined)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="dsh-subscription-primary"
                disabled={!resetAcknowledged || resetBusy}
                onClick={() => {
                  void consumeReset()
                }}
              >
                {t('resetUseConfirm')}
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  )
}
