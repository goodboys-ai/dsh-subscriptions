import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  readUsageBadgeMode,
  setUsageBadgeMode,
  subscribeUsageBadgeMode,
  readQuotaDisplayMode,
  setQuotaDisplayMode,
  subscribeQuotaDisplayMode,
  readUsageBadgeStyle,
  setUsageBadgeStyle,
  subscribeUsageBadgeStyle,
  readBudgetTargetLine,
  setBudgetTargetLine,
  subscribeBudgetTargetLine,
} from '../src/client/usage-badge-preferences.js'
import { UsageBadgeDisplaySetting } from '../src/client/UsageBadgeDisplaySetting.js'
import { en, zh } from '../src/client/locales.js'
import {
  readUsageColorPreset,
  setUsageColorPreset,
  subscribeUsageColorPreset,
} from '../src/client/usage-color-preferences.js'

const key = 'dsh.subscriptions.usageBadgeMode'

class Browser extends EventTarget {
  values = new Map<string, string>()
  localStorage = {
    getItem: (name: string): string | null => this.values.get(name) ?? null,
    setItem: (name: string, value: string): void => {
      this.values.set(name, value)
    },
  }
}

function withBrowser(run: (browser: Browser) => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const browser = new Browser()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: browser,
  })
  try {
    run(browser)
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', original)
  }
}

test('display preference defaults safely without a browser and renders bilingual settings', () => {
  assert.equal(readUsageBadgeMode(), 'recent')
  assert.equal(readUsageBadgeStyle(), 'text')
  assert.equal(readBudgetTargetLine(), true)
  for (const dictionary of [en, zh]) {
    const html = renderToStaticMarkup(
      createElement(UsageBadgeDisplaySetting, { t: (key) => dictionary[key] }),
    )
    assert.ok(html.includes(dictionary.usageBadgeDisplay))
    assert.ok(html.includes(dictionary.usageBadgeDisplayHidden))
    assert.ok(html.includes(dictionary.usageBadgeDisplayRecent))
    assert.ok(html.includes(dictionary.usageBadgeDisplayAlways))
    assert.ok(html.includes(dictionary.quotaDisplay))
    assert.ok(html.includes(dictionary.quotaUsed))
    assert.ok(html.includes(dictionary.quotaRemaining))
    assert.ok(html.includes(dictionary.usageBadgeStyle))
    assert.ok(html.includes(dictionary.usageBadgeStyleText))
    assert.ok(html.includes(dictionary.usageBadgeStyleCompact))
    assert.equal((html.match(/<option /g) ?? []).length, 10)
    assert.equal((html.match(/<select /g) ?? []).length, 4)
    assert.ok(html.includes(dictionary.usageColorLabel))
    assert.ok(html.includes(dictionary.usageColorStandard))
    assert.ok(html.includes('<label'))
  }
})

test('compact style and target persist independently and synchronize across tabs', () =>
  withBrowser((browser) => {
    let styleUpdates = 0
    let targetUpdates = 0
    const stopStyle = subscribeUsageBadgeStyle(() => styleUpdates++)
    const stopTarget = subscribeBudgetTargetLine(() => targetUpdates++)
    setUsageBadgeStyle('compact')
    setBudgetTargetLine(false)
    assert.equal(readUsageBadgeStyle(), 'compact')
    assert.equal(readBudgetTargetLine(), false)
    assert.equal(readUsageBadgeMode(), 'recent')
    assert.equal(readQuotaDisplayMode(), 'used')
    const storage = new Event('storage')
    Object.defineProperty(storage, 'key', {
      value: 'dsh.subscriptions.usageBadgeStyle',
    })
    browser.dispatchEvent(storage)
    assert.equal(styleUpdates, 2)
    assert.equal(targetUpdates, 1)
    assert.throws(
      () => Reflect.apply(setUsageBadgeStyle, undefined, ['bars']),
      TypeError,
    )
    assert.throws(
      () => Reflect.apply(setBudgetTargetLine, undefined, ['off']),
      TypeError,
    )
    stopStyle()
    stopTarget()
  }))

test('color presets validate, persist and synchronize across tabs', () =>
  withBrowser((browser) => {
    const colorKey = 'dsh.subscriptions.usageColorPreset'
    let updates = 0
    const stop = subscribeUsageColorPreset(() => {
      updates++
    })
    assert.equal(readUsageColorPreset(), 'standard')
    for (const value of ['relaxed', 'remaining', 'standard'] as const) {
      setUsageColorPreset(value)
      assert.equal(readUsageColorPreset(), value)
    }
    assert.equal(updates, 3)
    browser.values.set(colorKey, 'invalid')
    assert.equal(readUsageColorPreset(), 'standard')
    assert.throws(
      () => Reflect.apply(setUsageColorPreset, undefined, ['invalid']),
      TypeError,
    )
    const event = new Event('storage')
    Object.defineProperty(event, 'key', { value: colorKey })
    browser.dispatchEvent(event)
    assert.equal(updates, 4)
    stop()
    setUsageColorPreset('remaining')
    assert.equal(updates, 4)
  }))

