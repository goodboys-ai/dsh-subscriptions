/**
 * Quota tracking for pool members: polls the providers' usage endpoints
 * (the same normalized `ProviderUsage` shape the Settings page consumes) and
 * turns the windows into a scheduling score.
 *
 * The score is a REQUIRED BURN RATE: the fraction of the window that must be
 * consumed per millisecond for the quota to be exactly used up at reset time
 * (`remaining / timeUntilReset`). Subscription quota does not roll over, so a
 * window about to reset with plenty left is the most urgent to spend — the
 * `quota_aware` strategy therefore prefers the highest-urgency member, which
 * over time converges on every window hitting zero right at its reset.
 */

import { isMissingOrInvalidCredential, OAuthEndpointError } from './common.js'
import type { ProviderUsage, UsageWindow } from './common.js'
import type { ProviderId } from '../auth/store.js'
import type { ConcretePoolMember } from './pool-family.js'

/** A member is taken out of rotation once any window crosses this fill level. */
export const QUOTA_FULL_PERCENT = 95
/** How long a usage snapshot is trusted before a background refresh. */
export const USAGE_TTL_MS = 5 * 60_000

/** Assumed window length when the provider discloses no `resetsAt`. */
const FALLBACK_HORIZON_MS: Record<UsageWindow['kind'], number> = {
  session: 5 * 60 * 60_000,
  weekly: 7 * 24 * 60 * 60_000,
  other: 30 * 24 * 60 * 60_000,
}

/** The scheduling view of one member's quota. */
export interface MemberQuota {
  /** Near-full gate: false at 95% or when the login is gone; may still serve as a fallback. */
  available: boolean
  /** True at 100%: never spend this member's subscription quota or paid fallback. */
  exhausted: boolean
  /** Burn rate in strategy-specific units; 0 when unmeasured. */
  urgency: number
  /** Epoch ms of the snapshot this was computed from; 0 when none. */
  fetchedAt: number
  /** Fresh, successful evidence with at least one applicable window. */
  freshEvidence?: true
}

/** Options controlling freshness requirements for {@link PoolUsageTracker.quotaFor}. */
export interface QuotaLookupOptions {
  /** Await a live refresh when the cached snapshot is stale instead of serving SWR. */
  fresh?: boolean
  /** Revalidate even a fresh success; never bypass a negative-cache failure cooldown. */
  force?: boolean
  /** Require a snapshot fetched at or after this epoch ms (still respects failure cooldowns). */
  minFetchedAt?: number
}

/** Cache-bypass pacing for display callers such as the status-bar badge. */
export interface UsageSnapshotOptions {
  /** Minimum interval between forced refreshes for one account. */
  minForceIntervalMs?: number
}

/** A successful snapshot, cached until `ttlMs` (or the entry's own `cooldownMs`) elapses. */
interface SnapshotEntry {
  snapshot: ProviderUsage
  error?: undefined
  at: number
  /** Actual fetch completion time, kept separate from TTL/invalidations. */
  fetchedAt?: number
  cooldownMs?: undefined
}

/**
 * A cached fetch failure — the negative-cache counterpart of {@link SnapshotEntry}.
 * Without this, a failing endpoint (a 429, a timeout) is retried on every
 * single `quotaFor`/`snapshotFor` call, since nothing about a rejected
 * promise ever reached `entries`. For an endpoint that rate-limits
 * progressively (each hit within the window pushes the next one further
 * out), that retry storm is a permanent lockout, not a transient blip.
 *
 * `lastSnapshot` carries forward the most recent successful fetch, when one
 * exists, so a member/display that was showing real data before this
 * failure keeps showing it (stale, but not blank) through the cooldown
 * instead of falling back to the zero-urgency/no-data degraded state.
 */
interface FailureEntry {
  snapshot?: undefined
  error: unknown
  at: number
  /** Overrides `ttlMs` — the endpoint's own `retry-after` when it sent one. */
  cooldownMs: number
  /** The last successful snapshot before this failure, when one exists. */
  lastSnapshot?: ProviderUsage
}

type CacheEntry = SnapshotEntry | FailureEntry

