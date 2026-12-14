import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { ProviderUsage } from '../providers/common.js'

type Rpc = ConnectionHandle['rpc']
type Store = {
  values: Map<string, ProviderUsage>
  versions: Map<string, number>
  listeners: Set<() => void>
}

/** Connection-local, memory-only usage snapshots shared by every view. */
const stores = new WeakMap<Rpc, Store>()

function storeFor(rpc: Rpc): Store {
  let store = stores.get(rpc)
  if (store === undefined) {
    store = {
      values: new Map(),
      versions: new Map(),
      listeners: new Set(),
    }
    stores.set(rpc, store)
  }
  return store
}

export function readUsageCache(
  rpc: Rpc,
  key: string,
): ProviderUsage | undefined {
  return storeFor(rpc).values.get(key)
}

/** Monotonic per-key write counter; a newer success can clear an older failure. */
export function readUsageCacheVersion(rpc: Rpc, key: string): number {
  return storeFor(rpc).versions.get(key) ?? 0
}

export function subscribeUsage(rpc: Rpc, notify: () => void): () => void {
  const store = storeFor(rpc)
  store.listeners.add(notify)
  return () => store.listeners.delete(notify)
}

function update(rpc: Rpc, entries: readonly [string, ProviderUsage][]): void {
  const store = storeFor(rpc)
  for (const [key, usage] of entries) {
    store.values.set(key, usage)
    store.versions.set(key, (store.versions.get(key) ?? 0) + 1)
  }
  for (const listener of [...store.listeners]) listener()
}

export function writeUsageCache(
  rpc: Rpc,
  key: string,
  usage: ProviderUsage,
): void {
  update(rpc, [[key, usage]])
}

export function failUsage(rpc: Rpc, key: string): void {
  const previous = readUsageCache(rpc, key)
  if (previous === undefined) return
  writeUsageCache(rpc, key, {
    ...previous,
    stale: true,
    refreshFailed: true,
  })
}

const externalKeys: Record<string, [provider: string, account: string]> = {
  'opencode-go': ['opencode-go', 'opencode-go'],
  'kimi-code': ['kimi-coding', 'kimi-code'],
  minimax: ['minimax', 'minimax'],
  'minimax-cn': ['minimax-cn', 'minimax-cn'],
  'ollama-cloud': ['ollama-cloud', 'ollama-cloud'],
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Publish successful usage RPCs once, including every account in one Magpie reply. */
export function cacheUsageResponse(
  rpc: Rpc,
  endpoint: string,
  payload: unknown,
  value: unknown,
): void {
  if (!object(payload) || !object(value)) return
  const receivedAt = Date.now()
  if (endpoint === 'usage') {
    if (
      typeof payload.provider !== 'string' ||
      typeof payload.account !== 'string' ||
      typeof value.supported !== 'boolean'
    )
      return
    const usage = value as unknown as ProviderUsage
    update(rpc, [
      [
        `${payload.provider}:${payload.account}`,
        { ...usage, observedAt: usage.observedAt ?? receivedAt },
      ],
    ])
    return
  }
  if (endpoint !== 'externalUsage' || typeof payload.source !== 'string') return
  if (payload.source === 'magpie') {
    if (!Array.isArray(value.providers)) return
    const entries: [string, ProviderUsage][] = []
    for (const provider of value.providers) {
      if (
        !object(provider) ||
        typeof provider.id !== 'string' ||
        !Array.isArray(provider.accounts)
      )
        continue
      for (const account of provider.accounts) {
        if (!object(account) || typeof account.key !== 'string') continue
        const usage = account as unknown as ProviderUsage
        entries.push([
          `magpie-${encodeURIComponent(provider.id)}:${account.key}`,
          { ...usage, observedAt: usage.observedAt ?? receivedAt },
        ])
      }
    }
    update(rpc, entries)
    return
  }
  const external = externalKeys[payload.source]
  if (external === undefined || typeof value.supported !== 'boolean') return
  const usage = value as unknown as ProviderUsage
  update(rpc, [
    [
      `${external[0]}:${external[1]}`,
      { ...usage, observedAt: usage.observedAt ?? receivedAt },
    ],
  ])
}
