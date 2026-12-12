import { useCallback, useEffect, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ProviderUsage,
  SubscriptionsSectionInjected,
  UsageWindow,
} from './SubscriptionsSection.js'
import type {
  MagpieAccountUsage,
  MagpieUsage,
} from '../providers/magpie-usage.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import { subscriptionCardStyles as styles } from './subscription-card-styles.js'
import {
  USAGE_BADGE_REFRESH_EVENT,
  useQuotaDisplayMode,
} from './usage-badge-preferences.js'
import { UsageMeter } from './UsageMeter.js'
import { quotaText, useQuotaClock } from './quota-display.js'
import { externalUsageWindowLabel } from './ExternalUsageCards.js'
import { magpieAccountKindLabel, magpieCreditLabel } from './magpie-display.js'

type Translate = SubscriptionsSectionInjected['t']

export const MAGPIE_WINDOW_PREVIEW_LIMIT = 4

/** Bound each account independently so one large provider cannot hide another. */
export function magpieWindowPreview(windows: readonly UsageWindow[]): {
  shown: UsageWindow[]
  hidden: UsageWindow[]
} {
  return {
    shown: windows.slice(0, MAGPIE_WINDOW_PREVIEW_LIMIT),
    hidden: windows.slice(MAGPIE_WINDOW_PREVIEW_LIMIT),
  }
}