/**
 * Per-ACCOUNT usage snapshots with in-flight dedupe and
 * stale-while-revalidate refresh. Providers without a usage endpoint
 * (copilot) resolve no fetcher and score a constant zero urgency — which
 * naturally ranks them behind every measured member. Fetchers are resolved
 * lazily per (provider, account) so accounts added after startup join
 * tracking on their first score.
 */
export class PoolUsageTracker {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<ProviderUsage>>()
  private readonly expiredFetches = new WeakSet<Promise<ProviderUsage>>()
  /** Last start of a rate-limited forced display refresh, per account. */
  private readonly lastLimitedForceAt = new Map<string, number>()
  /** Bumped by {@link invalidate} so a fetch started before it cannot repopulate the cache. */
  private readonly generation = new Map<string, number>()
  /** Monotonic per-key write order: only the newest settled fetch may cache. */
  private nextSequence = 0
  private readonly lastWritten = new Map<string, number>()

  constructor(
    private readonly fetcherFor: (
      provider: ProviderId,
      account: string,
    ) => (() => Promise<ProviderUsage>) | undefined,
    private readonly ttlMs = USAGE_TTL_MS,
  ) {}

  /**
   * The quota view of one member. A cold cache awaits the first fetch; a
   * stale one answers immediately while the refresh serves the NEXT call
   * (member selection must never block on the network mid-conversation). A
   * failure still cooling down degrades immediately with no network call.
   *
   * A failed refresh does not reuse stale urgency for routing order, but it
   * does retain a stale snapshot's known exhaustion bit. That one-way safety
   * guard prevents a failed Settings refresh from re-enabling paid-credit
   * fallback; an account with no successful usage sample still fails open.
   * @param member - the pool member to score (account resolved).
   * @returns availability, known exhaustion, and the urgency score.
   */
  async quotaFor(
    member: ConcretePoolMember,
    normalized = false,
    options?: QuotaLookupOptions,
  ): Promise<MemberQuota> {
    const key = `${member.provider}/${member.account}`
    const fetcher = this.fetcherFor(member.provider, member.account)
    if (fetcher === undefined)
      return { available: true, exhausted: false, urgency: 0, fetchedAt: 0 }
    const minFetchedAt = options?.minFetchedAt ?? Number.NEGATIVE_INFINITY
    const entry = this.entries.get(key)
    if (entry !== undefined) {
      const withinWindow =
        Date.now() - entry.at < (entry.cooldownMs ?? this.ttlMs)
      if (entry.snapshot !== undefined) {
        const fresh = withinWindow && entry.at >= minFetchedAt
        const quota = this.score(member, entry, normalized, fresh)
        if (fresh && options?.force !== true) return quota
        if (
          options?.fresh !== true &&
          !quota.exhausted &&
          entry.at !== Number.NEGATIVE_INFINITY
        ) {
          void this.refresh(key, fetcher).catch(() => undefined)
          return quota
        }
        // An exhausted or explicitly fresh lookup must revalidate before routing.
      } else if (withinWindow)
        return this.degraded(member, entry.error, entry.lastSnapshot)
      // The cooldown expired: fall through to a fresh, blocking attempt.
    }
    const generation = this.generation.get(key) ?? 0
    try {
      const snapshot = await this.refresh(key, fetcher)
      const stored = this.entries.get(key)
      if ((this.generation.get(key) ?? 0) !== generation) {
        if (stored?.snapshot !== undefined) {
          const currentFresh =
            Number.isFinite(stored.at) && stored.at >= minFetchedAt
          return this.score(member, stored, normalized, currentFresh)
        }
        if (stored?.error !== undefined)
          return this.degraded(member, stored.error, stored.lastSnapshot)
        // The cache was invalidated and no replacement has landed yet. Treat
        // the account conservatively rather than spending from the old answer.
        return { available: false, exhausted: true, urgency: 0, fetchedAt: 0 }
      }
      // A reset or another tab may have committed a newer snapshot while this
      // lookup was in flight. Route on what the cache now holds, never the
      // superseded answer this call started from.
      if (stored !== undefined && stored.snapshot !== snapshot) {
        if (stored.snapshot !== undefined) {
          const supersededFresh =
            Number.isFinite(stored.at) && stored.at >= minFetchedAt
          return this.score(member, stored, normalized, supersededFresh)
        }
        return this.degraded(member, stored.error, stored.lastSnapshot)
      }
      const current = stored?.snapshot === snapshot ? stored : undefined
      const fresh =
        current !== undefined &&
        Number.isFinite(current.at) &&
        current.at >= minFetchedAt
      return this.score(
        member,
        { snapshot, at: current?.fetchedAt ?? Date.now() },
        normalized,
        fresh,
      )
    } catch (error: unknown) {
      const failed = this.entries.get(key)
      if ((this.generation.get(key) ?? 0) !== generation) {
        if (failed?.snapshot !== undefined) {
          const currentFresh =
            Number.isFinite(failed.at) && failed.at >= minFetchedAt
          return this.score(member, failed, normalized, currentFresh)
        }
        if (failed?.error !== undefined)
          return this.degraded(member, failed.error, failed.lastSnapshot)
        return { available: false, exhausted: true, urgency: 0, fetchedAt: 0 }
      }
      return this.degraded(
        member,
        error,
        failed?.snapshot ?? failed?.lastSnapshot,
      )
    }
  }

