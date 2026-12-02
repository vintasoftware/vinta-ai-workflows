/**
 * A worktree's installed dependencies, kept in step with the tree checked out
 * in it.
 *
 * Every worktree a run creates gets its dependency tree once, at provision:
 * main's `node_modules` copied in, then the project's `setup_cmd`. That tree
 * was installed for the run base. A worktree is then reused, by a merge in the
 * integration worktree or by a later phase in a lane, for a tree whose lockfile
 * may say something else. One observed run had its first phase add test
 * packages, install them in its own lane and pass its gates there, and then
 * fail its wave on "Cannot find package" in every suite: the integration
 * worktree still had the run base's tree. The next wave failed the same way,
 * and both waited for a person to run `npm ci` there and answer retry.
 *
 * So before a worktree is used for a new tree, its dependency inputs — the
 * lockfiles of the common package managers, as the worktree's index has them —
 * are compared with the ones it last installed for, which are recorded in the
 * worktree's own git directory. When they differ, the dependencies are
 * reinstalled and the record moves:
 *
 * - **A JavaScript lockfile that changed is installed from**, with its package
 *   manager's frozen install, in the directory that holds it. `node_modules` is
 *   the tree maestro itself provisions, so maestro refreshes it. A
 *   `node_modules` that is a link (a project pointing it at a shared install
 *   on purpose) is never installed into: the install would write into what
 *   every worktree shares.
 * - **Then the project's `setup_cmd` runs**, when declared — after the installs,
 *   so it sees them. It is already the project's idempotent setup step, run on
 *   every lane recycle, and it is where everything else a project installs
 *   lives: a `.venv`, a bundle, a postinstall step that a fresh install skips.
 *
 * A worktree with no record yet is taken as installed for the tree it has, and
 * recorded. The pool records at provision, which is the moment that is true.
 *
 * Paths and command labels reach the journal, never a file's contents or a
 * package list (§11). `setup_cmd` is named, never quoted: its text can hold a
 * connection string.
 */
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'

import { git } from '../integration/git.ts'
import { redactText } from '../log/index.ts'
import { shellInvocation, spawnOptionsFor } from '../platform/platform.ts'

const exec = promisify(execFile)

/** The frozen install for each JavaScript lockfile, by file name, in precedence order. */
const INSTALLERS: readonly { readonly lockfile: string; readonly cmd: string }[] = [
  { lockfile: 'pnpm-lock.yaml', cmd: 'pnpm install --frozen-lockfile' },
  { lockfile: 'bun.lock', cmd: 'bun install --frozen-lockfile' },
  { lockfile: 'bun.lockb', cmd: 'bun install --frozen-lockfile' },
  { lockfile: 'yarn.lock', cmd: 'yarn install --frozen-lockfile' },
  { lockfile: 'package-lock.json', cmd: 'npm ci' },
  { lockfile: 'npm-shrinkwrap.json', cmd: 'npm ci' },
]

/**
 * Lockfiles only `setup_cmd` can act on. Watched so a phase that adds a Python
 * or Ruby dependency reruns the setup that installs it. Toolchains that fetch
 * on build (`go.sum`, `Cargo.lock`) are left out.
 */
const OTHER_INPUTS: readonly string[] = [
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'pdm.lock',
  'requirements*.txt',
  'Gemfile.lock',
  'composer.lock',
  'mix.lock',
]

/** Every dependency input, as git glob pathspecs at any depth. */
const PATHSPECS = [...INSTALLERS.map(({ lockfile }) => lockfile), ...OTHER_INPUTS].map(
  (name) => `:(glob)**/${name}`,
)

/** Where the record lives, under the worktree's own git directory. */
const RECORD = 'vinta-ai-maestro/dependencies.json'

/** How many changed paths an event names before it stops listing. */
const CHANGED_LIMIT = 20

/** How much of a failed install's stderr is carried. */
const STDERR_LIMIT = 500

/** Dependency inputs by repo-relative path, with their blob ids. */
export type DependencyInputs = ReadonlyMap<string, string>

