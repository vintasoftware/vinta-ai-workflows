/**
 * The daemon process: one HTTP listener, one WebSocket path, the operator's
 * token — and two narrower ones, held by the run coordinator and the agents.
 *
 * §11's four rules are enforced here rather than described:
 *
 * - **`127.0.0.1` by default.** `host` defaults to loopback and a non-loopback
 *   bind must be asked for by name. This is the difference between a port only
 *   this machine can reach and a port every machine on the café wifi can, and
 *   the default is the one that cannot surprise anybody.
 * - **A warning on `--host`.** Binding wider is legitimate — a remote dev box,
 *   a container — so it is allowed and announced. The warning names the host
 *   and never the token.
 * - **The token on every request.** Enforced by the API's own middleware for
 *   HTTP, and by `#upgrade` below for the WebSocket. Only the operator's token
 *   and a paired device's (§25) open a socket or are forwarded to a job; the
 *   coordinator's and the agents' reach the HTTP API alone, and there only
 *   what `api.ts` lets them. A device's socket carries events and never a
 *   terminal, and its HTTP request is held to `deviceMayReach` before it is
 *   forwarded, so a job never has to judge one.
 * - **Rejected at the handshake.** An unauthenticated upgrade is answered with
 *   a plain `401` on the raw socket and the socket is destroyed — the protocol
 *   switch never happens, so there is no moment at which an unauthenticated
 *   peer holds a WebSocket to close afterwards. Closing after `handleUpgrade`
 *   would mean an anonymous client had already been handed a live channel and
 *   had to be trusted to honour a close frame.
 *
 * Hono runs on the Fetch API; `bridge.ts` converts one `IncomingMessage` into
 * a `Request` and streams the `Response` back.
 */
import { createServer, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AttentionFeed } from '../attention/feed.ts'
import type { AuthoringHost } from '../authoring/host.ts'
import type { Journal } from '../journal/journal.ts'
import { errorFields, nullLogger, type Logger } from '../log/index.ts'
import type { Monitor } from '../monitor/monitor.ts'
import { createApi } from './api.ts'
import { LOOPBACK, respond } from './bridge.ts'
import { createToken, isLoopback, presentedToken, tokenMatches } from './auth.ts'
import type { DaemonRun, RunStartPort } from './control.ts'
import { deviceMayReach, routePathOf, type DeviceRegistry } from './devices.ts'
import { forwardHttp, relaySocket, runOfPath, type UpstreamFor } from './proxy.ts'
import { DEFAULT_POLL_MS, EventStream } from './stream.ts'

/** The only path that upgrades. Everything else is HTTP (§10). */
const WS_PATH = '/ws'

export interface DaemonOptions {
  readonly journal: Journal
  /** Defaults to `127.0.0.1`. Anything else is `--host`, and is warned about. */
  readonly host?: string
  /** Defaults to `0` — an OS-assigned port, printed with the URL. */
  readonly port?: number
  /** Defaults to a fresh 256-bit random token. Supplying one is for tests. */
  readonly token?: string
  readonly pollMs?: number
  /**
   * Where the built UI is read from (§10). Defaults to this package's
   * `dist/ui`; supplying one is for tests. Nothing outside it is ever served.
   */
  readonly uiDir?: string
  /** `false` for a run's job: the app shell is `ui`'s to serve. See `ApiOptions.serveUi`. */
  readonly serveUi?: boolean
  /**
   * The job hosting a run, for `ui` (`proxy.ts`). Every request and socket
   * addressed to a run it resolves is forwarded there once the token checks.
   */
  readonly upstream?: UpstreamFor
  /** Where the `--host` warning goes. `console.warn` by default. */
  readonly warn?: (message: string) => void
  /**
   * Builds the monitor for a run (`monitor/monitor.ts`). Absent for a host that
   * wired no harness, and then the endpoint refuses instead of pretending.
   */
  readonly monitorFor?: (runId: string) => Monitor | null
  /** Passed through to the API: how long a lease request waits before `202`. */
  readonly leaseWaitMs?: number
  /**
   * The daemon's own log. Absent in tests and on a host that wired none, and
   * then nothing is written.
   *
   * It never receives the token. `announce` in `serve.ts` is the one writer of
   * that string, and `redactValue` is what holds this to it: the token is
   * registered as a secret before this function is called, so a field which
   * somehow carried it would come back `<redacted>` rather than as the access
   * to the run.
   */
  readonly logger?: Logger
  /** §21's hosted authoring sessions, for the `ui`. */
  readonly authoring?: AuthoringHost
  /** §25's paired devices, for the `ui`. Told where the listener bound once it has. */
  readonly devices?: DeviceRegistry
  /** §9.1's project-wide attention feed, for the `ui`. Enables `/api/attention` and the attention token. */
  readonly attention?: AttentionFeed
}

