import test from 'node:test'
import assert from 'node:assert/strict'
import { Component, nodes, settle, text } from './component-harness.js'
import type { Node } from './component-harness.js'
import { SubscriptionsSection } from '../src/client/SubscriptionsSection.js'
import type { SubscriptionsSectionProps } from '../src/client/SubscriptionsSection.js'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'

function installWindow(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    'localStorage',
  )
  const storage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  const fake = {
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: fake,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  })
  return () => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
    if (previousStorage)
      Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
}

interface StatusReply {
  ok: boolean
  value?: { providers: unknown }
  error?: { message: string }
}

function providerStatus(account?: string) {
  const providers: Record<string, unknown> = {}
  for (const id of ['codex', 'claude', 'grok', 'copilot', 'antigravity']) {
    providers[id] = {
      busy: false,
      accounts:
        account !== undefined && id === 'codex'
          ? [{ key: 'acct', account, isDefault: true }]
          : [],
    }
  }
  return providers
}

function fixture(initial: () => Promise<StatusReply>) {
  let handler = initial
  const state = { usageCalls: 0 }
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      if (endpoint === 'subscriptions-auth.status') return handler()
      if (endpoint === 'subscriptions-auth.usage') {
        state.usageCalls += 1
        return { ok: true, value: { supported: true, windows: [] } }
      }
      return { ok: true, value: {} }
    },
  } as ConnectionHandle['rpc']
  return {
    rpc,
    state,
    setStatus(next: () => Promise<StatusReply>) {
      handler = next
    },
  }
}

async function mount(rpc: ConnectionHandle['rpc']): Promise<Component> {
  const component = new Component(
    () => SubscriptionsSection({ rpc } as SubscriptionsSectionProps) as Node,
  )
  component.render()
  await settle(component)
  return component
}

function disabledStates(component: Component): unknown[] {
  return nodes(component.tree)
    .filter((node) => node.type === 'fieldset' && 'aria-busy' in node.props)
    .map((node) => node.props.disabled)
}

function pending(): {
  reply: Promise<StatusReply>
  release: (reply: StatusReply) => void
} {
  let release!: (reply: StatusReply) => void
  const reply = new Promise<StatusReply>((resolve) => {
    release = resolve
  })
  return { reply, release }
}

test('status success gates account actions and connection-local previews', async () => {
  const uninstall = installWindow()
  try {
    const first = pending()
    const host = fixture(() => first.reply)
    const initial = await mount(host.rpc)
    assert.ok(disabledStates(initial).every(Boolean))
    assert.equal(host.state.usageCalls, 0)

    first.release({
      ok: true,
      value: { providers: providerStatus('first@example.test') },
    })
    await settle(initial)
    assert.ok(disabledStates(initial).every((disabled) => disabled === false))
    assert.equal(host.state.usageCalls, 1)
    assert.match(text(initial.tree), /first@example\.test/)
    initial.unmount()

    // A pending reopen may show the old account, but never unlocks or reads usage.
    const reopen = pending()
    host.setStatus(() => reopen.reply)
    host.state.usageCalls = 0
    const reopened = await mount(host.rpc)
    assert.match(text(reopened.tree), /first@example\.test/)
    assert.ok(disabledStates(reopened).every(Boolean))
    assert.equal(host.state.usageCalls, 0)

    // A different RPC identity cannot borrow that preview or its usage reads.
    const otherPending = pending()
    const other = fixture(() => otherPending.reply)
    const otherComponent = await mount(other.rpc)
    assert.doesNotMatch(text(otherComponent.tree), /first@example\.test/)
    assert.ok(disabledStates(otherComponent).every(Boolean))
    assert.equal(other.state.usageCalls, 0)
    otherPending.release({
      ok: true,
      value: { providers: providerStatus('other@example.test') },
    })
    await settle(otherComponent)
    assert.match(text(otherComponent.tree), /other@example\.test/)
    assert.ok(
      disabledStates(otherComponent).every((disabled) => disabled === false),
    )
    assert.equal(other.state.usageCalls, 1)
    otherComponent.unmount()

    // The original connection succeeds independently and gets its own fresh usage.
    reopen.release({
      ok: true,
      value: { providers: providerStatus('updated@example.test') },
    })
    await settle(reopened)
    assert.match(text(reopened.tree), /updated@example\.test/)
    assert.ok(disabledStates(reopened).every((disabled) => disabled === false))
    assert.equal(host.state.usageCalls, 1)
    reopened.unmount()

    // A failed reopen drops the preview and leaves every action disabled.
    host.setStatus(async () => ({
      ok: false,
      error: { message: 'Status unavailable' },
    }))
    host.state.usageCalls = 0
    const failed = await mount(host.rpc)
    assert.doesNotMatch(text(failed.tree), /updated@example\.test/)
    assert.ok(disabledStates(failed).every(Boolean))
    assert.equal(host.state.usageCalls, 0)
    failed.unmount()
  } finally {
    uninstall()
  }
})