/** One command a refresh runs: a frozen install in `dir` (`'.'` for the root), or `setup_cmd`. */
export interface RefreshStep {
  /** What the journal calls it: `npm ci`, `pnpm install --frozen-lockfile (apps/web)`, `setup_cmd`. */
  readonly label: string
  readonly cmd: string
  readonly dir: string
}

/** What a refresh did, for the journal. */
export interface DependencyRefresh {
  /** Dependency inputs added, removed or changed since the last install, paths only. */
  readonly changed: readonly string[]
  readonly steps: readonly string[]
  readonly status: 'ok' | 'failed'
  readonly exitCode: number | null
  readonly durationMs: number
}

/**
 * A refresh step that failed: which one, how it ended, and the tail of its
 * stderr, as `LaneSetupError` carries for `setup_cmd`.
 */
export class DependencyRefreshError extends Error {
  constructor(
    readonly where: string,
    readonly step: string,
    readonly exitCode: number | null,
    readonly detail: string,
  ) {
    const how = exitCode === null ? 'was killed' : `exited ${exitCode}`
    super(
      `the dependencies in ${where} could not be refreshed for the tree checked out there: ` +
        `${step} ${how}${detail === '' ? '' : `\n${detail}`}`,
    )
    this.name = 'DependencyRefreshError'
  }
}

/** Runs one command line in `cwd`. Injected in tests. */
export type StepRunner = (cmd: string, cwd: string, env: Readonly<Record<string, string>>) => Promise<void>

const runShell: StepRunner = async (cmd, cwd, env) => {
  const shell = shellInvocation(cmd)
  const pending = exec(shell.file, [...shell.args], {
    cwd,
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
    ...spawnOptionsFor(shell),
  })
  // Nothing can type into a child of a detached daemon.
  pending.child.stdin?.end()
  await pending
}

/** The dependency inputs in the worktree's index: the tree about to be used, a resolution included. */
export async function dependencyInputs(cwd: string): Promise<DependencyInputs> {
  const inputs = new Map<string, string>()
  const out = await git(cwd, ['ls-files', '-s', '-z', '--', ...PATHSPECS], { maxBuffer: 16 * 1024 * 1024 })
  for (const entry of out.split('\0')) {
    // `<mode> <blob> <stage>\t<path>`
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const blob = entry.slice(0, tab).split(' ')[1]
    if (blob !== undefined) inputs.set(entry.slice(tab + 1), blob)
  }
  return inputs
}

async function recordPath(cwd: string): Promise<string> {
  return resolve(cwd, (await git(cwd, ['rev-parse', '--git-path', RECORD])).trim())
}

