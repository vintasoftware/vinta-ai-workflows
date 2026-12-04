/**
 * The attention projection over a whole project, for `ui` (§9.1, §10).
 *
 * `run-watcher.ts` folds one run inside its own job, where `Journal.onAppend`
 * hears every append. `ui` is a different process reading the same journal,
 * so it hears nothing: it polls. Each `refresh` reads the events after each
 * run's cursor, folds them through that run's `RunAttention`, reads the
 * authoring records, and reports what opened and closed since the last one.
 * `GET /api/attention` serves `snapshot()`; `GET /api/attention/events`
 * streams the changes.
 *
 * **What a snapshot leaves out.** A finished run needs nobody, so `finished`
 * is announced (`opened`) and never listed: a page that reconnects is not told
 * again about the run that finished an hour ago, and a badge does not count
 * it. Runs that ended longer ago than `maxAgeMs` are not read at all: a run
 * that failed last month is history, not something waiting.
 *
 * **Content-free, like everything it is built from.** Kinds, ids, routes and
 * a reason from the fixed vocabulary. Never text anyone wrote.
 */
import type { Journal } from '../journal/journal.ts'
import {
  authoringAttention,
  reasonOf,
  RunAttention,
  type AttentionItem,
  type AttentionReason,
  type AuthoringAttentionRecord,
} from './attention.ts'

/** One item on the wire: the projection's item plus the reason a notification would carry. */
export interface AttentionEntry extends AttentionItem {
  readonly reason: AttentionReason
}

export type AttentionChange =
  | { readonly type: 'opened'; readonly item: AttentionEntry }
  | { readonly type: 'closed'; readonly key: string }

export interface AttentionSnapshot {
  readonly items: readonly AttentionEntry[]
}

/** Runs that ended longer ago than this are not read. */
export const DEFAULT_ATTENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface AttentionFeedOptions {
  readonly journal: Pick<Journal, 'runs' | 'events'>
  /**
   * Whether the run has a coordinator right now: `true` when its job is alive
   * and was started with one. A run with no live job has none, so the
   * questions it was holding are a person's.
   */
  readonly coordinatorOf: (runId: string) => boolean
  /** The authoring sessions' records. Absent: no authoring host. */
  readonly authoring?: () => readonly AuthoringAttentionRecord[]
  readonly now?: () => number
  readonly maxAgeMs?: number
  readonly agentQuestionWaitMs?: number
}

interface RunFold {
  readonly fold: RunAttention
  cursor: number
  coordinator: boolean
}

export class AttentionFeed {
  readonly #options: AttentionFeedOptions
  readonly #runs = new Map<string, RunFold>()
  /** What the last refresh reported open, by key. */
  #open = new Map<string, AttentionEntry>()
  readonly #listeners = new Set<(changes: readonly AttentionChange[]) => void>()
  #timer: NodeJS.Timeout | null = null

  constructor(options: AttentionFeedOptions) {
    this.#options = options
  }

  /** Everything waiting on a person, oldest first. */
  snapshot(): AttentionSnapshot {
    return { items: [...this.#open.values()].sort((a, b) => a.since - b.since) }
  }

  /** Reads what changed and reports it. Listeners hear the same list. */
  refresh(): AttentionChange[] {
    const now = (this.#options.now ?? Date.now)()
    const maxAge = this.#options.maxAgeMs ?? DEFAULT_ATTENTION_MAX_AGE_MS
    const current = new Map<string, AttentionEntry>()
    const announced: AttentionEntry[] = []

    for (const run of this.#options.journal.runs()) {
      if (run.ended_at !== null && run.status !== 'running' && now - run.ended_at > maxAge && !this.#runs.has(run.id)) {
        continue
      }
      const coordinator = this.#options.coordinatorOf(run.id)
      let state = this.#runs.get(run.id)
      if (state === undefined) {
        state = {
          fold: new RunAttention({
            coordinator,
            ...(this.#options.agentQuestionWaitMs === undefined
              ? {}
              : { agentQuestionWaitMs: this.#options.agentQuestionWaitMs }),
          }),
          cursor: 0,
          coordinator,
        }
        this.#runs.set(run.id, state)
      } else if (state.coordinator !== coordinator) {
        state.coordinator = coordinator
        state.fold.setCoordinator(coordinator)
      }
      const released: AttentionItem[] = []
      for (const event of this.#options.journal.events(run.id, state.cursor)) {
        released.push(...state.fold.apply({ ...event, nodeId: 'nodeId' in event ? event.nodeId : null }))
        state.cursor = event.id
      }
      state.fold.tick(now)
      const fold = state.fold
      const entry = (item: AttentionItem): AttentionEntry => ({ ...item, reason: reasonOf(item, fold.questionKindOf(item)) })
      for (const item of fold.open()) {
        if (item.kind === 'finished') continue
        current.set(item.key, entry(item))
      }
      // A finished run is announced once, when the event arrives, and never listed.
      for (const item of released) if (item.kind === 'finished' && item.open) announced.push(entry(item))
    }

    for (const record of this.#options.authoring?.() ?? []) {
      const item = authoringAttention(record)
      if (item !== null) current.set(item.key, { ...item, reason: reasonOf(item) })
    }

    const changes: AttentionChange[] = []
    for (const [key, item] of current) if (!this.#open.has(key)) changes.push({ type: 'opened', item })
    for (const item of announced) changes.push({ type: 'opened', item })
    for (const key of this.#open.keys()) if (!current.has(key)) changes.push({ type: 'closed', key })
    this.#open = current
    if (changes.length > 0) for (const listener of this.#listeners) listener(changes)
    return changes
  }

  /** Hears every non-empty refresh. Returns the unsubscribe. */
  subscribe(listener: (changes: readonly AttentionChange[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Refreshes every `pollMs` until `stop`. The first refresh runs now and is
   * silent to listeners only because none has subscribed yet: what is open at
   * boot is the snapshot, not news.
   */
  start(pollMs: number): void {
    this.refresh()
    if (this.#timer !== null) return
    this.#timer = setInterval(() => this.refresh(), pollMs)
    this.#timer.unref()
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    this.#listeners.clear()
  }
}
