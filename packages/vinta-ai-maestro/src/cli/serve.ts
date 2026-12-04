/**
 * `vinta-ai-maestro ui` — serve the browser UI and hand the operator its URL.
 * `serve` is the same command under its older name.
 *
 * **It hosts no runs.** Every run is a background job of its own (`run`,
 * `job/job.ts`), so this process can be started after a run, closed in the
 * middle of one, and opened again tomorrow without the run noticing. What it
 * serves is the journal — every run on disk, finished or not — and, for a run
 * whose job is alive, a forwarding of that run's traffic to the job
 * (`daemon/proxy.ts`), so the live graph, steering and PTY takeover work
 * exactly as they did when the UI and the run shared a process. A run started
 * from the browser is launched as a job like any other.
 *
 * That URL is the whole point of the command. There is no login, no account
 * and no session (§11): the token minted at boot *is* the access to the UI,
 * so a daemon whose URL was not printed would be a port nobody can open. It is
 * therefore printed exactly once, on stdout, and it is the only place in this
 * package's output where the token appears.
 *
 * The rules that follow from that, all enforced below:
 *
 * - **The token is never logged.** Not in the "listening on" line, not in the
 *   `--host` warning, not in an error. `announce` is the single writer, and
 *   everything else prints `daemon.url`, which by construction carries no
 *   token.
 * - **Loopback unless asked otherwise.** `--host` is a named flag; omitting it
 *   binds `127.0.0.1`. The daemon warns on a non-loopback bind and names the
 *   host, and that warning goes to stderr where it cannot be mistaken for part
 *   of the URL. The jobs it forwards to stay on loopback whatever this binds.
 * - **The URL is a secret.** The line above it says so, because an operator who
 *   pastes it into a ticket has published the run.
 *
 * **Devices (§25).** `--announce` publishes the `ui` over multicast DNS for
 * the companion app to find, which means listening beyond loopback: without
 * `--host` it binds `0.0.0.0`, and the daemon's `--host` warning says so.
 * `--pair` opens a pairing window at start and prints its QR on stdout, beside
 * the URL — the QR carries the one-time pairing code, which is a secret of the
 * same kind, and like the URL it is written nowhere else.
 *
 * `--repo` is the only thing this command tells the daemon about the project,
 * and it settles both halves of §10's Editor row: the journal it serves lives
 * under `<repo>/.vinta-ai-maestro`, and the workflows it lists are
 * `<repo>/ai-plans/<feature>/<feature>.workflow.json` — the committed documents `plan-feature`
 * wrote and `vinta-ai-maestro run` is pointed at. Neither is passed separately, so
 * they cannot come to disagree about which checkout is open.
 */
