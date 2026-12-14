/**
 * Health bookkeeping for pool members: which `(provider, account, model)`
 * member is cooling down after a failure, and for how long. Purely in-memory
 * — a restart re-probes members naturally, so nothing here is persisted.
 *
 * The failure classifier maps the adapters' stable `LlmError` codes (see
 * `httpLlmError`/`mapFetchFailure` in `common.ts`) to one of three actions:
 * switch to another member with a cooldown, switch without recording a
 * cooldown (transport blips and empty completions say nothing about the
 * account), or rethrow
 * (the request itself is at fault and another account would fail alike).
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import { ACCOUNT_SUSPENDED_CODE } from './common.js'
import type { ProviderId } from '../auth/store.js'

/** Registry key for one pool member. */
export function memberKey(
  provider: ProviderId,
  account: string,
  model: string,
): string {
  return `${provider}/${account}/${model}`
}

/** Registry key parking EVERY member of one account (account-level failures). */
export function accountKey(provider: ProviderId, account: string): string {
  return `${provider}/${account}/*`
}

/** Default cooldown when a quota/rate failure carries no `retry-after`. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000
/** Cap only the pool's internal account-quota park, never the provider's actual reset. */
export const MAX_QUOTA_COOLDOWN_MS = 60 * 60_000
/** Auth failures recheck after a day; a re-login clears the record immediately. */
export const AUTH_COOLDOWN_MS = 24 * 60 * 60_000
/** Transient server-side failures cool down briefly. */
export const TRANSIENT_COOLDOWN_MS = 60_000

/** Whether a failure parks one member or the account's whole quota. */
export type PoolFailureScope = 'member' | 'account'

/** What the pool should do with a member that just failed. */
export type PoolFailureAction =
  | {
      action: 'switch'
      cooldownMs: number
      /** Genuine upstream retry delay when longer than the capped internal cooldown. */
      retryAfterMs?: number
      reason: string
      scope: PoolFailureScope
    }
  | { action: 'switch' }
  | { action: 'throw' }

/**
 * Providers whose quota windows are model-scoped, so a quota failure on one
 * model says nothing about its siblings (Claude's Opus/Sonnet lanes;
 * Antigravity's per-model quotas, whose 429 names the exhausted model and
 * can disclose a reset 35 hours out that must not park its Gemini siblings).
 * Every other provider meters the account as a whole: one member hitting the
 * wall means its siblings on the SAME account would too, so the cooldown
 * parks the account (other accounts of the provider are unaffected).
 */
const MODEL_SCOPED_QUOTA_PROVIDERS: ReadonlySet<ProviderId> = new Set([
  'claude',
  'antigravity',
])

/** Whether a provider's quota cooldowns are model-scoped rather than account-wide. */
export function isModelScopedQuotaProvider(provider: ProviderId): boolean {
  return MODEL_SCOPED_QUOTA_PROVIDERS.has(provider)
}

/** Whether a failure describes a reopening quota window rather than an account verdict. */
export function isQuotaCooldownReason(reason: string): boolean {
  return reason === QUOTA_EXCEEDED_CODE || reason === 'RATE_LIMIT'
}

/** The `retry-after` an adapter propagated through `httpLlmError`, when any. */
function retryAfterMs(error: LlmError): number | undefined {
  return error.failure.providerRetryAfterMs
}

/**
 * Classify a member failure. Quota and rate-limit failures cool down (using
 * the provider's own `retry-after` when sent, which is more accurate than
 * any fixed guess) — account-wide for account-metered providers, per-member
 * for model-scoped ones; auth failures park the account until re-login
 * (credentials are account-level); server/timeout failures get a short
 * per-member cooldown; transport failures and empty completions switch without
 * a record because they can be request-specific rather than account-specific;
 * everything else — most importantly CONTEXT_WINDOW_EXCEEDED and ABORTED —
 * is the request's own fault and is rethrown untouched.
 * @param error - the failure thrown by a member adapter's stream.
 * @param provider - the failing member's provider (decides the quota scope).
 * @returns the action the pool should take.
 */