  /** Synchronous current-cache exhaustion check, safe immediately before dispatch. */
  isKnownExhausted(member: ConcretePoolMember, normalized = false): boolean {
    const entry = this.entries.get(`${member.provider}/${member.account}`)
    if (entry === undefined) return false
    if (entry.snapshot !== undefined)
      return this.score(member, entry, normalized).exhausted
    if (entry.lastSnapshot !== undefined)
      return this.score(
        member,
        { snapshot: entry.lastSnapshot, at: entry.at },
        normalized,
      ).exhausted
    return false
  }

  /** Require the next inference reconciliation to revalidate, without discarding display data. */
  expire(provider: ProviderId, account: string): void {
    const key = `${provider}/${account}`
    const pending = this.inflight.get(key)
    if (pending) this.expiredFetches.add(pending)
    const entry = this.entries.get(key)
    if (entry?.snapshot !== undefined)
      this.entries.set(key, { ...entry, at: Number.NEGATIVE_INFINITY })
  }

  /**
   * Same cache as {@link quotaFor}, for direct display (the Settings page):
   * the raw snapshot, or the original fetch error, instead of a routing
   * score.
   * @param provider - the account's provider.
   * @param account - the account key.
   * @param force - bypass a fresh cached SNAPSHOT for an honest re-check (the
   *   manual Refresh button). A live failure cooldown is never bypassed —
   *   retrying through it is exactly what turns a 429 into a permanent
   *   lockout, so even a forced call still answers from the negative cache.
   * @returns `{ supported: false }` when the provider has no usage fetcher.
   */
  async snapshotFor(
    provider: ProviderId,
    account: string,
    force = false,
    options?: UsageSnapshotOptions,
  ): Promise<ProviderUsage> {
    const fetcher = this.fetcherFor(provider, account)
    if (fetcher === undefined) return { supported: false }
    const key = `${provider}/${account}`
    const now = Date.now()
    const entry = this.entries.get(key)
    const interval = force ? options?.minForceIntervalMs : undefined
    const last = this.lastLimitedForceAt.get(key)
    const limited =
      interval !== undefined && last !== undefined && now - last < interval
    if (
      entry !== undefined &&
      now - entry.at < (entry.cooldownMs ?? this.ttlMs)
    ) {
      if (entry.snapshot !== undefined) {
        // An expired snapshot always falls through. Within a live cooldown a
        // limited caller may still join another tab's in-flight refresh.
        if (!force || (limited && !this.inflight.has(key)))
          return entry.snapshot
      } else if (entry.lastSnapshot !== undefined) {
        // A stale-but-real snapshot beats surfacing the cooldown error to
        // every display surface — this is what was previously showing, so
        // keep showing it (even through a forced refresh: retrying past the
        // cooldown is exactly the retry storm `cooldownMs` exists to avoid).
        return {
          ...entry.lastSnapshot,
          stale: true,
          refreshFailed: true,
          retryAt: entry.at + entry.cooldownMs,
        }
      } else {
        throw entry.error
      }
    }
    if (interval !== undefined && !limited)
      this.lastLimitedForceAt.set(key, now)
    try {
      return await this.refresh(key, fetcher)
    } catch (error: unknown) {
      // Same fallback as the already-cooling-down branch above, for the
      // fetch that just failed on THIS call: `refresh` recorded whatever
      // snapshot was on record before it ran onto the new failure entry.
      const failed = this.entries.get(key)
      if (failed?.snapshot === undefined && failed?.lastSnapshot !== undefined)
        return {
          ...failed.lastSnapshot,
          stale: true,
          refreshFailed: true,
          retryAt: failed.at + failed.cooldownMs,
        }
      throw error
    }
  }