export interface Daemon {
  /** `http://host:port`, without the token. */
  readonly url: string
  readonly host: string
  readonly port: number
  /** Required on every request and on the upgrade. Never logged (§11). */
  readonly token: string
  /**
   * The run coordinator's token: accepted by the HTTP API only, and every
   * request carrying it is the coordinator's (`coordinator/`). Never logged.
   */
  readonly coordinatorToken: string
  /**
   * The token a run's lanes are handed: accepted by the HTTP API only, and
   * there only for the agent's own leases, gates and hooks (`AGENT_ROUTES` in
   * `api.ts`). Never logged.
   */
  readonly agentToken: string
  /**
   * The read-only attention token: `GET /api/attention` and its stream, and
   * nothing else. Minted only when `attention` was supplied. Never logged.
   */
  readonly attentionToken: string | null
  /** Makes a run reachable. Runs are registered as they start. */
  register(run: DaemonRun): void
  /**
   * Lets `POST /api/runs` start runs on this daemon. Until it is called — and
   * on a host that never calls it — that endpoint refuses.
   *
   * After boot rather than in `DaemonOptions`, because of a genuine ordering
   * knot: a run's agents are told where to reach the daemon through
   * `MAESTRO_URL`/`MAESTRO_TOKEN`, so anything that can start a run needs the
   * URL and the token — and both only exist once the listener has a port. The
   * alternative was a factory taking a half-built daemon, which is a worse
   * thing to have to reason about than one setter.
   */
  acceptRuns(starter: RunStartPort): void
  close(): Promise<void>
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const host = options.host ?? LOOPBACK
  const token = options.token ?? createToken()
  const coordinatorToken = createToken()
  const agentToken = createToken()
  const attentionToken = options.attention === undefined ? null : createToken()
  const log = options.logger ?? nullLogger()
  const runs = new Map<string, DaemonRun>()
  // Read through a getter below, so `acceptRuns` after boot is visible to a
  // request that arrives after it.
  let starter: RunStartPort | undefined

  if (!isLoopback(host)) {
    log.warn('daemon.non_loopback_bind', { host })
    const warn = options.warn ?? ((message: string) => console.warn(message))
    warn(
      `vinta-ai-maestro: binding to non-loopback host "${host}". The API and its runs are ` +
        'reachable from other machines on this network; the token is the only thing ' +
        'between them and this project.',
    )
  }

  const app = createApi({
    journal: options.journal,
    token,
    coordinatorToken,
    agentToken,
    runs,
    get runStarter(): RunStartPort | undefined {
      return starter
    },
    ...(options.uiDir === undefined ? {} : { uiDir: options.uiDir }),
    ...(options.serveUi === undefined ? {} : { serveUi: options.serveUi }),
    ...(options.monitorFor === undefined ? {} : { monitorFor: options.monitorFor }),
    ...(options.leaseWaitMs === undefined ? {} : { leaseWaitMs: options.leaseWaitMs }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.upstream === undefined ? {} : { upstream: options.upstream }),
    ...(options.authoring === undefined ? {} : { authoring: options.authoring }),
    ...(options.devices === undefined ? {} : { devices: options.devices }),
    ...(options.attention === undefined || attentionToken === null
      ? {}
      : { attention: options.attention, attentionToken }),
  })
  const stream = new EventStream(options.journal, options.pollMs ?? DEFAULT_POLL_MS)
  const sockets = new WebSocketServer({ noServer: true })

