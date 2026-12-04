/**
 * `vinta-ai-maestro doctor` — §13.5.
 *
 * The argument for this command is its design brief: nearly every failure this
 * system can have at minute zero is in one list, and discovering them one at a
 * time across a half-started run is the worst way to learn them. So the doctor
 * runs *every* check even after one fails, and reports the whole list at once.
 *
 * Three rules shape what a check may say.
 *
 * **A check reports; it never repairs.** Authentication in particular is the
 * user's to perform (§2, §7): nothing here runs a login flow, reads a
 * credential store, or prompts for a secret. It delegates to each adapter's
 * `preflight()` and prints the command *the user* runs.
 *
 * **fail means a run cannot start; warn means it will start degraded.** A lane
 * whose forked database has no `reset_cmd` is the canonical warn — the run is
 * fine, the lane is simply single-use and gets re-provisioned instead of reset
 * (§8). Collapsing the two would either block runs that work or hide the
 * degradation until wave 2.
 *
 * **A check line carries opaque identifiers and paths only** (§11) — harness
 * ids, lane names, byte counts. No repository contents, no command output, no
 * credential, ever. Probe stdout is used for a verdict and then dropped rather
 * than quoted into a message.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { probeCodegen } from '../codegen/determinism.ts'
import type { HarnessAdapter } from '../harness/adapter.ts'
import { ClaudeCodeAdapter } from '../harness/claude-code.ts'
import { CodexAdapter } from '../harness/codex.ts'
import { OpencodeAdapter } from '../harness/opencode.ts'
import {
  describeWorktrees,
  integrationName,
  laneNames,
  shrinkRemedy,
  worktreeCount,
} from '../lanes/count.ts'
import { estimateLaneBytes, probePoolDisk } from '../lanes/disk.ts'
import { createdbOf, dropdbOf, serverFlags } from '../lanes/database.ts'
import { DatabaseCommandError, runDatabaseCommand } from '../lanes/db-command.ts'
import type { ProjectSpec } from '../lanes/pool.ts'
import { readSummary, resetPlan } from '../lanes/summary.ts'
import { commandInvocation, spawnOptionsFor } from '../platform/platform.ts'
import { isJudgeGate, type Workflow } from '../types.ts'
import { JUDGED_HARNESSES, type AgentPermission } from '../harness/permissions.ts'
import type { SystemOne } from '../system-one/config.ts'
import { PROBE_QUESTION } from '../system-one/adapter.ts'
import { findLeftovers, type LeftoverDeps } from '../run/leftovers.ts'
import { openJournal } from '../journal/journal.ts'
import { storeFor } from '../cli/paths.ts'
import { describeUnscopedGate, unscopedGates } from '../config/resolve.ts'
import { loadProjectConfig, type ProjectConfig } from '../config/project-config.ts'
import { quoteCommand, readCiCommands, uncoveredCommands } from './ci.ts'

const run = promisify(execFile)

export type HarnessId = Workflow['defaults']['harness']

export type CheckStatus = 'pass' | 'warn' | 'fail'

export interface CheckResult {
  /** Stable, opaque check identifier — safe to log and to assert on. */
  readonly id: string
  /** One scannable line. Identifiers and paths only. */
  readonly label: string
  readonly status: CheckStatus
  /** The exact command the *user* runs. Present on warn and fail only. */
  readonly remedy?: string
}

export interface DoctorReport {
  readonly checks: readonly CheckResult[]
  readonly ok: boolean
  readonly exitCode: 0 | 1
}

/** Binary paths, so a machine's PATH is never what decides a check's answer. */
export interface DoctorBins {
  readonly git?: string
  readonly docker?: string
  readonly harness?: Partial<Record<HarnessId, string>>
}

export interface DoctorOptions {
  readonly workflow: Workflow
  /** The main checkout the lanes will be worktrees of. */
  readonly repoPath: string
  /** Directory the lane worktrees will be created under. */
  readonly poolRoot: string
  /** Defaults to `<repoPath>/.vinta-ai-workflows/worktrees`. */
  readonly summaryDir?: string
  /** Overrides the per-lane disk estimate (`estimateLaneBytes`). */
  readonly perLaneBytes?: number
  /** How long the database-command probe may take. Defaults to 15 seconds. */
  readonly databaseProbeTimeoutMs?: number
  /** Present when the project's databases are known; decides whether compose is needed. */
  readonly project?: ProjectSpec
  /**
   * The run a resume is about to pick up, when this is a resume's preflight.
   *
   * It changes one answer: a phase branch checked out in *this* run's own lane
   * is not a leftover blocking the run, it is the work the resume exists to
   * carry on. Absent — a fresh run, or `doctor` asked about one — every held
   * phase branch is somebody else's, which is the only correct reading there.
   */
  readonly resumeRunId?: string
  readonly bins?: DoctorBins
  /** The operator's `--permission`. Only `judged` changes an answer here. */
  readonly permission?: AgentPermission
  /** The operator's `--system-one` (§17). */
  readonly systemOne?: SystemOne
  /** How leftovers of finished runs are looked for. Tests only. */
  readonly leftovers?: LeftoverDeps
  /**
   * `doctor --codegen`: run each codegen generator twice in the checkout to
   * flag output that is not deterministic, and against HEAD to flag outputs
   * already stale there (`src/codegen/determinism.ts`). Off by default: it
   * runs the project's generators, which a preflight should not.
   */
  readonly codegen?: boolean
  /**
   * Describe §9.1's OS notification channel. The `doctor` command asks for
   * it; a run's preflight does not, so a macOS warning is not printed on
   * every run.
   */
  readonly notifications?: boolean
  /** The OS whose notification channel is described. Injected for tests. */
  readonly platform?: NodeJS.Platform
}

const PROBE_TIMEOUT_MS = 10_000

/** `git worktree remove` — what `LanePool.recycle` needs — landed in 2.17. */
const MIN_GIT = [2, 17, 0] as const

const INSTALL_GIT = 'install git 2.17 or newer (macOS: brew install git)'
const INSTALL_COMPOSE = 'install Docker Desktop, or the docker compose plugin'

interface ProbeOutcome {
  readonly ok: boolean
  /** Used for a verdict and then dropped. Never quoted into a check line. */
  readonly output: string
}

async function probeCommand(
  bin: string,
  args: readonly string[],
  cwd?: string,
): Promise<ProbeOutcome> {
  try {
    // The same seam a run uses, so the doctor probes the path a run takes: on
    // Windows a CLI installed by npm is a `.cmd` shim, unreachable without it.
    const invocation = commandInvocation(bin, args)
    const { stdout } = await run(invocation.file, [...invocation.args], {
      ...(cwd === undefined ? {} : { cwd }),
      timeout: PROBE_TIMEOUT_MS,
      ...spawnOptionsFor(invocation),
    })
    return { ok: true, output: stdout }
  } catch {
    return { ok: false, output: '' }
  }
}

