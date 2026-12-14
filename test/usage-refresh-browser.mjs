import assert from 'node:assert/strict'
import { mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dependencies = await readdir('node_modules/.pnpm')
const packagePath = (name) =>
  resolve(
    'node_modules/.pnpm',
    dependencies.find((entry) => entry.startsWith(`${name}@`)),
    'node_modules',
    name,
  )
const { build } = await import(
  pathToFileURL(`${packagePath('rolldown')}/dist/index.mjs`)
)
const { chromium } = await import(
  pathToFileURL(`${process.env.PLAYWRIGHT_PATH}/index.mjs`)
)
const result = await build({
  input: 'test/usage-refresh-browser.fixture.tsx',
  resolve: {
    alias: { 'react-dom/client': `${packagePath('react-dom')}/client.js` },
  },
  transform: { define: { 'process.env.NODE_ENV': '"production"' } },
  plugins: [
    {
      name: 'test-host-primitives',
      resolveId(id) {
        return id === '@deepseek-ai/dsh-client-ui-primitives'
          ? '\0usage-refresh-primitives'
          : null
      },
      load(id) {
        return id === '\0usage-refresh-primitives'
          ? `export const IconDataOutlineRegular = () => null
             export const IconLoadingOutlineRegular = () => null
             export const IconWarningOutlineRegular = () => null
             export const useDismissOnOutsidePointer = () => {}`
          : null
      },
    },
    {
      name: 'test-css',
      load: (id) => (id.endsWith('.css') ? 'export default {}' : null),
    },
  ],
  output: { format: 'iife' },
  write: false,
})
const code = result.output.find((file) => file.type === 'chunk').code
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
})
const screenshotDir = process.env.USAGE_UI_SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
try {
  const context = await browser.newContext({
    viewport: { width: 900, height: 900 },
  })
  await context.route('**/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: route.request().url().endsWith('/app.js')
        ? 'text/javascript; charset=utf-8'
        : 'text/html; charset=utf-8',
      body: route.request().url().endsWith('/app.js')
        ? code
        : '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/app.js"></script>',
    }),
  )
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => {
    errors.push(error.message)
    console.error(error.message)
  })
  await page.clock.install()
  await page.goto('http://usage-refresh.test/')
  const badge = page.locator('[data-composer-stats] button')
  const panel = page.getByRole('dialog', {
    name: 'Provider usage',
    exact: true,
  })
  const settled = page.locator(
    '[data-composer-stats] button:not([aria-busy="true"])',
  )
  const style = page.getByRole('combobox', {
    name: 'Status-bar style',
    exact: true,
  })
  const quota = page.getByRole('combobox', {
    name: 'Quota percentages',
    exact: true,
  })
  const calls = () =>
    page.evaluate(() =>
      window.usageRefresh.calls.map((call) => ({
        endpoint: call.endpoint,
        payload: call.payload,
      })),
    )
  const usageCalls = async () =>
    (await calls()).filter((call) => call.endpoint === 'usage')
  const screenshot = async (name) => {
    if (screenshotDir)
      await page.screenshot({ path: join(screenshotDir, name), fullPage: true })
  }
  await badge.waitFor()
  await settled.waitFor()
  assert.equal(
    (await usageCalls()).length,
    1,
    'sibling badges join the initial round',
  )
  await page.evaluate(() => window.usageRefresh.resetCalls())

  await badge.click()
  await settled.waitFor()
  await panel.waitFor()
  let forced = await usageCalls()
  assert.equal(forced.length, 1)
  assert.deepEqual(forced[0].payload, {
    provider: 'codex',
    account: 'a',
    force: true,
    resetPoolHealth: false,
  })
  await badge.click()
  await panel.waitFor({ state: 'detached' })
  assert.equal(
    (await usageCalls()).length,
    1,
    'an idle click inside 60s reads cache',
  )
  await page.clock.fastForward(60_000)
  await badge.click()
  await settled.waitFor()
  forced = await usageCalls()
  assert.equal(forced.length, 2, 'the next interval permits force')
  await badge.click()
  await panel.waitFor({ state: 'detached' })

  await page.clock.fastForward(60_000)
  await page.evaluate(() => {
    window.usageRefresh.fixture.hold = true
  })
  await badge.click()
  await page.locator('[data-composer-stats] button[aria-busy="true"]').waitFor()
  await screenshot('usage-refresh-spinner-light.png')
  await page.evaluate(() => window.usageRefresh.release())
  await settled.waitFor()
  await badge.click()
  await panel.waitFor({ state: 'detached' })

  await page.clock.fastForward(60_000)
  await page.evaluate(() => {
    window.usageRefresh.fixture.fail = 'HTTP 429'
  })
  await badge.click()
  await page
    .locator('[data-composer-stats] button[data-refresh-state="error"]')
    .waitFor()
  assert.match(
    await badge.getAttribute('aria-label'),
    /Refresh failed: HTTP 429/,
  )
  assert.match(await badge.innerText(), /13%/)
  await page.getByRole('button', { name: 'Theme', exact: true }).click()
  await panel.waitFor()
  await page.getByRole('status').waitFor()
  await screenshot('usage-refresh-error-dark.png')
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })

  await page.clock.fastForward(60_000)
  await page.evaluate(() => {
    window.usageRefresh.fixture.fail = undefined
    window.usageRefresh.fixture.fallback = true
  })
  await badge.click()
  await page
    .locator('[data-composer-stats] button[data-refresh-state="error"]')
    .waitFor()
  assert.match(
    await badge.getAttribute('aria-label'),
    /Latest quota unavailable/,
  )
  const beforeRecovery = (await usageCalls()).length
  await page.evaluate(() => {
    window.usageRefresh.fixture.fallback = false
    window.usageRefresh.fixture.percent = 41
    window.usageRefresh.publish()
  })
  await page
    .locator('[data-composer-stats] button[data-refresh-state="idle"]')
    .waitFor()
  await page.waitForFunction(() =>
    document
      .querySelector('[data-composer-stats] button')
      ?.textContent?.includes('41%'),
  )
  assert.equal(
    (await usageCalls()).length,
    beforeRecovery,
    'cache recovery issues no request',
  )
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })

  await page.getByRole('button', { name: 'Theme', exact: true }).click()
  await style.selectOption('compact')
  await badge.locator('[data-subscription-quota-row="session"]').waitFor()
  await badge.locator('[data-subscription-budget-target="session"]').waitFor()
  assert.equal(
    await badge
      .locator('[data-subscription-quota-fill="session"]')
      .getAttribute('data-subscription-quota-displayed'),
    '41',
  )
  await screenshot('usage-compact-light.png')
  await quota.selectOption('remaining')
  assert.equal(
    await badge
      .locator('[data-subscription-quota-fill="session"]')
      .getAttribute('data-subscription-quota-displayed'),
    '59',
  )
  await page.getByRole('button', { name: 'Theme', exact: true }).click()
  await screenshot('usage-compact-dark.png')
  await page.getByRole('button', { name: 'Locale', exact: true }).click()
  await page
    .getByRole('combobox', { name: '预算目标线', exact: true })
    .waitFor()
  assert.match(await badge.getAttribute('aria-label'), /预算目标/)
  await screenshot('usage-compact-settings-zh.png')
  await page.setViewportSize({ width: 360, height: 720 })
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  )
  await screenshot('usage-compact-narrow.png')

  await page.evaluate(() => {
    window.usageRefresh.fixture.aged = true
    window.usageRefresh.publish()
  })
  await badge
    .locator('[data-subscription-budget-target="session"]')
    .waitFor({ state: 'detached' })
  assert.equal(
    await badge
      .locator('[data-subscription-quota-fill="session"]')
      .getAttribute('data-subscription-quota-displayed'),
    '59',
  )
  await page.evaluate(() => {
    window.usageRefresh.fixture.aged = false
    window.usageRefresh.publish()
  })
  await badge.locator('[data-subscription-budget-target="session"]').waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'usage refresh + compact real-DOM checks passed: shared force, pacing, spinner, failure, cache recovery, bilingual themes and narrow viewport',
  )
} finally {
  await browser.close()
}
