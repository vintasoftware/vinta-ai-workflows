/**
 * A run's attention, delivered from where its events are born (§9.1).
 *
 * Lives in the run job beside the scheduler. It folds the run's history once,
 * delivering nothing — that history was the last host's to announce — and from
 * then on hears every event the job appends (`Journal.onAppend`) and delivers
 * what each one releases. Every `human_question` is appended in one place, the
 * scheduler's `#ask`, so this sees the agent's questions and the failure
 * questions that never went through an effect, which the old effect-hooked
 * channel missed.
 *
 * A timer covers the one release that is a matter of time: an agent question
 * the coordinator has held for the whole wait.
 */
import type { Journal } from '../journal/journal.ts'
import { reasonOf, RunAttention, type AttentionItem } from './attention.ts'
import type { AttentionSink } from './sink.ts'

export interface RunAttentionWatchOptions {
  readonly journal: Journal
  readonly runId: string
  readonly sink: AttentionSink
  /** Whether an agent's question goes to a coordinator first. */
  readonly coordinator: boolean
  readonly agentQuestionWaitMs?: number
  readonly tickMs?: number
  readonly now?: () => number
}

export interface RunAttentionWatch {
  /** What is open now. */
  open(): AttentionItem[]
  /** Releases agent questions whose wait is over. The timer's body; tests call it directly. */
  tick(): void
  /** The coordinator stopped: what it was holding is a person's. */
  coordinatorDown(): void
  stop(): void
}

const DEFAULT_TICK_MS = 30_000

export function watchRunAttention(options: RunAttentionWatchOptions): RunAttentionWatch {
  const now = options.now ?? Date.now
  const fold = new RunAttention({
    coordinator: options.coordinator,
    ...(options.agentQuestionWaitMs === undefined ? {} : { agentQuestionWaitMs: options.agentQuestionWaitMs }),
  })
  for (const event of options.journal.events(options.runId)) fold.apply(event)
  // A question whose wait ran out under the last host was that host's to
  // announce. Settled here, silently, so a resume does not announce it again.
  fold.tick(now())

  const deliver = (items: readonly AttentionItem[]): void => {
    for (const item of items) options.sink.deliver(item, reasonOf(item, fold.questionKindOf(item)))
  }

  const unsubscribe = options.journal.onAppend((event) => {
    if (event.runId !== options.runId) return
    deliver(fold.apply(event))
  })
  const timer = setInterval(() => deliver(fold.tick(now())), options.tickMs ?? DEFAULT_TICK_MS)
  timer.unref?.()

  return {
    open: () => fold.open(),
    tick: () => deliver(fold.tick(now())),
    coordinatorDown: () => deliver(fold.coordinatorDown()),
    stop() {
      clearInterval(timer)
      unsubscribe()
    },
  }
}