export function magpieGatewayActionsVisible(
  configured: boolean | undefined,
  hasUsage: boolean,
  usageError: string | undefined,
): boolean {
  return configured !== true || hasUsage || usageError !== undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Provider cards whose accounts and quota are aggregated by a Magpie gateway. */
export function MagpieUsageCards({
  rpc,
  t,
}: {
  rpc: ConnectionHandle['rpc']
  t: Translate
}) {
  const quotaMode = useQuotaDisplayMode()
  const quotaNow = useQuotaClock()
  const [configured, setConfigured] = useState<boolean>()
  const [usage, setUsage] = useState<MagpieUsage>()
  const [receivedAt, setReceivedAt] = useState<number>()
  const [statusError, setStatusError] = useState<string>()
  const [usageError, setUsageError] = useState<string>()
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(
    async (force = false) => {
      setLoading(true)
      try {
        const value = await callSubscriptionsAuth<MagpieUsage>(
          rpc,
          'externalUsage',
          { source: 'magpie', ...(force ? { force: true } : {}) },
        )
        setUsage(value)
        setReceivedAt(Date.now())
        setUsageError(undefined)
        window.dispatchEvent(new Event(USAGE_BADGE_REFRESH_EVENT))
      } catch (error) {
        setUsageError(errorText(error))
      } finally {
        setLoading(false)
      }
    },
    [rpc],
  )

  const refreshStatus = useCallback(async () => {
    try {
      const value = await callSubscriptionsAuth<
        Record<string, { configured: boolean }>
      >(rpc, 'externalStatus', {})
      const isConfigured = value.magpie?.configured === true
      setConfigured(isConfigured)
      setStatusError(undefined)
      if (isConfigured) await refresh()
      else {
        setUsage(undefined)
        setUsageError(undefined)
      }
    } catch (error) {
      setStatusError(errorText(error))
    }
  }, [rpc, refresh])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const renderRows = (items: readonly UsageWindow[], account: ProviderUsage) =>
    items.map((window, index) => {
      const label = externalUsageWindowLabel(t, window)
      return (
        <div key={index} style={styles.usageRow}>
          <div style={styles.usageMeta}>
            <span style={styles.usageMetaLabel}>{label}</span>
            <span style={styles.usageMetaValue}>
              {quotaText(window.usedPercent, quotaMode, t)}
              {window.resetsAt === undefined
                ? ''
                : ` · ${t('usageResets', { date: new Date(window.resetsAt).toLocaleString() })}`}
              {window.resetsAt !== undefined &&
                window.resetsAt <= quotaNow &&
                ` · ${t('quotaExpiredWindow')}`}
            </span>
          </div>
          <UsageMeter
            window={window}
            t={t}
            observedAt={account.observedAt ?? receivedAt}
            stale={usageError !== undefined || account.stale === true}
          />
        </div>
      )
    })

  const renderAccount = (account: MagpieAccountUsage) => {
    const preview = magpieWindowPreview(account.windows ?? [])
    const identity = account.account ?? magpieAccountKindLabel(t, account.kind)
    const label =
      account.account === undefined
        ? identity
        : `${identity} · ${magpieAccountKindLabel(t, account.kind)}`
    return (
      <div key={account.key} style={styles.account}>
        <div style={styles.accountHeader}>
          <span style={styles.accountName}>{label}</span>
        </div>
        <div style={styles.usage}>
          <div style={styles.usageHeader}>
            <span style={styles.usageTitle}>{t('usageTitle')}</span>
            {account.plan !== undefined && (
              <span style={styles.usagePlan}>
                {t('usagePlan', { plan: account.plan })}
              </span>
            )}
          </div>
          {account.credits?.map((credit, index) => (
            <div key={index} style={styles.usageMeta}>
              <span style={styles.usageMetaLabel}>
                {magpieCreditLabel(t, credit)}
              </span>
              <span style={styles.usageMetaValue}>{credit.text}</span>
            </div>
          ))}
          {account.readFailed === true && (
            <p style={styles.error}>{t('magpieAccountReadFailed')}</p>
          )}
          {account.windows?.length === 0 &&
            (account.credits?.length ?? 0) === 0 && (
              <p style={styles.status}>{t('externalUsageMagpieEmpty')}</p>
            )}
          {renderRows(preview.shown, account)}
          {preview.hidden.length > 0 && (
            <details style={styles.usageMore}>
              <summary style={styles.usageMoreSummary}>
                {t('usageBadgeMoreWindows', { count: preview.hidden.length })}
              </summary>
              {renderRows(preview.hidden, account)}
            </details>
          )}
        </div>
      </div>
    )
  }

  const providers = usage?.providers ?? []
  const needsGatewayCard =
    configured !== true ||
    usage === undefined ||
    usage.supported === false ||
    providers.length === 0

  return (
    <>
      {needsGatewayCard && (
        <div style={styles.card}>
          <div style={styles.header}>
            <span
              style={{
                ...styles.dot,
                background:
                  configured === true
                    ? 'var(--dsw-alias-state-success-primary)'
                    : 'var(--dsw-alias-label-dimmed)',
              }}
            />
            <span style={styles.name}>Magpie</span>
          </div>
          {!(configured === undefined && statusError !== undefined) && (
            <p style={styles.status}>
              {configured === undefined
                ? t('checking')
                : configured
                  ? t('externalUsageMagpieConnected')
                  : t('externalUsageNotConfigured')}
            </p>
          )}
          {statusError !== undefined && (
            <p style={styles.error}>
              {t('externalUsageUnavailable', { message: statusError })}
            </p>
          )}
          {configured === false && (
            <p style={styles.status}>
              {t('externalUsageMagpieConfigure', { ref: 'MAGPIE_GATEWAY_KEY' })}
            </p>
          )}
          {configured === true && loading && usage === undefined && (
            <p style={styles.status}>{t('usageLoading')}</p>
          )}
          {usageError !== undefined && (
            <p style={styles.error}>
              {t('usageError', { message: usageError })}
            </p>
          )}
          {usage?.supported === false && (
            <p style={styles.status}>{t('usageUnsupported')}</p>
          )}
          {usage?.supported === true && providers.length === 0 && (
            <p style={styles.status}>{t('magpieNoProviders')}</p>
          )}
          {magpieGatewayActionsVisible(
            configured,
            usage !== undefined,
            usageError,
          ) && (
            <div style={styles.actions}>
              <button
                type="button"
                style={styles.button}
                disabled={loading}
                onClick={() => {
                  void (configured === true ? refresh(true) : refreshStatus())
                }}
              >
                {t('usageRefresh')}
              </button>
            </div>
          )}
        </div>
      )}
      {configured === true &&
        usage !== undefined &&
        usageError !== undefined &&
        !needsGatewayCard && (
          <div style={styles.card}>
            <div style={styles.header}>
              <span style={styles.name}>Magpie</span>
            </div>
            <p style={styles.error}>
              {t('usageError', { message: usageError })}
            </p>
            <div style={styles.actions}>
              <button
                type="button"
                style={styles.button}
                disabled={loading}
                onClick={() => {
                  void refresh(true)
                }}
              >
                {t('usageRefresh')}
              </button>
            </div>
          </div>
        )}
      {configured === true &&
        usage?.supported === true &&
        providers.map((provider) => (
          <div key={provider.id} style={styles.card}>
            <div style={styles.header}>
              <span
                style={{
                  ...styles.dot,
                  background: 'var(--dsw-alias-state-success-primary)',
                }}
              />
              <span style={styles.name}>{provider.name} (Magpie)</span>
              <button
                type="button"
                style={styles.usageRefresh}
                disabled={loading}
                onClick={() => {
                  void refresh(true)
                }}
              >
                {t('usageRefresh')}
              </button>
            </div>
            <p style={styles.status}>
              {t('magpieAccountsReported', { count: provider.accounts.length })}
            </p>
            {provider.accounts.map(renderAccount)}
          </div>
        ))}
    </>
  )
}
