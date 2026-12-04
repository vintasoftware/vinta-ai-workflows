/**
 * A stand-in daemon: a real `node:http` listener on an ephemeral port, a real
 * WebSocket upgrade, and an append-only event log with the journal's exclusive
 * `since` semantics.
 *
 * A fetch/WebSocket fake would have been less code, and would have tested less
 * than nothing here. The two properties this step has to prove — that a
 * reconnect resumes at its cursor with no gap and no duplicate, and that a
 * reload rebuilds from a snapshot plus that cursor — are properties of the
 * transport. Faking the transport would leave the assertions describing the
 * fake. So the socket is real, the upgrade is real, the token is checked on
 * both, and the only thing simulated is the scheduler behind it.
 *
 * Every response is validated with the daemon's own schemas **on the way out**,
 * so this stub cannot drift from the contract either: a shape change breaks
 * the tests from both sides at once. `corrupt` is the deliberate exception —
 * that is the test that proves the client is parsing at all.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { z } from 'zod'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  PtyClientFrameSchema,
  PtyServerFrameSchema,
  type PtyClientFrame,
  type PtyServerFrame,
} from '../../src/daemon/pty-frames.ts'
import {
  AddContextRequestSchema,
  AnswerRequestSchema,
  EventFrameSchema,
  EventPageSchema,
  NoArgsRequestSchema,
  MonitorAskSchema,
  MonitorAskedSchema,
  MonitorHistorySchema,
  NodeChangesSchema,
  NodeDetailSchema,
  OkResponseSchema,
  RunUsageResponseSchema,
  UnattendedResponseSchema,
  IntegrationHistoryResponseSchema,
  RunAnalyticsResponseSchema,
  type IntegrationHistoryResponse,
  type RunAnalyticsResponse,
  RedirectRequestSchema,
  RunListResponseSchema,
  RunSnapshotSchema,
  StartRunRequestSchema,
  StartRunResponseSchema,
  WorkflowListResponseSchema,
  WorkflowResponseSchema,
  toIssues,
  toWireIssues,
  type EventFrame,
  type NodeChanges,
  type NodeDetail,
  type RunSnapshot,
  type RunUsageResponse,
  type UnattendedResponse,
  type RunSummary,
} from '../../src/daemon/schemas.ts'
import { parseWorkflow } from '../../src/validate.ts'
import { AttentionFeed } from '../../src/attention/feed.ts'
import type { AttentionSource } from '../src/attention-client.ts'

type StoredEvent = EventFrame['events'][number]

/**
 * The five operations of §9, with the daemon's own request schemas. A body the
 * daemon would reject is rejected here too, which is what makes "posts the
 * right body" an assertion about the contract rather than about this file.
 */
const OPERATIONS: Readonly<Record<string, z.ZodType>> = {
  context: AddContextRequestSchema,
  redirect: RedirectRequestSchema,
  pause: NoArgsRequestSchema,
  abort: NoArgsRequestSchema,
  answer: AnswerRequestSchema,
}

/** One accepted §9 operation, as the stub received it off the wire. */
export interface Post {
  readonly runId: string
  readonly nodeId: string
  /** The endpoint segment: `context`, `redirect`, `pause`, `abort`, `answer`. */
  readonly operation: string
  /** Parsed by the daemon's schema for that endpoint. */
  readonly body: unknown
}

/** One accepted workflow save, as the stub received it off the wire. */
export interface WorkflowPut {
  readonly id: string
  /** The body, parsed by the same validator the daemon uses. */
  readonly workflow: unknown
}

/** An event as a test writes it: the log assigns `id` and `ts`. */
export interface NewEvent {
  readonly nodeId: string | null
  readonly type: string
  readonly payload: unknown
}

export interface Connection {
  readonly since: number
  readonly sent: number[]
}

/** One accepted read of §13.2's event page, as the stub received it. */
export interface EventRead {
  readonly runId: string
  readonly since: number
  readonly limit: number
  /** How many events the stub answered with. */
  readonly served: number
}

