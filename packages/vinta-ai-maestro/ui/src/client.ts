/**
 * The daemon, as the browser sees it: two GETs and one WebSocket (§10).
 *
 * Three rules shaped this file.
 *
 * - **The daemon's schemas are the contract.** Every response is run through
 *   the zod schema the daemon serialised it from, imported rather than
 *   restated. A field that changes shape fails here, loudly, instead of
 *   rendering as `undefined` three components away.
 * - **The token never becomes text.** It rides in an `Authorization` header on
 *   HTTP. The one place it must appear in a URL is the WebSocket upgrade — a
 *   browser cannot set a header there — and that URL is built, used and
 *   dropped: it is never rendered into an `href`, never put in a message, and
 *   nothing in this file logs.
 * - **Failures carry a status, not a body.** A response body may hold
 *   transcript text; an error message that quoted one would be a second copy
 *   of the repository in the browser's console (§11). Errors here name the
 *   endpoint and the status code, and nothing else.
 */
import type { PtyClientFrame, PtyServerFrame } from '../../src/daemon/pty-frames.ts'
import {
  AddContextRequestSchema,
  AnswerRequestSchema,
  FrameSchema,
  ErrorResponseSchema,
  NoArgsRequestSchema,
  NodeDetailSchema,
  MonitorAskedSchema,
  MonitorHistorySchema,
  NodeChangesSchema,
  RunUsageResponseSchema,
  UnattendedResponseSchema,
  IntegrationHistoryResponseSchema,
  RunAnalyticsResponseSchema,
  type IntegrationHistoryResponse,
  type RunAnalyticsResponse,
  OkResponseSchema,
  OperationResponseSchema,
  RedirectRequestSchema,
  RunListResponseSchema,
  RunSnapshotSchema,
  type EventFrame,
  type Frame,
  type NodeChanges,
  type NodeDetail,
  type RunUsageResponse,
  type UnattendedResponse,
  type RunSnapshot,
  type RunSummary,
  type MonitorAsked,
} from '../../src/daemon/schemas.ts'
import { PostMortemSchema, type PostMortem } from '../../src/postmortem/postmortem.ts'
import { attentionSource, type AttentionSource } from './attention-client.ts'
import type { z } from 'zod'

/** Mirrors `daemon/auth.ts`'s `TOKEN_QUERY`; that module is Node-only. */
const TOKEN_QUERY = 'token'
const WS_PATH = '/ws'

/**
 * How much transcript the node view asks for. The endpoint tails — it never
 * pages backwards — so this is the whole window the operator can scroll, and
 * the view windows it again before it reaches the DOM.
 */
export const TRANSCRIPT_LIMIT = 500

/**
 * The five operations of §9, keyed by their endpoint segment and carrying the
 * daemon's own request schema. Bodies are validated here before they are sent:
 * the daemon rejects an unknown key with a 400, and a client that can only
 * post what the schema accepts cannot earn one.
 */
const OPERATIONS = {
  context: AddContextRequestSchema,
  redirect: RedirectRequestSchema,
  pause: NoArgsRequestSchema,
  abort: NoArgsRequestSchema,
  answer: AnswerRequestSchema,
  // Not one of §9's five: it reaches a node that has stopped rather than
  // steering one that is running. It travels the same way because the shape is
  // the same — a node, a verb, a code back.
  retry: NoArgsRequestSchema,
} as const

export type NodeOperation = keyof typeof OPERATIONS
export type OperationBody<K extends NodeOperation> = z.infer<(typeof OPERATIONS)[K]>
/** What the daemon says a node operation did (`OperationResponseSchema`). */
export type OperationDelivery = NonNullable<z.infer<typeof OperationResponseSchema>['delivery']>

export type StreamClose = 'closed' | 'invalid_frame'

export interface StreamHandlers {
  readonly onOpen: () => void
  readonly onFrame: (frame: EventFrame) => void
  /** The PTY half of the same socket (§10). Bytes are passed on, never read. */
  readonly onPty: (frame: PtyServerFrame) => void
  /** `invalid_frame` is fatal — a server this client cannot read is not one to retry. */
  readonly onClose: (reason: StreamClose) => void
}

/** An open run stream. Both channels of §10's socket, and the one close. */
export interface Stream {
  /** Puts a PTY frame on this socket; dropped while it is not open. */
  readonly send: (frame: PtyClientFrame) => void
  readonly close: () => void
}

