/**
 * One statement of "a person is needed", for every surface that tells one (§9.1).
 *
 * Before this module the browser folded journal frames, the OS channel hung off
 * two pipeline effects, and nothing watched authoring at all — so each surface
 * had its own idea of what deserved a notification, and they disagreed (an
 * agent's question reached the browser and never the OS; a failed phase reached
 * the OS and never the browser). Now there is one projection, `AttentionItem`,
 * and the OS notifier, the browser inbox, `/api/attention` and the desktop app
 * are all readers of it.
 *
 * **Pure.** No `node:` import, no clock of its own, no I/O: the browser bundles
 * this file. Time comes in as an argument, events come in one at a time.
 *
 * **Content-free.** An item carries a kind, identifiers and a route. Never a
 * question's text, a gate's output or anything an agent or a person wrote
 * (§11). The text a notification shows is chosen from `ATTENTION_REASONS` by
 * kind, so there is nothing to interpolate.
 *
 * **Delivery follows the journal.** An item's key is the journalled thing it
 * announces — the effect id of a question, the event id of a failure — so a
 * daemon that restarts and replays appends no new row and produces no new key.
 * Whoever delivers keeps the delivered keys; this module only says what is open.
 */
import type { HumanQuestionKind } from '../journal/events.ts'

/** What kind of thing is waiting. The fixed vocabulary every surface draws from. */
export const ATTENTION_KINDS = [
  'question',
  'interview',
  'review',
  'failed',
  'finished',
  'capacity',
  'stalled',
] as const

export type AttentionKind = (typeof ATTENTION_KINDS)[number]

export interface AttentionScope {
  readonly runId?: string
  readonly nodeId?: string
  readonly authoringId?: string
}

export interface AttentionItem {
  /** Stable identity: `run|<run>|<node>|<effect>`, `authoring|<id>|<status>|<turn>`, … */
  readonly key: string
  readonly kind: AttentionKind
  readonly scope: AttentionScope
  /** When the thing happened, on the journal's (or the record's) clock. */
  readonly since: number
  /** The page route to open. Never carries a token. */
  readonly route: string
  /** False once answered or settled. */
  readonly open: boolean
}

/**
 * Every reason a notification body may carry. A body is `<scope> <id>: <reason>`
 * and nothing else; `notify.ts` matches against this list, never interpolates.
 */
export const ATTENTION_REASONS = [
  'waiting for the operator',
  'question waiting',
  'interview waiting',
  'review waiting',
  'phase failed',
  'run failed',
  'session failed',
  'run finished',
  'waiting on capacity',
  'session stalled',
  'gate failed',
] as const

export type AttentionReason = (typeof ATTENTION_REASONS)[number]

/** The reason an item is announced with. */
export function reasonOf(item: AttentionItem, questionKind?: HumanQuestionKind): AttentionReason {
  switch (item.kind) {
    case 'question':
      return questionKind === 'agent' ? 'question waiting' : 'waiting for the operator'
    case 'interview':
      return 'interview waiting'
    case 'review':
      return 'review waiting'
    case 'failed':
      if (item.scope.authoringId !== undefined) return 'session failed'
      return item.scope.nodeId === undefined ? 'run failed' : 'phase failed'
    case 'finished':
      return 'run finished'
    case 'capacity':
      return 'waiting on capacity'
    case 'stalled':
      return 'session stalled'
  }
}

/** The sentence a surface with room for one shows. Fixed per kind; ids go beside it, never in it. */
export const ATTENTION_TEXT: Readonly<Record<AttentionKind, string>> = {
  question: 'A question is waiting for you',
  interview: 'An interview round is waiting',
  review: 'Something is waiting for your review',
  failed: 'Something failed',
  finished: 'A run finished',
  capacity: 'Waiting on harness capacity',
  stalled: 'A session stalled',
}

export const runRoute = (runId: string, nodeId?: string): string =>
  nodeId === undefined ? `#/runs/${runId}` : `#/runs/${runId}/nodes/${nodeId}`

export const authoringRoute = (id: string): string => `#/authoring/${id}`

// ---------------------------------------------------------------------------
// Runs: a fold over journal events
// ---------------------------------------------------------------------------

/** The journal row shape the fold reads. `StoredEvent` and the wire's `JournalEvent` both fit. */
export interface AttentionEvent {
  readonly id: number
  readonly ts: number
  readonly runId: string
  readonly nodeId?: string | null
  readonly type: string
  readonly payload: unknown
}

/** An agent's question waits this long for the coordinator before a person is told anyway. */
export const DEFAULT_AGENT_QUESTION_WAIT_MS = 10 * 60 * 1000

export interface RunAttentionOptions {
  /**
   * Whether the run has a coordinator that an agent's question goes to first.
   * Without one (`--no-coordinator`, or its loop is down) the question is a
   * person's the moment it is asked.
   */
  readonly coordinator: boolean
  readonly agentQuestionWaitMs?: number
}

