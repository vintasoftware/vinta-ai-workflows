#!/usr/bin/env node
/**
 * Stages what a released Maestro Desktop carries into `runtime/`, which
 * `tauri.conf.json` bundles as a resource:
 *
 *   runtime/node/bin/node            (runtime/node/node.exe on Windows)
 *   runtime/maestro/dist/cli/bin.js  maestro, built, with its production node_modules
 *   runtime/vinta-ai-workflows/      the skills installer (`vinta-ai-workflows.mjs`, its
 *                                    skills and schemas), which a project's page runs
 *                                    to install the bootstrap skills (maestro SPEC §21.6)
 *
 * The Node is the one running this script unless `--node` names another, and it
 * must be Node 22: maestro's native modules (node-pty, better-sqlite3) are
 * installed for the Node and the platform that stage them, so the build machine
 * of each platform stages its own. The app, maestro and the skills installer
 * share one version; this script refuses a maestro whose version differs from
 * the app's.
 *
 * `--dry-run` prints the plan and touches nothing. Running it again replaces
 * `runtime/` (everything in it but README.md) with a fresh copy, so it is
 * idempotent.
 *
 *   node scripts/stage-runtime.mjs [--dry-run] [--node <path>] [--skip-build]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))
const app = resolve(here, '..')
const workspace = resolve(app, '..', '..')
const maestro = join(workspace, 'packages', 'vinta-ai-maestro')
const runtime = join(app, 'runtime')

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    node: { type: 'string' },
    'skip-build': { type: 'boolean', default: false },
  },
})
const dryRun = values['dry-run']
const node = resolve(values.node ?? process.execPath)

/** Every path under `dir`, without following links. */
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    yield path
    if (entry.isDirectory()) yield* walk(path)
  }
}

function fail(message) {
  console.error(`stage-runtime: ${message}`)
  process.exit(1)
}

const nodeVersion = execFileSync(node, ['--version'], { encoding: 'utf8' }).trim()
if (!/^v22\./.test(nodeVersion)) fail(`the bundled Node must be 22, and ${node} is ${nodeVersion}`)

const appVersion = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version
const maestroVersion = JSON.parse(readFileSync(join(maestro, 'package.json'), 'utf8')).version
if (appVersion !== maestroVersion) fail(`the app is ${appVersion} and maestro is ${maestroVersion}: they ship in lockstep`)

const workflowsVersion = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')).version
if (appVersion !== workflowsVersion) fail(`the app is ${appVersion} and vinta-ai-workflows is ${workflowsVersion}: they ship in lockstep`)
/** What the installer reads at runtime: itself, its version, and what it copies into a project. */
const WORKFLOWS_FILES = ['vinta-ai-workflows.mjs', 'package.json', 'skills', 'schemas']

const nodeTarget = process.platform === 'win32' ? join(runtime, 'node', 'node.exe') : join(runtime, 'node', 'bin', 'node')
const maestroTarget = join(runtime, 'maestro')
const workflowsTarget = join(runtime, 'vinta-ai-workflows')

const plan = [
  `node ${nodeVersion} from ${node}`,
  `  -> ${nodeTarget}`,
  values['skip-build'] ? 'maestro: using its existing dist/' : 'maestro: pnpm --filter vinta-ai-maestro build',
  `maestro ${maestroVersion} with production dependencies (pnpm deploy --prod, hoisted, no symlinks)`,
  `  -> ${maestroTarget}`,
  `vinta-ai-workflows ${workflowsVersion}: ${WORKFLOWS_FILES.join(', ')}`,
  `  -> ${workflowsTarget}`,
]
console.log(`stage-runtime${dryRun ? ' (dry run, nothing written)' : ''}:\n  ${plan.join('\n  ')}`)
if (dryRun) process.exit(0)

for (const entry of readdirSync(runtime)) {
  if (entry !== 'README.md') rmSync(join(runtime, entry), { recursive: true, force: true })
}

