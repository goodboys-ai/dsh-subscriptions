import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { Component, nodes, settle, text } from './component-harness.js'
import type { Node } from './component-harness.js'
import { SubscriptionsSection } from '../src/client/SubscriptionsSection.js'
import type { SubscriptionsSectionProps } from '../src/client/SubscriptionsSection.js'
import { ResetCreditsDisclosure } from '../src/client/reset-credits-view.js'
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

function providerStatus(account?: string, busyOther = false) {
  const providers: Record<string, unknown> = {}
  for (const id of ['codex', 'claude', 'grok', 'copilot', 'antigravity']) {
    providers[id] = {
      busy: id === 'claude' ? busyOther : false,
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
  let prepareHandler = async () => ({
    ok: true,
    value: {
      ticket: 'ticket',
      expiresAt: Date.now() + 60_000,
      creditExpiresAt: Date.now() + 3_600_000,
      planGroup: 'plusBusiness',
      basis: 'weekly',
      weeklyUsedPercent: 92,
    },
  })
  const state = { usageCalls: 0, prepareCalls: 0, consumeCalls: 0 }
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      if (endpoint === 'subscriptions-auth.status') return handler()
      if (endpoint === 'subscriptions-auth.prepareReset') {
        state.prepareCalls += 1
        return prepareHandler()
      }
      if (endpoint === 'subscriptions-auth.consumeReset') {
        state.consumeCalls += 1
        return { ok: true, value: { ok: true, outcome: 'reset' } }
      }
      if (endpoint === 'subscriptions-auth.usage') {
        state.usageCalls += 1
        return {
          ok: true,
          value: {
            supported: true,
            plan: 'plus',
            windows: [
              {
                kind: 'weekly',
                usedPercent: 92,
                resetsAt: Date.now() + 120_000,
              },
            ],
            resetCredits: [{ id: 'credit', expiresAt: Date.now() + 3_600_000 }],
          },
        }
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
    setPrepare(next: typeof prepareHandler) {
      prepareHandler = next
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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => {
    resolve = next
  })
  return { promise, resolve }
}

function button(component: Component, label: string): Node | undefined {
  return nodes(component.tree).find(
    (node) => node.type === 'button' && text(node) === label,
  )
}

/** The harness does not expand child components; read the real disclosure props. */
function resetUse(component: Component) {
  const disclosure = nodes(component.tree).find(
    (node) => node.type === ResetCreditsDisclosure,
  )
  assert.ok(disclosure, 'reset credit disclosure was not rendered')
  const action = disclosure.props.useAction
  assert.ok(action, 'reset credit disclosure carries no use action')
  return action as { disabled: boolean; onUse: () => void }
}

function dialogStyle(component: Component): unknown {
  return nodes(component.tree).find((node) => node.type === 'dialog')?.props
    .style?.display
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

test('status failure closes an acknowledged reset and resets its acknowledgement', async () => {
  const uninstall = installWindow()
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const host = fixture(async () => ({
      ok: true,
      value: { providers: providerStatus('first@example.test', true) },
    }))
    const component = await mount(host.rpc)
    resetUse(component).onUse()
    await settle(component)
    assert.equal(host.state.prepareCalls, 1)
    assert.equal(dialogStyle(component), 'flex')
    const checkbox = nodes(component.tree).find(
      (node) => node.type === 'input' && node.props.type === 'checkbox',
    )!
    checkbox.props.onChange({ target: { checked: true } })
    await settle(component)
    const acknowledged = nodes(component.tree).find(
      (node) => node.type === 'input' && node.props.type === 'checkbox',
    )!
    assert.equal(acknowledged.props.checked, true)

    host.setStatus(async () => ({
      ok: false,
      error: { message: 'Status unavailable' },
    }))
    host.state.usageCalls = 0
    mock.timers.tick(2_000)
    await settle(component)
    assert.equal(dialogStyle(component), 'none')
    assert.equal(button(component, 'Consume 1 reset'), undefined)
    assert.equal(host.state.consumeCalls, 0)
    assert.equal(host.state.usageCalls, 0)
    assert.ok(disabledStates(component).every(Boolean))

    host.setStatus(async () => ({
      ok: true,
      value: { providers: providerStatus('recovered@example.test', true) },
    }))
    mock.timers.tick(2_000)
    await settle(component)
    resetUse(component).onUse()
    await settle(component)
    const nextCheckbox = nodes(component.tree).find(
      (node) => node.type === 'input' && node.props.type === 'checkbox',
    )!
    assert.equal(nextCheckbox.props.checked, false)
    assert.equal(host.state.consumeCalls, 0)
    component.unmount()
  } finally {
    mock.timers.reset()
    uninstall()
  }
})

test('RPC switch clears stale preview and discards old prepare and status responses', async () => {
  const uninstall = installWindow()
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const firstStatus = pending()
    const host = fixture(() => firstStatus.reply)
    let currentRpc = host.rpc
    const component = new Component(
      () =>
        SubscriptionsSection({
          rpc: currentRpc,
        } as SubscriptionsSectionProps) as Node,
    )
    component.render()
    await settle(component)
    firstStatus.release({
      ok: true,
      value: { providers: providerStatus('first@example.test', true) },
    })
    await settle(component)

    const prepare = deferred<{
      ok: true
      value: {
        ticket: string
        expiresAt: number
        creditExpiresAt: number
        planGroup: 'plusBusiness'
        basis: 'weekly'
        weeklyUsedPercent: number
      }
    }>()
    host.setPrepare(() => prepare.promise)
    resetUse(component).onUse()
    await settle(component)
    assert.equal(host.state.prepareCalls, 1)

    // Start a second A status read, then switch before either A response lands.
    const staleStatus = pending()
    host.setStatus(() => staleStatus.reply)
    mock.timers.tick(2_000)
    const otherPending = pending()
    const other = fixture(() => otherPending.reply)
    currentRpc = other.rpc
    component.dirty = true
    component.render()
    await settle(component)
    assert.doesNotMatch(text(component.tree), /first@example\.test/)
    assert.ok(disabledStates(component).every(Boolean))
    assert.equal(other.state.usageCalls, 0)

    otherPending.release({
      ok: true,
      value: { providers: providerStatus('other@example.test') },
    })
    await settle(component)
    assert.match(text(component.tree), /other@example\.test/)
    assert.ok(disabledStates(component).every((disabled) => disabled === false))
    assert.equal(other.state.usageCalls, 1)

    staleStatus.release({
      ok: true,
      value: { providers: providerStatus('stale-a@example.test', true) },
    })
    prepare.resolve({
      ok: true,
      value: {
        ticket: 'stale-ticket',
        expiresAt: Date.now() + 60_000,
        creditExpiresAt: Date.now() + 3_600_000,
        planGroup: 'plusBusiness',
        basis: 'weekly',
        weeklyUsedPercent: 92,
      },
    })
    await settle(component)
    assert.doesNotMatch(text(component.tree), /stale-a@example\.test/)
    assert.match(text(component.tree), /other@example\.test/)
    assert.equal(dialogStyle(component), 'none')
    assert.equal(host.state.consumeCalls, 0)
    assert.equal(other.state.consumeCalls, 0)
    assert.equal(other.state.usageCalls, 1)
    component.unmount()
  } finally {
    mock.timers.reset()
    uninstall()
  }
})
