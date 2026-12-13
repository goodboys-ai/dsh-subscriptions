/** Usage readers for subscriptions whose model adapters are built into DSH. */

import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { ProviderUsage, UsageCredit, UsageWindow } from './common.js'
import { parseProviderJson, readBoundedJson } from './common.js'

type HttpFetch = typeof fetch

const DECIMAL_STRING = /^[+-]?(?:\d+\.?\d*|\.\d+)$/
const KIMI_PROFILE_TIMEOUT_MS = 1500
const MAX_DATE_MS = 8_640_000_000_000_000

function safeTime(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= MAX_DATE_MS
  )
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!DECIMAL_STRING.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function kimiReset(value: Record<string, unknown>): number | undefined {
  for (const key of ['reset_at', 'resetAt', 'reset_time', 'resetTime']) {
    const reset = resetTime(value[key])
    if (reset !== undefined) return reset
  }
  for (const key of ['reset_in', 'resetIn', 'ttl', 'window']) {
    const seconds = numeric(value[key])
    if (seconds === undefined || seconds <= 0) continue
    const milliseconds = seconds * 1000
    if (!safeTime(milliseconds)) continue
    const resetsAt = Date.now() + milliseconds
    if (!safeTime(resetsAt)) continue
    return resetsAt
  }
  return undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function percent(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
    ? value
    : undefined
}

function resetTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

async function getUsage(
  url: string,
  apiKey: string,
  http: HttpFetch,
  signal?: AbortSignal,
  redirect?: RequestRedirect,
): Promise<unknown> {
  const response = await http(url, {
    headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    ...(signal === undefined ? {} : { signal }),
    ...(redirect === undefined ? {} : { redirect }),
  })
  if (!response.ok)
    throw new Error(`Usage endpoint returned HTTP ${response.status}`)
  return parseProviderJson(response, 'external usage')
}

/** Admit short, printable provider text without reflecting the caller's key. */
function displayText(value: unknown, apiKey: string): string | undefined {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value))
    return undefined
  const trimmed = value.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > 120 ||
    (apiKey.length > 0 && trimmed.includes(apiKey))
  )
    return undefined
  return trimmed
}

/** Convert Kimi's fixed-point Extra Usage wallet to the shared credit row. */
function kimiWalletCredit(
  body: Record<string, unknown>,
  apiKey: string,
): UsageCredit | undefined {
  const wallet = record(body.boosterWallet)
  if (
    wallet === undefined ||
    wallet.status === 'STATUS_DISABLED' ||
    wallet.status === 'STATUS_FROZEN'
  )
    return undefined
  const balance = record(wallet.balance)
  if (balance?.type !== 'BOOSTER') return undefined
  const fixed = numeric(balance.amountLeft) ?? numeric(balance.amount)
  if (fixed === undefined) return undefined
  const amount = fixed / 1_000_000
  const rounded = amount > 0 && amount < 0.01 ? '0.01' : amount.toFixed(2)
  const currency = displayText(
    record(wallet.monthlyChargeLimit)?.currency,
    apiKey,
  )
  return {
    label: 'Extra Usage',
    text: `${rounded}${currency === undefined ? '' : ` ${currency}`}`,
    kind: 'balance',
  }
}

/** Enrich valid windows; a failed profile lookup never discards them. */
async function kimiUsageResult(
  body: Record<string, unknown>,
  windows: UsageWindow[],
  apiKey: string,
  http: HttpFetch,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  const membership = record(record(body.user)?.membership)
  let plan = displayText(membership?.level, apiKey) ?? 'Kimi Code'
  signal?.throwIfAborted()
  const profileTimeout = AbortSignal.timeout(KIMI_PROFILE_TIMEOUT_MS)
  const profileSignal =
    signal === undefined
      ? profileTimeout
      : AbortSignal.any([signal, profileTimeout])
  try {
    const raw = await getUsage(
      'https://api.kimi.com/coding/v1/me',
      apiKey,
      http,
      profileSignal,
      'error',
    )
    profileTimeout.throwIfAborted()
    signal?.throwIfAborted()
    const me = record(raw)
    plan = displayText(me?.user_level_name, apiKey) ?? plan
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (
      !profileTimeout.aborted &&
      error instanceof Error &&
      error.name === 'AbortError'
    )
      throw error
    // A local profile timeout, HTTP, transport and redacted JSON failures are
    // optional-metadata failures. Parent cancellation still throws above.
  }
  const credit = kimiWalletCredit(body, apiKey)
  return {
    supported: true,
    windows,
    plan,
    ...(credit === undefined ? {} : { credits: [credit] }),
  }
}