/**
 * An adapter's `hint` is a fixed command string by contract, but it is the one
 * field here sourced from another module, so it is clamped to a single short
 * line before it reaches the report.
 */
const asRemedy = (hint: string | undefined, fallback: string): string => {
  const first = hint?.split('\n')[0]?.trim()
  return first === undefined || first.length === 0 ? fallback : first.slice(0, 200)
}

const pass = (id: string, label: string): CheckResult => ({ id, label, status: 'pass' })

const flag = (
  id: string,
  label: string,
  status: 'warn' | 'fail',
  remedy: string,
): CheckResult => ({ id, label, status, remedy })

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

/** Every harness this workflow could dispatch to: the default plus every override. */
export function referencedHarnesses(workflow: Workflow): readonly HarnessId[] {
  const ids = new Set<HarnessId>([workflow.defaults.harness])
  for (const node of workflow.nodes) if (node.harness) ids.add(node.harness)
  return [...ids]
}

const adapterFor = (id: HarnessId, bin: string | undefined): HarnessAdapter => {
  const options = bin === undefined ? {} : { bin }
  switch (id) {
    case 'claude-code':
      return new ClaudeCodeAdapter(options)
    case 'codex':
      return new CodexAdapter(options)
    case 'opencode':
      return new OpencodeAdapter(options)
  }
}

