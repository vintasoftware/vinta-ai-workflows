/**
 * The prototype server (§22.3): `prototype-lab dev`, one per prototype session
 * in feedback, run by the `ui` as its own child.
 *
 * **Each server gets its own token** (§22.4, §11). The Maestro tab reads it
 * from a `VITE_` variable, which anything loading the dev server's modules can
 * read, so it is never the operator's: it reaches one session's
 * `/prototype` routes and nothing else, and it stops working the moment its
 * server is stopped or replaced. Tokens are compared in constant time, as the
 * daemon's own are.
 *
 * **The server's output is the project's.** A compile error quotes the screen,
 * so the output goes to the session's `prototype-lab.log` and the daemon log
 * gets the session id and whether the server came up.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname } from 'node:path'

import { createToken, tokenMatches } from '../daemon/auth.ts'
import { nullLogger, type Logger } from '../log/index.ts'

/** The variables the Maestro tab reads (§22.3). */
export const TAB_ENV = {
  url: 'VITE_VINTA_AI_MAESTRO_URL',
  session: 'VITE_VINTA_AI_MAESTRO_SESSION',
  token: 'VITE_VINTA_AI_MAESTRO_TOKEN',
} as const

/** prototype-lab's own default port, where the search for a free one starts. */
export const FIRST_PORT = 6007
const PORT_SPAN = 100
const START_TIMEOUT_MS = 60_000
const ADDRESS = /(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)/
/** Vite's line for a server reachable from other machines; a loopback-only one prints a hint instead. */
const EXPOSED = /Network:\s+https?:\/\//
/** Vite prints its Network line right after the Local one; this is how long to wait for it. */
const NETWORK_LINE_MS = 1_000

export interface ServeOptions {
  readonly repoDir: string
  readonly port: number
  readonly env: Readonly<Record<string, string>>
  readonly logFile: string
}

export interface ServerHandle {
  /** The address the server printed, without a trailing slash. */
  readonly url: string
  stop(): Promise<void>
}

/** Starts one server and answers once it printed its address, or null when it never did. Tests pass a fake. */
export type PrototypeServe = (options: ServeOptions) => Promise<ServerHandle | null>

/** The first port from `from` nobody is listening on, on loopback. */
export async function freePort(from = FIRST_PORT): Promise<number> {
  for (let port = from; port < from + PORT_SPAN; port += 1) {
    const free = await new Promise<boolean>((done) => {
      const probe = createServer()
      probe.once('error', () => done(false))
      probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)))
    })
    if (free) return port
  }
  return 0
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    // The group: npx's own child, vite, would outlive a kill of npx alone.
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
}

/**
 * The project's own `npx prototype-lab dev`, never fetched from the network.
 *
 * Loopback only. prototype-lab's `--host` is a switch that *adds* the network,
 * so it is never passed, and a server the project's own config put on the
 * network anyway is stopped rather than used: its pages carry the tab's
 * token, and its screens the project's code.
 */
export const serveDev: PrototypeServe = (options) =>
  new Promise((done) => {
    mkdirSync(dirname(options.logFile), { recursive: true })
    writeFileSync(options.logFile, '', { mode: 0o600 })
    const child = spawn('npx', ['--no', 'prototype-lab', 'dev', '--port', String(options.port)], {
      cwd: options.repoDir,
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...options.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    })
    let settled = false
    let seen = ''
    let local: string | null = null
    let grace: ReturnType<typeof setTimeout> | undefined
    const settle = (handle: ServerHandle | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      if (handle === null) killTree(child)
      done(handle)
    }
    const stop = (): Promise<void> =>
      new Promise((stopped) => {
        if (child.exitCode !== null || child.signalCode !== null) return stopped()
        child.once('close', () => stopped())
        killTree(child)
      })
    // Best-effort: the server outlives a removed session directory for a moment, and a
    // throw here would be uncaught, in a stream handler, and take the `ui` down with it.
    const log = (text: string): void => {
      try {
        appendFileSync(options.logFile, text)
      } catch {}
    }
    const take = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      log(text)
      if (settled) return
      seen = (seen + text).slice(-4000)
      if (EXPOSED.test(seen)) {
        log('\nmaestro stopped this server: it listened on the network, not on loopback only.\n')
        return settle(null)
      }
      const match = ADDRESS.exec(seen)
      if (match === null || local !== null) return
      const url = (match[1] as string).replace(/\/$/, '')
      local = url
      grace = setTimeout(() => settle({ url, stop }), NETWORK_LINE_MS)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    child.on('error', () => settle(null))
    child.on('close', () => settle(null))
    const timer = setTimeout(() => settle(null), START_TIMEOUT_MS)
  })

