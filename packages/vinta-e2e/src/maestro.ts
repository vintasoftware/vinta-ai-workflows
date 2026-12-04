/**
 * The sample project's maestro: its `ui` server, the authoring API behind the
 * page, and `status --json` for runs.
 *
 * The URL `ui` prints carries the access token. It is kept in memory only —
 * the server's log has it redacted, and the run's state file never holds it,
 * so a resumed run starts a fresh server with a fresh token.
 *
 * With Maestro Desktop the app starts `ui` and never shows its token: the e2e
 * attaches to the `ui` through Open in browser's one-time link instead
 * (`desktop.ts`), and stopping it is the app's business.
 */
import { join } from 'node:path'

import { freePort, type Log, run, serve, sleep, waitUntil } from './shell.ts'

export type SessionStatus =
  | 'starting'
  | 'working'
  | 'awaiting_answers'
  | 'awaiting_review'
  | 'awaiting_feedback'
  | 'interrupted'
  | 'stalled'
  | 'done'
  | 'failed'
  | 'cancelled'

/** The fields of maestro's `AuthoringRecord` the run reads. */
export interface Session {
  id: string
  skill:
    | 'create-spec'
    | 'plan-architecture'
    | 'plan-feature'
    | 'build-prototype'
    | 'vinta-bootstrap-ai-tools'
  status: SessionStatus
  round: number | null
  reason: string | null
  artifacts: string[]
  review: string | null
  prototype: string | null
  approved_at: string | null
  /** Repo-relative. */
  interview_dir: string
  updated_at: string
}

export interface AuthoringIndex {
  plansDir: string
  prototyping: { enabled: boolean; missing: string | null; prototypesDir: string }
  skills: Record<string, boolean>
}

export interface PrototypeView {
  status: string
  server: { url: string; entry: string } | null
}

export interface RunNode {
  nodeId: string
  status: string
  wave: number
  step: string | null
  /** Parked on a question only a person can answer (`vinta-ai-maestro node answer`). */
  asking: boolean
  question: { question: string; choices?: string[] } | null
}

export interface RunStatus {
  runId: string
  workflowId: string
  state: string
  startedAt: number
  endedAt: number | null
  nodes: RunNode[]
}

const LIVE: ReadonlySet<SessionStatus> = new Set(['starting', 'working'])
const URL_LINE = /(http:\/\/[^\s/]+)\/\?token=([A-Za-z0-9_-]+)/

export class Maestro {
  readonly origin: string
  readonly #token: string
  readonly #stop: () => Promise<void>
  readonly #bin: string
  readonly #project: string
  readonly #log: Log

  private constructor(
    origin: string,
    token: string,
    stop: () => Promise<void>,
    project: string,
    log: Log,
  ) {
    this.origin = origin
    this.#token = token
    this.#stop = stop
    this.#project = project
    this.#bin = join(project, 'node_modules', '.bin', 'vinta-ai-maestro')
    this.#log = log
  }

  static async start(project: string, log: Log, permission: string): Promise<Maestro> {
    const port = await freePort()
    const bin = join(project, 'node_modules', '.bin', 'vinta-ai-maestro')
    const server = serve(
      bin,
      ['ui', '--repo', project, '--port', String(port), '--permission', permission],
      {
        cwd: project,
        logFile: log.file('maestro-ui.log'),
        redact: /token=[A-Za-z0-9_-]+/g,
      },
    )
    const match = await waitUntil(
      'maestro ui to print its URL',
      () => {
        if (server.child.exitCode !== null)
          throw new Error(
            `maestro ui exited ${server.child.exitCode}; see ${log.file('maestro-ui.log')}`,
          )
        return URL_LINE.exec(server.output()) ?? undefined
      },
      { timeoutMs: 60_000, intervalMs: 300 },
    )
    log.info(`maestro ui on ${match[1]}`)
    return new Maestro(match[1] ?? '', match[2] ?? '', () => server.stop(), project, log)
  }

  /** A `ui` someone else started and stops: Maestro Desktop's. */
  static attach(
    origin: string,
    token: string,
    project: string,
    log: Log,
    stop: () => Promise<void>,
  ): Maestro {
    log.info(`attached to Maestro Desktop's maestro ui on ${origin}`)
    return new Maestro(origin, token, stop, project, log)
  }

  /** The page's URL with the token, at a hash route. Never log it. */
  page(route = ''): string {
    return `${this.origin}/?token=${this.#token}${route}`
  }

  async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const response = await fetch(`${this.origin}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    if (!response.ok)
      throw new Error(
        `${init.method ?? 'GET'} ${path} → ${response.status} ${(await response.text()).slice(0, 300)}`,
      )
    return (await response.json()) as T
  }

  index(): Promise<AuthoringIndex> {
    return this.api<AuthoringIndex>('/api/authoring')
  }

  async session(id: string): Promise<Session> {
    return (await this.api<{ session: Session }>(`/api/authoring/${encodeURIComponent(id)}`))
      .session
  }

  prototypeView(id: string): Promise<PrototypeView> {
    return this.api<PrototypeView>(`/api/authoring/${encodeURIComponent(id)}/prototype`)
  }

  /**
   * Waits for the session's turn to end, and refuses the statuses no answer
   * fixes. `since` is the record's `updated_at` before the action that started
   * the turn: until the host has picked the action up, the record still shows
   * the status it had, which would read as the turn already over.
   */
  async settle(id: string, timeoutMs: number, since?: string): Promise<Session> {
    const session = await waitUntil(
      `session ${id} to finish its turn`,
      async () => {
        const current = await this.session(id)
        if (since !== undefined && current.updated_at === since) return undefined
        return LIVE.has(current.status) ? undefined : current
      },
      { timeoutMs, intervalMs: 4000 },
    )
    if (
      session.status === 'failed' ||
      session.status === 'stalled' ||
      session.status === 'cancelled' ||
      session.status === 'interrupted'
    ) {
      throw new Error(
        `session ${id} is ${session.status}${session.reason === null ? '' : `: ${session.reason}`}`,
      )
    }
    return session
  }

  async status(runId: string): Promise<RunStatus> {
    const result = await run(this.#bin, ['status', runId, '--json', '--repo', this.#project], {
      cwd: this.#project,
      logFile: this.#log.file('maestro-status.log'),
    })
    return JSON.parse(result.stdout) as RunStatus
  }

  async stop(): Promise<void> {
    await this.#stop()
    // The prototype viewer is maestro's child; give it a moment to go with it.
    await sleep(500)
  }
}