export async function checkHarness(id: HarnessId, bin: string | undefined): Promise<CheckResult> {
  const check = `harness:${id}`
  let result
  try {
    result = await adapterFor(id, bin).preflight()
  } catch {
    // A preflight that throws is indistinguishable from a broken install for
    // the purpose of starting a run, and the run must not start either way.
    return flag(check, `harness ${id}: preflight failed`, 'fail', `install or reinstall ${id}`)
  }

  if (!result.installed) {
    return flag(
      check,
      `harness ${id}: not installed`,
      'fail',
      asRemedy(result.hint, `install the ${id} CLI`),
    )
  }
  if (!result.authenticated) {
    // §7: preflight is a hard gate. The daemon never logs in on the user's behalf.
    return flag(
      check,
      `harness ${id}: installed but not authenticated`,
      'fail',
      asRemedy(result.hint, `log in to ${id}`),
    )
  }
  const version = result.version === undefined ? '' : ` (${result.version})`
  return pass(check, `harness ${id}: installed and authenticated${version}`)
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

const parseGitVersion = (output: string): readonly [number, number, number] | null => {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

const atLeast = (
  found: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean => {
  for (let i = 0; i < 3; i += 1) {
    const a = found[i] ?? 0
    const b = min[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/**
 * §9.1's OS channel: what it goes through, and what it needs from the person.
 * Never a failure — a run without notifications still runs — but on macOS a
 * warning, because the channel is silent until Script Editor may notify, and
 * nothing else would ever say so.
 */
export async function checkNotifications(platform: NodeJS.Platform = process.platform): Promise<CheckResult> {
  const id = 'notifications'
  if (platform === 'darwin') {
    return flag(
      id,
      'OS notifications: through osascript, which macOS shows as Script Editor',
      'warn',
      'run `vinta-ai-maestro notify --test`; if nothing appears, allow Script Editor in System Settings → Notifications (Focus rules apply to it too)',
    )
  }
  if (platform === 'win32') return pass(id, 'OS notifications: Windows PowerShell toasts')
  if (platform === 'linux') {
    const probe = await probeCommand('notify-send', ['--version'])
    return probe.ok
      ? pass(id, 'OS notifications: notify-send')
      : flag(id, 'OS notifications: notify-send not found', 'warn', 'install libnotify (notify-send) to be notified when a run needs you')
  }
  return flag(id, `OS notifications: none on ${platform}`, 'warn', 'keep a maestro page open to see what is waiting')
}

export async function checkGit(bin: string): Promise<CheckResult> {
  const probe = await probeCommand(bin, ['--version'])
  if (!probe.ok) return flag('git:present', 'git: not found', 'fail', INSTALL_GIT)

  const found = parseGitVersion(probe.output)
  if (found === null) return flag('git:present', 'git: version unreadable', 'fail', INSTALL_GIT)
  if (!atLeast(found, MIN_GIT)) {
    return flag(
      'git:present',
      `git: ${found.join('.')} is older than ${MIN_GIT.join('.')}`,
      'fail',
      INSTALL_GIT,
    )
  }
  return pass('git:present', `git: ${found.join('.')}`)
}

/**
 * Worktrees are asked about rather than assumed: a checkout can be a valid
 * repository and still refuse `git worktree` (a linked worktree of a worktree,
 * a repo whose `.git` is a file pointing somewhere gone, a wrapper on PATH
 * that is not really git). A pool of lanes is nothing but worktrees, so this
 * is the difference between failing now and failing at lane 1.
 */
async function checkWorktrees(bin: string, repoPath: string): Promise<CheckResult> {
  const probe = await probeCommand(bin, ['worktree', 'list', '--porcelain'], repoPath)
  return probe.ok
    ? pass('git:worktrees', 'git worktrees: usable')
    : flag(
        'git:worktrees',
        'git worktrees: unusable in this checkout',
        'fail',
        `run: git -C ${repoPath} worktree list`,
      )
}

// ---------------------------------------------------------------------------
// compose
// ---------------------------------------------------------------------------

/**
 * Compose is only a requirement when a database is *delivered* by it. A project
 * with an external or file-delivered database must never fail this check for a
 * tool it will not invoke.
 */
export const needsCompose = (project: ProjectSpec | undefined): boolean =>
  project !== undefined &&
  [project.databases.dev, project.databases.test].some((db) => db?.delivery === 'compose')

async function checkCompose(bin: string, required: boolean): Promise<CheckResult> {
  if (!required) return pass('compose', 'docker compose: not required by this project')
  const probe = await probeCommand(bin, ['compose', 'version'])
  return probe.ok
    ? pass('compose', 'docker compose: available')
    : flag('compose', 'docker compose: unavailable', 'fail', INSTALL_COMPOSE)
}

// ---------------------------------------------------------------------------
// shared servers
// ---------------------------------------------------------------------------

/** How long a shared server has to accept a connection before it is unreachable. */
const REACH_TIMEOUT_MS = 2_000

/** Ports for the schemes a project is likely to point a shared service at. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'postgres:': 5432,
  'postgresql:': 5432,
  'redis:': 6379,
  'rediss:': 6380,
  'amqp:': 5672,
  'amqps:': 5671,
  'mysql:': 3306,
  'mongodb:': 27017,
  'http:': 80,
  'https:': 443,
}

/** Every shared server this project connects to but does not start. */
export function sharedServers(project: ProjectSpec | undefined): { label: string; url: string }[] {
  if (project === undefined) return []
  const found: { label: string; url: string }[] = []

  for (const [role, db] of Object.entries(project.databases)) {
    // A compose-delivered database is booted *by the lane*, so it is correctly
    // unreachable now; a file-delivered one is a path, not an address.
    if (db?.engine === 'postgres' && db.delivery === 'external') {
      found.push({ label: `database ${role}`, url: db.serverUrl })
    }
  }
  for (const service of project.services ?? []) {
    // A service with no URL *is* its namespace — an object-storage prefix has
    // no address to connect to.
    if (service.url !== undefined) found.push({ label: `service ${service.id}`, url: service.url })
  }
  return found
}

/**
 * Whether a shared server answers.
 *
 * A TCP connect, not a protocol handshake: the question is whether the thing a
 * lane is about to connect to is listening, and this package has no client for
 * postgres, redis, rabbit or the rest — nor should it grow four.
 */
async function reachable(url: string): Promise<boolean> {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return false
  }
  const port = target.port === '' ? DEFAULT_PORTS[target.protocol] : Number(target.port)
  if (port === undefined || !Number.isInteger(port)) return false
  const host = target.hostname === '' ? '127.0.0.1' : target.hostname

  return await new Promise<boolean>((resolve) => {
    const socket = connect({ host, port });
    const settle = (answer: boolean): void => {
      socket.destroy()
      resolve(answer)
    }
    socket.setTimeout(REACH_TIMEOUT_MS)
    socket.once('connect', () => {
      settle(true)
    })
    socket.once('timeout', () => {
      settle(false)
    })
    socket.once('error', () => {
      settle(false)
    })
  })
}

/**
 * The shared servers, probed.
 *
 * Without this, a `doctor` pass meant "the binaries are here and the disk
 * fits", and a project whose Postgres lives in some other checkout's compose
 * stack could pass it and then die on the very first `createdb` with a libpq
 * connection error — before a single worktree existed. A preflight that cannot
 * see the one hard dependency of every lane is checking the easy half.
 *
 * The address is named, because "a server did not answer" is not something
 * anyone can act on and `postgres://localhost:5432` is.
 */
async function checkServers(project: ProjectSpec | undefined): Promise<CheckResult[]> {
  const servers = sharedServers(project)
  if (servers.length === 0) {
    return [pass('servers', 'shared servers: none declared by this project')]
  }
  return await Promise.all(
    servers.map(async ({ label, url }) =>
      (await reachable(url))
        ? pass(`server:${label}`, `${label}: ${url} answers`)
        : flag(
            `server:${label}`,
            `${label}: nothing is listening on ${url}`,
            'fail',
            'start the shared stack this project connects to — a project.prepare_cmd is the ' +
              'place to do that automatically',
          ),
    ),
  )
}

/**
 * Whether the commands that create lane databases can authenticate.
 *
 * `checkServers` only proves something is listening, and a password challenge
 * is an answer: a run whose `dropdb` had no password passed it, then waited on
 * a prompt nobody could answer. This runs the effective `dropdb_cmd` itself —
 * `--if-exists` against a name that cannot exist, so it changes nothing — with
 * stdin closed and a short timeout. A server that does not answer is left to
 * `checkServers`; reporting it twice would blame a password for a dead port.
 */
async function checkDatabaseCommands(
  project: ProjectSpec | undefined,
  timeoutMs: number,
  repoPath: string,
): Promise<CheckResult[]> {
  if (project === undefined) return []
  const probes: Promise<CheckResult>[] = []
  for (const [role, db] of Object.entries(project.databases)) {
    if (db?.engine !== 'postgres' || db.delivery !== 'external') continue
    const check = `database-commands:${role}`
    probes.push(
      (async () => {
        if (!(await reachable(db.serverUrl))) {
          return pass(check, `database ${role}: ${dropdbOf(db)} not probed — the server is not up`)
        }
        const probe = `${db.name}_wt_doctor_probe`
        const command = `${dropdbOf(db)} ${serverFlags(db.serverUrl)}--if-exists ${probe}`
        try {
          await runDatabaseCommand(command, { cwd: repoPath, timeoutMs })
          return pass(check, `database ${role}: ${dropdbOf(db)} authenticates`)
        } catch (error) {
          const detail =
            error instanceof DatabaseCommandError
              ? error.timedOut
                ? 'timed out'
                : (error.detail.split('\n').pop() ?? 'failed')
              : 'failed'
          return flag(
            check,
            `database ${role}: \`${command}\` ${detail} — most likely no password is available`,
            'fail',
            'set PGPASSWORD or ~/.pgpass, or set database `dropdb_cmd` / `createdb_cmd` ' +
              `(now \`${dropdbOf(db)}\` / \`${createdbOf(db)}\`) to a command that needs none, ` +
              'e.g. `docker compose exec -T db dropdb`',
          )
        }
      })(),
    )
  }
  return await Promise.all(probes)
}

// ---------------------------------------------------------------------------
// disk
// ---------------------------------------------------------------------------

const size = (bytes: number): string =>
  bytes < 1024 ** 3
    ? `${Math.round(bytes / 1024 ** 2)} MiB`
    : `${(bytes / 1024 ** 3).toFixed(1)} GiB`

/**
 * §8: the worktrees the run will create, counted by `count.ts` exactly as the
 * pool counts them — lanes (one per crew member on a staffed run), the
 * integration worktree, spare-crew headroom — less what a resume adopts.
 *
 * The adoption half is why this is not `capacity + 1` any more. A resume
 * whose every worktree was still on disk was refused for want of 38 GiB while
 * the pool, which counts only what it creates, would have asked for nothing.
 */
async function checkDisk(
  options: DoctorOptions,
  gitBin: string,
  adopted: () => Promise<number>,
): Promise<CheckResult> {
  const { workflow } = options
  const count = worktreeCount(workflow, await adopted())
  const what = describeWorktrees(count)
  if (count.creating === 0) {
    return pass('disk', `disk: ${what} — nothing new to provision`)
  }
  const perLane =
    options.perLaneBytes ??
    (await estimateLaneBytes({
      repoPath: options.repoPath,
      baseRef: workflow.base_branch,
      git: gitBin,
      ...(options.project?.envFiles === undefined ? {} : { envFiles: options.project.envFiles }),
    }))
  const probe = await probePoolDisk(options.poolRoot, perLane, count.creating)
  const need = `${what} — ${count.creating} new need ${size(probe.requiredBytes)}`
  if (probe.fits) return pass('disk', `disk: ${need}, ${size(probe.availableBytes)} free`)
  return flag(
    'disk',
    `disk: ${need}, only ${size(probe.availableBytes)} free`,
    'fail',
    `free ${size(probe.requiredBytes - probe.availableBytes)} on the volume holding ${options.poolRoot}, ` +
      `or ${shrinkRemedy(workflow)}`,
  )
}

/**
 * How many of the run's up-front worktrees a resume will take over: those of
 * its names standing under the lane root as linked worktrees.
 *
 * The filesystem is asked, for the reason `adoptedLaneBranches` gives, and a
 * worktree on a detached HEAD counts — it holds no branch, but it holds bytes
 * the pool will not spend again. Whether the pool really adopts each one is its
 * own stricter question; one it refuses stops the resume with a reason of its
 * own, so an overcount here never lets a run start that should not.
 */
async function adoptedWorktreeCount(options: DoctorOptions, runId: string): Promise<number> {
  const names = [...laneNames(options.workflow, runId), integrationName(runId)]
  const linked = await Promise.all(
    names.map((name) =>
      stat(join(options.poolRoot, name, '.git')).then(
        (entry) => entry.isFile(),
        () => false,
      ),
    ),
  )
  return linked.filter(Boolean).length
}

// ---------------------------------------------------------------------------
// lane summaries
// ---------------------------------------------------------------------------

/**
 * Every already-provisioned lane, read back from the summary on disk — the
 * contract file, never the in-memory pool (see `summary.ts`).
 */
async function checkLaneSummaries(summaryDir: string): Promise<readonly CheckResult[]> {
  let entries: string[]
  try {
    entries = await readdir(summaryDir)
  } catch {
    return [pass('lanes', 'lane summaries: none yet — lanes will be provisioned fresh')]
  }

  const names = entries.filter((entry) => entry.endsWith('.yaml')).map((e) => e.slice(0, -5)).sort()
  if (names.length === 0) {
    return [pass('lanes', 'lane summaries: none yet — lanes will be provisioned fresh')]
  }

  return await Promise.all(names.map((name) => checkLaneSummary(summaryDir, name)))
}

/**
 * A schema failure as `field: complaint` pairs, or null when the file did not
 * parse at all.
 *
 * **Paths and messages only, never the value that failed** (§11). A field path
 * is the schema's own vocabulary and a message is its own text — neither can
 * carry repository content, which the received value very much can: a summary
 * holds database names, connection variables and filesystem paths.
 */
function schemaComplaints(error: unknown): string | null {
  const issues = (error as { issues?: readonly { path?: readonly PropertyKey[]; message?: string }[] })
    .issues
  if (!Array.isArray(issues) || issues.length === 0) return null

  return issues
    .slice(0, 5)
    .map((issue) => `${(issue.path ?? []).map(String).join('.') || '(root)'}: ${issue.message ?? 'invalid'}`)
    .join('; ')
}

async function checkLaneSummary(summaryDir: string, name: string): Promise<CheckResult> {
  const check = `lane:${name}`
  let summary
  try {
    summary = await readSummary(summaryDir, name)
  } catch (error) {
    // "unreadable" was true and useless. A summary fails to read for two very
    // different reasons — the file is gone or malformed, or it parses and one
    // field is wrong — and only the second is repairable. Naming the fields
    // turns a lane you would have thrown away into one you can fix, which
    // matters because throwing it away takes its forked databases with it.
    const detail = schemaComplaints(error)
    return flag(
      check,
      detail === null
        ? `lane ${name}: summary unreadable`
        : `lane ${name}: summary does not match the schema — ${detail}`,
      'warn',
      detail === null
        ? `delete ${summaryDir}/${name}.yaml and re-provision the lane`
        : `fix those fields in ${summaryDir}/${name}.yaml, or delete it and re-provision the lane`,
    )
  }

  // A single forked database without a reset makes the whole lane single-use.
  return resetPlan(summary).reusable
    ? pass(check, `lane ${name}: reusable — every forked database has a reset_cmd`)
    : flag(
        check,
        `lane ${name}: single-use — a forked database has no reset_cmd, ` +
          'so it will be re-provisioned between phases rather than reset',
        'warn',
        `record a reset_cmd for the forked database in ${summaryDir}/${name}.yaml, ` +
          'or accept the re-provisioning cost',
      )
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/**
 * Runs every check and reports all of them. Checks are independent, so they run
 * concurrently and a failure never short-circuits the ones after it — reporting
 * the whole list at once is the entire point of the command.
 */
// ---------------------------------------------------------------------------
// held branches — a previous run's worktrees make this one impossible
// ---------------------------------------------------------------------------

/**
 * Phase branches that another worktree already has checked out.
 *
 * Lane directories are named per *run* (`<run-id>-crew-2-tier3`) and phase
 * branches are named per *workflow* (`plan/<id>/phase-p0`). So a run that fails
 * leaves worktrees holding branch names the next run of the same workflow will
 * try to cut — and git refuses to check out a branch a second worktree already
 * holds. Nothing cleans those up: `purge` deletes run state under
 * `.vinta-ai-maestro/runs/`, and lane worktrees are not there.
 *
 * The failure without this check is `git_branch` failing per node, after lanes
 * have been provisioned, with the lane acquired and no branch event to show for
 * it. It is diagnosable only by running `git worktree list` and noticing an old
 * run's directory — which is not a thing the tool should ask of anyone.
 *
 * A `fail`: the run cannot cut the branches it needs.
 *
 * **Except on a resume, where the holder may be the run being resumed.** The
 * integrator puts a lane on `plan/<id>/phase-<n>` for the duration of a phase,
 * so a run killed mid-phase — the kill a resume is for — leaves its own lanes
 * holding exactly these branches. Read as clashes they turn the preflight of
 * every `run --resume` into a wall of failures whose remedy,
 * `worktree remove --force`, destroys the uncommitted work the resume was
 * about to adopt. `adopted` is how those are told apart.
 */
async function checkHeldBranches(
  bin: string,
  repoPath: string,
  workflow: Workflow,
  /** Branch → lane name, for lanes belonging to the run a resume will adopt. */
  adopted: ReadonlyMap<string, string>,
): Promise<readonly CheckResult[]> {
  const probe = await probeCommand(bin, ['worktree', 'list', '--porcelain'], repoPath)
  // `checkWorktrees` already reports an unusable checkout; saying it twice adds
  // nothing, and a missing listing is not evidence of a held branch.
  if (!probe.ok) return []

  // `worktree list --porcelain` is stanzas of `key value` lines separated by
  // blank lines, each opening with `worktree <path>`.
  const held = new Map<string, string>()
  let path = ''
  for (const line of probe.output.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
    else if (line.startsWith('branch ')) {
      const branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
      if (branch !== '') held.set(branch, path)
    }
  }

  const wanted = workflow.nodes.map((node) => `plan/${workflow.id}/phase-${node.id}`)
  const clashes = wanted.filter((branch) => held.has(branch) && !adopted.has(branch))
  if (clashes.length === 0) {
    const mine = wanted.filter((branch) => adopted.has(branch))
    return [
      pass(
        'branches',
        mine.length === 0
          ? `phase branches: none held by another worktree`
          : `phase branches: ${mine.length} held by this run’s own lanes, which the resume adopts`,
      ),
    ]
  }

  // One line per clash, each naming the directory to remove. A single summary
  // line would make the operator run `git worktree list` themselves, which is
  // the step this check exists to remove.
  return clashes.map((branch) =>
    flag(
      `branch:${branch}`,
      `${branch}: already checked out in ${held.get(branch) as string}`,
      'fail',
      `git -C ${repoPath} worktree remove --force ${held.get(branch) as string}`,
    ),
  )
}

/**
 * The lane directories of the run a resume will adopt, by the branch each one
 * currently holds.
 *
 * Read from the lane root outwards, never by matching the paths `git worktree
 * list` prints against the ones this process builds — the trap `reap` and
 * `LanePool` both document: git prints posix paths on every platform while Node
 * hands back the platform's, so on Windows the comparison loses to drive-letter
 * case, separators and 8.3 short names. Silently, and in the direction that
 * calls every lane somebody else's — which here would restore the whole bug.
 *
 * Going this way round there is no second spelling to reconcile. The children of
 * the lane root named for this run are the candidates, the filesystem confirms
 * each is a linked worktree, and each is then asked which branch *it* holds.
 *
 * Whether such a lane can really be adopted is `LanePool`'s question and it
 * asks more (a `wt/<name>` the worktree agrees about); a lane it rejects
 * refuses the resume naming that lane and the reason. That is a better answer
 * than this check telling the operator to force-remove the directory the resume
 * exists to reuse, so a `<run-id>-*` lane is excluded here either way.
 */
async function adoptedLaneBranches(
  bin: string,
  poolRoot: string,
  runId: string,
): Promise<ReadonlyMap<string, string>> {
  let entries: readonly string[]
  try {
    entries = await readdir(poolRoot)
  } catch {
    // No lane root is not a resume with no lanes to adopt — it is a resume whose
    // lanes are gone, and then nothing it holds can be held by one.
    return new Map()
  }

  const found = await Promise.all(
    entries
      .filter((name) => name.startsWith(`${runId}-`))
      .map(async (name): Promise<readonly [string, string] | null> => {
        const path = join(poolRoot, name)
        // A linked worktree carries a `.git` **file** where an ordinary checkout
        // has a directory. The filesystem is asked rather than git, for the
        // reason `reap` gives: the lane root can sit inside the repository, and
        // a plain subdirectory of it answers every git question perfectly well
        // while being no lane at all.
        const linked = await stat(join(path, '.git')).then(
          (entry) => entry.isFile(),
          () => false,
        )
        if (!linked) return null

        // Asked of the worktree itself, so the answer needs no path compared.
        // A detached HEAD holds no branch and blocks nothing.
        const head = await probeCommand(bin, ['symbolic-ref', '--quiet', '--short', 'HEAD'], path)
        const branch = head.output.trim()
        return head.ok && branch !== '' ? [branch, name] : null
      }),
  )

  return new Map(found.filter((entry): entry is readonly [string, string] => entry !== null))
}

// ---------------------------------------------------------------------------
// briefs — does the base branch actually carry what the nodes point at
// ---------------------------------------------------------------------------

/**
 * Every `prompt_ref` and `plan_context_ref`, resolved against `base_branch`.
 *
 * This is the check that earns the command. A lane is a fresh worktree of the
 * base branch, so a plan that is uncommitted, staged-but-not-committed, or
 * committed on a different branch is present in the operator's checkout and
 * absent from every lane — and the run finds out one node at a time, after
 * provisioning worktrees and cutting branches, with every dependent blocked
 * behind it.
 *
 * `git cat-file -e <ref>:<path>` asks the one question that matters and reads
 * nothing: it resolves the path in the branch's *tree*, so a working-tree copy
 * cannot make it pass. That is the whole point — the working tree is exactly
 * what the lanes will not have.
 *
 * A `fail`, not a warning. There is no sense in which a run can proceed with a
 * brief it cannot read.
 */
async function checkBriefs(
  bin: string,
  repoPath: string,
  workflow: Workflow,
): Promise<CheckResult[]> {
  const base = workflow.base_branch
  // One entry per distinct file; several nodes usually share one plan, and
  // reporting the same missing file eight times buries the eight that differ.
  const wanted = new Map<string, string[]>()
  const note = (ref: string, owner: string): void => {
    const hash = ref.lastIndexOf('#')
    const path = hash === -1 ? ref : ref.slice(0, hash)
    if (path === '') return
    wanted.set(path, [...(wanted.get(path) ?? []), owner])
  }

  for (const node of workflow.nodes) note(node.prompt_ref, node.id)
  for (const ref of workflow.plan_context_refs) note(ref, 'plan_context_refs')

  if (wanted.size === 0) return []

  // The branch has to exist before asking what is in it, and "no such branch"
  // is a different fix from "no such file".
  const branch = await probeCommand(bin, ['rev-parse', '--verify', `${base}^{commit}`], repoPath)
  if (!branch.ok) {
    return [
      flag(
        'briefs',
        `base_branch "${base}": not a branch in this checkout`,
        'fail',
        `create or fetch ${base}, or point base_branch at a branch that exists`,
      ),
    ]
  }

  const results = await Promise.all(
    [...wanted].map(async ([path, owners]): Promise<CheckResult> => {
      const found = await probeCommand(bin, ['cat-file', '-e', `${base}:${path}`], repoPath)
      if (found.ok) return pass(`brief:${path}`, `${path}: present in ${base}`)

      // Distinguishing the two cases is most of the value: "commit it" and
      // "point base_branch somewhere else" are different actions, and the
      // operator cannot tell which they need from the failure alone.
      const tracked = await probeCommand(bin, ['ls-files', '--error-unmatch', path], repoPath)
      // `rev-list`, not `log --format=%H`. On Windows every probe goes through
      // `cmd.exe`, which expands `%…%` — so a format string is a argument the
      // shell rewrites, and the probe came back empty there while working
      // everywhere else. The path this whole check exists to distinguish then
      // reported as "staged, never committed", which is the wrong fix.
      const elsewhere = await probeCommand(
        bin,
        ['rev-list', '--all', '--max-count=1', '--', path],
        repoPath,
      )
      const onSomeBranch = elsewhere.ok && elsewhere.output.trim() !== ''

      const why = onSomeBranch
        ? `committed, but not on ${base}`
        : tracked.ok
          ? `staged, never committed — \`git add\` alone does not put it in a branch`
          : 'not committed anywhere'

      return flag(
        `brief:${path}`,
        `${path}: missing from ${base} (${why}) — needed by ${owners.join(', ')}`,
        'fail',
        onSomeBranch
          ? `merge it into ${base}, or set base_branch to the branch that has it`
          : `commit ${path} to ${base}`,
      )
    }),
  )
  return results
}

/**
 * §17: whether the classifier the operator configured can be asked anything,
 * and whether what the plan and the flags expect of it adds up.
 *
 * Three answers, kept apart because their remedies are:
 *
 * - **the classifier itself** — configured and with its key present. Offline:
 *   no question is sent, so a doctor run costs nothing and leaks nothing.
 * - **the plan's judge gates without a classifier** — a warning where every one
 *   is advisory, a failure where one says `on_unavailable: fail`, because that
 *   phase can then never pass.
 * - **`judged`** — it needs a permission judge, and every harness the plan
 *   dispatches to must be able to host the hook.
 */
export async function checkSystemOne(
  workflow: Workflow,
  systemOne: SystemOne | undefined,
  permission: AgentPermission | undefined,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = []
  if (systemOne !== undefined) {
    const label = `System One classifier (${systemOne.adapter.id})`
    const ready = await systemOne.adapter.preflight()
    if (!ready.ready) {
      checks.push({
        id: 'system-one',
        label,
        status: 'fail',
        ...(ready.hint === undefined ? {} : { remedy: ready.hint }),
      })
    } else if (systemOne.probe === false) {
      checks.push({ id: 'system-one', label: `${label}, not probed`, status: 'pass' })
    } else {
      // One real round trip, with a synthetic question. The offline check
      // cannot see a key the endpoint rejects or a URL nobody answers on, and
      // those otherwise surface as every judgement of the run coming back
      // unanswered. The refusal names a status, never a body (`http.ts`).
      const probed = await systemOne.adapter.classify(PROBE_QUESTION)
      checks.push(
        probed.ok
          ? { id: 'system-one', label: `${label}, answered in ${probed.latencyMs} ms`, status: 'pass' }
          : {
              id: 'system-one',
              label: `${label} did not answer a probe: ${probed.message}`,
              status: 'fail',
              remedy: 'check the adapter URL and its key, or set "probe": false to start without asking',
            },
      )
    }
    if (ready.warning !== undefined) {
      checks.push({
        id: 'system-one-config',
        label: `System One classifier: ${ready.warning}`,
        status: 'warn',
        remedy: 'add "api_key_env" to the adapter block if the classifier needs a key',
      })
    }
  }

  const judged = Object.entries(workflow.gates).filter(([, gate]) => isJudgeGate(gate))
  if (judged.length > 0 && systemOne === undefined) {
    const blocking = judged.filter(([, gate]) => isJudgeGate(gate) && gate.judge.on_unavailable === 'fail')
    checks.push({
      id: 'system-one-gates',
      label:
        blocking.length > 0
          ? `judge gates ${blocking.map(([id]) => id).join(', ')} fail without a classifier`
          : `judge gates ${judged.map(([id]) => id).join(', ')} will pass unasked`,
      status: blocking.length > 0 ? 'fail' : 'warn',
      remedy: 'pass --system-one <config.json>',
    })
  }

  if (permission === 'judged') {
    const unhostable = referencedHarnesses(workflow).filter((id) => !JUDGED_HARNESSES.includes(id))
    if (systemOne?.judges.permission === undefined) {
      checks.push({
        id: 'judged-permission',
        label: '--permission judged has no permission judge to ask',
        status: 'fail',
        remedy: 'add judges.permission to the --system-one config',
      })
    } else if (unhostable.length > 0) {
      checks.push({
        id: 'judged-permission',
        label: `--permission judged cannot be hosted by ${unhostable.join(', ')}`,
        status: 'fail',
        remedy: `run with --permission auto, or move those phases to ${JUDGED_HARNESSES.join(', ')}`,
      })
    } else {
      checks.push({ id: 'judged-permission', label: '--permission judged', status: 'pass' })
    }
  }
  return checks
}

// ---------------------------------------------------------------------------
// The gate guard
// ---------------------------------------------------------------------------

/**
 * How each harness this run uses is held to running gates through the daemon
 * (`src/guard/`). Nothing to report when there is nothing to guard: no command
 * gates and no pool that names a pattern.
 *
 * A warning rather than a failure where it can only be detected: the run is
 * still correct — the `gate` node runs every gate itself — and the cost of a
 * bare suite run is time, not a wrong verdict. The operator should know which
 * of the two they are getting, not be stopped over it.
 */
export function checkGateGuard(workflow: Workflow): CheckResult[] {
  const guarded =
    Object.values(workflow.gates).some((gate) => !isJudgeGate(gate)) ||
    Object.values(workflow.resources).some((pool) => (pool.match?.length ?? 0) > 0)
  if (!guarded) return []
  return referencedHarnesses(workflow).map((id) =>
    id === 'claude-code'
      ? pass(`gate-guard:${id}`, `gate guard on ${id}: a gate run bare is refused before it runs`)
      : flag(
          `gate-guard:${id}`,
          `gate guard on ${id}: a gate run bare is only recorded after it ran`,
          'warn',
          id === 'codex'
            ? 'codex has no per-call hook; the prompts ask for `vinta-ai-maestro gate <id>`, and bare runs are journalled as bare_gate_detected'
            : 'the guard is not wired for this harness yet; bare runs are journalled as bare_gate_detected',
        ),
  )
}

/**
 * Tracked example files whose real counterpart is gitignored: `.env.example`
 * beside an ignored `.env`, `settings/local.py.example` beside an ignored
 * `settings/local.py`. Each one names a file the project needs and git does
 * not carry — which is exactly the file a lane never receives unless
 * `project.env_files` says so.
 */
const EXAMPLE_SUFFIXES = ['.example', '.sample', '.template', '.dist'] as const

/** `x.example` → `x`; `x.example.py` → `x.py`; anything else → null. */
export function exampleTarget(path: string): string | null {
  for (const suffix of EXAMPLE_SUFFIXES) {
    if (path.endsWith(suffix)) return path.slice(0, -suffix.length)
    const infix = `${suffix}.`
    const at = path.lastIndexOf(infix)
    if (at > 0 && !path.slice(at + infix.length).includes('/')) {
      return `${path.slice(0, at)}.${path.slice(at + infix.length)}`
    }
  }
  return null
}

/** Tracked files, posix paths. Empty when git cannot answer — the git check reports that. */
async function trackedFiles(bin: string, repoPath: string): Promise<string[]> {
  const probe = await probeCommand(bin, ['ls-files', '-z'], repoPath)
  if (!probe.ok) return []
  return probe.output.split('\0').filter((entry) => entry.length > 0)
}

/** The subset of `paths` git ignores. Empty when git cannot answer. */
async function ignoredAmong(bin: string, repoPath: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  // Exits 1 when none is ignored, which is an answer rather than a failure.
  const probe = await probeCommand(bin, ['check-ignore', '--no-index', ...paths], repoPath)
  return new Set(probe.output.split('\n').map((line) => line.trim()).filter((line) => line.length > 0))
}

/**
 * `project.env_files` against the checkout: a declared file that is missing
 * fails — provisioning would, one step later and less clearly — and a
 * gitignored file with a tracked example that nothing declares is warned
 * about by name.
 *
 * The second half is the one that would have caught the observed run. Its
 * workflow declared no `env_files`; its `.gitignore` listed `.env`,
 * `.env.docker` and the local settings module, each with a committed
 * example beside it; every hook and `manage.py` call in every lane needed all
 * three; and `doctor` said nothing, because nothing asked it to look.
 */
export async function checkEnvFiles(
  bin: string,
  repoPath: string,
  project: ProjectSpec | undefined,
): Promise<CheckResult[]> {
  const declared = project?.envFiles ?? []
  const checks: CheckResult[] = []
  for (const file of declared) {
    checks.push(
      existsSync(join(repoPath, file))
        ? pass(`env-file:${file}`, `env file ${file}: present, every lane gets its own copy`)
        : flag(
            `env-file:${file}`,
            `env file ${file}: declared in project.env_files but not in the checkout`,
            'fail',
            `create ${file} (its example sibling is the usual start), or drop it from env_files`,
          ),
    )
  }

  const tracked = await trackedFiles(bin, repoPath)
  const candidates = [...new Set(tracked.map(exampleTarget).filter((t): t is string => t !== null))]
  const ignored = await ignoredAmong(bin, repoPath, candidates)
  const undeclared = candidates.filter((path) => ignored.has(path) && !declared.includes(path)).sort()
  if (undeclared.length === 0) {
    if (declared.length === 0) checks.push(pass('env-files', 'env files: nothing gitignored with a tracked example'))
    return checks
  }
  const list = undeclared.join(', ')
  checks.push(
    flag(
      'env-files',
      declared.length === 0
        ? `env files: project.env_files is empty, but ${undeclared.length} gitignored ` +
            `file${undeclared.length === 1 ? ' has' : 's have'} a tracked example — ${list} — and no lane will get ${undeclared.length === 1 ? 'it' : 'them'}`
        : `env files: not in project.env_files, though gitignored with a tracked example: ${list}`,
      'warn',
      `declare them once for every plan — maestro.project.env_files: [${undeclared.join(', ')}] in ` +
        '.vinta-ai-workflows.yaml — or in this workflow’s project.env_files',
    ),
  )
  return checks
}

/**
 * Phases with no gates. A warning here, the same finding `validate` refuses
 * on: a phase that declares no gates passes its gate step without running a
 * command, and twelve of them did in one observed run before anyone noticed
 * the gate cache was empty.
 */
export function checkGates(workflow: Workflow): CheckResult[] {
  const ungated = workflow.nodes.filter((node) => node.gates.length === 0).map((node) => node.id)
  if (ungated.length === 0) return [pass('gates', 'gates: every phase runs at least one')]
  if (workflow.defaults.allow_ungated_phases) {
    return [pass('gates', `gates: ${ungated.length} phase${ungated.length === 1 ? '' : 's'} ungated by declaration (allow_ungated_phases)`)]
  }
  return [
    flag(
      'gates',
      `gates: ${ungated.length} of ${workflow.nodes.length} phases run no gate at all — ${ungated.join(', ')}`,
      'warn',
      'omit `gates` on those nodes to take defaults.gates (the plan’s or maestro.defaults.gates), name their gates, ' +
        'or set defaults.allow_ungated_phases: true if that is intended',
    ),
  ]
}

/** A `docker compose run` / `exec` line that will try to allocate a terminal. */
const COMPOSE_TTY = /\bdocker(?:\s+|-)compose\b(?:\s+--?[\w-]+(?:\s+\S+)?)*\s+(run|exec)\b(?![^|&;]*(?:\s-T\b|\s--no-TTY\b|\s--no-tty\b))/i

/**
 * Commands that run `docker compose run` or `exec` without `-T`.
 *
 * A gate runs with no terminal, and compose then fails with "the input device
 * is not a TTY" before the command inside the container starts — a red gate
 * that names nothing in the project. Checked on every command line a run
 * executes: the gates, both forms, and the project's own commands.
 */
export function checkComposeTty(workflow: Workflow): CheckResult[] {
  const offenders: string[] = []
  for (const [id, gate] of Object.entries(workflow.gates)) {
    if (isJudgeGate(gate)) continue
    if (COMPOSE_TTY.test(gate.cmd)) offenders.push(`gates.${id}.cmd`)
    if (gate.scoped_cmd !== undefined && COMPOSE_TTY.test(gate.scoped_cmd)) offenders.push(`gates.${id}.scoped_cmd`)
  }
  const project = workflow.project
  if (project !== undefined) {
    if (COMPOSE_TTY.test(project.migrate_cmd)) offenders.push('project.migrate_cmd')
    if (project.setup_cmd !== undefined && COMPOSE_TTY.test(project.setup_cmd)) offenders.push('project.setup_cmd')
    for (const [key, command] of Object.entries(project.commands)) {
      if (typeof command === 'string' && COMPOSE_TTY.test(command)) offenders.push(`project.commands.${key}`)
    }
  }
  if (offenders.length === 0) return []
  return [
    flag(
      'compose-tty',
      `docker compose run/exec without -T, which fails with no terminal: ${offenders.join(', ')}`,
      'warn',
      'add -T (or --no-TTY) after `run`/`exec`: docker compose run --rm -T <service> …',
    ),
  ]
}

/**
 * `test` and `lint` gates that will run in full on every phase although the
 * run asked for scoped phase gates (`config/resolve.ts`'s `unscopedGates`), one
 * warning each with the line to set.
 *
 * A warning, not a failure: the run is correct, only slower — the full suite
 * in every fix round of every phase. One observed run spent two hours that
 * way, and nothing said so; the preflight turns every warning here into a line
 * at the start of the run as well, which is where this one would have been read.
 */
export function checkGateScope(workflow: Workflow, config: ProjectConfig | null): CheckResult[] {
  return unscopedGates(workflow, config).map((finding) => {
    const { label, remedy } = describeUnscopedGate(finding)
    return flag(`gate-scope:${finding.gateId}`, label, 'warn', remedy)
  })
}

/** Uncovered CI commands named one by one, before the rest are counted. */
const CI_GAPS_SHOWN = 12

/**
 * Commands the project's CI runs that no gate runs (`ci.ts`), one warning
 * each: a run whose gates all pass then opens PRs that CI fails. Nothing when
 * the project has no GitHub Actions workflow. A warning, never a failure — the
 * matching is a heuristic, and a CI-only step (a deploy, a publish) is often
 * meant to stay one.
 */
export async function checkCiCoverage(repoPath: string, workflow: Workflow): Promise<CheckResult[]> {
  const ci = await readCiCommands(repoPath)
  if (ci.length === 0) return []
  const gaps = uncoveredCommands(ci, workflow)
  const decided =
    workflow.ci_only.length === 0 ? '' : `; ${workflow.ci_only.length} left to CI by decision (ci_only)`
  if (gaps.length === 0) {
    return [
      pass('ci-coverage', `ci: every check the GitHub Actions workflows run has a gate (${ci.length} command(s) read${decided})`),
    ]
  }
  const remedy =
    'add a gate that runs it — once for every plan as maestro.gates.<id>.cmd in .vinta-ai-workflows.yaml, ' +
    'named in maestro.defaults.gates, or in this plan as gates.<id>.cmd named in defaults.gates — or, when it needs CI ' +
    '(credentials, a deploy), record that under maestro.ci_only with its reason — this check matches commands by name and can be wrong'
  const shown = gaps.slice(0, CI_GAPS_SHOWN).map((gap, index) =>
    flag(
      `ci-coverage:${index}`,
      `ci: ${gap.file} (${gap.job} › ${gap.step}) runs \`${quoteCommand(gap.command)}\`, which ` +
        (gap.nearest === undefined
          ? 'no gate runs'
          : `gate ${gap.nearest} runs without ${gap.missingFlags.join(' ')}`),
      'warn',
      remedy,
    ),
  )
  if (gaps.length > CI_GAPS_SHOWN) {
    shown.push(
      flag(
        'ci-coverage:more',
        `ci: ${gaps.length - CI_GAPS_SHOWN} more CI command(s) no gate runs`,
        'warn',
        remedy,
      ),
    )
  }
  return shown
}

/**
 * The project's file as the checkout has it, for the one check that explains
 * itself by it. `null` when there is none or it does not parse — the workflow
 * was already resolved over whatever loaded, and a broken file is its loader's
 * to report, not this check's.
 */
async function checkoutConfig(repoPath: string): Promise<ProjectConfig | null> {
  const loaded = await loadProjectConfig(repoPath)
  return loaded.ok ? loaded.config : null
}

/**
 * What finished runs left running or on disk (`run/leftovers.ts`), one warning
 * each with the command that removes it. A warning, not a failure: none of it
 * stops a run, it only costs memory, disk and ports nobody is using.
 */
export async function checkLeftovers(repoPath: string, deps: LeftoverDeps = {}): Promise<CheckResult[]> {
  if (!existsSync(storeFor(repoPath))) return []
  const journal = openJournal(repoPath)
  try {
    const found = await findLeftovers(repoPath, journal, deps)
    const what = { stack: 'a compose stack running', lane: 'a lane on disk', job: 'its job process alive' }
    return found.map((entry, index) => ({
      id: `leftover:${entry.kind}:${index}`,
      label: `run ${entry.runId} is over and left ${what[entry.kind]}: ${entry.what}`,
      status: 'warn' as const,
      remedy: entry.remedy,
    }))
  } finally {
    journal.close()
  }
}

/**
 * `--codegen`: each generator twice, then the outputs put back. A failing
 * step fails the doctor, since it fails every phase's gate step; output that
 * differs between two runs, or from what HEAD has, is a warning.
 */
export async function checkCodegen(workflow: Workflow, repoPath: string): Promise<CheckResult[]> {
  if (Object.keys(workflow.codegen).length === 0) return [pass('codegen', 'codegen: no steps declared')]
  const probe = await probeCodegen(workflow, repoPath, mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-codegen-')))
  if (probe.dirty !== undefined) {
    return [
      flag(
        'codegen:dirty',
        `codegen: not run — generated files have uncommitted changes (${probe.dirty.join(', ')})`,
        'warn',
        `commit or stash them, then run doctor --codegen again`,
      ),
    ]
  }
  if (probe.failed !== undefined) {
    return [
      flag(
        `codegen:${probe.failed.id}`,
        `codegen step ${probe.failed.id}: failed (exit ${probe.failed.exitCode}), log: ${probe.failed.logPath}`,
        'fail',
        `fix the step's command in the plan or the project config, then run doctor --codegen again`,
      ),
    ]
  }
  return [
    ...probe.deterministic.map((id) => pass(`codegen-determinism:${id}`, `codegen step ${id}: deterministic`)),
    ...probe.nondeterministic.map((id) =>
      flag(
        `codegen-determinism:${id}`,
        `codegen step ${id}: two runs wrote different outputs`,
        'warn',
        'make the generator independent of the clock, timezone, paths and hash order — every lane would regenerate it differently',
      ),
    ),
    ...(probe.stale.length === 0
      ? []
      : [
          flag(
            'codegen:stale',
            `codegen: ${probe.stale.length} generated file(s) at HEAD differ from what the steps write`,
            'warn',
            'run the codegen steps and commit their outputs on the base branch before the run',
          ),
        ]),
  ]
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { workflow, repoPath } = options
  const gitBin = options.bins?.git ?? 'git'
  const dockerBin = options.bins?.docker ?? 'docker'
  const summaryDir = options.summaryDir ?? `${repoPath}/.vinta-ai-workflows/worktrees`

  // Resolving the resume's own lanes is part of this one check rather than a
  // step before the others: the checks are independent and run concurrently,
  // and a readdir plus a `symbolic-ref` per lane has no business delaying the
  // harness probes.
  const heldBranches = async (): Promise<readonly CheckResult[]> =>
    checkHeldBranches(
      gitBin,
      repoPath,
      workflow,
      options.resumeRunId === undefined
        ? new Map()
        : await adoptedLaneBranches(gitBin, options.poolRoot, options.resumeRunId),
    )

  const [harnesses, git, worktrees, compose, servers, dbCommands, disk, lanes, briefs, branches, envFiles] =
    await Promise.all([
      Promise.all(
        referencedHarnesses(workflow).map((id) => checkHarness(id, options.bins?.harness?.[id])),
      ),
      checkGit(gitBin),
      checkWorktrees(gitBin, repoPath),
      checkCompose(dockerBin, needsCompose(options.project)),
      checkServers(options.project),
      checkDatabaseCommands(options.project, options.databaseProbeTimeoutMs ?? 15_000, repoPath),
      checkDisk(options, gitBin, async () =>
        options.resumeRunId === undefined ? 0 : adoptedWorktreeCount(options, options.resumeRunId),
      ),
      checkLaneSummaries(summaryDir),
      checkBriefs(gitBin, repoPath, workflow),
      heldBranches(),
      checkEnvFiles(gitBin, repoPath, options.project),
    ])

  const systemOne = await checkSystemOne(workflow, options.systemOne, options.permission)
  const leftovers = await checkLeftovers(repoPath, options.leftovers)
  const config = await checkoutConfig(repoPath)
  const ciCoverage = await checkCiCoverage(repoPath, workflow)
  const notifications = options.notifications === true ? [await checkNotifications(options.platform)] : []

  const checks = [
    ...harnesses,
    ...checkGateGuard(workflow),
    ...systemOne,
    git,
    worktrees,
    compose,
    ...servers,
    ...dbCommands,
    disk,
    ...checkGates(workflow),
    ...checkComposeTty(workflow),
    ...checkGateScope(workflow, config),
    ...ciCoverage,
    ...envFiles,
    ...briefs,
    ...branches,
    ...lanes,
    ...leftovers,
    ...(options.codegen === true ? await checkCodegen(workflow, repoPath) : []),
    ...notifications,
  ]
  const ok = !checks.some((check) => check.status === 'fail')
  return { checks, ok, exitCode: ok ? 0 : 1 }
}

export { formatDoctorReport } from './report.ts'