async function readRecord(cwd: string): Promise<DependencyInputs | null> {
  try {
    const parsed = JSON.parse(await readFile(await recordPath(cwd), 'utf8')) as { inputs?: unknown }
    const inputs = parsed.inputs
    if (typeof inputs !== 'object' || inputs === null) return null
    return new Map(Object.entries(inputs).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return null
  }
}

async function writeRecord(cwd: string, inputs: DependencyInputs): Promise<void> {
  const path = await recordPath(cwd)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({ inputs: Object.fromEntries(inputs) }, null, 2)}\n`)
}

/**
 * Records the worktree as installed for the tree it has, unless it already has
 * a record. The pool calls it at provision; an adopted worktree keeps the
 * record its own run wrote.
 */
export async function recordDependencies(cwd: string): Promise<void> {
  if ((await readRecord(cwd)) !== null) return
  await writeRecord(cwd, await dependencyInputs(cwd))
}

/** Paths whose blob differs between the two, in either direction. */
function changedInputs(before: DependencyInputs, now: DependencyInputs): string[] {
  const paths = new Set<string>()
  for (const [path, blob] of now) if (before.get(path) !== blob) paths.add(path)
  for (const path of before.keys()) if (!now.has(path)) paths.add(path)
  return [...paths].sort()
}

/**
 * What to run for `changed`: one frozen install per directory whose JavaScript
 * lockfile changed and is still there, the highest-precedence lockfile where a
 * directory has several, then `setup_cmd`. `linked` says a directory's
 * `node_modules` is a link, which is never installed into.
 */
function refreshSteps(
  changed: readonly string[],
  now: DependencyInputs,
  setupCmd: string | undefined,
  linked: (dir: string) => boolean = () => false,
): RefreshStep[] {
  const dirs = new Set<string>()
  for (const path of changed) {
    if (INSTALLERS.some(({ lockfile }) => lockfile === posix.basename(path))) dirs.add(posix.dirname(path))
  }
  const steps: RefreshStep[] = []
  for (const dir of [...dirs].sort()) {
    if (linked(dir)) continue
    const installer = INSTALLERS.find(({ lockfile }) => now.has(dir === '.' ? lockfile : `${dir}/${lockfile}`))
    if (installer === undefined) continue
    steps.push({ label: dir === '.' ? installer.cmd : `${installer.cmd} (${dir})`, cmd: installer.cmd, dir })
  }
  if (setupCmd !== undefined && changed.length > 0) steps.push({ label: 'setup_cmd', cmd: setupCmd, dir: '.' })
  return steps
}

export interface RefreshOptions {
  /** The worktree. */
  readonly path: string
  /** Its environment, applied to every step as `setup_cmd` gets it at provision. */
  readonly env: Readonly<Record<string, string>>
  /** What an error calls the worktree: `the integration worktree`, `lane "<name>"`. */
  readonly where: string
  /** The project's `setup_cmd`, as amended. */
  readonly setupCmd?: string
  /** Told once a refresh has run, ok or failed. Not told when nothing changed. */
  readonly onRefresh?: (refresh: DependencyRefresh) => void
  readonly run?: StepRunner
}

/**
 * Reinstalls the worktree's dependencies when its dependency inputs moved since
 * the last install, then records them. Returns what ran, or null when nothing
 * had to.
 *
 * A failed step throws `DependencyRefreshError` and leaves the record where it
 * was, so the next use of the worktree tries again. Inputs that changed with
 * nothing to run for them (a `uv.lock` in a project with no `setup_cmd`) are
 * recorded, since asking again would find nothing new to run either.
 */
export async function refreshDependencies(options: RefreshOptions): Promise<DependencyRefresh | null> {
  const { path, env } = options
  const now = await dependencyInputs(path)
  const before = await readRecord(path)
  if (before === null) {
    await writeRecord(path, now)
    return null
  }
  const changed = changedInputs(before, now)
  if (changed.length === 0) return null
  const linkedDirs = new Set<string>()
  for (const dir of new Set(changed.map((file) => posix.dirname(file)))) {
    const entry = await lstat(join(path, dir, 'node_modules')).catch(() => null)
    if (entry?.isSymbolicLink() === true) linkedDirs.add(dir)
  }
  const steps = refreshSteps(changed, now, options.setupCmd, (dir) => linkedDirs.has(dir))
  if (steps.length === 0) {
    await writeRecord(path, now)
    return null
  }

  const run = options.run ?? runShell
  const started = Date.now()
  const listed = changed.slice(0, CHANGED_LIMIT)
  const labels = steps.map((step) => step.label)
  for (const step of steps) {
    try {
      await run(step.cmd, join(path, step.dir), env)
    } catch (error) {
      const exitCode = exitCodeOf(error)
      options.onRefresh?.({
        changed: listed,
        steps: labels,
        status: 'failed',
        exitCode,
        durationMs: Date.now() - started,
      })
      throw new DependencyRefreshError(options.where, step.label, exitCode, stderrTail(error))
    }
  }
  await writeRecord(path, now)
  const refresh: DependencyRefresh = {
    changed: listed,
    steps: labels,
    status: 'ok',
    exitCode: 0,
    durationMs: Date.now() - started,
  }
  options.onRefresh?.(refresh)
  return refresh
}

/** A failed child's exit code, or null where it was killed by a signal. */
function exitCodeOf(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'number' ? code : null
}

/** The last of a failed child's stderr, bounded and redacted, or '' where it said nothing. */
function stderrTail(error: unknown): string {
  const raw = (error as { stderr?: unknown } | null)?.stderr
  const text = typeof raw === 'string' ? raw.trimEnd() : ''
  return redactText(text.length <= STDERR_LIMIT ? text : `…${text.slice(-STDERR_LIMIT)}`)
}
