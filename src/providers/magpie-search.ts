/** Magpie-routed web search behind DSH's native web_search provider seam. */

import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@deepseek-ai/dsh-web'
import { hostFetch } from '../http.js'
import {
  magpieRequiresCredential,
  normalizeMagpieBaseURL,
} from './magpie-usage.js'

export const MAGPIE_SEARCH_PROVIDER_ID = 'magpie'
export const MAGPIE_SEARCH_TIMEOUT_MS = 45_000
export const MAGPIE_SEARCH_MAX_BYTES = 4 * 1024 * 1024
export const MAGPIE_SEARCH_MAX_RESULTS = 20

const MCP_METHOD = 'tools/call'
const MCP_TOOL = 'web_search'

export interface MagpieWebSearchOptions {
  /** Resolve the gateway key per call. Loopback gateways may return undefined. */
  apiKey: () => Promise<string | undefined>
  /** Magpie's OpenAI-compatible base URL, read per call for live config changes. */
  baseURL: string | (() => string)
  fetchFn?: typeof fetch
  requestTimeoutMs?: number
}

function baseURLOf(options: MagpieWebSearchOptions): string {
  return typeof options.baseURL === 'function'
    ? options.baseURL()
    : options.baseURL
}

function normalizedSearchBase(options: MagpieWebSearchOptions): string {
  const base = normalizeMagpieBaseURL(baseURLOf(options))
  if (magpieRequiresCredential(base) && new URL(base).protocol !== 'https:') {
    throw new WebError(
      'Magpie web search requires HTTPS for a non-loopback gateway',
      'MAGPIE_INSECURE_GATEWAY',
    )
  }
  return base
}

/** Map a `/v1` gateway base to its web-search MCP endpoint, preserving any proxy prefix. */
export function magpieWebSearchURL(baseURL: string): string {
  const url = new URL(normalizeMagpieBaseURL(baseURL))
  const prefix = url.pathname.replace(/\/v1$/, '')
  url.pathname = `${prefix}/mcp/magpie/web-search`
  return url.href
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function httpURL(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    return url.href
  } catch {
    return undefined
  }
}

function title(value: string): string | undefined {
  const text = value.trim()
  // eslint-disable-next-line no-control-regex -- provider text must not carry C0 controls into citations
  if (text === '' || text.length > 1000 || /[\u0000-\u001f]/.test(text))
    return undefined
  return text
}

/**
 * Extract citations from Magpie's numbered text results. The full text stays in
 * `content`, so an unfamiliar result layout degrades to fewer citations rather
 * than discarding the search answer.
 */
function sourcesOf(content: string): WebSearchSource[] {
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const markdown = /^\s*\d+[.)]\s+\[([^\]]+)]\((https?:\/\/.*)\)\s*$/.exec(
      line,
    )
    const plain = /^\s*\d+[.)]\s+(.+?)\s+[—–-]\s+(https?:\/\/\S+)\s*$/.exec(
      line,
    )
    const rawTitle = markdown?.[1] ?? plain?.[1]
    const matchedURL = markdown?.[2] ?? plain?.[2]
    if (rawTitle === undefined || matchedURL === undefined) continue
    // Numbered plain-text results commonly end the URL with sentence punctuation.
    const rawURL =
      markdown === null ? matchedURL.replace(/[.,;]+$/, '') : matchedURL
    const url = httpURL(rawURL)
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const sourceTitle = title(rawTitle)
    sources.push({
      url,
      ...(sourceTitle === undefined ? {} : { title: sourceTitle }),
    })
  }
  return sources
}

/** Normalize one JSON-RPC MCP reply without copying upstream error text into diagnostics. */
export function normalizeMagpieSearchResponse(value: unknown): WebSearchResult {
  const envelope = record(value)
  if (
    envelope?.jsonrpc !== '2.0' ||
    envelope.id !== 1 ||
    envelope.error !== undefined
  ) {
    throw new WebError(
      'Magpie web search returned a JSON-RPC error or invalid envelope',
      'MAGPIE_SEARCH_RESPONSE',
    )
  }
  const result = record(envelope.result)
  if (result?.isError === true) {
    throw new WebError(
      'Magpie could not complete the web search',
      'MAGPIE_SEARCH_UPSTREAM',
    )
  }
  if (!Array.isArray(result?.content)) {
    throw new WebError(
      'Magpie web search returned no MCP content array',
      'MAGPIE_SEARCH_RESPONSE',
    )
  }
  const texts = result.content.flatMap((item) => {
    const entry = record(item)
    return entry?.type === 'text' && typeof entry.text === 'string'
      ? [entry.text]
      : []
  })
  if (result.content.length > 0 && texts.length === 0) {
    throw new WebError(
      'Magpie web search returned no readable text content',
      'MAGPIE_SEARCH_RESPONSE',
    )
  }
  const content = texts.join('\n\n')
  return {
    ...(content === '' ? {} : { content }),
    sources: sourcesOf(content),
    truncated: false,
  }
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    /* best effort */
  }
}

function searchInterrupted(
  caller: AbortSignal | undefined,
  combined: AbortSignal,
): WebError {
  return caller?.aborted === true
    ? new WebError('Magpie web search was cancelled', 'MAGPIE_SEARCH_CANCELLED')
    : combined.aborted
      ? new WebError('Magpie web search timed out', 'MAGPIE_SEARCH_TIMEOUT')
      : new WebError(
          'Magpie web search was interrupted',
          'MAGPIE_SEARCH_TRANSPORT',
        )
}