import { closeSync, writeSync } from 'node:fs'
import { hostname, networkInterfaces } from 'node:os'
import { basename, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { renderUnicodeCompact } from 'uqr'

import {
  TOKEN_QUERY,
  DeviceRegistry,
  announceService,
  createWorkflowStore,
  isLoopback,
  isWorkflowId,
  plansDirFor,
  startDaemon,
  type AnnounceOptions,
  type Announcement,
  type Daemon,
  type PairingWindow,
  type RunStartOutcome,
  type RunStartPort,
  type RunStartRequest,
} from '../daemon/index.ts'
import type { Journal } from '../journal/journal.ts'
import { openJournal } from '../journal/journal.ts'
import { launchJob, liveJob, type LaunchResult } from '../job/job.ts'
import { errorFields, installCrashHandlers, nullLogger, redactValue, type Logger } from '../log/index.ts'
import { reportLogFailures, toLogSetup, type LogValues } from './logging.ts'
import { claimUi, removeUiRecord, uiRecordPath, type UiRecord } from './ui-record.ts'
import { portInUse, uiPortCandidates, UI_PORT_ENV } from './ui-port.ts'
import { createOsAttentionSink } from '../attention/sink.ts'
import { AttentionFeed } from '../attention/feed.ts'
import type { Notifier } from '../executor/notify.ts'
import { installedVersion, RUNNING_VERSION } from '../version.ts'
import { ClaudeCodeAdapter } from '../harness/claude-code.ts'
import type { AgentPermission } from '../harness/permissions.ts'
import { Monitor, monitorModel } from '../monitor/monitor.ts'
import type { Workflow } from '../types.ts'
import { loadProjectConfig } from '../config/project-config.ts'
import { resolveWorkflow } from '../config/resolve.ts'
import { AuthoringHost } from '../authoring/host.ts'
import { workflowsCliFrom } from '../authoring/install.ts'
import { PrototypeServers } from '../authoring/prototype-server.ts'
import { FAILED, OK, USAGE, type Io } from './io.ts'
import { storeFor } from './paths.ts'
import { jobArgs, resumeRefusal, toRunPolicy, type JobTarget, type RunPolicy } from './policy.ts'

export const SERVE_USAGE = `usage: vinta-ai-maestro ui [--repo <dir>] [--host <host>] [--port <n>]
                           [--announce] [--pair]
                           [--permission <ask|auto|full|judged>]
                           [--system-one <config.json>]
                           [--on-failure <stop|retry|ask>] [--retries <n>]
                           [--retry-after <15m>]
                           [--no-coordinator]
                           [--harness-profile <name>]
                           [--log-level <debug|info|warn|error>] [--log-stderr]
                           [--log-detail <kind|message>]
                           [--notify <os|off>] [--handshake-fd <n>]
       vinta-ai-maestro serve …   (the same command)

  Serves the browser UI for every run in this project and prints the URL to
  open. Runs are not hosted here — each one is a background job of its own —
  so closing this, or never opening it, does not touch them. A run started or
  resumed from the UI is launched as such a job, with the run settings below.

  --repo <dir>   The project whose .vinta-ai-maestro/ store is served, and whose
                 ai-plans/<feature>/*.workflow.json the editor opens.
                 Defaults to the current directory.
  --host <host>  Bind address. Defaults to 127.0.0.1 — this machine only.
                 Pass 0.0.0.0 to reach it from the local network; the printed
                 URL then names this machine's LAN address rather than the
                 wildcard, so it can be opened from another device. The daemon
                 warns, because the token in that URL is the only thing standing
                 between the run — transcripts, diffs, gate logs — and anyone
                 who can reach the port.
  --port <n>     Defaults to a port derived from the project's path, so the
                 same project comes back on the same origin and a browser
                 keeps its notification permission and inbox across restarts.
                 A taken port moves on to the next few, then to an OS-assigned
                 one. --port 0 is always OS-assigned. ${UI_PORT_ENV}
                 sets one port for every project.
  --notify <os|off>
                 Where authoring sessions' notifications go. Defaults to os,
                 the system's own notifications. off sends none: Maestro
                 Desktop passes it, because it raises them itself from
                 /api/attention.
  --handshake-fd <n>
                 For Maestro Desktop. Instead of printing the URL with its
                 token, write one JSON line to file descriptor n — the URL, the
                 operator token and the read-only attention token — and close
                 it. Nothing secret is printed. n is 3 or more, or 1 when
                 stdout is a pipe (Windows and WSL, where no other descriptor
                 reaches the parent); the line is then the only one on
                 stdout that is JSON.
  --announce     Publish this ui on the local network over multicast DNS
                 (_vinta-maestro._tcp), so the Maestro app on a phone or
                 tablet can find it. The record carries the project's name,
                 maestro's version and how many runs are live, and never a
                 token. A phone has to reach the port, so without --host this
                 binds 0.0.0.0, with the same warning --host gives. Finding a
                 ui is not access to it: a device needs pairing.
  --pair         Open a pairing window at start and print its QR code here.
                 Scan it with the Maestro app, then confirm on the page
                 (Settings → Devices) that the four words it shows match the
                 phone. The code works once and expires in five minutes; the
                 page opens new ones. The link printed under it pairs a device
                 with no camera to point. The QR and the link are secrets like
                 the URL.
  --on-failure   What a failed phase does. "retry" is the default: it tries the
                 phase again, cold, and then parks it on a question — retry,
                 retry with another member of the crew, or stop. The failures
                 this produces are mostly environmental and are gone by the
                 second attempt; the ones that are not are worth a person.
                 "ask" skips the automatic attempt and parks straight away.
                 "stop" ends the phase and blocks whatever depended on it, which
                 is the right choice for CI — everything else eventually waits,
                 and nobody is watching there.
  --retries <n>  Automatic attempts before the question, under "retry".
                 Defaults to 1, and 0 to 5 are accepted. Raising it multiplies
                 the cost of a phase that is simply broken. A re-attempt keeps
                 the previous one's commits and starts a fresh agent session —
                 "cold" is about the session, not the branch.
                 This is the *outer* budget. The inner one is each phase's own
                 max_fix_rounds (no limit by default), which counts fix rounds
                 and review passes rather than findings. When a set budget runs
                 out the phase asks whether to continue, and only "stop" brings
                 it here.
  --retry-after  How long an unanswered failure question waits before it
                 answers itself "retry". Unset — the default — waits for a
                 person, which is what a run did before this existed. Accepts
                 minutes bare or a unit: 15, 15m, 90s, 2h.
                 Beyond the failure question it reaches only a plan question
                 that names its own unattended answer — the shipped pipeline's
                 scope questions take each item's default, and its exhausted
                 budget takes "stop". A plan question that names none, like
                 whether a migration is safe, always waits for a person.
                 Deliberately unbounded — it fires again on each new question,
                 because the thing it exists for is a run that stopped making
                 progress at 7pm and was still stopped at 11. Every firing is a
                 full phase attempt, so the interval is the throttle: a short
                 one on an expensive plan retries a broken phase all night.
                 An attempt that fails faster than the interval doubles the
                 next wait, up to 8x (15m becomes 2h); one that runs at least
                 the interval long puts it back to 15m.
  --agent-answer-after
                 Ignored, and kept so old commands still parse. An agent's own
                 question (a design choice it stopped to ask about) is never
                 answered by a timer: it waits for you or the run coordinator,
                 which is woken for it.
  --log-level    How much the daemon records about itself, in
                 .vinta-ai-maestro/logs/daemon.ndjson and in the UI's Logs view.
                 Defaults to info: what it bound, what it refused, every node
                 transition, and anything that threw. debug adds one line per
                 HTTP request and per socket, which is what you want when the
                 question is "did the browser even reach it". The file rotates
                 at 8 MiB and five rotations are kept, so this is bounded
                 whatever you set it to.
  --log-stderr   Also print each record to stderr, one line each, for watching
                 the daemon in the terminal it is running in. The file is
                 written either way.
  --log-detail   How much of an error is recorded. Defaults to message: the
                 error's kind and its own words, plus stack frames on a crash.
                 kind drops the message and keeps the name and the frames, for
                 a checkout under a data-handling obligation stricter than this
                 store's own — a message is composed by whoever threw it, so it
                 can carry a git diagnostic or a line of a source file. That is
                 not the default because runs/ already holds every transcript
                 and gate log verbatim, in this same directory.
  --permission   How much an agent may do without being asked. Defaults to
                 auto — it works in its own lane unattended, which is what a
                 lane is for. ask makes every tool use need approval, and
                 nothing answers those in a headless run. full removes the
                 checks entirely; both CLIs recommend that only for a sandbox
                 with no network, which a lane is not. judged is full with a
                 System One classifier asked about every shell command before
                 it runs, and anything it cannot clear denied — faster than
                 auto's vendor checks, and not a sandbox. It needs
                 --system-one with a permission judge, and claude-code.
  --system-one   The operator's System One classifier: which adapter, how to
                 reach it, the environment variable holding its key, and which
                 built-in judges consult it (gate triage, the permission
                 judge). A JSON file on this machine, never part of the plan.
                 Before each run it is asked one synthetic question, so a bad
                 key or URL stops the run at once; "probe": false skips that.
                 Without it a plan's judge gates answer as unavailable. With it,
                 diffs, gate logs and commands are sent to that classifier —
                 point it at a local one where that must not happen.
  --no-coordinator
                 Never wake the run coordinator. By default a phase that fails,
                 an attempt that errors, an error maestro logs, a phase stuck
                 behind the integration worktree, or a phase or gate past its
                 cost threshold wakes it: it reads the run, and may steer an
                 agent, retry a failed phase, answer a question a timer could
                 answer, run a command in a lane, or amend how the run
                 *executes*. It can never change what the plan builds, never
                 weaken a check, never answer a question you hold, and never
                 halt the run; it is woken at most 24 times. With this flag you
                 can still ask it things. (\`--no-intervene\` is the old name.)
                 The operator sets this, never the workflow document.
  --harness-profile <name>
                 Run a harness under a named profile from the operator's
                 profiles file (~/.config/vinta-ai-maestro/profiles.yaml, or
                 $VINTA_AI_MAESTRO_PROFILES): its binary and environment — a
                 second Claude account's CLAUDE_CONFIG_DIR, say. One per
                 harness; repeat the flag for several. A run remembers the
                 name, and its resume reads the profile again.`

/** One name for one command; `ui` is the one the help leads with. */
export const UI_USAGE = SERVE_USAGE

/** The bind and store settings `serve` and `run` share. */
export interface Bind {
  readonly repoPath: string
  readonly host?: string
  readonly port?: number
}

/** Flag values both commands accept, already parsed by `parseArgs`. */
export interface BindValues {
  readonly repo?: string | undefined
  readonly host?: string | undefined
  readonly port?: string | undefined
}

/** `null` on a bad `--port`; the message names the flag, never a file. */
export function toBind(values: BindValues, io: Io): Bind | null {
  const repoPath = resolve(values.repo ?? process.cwd())

  if (values.port === undefined) {
    return values.host === undefined ? { repoPath } : { repoPath, host: values.host }
  }

  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    io.err('vinta-ai-maestro: --port must be an integer between 0 and 65535')
    return null
  }
  return values.host === undefined ? { repoPath, port } : { repoPath, host: values.host, port }
}

