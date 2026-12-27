#!/usr/bin/env node
/**
 * Set one build-and-test job's devDependencies before pnpm install. The pack
 * job keeps the window floor and every job keeps the published peers.
 * Usage: node scripts/pin-matrix-deps.mjs <dsh-version>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const version = process.argv[2]
if (!/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version ?? '')) {
  console.error('usage: node scripts/pin-matrix-deps.mjs <dsh-version>')
  process.exit(2)
}

function view(name, field) {
  return JSON.parse(
    execFileSync(
      'npm',
      [
        'view',
        `@deepseek-ai/${name}@${version}`,
        field,
        '--json',
        '--fetch-retries=2',
        '--fetch-timeout=15000',
      ],
      { encoding: 'utf8', timeout: 90000 },
    ),
  )
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const dev = pkg.devDependencies
for (const name of Object.keys(dev)) {
  if (name.startsWith('@deepseek-ai/dsh-')) dev[name] = version
}

/**
 * Host packages that only some DSH versions publish. `dsh-client-ui-commands`
 * from 0.4 on re-exports its contract types from `dsh-client-commands` without
 * declaring a dependency — the host's module table supplies that package at
 * runtime — so a build pinned to a version that publishes it must also link it
 * for tsc to resolve the re-export, and a version that does not publish it
 * must not carry the pin.
 */
const COMPANION_PACKAGES = ['dsh-client-commands']

/** Whether the registry publishes one companion at the pinned version. */
function publishedAt(name, dshVersion) {
  try {
    execFileSync(
      'npm',
      [
        'view',
        `@deepseek-ai/${name}@${dshVersion}`,
        'version',
        '--json',
        '--fetch-retries=2',
        '--fetch-timeout=15000',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 90000 },
    )
    return true
  } catch (error) {
    const stderr = error.stderr?.toString() ?? ''
    // Only a package the registry does not publish at this version counts as
    // unpublished; a network failure must not silently drop a companion the
    // build needs, so it rethrows and fails the pin loudly.
    if (/\bcode (?:ETARGET|E404)\b/.test(stderr)) return false
    throw error
  }
}

for (const name of COMPANION_PACKAGES) {
  const scoped = `@deepseek-ai/${name}`
  if (publishedAt(name, version)) dev[scoped] = version
  else delete dev[scoped]
}

// Use the minimum patch the CLI supports. Each host's complete tilde range
// must be present in the plugin peers, including the middle minor line.
const host = view('dsh', 'dependencies')
for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']) {
  const range = host[name]
  if (!/^~\d+\.\d+\.\d+$/.test(range ?? ''))
    throw new Error(
      `DSH ${version}: expected a tilde dependency for ${name}, got ${range}`,
    )
  if (!pkg.peerDependencies[name]?.split(/\s*\|\|\s*/).includes(range))
    throw new Error(`DSH ${version}: ${name} peer must include ${range}`)
  dev[name] = range.slice(1)
}

// The shell supplies React at runtime. Match the primitives package in the
// component tests and use the corresponding declarations for both tsc runs.
const ui = view('dsh-client-ui-primitives', 'devDependencies')
if (!['^18.2.0', '^19.3.1'].includes(ui.react) || ui.react !== ui['react-dom'])
  throw new Error(
    `DSH ${version}: check React and DOM types for ${ui.react} / ${ui['react-dom']}`,
  )
dev.react = ui.react
dev['react-dom'] = ui['react-dom']
if (ui.react === '^19.3.1') {
  dev['@types/react'] = '~19.3.0'
  dev['@types/react-dom'] = '~19.3.0'
}
console.log(
  `DSH ${version}: cordis ${dev['@deepseek-ai/cordis']}, schemastery ${dev['@deepseek-ai/schemastery']}, React ${dev.react}, types ${dev['@types/react']}, companions ${COMPANION_PACKAGES.filter((name) => dev[`@deepseek-ai/${name}`] !== undefined).join(', ') || 'none'}`,
)
writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)
