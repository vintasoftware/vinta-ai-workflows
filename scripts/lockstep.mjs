#!/usr/bin/env node
// @ts-nocheck
/**
 * One version for everything a release ships: the skills installer (root
 * `package.json`), maestro (`packages/vinta-ai-maestro/package.json`), its
 * prototype-lab tab (`packages/vinta-ai-maestro-tab/package.json`), and
 * Maestro Desktop (`packages/vinta-ai-maestro-desktop/package.json`, its
 * `src-tauri/Cargo.toml` and that crate's entry in `Cargo.lock`). The app's
 * `tauri.conf.json` reads its version from its `package.json`, so it has none
 * of its own to drift.
 *
 *   node scripts/lockstep.mjs check [--tag <version>]   every manifest agrees (with the tag, when given)
 *   node scripts/lockstep.mjs set <version> [--dry-run] writes <version> into every manifest
 *
 * `set` is idempotent: setting the version the manifests already carry changes nothing.
 * Source-side only (CI and the `release` skill); never shipped.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CRATE = 'vinta-ai-maestro-desktop'
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/

function json(path) {
  return {
    path,
    read: (text) => JSON.parse(text).version,
    write: (text, version) => text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`),
  }
}

/** The first `version = "…"` after `[package]`. */
const cargoToml = {
  path: join('packages', CRATE, 'src-tauri', 'Cargo.toml'),
  read: (text) => /\[package\][^[]*?\nversion\s*=\s*"([^"]*)"/.exec(text)?.[1],
  write: (text, version) => text.replace(/(\[package\][^[]*?\nversion\s*=\s*")[^"]*(")/, `$1${version}$2`),
}

/** The `[[package]]` block whose name is the crate. */
const cargoLock = {
  path: join('packages', CRATE, 'src-tauri', 'Cargo.lock'),
  read: (text) => new RegExp(`\\[\\[package\\]\\]\\nname = "${CRATE}"\\nversion = "([^"]*)"`).exec(text)?.[1],
  write: (text, version) => text.replace(new RegExp(`(\\[\\[package\\]\\]\\nname = "${CRATE}"\\nversion = ")[^"]*(")`), `$1${version}$2`),
}

export const MANIFESTS = [
  json('package.json'),
  json(join('packages', 'vinta-ai-maestro', 'package.json')),
  json(join('packages', 'vinta-ai-maestro-tab', 'package.json')),
  json(join('packages', CRATE, 'package.json')),
  cargoToml,
  cargoLock,
]

export function versions(base = root) {
  return MANIFESTS.map((manifest) => ({ path: manifest.path, version: manifest.read(readFileSync(join(base, manifest.path), 'utf8')) ?? null }))
}

/** The manifests that disagree with `expected` (or with the root's version). */
export function disagreeing(base = root, expected) {
  const found = versions(base)
  const want = expected ?? found[0].version
  return { want, wrong: found.filter((entry) => entry.version !== want) }
}

export function setVersion(version, { base = root, dryRun = false } = {}) {
  if (!VERSION.test(version)) throw new Error(`not a version: ${version}`)
  const changed = []
  for (const manifest of MANIFESTS) {
    const path = join(base, manifest.path)
    const text = readFileSync(path, 'utf8')
    if (manifest.read(text) === version) continue
    const next = manifest.write(text, version)
    if (manifest.read(next) !== version) throw new Error(`could not set the version in ${manifest.path}`)
    changed.push(manifest.path)
    if (!dryRun) writeFileSync(path, next)
  }
  return changed
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { tag: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
  })
  if (command === 'check') {
    const { want, wrong } = disagreeing(root, values.tag)
    if (wrong.length > 0) {
      for (const entry of wrong) console.error(`lockstep: ${entry.path} is ${entry.version ?? 'unreadable'}, expected ${want}`)
      process.exit(1)
    }
    console.log(`lockstep: every manifest is ${want}`)
    return
  }
  if (command === 'set' && positionals.length === 1) {
    const changed = setVersion(positionals[0], { dryRun: values['dry-run'] })
    const verb = values['dry-run'] ? 'would set' : 'set'
    console.log(changed.length === 0 ? `lockstep: every manifest is already ${positionals[0]}` : `lockstep: ${verb} ${positionals[0]} in ${changed.map((path) => relative('.', join(root, path))).join(', ')}`)
    return
  }
  console.error('usage: lockstep.mjs check [--tag <version>] | set <version> [--dry-run]')
  process.exit(2)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