/**
 * What `ui --handshake-fd` hands its parent (Maestro Desktop): one JSON line.
 * `v` is the handshake's own version, so the app can refuse a `ui` it does not
 * understand rather than misread it.
 */
export interface UiHandshake {
  readonly v: 1
  readonly url: string
  readonly token: string
  readonly attentionToken: string | null
  readonly pid: number
  readonly version: string
}

export function handshakeOf(daemon: Daemon): UiHandshake {
  return {
    v: 1,
    url: daemon.url,
    token: daemon.token,
    attentionToken: daemon.attentionToken,
    pid: process.pid,
    version: RUNNING_VERSION,
  }
}

/**
 * Writes the handshake to `fd` and closes it. The descriptor is a pipe the
 * parent opened for this one line; closing it is how the parent knows the line
 * is whole. False when the descriptor is not there.
 */
export function writeHandshake(fd: number, handshake: UiHandshake): boolean {
  try {
    writeSync(fd, `${JSON.stringify(handshake)}\n`)
    // Stdout stays open: the rest of what `ui` prints follows the line.
    if (fd >= 3) closeSync(fd)
    return true
  } catch {
    return false
  }
}

/**
 * The only place a token is ever written. One line, on stdout, labelled as the
 * secret it is.
 */
export function announce(daemon: Daemon, io: Io, fragment = ''): void {
  const open = reachableUrl(daemon.url)
  io.out(`vinta-ai-maestro: daemon listening on ${daemon.url}`)
  io.out('Open this URL. It carries the access token, so treat it as a secret:')
  io.out(`  ${open}/?${TOKEN_QUERY}=${daemon.token}${fragment}`)
}