interface OpenQuestion {
  readonly runId: string
  readonly nodeId: string
  readonly effectId: string
  readonly kind: HumanQuestionKind
  readonly since: number
  /** Released to a person: the item is announced. Operator questions are released when asked. */
  released: boolean
}

/**
 * The open items of one run, kept current one event at a time.
 *
 * `apply` returns the items that *became* a person's with that event — what a
 * notifier delivers. `tick` does the same for the one transition that is a
 * matter of time rather than of an event: an agent question the coordinator
 * neither answered nor deferred within the wait. `open` is everything still
 * waiting, which is what `/api/attention` serves.
 *
 * An agent question (`kind: 'agent'`) goes to the run coordinator first, which
 * either answers it or leaves it to a person. It becomes a person's when the
 * coordinator defers it (`question_deferred`), when the coordinator's turn
 * that was woken for it ends without an answer (`coordinator_woke` naming the
 * node), when there is no coordinator, or when it has been open for the wait.
 * Its key is the effect id, so whichever happens first is the only item.
 */
export class RunAttention {
  readonly #options: RunAttentionOptions
  #coordinator: boolean
  readonly #questions = new Map<string, OpenQuestion>()
  readonly #items = new Map<string, AttentionItem>()
  /** The key of the capacity item while any node is waiting on capacity. */
  #capacity: string | null = null
  readonly #waitingOnCapacity = new Set<string>()

  constructor(options: RunAttentionOptions) {
    this.#options = options
    this.#coordinator = options.coordinator
  }

  /** Folds one event. Returns the items it released to a person. */
  apply(event: AttentionEvent): AttentionItem[] {
    const released: AttentionItem[] = []
    const payload = (event.payload ?? {}) as Record<string, unknown>
    const nodeId = event.nodeId ?? undefined
    switch (event.type) {
      case 'human_question': {
        if (nodeId === undefined || typeof payload['effect_id'] !== 'string') break
        const kind = (payload['kind'] as HumanQuestionKind | undefined) ?? 'text'
        const question: OpenQuestion = {
          runId: event.runId,
          nodeId,
          effectId: payload['effect_id'],
          kind,
          since: event.ts,
          released: kind !== 'agent' || !this.#coordinator,
        }
        this.#questions.set(questionKey(event.runId, nodeId, question.effectId), question)
        if (question.released) released.push(this.#releaseQuestion(question))
        break
      }
      case 'question_deferred': {
        if (nodeId === undefined || typeof payload['effect_id'] !== 'string') break
        const question = this.#questions.get(questionKey(event.runId, nodeId, payload['effect_id']))
        if (question !== undefined && !question.released) released.push(this.#releaseQuestion(question))
        break
      }
      case 'coordinator_woke': {
        // The turn that was woken for a waiting question is over. One still
        // open was neither answered nor deferred: it is a person's now.
        const triggers = Array.isArray(payload['triggers']) ? (payload['triggers'] as Record<string, unknown>[]) : []
        const nodes = new Set(
          triggers
            .filter((trigger) => trigger['kind'] === 'question_waiting' && typeof trigger['node'] === 'string')
            .map((trigger) => trigger['node'] as string),
        )
        for (const question of this.#questions.values()) {
          if (!question.released && nodes.has(question.nodeId)) released.push(this.#releaseQuestion(question))
        }
        break
      }
      case 'human_answered': {
        if (nodeId === undefined || typeof payload['effect_id'] !== 'string') break
        const key = questionKey(event.runId, nodeId, payload['effect_id'])
        this.#questions.delete(key)
        this.#close(key)
        break
      }
      case 'node_status': {
        if (nodeId === undefined) break
        const status = payload['status']
        if (status === 'waiting_on_capacity') {
          this.#waitingOnCapacity.add(nodeId)
          // §6.1: once per wait window, not once per node that joins it.
          if (this.#capacity === null) {
            const key = `run|${event.runId}|capacity|${event.id}`
            this.#capacity = key
            released.push(this.#open({ key, kind: 'capacity', scope: { runId: event.runId }, since: event.ts, route: runRoute(event.runId) }))
          }
          break
        }
        if (this.#waitingOnCapacity.delete(nodeId) && this.#waitingOnCapacity.size === 0 && this.#capacity !== null) {
          this.#close(this.#capacity)
          this.#capacity = null
        }
        if (status === 'done' || status === 'failed' || status === 'blocked') {
          // A node that settled is not parked any more, answered or not.
          for (const [key, question] of this.#questions) {
            if (question.runId !== event.runId || question.nodeId !== nodeId) continue
            this.#questions.delete(key)
            this.#close(key)
          }
        }
        if (status === 'failed') {
          released.push(
            this.#open({
              key: `run|${event.runId}|${nodeId}|failed|${event.id}`,
              kind: 'failed',
              scope: { runId: event.runId, nodeId },
              since: event.ts,
              route: runRoute(event.runId, nodeId),
            }),
          )
        } else if (status === 'running' || status === 'pending') {
          // Retried: the failure it announced is no longer what the phase is.
          for (const item of this.#items.values()) {
            if (item.kind === 'failed' && item.scope.nodeId === nodeId) this.#close(item.key)
          }
        }
        break
      }
      case 'run_resumed':
        // A resumed run is running again: its end, and its failures, are history.
        for (const item of this.#items.values()) {
          if (item.kind === 'finished' || (item.kind === 'failed' && item.scope.nodeId === undefined)) this.#close(item.key)
        }
        break
      case 'run_ended': {
        const status = payload['status']
        // Paused, cancelled or interrupted: the operator ended it, and knows.
        if (status !== 'done' && status !== 'failed') break
        released.push(
          this.#open({
            key: `run|${event.runId}|ended|${event.id}`,
            kind: status === 'done' ? 'finished' : 'failed',
            scope: { runId: event.runId },
            since: event.ts,
            route: runRoute(event.runId),
          }),
        )
        // Nothing is waiting on a question in a run that ended.
        for (const [key, question] of this.#questions) {
          this.#questions.delete(key)
          if (question.released) this.#close(key)
        }
        break
      }
    }
    return released
  }