  /**
   * Drop cached snapshots: one account, or a whole provider when `account` is
   * omitted. A fetch already in flight is abandoned too. It was started against
   * state the caller has just declared changed — a redeemed credit, a completed
   * login — so joining it would return the pre-change numbers and cache them for
   * the full freshness window. Its result is discarded on arrival by the
   * generation check in {@link refresh}.
   */
  invalidate(provider: ProviderId, account?: string): void {
    const drop = (key: string): void => {
      this.entries.delete(key)
      this.inflight.delete(key)
      this.lastLimitedForceAt.delete(key)
      this.generation.set(key, (this.generation.get(key) ?? 0) + 1)
    }
    if (account !== undefined) {
      drop(`${provider}/${account}`)
      return
    }
    for (const key of [
      ...this.entries.keys(),
      ...this.inflight.keys(),
      ...this.lastLimitedForceAt.keys(),
    ]) {
      if (key.startsWith(`${provider}/`)) drop(key)
    }
  }

  /**
   * Run (or join) the single in-flight fetch for one account key, caching
   * either outcome. A missing/invalid credential is deliberately NOT
   * negative-cached: it costs no network round trip (the session lookup
   * fails before the request goes out) and re-checking live means the
   * member rejoins routing the instant its login is fixed, rather than
   * waiting out a stale cooldown.
   */
  private refresh(
    key: string,
    fetcher: () => Promise<ProviderUsage>,
  ): Promise<ProviderUsage> {
    let pending = this.inflight.get(key)
    if (pending === undefined) {
      // Captured before the fetch starts: whichever real snapshot is on
      // record right now is what a failure below should fall back to. A
      // failure entry's own `lastSnapshot` counts too — otherwise the stale
      // snapshot would survive exactly one cooldown and vanish on the next
      // consecutive failure, even though nothing newer ever replaced it.
      const prior = this.entries.get(key)
      const lastSnapshot = prior?.snapshot ?? prior?.lastSnapshot
      const generation = this.generation.get(key) ?? 0
      // A newer fetch may settle before this one does. The generation only
      // catches an invalidate; the sequence catches a plain race, where this
      // fetch fails late and would otherwise cache a cooldown over a fresher
      // success that already landed.
      const sequence = ++this.nextSequence
      pending = fetcher()
        .then(
          (value) => {
            const at = Date.now()
            const snapshot = { ...value, observedAt: at, stale: false }
            const expired = pending && this.expiredFetches.has(pending)
            // An invalidate() during the fetch means this result describes a world
            // that has moved on; caching it would resurrect the old numbers.
            if (
              (this.generation.get(key) ?? 0) === generation &&
              (this.lastWritten.get(key) ?? 0) < sequence
            ) {
              this.lastWritten.set(key, sequence)
              this.entries.set(key, {
                snapshot,
                at: expired ? Number.NEGATIVE_INFINITY : at,
                fetchedAt: at,
              })
            }
            return snapshot
          },
          (error: unknown) => {
            // Only the request that still owns the in-flight slot may clear
            // the rate-limit marker: a stale rejection must not delete the
            // marker a newer forced refresh just recorded.
            if (
              isMissingOrInvalidCredential(error) &&
              this.inflight.get(key) === pending
            )
              this.lastLimitedForceAt.delete(key)
            if (
              !isMissingOrInvalidCredential(error) &&
              (this.generation.get(key) ?? 0) === generation &&
              (this.lastWritten.get(key) ?? 0) < sequence
            ) {
              this.lastWritten.set(key, sequence)
              this.entries.set(key, {
                error,
                at: Date.now(),
                cooldownMs: cooldownFor(error, this.ttlMs),
                ...(lastSnapshot === undefined ? {} : { lastSnapshot }),
              })
            }
            throw error
          },
        )
        .finally(() => {
          // Only clear our own slot: an invalidate may have replaced it.
          if (this.inflight.get(key) === pending) this.inflight.delete(key)
        })
      this.inflight.set(key, pending)
    }
    return pending
  }