/**
 * `--pair`'s output: the pairing URI as a QR code, and when it stops working.
 * The URI carries the one-time code, so it is printed as the QR only — on
 * stdout, where the URL already is, and nowhere else.
 */
export function printPairing(window: PairingWindow, daemon: Daemon, io: Io): void {
  io.out('Scan this with the Maestro app to pair a phone or tablet, then confirm the four words on the page:')
  for (const line of renderUnicodeCompact(window.uri, { border: 2 }).split('\n')) io.out(line)
  // For a device with no camera to point (a simulator, an emulator, a phone with the camera off): paste it.
  io.out(`Or paste this link into the app: ${window.uri}`)
  const at = new Date(window.expiresAt).toTimeString().slice(0, 8)
  io.out(`The code works once and expires at ${at} (5 minutes). Open another from Settings → Devices.`)
  if (isLoopback(daemon.host)) {
    io.err(
      `vinta-ai-maestro: this ui listens on ${daemon.host} only, which a phone on the network cannot reach. ` +
        'Restart it with --announce (or --host) to pair one.',
    )
  }
}

/**
 * A URL another machine can actually open.
 *
 * `--host 0.0.0.0` binds every interface, and the address the server reports
 * back is the wildcard itself — so the line printed for the operator to share
 * was `http://0.0.0.0:<port>`, which resolves for nobody. The flag worked and
 * the URL did not, which is the most annoying shape a feature can have.
 *
 * The bind address is left exactly as it was; only the *printed* host changes,
 * to this machine's first non-internal IPv4. Falls back to the wildcard when
 * there is no such interface, because inventing one would be worse than
 * printing the thing the operator can at least recognise as wrong.
 */
export function reachableUrl(url: string, interfaces = networkInterfaces()): string {
  const parsed = new URL(url)
  if (parsed.hostname !== '0.0.0.0' && parsed.hostname !== '::') return url

  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        parsed.hostname = address.address
        return parsed.origin
      }
    }
  }
  return url
}

export interface ServeDeps {
  /**
   * How long the daemon stays up. Defaults to "until SIGINT, SIGTERM or
   * SIGHUP", which is the only sensible answer for a foreground server and the
   * only one a test cannot wait for.
   */
  readonly wait?: (daemon: Daemon) => Promise<void>
  /**
   * How a run started from the UI is launched. Defaults to `launchJob`, which
   * spawns a detached `run --foreground`; a test hosts the job in-process.
   */
  readonly launch?: (args: readonly string[], runId: string) => Promise<LaunchResult>
  /**
   * Where the printed URL lands, as a `#/…` route. `review open` passes the
   * plan's review page, so the agent can hand the person one link that opens
   * on the right page rather than on the run list.
   */
  readonly fragment?: string
  /**
   * How often the `ui` rereads its package manifest to notice it was upgraded
   * under it. Defaults to a minute.
   */
  readonly versionCheckMs?: number
  /** Stands in for `installedVersion`, so a test can upgrade the package. */
  readonly installedVersion?: () => string | null
  /** Stands in for `announceService`, so a test publishes nothing on its network. */
  readonly announce?: (options: AnnounceOptions) => Announcement
  /** How often `/api/attention` re-reads the journal. Tests shorten it. */
  readonly attentionPollMs?: number
  /** Whether stdout is a terminal, which `--handshake-fd 1` refuses. Tests set it. */
  readonly stdoutIsTty?: boolean
  /** Stands in for writing the `--handshake-fd` line, so a test can read it. */
  readonly handshake?: (fd: number, handshake: UiHandshake) => boolean
  /** Where authoring sessions' attention goes. Defaults to the OS channel; `null` announces nothing. */
  readonly notifier?: Notifier | null
}