/** Read the three account-wide OpenCode Go windows from its Go gateway. */
export async function fetchOpenCodeGoUsage(
  apiKey: string,
  http: HttpFetch = fetch,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  const body = record(
    await getUsage('https://opencode.ai/zen/go/v1/usage', apiKey, http, signal),
  )
  const usage = record(body?.usage)
  if (usage === undefined)
    throw new Error('OpenCode Go usage response has no usage object')

  const windows: UsageWindow[] = []
  for (const [field, kind, scope] of [
    ['rolling', 'session', undefined],
    ['weekly', 'weekly', undefined],
    ['monthly', 'other', 'Monthly'],
  ] as const) {
    const value = record(usage[field])
    const usedPercent = percent(value?.percent)
    if (usedPercent === undefined) continue
    const resetsAt = resetTime(value?.resetsAt)
    // Monthly has no interval fields. Both key providers' monthly pools
    // read the same display assumption: a 30-day span back from the
    // reset, clamped to now. Only the marker may ride it — pace never.
    const monthlyDisplay =
      field === 'monthly' && resetsAt !== undefined
        ? { displayStartsAt: Math.min(resetsAt - 30 * 86_400_000, Date.now()) }
        : {}
    windows.push({
      kind,
      ...(scope === undefined ? {} : { scope }),
      usedPercent,
      // Go's rolling counter is first-use anchored, not per-request sliding.
      ...(field === 'rolling'
        ? { fixedWindow: true, windowDurationMs: 18_000_000 }
        : field === 'weekly'
          ? { fixedWindow: true, windowDurationMs: 604_800_000 }
          : {}),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...monthlyDisplay,
    })
  }
  if (windows.length === 0)
    throw new Error('OpenCode Go usage response has no valid windows')
  return { supported: true, windows, plan: 'OpenCode Go' }
}