export function classifyPoolFailure(
  error: unknown,
  provider: ProviderId,
): PoolFailureAction {
  if (!(error instanceof LlmError)) return { action: 'throw' }
  switch (error.code) {
    case QUOTA_EXCEEDED_CODE:
    case 'RATE_LIMIT': {
      const modelScoped = isModelScopedQuotaProvider(provider)
      const disclosed = retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS
      const cooldownMs = modelScoped
        ? disclosed
        : Math.min(disclosed, MAX_QUOTA_COOLDOWN_MS)
      return {
        action: 'switch',
        cooldownMs,
        // Preserve the real reset for host retry even when the pool re-probes sooner.
        ...(disclosed > cooldownMs ? { retryAfterMs: disclosed } : {}),
        reason: error.code,
        scope: modelScoped ? 'member' : 'account',
      }
    }
    case ACCOUNT_SUSPENDED_CODE:
    case 'AUTH':
    case 'INVALID_CREDENTIAL':
    case 'MISSING_CREDENTIAL':
      return {
        action: 'switch',
        cooldownMs: AUTH_COOLDOWN_MS,
        reason: error.code,
        scope: 'account',
      }
    case 'SERVER':
      return {
        action: 'switch',
        cooldownMs:
          (provider === 'codex' ? retryAfterMs(error) : undefined) ??
          TRANSIENT_COOLDOWN_MS,
        reason: error.code,
        scope: 'member',
      }
    case 'TIMEOUT':
      return {
        action: 'switch',
        cooldownMs: TRANSIENT_COOLDOWN_MS,
        reason: error.code,
        scope: 'member',
      }
    case 'EMPTY_RESPONSE':
    case 'TRANSPORT':
      return { action: 'switch' }
    case 'HTTP_402':
    case 'HTTP_404':
      // Plan/model availability is account-shaped: another account of the
      // same subscription may still serve. A 400 that is not a context-window
      // error stays HTTP_400 and throws (the request itself is at fault).
      return {
        action: 'switch',
        cooldownMs: TRANSIENT_COOLDOWN_MS,
        reason: error.code,
        scope: 'member',
      }
    case CONTEXT_WINDOW_EXCEEDED_CODE:
    case 'ABORTED':
    default:
      return { action: 'throw' }
  }
}

interface HealthRecord {
  id: number
  recordedAt: number
  unavailableUntil: number
  retryUntil: number
  /** A short concurrent limit still applies even if a longer quota hint is disproved. */
  backoffUntil: number
  reason: string
}

/** Options for {@link PoolHealthRegistry.markUnavailable}. */
export interface MarkUnavailableOptions {
  /** Genuine upstream retry delay when longer than the capped internal cooldown. */
  retryAfterMs?: number
}

/** One cooling record, named by its registry key (feeds the exhausted-pool diagnosis). */
export interface CoolingRecord {
  key: string
  unavailableUntil: number
  /** Genuine upstream retry instant when longer than `unavailableUntil`. */
  retryUntil?: number
  reason: string
}

/** A captured long account-wide quota park eligible for usage reconciliation. */
export interface ReconcilableQuotaRecord {
  key: string
  id: number
  recordedAt: number
}

/** The recovery instant an exhausted pool should advertise upstream. */
export function recoveryHintUntil(
  record: Pick<CoolingRecord, 'unavailableUntil' | 'retryUntil'>,
): number {
  return record.retryUntil ?? record.unavailableUntil
}

function toCoolingRecord(key: string, record: HealthRecord): CoolingRecord {
  return {
    key,
    unavailableUntil: record.unavailableUntil,
    ...(record.retryUntil > record.unavailableUntil
      ? { retryUntil: record.retryUntil }
      : {}),
    reason: record.reason,
  }
}

/**
 * Cooldown registry keyed by {@link memberKey}. A member whose cooldown has
 * expired is simply available again — recovery is proven by the next real
 * request, not by a background probe.
 */
export class PoolHealthRegistry {
  private readonly records = new Map<string, HealthRecord>()
  private nextId = 0

  /** Whether a member may serve: neither it nor its whole account is cooling. */
  isMemberAvailable(
    provider: ProviderId,
    account: string,
    model: string,
    now = Date.now(),
  ): boolean {
    return (
      this.isAvailable(accountKey(provider, account), now) &&
      this.isAvailable(memberKey(provider, account, model), now)
    )
  }

  /** Live account and member blockers for one member, oldest expiry first. */
  blockingRecords(
    provider: ProviderId,
    account: string,
    model: string,
    now = Date.now(),
  ): CoolingRecord[] {
    const blocking: CoolingRecord[] = []
    for (const key of [
      accountKey(provider, account),
      memberKey(provider, account, model),
    ]) {
      const record = this.activeRecord(key, now)
      if (record !== undefined) blocking.push(toCoolingRecord(key, record))
    }
    return blocking.sort((a, b) => a.unavailableUntil - b.unavailableUntil)
  }

  /**
   * Return the long account-wide quota park eligible for usage reconciliation.
   * Model-scoped limits, member blockers, and mandatory short backoffs never qualify.
   */
  reconcilableQuotaRecord(
    provider: ProviderId,
    account: string,
    model: string,
    now = Date.now(),
  ): ReconcilableQuotaRecord | undefined {
    if (isModelScopedQuotaProvider(provider)) return undefined
    if (
      this.activeRecord(memberKey(provider, account, model), now) !== undefined
    )
      return undefined
    const key = accountKey(provider, account)
    const record = this.activeRecord(key, now)
    if (record === undefined || !isQuotaCooldownReason(record.reason))
      return undefined
    if (record.backoffUntil > now) return undefined
    return { key, id: record.id, recordedAt: record.recordedAt }
  }

  /** Latest `recordedAt` across live blocking records for one member, if any. */
  latestBlockingRecordedAt(
    provider: ProviderId,
    account: string,
    model: string,
    now = Date.now(),
  ): number | undefined {
    let latest: number | undefined
    for (const key of [
      accountKey(provider, account),
      memberKey(provider, account, model),
    ]) {
      const record = this.activeRecord(key, now)
      if (record === undefined) continue
      if (latest === undefined || record.recordedAt > latest)
        latest = record.recordedAt
    }
    return latest
  }