/**
 * Why this `ui` did not start, and what to do instead. Names the other
 * process and its record, never a URL: the record holds no token, and the
 * operator already has the URL the other `ui` printed.
 */
export function alreadyServedMessage(repoPath: string, holder: UiRecord): string {
  const started = new Date(holder.startedAt).toISOString()
  return (
    `vinta-ai-maestro: a ui is already serving this project (pid ${holder.pid}, ${holder.version}, ` +
    `started ${started}). Open the URL it printed, or stop it before starting another: a second ui ` +
    'would mark the authoring sessions the first one is running as interrupted. If pid ' +
    `${holder.pid} is not a vinta-ai-maestro ui, delete ${uiRecordPath(repoPath, holder.pid)} and try again.`
  )
}

/** How often a `ui` checks whether the package under it was replaced. */
const VERSION_CHECK_MS = 60_000
/** How often `ui` re-reads the journal for `/api/attention` (§9.1). */
const ATTENTION_POLL_MS = 1_000

export async function serveCommand(
  argv: readonly string[],
  io: Io,
  deps: ServeDeps = {},
): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        permission: { type: 'string' },
        'system-one': { type: 'string' },
        'on-failure': { type: 'string' },
        retries: { type: 'string' },
        'retry-after': { type: 'string' },
        'agent-answer-after': { type: 'string' },
        'no-intervene': { type: 'boolean' },
        'no-coordinator': { type: 'boolean' },
        'harness-profile': { type: 'string', multiple: true },
        'log-level': { type: 'string' },
        'log-stderr': { type: 'boolean' },
        'log-detail': { type: 'string' },
        announce: { type: 'boolean' },
        pair: { type: 'boolean' },
        notify: { type: 'string' },
        'handshake-fd': { type: 'string' },
      },
      allowPositionals: true,
    })
  } catch {
    io.err(SERVE_USAGE)
    return USAGE
  }
  if (parsed.positionals.length > 0) {
    io.err(SERVE_USAGE)
    return USAGE
  }
  const notify = parsed.values.notify ?? 'os'
  if (notify !== 'os' && notify !== 'off') {
    io.err('vinta-ai-maestro: --notify must be os or off')
    return USAGE
  }
  const handshakeFd = parsed.values['handshake-fd'] === undefined ? null : Number(parsed.values['handshake-fd'])
  // A descriptor of its own (3 and up) is the norm. Stdout (1) is allowed only
  // when it is a pipe: on Windows, and through `wsl.exe`, no other descriptor
  // reaches the parent. A terminal is never handed the token.
  const stdoutIsTty = deps.stdoutIsTty ?? process.stdout.isTTY === true
  if (
    handshakeFd !== null &&
    (!Number.isInteger(handshakeFd) || (handshakeFd < 3 && !(handshakeFd === 1 && !stdoutIsTty)))
  ) {
    io.err('vinta-ai-maestro: --handshake-fd must be 3 or more, or 1 when stdout is a pipe')
    return USAGE
  }

  // The settings for runs started from the browser, validated exactly as `run`
  // validates them — they are the same settings reaching the same scheduler,
  // one process further away. `--permission` also decides how the monitor is
  // spawned for a run that has no job any more.
  const policy = toRunPolicy(parsed.values, io)
  if (policy === null) return USAGE

  const parsedBind = toBind(parsed.values, io)
  if (parsedBind === null) return USAGE
  // §25.1: a phone has to reach what is announced, so announcing listens
  // beyond loopback unless a host was named.
  const announcing = parsed.values.announce === true
  const bind: Bind =
    announcing && parsedBind.host === undefined ? { ...parsedBind, host: '0.0.0.0' } : parsedBind

  // The token is minted inside `startDaemon`, so it cannot be registered as a
  // secret before the logger exists — which is why the log is built first and
  // the registration happens at the bind below, before any record naming a URL
  // could be written.
  const logging = toLogSetup(parsed.values, bind.repoPath, io)
  if (logging === null) return USAGE
  const log = logging.logger

  // One `ui` per project, settled before anything else touches the store:
  // `recover()` below marks every session recorded mid-turn as interrupted,
  // which is only true when no other `ui` is hosting them.
  const claim = claimUi(bind.repoPath, { pid: process.pid, version: RUNNING_VERSION, startedAt: Date.now() })
  if (!claim.ok) {
    log.warn('serve.already_served', { holder: claim.holder.pid })
    reportLogFailures(logging.sink, io)
    io.err(alreadyServedMessage(bind.repoPath, claim.holder))
    return FAILED
  }

  const journal = openJournal(bind.repoPath)
  // §21: sessions this process hosts. One the last `ui` left mid-turn has no
  // turn any more, so it is marked interrupted before anything can read it.
  const authoring = new AuthoringHost({
    repoDir: bind.repoPath,
    storeRoot: storeFor(bind.repoPath),
    permission: policy.permission,
    logger: log,
    // §21.6: Maestro Desktop hands the `ui` its bundled vinta-ai-workflows CLI.
    workflowsCli: workflowsCliFrom(process.env),
    // §22.4: each prototype server's token is a secret like the daemon's own.
    prototypeServers: new PrototypeServers({ onSecret: redactValue, logger: log }),
    // §9.1: an interview round, a review, a stall or a failure reaches the OS.
    // `--notify off`: Maestro Desktop raises them from `/api/attention` instead.
    ...(deps.notifier === null || notify === 'off'
      ? {}
      : { attention: createOsAttentionSink({ ...(deps.notifier === undefined ? {} : { notifier: deps.notifier }), logger: log }) }),
  })
  authoring.recover()
  const project = basename(bind.repoPath)
  // §25: paired phones and tablets. Every code and token it mints is a secret.
  const devices = new DeviceRegistry({
    stateRoot: journal.root,
    project,
    version: RUNNING_VERSION,
    logger: log,
    onSecret: redactValue,
  })
  // §9.1: what is waiting on a person across every run and session, for
  // `/api/attention`. A run's coordinator is whatever its live job says; a run
  // with no job has none, so the questions it held are a person's.
  const attention = new AttentionFeed({
    journal,
    coordinatorOf: (runId) => {
      const job = liveJob(bind.repoPath, runId)
      return job !== null && job.coordinator !== false
    },
    authoring: () => authoring.list(),
  })
  attention.start(deps.attentionPollMs ?? ATTENTION_POLL_MS)
  // §10: the same project comes back on the same origin, so a browser's
  // permission, inbox and installed app survive a restart (`ui-port.ts`).
  const ports = bind.port === undefined ? uiPortCandidates(bind.repoPath) : [bind.port]
  let daemon: Daemon | null = null
  let lastPort = ports[0] ?? 0
  for (const port of ports) {
    lastPort = port
    try {
      daemon = await startDaemon({
        journal,
        logger: log,
        // The daemon's own `--host` warning (§11). Routed to stderr; it names the
        // host and, by contract, never the token.
        warn: (message) => io.err(message),
        monitorFor: monitorFactory(journal, bind.repoPath, policy.permission),
        authoring,
        attention,
        devices,
        // A live run's traffic goes to its job. Read per request, so a run
        // started — or ended — after this process came up is routed correctly
        // without anyone telling it.
        upstream: (runId) => {
          const job = liveJob(bind.repoPath, runId)
          return job === null ? null : { url: job.url, token: job.token }
        },
        ...(bind.host === undefined ? {} : { host: bind.host }),
        port,
      })
      break
    } catch (error) {
      // A taken stable port moves on to the next candidate; anything else, or
      // the port the operator named, is the failure it looks like.
      if (portInUse(error) && port !== ports[ports.length - 1]) {
        log.info('serve.port_taken', { port })
        continue
      }
      log.error('serve.bind_failed', {
        host: bind.host ?? '127.0.0.1',
        port,
        ...errorFields(error),
      })
      break
    }
  }
  if (daemon === null) {
    attention.stop()
    reportLogFailures(logging.sink, io)
    journal.close()
    removeUiRecord(bind.repoPath, process.pid)
    // Identifiers only: the host and port the operator asked for, no internals.
    io.err(`vinta-ai-maestro: could not bind ${bind.host ?? '127.0.0.1'}:${lastPort}`)
    return FAILED
  }

  // From here on the token is a registered secret: a field that somehow
  // carried it is written as `<redacted>` rather than as access to the UI.
  redactValue(daemon.token)
  redactValue(daemon.coordinatorToken)
  redactValue(daemon.agentToken)
  if (daemon.attentionToken !== null) redactValue(daemon.attentionToken)
  authoring.setDaemonUrl(daemon.url)

  daemon.acceptRuns(
    jobStarter({
      journal,
      repoPath: bind.repoPath,
      policy,
      log: parsed.values,
      logger: log,
      ...(deps.launch === undefined ? {} : { launch: deps.launch }),
    }),
  )

  // Nothing in flight here is lost if this process dies — the runs are in
  // their own jobs — so there is nothing for a fatal handler to record but the
  // crash itself.
  const uninstallCrashHandlers = installCrashHandlers({
    logger: log,
    detail: logging.detail,
    inFlight: () => [],
    onFatal: () => {},
  })

  if (handshakeFd === null) {
    announce(daemon, io, deps.fragment)
  } else {
    // On stdout the handshake is a line of its own, the only one starting `{"v":`.
    const sent = (deps.handshake ?? writeHandshake)(handshakeFd, handshakeOf(daemon))
    if (!sent) log.error('serve.handshake_failed', { fd: handshakeFd })
    io.out(`vinta-ai-maestro: daemon listening on ${daemon.url} (handed to the parent process)`)
  }
  io.out(`Daemon log: ${logging.path}`)

  let announcement: Announcement | null = null
  if (announcing) {
    try {
      announcement = (deps.announce ?? announceService)({
        project,
        hostname: hostname().replace(/\.local\.?$/i, ''),
        port: daemon.port,
        version: RUNNING_VERSION,
        liveRuns: () =>
          journal.runs().filter((run) => run.status === 'running' && liveJob(bind.repoPath, run.id) !== null).length,
        logger: log,
      })
      io.out(`Announced on the local network as "${project}" (_vinta-maestro._tcp).`)
    } catch (error) {
      log.warn('serve.announce_failed', errorFields(error))
      io.err('vinta-ai-maestro: could not announce this ui over multicast DNS; pair with the address instead.')
    }
  }
  if (parsed.values.pair === true) printPairing(devices.openPairing(), daemon, io)

  // A `ui` outlives upgrades — one observed was serving the release from days
  // before. It cannot reload itself, so it says once that it should be restarted.
  const readInstalled = deps.installedVersion ?? installedVersion
  let drifted = false
  const versionCheck = setInterval(() => {
    const installed = readInstalled()
    if (drifted || installed === null || installed === RUNNING_VERSION) return
    drifted = true
    log.warn('serve.version_drift', { running: RUNNING_VERSION, installed })
    io.err(
      `vinta-ai-maestro: this ui is serving ${RUNNING_VERSION}, but ${installed} is now installed. ` +
        'Restart it to serve the new version; runs are separate jobs and are not affected.',
    )
  }, deps.versionCheckMs ?? VERSION_CHECK_MS)
  versionCheck.unref()

  try {
    await (deps.wait ?? (() => untilSignalled().signalled))(daemon)
  } finally {
    clearInterval(versionCheck)
    await announcement?.stop().catch((error: unknown) => log.warn('serve.announce_stop_failed', errorFields(error)))
    removeUiRecord(bind.repoPath, process.pid)
    uninstallCrashHandlers()
    attention.stop()
    await authoring.shutdown()
    await daemon.close()
    log.info('serve.stopped')
    reportLogFailures(logging.sink, io)
    journal.close()
  }
  return OK
}