export interface Client {
  readonly runs: () => Promise<readonly RunSummary[]>
  readonly snapshot: (runId: string) => Promise<RunSnapshot>
  /** The node view's read: transcript tail, gate logs, diff ref, question (§10). */
  readonly node: (runId: string, nodeId: string) => Promise<NodeDetail>
  /**
   * What the node changed: files with their counts, and the patch when asked.
   *
   * Two reads for one endpoint, because they cost differently. The summary
   * card wants the counts on every refresh and never the patch; the diff view
   * wants the patch once. The daemon runs git for both, so the cheap one is
   * the one polled.
   */
  readonly changes: (
    runId: string,
    nodeId: string,
    options: { readonly patch: boolean },
  ) => Promise<NodeChanges>
  /**
   * The run-level rollup: reuse counts and token/cost/cache totals (§15.6).
   *
   * Its own read rather than part of the snapshot, because the daemon folds
   * every transcript in the run to answer it — see the route's own note. The
   * run view therefore asks for it on a slow cadence, not on every frame.
   */
  readonly usage: (runId: string) => Promise<RunUsageResponse>
  /** What the run decided with nobody watching. Read on the rollup's slow cadence. */
  readonly unattended: (runId: string) => Promise<UnattendedResponse>
  /** Every integration step of the run, newest first. Read on the rollup's slow cadence. */
  readonly integration: (runId: string) => Promise<IntegrationHistoryResponse>
  /** Where the run's time has gone so far (§13.3). Two folds over the whole log; read slowly. */
  readonly analytics: (runId: string) => Promise<RunAnalyticsResponse>
  /**
   * The run's post-mortem (§13.6). `null` when there is none yet — the run is
   * still going, or it stopped before writing one — which is an answer, not
   * a failure.
   */
  readonly postmortem: (runId: string) => Promise<PostMortem | null>
  /** One §9 operation. Resolves when the daemon accepted it, and returns nothing. */
  readonly operate: <K extends NodeOperation>(
    runId: string,
    nodeId: string,
    operation: K,
    body: OperationBody<K>,
  ) => Promise<OperationDelivery | null>
  /**
   * End the run before its DAG does (SPEC §9.3). `pause` drains it to a
   * resumable stop; `stop` kills its live turns and cancels it for good.
   * Resolves when the run's job has the request — the run itself ends a
   * little later, and the stream's `run_ended` is what says so.
   */
  readonly halt: (runId: string, mode: 'pause' | 'stop') => Promise<void>
  /**
   * Stop one of a node's running processes and everything under it — an
   * agent's command or a gate. Resolves once the daemon has signalled it; the
   * next detail read is what shows it gone.
   */
  readonly stopProcess: (runId: string, nodeId: string, pid: number) => Promise<void>
  /**
   * Ask the run's monitor a question. Resolves when the daemon has *accepted*
   * it, which is long before it is answered.
   *
   * Not an operation: it changes nothing about the run, and it works on one
   * that has already finished — which is when most of the questions get asked.
   * The answer arrives in `conversation`, entry by entry as the monitor
   * produces it, because the turn belongs to the daemon rather than to this
   * tab: a browser that navigates away used to kill the monitor mid-thought.
   */
  readonly ask: (runId: string, text: string) => Promise<MonitorAsked>
  /**
   * Everything said to and by the monitor about this run, oldest first, and
   * whether a turn is still running.
   *
   * Entries are transcript entries — the same shape a phase's are — so the
   * conversation renders through the component that already knows how.
   */
  readonly conversation: (runId: string) => Promise<{
    entries: readonly unknown[]
    pending: boolean
  }>
  /** Tails `runId` from after `since`. Closing the returned stream detaches. */
  readonly stream: (runId: string, since: number, handlers: StreamHandlers) => Stream
  /**
   * What is waiting on a person across the project (§9.1). Absent where there
   * is no `EventSource` — a test's fake, an old runtime — and the inbox then
   * hears nothing new, which is §10's degrade.
   */
  readonly attention?: AttentionSource
}

/**
 * `origin` is where the daemon lives — the page's own origin in the browser,
 * since the daemon serves this bundle, and an ephemeral port in tests.
 */
