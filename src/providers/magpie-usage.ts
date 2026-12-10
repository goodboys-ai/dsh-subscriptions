import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { ProviderUsage, UsageCredit, UsageWindow } from './common.js'
import { readBoundedJson } from './common.js'

export const DEFAULT_MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1'
export const DEFAULT_MAGPIE_API_KEY_REF = 'MAGPIE_GATEWAY_KEY'

const QUOTA_RESPONSE_LIMIT_BYTES = 4 * 1024 * 1024
const QUOTA_TIMEOUT_MS = 25_000
const PROBE_TIMEOUT_MS = 2_000

type HttpFetch = typeof fetch

/** One Magpie account or key-plan card, grouped under its actual provider. */
export interface MagpieAccountUsage extends ProviderUsage {
  /** Unique within the provider for the same ordered cards; plan and collision suffixes participate. */
  key: string
  /** Magpie card kind: normally subscription, plan, or balance. */
  kind: string
  account?: string
  /** The last Magpie read failed; never carries Magpie's error text. */
  readFailed?: boolean
}

/** All accounts Magpie reports for one actual model provider. */
export interface MagpieProviderUsage {
  /** Provider prefix used by Magpie model ids, such as `codex` or `claude`. */
  id: string
  name: string
  accounts: MagpieAccountUsage[]
}

/** Usage grouped by provider, not a synthetic provider named Magpie. */
export interface MagpieUsage {
  supported: boolean
  providers?: MagpieProviderUsage[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    trimmed === '' ||
    trimmed.length > 1000 ||
    // eslint-disable-next-line no-control-regex -- reject C0 controls in display text
    /[\u0000-\u001f]/.test(trimmed)
  )
    return undefined
  return trimmed
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function resetTimestamp(
  absolute: unknown,
  seconds: unknown,
  now: number,
): number | undefined {
  const resetsAt = timestamp(absolute)
  if (resetsAt !== undefined) return resetsAt
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? now + seconds * 1000
    : undefined
}

function usedPercent(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
    ? value
    : undefined
}

/** Normalize an OpenAI-compatible Magpie base URL without retaining URL credentials. */
export function normalizeMagpieBaseURL(baseURL: string): string {
  const url = new URL(baseURL)
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      'Magpie baseURL must be an HTTP(S) URL without credentials, query, or fragment',
    )
  }
  let path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/v1')) path = `${path}/v1`
  return `${url.origin}${path}`
}

/** Map a gateway base to its hello endpoint without dropping a reverse-proxy prefix. */
export function magpieHelloURL(baseURL: string): string {
  const url = new URL(normalizeMagpieBaseURL(baseURL))
  const prefix = url.pathname.replace(/\/v1$/, '')
  url.pathname = `${prefix}/api/hello`
  return url.href
}

/** Loopback gateways accept local callers without a key; other hosts require one. */
export function magpieRequiresCredential(baseURL: string): boolean {
  const hostname = new URL(normalizeMagpieBaseURL(baseURL)).hostname
  return !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)
}

function headers(apiKey?: string): Record<string, string> {
  return {
    accept: 'application/json',
    ...attributionHeaders(),
    ...(apiKey === undefined || apiKey === ''
      ? {}
      : { authorization: `Bearer ${apiKey}` }),
  }
}

function timeoutSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal])
}

/** Detect a running loopback Magpie without probing a remote host or sending a key. */
export async function probeMagpie(
  baseURL: string,
  http: HttpFetch = fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    if (magpieRequiresCredential(baseURL)) return false
    const response = await http(magpieHelloURL(baseURL), {
      headers: headers(),
      redirect: 'error',
      signal: timeoutSignal(signal, PROBE_TIMEOUT_MS),
    })
    if (!response.ok) return false
    const body = record(
      await readBoundedJson(response, 'Magpie hello', 64 * 1024),
    )
    return body?.name === 'magpie'
  } catch {
    return false
  }
}