interface StarterOptions {
  readonly journal: Journal
  readonly repoPath: string
  /** The settings every job this starts is launched with. */
  readonly policy: RunPolicy
  readonly log: LogValues
  /** `ui`'s own log: a start that never happened leaves no run to read. */
  readonly logger?: Logger
  readonly launch?: (args: readonly string[], runId: string) => Promise<LaunchResult>
}

/**
 * `POST /api/runs`, implemented: resolve what was asked for, then launch it as
 * a background job and answer once the job says the run is under way.
 *
 * **The checks are `run`'s, in `run`'s order, through `run`'s functions** —
 * `resumeRefusal`, `jobArgs` — and the preflight is the job's, exactly as it
 * is for `run`. A daemon that was more permissive than the command line would
 * be a second, quieter way to start a run that `run` would have refused.
 *
 * A job that refuses — a failed preflight, a lane pool that would not
 * provision — answers `environment`, and the reason is in the run's job log,
 * which is where the message points. Its text is not relayed: it is the
 * job's console, and the API's refusals are identifiers.
 */
export function jobStarter(options: StarterOptions): RunStartPort {
  const { journal, repoPath, policy } = options
  const log = options.logger ?? nullLogger()
  const plansDir = plansDirFor(repoPath)
  // The same directory the API lists workflows from, derived the same way, so
  // an id the editor offered is an id this can start.
  const store = createWorkflowStore(plansDir)
  const launch =
    options.launch ??
    ((args: readonly string[], runId: string) => launchJob({ repoPath, runId, args }))

  return {
    async start(request: RunStartRequest): Promise<RunStartOutcome> {
      let target: JobTarget

      if (request.kind === 'workflow') {
        // Checked before the read, for the reason `isWorkflowId` exists: an id
        // is turned into a path, and a path is the one thing a caller must not
        // be able to choose.
        if (!isWorkflowId(request.workflowId)) {
          return { ok: false, code: 'unknown_workflow', message: 'no such workflow' }
        }
        const read = store.read(request.workflowId)
        if (!read.ok) {
          return read.reason === 'missing'
            ? { ok: false, code: 'unknown_workflow', message: 'no such workflow' }
            : { ok: false, code: 'invalid_workflow', message: 'workflow file is not valid JSON' }
        }
        // Resolved over the project the same way the job will resolve it, so a
        // plan the job would refuse is refused here, before a process starts.
        const config = await loadProjectConfig(repoPath)
        const parsed = config.ok
          ? resolveWorkflow(read.value, config.config)
          : { ok: false as const, issues: config.issues }
        if (!parsed.ok || parsed.workflow.id !== request.workflowId) {
          return { ok: false, code: 'invalid_workflow', message: 'workflow is not valid' }
        }
        const workflow: Workflow = parsed.workflow
        target = {
          kind: 'workflow',
          path: store.pathOf(workflow.id),
          runId: `${workflow.id}-${Date.now().toString(36)}`,
        }
      } else {
        const refusal = resumeRefusal(journal, repoPath, request.runId)
        if (refusal !== null) return { ok: false, code: refusal.code, message: refusal.message }
        target = { kind: 'resume', runId: request.runId }
      }

      const launched = await launch(jobArgs(target, { repoPath }, policy, options.log), target.runId)
      if (!launched.ok) {
        log.warn('run.job_refused', { run: target.runId, kind: request.kind })
        return {
          ok: false,
          code: 'environment',
          message: `run did not start; see: vinta-ai-maestro logs ${target.runId}`,
        }
      }
      log.info('run.job_started', { run: target.runId, pid: launched.record.pid })
      return { ok: true, runId: target.runId }
    },
  }
}