export function createClient(origin: string, token: string): Client {
  const attention = attentionSource(origin, token)
  return {
    ...(attention === undefined ? {} : { attention }),
    async runs() {
      return (await get('/api/runs', RunListResponseSchema)).runs
    },
    async snapshot(runId) {
      return await get(`/api/runs/${encodeURIComponent(runId)}`, RunSnapshotSchema)
    },
    async node(runId, nodeId) {
      return await get(`${nodePath(runId, nodeId)}?limit=${TRANSCRIPT_LIMIT}`, NodeDetailSchema)
    },
    async usage(runId) {
      return await get(`/api/runs/${encodeURIComponent(runId)}/usage`, RunUsageResponseSchema)
    },
    async unattended(runId) {
      return await get(`/api/runs/${encodeURIComponent(runId)}/unattended`, UnattendedResponseSchema)
    },
    async integration(runId) {
      return await get(`/api/runs/${encodeURIComponent(runId)}/integration`, IntegrationHistoryResponseSchema)
    },
    async analytics(runId) {
      return await get(`/api/runs/${encodeURIComponent(runId)}/analytics`, RunAnalyticsResponseSchema)
    },
    async postmortem(runId) {
      const path = `/api/runs/${encodeURIComponent(runId)}/postmortem`
      const response = await fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${token}` } })
      if (response.status === 404) {
        const body = ErrorResponseSchema.safeParse(await response.json().catch(() => null))
        if (body.success && body.data.error === 'no_postmortem') return null
      }
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
      const parsed = PostMortemSchema.safeParse(await response.json())
      if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
      return parsed.data
    },
    async changes(runId, nodeId, options) {
      return await get(
        `${nodePath(runId, nodeId)}/changes?patch=${options.patch ? 'true' : 'false'}`,
        NodeChangesSchema,
      )
    },
    async operate(runId, nodeId, operation, body) {
      const path = `${nodePath(runId, nodeId)}/${operation}`
      const parsed = OPERATIONS[operation].safeParse(body)
      // The body never reaches this message: it is steering text the operator
      // typed, and an error is the one place it must not be copied to (§11).
      if (!parsed.success) throw new Error(`${path}: request did not match the daemon schema`)
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(parsed.data),
      })
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
      const answered = OperationResponseSchema.safeParse(await response.json())
      if (!answered.success) throw new Error(`${path}: response did not match the daemon schema`)
      return answered.data.delivery ?? null
    },
    async halt(runId, mode) {
      const path = `/api/runs/${encodeURIComponent(runId)}/${mode}`
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      // A 409 is a refusal worth naming, because the operator's next move
      // depends on which: a run that already ended, or one nothing is hosting
      // — its job died, and it is already as resumable as a pause would make it.
      if (response.status === 409) {
        const body = ErrorResponseSchema.safeParse(await response.json().catch(() => null))
        throw new Error(
          body.success && body.data.error === 'run_not_live'
            ? 'Nothing is running this run any more — its job has exited. Resume it with `vinta-ai-maestro run --resume`.'
            : 'The run is no longer running.',
        )
      }
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
      if (!OkResponseSchema.safeParse(await response.json()).success) {
        throw new Error(`${path}: response did not match the daemon schema`)
      }
    },
    async stopProcess(runId, nodeId, pid) {
      const path = `${nodePath(runId, nodeId)}/processes/${pid}/stop`
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      if (response.status === 404) throw new Error('That process is no longer running.')
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
    },
    async conversation(runId) {
      const path = `/api/runs/${encodeURIComponent(runId)}/monitor`
      const response = await fetch(`${origin}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
      const parsed = MonitorHistorySchema.safeParse(await response.json())
      if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
      return { entries: parsed.data.entries, pending: parsed.data.pending }
    },
    async ask(runId, text) {
      const path = `/api/runs/${encodeURIComponent(runId)}/monitor`
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      // The operator's own question never reaches this message, for the reason
      // `operate` gives: what they typed is not error-message material (§11).
      if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
      const parsed = MonitorAskedSchema.safeParse(await response.json())
      if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
      return parsed.data
    },
    stream(runId, since, handlers) {
      const url = new URL(WS_PATH, origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('run', runId)
      url.searchParams.set('since', String(since))
      url.searchParams.set(TOKEN_QUERY, token)

      let reason: StreamClose = 'closed'
      const socket = new WebSocket(url.toString())
      socket.addEventListener('open', () => handlers.onOpen())
      socket.addEventListener('message', (event) => {
        const frame = readFrame(event.data)
        if (frame === null) {
          reason = 'invalid_frame'
          socket.close()
          return
        }
        // Both channels ride this socket (§10), which is why the terminal
        // does not open a second one: a `pty` frame is handed to the channel
        // that wants it rather than being unparseable and closing the run's.
        if (frame.channel === 'pty') {
          handlers.onPty(frame)
          return
        }
        handlers.onFrame(frame)
      })
      // A socket error is always followed by a close, so `close` is the only
      // place that has to decide anything.
      socket.addEventListener('error', () => {})
      socket.addEventListener('close', () => handlers.onClose(reason))

      return {
        send(frame) {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
        },
        close() {
          socket.close()
        },
      }
    },
  }

  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await fetch(`${origin}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw new Error(`${path}: daemon answered ${response.status}`)
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

function nodePath(runId: string, nodeId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}`
}

function readFrame(data: unknown): Frame | null {
  if (typeof data !== 'string') return null
  let raw: unknown
  try {
    raw = JSON.parse(data)
  } catch {
    return null
  }
  const parsed = FrameSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}
