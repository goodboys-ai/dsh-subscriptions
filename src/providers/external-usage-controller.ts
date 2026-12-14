import { fetchMiniMaxUsage } from './minimax-usage.js'
import {
  DEFAULT_MAGPIE_API_KEY_REF,
  DEFAULT_MAGPIE_BASE_URL,
  fetchMagpieUsage,
  probeMagpie,
} from './magpie-usage.js'
import type { MagpieUsage } from './magpie-usage.js'
import {
  fetchKimiCodeUsage,
  fetchOllamaUsage,
  fetchOpenCodeGoUsage,
} from './external-usage.js'
import {
  DEFAULT_OLLAMA_API_KEY_REF,
  DEFAULT_OLLAMA_BASE_URL,
} from './ollama.js'
import type { ProviderUsage } from './common.js'
import { BADGE_FORCE_MIN_INTERVAL_MS } from '../usage/refresh-policy.js'

/** Usage-only sources whose model routes are supplied by the DSH base install. */
export type ExternalUsageSource =
  | 'opencode-go'
  | 'kimi-code'
  | 'minimax'
  | 'minimax-cn'
  | 'ollama-cloud'
  | 'magpie'

export const EXTERNAL_USAGE_SOURCES: readonly ExternalUsageSource[] = [
  'opencode-go',
  'kimi-code',
  'minimax',
  'minimax-cn',
  'ollama-cloud',
  'magpie',
]

export interface ExternalUsageStatus {
  configured: boolean
}

export type ExternalUsageResult = ProviderUsage | MagpieUsage

type ResolveCredential = (
  name: string,
) => Promise<{ value: string } | undefined>

/**
 * A setting the controller reads per call. The function form keeps endpoint
 * references and base URLs live: a Settings card or profile can change them
 * after the controller was constructed.
 */
type LiveValue = string | (() => string)

function valueOf(value: LiveValue): string {
  return typeof value === 'function' ? value() : value
}

const DEFAULT_REFS: Record<ExternalUsageSource, string> = {
  'opencode-go': 'OPENCODE_GO_API_KEY',
  'kimi-code': 'KIMI_CODING_API_KEY',
  minimax: 'MINIMAX_API_KEY',
  'minimax-cn': 'MINIMAX_CN_API_KEY',
  'ollama-cloud': DEFAULT_OLLAMA_API_KEY_REF,
  magpie: DEFAULT_MAGPIE_API_KEY_REF,
}

const MAGPIE_PROBE_TTL_MS = 30_000

export class ExternalUsageController {
  /** Shared across tabs: only one explicit Magpie refresh per minute. */
  private readonly lastExplicitForceAt = new Map<ExternalUsageSource, number>()
  private readonly refs: Record<ExternalUsageSource, LiveValue>
  private readonly ollamaBaseURL: LiveValue
  private readonly magpieBaseURL: LiveValue
  private magpieProbe?: { base: string; at: number; result: boolean }
  private magpieProbePromise: Promise<boolean> | undefined

  constructor(
    private readonly resolveCredential: ResolveCredential,
    private readonly http: typeof fetch = fetch,
    refs: Partial<Record<ExternalUsageSource, LiveValue>> = {},
    ollamaBaseURL: LiveValue = DEFAULT_OLLAMA_BASE_URL,
    magpieBaseURL: LiveValue = DEFAULT_MAGPIE_BASE_URL,
  ) {
    this.refs = { ...DEFAULT_REFS, ...refs }
    this.ollamaBaseURL = ollamaBaseURL
    this.magpieBaseURL = magpieBaseURL
  }

  /** Cache and coalesce loopback probes so frequent status reads do not repeat them. */
  private probeMagpieConfigured(base: string): Promise<boolean> {
    if (
      this.magpieProbe?.base === base &&
      Date.now() - this.magpieProbe.at < MAGPIE_PROBE_TTL_MS
    ) {
      return Promise.resolve(this.magpieProbe.result)
    }
    if (this.magpieProbePromise !== undefined) return this.magpieProbePromise
    this.magpieProbePromise = probeMagpie(base, this.http)
      .then((result) => {
        this.magpieProbe = { base, at: Date.now(), result }
        return result
      })
      .finally(() => {
        this.magpieProbePromise = undefined
      })
    return this.magpieProbePromise
  }

  async status(): Promise<Record<ExternalUsageSource, ExternalUsageStatus>> {
    const values = await Promise.all(
      EXTERNAL_USAGE_SOURCES.map(async (source) => {
        const value = await this.resolveCredential(valueOf(this.refs[source]))
        const configured =
          typeof value?.value === 'string' && value.value.length > 0
        if (source === 'magpie' && !configured) {
          return this.probeMagpieConfigured(valueOf(this.magpieBaseURL))
        }
        return configured
      }),
    )
    return Object.fromEntries(
      EXTERNAL_USAGE_SOURCES.map((source, i) => [
        source,
        { configured: values[i] ?? false },
      ]),
    ) as Record<ExternalUsageSource, ExternalUsageStatus>
  }

  async usage(
    source: 'magpie',
    signal?: AbortSignal,
    force?: boolean,
  ): Promise<MagpieUsage>
  async usage(
    source: Exclude<ExternalUsageSource, 'magpie'>,
    signal?: AbortSignal,
    force?: boolean,
  ): Promise<ProviderUsage>
  async usage(
    source: ExternalUsageSource,
    signal?: AbortSignal,
    force?: boolean,
  ): Promise<ExternalUsageResult>
  async usage(
    source: ExternalUsageSource,
    signal?: AbortSignal,
    force?: boolean,
  ): Promise<ExternalUsageResult> {
    // Snapshot the endpoint facts before the first await: a save that
    // switches the ref or host mid-flight must not send the old
    // reference's key to the new host.
    const ref = valueOf(this.refs[source])
    const ollamaBase = valueOf(this.ollamaBaseURL)
    const magpieBase = valueOf(this.magpieBaseURL)
    const now = Date.now()
    const lastForce = this.lastExplicitForceAt.get(source)
    const explicitForce =
      force === true &&
      (lastForce === undefined ||
        now - lastForce >= BADGE_FORCE_MIN_INTERVAL_MS)
    if (explicitForce) this.lastExplicitForceAt.set(source, now)
    const credential = await this.resolveCredential(ref)
    if (source === 'magpie') {
      return fetchMagpieUsage(
        credential?.value,
        magpieBase,
        this.http,
        signal,
        explicitForce,
      )
    }
    if (credential?.value === undefined || credential.value.length === 0) {
      throw new Error(`${source} API key is not configured`)
    }
    if (source === 'minimax' || source === 'minimax-cn')
      return fetchMiniMaxUsage(
        credential.value,
        source === 'minimax-cn' ? 'cn' : 'global',
        this.http,
        signal,
      )
    if (source === 'ollama-cloud')
      return fetchOllamaUsage(credential.value, ollamaBase, this.http, signal)
    return source === 'opencode-go'
      ? fetchOpenCodeGoUsage(credential.value, this.http, signal)
      : fetchKimiCodeUsage(credential.value, this.http, signal)
  }
}