mkdirSync(dirname(nodeTarget), { recursive: true })
copyFileSync(node, nodeTarget)
if (process.platform !== 'win32') chmodSync(nodeTarget, 0o755)

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const run = (args) => execFileSync(pnpm, args, { cwd: workspace, stdio: 'inherit', shell: process.platform === 'win32' })
if (!values['skip-build']) run(['--filter', 'vinta-ai-maestro', 'build'])
if (!existsSync(join(maestro, 'dist', 'cli', 'bin.js'))) fail('maestro has no dist/cli/bin.js: build it first')
// --legacy: the workspace does not inject workspace packages; legacy deploy copies maestro's one
// (vinta-ai-maestro-tab) in as a real directory.
// node-linker=hoisted: real directories, because Tauri copies resources without their symlinks,
// and pnpm's default layout is made of them.
run(['--filter', 'vinta-ai-maestro', 'deploy', '--prod', '--legacy', '--config.node-linker=hoisted', maestroTarget])

for (const entry of WORKFLOWS_FILES) {
  cpSync(join(workspace, entry), join(workflowsTarget, entry), { recursive: true, dereference: true })
}

// What is left as a link is a `.bin` shim, which nothing at runtime uses. Any other link would
// arrive in the bundle as nothing, so it stops the staging.
const links = []
for (const path of [...walk(maestroTarget), ...walk(workflowsTarget)]) {
  if (!lstatSync(path).isSymbolicLink()) continue
  if (dirname(path).endsWith(`${sep}.bin`)) rmSync(path)
  else links.push(path)
}
if (links.length > 0) fail(`symlinks the bundle would drop:\n  ${links.join('\n  ')}`)

// Native prebuilds for other platforms. Packages such as better-sqlite3 ship one binary per
// platform (`prebuilds/<platform>-<arch>[...]`), and the bundle needs only this machine's: the
// rest is dead weight, and worse, the AppImage bundler resolves the libraries of every ELF it
// finds, so `linuxmusl-x64.node` failed the Linux build looking for musl's libc. `linuxmusl`
// is not `linux`, so the exact platform match drops it on a glibc build.
const prebuildFor = (name) => {
  const [platform, arch] = name.replace(/\.node$/, '').split('-')
  return platform === process.platform && arch === process.arch
}
const pruned = []
for (const path of [...walk(maestroTarget)]) {
  if (!path.endsWith(`${sep}prebuilds`) || !existsSync(path) || !lstatSync(path).isDirectory()) continue
  for (const entry of readdirSync(path)) {
    if (prebuildFor(entry)) continue
    rmSync(join(path, entry), { recursive: true, force: true })
    pruned.push(join(path, entry).slice(maestroTarget.length + 1))
  }
}
if (pruned.length > 0) console.log(`stage-runtime: dropped ${pruned.length} prebuilds for other platforms`)

// The pruning must not have taken the one binary this platform loads: open a database with the
// staged Node from the staged tree.
const sqlite = spawnSync(
  nodeTarget,
  [
    '-e',
    `const r = require('node:module').createRequire(${JSON.stringify(join(maestroTarget, 'package.json'))}); new (r('better-sqlite3'))(':memory:').prepare('select 1').get()`,
  ],
  { encoding: 'utf8' },
)
if (sqlite.status !== 0) fail(`the staged better-sqlite3 does not load:\n${sqlite.stderr}`)

// The app's own project check, run by the staged pair: proves the runtime starts, and says its version.
// It exits non-zero when the folder is not a set-up project; the report is on stdout either way.
const report = spawnSync(nodeTarget, [join(maestroTarget, 'dist', 'cli', 'bin.js'), 'doctor', '--project', '--json', '--repo', workspace], {
  encoding: 'utf8',
})
const line = report.stdout.trim().split('\n').pop() ?? ''
const staged = line.startsWith('{') ? JSON.parse(line).maestroVersion : undefined
if (staged !== appVersion) fail(`the staged maestro reports ${staged}, expected ${appVersion}`)
// And the installer, by the same Node: `list` reads its skills and its version.
const listed = spawnSync(nodeTarget, [join(workflowsTarget, 'vinta-ai-workflows.mjs'), 'list'], { encoding: 'utf8' })
if (listed.status !== 0 || !listed.stdout.includes('vinta-bootstrap-ai-tools')) {
  fail(`the staged vinta-ai-workflows did not list its skills:\n${listed.stderr}`)
}
console.log(`stage-runtime: staged maestro ${staged} and vinta-ai-workflows ${workflowsVersion} on node ${nodeVersion}`)