export interface StubOptions {
  readonly runs: readonly RunSummary[]
  readonly snapshots: Readonly<Record<string, RunSnapshot>>
  /** Node details, keyed `${runId}/${nodeId}`. Anything else is `unknown_node`. */
  readonly details?: Readonly<Record<string, NodeDetail>>
  /**
   * What each node changed, keyed the same way. A node with no entry answers
   * 404 — a daemon older than this browser — and the card has to say so
   * rather than show an empty list as though nothing changed.
   */
  readonly changes?: Readonly<Record<string, NodeChanges>>
  /**
   * §15.6's rollup, by run id. A run with no entry answers 404 — which is what
   * a daemon older than this browser looks like, and the run view has to keep
   * drawing the graph through it.
   */
  readonly usage?: Readonly<Record<string, RunUsageResponse>>
  /** Decisions made unattended, by run. A known run without an entry has none. */
  readonly unattended?: Readonly<Record<string, UnattendedResponse['decisions']>>
  /** The integration worktree's record, by run. A known run without an entry has none. */
  readonly integration?: Readonly<Record<string, IntegrationHistoryResponse['steps']>>
  /** §13.3's analytics, by run. A run with no entry answers 404, as an older daemon would. */
  readonly analytics?: Readonly<Record<string, RunAnalyticsResponse>>
  /** §13.6's post-mortem, by run. A run with no entry answers `no_postmortem`. */
  readonly postmortems?: Readonly<Record<string, unknown>>
  readonly events?: readonly NewEvent[]
  /** Serve a body that does not match the schema, to prove the client parses. */
  readonly corrupt?: 'snapshot' | 'frame'
  /**
   * The editable workflow documents, by id. Served and saved with the daemon's
   * own schemas and its own validator, so a workflow this stub accepts is one
   * the daemon would accept too.
   */
  readonly workflows?: Readonly<Record<string, unknown>>
}

export interface StubDaemon {
  readonly origin: string
  readonly token: string
  /** One entry per accepted upgrade, in order, with the `since` it asked for. */
  readonly connections: readonly Connection[]
  /**
   * Every PTY frame a client sent, in order, parsed by the daemon's own
   * schema. They arrive on the run's socket, which is the point: §10 carries
   * both channels on one connection, so `connections` staying at one while
   * these accumulate is what proves the terminal opened none of its own.
   */
  readonly ptyFrames: readonly PtyClientFrame[]
  /** Sends a PTY frame to every attached socket, validated on the way out. */
  readonly emitPty: (frame: PtyServerFrame) => void
  /** Every §9 operation the stub accepted, in order. */
  readonly posts: readonly Post[]
  /** Every run-level pause or stop the stub accepted (§9.3), in order. */
  readonly halts: readonly { runId: string; mode: 'pause' | 'stop' }[]
  /** Every process stop the view posted, in order. */
  readonly stops: readonly { runId: string; nodeId: string; pid: number }[]
  /** Makes the next pause or stop answer 409 with this error code. */
  readonly refuseHalt: (code: string) => void
  /** Every workflow save the stub accepted, in order. */
  readonly puts: readonly WorkflowPut[]
  /** Every `POST /api/runs` the stub accepted, parsed by the daemon's schema, in order. */
  readonly starts: readonly z.infer<typeof StartRunRequestSchema>[]
  /** Makes the next run start answer 409 with this error code. */
  readonly refuseStart: (code: string) => void
  /** Every §13.2 event-page read the stub served, in order. */
  readonly eventReads: readonly EventRead[]
  /** What the stub holds for a workflow id right now. */
  readonly workflow: (id: string) => unknown
  readonly emit: (...events: NewEvent[]) => void
  /**
   * `/api/attention/events`, in process: jsdom has no `EventSource`, so the
   * page is handed this source instead (`render-app.tsx`). The feed is the
   * daemon's own, folded over what `emit` journalled; the SSE route around it
   * is tested beside the daemon.
   */
  readonly attention: AttentionSource
  /** How many pages hold the attention stream open right now. */
  readonly attentionSubscribers: () => number
  readonly setSnapshot: (runId: string, snapshot: RunSnapshot) => void
  readonly setNodeDetail: (runId: string, nodeId: string, detail: NodeDetail) => void
  readonly setNodeChanges: (runId: string, nodeId: string, changes: NodeChanges) => void
  /** Every read of a node's changes, in order, with whether the patch was asked for. */
  readonly changeReads: readonly { runId: string; nodeId: string; patch: boolean }[]
  /** Every question posted to the monitor, in order, parsed by the daemon's schema. */
  readonly asked: readonly { runId: string; text: string }[]
  /**
   * Appends to a monitor conversation the way the daemon does — one entry at a
   * time, while `pending` stays true. The turn is driven from the test rather
   * than by a timer, because what is under test is a client that watches a
   * conversation grow, and a client that polls is only testable against a
   * server whose growth somebody else decides.
   */
  readonly monitorSays: (runId: string, ...entries: unknown[]) => void
  /** Ends the turn: the next `GET` reports `pending: false`. */
  readonly monitorDone: (runId: string) => void
  /** Kills every open socket without a close handshake — a dropped connection. */
  readonly drop: () => void
  readonly close: () => Promise<void>
}

