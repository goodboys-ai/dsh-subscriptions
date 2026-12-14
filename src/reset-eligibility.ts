import type {
  ProviderUsage,
  ResetCredit,
  UsageWindow,
} from './providers/common.js'

/** Covered allowance usage at or above this percentage permits a manual reset. */
const RESET_MIN_USAGE_PERCENT = 80
/** An exhausted 5-hour allowance accepts a selected card expiring within 72h (inclusive). */
export const RESET_EXPIRING_CREDIT_HORIZON_MS = 3 * 24 * 60 * 60_000
const MONTHLY_MIN_MS = 28 * 24 * 60 * 60_000
const MONTHLY_MAX_MS = 31 * 24 * 60 * 60_000

export type EligibilityWindow = Omit<UsageWindow, 'kind'> & { kind: string }
export type EligibilityUsage = Pick<
  ProviderUsage,
  'plan' | 'stale' | 'resetCredits' | 'resetCreditsError'
> & {
  windows?: EligibilityWindow[]
  /** Optional freshness metadata used by hosts that disclose it. */
  refreshFailed?: boolean
  staleAt?: number
}

export type ResetPlanGroup = 'plusBusiness' | 'pro' | 'go' | 'unknown'
export type ResetEligibilityBasis = 'weekly' | 'sessionExhausted' | 'monthly'
export type ResetEligibilityResult =
  ResetEligibilityBasis | 'guard' | 'stale' | 'unknownPlan'

/** Map a wire plan name to its reset coverage; unknown plans fail closed. */
export function classifyResetPlan(plan: string | undefined): ResetPlanGroup {
  if (typeof plan !== 'string') return 'unknown'
  const compact = plan
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
  if (
    compact === 'plus' ||
    compact === 'team' ||
    compact === 'business' ||
    compact === 'businessstandard'
  ) {
    return 'plusBusiness'
  }
  if (
    compact === 'pro' ||
    compact === 'prolite' ||
    compact === 'promax' ||
    compact === 'pro100' ||
    compact === 'pro200' ||
    compact === 'pro500'
  ) {
    return 'pro'
  }
  if (compact === 'go') return 'go'
  return 'unknown'
}

/** Whether an `other` window discloses a monthly length (28–31 days inclusive). */
function isMonthlyWindow(window: EligibilityWindow): boolean {
  return (
    window.kind === 'other' &&
    window.windowDurationMs !== undefined &&
    Number.isFinite(window.windowDurationMs) &&
    window.windowDurationMs >= MONTHLY_MIN_MS &&
    window.windowDurationMs <= MONTHLY_MAX_MS
  )
}

/** Whether a credit carries a usable, nonblank ID. */
export function hasValidCreditId(
  credit: ResetCredit,
): credit is ResetCredit & { id: string } {
  return typeof credit.id === 'string' && credit.id.trim().length > 0
}

/** Whether a credit has not expired (unknown expiry or strictly in the future). */
export function isCreditUnexpired(
  credit: ResetCredit,
  now = Date.now(),
): boolean {
  return (
    credit.expiresAt === undefined ||
    (Number.isFinite(credit.expiresAt) && credit.expiresAt > now)
  )
}

/** Whether a known future expiry falls inside the 72h exception horizon. */
function isCreditExpiringSoon(
  credit: ResetCredit | undefined,
  now = Date.now(),
): boolean {
  return (
    credit !== undefined &&
    credit.expiresAt !== undefined &&
    Number.isFinite(credit.expiresAt) &&
    credit.expiresAt > now &&
    credit.expiresAt - now <= RESET_EXPIRING_CREDIT_HORIZON_MS
  )
}

/** Select the earliest-expiring usable card; unknown expiry sorts last. */
export function selectResetCredit<T extends ResetCredit>(
  credits: readonly T[] | undefined,
  now = Date.now(),
): (T & { id: string }) | undefined {
  if (!credits?.length) return undefined
  let best: (T & { id: string }) | undefined
  for (const credit of credits) {
    if (!hasValidCreditId(credit) || !isCreditUnexpired(credit, now)) continue
    if (
      best === undefined ||
      (credit.expiresAt ?? Infinity) < (best.expiresAt ?? Infinity)
    ) {
      best = credit
    }
  }
  return best
}

/** Whether the usage snapshot itself is stale or reflects a failed refresh. */
function isSnapshotStale(
  usage: Pick<EligibilityUsage, 'stale' | 'refreshFailed' | 'staleAt'>,
  now = Date.now(),
): boolean {
  return (
    usage.stale === true ||
    usage.refreshFailed === true ||
    (typeof usage.staleAt === 'number' &&
      Number.isFinite(usage.staleAt) &&
      now >= usage.staleAt)
  )
}

/** Use the same fresh covered readings for eligibility, confirmation and tracking. */
export function freshCoveredPercents(
  usage: EligibilityUsage,
  planGroup: Exclude<ResetPlanGroup, 'unknown'>,
  now = Date.now(),
): {
  weeklyUsedPercent?: number
  sessionUsedPercent?: number
  monthlyUsedPercent?: number
} {
  if (isSnapshotStale(usage, now)) return {}
  const percent = (matches: (window: EligibilityWindow) => boolean) =>
    usage.windows?.find(
      (window) =>
        window.scope === undefined &&
        matches(window) &&
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 &&
        window.usedPercent <= 100 &&
        window.resetsAt !== undefined &&
        Number.isFinite(window.resetsAt) &&
        window.resetsAt > now,
    )?.usedPercent
  const weekly =
    planGroup !== 'go' ? percent((w) => w.kind === 'weekly') : undefined
  const session =
    planGroup === 'plusBusiness'
      ? percent((w) => w.kind === 'session')
      : undefined
  const monthly = planGroup === 'go' ? percent(isMonthlyWindow) : undefined
  return {
    ...(weekly === undefined ? {} : { weeklyUsedPercent: weekly }),
    ...(session === undefined ? {} : { sessionUsedPercent: session }),
    ...(monthly === undefined ? {} : { monthlyUsedPercent: monthly }),
  }
}

/**
 * Apply the stricter local 80% guard and the Plus/Business 5h exception only
 * to the exact card selected for spending.
 */
export function resetEligibility(
  usage: EligibilityUsage,
  now = Date.now(),
  credit: ResetCredit | undefined = selectResetCredit(usage.resetCredits, now),
): ResetEligibilityResult {
  if (isSnapshotStale(usage, now) || !usage.windows?.length) return 'stale'
  const plan = classifyResetPlan(usage.plan)
  if (plan === 'unknown') return 'unknownPlan'
  const {
    weeklyUsedPercent: weekly,
    sessionUsedPercent: session,
    monthlyUsedPercent: monthly,
  } = freshCoveredPercents(usage, plan, now)
  if (monthly !== undefined && monthly >= RESET_MIN_USAGE_PERCENT)
    return 'monthly'
  if (weekly !== undefined && weekly >= RESET_MIN_USAGE_PERCENT) return 'weekly'
  if (
    plan === 'plusBusiness' &&
    credit &&
    hasValidCreditId(credit) &&
    isCreditExpiringSoon(credit, now)
  ) {
    if (session === 100) return 'sessionExhausted'
    if (
      session === undefined &&
      usage.windows?.some((w) => w.kind === 'session' && w.scope === undefined)
    ) {
      return 'stale'
    }
  }
  return weekly === undefined && monthly === undefined ? 'stale' : 'guard'
}