  /** Releases agent questions that have waited the whole window. */
  tick(now: number): AttentionItem[] {
    const wait = this.#options.agentQuestionWaitMs ?? DEFAULT_AGENT_QUESTION_WAIT_MS
    const released: AttentionItem[] = []
    for (const question of this.#questions.values()) {
      if (!question.released && now - question.since >= wait) released.push(this.#releaseQuestion(question))
    }
    return released
  }

  /** The coordinator is gone: every question it was holding is a person's. */
  coordinatorDown(): AttentionItem[] {
    return this.setCoordinator(false)
  }

  /**
   * Whether the run has a coordinator from now on. A reader outside the run's
   * job (`ui`'s feed) learns it from the job record and it changes: the job
   * dies, or a resume brings one back. Going away releases what it held.
   */
  setCoordinator(present: boolean): AttentionItem[] {
    this.#coordinator = present
    if (present) return []
    const released: AttentionItem[] = []
    for (const question of this.#questions.values()) {
      if (!question.released) released.push(this.#releaseQuestion(question))
    }
    return released
  }

  /** The items still waiting, oldest first. */
  open(): AttentionItem[] {
    return [...this.#items.values()].filter((item) => item.open).sort((a, b) => a.since - b.since)
  }

  /** The question kind behind a question item, for its reason. */
  questionKindOf(item: AttentionItem): HumanQuestionKind | undefined {
    return this.#questions.get(item.key)?.kind
  }

  #releaseQuestion(question: OpenQuestion): AttentionItem {
    question.released = true
    return this.#open({
      key: questionKey(question.runId, question.nodeId, question.effectId),
      kind: 'question',
      scope: { runId: question.runId, nodeId: question.nodeId },
      since: question.since,
      route: runRoute(question.runId, question.nodeId),
    })
  }

  #open(item: Omit<AttentionItem, 'open'>): AttentionItem {
    const opened = { ...item, open: true }
    this.#items.set(item.key, opened)
    return opened
  }

  #close(key: string): void {
    const item = this.#items.get(key)
    if (item !== undefined) this.#items.set(key, { ...item, open: false })
  }
}

const questionKey = (runId: string, nodeId: string, effectId: string): string => `run|${runId}|${nodeId}|${effectId}`

/** Folds a whole run's events and answers what is open at `now`. */
export function runAttention(
  events: readonly AttentionEvent[],
  options: RunAttentionOptions & { readonly now: number },
): AttentionItem[] {
  const fold = new RunAttention(options)
  for (const event of events) fold.apply(event)
  fold.tick(options.now)
  return fold.open()
}

// ---------------------------------------------------------------------------
// Authoring: a function of the session record
// ---------------------------------------------------------------------------

/** The part of an authoring record (`authoring/wire.ts`) the projection reads. */
export interface AuthoringAttentionRecord {
  readonly id: string
  readonly status: string
  readonly updated_at: string
  readonly round: number | null
  readonly delivered: number
}

const AUTHORING_KINDS: Readonly<Record<string, AttentionKind>> = {
  awaiting_answers: 'interview',
  awaiting_review: 'review',
  awaiting_feedback: 'review',
  stalled: 'stalled',
  failed: 'failed',
}

/**
 * The item a session's record stands for, or null when it is not waiting on a
 * person. The key names the status and the turn (`round`, else how many
 * messages were delivered), so the next round of the same interview is a new
 * item and a re-save of the same one is not.
 */
export function authoringAttention(record: AuthoringAttentionRecord): AttentionItem | null {
  const kind = AUTHORING_KINDS[record.status]
  if (kind === undefined) return null
  const turn = record.round ?? record.delivered
  return {
    key: `authoring|${record.id}|${record.status}|${turn}`,
    kind,
    scope: { authoringId: record.id },
    since: Date.parse(record.updated_at) || 0,
    route: authoringRoute(record.id),
    open: true,
  }
}
