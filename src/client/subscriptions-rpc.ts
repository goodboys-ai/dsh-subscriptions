import type {
  ConnectionHandle,
  RpcResult,
} from '@deepseek-ai/dsh-api-remotes/client'
import { cacheUsageResponse } from './usage-cache.js'

/**
 * The node half mounts every endpoint as an exact POST route on the shared
 * `/api` channel (`/api/subscriptions-auth.<endpoint>`), so the browser
 * reaches it through the `/api` channel with a prefixed endpoint name.
 * A dedicated channel is no longer used: since dsh 0.1.5 `rpc.handle`
 * cannot register one from a plugin (see `src/auth/rpc.ts`).
 */
const SUBSCRIPTIONS_AUTH_CHANNEL = '/api'
const SUBSCRIPTIONS_AUTH_PREFIX = 'subscriptions-auth.'

/** Business error returned by a `subscriptions-auth` endpoint (error branch message). */
export class SubscriptionsAuthError extends Error {}

/** Human text of an action failure, SubscriptionsAuthError or not. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Call one `subscriptions-auth` endpoint and unwrap the business result.
 * Shared by the settings section, the composer Speed toggle, the usage
 * badge, and the image/video toolviews.
 * @param rpc - Connection RPC caller.
 * @param endpoint - endpoint name (`status`, `usage`, `image`, ...).
 * @param payload - endpoint-owned request payload.
 * @returns the success value, cast by the caller to the endpoint's shape.
 */
export async function callSubscriptionsAuth<T>(
  rpc: ConnectionHandle['rpc'],
  endpoint: string,
  payload: unknown,
): Promise<T> {
  let result: RpcResult<unknown>
  try {
    result = await rpc.call(
      SUBSCRIPTIONS_AUTH_CHANNEL,
      `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`,
      payload,
    )
  } catch (error) {
    // The transport rejected rather than answering; surface the same way.
    throw new SubscriptionsAuthError(
      error instanceof Error ? error.message : String(error),
    )
  }
  if (!result.ok) throw new SubscriptionsAuthError(result.error.message)
  cacheUsageResponse(rpc, endpoint, payload, result.value)
  return result.value as T
}