  /** Degrade ordering while retaining only a cached safety exhaustion bit. */
  private degraded(
    member: ConcretePoolMember,
    error: unknown,
    snapshot: ProviderUsage | undefined,
  ): MemberQuota {
    const cached =
      snapshot === undefined
        ? undefined
        : this.score(member, { snapshot, at: 0 })
    return degradedQuota(error, cached?.exhausted === true)
  }

  /** Score one member against a snapshot's windows. */
  private score(
    member: ConcretePoolMember,
    entry: SnapshotEntry,
    normalized = false,
    fresh = false,
  ): MemberQuota {
    const windows = entry.snapshot.supported
      ? (entry.snapshot.windows ?? []).filter((window) =>
          windowApplies(window, member.model),
        )
      : []
    // Only well-formed, current quota can lift a long cooldown. Invalid windows
    // still degrade conservatively for routing, but never count as fresh proof.
    const now = Date.now()
    const evidenceWindows = windows.filter(
      (window) =>
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 &&
        window.usedPercent <= 100 &&
        (window.resetsAt === undefined ||
          (Number.isFinite(window.resetsAt) && window.resetsAt > now)),
    )
    let available = true
    let exhausted = false
    let urgency = 0
    for (const window of windows) {
      if (window.usedPercent >= QUOTA_FULL_PERCENT) available = false
      if (window.usedPercent >= 100) exhausted = true
      urgency = Math.max(
        urgency,
        normalized
          ? normalizedWindowUrgency(window, Date.now())
          : windowUrgency(window),
      )
    }
    return {
      available,
      exhausted,
      urgency,
      fetchedAt: entry.at,
      ...(fresh && evidenceWindows.length > 0
        ? { freshEvidence: true as const }
        : {}),
    }
  }
}

/**
 * The routing view of a fetch failure. Logged out: the member cannot serve
 * at all. Any other failure (network, endpoint rate limit) has a zero urgency;
 * without a successful sample it stays available, while known exhaustion
 * remains unavailable so stale telemetry cannot re-enable paid fallback.
 */
function degradedQuota(error: unknown, exhausted = false): MemberQuota {
  return {
    available: !isMissingOrInvalidCredential(error) && !exhausted,
    exhausted,
    urgency: 0,
    fetchedAt: 0,
  }
}

/** How long to hold a failure in the negative cache: the endpoint's own `retry-after`, or the default TTL. */
function cooldownFor(error: unknown, defaultTtlMs: number): number {
  return error instanceof OAuthEndpointError && error.retryAfterMs !== undefined
    ? error.retryAfterMs
    : defaultTtlMs
}

/**
 * Whether a window constrains this model: unscoped windows always do; a
 * model-scoped window (Claude's Opus/Sonnet lanes) applies when its scope
 * names the model family.
 */
function windowApplies(window: UsageWindow, model: string): boolean {
  if (window.scope === undefined) return true
  return model.toLowerCase().includes(window.scope.toLowerCase())
}

/** Dimensionless urgency for opt-in normalized scheduling. */
export function normalizedWindowUrgency(
  window: UsageWindow,
  now: number,
): number {
  const remaining = Math.max(0, Math.min(1, 1 - window.usedPercent / 100))
  const { windowDurationMs, resetsAt } = window
  if (
    windowDurationMs === undefined ||
    !Number.isFinite(windowDurationMs) ||
    windowDurationMs <= 0 ||
    resetsAt === undefined ||
    !Number.isFinite(resetsAt)
  )
    return remaining
  const timeFraction = Math.min(
    1,
    Math.max(0.001, (resetsAt - now) / windowDurationMs),
  )
  return remaining / timeFraction
}

/** The required burn rate of one window (fraction per ms). */
function windowUrgency(window: UsageWindow, now = Date.now()): number {
  const remaining = Math.max(0, 1 - window.usedPercent / 100)
  const horizon =
    window.resetsAt !== undefined
      ? Math.max(window.resetsAt - now, 1)
      : FALLBACK_HORIZON_MS[window.kind]
  return remaining / horizon
}
