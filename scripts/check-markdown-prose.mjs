#!/usr/bin/env node
/**
 * Require Markdown prose to be unwrapped, not merely accepted by Prettier.
 *
 * `pnpm format:check` cannot catch a regression from `never` to `preserve`:
 * existing single-line paragraphs are valid under both settings. This check
 * reads the effective Prettier configuration and exercises its behavior with a
 * wrapped fixture whose expected output is one line.
 *
 * Usage: node scripts/check-markdown-prose.mjs
 * Exit 0 when the policy holds, 1 when it does not, and 2 when Prettier or the
 * configuration cannot be read. Runs in the lint job after pnpm install.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format, resolveConfig } from 'prettier'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const filepath = join(root, 'README.md')

async function main() {
  const config = await resolveConfig(filepath)
  if (config?.proseWrap !== 'never') {
    console.error(
      `check-markdown-prose: expected Markdown proseWrap=never, got ${JSON.stringify(config?.proseWrap)}`,
    )
    return 1
  }

  const wrapped =
    'A wrapped paragraph starts here.\nIt must finish on the same line.'
  const expected =
    'A wrapped paragraph starts here. It must finish on the same line.'
  const actual = (
    await format(`${wrapped}\n`, { ...config, filepath, parser: 'markdown' })
  ).trimEnd()
  if (actual !== expected) {
    console.error(
      `check-markdown-prose: Prettier did not unwrap the fixture.\nExpected: ${expected}\nActual:   ${actual}`,
    )
    return 1
  }

  const long =
    'This deliberately long Markdown paragraph is well beyond eighty columns and must remain on one physical line when Prettier formats it with proseWrap set to never.'
  const actualLong = (
    await format(`${long}\n`, { ...config, filepath, parser: 'markdown' })
  ).trimEnd()
  if (actualLong !== long) {
    console.error('check-markdown-prose: Prettier wrapped a long paragraph.')
    return 1
  }

  console.log(
    'check-markdown-prose: ok — Markdown uses proseWrap=never and paragraphs are unwrapped.',
  )
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(
    `check-markdown-prose: could not run: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 2
}