function namedWindowKind(name: string): UsageWindow['kind'] {
  const normalized = name.trim().toLowerCase().replaceAll('_', ' ')
  if (/^(?:5\s*(?:hours?|h)|session)$/i.test(normalized)) return 'session'
  if (/^(?:7\s*(?:days?|d)|weekly|week)$/i.test(normalized)) return 'weekly'
  return 'other'
}

function windowKind(name: string): UsageWindow['kind'] {
  for (const part of name.split('·')) {
    const kind = namedWindowKind(part)
    if (kind !== 'other') return kind
  }
  return 'other'
}

/** Model/pool scope only; provider and account identity belong to the parent rows. */
function windowScope(
  name: string,
  kind: UsageWindow['kind'],
  pool: string | undefined,
): string | undefined {
  const parts = name.split('·').map((part) => part.trim())
  if (kind === 'other') {
    return [
      name,
      pool !== undefined && !parts.includes(pool) ? pool : undefined,
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const qualifiers = parts.filter((part) => namedWindowKind(part) === 'other')
  return (pool ?? qualifiers.join(' · ')) || undefined
}

function pushCredit(
  credits: UsageCredit[],
  credit: UsageCredit | undefined,
): void {
  if (
    credit === undefined ||
    credits.some(
      (entry) => entry.label === credit.label && entry.text === credit.text,
    )
  ) {
    return
  }
  credits.push(credit)
}

function windowCredit(item: Record<string, unknown>): UsageCredit | undefined {
  const label = text(item.name)
  const display = text(item.display)
  const unit = text(item.unit)
  if (
    display !== undefined &&
    (item.text === true ||
      text(item.lane) !== undefined ||
      typeof item.balance === 'number' ||
      item.unlimited === true)
  ) {
    return {
      ...(label === undefined ? {} : { label }),
      text: display,
      kind: 'text',
    }
  }
  if (typeof item.balance === 'number' && Number.isFinite(item.balance)) {
    return {
      ...(label === undefined ? {} : { label }),
      text: `${item.balance}${unit === undefined ? '' : ` ${unit}`}`,
      kind: 'balance',
    }
  }
  if (
    typeof item.amount === 'number' &&
    Number.isFinite(item.amount) &&
    typeof item.limit === 'number' &&
    Number.isFinite(item.limit) &&
    item.limit > 0 &&
    unit !== undefined
  ) {
    return {
      ...(label === undefined ? {} : { label }),
      text: `${item.amount} / ${item.limit} ${unit}`,
      kind: 'text',
    }
  }
  return undefined
}

interface NamedWindowDuration {
  durationMs: number
  /** Numeric periods describe a fixed interval; Month is only a display assumption. */
  fixed: boolean
}

function namedWindowDuration(name: string): NamedWindowDuration | undefined {
  const units: Record<string, number> = {
    minute: 60_000,
    minutes: 60_000,
    min: 60_000,
    mins: 60_000,
    hour: 60 * 60_000,
    hours: 60 * 60_000,
    h: 60 * 60_000,
    hr: 60 * 60_000,
    hrs: 60 * 60_000,
    day: 86_400_000,
    days: 86_400_000,
    d: 86_400_000,
    week: 7 * 86_400_000,
    weeks: 7 * 86_400_000,
  }
  for (const rawPart of name.toLowerCase().split('·')) {
    const part = rawPart.trim()
    if (part === 'month' || part === 'monthly')
      return { durationMs: 30 * 86_400_000, fixed: false }
    const match =
      /^(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|h|days?|d|weeks?)$/.exec(
        part,
      )
    const amount = match?.[1] === undefined ? undefined : Number(match[1])
    const unit = match?.[2] === undefined ? undefined : units[match[2]]
    if (
      amount !== undefined &&
      Number.isFinite(amount) &&
      amount > 0 &&
      unit !== undefined
    ) {
      return { durationMs: amount * unit, fixed: true }
    }
  }
  return undefined
}

interface WorkingAccount extends MagpieAccountUsage {
  order: number
  activity: number
  last: boolean
}

interface WorkingProvider extends Omit<MagpieProviderUsage, 'accounts'> {
  accounts: WorkingAccount[]
  order: number
  activity: number
  last: boolean
}

function publicAccount(account: WorkingAccount): MagpieAccountUsage {
  const { order: _order, activity: _activity, last: _last, ...value } = account
  return value
}

function publicProvider(provider: WorkingProvider): MagpieProviderUsage {
  const {
    order: _order,
    activity: _activity,
    last: _last,
    accounts,
    ...value
  } = provider
  return { ...value, accounts: accounts.map(publicAccount) }
}

/**
 * Read allowance cards through Magpie and group them by their actual provider.
 * Magpie owns vendor credentials and quota caching; this reader receives only a
 * local or remote gateway key. Accounts are ordered by recent gateway service,
 * then retain Magpie's order. The same ordering puts the active provider first.
 * @param apiKey - optional gateway key; required for a non-loopback base URL.
 * @param baseURL - Magpie's OpenAI-compatible base URL, with or without `/v1`.
 * @param http - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @param force - use Magpie's explicit `asked=1` refresh path for a manual action.
 * @returns provider groups with per-account finite percentage windows.
 * @throws HTTP/shape errors without quoting response bodies or gateway keys.
 */
export async function fetchMagpieUsage(
  apiKey: string | undefined,
  baseURL: string,
  http: HttpFetch = fetch,
  signal?: AbortSignal,
  force = false,
): Promise<MagpieUsage> {
  const base = normalizeMagpieBaseURL(baseURL)
  if (magpieRequiresCredential(base) && new URL(base).protocol !== 'https:') {
    throw new Error('Magpie usage requires HTTPS for a non-loopback gateway')
  }
  if (
    magpieRequiresCredential(base) &&
    (apiKey === undefined || apiKey === '')
  ) {
    throw new Error('magpie API key is not configured')
  }
  const response = await http(
    `${base}/magpie/quotas${force ? '?asked=1' : ''}`,
    {
      headers: headers(apiKey),
      redirect: 'error',
      signal: timeoutSignal(signal, QUOTA_TIMEOUT_MS),
    },
  )
  if (signal?.aborted) throw signal.reason
  if (response.status === 404) return { supported: false }
  if (!response.ok) {
    throw new Error(`Magpie usage endpoint returned HTTP ${response.status}`)
  }
  const body = await readBoundedJson(
    response,
    'Magpie usage',
    QUOTA_RESPONSE_LIMIT_BYTES,
  )
  const rows = Array.isArray(body) ? body : record(body)?.data
  if (!Array.isArray(rows))
    throw new Error('Magpie usage response has no quota list')

  const now = Date.now()
  const groups = new Map<string, WorkingProvider>()
  for (const rawCard of rows) {
    const card = record(rawCard)
    if (card === undefined) continue
    const providerId = text(card.provider) ?? 'unknown'
    let group = groups.get(providerId)
    if (group === undefined) {
      group = {
        id: providerId,
        name: text(card.name) ?? providerId,
        accounts: [],
        order: groups.size,
        activity: 0,
        last: false,
      }
      groups.set(providerId, group)
    }
    const kind = text(card.kind) ?? 'subscription'
    const accountLabel = text(card.alias) ?? text(card.user)
    const plan = text(card.plan)
    const identity =
      text(card.user) ?? accountLabel ?? text(card.name) ?? 'allowance'
    const keyBase = [kind, identity, plan].filter(Boolean).join(':')
    let key = keyBase
    let suffix = 1
    // Prefix counting can collide with a plan or identity that already contains
    // the same suffix. Only exact keys count, and the suffix must be free too.
    while (group.accounts.some((account) => account.key === key)) {
      suffix += 1
      key = `${keyBase}:${suffix}`
    }
    const observedAt = timestamp(card.readAt) ?? timestamp(card.asOf)
    const activity = timestamp(card.lastServedAt) ?? 0
    const last = card.last === true
    const readFailed = hasText(card.error) || hasText(card.readError)
    // `asOf` supplies an observation time, not proof of age. The client applies
    // its normal age policy to `observedAt`; only a failed read forces stale.
    const stale = readFailed
    const credits: UsageCredit[] = []
    const balance = text(card.balance)
    if (balance !== undefined)
      pushCredit(credits, { text: balance, kind: 'balance' })
    for (const field of ['balanceSplit', 'balanceParts']) {
      const parts = card[field]
      if (!Array.isArray(parts)) continue
      for (const rawPart of parts) {
        const part = record(rawPart)
        const value = text(part?.text)
        if (value === undefined) continue
        const label = text(part?.label) ?? text(part?.name)
        pushCredit(credits, {
          ...(label === undefined ? {} : { label }),
          text: value,
          kind: 'balance',
        })
      }
    }
    const windows: UsageWindow[] = []
    if (Array.isArray(card.windows)) {
      for (const rawWindow of card.windows) {
        const item = record(rawWindow)
        if (item === undefined) continue
        pushCredit(credits, windowCredit(item))
        if (
          item.unlimited === true ||
          item.text === true ||
          text(item.lane) !== undefined ||
          typeof item.balance === 'number'
        ) {
          continue
        }
        const used = usedPercent(item.used)
        if (used === undefined) continue
        const name = text(item.name) ?? 'Allowance'
        const kind = windowKind(name)
        const scope = windowScope(name, kind, text(item.pool))
        const resetsAt = resetTimestamp(item.resetsAt, item.resetSecs, now)
        const reportedStart = timestamp(item.startsAt)
        const startsAt =
          reportedStart !== undefined &&
          (resetsAt === undefined || reportedStart < resetsAt)
            ? reportedStart
            : undefined
        const namedDuration = namedWindowDuration(name)
        const fixedDuration =
          startsAt === undefined && namedDuration?.fixed === true
            ? namedDuration.durationMs
            : undefined
        const displayStartsAt =
          startsAt === undefined &&
          fixedDuration === undefined &&
          resetsAt !== undefined &&
          namedDuration !== undefined
            ? Math.min(resetsAt - namedDuration.durationMs, now)
            : undefined
        windows.push({
          kind,
          ...(scope === undefined ? {} : { scope }),
          usedPercent: used,
          ...(resetsAt === undefined ? {} : { resetsAt }),
          ...(startsAt === undefined ? {} : { startsAt }),
          ...(fixedDuration === undefined
            ? {}
            : { fixedWindow: true, windowDurationMs: fixedDuration }),
          ...(displayStartsAt === undefined ? {} : { displayStartsAt }),
        })
      }
    }
    group.accounts.push({
      key,
      kind,
      ...(accountLabel === undefined ? {} : { account: accountLabel }),
      supported: true,
      windows,
      ...(credits.length === 0 ? {} : { credits }),
      ...(plan === undefined ? {} : { plan }),
      ...(observedAt === undefined ? {} : { observedAt }),
      ...(stale ? { stale: true } : {}),
      ...(readFailed ? { readFailed: true } : {}),
      order: group.accounts.length,
      activity,
      last,
    })
    group.activity = Math.max(group.activity, activity)
    group.last ||= last
  }

  const providers = [...groups.values()]
  for (const provider of providers) {
    provider.accounts.sort(
      (a, b) =>
        Number(b.last) - Number(a.last) ||
        b.activity - a.activity ||
        a.order - b.order,
    )
  }
  providers.sort(
    (a, b) =>
      Number(b.last) - Number(a.last) ||
      b.activity - a.activity ||
      a.order - b.order,
  )
  return { supported: true, providers: providers.map(publicProvider) }
}
