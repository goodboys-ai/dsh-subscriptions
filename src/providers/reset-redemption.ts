import { randomUUID } from 'node:crypto'
import type { ProviderUsage, ResetCredit } from './common.js'
import {
  classifyResetPlan,
  freshCoveredPercents,
  isCreditUnexpired,
  resetEligibility,
  selectResetCredit,
  type ResetEligibilityBasis,
  type ResetPlanGroup,
} from '../reset-eligibility.js'
import type { CodexResetConsumeOutcome } from './codex.js'

export type ResetConsumeOutcome = CodexResetConsumeOutcome

export interface ResetConfirmation {
  ticket: string
  expiresAt: number
  creditExpiresAt?: number
  /** Verified coverage bound to this ticket. */
  planGroup: Exclude<ResetPlanGroup, 'unknown'>
  /** Which covered allowance permitted the reset. */
  basis: ResetEligibilityBasis
  weeklyUsedPercent?: number
  sessionUsedPercent?: number
  monthlyUsedPercent?: number
}

/**
 * Manual-only redemption with single-use tickets. An ambiguous submission parks
 * the account to prevent an immediate blind retry. This block is process-local,
 * not a durable rate limit: restarting the host clears it. Re-check credits and
 * limits in Codex before retrying; a lost success response may have spent a
 * credit already, and another submission can spend another credit.
 * Rationale: [manual reset note](../../.agents/notes/implemented/provider/2026-10-04-codex-manual-reset.md).
 */
export class ResetRedemption {
  private tickets = new Map<
    string,
    {
      account: string
      creditId: string
      expiresAt: number
      planGroup: ResetConfirmation['planGroup']
    }
  >()
  private busy = new Set<string>()
  private uncertain = new Set<string>()
  constructor(
    private readonly read: (
      account: string,
      signal: AbortSignal,
    ) => Promise<ProviderUsage>,
    private readonly consume: (
      account: string,
      creditId: string,
      requestId: string,
      signal: AbortSignal,
    ) => Promise<ResetConsumeOutcome>,
    private readonly invalidate: (account: string) => void,
    /**
     * Stable identity for one real account: the same key the usage cache uses,
     * so the guards and the cache invalidate together. The RPC carries whatever
     * reference the browser holds — a canonical id, a legacy key, an email, a
     * workspace id — and all of them resolve to one stored account.
     *
     * It must not fall back to the raw reference on failure. A fallback would
     * re-key the state by whatever happened to arrive, so a transient lookup
     * error could let a later alias past an uncertain park. Resolution here
     * reads the local credential store only, so failing is safe and honest.
     */
    private readonly canonical: (
      account: string,
      signal: AbortSignal,
    ) => Promise<string>,
  ) {}

  private eligible(
    usage: ProviderUsage,
    now: number,
    credit: ResetCredit | undefined,
    reconfirm = false,
  ): Pick<
    ResetConfirmation,
    | 'planGroup'
    | 'basis'
    | 'weeklyUsedPercent'
    | 'sessionUsedPercent'
    | 'monthlyUsedPercent'
  > {
    if (usage.resetCreditsError)
      throw new Error('Reset credits could not be verified.')
    const basis = resetEligibility(usage, now, credit)
    const planGroup = classifyResetPlan(usage.plan)
    const suffix = reconfirm ? ' Start again to reconfirm.' : ''
    if (basis === 'unknownPlan' || planGroup === 'unknown') {
      throw new Error(
        `Reset blocked: account plan is missing or unsupported for manual reset coverage.${suffix}`,
      )
    }
    if (
      basis !== 'weekly' &&
      basis !== 'sessionExhausted' &&
      basis !== 'monthly'
    ) {
      if (planGroup === 'pro') {
        throw new Error(
          `Reset blocked: on Pro plans, fresh weekly usage must be at least 80%.${suffix}`,
        )
      }
      if (planGroup === 'go') {
        throw new Error(
          `Reset blocked: on Go plans, fresh monthly usage must be at least 80%.${suffix}`,
        )
      }
      throw new Error(
        `Reset blocked: fresh weekly usage must be at least 80%, or the 5-hour window must be exhausted with the selected reset credit expiring within 3 days.${suffix}`,
      )
    }
    return { planGroup, basis, ...freshCoveredPercents(usage, planGroup, now) }
  }

