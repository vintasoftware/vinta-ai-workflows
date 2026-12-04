#!/usr/bin/env node
/**
 * Writes `src-tauri/tauri.release.json`, the release pipeline's additions to
 * `tauri.conf.json`, from CI secrets and variables, so no key, endpoint or
 * signing command is committed. `tauri build --config src-tauri/tauri.release.json`
 * merges it.
 *
 * | Variable | What it turns on |
 * |---|---|
 * | `TAURI_UPDATER_PUBKEY` + `MAESTRO_DESKTOP_UPDATE_ENDPOINT` | The updater: `plugins.updater` and `bundle.createUpdaterArtifacts`, and the `updater` cargo feature. `{channel}` in the endpoint becomes `alpha` or `stable`, from the version. |
 * | `WINDOWS_SIGN_COMMAND` | `bundle.windows.signCommand` (`%1` is the file), for Artifact Signing. |
 * | a staged `runtime-linux/` (Windows builds) | `bundle.resources` gains it, so WSL projects run maestro inside their distro (desktop plan §3.7). The release workflow stages it on Linux and hands it to the Windows leg. |
 *
 * Each is optional: what is missing stays off, and the build is unsigned or
 * does not update itself. It prints the cargo features to build with, and
 * writes them to `$GITHUB_OUTPUT` as `features=` when that is set.
 * `--dry-run` prints the file instead of writing it. The output is the same
 * for the same inputs, so a rerun is harmless.
 *
 *   node scripts/release-config.mjs [--dry-run]
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(app, 'src-tauri', 'tauri.release.json')
const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } })

const version = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version
/** `0.11.0-alpha3` is on the alpha channel; a version with no pre-release part is stable. */
export const channelOf = (v) => (/-/.test(v) ? 'alpha' : 'stable')
const channel = channelOf(version)

const env = process.env
const config = { bundle: {} }
const features = []

if (env.TAURI_UPDATER_PUBKEY && env.MAESTRO_DESKTOP_UPDATE_ENDPOINT) {
  const endpoint = env.MAESTRO_DESKTOP_UPDATE_ENDPOINT.replaceAll('{channel}', channel)
  if (!endpoint.startsWith('https://')) {
    console.error('release-config: MAESTRO_DESKTOP_UPDATE_ENDPOINT must be https')
    process.exit(1)
  }
  config.bundle.createUpdaterArtifacts = true
  config.plugins = { updater: { pubkey: env.TAURI_UPDATER_PUBKEY, endpoints: [endpoint] } }
  features.push('updater')
}

if (env.WINDOWS_SIGN_COMMAND) {
  config.bundle.windows = { signCommand: env.WINDOWS_SIGN_COMMAND }
}

// A merge patch: this key joins `tauri.conf.json`'s `runtime/` resource rather than replacing it.
const linuxRuntime = existsSync(join(app, 'runtime-linux', 'maestro', 'dist', 'cli', 'bin.js'))
if (linuxRuntime) {
  config.bundle.resources = { '../runtime/': 'runtime/', '../runtime-linux/': 'runtime-linux/' }
}

const text = `${JSON.stringify(config, null, 2)}\n`
const summary = [
  `version ${version}, ${channel} channel`,
  `updater: ${features.includes('updater') ? 'on' : 'off (no TAURI_UPDATER_PUBKEY or MAESTRO_DESKTOP_UPDATE_ENDPOINT)'}`,
  `windows signing: ${env.WINDOWS_SIGN_COMMAND ? 'on' : 'off (no WINDOWS_SIGN_COMMAND)'}`,
  `wsl projects: ${linuxRuntime ? 'on (runtime-linux/ bundled)' : 'off (no staged runtime-linux/)'}`,
]
console.log(`release-config${values['dry-run'] ? ' (dry run, nothing written)' : ''}:\n  ${summary.join('\n  ')}`)
if (values['dry-run']) {
  // The public key and the endpoint are not secrets; the signing command may name a profile, so it is left out.
  console.log(text.replace(/("signCommand": )".*"/, '$1"<WINDOWS_SIGN_COMMAND>"'))
} else {
  writeFileSync(out, text)
}
console.log(`features=${features.join(',')}`)
if (env.GITHUB_OUTPUT) {
  appendFileSync(env.GITHUB_OUTPUT, `features=${features.join(',')}\nchannel=${channel}\nversion=${version}\n`)
}
