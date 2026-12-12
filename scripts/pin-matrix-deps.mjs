#!/usr/bin/env node
/**
 * Pin the build inputs of one CI matrix leg to its DSH version.
 *
 * The `@deepseek-ai/*` devDependencies move to the leg's version, and so do
 * `cordis` and `schemastery`: a newer DSH line requires a newer major of both,
 * and a leg that kept the floor's copies would compile against a dependency
 * graph the host never ships. peerDependencies are untouched — they are the
 * shipped bounded range, and one packed tarball serves the whole window.
 *
 * Usage: node scripts/pin-matrix-deps.mjs <dsh-version>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

const version = process.argv[2]
if (version === undefined || version === '') {
  console.error('usage: node scripts/pin-matrix-deps.mjs <dsh-version>')
  process.exit(2)
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const isDshPrerelease = (value) =>
  /^\d+\.\d+\.\d+-(alpha|beta|rc)(\.|$)/.test(
    String(value).replace(/^[~^]/, ''),
  )

for (const [name, current] of Object.entries(pkg.devDependencies ?? {})) {
  if (name.startsWith('@deepseek-ai/') && isDshPrerelease(current)) {
    pkg.devDependencies[name] = version
  }
}

const peers = JSON.parse(
  execSync(`npm view @deepseek-ai/dsh-llm@${version} peerDependencies --json`, {
    encoding: 'utf8',
  }),
)
for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']) {
  const range = peers[name]
  if (range === undefined) continue
  const resolved = JSON.parse(
    execSync(`npm view "${name}@${range}" version --json`, {
      encoding: 'utf8',
    }),
  )
  const picked = Array.isArray(resolved)
    ? resolved[resolved.length - 1]
    : resolved
  if (typeof picked === 'string' && picked !== pkg.devDependencies[name]) {
    console.log(`pinning ${name} to ${picked} (host requires ${range})`)
    pkg.devDependencies[name] = picked
  }
}

writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)
