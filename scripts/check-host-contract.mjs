#!/usr/bin/env node
/**
 * Host contract check: every runtime assumption in src/client/host-contract.ts
 * against one DSH version's published packages.
 *
 * check-host-exports.mjs proves src/ type-checks against a version's
 * declarations. That misses what the client reads at runtime, like icon
 * names, slot outlets, DOM markers, cordis services, theme tokens, and the
 * shell's module table. A host that drops one of those still compiles
 * cleanly, and the plugin loses a feature without an error. This script
 * reads the shipped JavaScript of the owning package for each manifest
 * entry, so the check runs before a user ever sees the page.
 *
 * Usage:
 *   node scripts/check-host-contract.mjs --dsh 0.3.0-rc.1
 *   node scripts/check-host-contract.mjs --all      # every version in dsh-versions.txt
 *
 * The bundle check reads lib/client.js, so run `pnpm build` first.
 * Installs are cached per version under the OS temp dir.
 * Exit 0 when every entry holds for every requested version, 1 when an entry
 * or a host package is missing at one, and 2 on anything else: npm or the
 * file system failed, lib/client.js is missing, or a host build is in a
 * shape this check cannot read, so it says nothing about the host.
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientRegistration, esmNames } from './host-client-surface.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
/** Loaded by the entry point, so a missing or unreadable manifest exits 2. */
let HOST_CONTRACT

/** Every host package the manifest names. */
function contractPackages() {
  const names = new Set([
    HOST_CONTRACT.moduleTable,
    HOST_CONTRACT.webApp,
    HOST_CONTRACT.icons.package,
    HOST_CONTRACT.diagnostics.package,
    HOST_CONTRACT.tokens.package,
    ...Object.keys(HOST_CONTRACT.exports),
    ...Object.values(HOST_CONTRACT.slots),
    ...Object.values(HOST_CONTRACT.services).flatMap((owners) =>
      Array.isArray(owners) ? owners : [owners],
    ),
    ...Object.values(HOST_CONTRACT.markers).map((marker) => marker.package),
  ])
  return [...names].sort()
}

/**
 * Service owners beyond the first: packages a newer host generation added.
 * Older versions do not publish them, so their install failure is skipped
 * rather than reported; the first owner of every service stays required.
 */
function alternatePackages() {
  const alternates = new Set()
  for (const owners of Object.values(HOST_CONTRACT.services)) {
    for (const owner of (Array.isArray(owners) ? owners : [owners]).slice(1))
      alternates.add(owner)
  }
  return [...alternates].sort()
}

/** The check could not run. Every exception other than a finding exits 2. */
class SetupFailure extends Error {}

/** A host package in the manifest is not published at the checked version. */
class MissingHostPackage extends Error {}

