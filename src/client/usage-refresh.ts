import { BADGE_FORCE_MIN_INTERVAL_MS } from '../usage/refresh-policy.js'
import { messageOf } from './subscriptions-rpc.js'

/** Feature constants for click-to-refresh. */
export const USAGE_REFRESH = {
  MIN_FORCED_INTERVAL_MS: BADGE_FORCE_MIN_INTERVAL_MS,
} as const

interface Round<Outcome> {
  force: boolean
  promise: Promise<Outcome>
}

const ignore = (): void => {}

/** Serialize network rounds, joining concurrent callers and queueing one force. */
export class UsageRefreshGate<Outcome = void> {
  private current: Round<Outcome> | undefined
  private queued: Promise<Outcome> | undefined
  private lastForcedAt: number | undefined

  constructor(
    private readonly run: (force: boolean) => Promise<Outcome>,
    private readonly now: () => number = Date.now,
    private readonly minForcedIntervalMs: number = USAGE_REFRESH.MIN_FORCED_INTERVAL_MS,
  ) {}

  get hasQueued(): boolean {
    return this.queued !== undefined
  }

  allowsForce(): boolean {
    return this.forceAllowed()
  }

  request(wantForce: boolean): Promise<Outcome> {
    if (this.queued !== undefined) return this.queued
    const force = wantForce && this.forceAllowed()
    if (this.current === undefined) return this.start(force)
    if (!force || this.current.force) return this.current.promise
    this.queued = this.current.promise.then(ignore, ignore).then(() => {
      this.queued = undefined
      return this.start(true)
    })
    return this.queued
  }

  private forceAllowed(): boolean {
    return (
      this.lastForcedAt === undefined ||
      this.now() - this.lastForcedAt >= this.minForcedIntervalMs
    )
  }

  private start(force: boolean): Promise<Outcome> {
    if (force) this.lastForcedAt = this.now()
    const promise = this.run(force).finally(() => {
      this.current = undefined
    })
    this.current = { force, promise }
    return promise
  }
}

export interface SharedRefreshListener<Outcome> {
  onStart: () => void
  onOutcome: (outcome: Outcome) => void
  onSettled: () => void
}

/** Share rounds across badges on one connection without retaining unmounted closures. */
export class SharedUsageRefresh<Outcome> {
  private readonly gate: UsageRefreshGate<Outcome>
  private readonly listeners = new Set<SharedRefreshListener<Outcome>>()
  private running = false

  constructor(
    run: (force: boolean) => Promise<Outcome>,
    now: () => number = Date.now,
    minForcedIntervalMs: number = USAGE_REFRESH.MIN_FORCED_INTERVAL_MS,
  ) {
    this.gate = new UsageRefreshGate<Outcome>(
      async (force) => {
        this.running = true
        for (const listener of [...this.listeners]) listener.onStart()
        try {
          const outcome = await run(force)
          for (const listener of [...this.listeners])
            listener.onOutcome(outcome)
          return outcome
        } finally {
          this.running = false
          if (!this.gate.hasQueued) {
            for (const listener of [...this.listeners]) listener.onSettled()
          }
        }
      },
      now,
      minForcedIntervalMs,
    )
  }

  subscribe(listener: SharedRefreshListener<Outcome>): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  isBusy(): boolean {
    return this.running || this.gate.hasQueued
  }

  allowsForce(): boolean {
    return this.gate.allowsForce()
  }

  request(wantForce: boolean): Promise<Outcome> {
    return this.gate.request(wantForce)
  }
}

export type UsageAccountFailure =
  { kind: 'message'; message: string } | { kind: 'unavailable' }

export interface UsageRefreshErrorState {
  statusError: string | undefined
  accountErrors: Map<string, UsageAccountFailure>
}

export function emptyUsageRefreshErrors(): UsageRefreshErrorState {
  return { statusError: undefined, accountErrors: new Map() }
}

export function recordStatusRefreshError(
  error: unknown,
): UsageRefreshErrorState {
  return { statusError: messageOf(error), accountErrors: new Map() }
}

export function recordAccountRefreshResults(
  keys: readonly string[],
  results: readonly PromiseSettledResult<{
    usage: { refreshFailed?: boolean }
  }>[],
): UsageRefreshErrorState {
  const accountErrors = new Map<string, UsageAccountFailure>()
  for (let index = 0; index < results.length; index += 1) {
    const key = keys[index]
    const result = results[index]!
    if (key === undefined) continue
    if (result.status === 'rejected') {
      accountErrors.set(key, {
        kind: 'message',
        message: messageOf(result.reason),
      })
    } else if (result.value.usage.refreshFailed === true) {
      accountErrors.set(key, { kind: 'unavailable' })
    }
  }
  return { statusError: undefined, accountErrors }
}

/** Reconcile recovered accounts from cache without issuing another request. */
export function reconcileUsageRefreshErrors(
  state: UsageRefreshErrorState,
  liveKeys: ReadonlySet<string>,
  readCached: (key: string) => { refreshFailed?: boolean } | undefined,
): UsageRefreshErrorState {
  const accountErrors = new Map<string, UsageAccountFailure>()
  for (const [key, failure] of state.accountErrors) {
    if (!liveKeys.has(key)) continue
    const cached = readCached(key)
    if (cached !== undefined && cached.refreshFailed !== true) continue
    accountErrors.set(key, failure)
  }
  return { statusError: state.statusError, accountErrors }
}

export function resolveUsageRefreshFailure(
  state: UsageRefreshErrorState,
): UsageAccountFailure | undefined {
  if (state.statusError !== undefined)
    return { kind: 'message', message: state.statusError }
  let unavailable: UsageAccountFailure | undefined
  for (const failure of state.accountErrors.values()) {
    if (failure.kind === 'message') return failure
    unavailable ??= failure
  }
  return unavailable
}