test('saving persists only the display mode and notifies same-tab subscribers', () =>
  withBrowser((browser) => {
    let updates = 0
    const unsubscribe = subscribeUsageBadgeMode(() => {
      updates++
    })
    assert.equal(readUsageBadgeMode(), 'recent')
    setUsageBadgeMode('hidden')
    assert.equal(readUsageBadgeMode(), 'hidden')
    assert.deepEqual([...browser.values], [[key, 'hidden']])
    assert.equal(updates, 1)
    setUsageBadgeMode('recent')
    assert.equal(readUsageBadgeMode(), 'recent')
    assert.equal(updates, 2)
    setUsageBadgeMode('always')
    assert.equal(readUsageBadgeMode(), 'always')
    assert.equal(browser.values.get(key), 'always')
    assert.equal(updates, 3)
    unsubscribe()
    setUsageBadgeMode('hidden')
    assert.equal(updates, 3)
  }))

test('cross-tab changes and clear notify; unrelated storage writes do not', () =>
  withBrowser((browser) => {
    let updates = 0
    const unsubscribe = subscribeUsageBadgeMode(() => {
      updates++
    })
    const storageEvent = (name: string | null): void => {
      const event = new Event('storage')
      Object.defineProperty(event, 'key', { value: name })
      browser.dispatchEvent(event)
    }
    storageEvent('unrelated')
    assert.equal(updates, 0)
    browser.values.set(key, 'hidden')
    storageEvent(key)
    assert.equal(updates, 1)
    assert.equal(readUsageBadgeMode(), 'hidden')
    browser.values.clear()
    storageEvent(null)
    assert.equal(updates, 2)
    assert.equal(readUsageBadgeMode(), 'recent')
    unsubscribe()
    storageEvent(key)
    assert.equal(updates, 2)
  }))

test('unknown stored modes default to recent; invalid writes are rejected', () =>
  withBrowser((browser) => {
    browser.values.set(key, 'all')
    assert.equal(readUsageBadgeMode(), 'recent')
    assert.throws(
      () => Reflect.apply(setUsageBadgeMode, undefined, ['all']),
      TypeError,
    )
    assert.equal(browser.values.get(key), 'all')
  }))

test('blocked storage reads fall back; failed writes do not announce false success', () =>
  withBrowser((browser) => {
    browser.localStorage.getItem = () => {
      throw new DOMException('denied', 'SecurityError')
    }
    assert.equal(readUsageBadgeMode(), 'recent')
    let updates = 0
    const unsubscribe = subscribeUsageBadgeMode(() => {
      updates++
    })
    browser.localStorage.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError')
    }
    assert.throws(() => setUsageBadgeMode('hidden'), {
      name: 'QuotaExceededError',
    })
    assert.equal(updates, 0)
    browser.localStorage.getItem = () => {
      throw new Error('unexpected')
    }
    assert.throws(() => readUsageBadgeMode(), /unexpected/)
    unsubscribe()
  }))

const quotaKey = 'dsh.subscriptions.quotaDisplayMode'
test('quota direction persists independently of visibility and color', () =>
  withBrowser((browser) => {
    assert.equal(readQuotaDisplayMode(), 'used')
    setUsageBadgeMode('hidden')
    setUsageColorPreset('remaining')
    let updates = 0
    const unsubscribe = subscribeQuotaDisplayMode(() => {
      updates++
    })
    setQuotaDisplayMode('remaining')
    assert.equal(readQuotaDisplayMode(), 'remaining')
    assert.equal(readUsageBadgeMode(), 'hidden')
    assert.equal(readUsageColorPreset(), 'remaining')
    assert.equal(updates, 1)
    const storage = new Event('storage')
    Object.defineProperty(storage, 'key', { value: quotaKey })
    browser.dispatchEvent(storage)
    assert.equal(updates, 2)
    browser.values.set(quotaKey, 'invalid')
    assert.equal(readQuotaDisplayMode(), 'used')
    assert.throws(
      () => Reflect.apply(setQuotaDisplayMode, undefined, ['invalid']),
      TypeError,
    )
    browser.localStorage.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError')
    }
    assert.throws(() => setQuotaDisplayMode('remaining'), {
      name: 'QuotaExceededError',
    })
    assert.equal(updates, 2)
    unsubscribe()
  }))