/** Install the manifest's packages and the default Web composition. */
function installHost(version) {
  const dir = join(tmpdir(), 'dsh-host-contract', version)
  const alternates = alternatePackages()
  const packages = contractPackages().filter(
    (name) => !alternates.includes(name),
  )
  const marker = join(dir, '.installed')
  const wanted = `${version}\n${[...packages, ...alternates].join('\n')}\n`
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== wanted) {
    mkdirSync(dir, { recursive: true })
    console.log(
      `installing ${packages.length} host packages for DSH ${version} ...`,
    )
    // The Web app brings its registered providers. Never run install scripts.
    try {
      execFileSync(
        'npm',
        [
          'install',
          '--no-save',
          '--no-audit',
          '--no-fund',
          '--no-package-lock',
          '--ignore-scripts',
          '--omit=peer',
          '--legacy-peer-deps',
          '--prefix',
          dir,
          ...packages.map((name) => `${name}@${version}`),
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
    } catch (error) {
      const stderr = error.stderr?.toString() ?? ''
      process.stderr.write(stderr)
      // A package missing at this version is a finding about the host.
      // Anything else (network, registry) only means the check did not run.
      if (/\bcode (?:ETARGET|E404)\b/.test(stderr)) {
        throw new MissingHostPackage(
          `a host package in src/client/host-contract.ts is not published at DSH ${version}`,
        )
      }
      throw new SetupFailure(
        `npm could not install the host packages for DSH ${version}`,
      )
    }
    // A later-generation owner may not exist at this version. npm reconciles
    // the whole top-level tree with the requested names, so every retry names
    // the required packages too; a missing alternate then fails that call
    // alone and the required set stays installed.
    for (const name of alternates) {
      try {
        execFileSync(
          'npm',
          [
            'install',
            '--no-save',
            '--no-audit',
            '--no-fund',
            '--no-package-lock',
            '--ignore-scripts',
            '--omit=peer',
            '--legacy-peer-deps',
            '--prefix',
            dir,
            ...[...packages, name].map((pkg) => `${pkg}@${version}`),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
      } catch (error) {
        const stderr = error.stderr?.toString() ?? ''
        // Only a missing package is expected; anything else means the
        // alternate could not be fetched, so the check did not run.
        if (!/\bcode (?:ETARGET|E404)\b/.test(stderr)) {
          throw new SetupFailure(
            `npm could not install ${name} for DSH ${version}`,
          )
        }
      }
    }
    writeFileSync(marker, wanted)
  }
  return join(dir, 'node_modules')
}

/**
 * Concatenated shipped JavaScript of one package: every .js/.mjs/.cjs file
 * under lib/ or dist/, at any depth, so a host that moves its build into a
 * subdirectory still gets checked entry by entry.
 */
function shippedCode(modules, name) {
  const base = join(modules, name)
  const dirs = [join(base, 'lib'), join(base, 'dist')].filter(existsSync)
  let code = ''
  for (const dir of dirs) {
    for (const file of readdirSync(dir, { recursive: true })) {
      if (
        /\.[cm]?js$/.test(file) &&
        !file.split(/[\\/]/).includes('node_modules')
      ) {
        code += readFileSync(join(dir, file), 'utf8') + '\n'
      }
    }
  }
  if (code === '')
    throw new Error(`${name} ships no JavaScript under lib/ or dist/`)
  return code
}

/**
 * Only immediately loaded rows are available before our factory runs. The
 * returned composition is every row of the default Web app's patch — the
 * plugins the host loads in that composition — so a service check can require
 * its provider to be among them.
 */
function clientSurface(modules, table) {
  const patch = readFileSync(
    join(modules, HOST_CONTRACT.webApp, 'cordis.patch.yml'),
    'utf8',
  )
  const rows = new Set(
    [
      ...patch.matchAll(/^\s*name:\s*['"]?(@deepseek-ai\/[\w-]+)['"]?\s*$/gm),
    ].map((m) => m[1]),
  )
  const exportsByPackage = new Map()
  const packages = new Set([
    ...Object.keys(HOST_CONTRACT.exports),
    HOST_CONTRACT.icons.package,
  ])
  if (rows.has(HOST_CONTRACT.reactProvider))
    packages.add(HOST_CONTRACT.reactProvider)
  for (const name of packages) {
    const dir = join(modules, name)
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (!pkg.dsh?.client) {
      exportsByPackage.set(
        name,
        esmNames(readFileSync(join(dir, 'lib/index.js'), 'utf8')),
      )
      continue
    }
    const entry = pkg.exports?.['./client']
    const path = typeof entry === 'string' ? entry : entry?.default
    if (!path) throw new Error(`${name} has no readable ./client entry`)
    const registration = clientRegistration(
      readFileSync(join(dir, path), 'utf8'),
      name,
    )
    exportsByPackage.set(name, registration.names)
    if (rows.has(name) && pkg.dsh.client.immediately === true) {
      for (const key of registration.modules) table.add(key)
    }
  }
  return { exportsByPackage, composition: rows }
}

/** Keys of the shell's static module table: `staticModules:<fn>()` returning an object literal. */
function staticModuleKeys(code) {
  const call = /staticModules:([A-Za-z_$][\w$]*)\(\)/.exec(code)
  if (call === null)
    throw new Error('dsh-web-frontend has no staticModules:<fn>() call')
  // Older shells return the table directly; newer ones wrap the same
  // object literal in `Object.values( … )`. Both carry the same keys.
  const body = new RegExp(
    `function ${call[1].replace(/\$/g, '\\$')}\\(\\)\\s*\\{\\s*return\\s*(?:Object\\.values\\(\\s*)?\\{([^}]*)\\}`,
  ).exec(code)
  if (body === null)
    throw new Error(`dsh-web-frontend: cannot read the body of ${call[1]}()`)
  return new Set(
    [...body[1].matchAll(/(?:"([^"]+)"|([A-Za-z_$][\w$]*)):/g)].map(
      (m) => m[1] ?? m[2],
    ),
  )
}

/**
 * Host module specifiers the built client bundle loads: `require(…)`,
 * `import(…)`, and static `import … from` in any quote style. The bundle
 * always loads at least the primitives module, so finding none means the
 * build format changed under this reader, and the check fails instead of
 * passing on an empty list.
 */
function bundleRequires() {
  const bundle = join(root, 'lib', 'client.js')
  if (!existsSync(bundle))
    throw new SetupFailure('lib/client.js is missing; run `pnpm build` first')
  const code = readFileSync(bundle, 'utf8')
  const patterns = [
    /\b(?:require(?:\.async)?|import)\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
  ]
  const specifiers = new Set(
    patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((m) => m[2])),
  )
  if (!specifiers.has(HOST_CONTRACT.icons.package)) {
    throw new SetupFailure(
      `lib/client.js: found no load of ${HOST_CONTRACT.icons.package}; the bundle format is not one this check reads`,
    )
  }
  return [...specifiers]
    .filter((specifier) => !specifier.startsWith('.'))
    .sort()
}

/** Match one literal host name in any JavaScript quote style. */
function literalPattern(value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `["'\\\`]${escaped}["'\\\`]`
}

/** Check one DSH version. Returns the list of failures (empty when it holds). */
function checkVersion(version) {
  const failures = []
  const passes = []
  let modules
  try {
    modules = installHost(version)
  } catch (error) {
    if (!(error instanceof MissingHostPackage)) throw error
    return { passes, failures, missing: error.message }
  }
  const expect = (ok, label, detail) => {
    if (ok) passes.push(label)
    else failures.push(`${label}: ${detail}`)
  }
  const code = new Map()
  const codeOf = (name) => {
    if (!code.has(name)) code.set(name, shippedCode(modules, name))
    return code.get(name)
  }
  /** Shipped code of a package this version may not ship; undefined when absent. */
  const maybeCodeOf = (name) =>
    existsSync(join(modules, name)) ? codeOf(name) : undefined

  const table = staticModuleKeys(codeOf(HOST_CONTRACT.moduleTable))
  const { exportsByPackage: clientExports, composition } = clientSurface(
    modules,
    table,
  )
  for (const [name, wanted] of Object.entries(HOST_CONTRACT.exports)) {
    const exported = clientExports.get(name)
    for (const symbol of wanted) {
      expect(exported.has(symbol), `export ${name}.${symbol}`, 'not exported')
    }
  }

  const primitives = clientExports.get(HOST_CONTRACT.icons.package)
  for (const icon of HOST_CONTRACT.icons.names) {
    expect(
      primitives.has(`Icon${icon}Regular`) || primitives.has(`Icon${icon}16`),
      `icon ${icon}`,
      `${HOST_CONTRACT.icons.package} exports neither Icon${icon}Regular nor Icon${icon}16`,
    )
  }

  for (const [slot, owner] of Object.entries(HOST_CONTRACT.slots)) {
    expect(
      new RegExp(`renderSlot\\(\\s*${literalPattern(slot)}`).test(
        codeOf(owner),
      ),
      `slot ${slot}`,
      `${owner} no longer renders an outlet for it (renderSlot("${slot}", …)); entries registered there never mount`,
    )
  }

  for (const [service, owners] of Object.entries(HOST_CONTRACT.services)) {
    const list = Array.isArray(owners) ? owners : [owners]
    const ships = (source) =>
      new RegExp(`super\\(ctx,\\s*${literalPattern(service)}\\)`).test(
        source,
      ) ||
      new RegExp(`ctx\\.provide\\(\\s*${literalPattern(service)}`).test(source)
    const matched = list.filter((owner) => {
      const source = maybeCodeOf(owner)
      return source !== undefined && ships(source)
    })
    expect(
      matched.length > 0,
      `service ${service}`,
      `none of ${list.join(', ')} provides or declares a service named "${service}"`,
    )
    // The first owner instantiates the service on every version, so the
    // default Web composition must load it — a declaration in a package the
    // host never loads proves nothing about this host.
    expect(
      composition.has(list[0]),
      `service ${service} provider`,
      `${list[0]} is not registered by the default Web composition, so nothing instantiates the service`,
    )
    // A later owner that matched the declaration must be loaded too, or the
    // matched declaration says nothing about the host the plugin runs in.
    for (const owner of matched) {
      if (owner === list[0]) continue
      expect(
        composition.has(owner),
        `service ${service} declaration owner`,
        `${owner} declares the service but is not registered by the default Web composition`,
      )
    }
  }

  // `row` and `dock` are the two host generations' spellings. One build
  // renders exactly one of them, so shipping either satisfies the marker.
  for (const [key, marker] of Object.entries(HOST_CONTRACT.markers)) {
    const attributes = [marker.row, marker.dock]
    expect(
      attributes.some((attribute) =>
        codeOf(marker.package).includes(`"${attribute}"`),
      ),
      `marker ${key}`,
      `${marker.package} renders none of ${attributes.join(', ')}`,
    )
  }

  const renderer = codeOf(HOST_CONTRACT.diagnostics.package)
  const { crashLog, errorAttribute, slotAttribute } = HOST_CONTRACT.diagnostics
  expect(
    renderer.includes(crashLog),
    'diagnostic crash log',
    `${HOST_CONTRACT.diagnostics.package} no longer logs "${crashLog}"; the host E2E cannot see slot crashes`,
  )
  expect(
    renderer.includes(`"${errorAttribute}"`),
    'diagnostic error attribute',
    `${HOST_CONTRACT.diagnostics.package} no longer renders ${errorAttribute}`,
  )
  expect(
    renderer.includes(`"${slotAttribute}"`),
    'diagnostic slot attribute',
    `${HOST_CONTRACT.diagnostics.package} no longer renders ${slotAttribute}`,
  )

  const theme = codeOf(HOST_CONTRACT.tokens.package)
  const undefinedTokens = HOST_CONTRACT.tokens.names.filter(
    (token) => !theme.includes(`${token}:`),
  )
  expect(
    undefinedTokens.length === 0,
    `tokens (${HOST_CONTRACT.tokens.names.length})`,
    `${HOST_CONTRACT.tokens.package} does not define ${undefinedTokens.join(', ')}; those styles fall back to nothing`,
  )

  for (const specifier of bundleRequires()) {
    expect(
      table.has(specifier),
      `bundle require ${specifier}`,
      `lib/client.js requires it but the shell and default Web providers only register ${[...table].join(', ')}`,
    )
  }

  return { passes, failures }
}

function main() {
  const args = process.argv.slice(2)
  let versions
  if (args.includes('--all')) {
    versions = readFileSync(join(root, 'dsh-versions.txt'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  } else {
    const i = args.indexOf('--dsh')
    if (i === -1 || !args[i + 1]) {
      console.error('usage: check-host-contract.mjs --dsh <version> | --all')
      process.exit(2)
    }
    versions = [args[i + 1]]
  }
  const broken = []
  for (const version of versions) {
    const { passes, failures, missing } = checkVersion(version)
    if (missing !== undefined) {
      broken.push(version)
      console.log(`DSH ${version}: FAIL — ${missing}`)
    } else if (failures.length === 0) {
      console.log(`DSH ${version}: ok (${passes.length} host contract entries)`)
    } else {
      broken.push(version)
      console.log(
        `DSH ${version}: FAIL (${failures.length} of ${passes.length + failures.length} host contract entries)`,
      )
      for (const failure of failures) console.log(`  - ${failure}`)
    }
  }
  if (broken.length > 0) {
    console.error(
      `\nsrc/client/host-contract.ts does not hold for DSH ${broken.join(', ')}`,
    )
    process.exit(1)
  }
}

/** Findings are returned, never thrown, so any exception means the check did not run. */
function setupExit(error) {
  console.error(
    `SETUP FAILURE: ${error instanceof Error ? error.message : String(error)}`,
  )
  if (!(error instanceof SetupFailure) && error instanceof Error)
    console.error(error.stack)
  process.exit(2)
}
process.on('uncaughtException', setupExit)
process.on('unhandledRejection', setupExit)

try {
  // Node strips the types from this dependency-free module; see its header.
  ;({ HOST_CONTRACT } = await import(join(root, 'src/client/host-contract.ts')))
  main()
} catch (error) {
  setupExit(error)
}
