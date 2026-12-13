import type {
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  ModelSelection,
  SubscriptionUsageBadgeInjected,
} from './SubscriptionUsageBadge.js'
import { SubscriptionUsageBadge } from './SubscriptionUsageBadge.js'

type TurnNode = {
  kind: string
  anchorSeq: number
  data: unknown
}
type ChatView = { nodes: { values: () => readonly TurnNode[] } }

/**
 * Use the last route in the highest-sequence completed turn-tail. Chat omits
 * routes when any attempt lacks attribution; never fall back to older evidence.
 */
export function latestSubagentSubscriptionModel(
  chat: unknown,
): ModelSelection | undefined {
  if (typeof chat !== 'object' || chat === null || !('nodes' in chat))
    return undefined
  const nodes = (chat as ChatView).nodes
  if (!nodes || typeof nodes.values !== 'function') return undefined
  let latest: TurnNode | undefined
  for (const node of nodes.values()) {
    if (
      node.kind === 'turn-tail' &&
      (!latest || node.anchorSeq > latest.anchorSeq)
    )
      latest = node
  }
  if (
    !latest ||
    typeof latest.data !== 'object' ||
    latest.data === null ||
    !('tokenUsage' in latest.data)
  )
    return undefined
  const usage = latest.data.tokenUsage
  if (
    typeof usage !== 'object' ||
    usage === null ||
    !('routes' in usage) ||
    !Array.isArray(usage.routes)
  )
    return undefined
  const routes = usage.routes as unknown[]
  const route = routes.at(-1)
  if (
    !route ||
    typeof route !== 'object' ||
    !('provider' in route) ||
    !('model' in route) ||
    typeof route.provider !== 'string' ||
    route.provider.length === 0 ||
    typeof route.model !== 'string' ||
    route.model.length === 0
  )
    return undefined
  return { provider: route.provider, model: route.model }
}

type HeaderProps = PropsRuntime<'conversation.session.header.utilities'> &
  Partial<Pick<SubscriptionUsageBadgeInjected, 'rpc'>> &
  Partial<PropsLocale<'settings.subscriptions'>>

/** Only addressed or listed subagents subscribe to chat, one-shot or continuable. */
export function SubagentSubscriptionUsageBadge(props: HeaderProps) {
  const { sessionId, useSession, useSessions } = props
  const addressedChild = useSession(
    (snapshot: { subagent: unknown }) => snapshot.subagent != null,
  )
  const listedChild = useSessions(
    (state: { byId: Record<string, { origin?: string }> }) =>
      state.byId[sessionId]?.origin === 'subagent',
  )
  if (!addressedChild && !listedChild) return null
  return <SubagentUsage {...props} />
}

function SubagentUsage({ useConversation, rpc, t }: HeaderProps) {
  // A primitive selection lets the host skip unrelated streaming updates.
  const key = useConversation((state: { views: unknown }) => {
    const chat = (
      state.views as unknown as { get: (target: string) => unknown }
    ).get('chat')
    const model = latestSubagentSubscriptionModel(chat)
    return model === undefined ? undefined : JSON.stringify(model)
  })
  const selectedModel =
    key === undefined ? undefined : (JSON.parse(key) as ModelSelection)
  return (
    <SubscriptionUsageBadge
      {...(rpc === undefined ? {} : { rpc })}
      selectedModel={selectedModel}
      {...(t === undefined ? {} : { t })}
      headerPlacement
    />
  )
}