  /** Whether one registry key is clear right now. */
  isAvailable(key: string, now = Date.now()): boolean {
    return this.activeRecord(key, now) === undefined
  }

  /** The reason and recovery time for one key, while its cooldown is active. */
  coolingRecord(key: string, now = Date.now()): CoolingRecord | undefined {
    const record = this.activeRecord(key, now)
    return record === undefined ? undefined : toCoolingRecord(key, record)
  }

  private activeRecord(key: string, now: number): HealthRecord | undefined {
    const record = this.records.get(key)
    if (record !== undefined && record.unavailableUntil <= now) {
      this.records.delete(key)
      return undefined
    }
    return record
  }

  /** Park a member for `cooldownMs`; a longer existing cooldown wins. */
  markUnavailable(
    key: string,
    cooldownMs: number,
    reason: string,
    now = Date.now(),
    options?: MarkUnavailableOptions,
  ): void {
    const until = now + cooldownMs
    const retryUntil =
      now + Math.max(cooldownMs, options?.retryAfterMs ?? cooldownMs)
    const existing = this.activeRecord(key, now)
    const accountQuota = key.endsWith('/*') && isQuotaCooldownReason(reason)
    const priorQuota =
      existing && key.endsWith('/*') && isQuotaCooldownReason(existing.reason)
        ? existing
        : undefined
    // Account verdicts take precedence over generic quota hints in either arrival order.
    if (
      existing &&
      !priorQuota &&
      (accountQuota || existing.unavailableUntil > until)
    )
      return
    // A shorter concurrent 429 still invalidates an in-flight reconciliation.
    const prior = accountQuota ? priorQuota : undefined
    this.records.set(key, {
      id: ++this.nextId,
      recordedAt: now,
      unavailableUntil: Math.max(until, prior?.unavailableUntil ?? 0),
      retryUntil: Math.max(retryUntil, prior?.retryUntil ?? 0),
      backoffUntil: Math.max(
        prior?.backoffUntil ?? 0,
        retryUntil - now <= MAX_QUOTA_COOLDOWN_MS ? until : 0,
      ),
      reason,
    })
  }

  /**
   * Epoch ms at which the earliest cooling record among `keys` recovers;
   * `undefined` when none of them is cooling. The registry is shared by
   * every pool, so the caller passes the keys of ITS members (member and
   * account keys alike) — an unrelated pool's cooldown must not shape this
   * pool's retry hint. Feeds the pool-exhausted error's
   * `providerRetryAfterMs`.
   */
  earliestRecovery(
    keys: ReadonlySet<string>,
    now = Date.now(),
  ): number | undefined {
    const record = this.earliestRecoveryRecord(keys, now)
    return record === undefined ? undefined : recoveryHintUntil(record)
  }

  /** The earliest-recovering cooling record among `keys`, including its real retry deadline. */
  earliestRecoveryRecord(
    keys: ReadonlySet<string>,
    now = Date.now(),
  ): CoolingRecord | undefined {
    let earliest: CoolingRecord | undefined
    for (const [key, record] of this.records) {
      if (record.unavailableUntil <= now) {
        this.records.delete(key)
        continue
      }
      if (!keys.has(key)) continue
      const candidate = toCoolingRecord(key, record)
      if (
        earliest === undefined ||
        recoveryHintUntil(candidate) < recoveryHintUntil(earliest)
      ) {
        earliest = candidate
      }
    }
    return earliest
  }

  /** Active failure codes for the given keys; reading them does not change cooldowns. */
  unavailableReasons(keys: ReadonlySet<string>, now = Date.now()): string[] {
    const reasons: string[] = []
    for (const [key, record] of this.records) {
      if (keys.has(key) && record.unavailableUntil > now)
        reasons.push(record.reason)
    }
    return reasons
  }

  /** Drop records of one provider, or of a single account when given (auth changes). */
  clear(provider: ProviderId, account?: string): void {
    const prefix =
      account === undefined ? `${provider}/` : `${provider}/${account}/`
    for (const key of [...this.records.keys()]) {
      if (key.startsWith(prefix)) this.records.delete(key)
    }
  }

  /** Release one captured quota record only if it is still the same record. */
  releaseQuotaRecord(key: string, id: number): boolean {
    const record = this.records.get(key)
    if (
      record === undefined ||
      record.id !== id ||
      !isQuotaCooldownReason(record.reason)
    ) {
      return false
    }
    this.records.delete(key)
    return true
  }

  /** Clear only quota-derived records, preserving account verdicts and other models' lanes. */
  clearQuotaCooldowns(
    provider: ProviderId,
    account: string,
    model?: string,
  ): number {
    const keys =
      model === undefined
        ? [accountKey(provider, account)]
        : [accountKey(provider, account), memberKey(provider, account, model)]
    let released = 0
    for (const key of keys) {
      const record = this.records.get(key)
      if (record === undefined || !isQuotaCooldownReason(record.reason))
        continue
      this.records.delete(key)
      released += 1
    }
    return released
  }
}
