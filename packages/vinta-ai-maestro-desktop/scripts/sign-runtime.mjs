#!/usr/bin/env node
/**
 * Signs every executable file in the staged `runtime/` one by one, before
 * `tauri build` seals the bundle around them (desktop plan §3.6). Apple's advice
 * is to sign nested code individually rather than with `--deep`, and
 * notarization refuses a bundle with an unsigned Mach-O inside.
 *
 * - **macOS:** `codesign --force --timestamp --options runtime` with
 *   `$APPLE_SIGNING_IDENTITY`. The `node` binary also gets
 *   `src-tauri/node.entitlements.plist` (JIT); `.node` and `.dylib` files get none.
 * - **Windows:** `node.exe` and every `.node` file are passed to
 *   `$WINDOWS_SIGN_COMMAND`, a command line whose `%1` is replaced by the file
 *   (the same convention as Tauri's `bundle.windows.signCommand`), for example
 *   Artifact Signing's `trusted-signing-cli`.
 * - **Linux:** nothing to sign.
 *
 * `--dry-run` lists what would be signed and with what, and signs nothing.
 * Signing an already signed file replaces its signature, so a rerun is harmless.
 *
 *   node scripts/sign-runtime.mjs [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runtime = join(app, 'runtime')
const entitlements = join(app, 'src-tauri', 'node.entitlements.plist')
const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } })
const dryRun = values['dry-run']

function fail(message) {
  console.error(`sign-runtime: ${message}`)
  process.exit(1)
}

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else if (entry.isFile()) yield path
  }
}

const MACH_O = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'])

function isMachO(path) {
  if (statSync(path).size < 4) return false
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(4)
    readSync(fd, head, 0, 4, 0)
    return MACH_O.has(head.toString('hex'))
  } finally {
    closeSync(fd)
  }
}

if (!existsSync(join(runtime, 'maestro'))) fail('runtime/ is not staged: run `pnpm run stage` first')

const node = process.platform === 'win32' ? join(runtime, 'node', 'node.exe') : join(runtime, 'node', 'bin', 'node')
const targets = [...files(runtime)].filter((path) =>
  process.platform === 'darwin' ? isMachO(path) : process.platform === 'win32' ? /\.(exe|node|dll)$/i.test(path) : false,
)

if (process.platform === 'linux') {
  console.log('sign-runtime: nothing to sign on Linux')
  process.exit(0)
}

let sign
if (process.platform === 'darwin') {
  const identity = process.env.APPLE_SIGNING_IDENTITY
  if (!identity && !dryRun) fail('APPLE_SIGNING_IDENTITY is not set')
  sign = (path) => {
    const args = ['--force', '--timestamp', '--options', 'runtime', '--sign', identity ?? '<APPLE_SIGNING_IDENTITY>']
    if (path === node) args.push('--entitlements', entitlements)
    return ['codesign', [...args, path]]
  }
} else {
  const command = process.env.WINDOWS_SIGN_COMMAND
  if (!command && !dryRun) fail('WINDOWS_SIGN_COMMAND is not set')
  sign = (path) => ['cmd.exe', ['/d', '/s', '/c', (command ?? '<WINDOWS_SIGN_COMMAND>').replaceAll('%1', `"${path}"`)]]
}

// Nested code first, the binary that loads it last.
targets.sort((a, b) => (a === node ? 1 : b === node ? -1 : 0))
console.log(`sign-runtime${dryRun ? ' (dry run, nothing signed)' : ''}: ${targets.length} files`)
for (const path of targets) {
  const [program, args] = sign(path)
  console.log(`  ${relative(app, path)}${path === node ? ' (with node.entitlements.plist)' : ''}`)
  if (!dryRun) execFileSync(program, args, { stdio: 'inherit' })
}
if (process.platform === 'darwin' && !dryRun) execFileSync('codesign', ['--verify', '--strict', node], { stdio: 'inherit' })