/** A signal watch that can be called off, for a caller that stopped for another reason. */
export interface SignalWatch {
  /** Resolves on the first signal. Never rejects, and never resolves after `cancel`. */
  readonly signalled: Promise<void>
  /** Unhooks the handlers. Idempotent. */
  cancel(): void
}

/**
 * Resolves on the first SIGINT, SIGTERM or **SIGHUP**.
 *
 * SIGHUP is the one that matters here and the one that was missing. It is what
 * a terminal sends to its foreground process when the window closes, and with
 * no handler for it Node's default action is to die on the spot — no `finally`,
 * no teardown, and for `run` no `run_ended`, so a run whose operator simply
 * closed their terminal stayed `running` in the journal forever with nothing
 * able to tell it apart from one still in flight.
 *
 * Cancellable because `run` races it against the run finishing, and a watch
 * left hooked keeps a listener on a process that is trying to exit.
 */
export function untilSignalled(): SignalWatch {
  let cancel = (): void => {}
  const signalled = new Promise<void>((resolve_) => {
    const stop = (): void => {
      cancel()
      resolve_()
    }
    cancel = (): void => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      process.off('SIGHUP', stop)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    process.once('SIGHUP', stop)
  })
  return { signalled, cancel: () => cancel() }
}

/**
 * Builds the run's coordinator, on demand, once per run.
 *
 * Kept per run rather than built per call, because the operator's questions
 * and the wake-ups from `coordinator/loop.ts` are one conversation: what the
 * coordinator did at three in the morning is what the operator asks about at
 * nine. Cheap to build — a model name, an adapter and a directory; the session
 * only exists once something is said.
 *
 * It reads the frozen workflow to pick its model — the dearest tier on the
 * roster — and to name the phases, so a run whose plan cannot be read has no
 * coordinator rather than a confused one. `env` is what gives it its powers on
 * a live run (`run.ts` builds it once the job's daemon is listening); a host
 * that passes none gets a coordinator that reads and does not act.
 */