  const upstream = options.upstream
  const devices = options.devices
  const server = createServer((req, res) => {
    // Forwarded only once the token checks: an unauthenticated request falls
    // through to the API, whose middleware answers it `401` like any other.
    // The operator's token, or a device's on a path a device may reach: the
    // request leaves carrying the job's operator token, so forwarding on an
    // agent's would hand the agent the run, and forwarding a device's refused
    // path would hand it `exec` or the plan. Anything not forwarded falls
    // through to the API, which refuses it by the same rule.
    if (upstream !== undefined) {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? LOOPBACK}`)
      const runId = runOfPath(url.pathname)
      const target = runId === null || runs.has(runId) ? null : upstream(runId)
      if (target !== null) {
        const presented = presentedToken(req.headers.authorization, url)
        const allowed =
          tokenMatches(token, presented) ||
          (devices?.authenticate(presented) != null && deviceMayReach(req.method ?? 'GET', routePathOf(url)))
        if (allowed) {
          void forwardHttp(req, res, url, target, log)
          return
        }
      }
    }
    void respond(app, req, res, log)
  })
  server.on('upgrade', (req, socket, head) => {
    upgrade({
      req,
      socket,
      head,
      token,
      journal: options.journal,
      runs,
      sockets,
      stream,
      log,
      ...(upstream === undefined ? {} : { upstream }),
      ...(devices === undefined ? {} : { devices }),
    })
  })

  /**
   * A listener error after `listen` succeeded — the port going away under a
   * sleeping laptop, an `EMFILE` under load. Node emits it and, with no
   * handler, terminates the process: the daemon and every run it hosts, on an
   * event with no other trace anywhere.
   */
  server.on('error', (error) => {
    log.error('daemon.server_error', { ...errorFields(error) })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    log.error('daemon.no_port')
    server.close()
    throw new Error('daemon: listener did not report a port')
  }

  // The host and the port, never the token (§11) — `redactValue` enforces it
  // rather than this remembering to.
  log.info('daemon.listening', { host: address.address, port: address.port })
  devices?.listening(address.address, address.port)

  return {
    url: `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`,
    host: address.address,
    port: address.port,
    token,
    coordinatorToken,
    agentToken,
    attentionToken,
    register(run: DaemonRun): void {
      runs.set(run.runId, run)
      log.info('daemon.run_registered', { run: run.runId })
    },
    acceptRuns(port: RunStartPort): void {
      starter = port
      log.info('daemon.accepting_runs')
    },
    async close(): Promise<void> {
      log.info('daemon.closing', { sockets: sockets.clients.size, runs: runs.size })
      stream.close()
      for (const socket of sockets.clients) socket.terminate()
      await new Promise<void>((resolve) => sockets.close(() => resolve()))
      // Keep-alive connections would otherwise hold `close` open until they
      // time out, which is a handle outliving the daemon by any definition.
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      })
    },
  }
}

interface UpgradeContext {
  readonly req: IncomingMessage
  readonly socket: Duplex
  readonly head: Buffer
  readonly token: string
  /** What says a run *exists*. The registry below only says whether it is live. */
  readonly journal: Journal
  readonly runs: ReadonlyMap<string, DaemonRun>
  readonly sockets: WebSocketServer
  readonly stream: EventStream
  readonly log: Logger
  readonly upstream?: UpstreamFor
  readonly devices?: DeviceRegistry
}

/**
 * Auth first, then the run, then the protocol switch. Never the other way round.
 *
 * "Then the run" means *the journal has it*, not *this process is driving it*.
 * A socket is how a run is read live, and a run stays readable long after the
 * scheduler that drove it is gone (§5.3). What a finished run no longer has is
 * anything to steer, which is the PTY channel's problem and is handled there.
 *
 * Every refusal is recorded with its *reason*, because from the browser they
 * are one symptom: the socket closes and the run view stops updating. A bad
 * token, an unknown run and a malformed cursor need three different fixes, and
 * this is the only place that can still tell them apart — after `refuse` the
 * socket is gone and the client was handed a bare status line.
 */
function upgrade(context: UpgradeContext): void {
  const { req, socket, head, log } = context
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? LOOPBACK}`)

  // The operator's token, or a paired device's. A socket carries PTY takeover,
  // which types into an agent's session — not a channel the agent's own token
  // may open — and on a device's socket the terminal half is never built.
  const presented = presentedToken(req.headers.authorization, url)
  const operator = tokenMatches(context.token, presented)
  const device = operator ? null : (context.devices?.authenticate(presented) ?? null)
  if (!operator && device === null) {
    log.warn('ws.refused', { reason: 'unauthorized' })
    return refuse(socket, 401, 'Unauthorized')
  }
  const terminal = operator
  // Revoking a device closes the sockets it holds (§25.3).
  const tracked = (ws: WebSocket): void => {
    if (device === null || context.devices === undefined) return
    ws.once('close', context.devices.trackSocket(device.id, ws))
  }
  if (url.pathname !== WS_PATH) {
    log.warn('ws.refused', { reason: 'not_found', path: url.pathname })
    return refuse(socket, 404, 'Not Found')
  }

  const runId = url.searchParams.get('run') ?? ''

  // A run hosted by a live job is that job's to stream: its PTY channel is the
  // only one that can reach the run's sessions. Relayed, not redirected, so
  // the browser never holds the job's token.
  const target = context.runs.has(runId) ? null : (context.upstream?.(runId) ?? null)
  if (target !== null) {
    context.sockets.handleUpgrade(req, socket, head, (ws) => {
      log.debug('ws.relayed', { run: runId, ...(device === null ? {} : { device: device.id }) })
      tracked(ws)
      relaySocket(ws, url, target, log, { terminal })
    })
    return
  }

  // The journal says whether a run *exists*; the registry only says whether it
  // is *live*. This is `resolveRead`'s sibling in `api.ts`, and it is here for
  // the same reason: that one used to demand a registry entry as well as a
  // journal row, so every finished run answered 404 to every read.
  //
  // This half was worse, because it was not only finished runs. `serve`
  // registers no runs of its own, so the registry it holds is *empty* and
  // every run it served was "unknown" to this check — while every HTTP read of
  // that same run worked, because those resolve against the journal. One
  // morning's `serve` logged 472 identical `ws.refused` / `unknown_run`
  // warnings for a run that was on disk and `done`: the operator had the
  // transcripts in front of them and a socket that would not open, and the
  // browser's reconnect timer kept asking for as long as the tab was up.
  //
  // A run the journal does not have is still refused — that one really is a
  // typo in the fragment, and answering it with a socket that would never
  // carry a frame would be worse than a 404. What changed is only which
  // question is asked.
  const live = context.runs.has(runId)
  if (!live && context.journal.run(runId) === undefined) {
    log.warn('ws.refused', { reason: 'unknown_run', run: runId })
    return refuse(socket, 404, 'Not Found')
  }

  const since = Number(url.searchParams.get('since') ?? '0')
  if (!Number.isInteger(since) || since < 0) {
    log.warn('ws.refused', { reason: 'bad_cursor', run: runId })
    return refuse(socket, 400, 'Bad Request')
  }

  context.sockets.handleUpgrade(req, socket, head, (ws) => {
    log.debug('ws.attached', { run: runId, since, live, ...(device === null ? {} : { device: device.id }) })
    ws.once('close', () => log.debug('ws.detached', { run: runId }))
    tracked(ws)
    // Read through the map rather than closed over `live`, so a run resumed on
    // this daemon after the tab was already open becomes steerable on the
    // socket it already holds instead of after a reconnect.
    context.stream.attach(ws, runId, since, () => context.runs.has(runId), { terminal })
  })
}

/** A bare HTTP response on the raw socket: no protocol switch ever happens. */
function refuse(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

// ---------------------------------------------------------------------------
// The Fetch bridge
// ---------------------------------------------------------------------------