async function resolveApiKey(
  options: MagpieWebSearchOptions,
  combined: AbortSignal,
  caller: AbortSignal | undefined,
): Promise<string | undefined> {
  if (combined.aborted) throw searchInterrupted(caller, combined)
  let onAbort: (() => void) | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(combined.reason)
    combined.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const key = await Promise.race([options.apiKey(), interrupted])
    // eslint-disable-next-line no-control-regex -- credentials must not become malformed headers or leak through header errors
    if (key !== undefined && /[\u0000-\u001f\u007f]/.test(key)) {
      throw new WebError(
        'Magpie gateway credential contains control characters',
        'MAGPIE_AUTH_REQUIRED',
      )
    }
    return key
  } catch (cause) {
    if (combined.aborted) throw searchInterrupted(caller, combined)
    if (cause instanceof WebError) throw cause
    // Credential-store and header errors can quote the secret; do not chain them.
    throw new WebError(
      'Magpie gateway credential could not be resolved',
      'MAGPIE_AUTH_REQUIRED',
    )
  } finally {
    if (onAbort !== undefined) combined.removeEventListener('abort', onAbort)
  }
}

async function readBoundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAGPIE_SEARCH_MAX_BYTES) {
    await discard(response)
    throw new Error('Magpie response is too large')
  }
  if (response.body === null) throw new Error('Magpie response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAGPIE_SEARCH_MAX_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Magpie response is too large')
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* best effort */
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    // JSON parse errors quote the response; never attach that error as a cause.
    throw new WebError(
      'Magpie web search returned invalid JSON',
      'MAGPIE_SEARCH_RESPONSE',
    )
  }
}

function parseMcpPayload(response: Response, text: string): unknown {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.includes('text/event-stream')) return parseJson(text)
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (data === '' || data === '[DONE]') continue
    const payload = parseJson(data)
    if (record(payload)?.id === 1) return payload
  }
  throw new WebError(
    'Magpie web search returned no matching MCP response',
    'MAGPIE_SEARCH_RESPONSE',
  )
}

/** Search provider that delegates routing and upstream credentials to Magpie. */
export class MagpieWebSearchProvider implements WebSearchProvider {
  readonly id = MAGPIE_SEARCH_PROVIDER_ID
  readonly title = 'Magpie'
  readonly description = {
    en: 'Uses Magpie’s configured search route and upstream accounts. Requires a running Magpie gateway; remote gateways also require a key with web-search MCP access.',
  }

  constructor(private readonly options: MagpieWebSearchOptions) {}

  available(): boolean {
    try {
      normalizedSearchBase(this.options)
      return true
    } catch {
      return false
    }
  }

  async ready(): Promise<boolean> {
    try {
      const base = normalizedSearchBase(this.options)
      if (!magpieRequiresCredential(base)) return this.available()
      const key = await this.options.apiKey()
      return key !== undefined && key !== ''
    } catch {
      return false
    }
  }

  async search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResult> {
    const timeout = AbortSignal.timeout(
      this.options.requestTimeoutMs ?? MAGPIE_SEARCH_TIMEOUT_MS,
    )
    const combined =
      signal === undefined ? timeout : AbortSignal.any([timeout, signal])
    const base = normalizedSearchBase(this.options)
    const apiKey = await resolveApiKey(this.options, combined, signal)
    if (
      magpieRequiresCredential(base) &&
      (apiKey === undefined || apiKey === '')
    ) {
      throw new WebError(
        'Magpie web search requires MAGPIE_GATEWAY_KEY or the configured credential reference',
        'MAGPIE_AUTH_REQUIRED',
      )
    }
    const count =
      request.maxResults === undefined || !Number.isFinite(request.maxResults)
        ? undefined
        : Math.max(
            1,
            Math.min(MAGPIE_SEARCH_MAX_RESULTS, Math.floor(request.maxResults)),
          )
    let response: Response
    try {
      response = await (this.options.fetchFn ?? hostFetch)(
        magpieWebSearchURL(base),
        {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            ...attributionHeaders(),
            ...(apiKey === undefined || apiKey === ''
              ? {}
              : { authorization: `Bearer ${apiKey}` }),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: MCP_METHOD,
            params: {
              name: MCP_TOOL,
              arguments: {
                query: request.query,
                ...(count === undefined ? {} : { count }),
              },
            },
          }),
          redirect: 'error',
          signal: combined,
        },
      )
    } catch {
      if (combined.aborted) throw searchInterrupted(signal, combined)
      // Fetch header errors can echo credentials; never chain the original error.
      throw new WebError(
        'Magpie web search could not reach the gateway',
        'MAGPIE_SEARCH_TRANSPORT',
      )
    }
    if (!response.ok) {
      await discard(response)
      if (response.status === 401 || response.status === 403) {
        throw new WebError(
          'Magpie rejected the gateway key or its web-search MCP permission',
          'MAGPIE_AUTH_REQUIRED',
        )
      }
      if (response.status === 404) {
        throw new WebError(
          'This Magpie gateway does not expose the web-search MCP endpoint',
          'MAGPIE_SEARCH_UNSUPPORTED',
        )
      }
      if (response.status === 429) {
        throw new WebError(
          'Magpie web search was rate-limited; retry later',
          'MAGPIE_SEARCH_RATE_LIMIT',
        )
      }
      throw new WebError(
        `Magpie web search returned HTTP ${response.status}`,
        'MAGPIE_SEARCH_UPSTREAM',
      )
    }
    let payload: unknown
    try {
      payload = parseMcpPayload(response, await readBoundedText(response))
    } catch (cause) {
      if (combined.aborted) throw searchInterrupted(signal, combined)
      if (cause instanceof WebError) throw cause
      // Stream and bounded-read failures can carry provider-controlled excerpts.
      throw new WebError(
        'Magpie web search returned an unreadable response',
        'MAGPIE_SEARCH_RESPONSE',
      )
    }
    return normalizeMagpieSearchResponse(payload)
  }
}