export function monitorFactory(
  journal: Journal,
  repoPath: string,
  permission: AgentPermission,
  env?: (runId: string) => Readonly<Record<string, string>> | undefined,
): (runId: string) => Monitor | null {
  const built = new Map<string, Monitor>()
  return (runId) => {
    const kept = built.get(runId)
    if (kept !== undefined) return kept
    let workflow: Workflow
    try {
      workflow = journal.readWorkflow(runId)
    } catch {
      return null
    }
    const monitor = new Monitor({
      // It acts through the run's API and `exec`, not through a lane's write
      // grant. `judged` needs a hook only a run's lanes are given (§17.6), so it
      // runs at `auto` there rather than refusing to start.
      adapter: new ClaudeCodeAdapter({ permission: permission === 'judged' ? 'auto' : permission }),
      model: monitorModel(workflow),
      // Off the snapshot as it is *now*, every question: an amendment to the
      // crew's models reaches the coordinator without a pause and resume.
      modelFor: () => {
        try {
          return monitorModel(journal.readWorkflow(runId))
        } catch {
          return monitorModel(workflow)
        }
      },
      fallbacks: workflow.defaults.model_fallbacks,
      cwd: repoPath,
      ...(env === undefined ? {} : { env: () => env(runId) }),
      // The conversation is written here, so it survives the tab it was had in.
      journal,
    })
    built.set(runId, monitor)
    return monitor
  }
}