  async prepare(
    account: string,
    signal: AbortSignal,
  ): Promise<ResetConfirmation> {
    const who = await this.canonical(account, signal)
    if (this.busy.has(who) || this.uncertain.has(who))
      throw new Error(
        'Reset blocked: an operation is pending or its outcome is uncertain. Check Codex before retrying.',
      )
    const usage = await this.read(account, signal)
    const now = Date.now()
    // A prepare that overlaps another client's redemption must not mint a
    // ticket after the account has become pending or uncertain.
    if (this.busy.has(who) || this.uncertain.has(who))
      throw new Error(
        'Reset blocked: an operation is pending or its outcome is uncertain. Check Codex before retrying.',
      )
    const credit = selectResetCredit(usage.resetCredits, now)
    const eligibility = this.eligible(usage, now, credit)
    if (!credit) throw new Error('No available reset credit.')
    for (const [key, value] of this.tickets)
      if (value.account === who || value.expiresAt <= now)
        this.tickets.delete(key)
    const ticket = randomUUID()
    const expiresAt = now + 60_000
    this.tickets.set(ticket, {
      account: who,
      creditId: credit.id,
      expiresAt,
      planGroup: eligibility.planGroup,
    })
    return {
      ticket,
      expiresAt,
      ...eligibility,
      ...(credit.expiresAt === undefined
        ? {}
        : { creditExpiresAt: credit.expiresAt }),
    }
  }

  async redeem(
    account: string,
    ticket: string,
    signal: AbortSignal,
  ): Promise<ResetConsumeOutcome> {
    const who = await this.canonical(account, signal)
    const pending = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    if (!pending || pending.account !== who || pending.expiresAt <= Date.now())
      throw new Error('Confirmation expired. Start again.')
    if (this.busy.has(who) || this.uncertain.has(who))
      throw new Error('Reset blocked: operation pending or uncertain.')
    this.busy.add(who)
    try {
      const usage = await this.read(account, signal)
      const now = Date.now()
      // The ticket bounds how long the confirmation counts. A read that
      // outlives it must not go on to submit, so this comes first.
      if (pending.expiresAt <= now)
        throw new Error('Confirmation expired. Start again.')
      if (usage.resetCreditsError)
        throw new Error('Reset credits could not be verified.')
      const credit = usage.resetCredits?.find(
        (candidate) =>
          candidate.id === pending.creditId &&
          isCreditUnexpired(candidate, now),
      )
      if (!credit)
        throw new Error(
          'The selected reset is no longer available. Start again to reconfirm.',
        )
      const checked = this.eligible(usage, now, credit, true)
      if (checked.planGroup !== pending.planGroup)
        throw new Error('Reset coverage changed. Start again to reconfirm.')
      // Mark before submission: no blind retry after transport or response ambiguity.
      this.uncertain.add(who)
      let outcome: ResetConsumeOutcome
      try {
        const raw = await this.consume(
          account,
          pending.creditId,
          randomUUID(),
          signal,
        )
        if (raw !== 'reset' && raw !== 'nothing_to_reset')
          throw new Error('Unexpected reset consume outcome.')
        outcome = raw
      } catch {
        throw new Error(
          'Reset outcome could not be confirmed. Do not retry or restart to bypass this block; verify credits and limits in Codex first.',
        )
      }
      this.uncertain.delete(who)
      return outcome
    } finally {
      this.invalidate(who)
      this.busy.delete(who)
    }
  }
}