const TOKEN = 'stub-token'

export async function startStubDaemon(options: StubOptions): Promise<StubDaemon> {
  const snapshots = new Map(Object.entries(options.snapshots))
  const details = new Map(Object.entries(options.details ?? {}))
  const changesByNode = new Map(Object.entries(options.changes ?? {}))
  const changeReads: { runId: string; nodeId: string; patch: boolean }[] = []
  const usageByRun = new Map(Object.entries(options.usage ?? {}))
  const posts: Post[] = []
  const halts: { runId: string; mode: 'pause' | 'stop' }[] = []
  const stops: { runId: string; nodeId: string; pid: number }[] = []
  let haltRefusal: string | null = null
  const puts: WorkflowPut[] = []
  const starts: z.infer<typeof StartRunRequestSchema>[] = []
  let startRefusal: string | null = null
  const workflows = new Map(Object.entries(options.workflows ?? {}))
  const log: StoredEvent[] = []
  const eventReads: EventRead[] = []
  const connections: Connection[] = []
  const asked: { runId: string; text: string }[] = []
  const conversations = new Map<string, { entries: unknown[]; pending: boolean }>()
  const ptyFrames: PtyClientFrame[] = []
  const attached = new Map<WebSocket, { runId: string; cursor: number; record: Connection }>()
  let attentionSubscribers = 0
  // No coordinator: the stub has none to hold an agent's question.
  const feed = new AttentionFeed({
    journal: {
      runs: () =>
        options.runs.map((run) => ({
          id: run.runId,
          workflow_id: 'stub',
          status: 'running',
          base_branch: 'main',
          started_at: 0,
          ended_at: null,
        })),
      events: (runId: string, since = 0) => log.filter((event) => event.runId === runId && event.id > since),
    } as never,
    coordinatorOf: () => false,
  })

  const conversation = (runId: string): { entries: unknown[]; pending: boolean } => {
    const held = conversations.get(runId) ?? { entries: [], pending: false }
    conversations.set(runId, held)
    return held
  }

  const server: Server = createServer((request, response) => {
    void handle(request, response)
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!authorized(request.headers.authorization, url)) {
      return json(response, 401, { error: 'unauthorized', issues: null })
    }

    // The Editor row's three endpoints. The save runs `parseWorkflow` exactly
    // as the daemon does, so "the client posted a body the daemon accepts" is
    // an assertion about the contract rather than about this file.
    if (url.pathname === '/api/workflows') {
      return json(
        response,
        200,
        WorkflowListResponseSchema.parse({
          workflows: [...workflows.keys()].sort().map((id) => ({ id })),
        }),
      )
    }
    const workflow = /^\/api\/workflows\/([^/]+)$/.exec(url.pathname)
    if (workflow !== null) {
      const id = decodeURIComponent(workflow[1] ?? '')
      if (request.method === 'PUT') {
        let raw: unknown
        try {
          raw = JSON.parse(await readBody(request))
        } catch {
          return json(response, 400, { error: 'invalid_workflow', issues: null })
        }
        const parsed = parseWorkflow(raw)
        if (!parsed.ok) {
          return json(response, 400, {
            error: 'invalid_workflow',
            issues: toWireIssues(parsed.issues),
          })
        }
        workflows.set(id, parsed.workflow)
        puts.push({ id, workflow: parsed.workflow })
        return json(response, 200, OkResponseSchema.parse({ ok: true }))
      }
      const held = workflows.get(id)
      if (held === undefined) return json(response, 404, { error: 'unknown_workflow', issues: null })
      const parsed = parseWorkflow(held)
      if (!parsed.ok) {
        return json(response, 409, {
          error: 'invalid_workflow',
          issues: toWireIssues(parsed.issues),
        })
      }
      return json(response, 200, WorkflowResponseSchema.parse({ id, workflow: parsed.workflow }))
    }

    // §9.3's run-level halt. `202` like the daemon: the request is taken, and
    // the run ends later, which a test says by emitting `run_ended`.
    const halt = /^\/api\/runs\/([^/]+)\/(pause|stop)$/.exec(url.pathname)
    if (request.method === 'POST' && halt !== null) {
      const parsed = NoArgsRequestSchema.safeParse(JSON.parse((await readBody(request)) || '{}'))
      if (!parsed.success) return json(response, 400, { error: 'invalid_request', issues: null })
      if (haltRefusal !== null) {
        const code = haltRefusal
        haltRefusal = null
        return json(response, 409, { error: code, issues: null })
      }
      halts.push({ runId: decodeURIComponent(halt[1] ?? ''), mode: halt[2] as 'pause' | 'stop' })
      return json(response, 202, OkResponseSchema.parse({ ok: true }))
    }

    const stop = /^\/api\/runs\/([^/]+)\/nodes\/([^/]+)\/processes\/(\d+)\/stop$/.exec(url.pathname)
    if (request.method === 'POST' && stop !== null) {
      stops.push({
        runId: decodeURIComponent(stop[1] ?? ''),
        nodeId: decodeURIComponent(stop[2] ?? ''),
        pid: Number(stop[3]),
      })
      return json(response, 200, { stopped: true })
    }

    // The five §9 operations. Validated with the daemon's request schemas, so
    // a client posting a shape the real daemon would 400 gets a 400 here.
    const operation = /^\/api\/runs\/([^/]+)\/nodes\/([^/]+)\/([a-z]+)$/.exec(url.pathname)
    if (request.method === 'POST' && operation !== null) {
      const [, rawRun = '', rawNode = '', name = ''] = operation
      const schema = OPERATIONS[name]
      if (schema === undefined) return json(response, 404, { error: 'not_found', issues: null })
      let raw: unknown
      try {
        const text = await readBody(request)
        raw = text.trim() === '' ? {} : JSON.parse(text)
      } catch {
        return json(response, 400, { error: 'invalid_request', issues: null })
      }
      const parsed = schema.safeParse(raw)
      if (!parsed.success) {
        return json(response, 400, { error: 'invalid_request', issues: toIssues(parsed.error) })
      }
      posts.push({
        runId: decodeURIComponent(rawRun),
        nodeId: decodeURIComponent(rawNode),
        operation: name,
        body: parsed.data,
      })
      return json(response, 200, OkResponseSchema.parse({ ok: true }))
    }

    // `POST /api/runs`, answered on registration like the daemon's: the id the
    // `ui`'s job starter would mint, `<workflow>-<base36 clock>`, here fixed.
    if (url.pathname === '/api/runs' && request.method === 'POST') {
      const parsed = StartRunRequestSchema.safeParse(JSON.parse((await readBody(request)) || '{}'))
      if (!parsed.success) return json(response, 400, { error: 'invalid_request', issues: null })
      if (startRefusal !== null) {
        const code = startRefusal
        startRefusal = null
        return json(response, 409, { error: code, issues: null })
      }
      starts.push(parsed.data)
      const runId = parsed.data.resume ?? `${parsed.data.workflow}-stub`
      return json(response, 201, StartRunResponseSchema.parse({ runId }))
    }
    if (url.pathname === '/api/runs') {
      return json(response, 200, RunListResponseSchema.parse({ runs: options.runs }))
    }

    // §13.2's bounded page, with the daemon's own `since`/`limit` semantics:
    // exclusive lower bound, at most `limit` events, and a count of what is
    // left. The reads are recorded because "scrubbing does not refetch" is a
    // claim about requests, and only the server can settle it.
    const events = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname)
    if (events !== null) {
      const runId = decodeURIComponent(events[1] ?? '')
      if (!snapshots.has(runId)) return json(response, 404, { error: 'unknown_run', issues: null })
      const since = Number(url.searchParams.get('since') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '500')
      if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1) {
        return json(response, 400, { error: 'invalid_request', issues: null })
      }
      const after = log.filter((event) => event.id > since && event.runId === runId)
      const page = after.slice(0, limit)
      eventReads.push({ runId, since, limit, served: page.length })
      return json(
        response,
        200,
        EventPageSchema.parse({
          runId,
          cursor: page.at(-1)?.id ?? since,
          remaining: after.length - page.length,
          events: page,
        }),
      )
    }

    const usage = /^\/api\/runs\/([^/]+)\/usage$/.exec(url.pathname)
    if (usage !== null) {
      const totals = usageByRun.get(decodeURIComponent(usage[1] ?? ''))
      if (totals === undefined) return json(response, 404, { error: 'unknown_run', issues: null })
      return json(response, 200, RunUsageResponseSchema.parse(totals))
    }

    const unattended = /^\/api\/runs\/([^/]+)\/unattended$/.exec(url.pathname)
    if (unattended !== null) {
      const runId = decodeURIComponent(unattended[1] ?? '')
      if (!snapshots.has(runId)) return json(response, 404, { error: 'unknown_run', issues: null })
      return json(response, 200, UnattendedResponseSchema.parse({ runId, decisions: options.unattended?.[runId] ?? [] }))
    }

    const integration = /^\/api\/runs\/([^/]+)\/integration$/.exec(url.pathname)
    if (integration !== null) {
      const runId = decodeURIComponent(integration[1] ?? '')
      if (!snapshots.has(runId)) return json(response, 404, { error: 'unknown_run', issues: null })
      return json(
        response,
        200,
        IntegrationHistoryResponseSchema.parse({ runId, steps: options.integration?.[runId] ?? [] }),
      )
    }

    const analytics = /^\/api\/runs\/([^/]+)\/analytics$/.exec(url.pathname)
    if (analytics !== null) {
      const report = options.analytics?.[decodeURIComponent(analytics[1] ?? '')]
      if (report === undefined) return json(response, 404, { error: 'unknown_run', issues: null })
      return json(response, 200, RunAnalyticsResponseSchema.parse(report))
    }

    const postmortem = /^\/api\/runs\/([^/]+)\/postmortem$/.exec(url.pathname)
    if (postmortem !== null) {
      const runId = decodeURIComponent(postmortem[1] ?? '')
      if (!snapshots.has(runId)) return json(response, 404, { error: 'unknown_run', issues: null })
      const report = options.postmortems?.[runId]
      if (report === undefined) return json(response, 404, { error: 'no_postmortem', issues: null })
      return json(response, 200, report)
    }

    // The monitor: a question is accepted (`202`) and answered in the
    // conversation, never in the response. The stub models exactly that
    // contract — the turn outlives the request — because the client under test
    // is the one that had to stop expecting an answer here.
    const monitor = /^\/api\/runs\/([^/]+)\/monitor$/.exec(url.pathname)
    if (monitor !== null) {
      const runId = decodeURIComponent(monitor[1] ?? '')
      if (!snapshots.has(runId)) return json(response, 404, { error: 'unknown_run', issues: null })
      if (request.method === 'POST') {
        let raw: unknown
        try {
          raw = JSON.parse(await readBody(request))
        } catch {
          return json(response, 400, { error: 'invalid_request', issues: null })
        }
        const parsed = MonitorAskSchema.safeParse(raw)
        if (!parsed.success) {
          return json(response, 400, { error: 'invalid_request', issues: toIssues(parsed.error) })
        }
        const held = conversation(runId)
        if (held.pending) return json(response, 409, { error: 'monitor_busy', issues: null })
        asked.push({ runId, text: parsed.data.text })
        // The question is in the record before the model is asked, exactly as
        // the daemon writes it — which is what makes a reload mid-turn show a
        // question being answered rather than nothing at all.
        held.entries.push({ type: 'user_message', text: parsed.data.text, by: { role: 'operator' } })
        held.pending = true
        return json(response, 202, MonitorAskedSchema.parse({ asked: true, model: 'dear' }))
      }
      const held = conversation(runId)
      return json(
        response,
        200,
        MonitorHistorySchema.parse({ entries: held.entries, pending: held.pending }),
      )
    }

    const changes = /^\/api\/runs\/([^/]+)\/nodes\/([^/]+)\/changes$/.exec(url.pathname)
    if (changes !== null) {
      const runId = decodeURIComponent(changes[1] ?? '')
      const nodeId = decodeURIComponent(changes[2] ?? '')
      const held = changesByNode.get(`${runId}/${nodeId}`)
      if (held === undefined) return json(response, 404, { error: 'unknown_node', issues: null })
      const patch = url.searchParams.get('patch') === 'true'
      changeReads.push({ runId, nodeId, patch })
      // The daemon reads the patch only when asked; the stub serves the same
      // distinction so a card that asked for it by mistake is caught here.
      return json(response, 200, NodeChangesSchema.parse(patch ? held : { ...held, patch: null }))
    }

    const node = /^\/api\/runs\/([^/]+)\/nodes\/([^/]+)$/.exec(url.pathname)
    if (node !== null) {
      const key = `${decodeURIComponent(node[1] ?? '')}/${decodeURIComponent(node[2] ?? '')}`
      const detail = details.get(key)
      if (detail === undefined) return json(response, 404, { error: 'unknown_node', issues: null })
      return json(response, 200, NodeDetailSchema.parse(detail))
    }

    const match = /^\/api\/runs\/([^/]+)$/.exec(url.pathname)
    const snapshot =
      match?.[1] === undefined ? undefined : snapshots.get(decodeURIComponent(match[1]))
    if (snapshot === undefined) return json(response, 404, { error: 'unknown_run', issues: null })
    if (options.corrupt === 'snapshot') return json(response, 200, { run: snapshot.run })
    return json(response, 200, RunSnapshotSchema.parse(snapshot))
  }

  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const runId = url.searchParams.get('run') ?? ''
    const since = Number(url.searchParams.get('since') ?? '0')
    const allowed =
      authorized(request.headers.authorization, url) &&
      url.pathname === '/ws' &&
      snapshots.has(runId)
    if (!allowed) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const record: Connection = { since, sent: [] }
      connections.push(record)
      attached.set(ws, { runId, cursor: since, record })
      ws.on('close', () => attached.delete(ws))
      // The PTY half of the same socket. The stub does not open a terminal; it
      // records what was said on the channel and answers when a test tells it to.
      ws.on('message', (raw) => {
        const parsed = PtyClientFrameSchema.safeParse(JSON.parse(String(raw)))
        if (parsed.success) ptyFrames.push(parsed.data)
      })
      flush(ws)
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('stub: no port')

  for (const event of options.events ?? []) append(event)

  return {
    origin: `http://127.0.0.1:${address.port}`,
    token: TOKEN,
    connections,
    ptyFrames,
    emitPty(frame) {
      const text = JSON.stringify(PtyServerFrameSchema.parse(frame))
      for (const ws of attached.keys()) {
        if (ws.readyState === ws.OPEN) ws.send(text)
      }
    },
    posts,
    halts,
    stops,
    refuseHalt: (code: string) => {
      haltRefusal = code
    },
    puts,
    starts,
    refuseStart: (code: string) => {
      startRefusal = code
    },
    eventReads,
    workflow(id) {
      return workflows.get(id)
    },
    emit(...events) {
      for (const event of events) append(event)
      for (const ws of attached.keys()) flush(ws)
      feed.refresh()
    },
    attention(handlers) {
      feed.refresh()
      handlers.onSnapshot(feed.snapshot().items)
      const unsubscribe = feed.subscribe((changes) => handlers.onChanges(changes))
      attentionSubscribers += 1
      return () => {
        attentionSubscribers -= 1
        unsubscribe()
      }
    },
    attentionSubscribers: () => attentionSubscribers,
    setSnapshot(runId, snapshot) {
      snapshots.set(runId, snapshot)
    },
    setNodeDetail(runId, nodeId, detail) {
      details.set(`${runId}/${nodeId}`, detail)
    },
    setNodeChanges(runId, nodeId, changes) {
      changesByNode.set(`${runId}/${nodeId}`, changes)
    },
    changeReads,
    asked,
    monitorSays(runId, ...entries) {
      conversation(runId).entries.push(...entries)
    },
    monitorDone(runId) {
      conversation(runId).pending = false
    },
    drop() {
      for (const ws of [...attached.keys()]) ws.terminate()
    },
    async close() {
      for (const ws of [...attached.keys()]) ws.terminate()
      await new Promise<void>((resolve) => sockets.close(() => resolve()))
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      })
    },
  }

  function append(event: NewEvent): void {
    const runId = options.runs[0]?.runId ?? ''
    log.push({ id: log.length + 1, ts: Date.now(), runId, ...event })
  }

  /** The journal's contract: everything after the cursor, and nothing else. */
  function flush(ws: WebSocket): void {
    const state = attached.get(ws)
    if (state === undefined || ws.readyState !== ws.OPEN) return
    const pending = log.filter((event) => event.id > state.cursor && event.runId === state.runId)
    const last = pending.at(-1)
    if (last === undefined) return

    const frame: EventFrame = {
      channel: 'events',
      runId: state.runId,
      cursor: last.id,
      events: pending,
    }
    const body =
      options.corrupt === 'frame'
        ? { channel: 'events', events: 'nope' }
        : EventFrameSchema.parse(frame)
    ws.send(JSON.stringify(body))
    state.cursor = last.id
    state.record.sent.push(...pending.map((event) => event.id))
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function authorized(authorization: string | undefined, url: URL): boolean {
  return authorization === `Bearer ${TOKEN}` || url.searchParams.get('token') === TOKEN
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