/** Read official CLI count windows and retain compatibility with older ratio pools. */
export async function fetchKimiCodeUsage(
  apiKey: string,
  http: HttpFetch = fetch,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  const body = record(
    await getUsage(
      'https://api.kimi.com/coding/v1/usages',
      apiKey,
      http,
      signal,
      'error',
    ),
  )
  if (body === undefined)
    throw new Error('Kimi Code usage response is not an object')
  const modern: UsageWindow[] = []
  // Only the top-level `usage` object is the summary the official CLI labels
  // "Weekly limit"; an anonymous `limits[]` entry is "Limit #n" there.
  const rows: { raw: unknown; summary: boolean }[] = [
    ...(record(body.usage)
      ? [{ raw: { detail: body.usage }, summary: true }]
      : []),
    ...(Array.isArray(body.limits)
      ? body.limits.map((raw) => ({ raw, summary: false }))
      : []),
  ]
  for (const { raw, summary } of rows) {
    const item = record(raw)
    if (!item) continue
    const detail = record(item.detail) ?? item
    const limit = numeric(detail.limit)
    const used =
      numeric(detail.used) ??
      (limit !== undefined && numeric(detail.remaining) !== undefined
        ? limit - numeric(detail.remaining)!
        : undefined)
    if (limit === undefined || limit <= 0 || used === undefined) continue
    const usedPercent = percent((used / limit) * 100)
    if (usedPercent === undefined) continue
    const window = record(item.window) ?? item
    const duration = numeric(
      window.duration ?? item.duration ?? detail.duration,
    )
    const unit = String(
      window.timeUnit ?? item.timeUnit ?? detail.timeUnit ?? '',
    ).toUpperCase()
    const multiplier = unit.includes('MINUTE')
      ? 60_000
      : unit.includes('HOUR')
        ? 3_600_000
        : unit.includes('DAY')
          ? 86_400_000
          : unit.includes('SECOND')
            ? 1000
            : undefined
    const multiplied =
      duration === undefined || duration <= 0 || multiplier === undefined
        ? undefined
        : duration * multiplier
    const durationMs = safeTime(multiplied) ? multiplied : undefined
    const kind =
      durationMs === 18_000_000
        ? 'session'
        : durationMs === 604_800_000
          ? 'weekly'
          : // No period fields at all: the official CLI labels the top-level
            // summary the weekly limit, so use that kind rather than 'other'.
            durationMs === undefined && unit === ''
            ? 'weekly'
            : 'other'
    const resetsAt = kimiReset(detail)
    const scope = displayText(
      detail.name ?? detail.title ?? item.name ?? item.title,
      apiKey,
    )
    // A vendor-declared span anchors the display marker at
    // min(reset − span, now); pace stays unverified (rolling semantics
    // are not established), so the assumed instant rides displayStartsAt.
    // The top-level summary without a usable period (absent, zero, or no
    // unit) is read as the weekly limit (above), so its marker assumes seven
    // days. The official CLI
    // gives only the label, not a span; the span rests on a live account
    // whose summary reset matched `usages.limit_7d` to within a second.
    // An anonymous `limits[]` entry gets no such assumption. Display only.
    const markerSpan =
      durationMs ?? (summary && kind === 'weekly' ? 604_800_000 : undefined)
    const displayStartTime =
      resetsAt !== undefined && markerSpan !== undefined
        ? Math.min(resetsAt - markerSpan, Date.now())
        : undefined
    const displayStart = safeTime(displayStartTime)
      ? { displayStartsAt: displayStartTime }
      : {}
    modern.push({
      kind,
      usedPercent,
      ...(scope === undefined ? {} : { scope }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(durationMs === undefined ? {} : { windowDurationMs: durationMs }),
      // A whole seven-day bucket reset, not a rolling span, only where the
      // endpoint actually said 7 DAY.
      ...(durationMs === 604_800_000 ? { fixedWindow: true } : {}),
      ...displayStart,
    })
  }
  if (modern.length) return kimiUsageResult(body, modern, apiKey, http, signal)
  const usages = record(body.usages)
  if (usages === undefined)
    throw new Error('Kimi Code usage response has no valid windows')

  const windows: UsageWindow[] = []
  for (const [field, kind, scope] of [
    ['limit_5h', 'session', undefined],
    ['limit_7d', 'weekly', undefined],
    ['limit_month_total', 'other', 'Monthly'],
  ] as const) {
    const value = record(usages[field])
    const ratio = numeric(value?.used_ratio ?? value?.usedRatio)
    if (ratio === undefined || ratio < 0 || ratio > 1) continue
    const resetsAt = resetTime(value?.reset_time ?? value?.resetAt)
    // The monthly total resets on the subscription's cycle, not the
    // calendar month; the display marker assumes ~30 days back. It only
    // moves the marker — pace never rides it.
    const monthlyDisplay =
      field === 'limit_month_total' && resetsAt !== undefined
        ? { displayStartsAt: Math.min(resetsAt - 30 * 86_400_000, Date.now()) }
        : {}
    windows.push({
      kind,
      ...(scope === undefined ? {} : { scope }),
      usedPercent: ratio * 100,
      ...(field === 'limit_7d'
        ? { fixedWindow: true, windowDurationMs: 604_800_000 }
        : {}),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...monthlyDisplay,
    })
  }
  return kimiUsageResult(body, windows, apiKey, http, signal)
}

/**
 * Read Ollama Cloud quota from `GET {base}/balance`. The Cloud has no
 * `limits` object: quota is the included allowance against its remaining
 * balance (`included.allowance_usd`, `included.balance_usd`) over the
 * reported period. A 404 means a self-hosted endpoint without the
 * surface: not an error, the card renders an unsupported note instead.
 */
export async function fetchOllamaUsage(
  apiKey: string,
  baseURL: string,
  http: HttpFetch = fetch,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  const combined =
    signal === undefined
      ? AbortSignal.timeout(15_000)
      : AbortSignal.any([AbortSignal.timeout(15_000), signal])
  const response = await http(`${baseURL.replace(/\/+$/, '')}/balance`, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...attributionHeaders(),
    },
    redirect: 'error',
    signal: combined,
  })
  if (signal?.aborted) throw signal.reason
  if (response.status === 404) return { supported: false }
  if (!response.ok)
    throw new Error(`Usage endpoint returned HTTP ${response.status}`)
  const body = record(await readBoundedJson(response, 'usage', 1 * 1024 * 1024))
  const included = record(body?.included)
  const allowance = numeric(included?.allowance_usd)
  const balance = numeric(included?.balance_usd)
  if (
    included === undefined ||
    allowance === undefined ||
    allowance <= 0 ||
    balance === undefined
  ) {
    throw new Error('Ollama balance response has no usable included allowance')
  }
  const period = record(included.period)
  const resetsAt = period === undefined ? undefined : resetTime(period.until)
  const startsAt = period === undefined ? undefined : resetTime(period.from)
  return {
    supported: true,
    windows: [
      {
        kind: 'other',
        scope: 'Credits',
        // An overdrawn balance stays visible instead of dropping the window.
        usedPercent: ((allowance - balance) / allowance) * 100,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(startsAt === undefined ? {} : { startsAt }),
      },
    ],
    plan: 'Ollama Cloud',
  }
}