interface Running {
  readonly url: string
  readonly origin: string
  readonly token: string
  readonly handle: ServerHandle
}

export interface PrototypeServersOptions {
  readonly serve?: PrototypeServe
  /** Registers a token as a secret, so no log line can carry it. */
  readonly onSecret?: (token: string) => void
  readonly logger?: Logger
}

export interface StartOptions {
  readonly repoDir: string
  /** The daemon's origin, for the tab. */
  readonly daemonUrl: string
  readonly logFile: string
}

/** Every prototype server this `ui` runs, by session. */
export class PrototypeServers {
  readonly #serve: PrototypeServe
  readonly #onSecret: (token: string) => void
  readonly #log: Logger
  readonly #running = new Map<string, Running>()
  /** Starts in flight, so two requests for one session start one server. */
  readonly #starting = new Map<string, Promise<Running | null>>()

  constructor(options: PrototypeServersOptions = {}) {
    this.#serve = options.serve ?? serveDev
    this.#onSecret = options.onSecret ?? (() => undefined)
    this.#log = options.logger ?? nullLogger()
  }

  /** The running server's address and origin, or null. */
  get(session: string): { readonly url: string; readonly origin: string } | null {
    const running = this.#running.get(session)
    return running === undefined ? null : { url: running.url, origin: running.origin }
  }

  /** Starts the session's server, replacing a running one. Null when it did not come up. */
  async start(session: string, options: StartOptions): Promise<{ readonly url: string } | null> {
    const pending = this.#starting.get(session)
    if (pending !== undefined) {
      const running = await pending
      return running === null ? null : { url: running.url }
    }
    const work = this.#start(session, options)
    this.#starting.set(session, work)
    try {
      const running = await work
      return running === null ? null : { url: running.url }
    } finally {
      this.#starting.delete(session)
    }
  }

  async #start(session: string, options: StartOptions): Promise<Running | null> {
    await this.stop(session)
    const token = createToken()
    this.#onSecret(token)
    const port = await freePort()
    const handle = await this.#serve({
      repoDir: options.repoDir,
      port,
      logFile: options.logFile,
      env: { [TAB_ENV.url]: options.daemonUrl, [TAB_ENV.session]: session, [TAB_ENV.token]: token },
    })
    if (handle === null) {
      this.#log.warn('authoring.prototype_server_failed', { session })
      return null
    }
    const running: Running = { url: handle.url, origin: new URL(handle.url).origin, token, handle }
    this.#running.set(session, running)
    this.#log.info('authoring.prototype_server_started', { session, port: new URL(handle.url).port })
    return running
  }

  /** Stops the session's server; its token stops working with it. */
  async stop(session: string): Promise<void> {
    const running = this.#running.get(session)
    if (running === undefined) return
    this.#running.delete(session)
    await running.handle.stop()
    this.#log.info('authoring.prototype_server_stopped', { session })
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((session) => this.stop(session)))
  }

  /** The session a presented token belongs to, or null. */
  sessionOfToken(presented: string | null): string | null {
    if (presented === null) return null
    for (const [session, running] of this.#running) {
      if (tokenMatches(running.token, presented)) return session
    }
    return null
  }
}
