/**
 * The scheduler, driven by `MockAdapter` and a recording effect executor: no
 * real agents, no git, no worktrees, and no real clock.
 *
 * Time is injected everywhere it matters. A capacity wait is measured in
 * minutes and hours (§6.1), so a test that slept for one would either take
 * hours or shrink the constant until it stopped testing anything. Every wait
 * here is advanced explicitly, which also makes "the run did not call this a
 * deadlock" an assertion about a defined state rather than about a race.
 *
 * Every test ends by asserting the pools drained to zero. A leaked lease is
 * invisible in the run it happens in and fatal three phases later, so it is
 * checked on the happy paths and on the failure paths alike.
 */
import { describeUnhealthyLane } from '../src/cli/status.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { AdmissionControl } from '../src/admission/admission.ts'
import { amendRun } from '../src/amend/index.ts'
import { analyzeRun } from '../src/analytics/analytics.ts'
import type { Clock } from '../src/admission/clock.ts'
import { PtyRegistry } from '../src/daemon/pty.ts'
import type {
  AgentSession,
  HarnessAdapter,
  HarnessCapabilities,
  SpawnRefusalKind,
} from '../src/harness/adapter.ts'
import { DEFAULT_SCRIPT, MockAdapter, type MockAdapterOptions, type MockScript } from '../src/harness/mock.ts'
import { ConflictFixerRefused } from '../src/integration/fixer.ts'
import type { Decision } from '../src/decisions/index.ts'
import { CoordinatorForbidden } from '../src/coordinator/actor.ts'
import { GitCommandError } from '../src/integration/git.ts'
import type { CommitDecision, CommitFailure } from '../src/integration/integrator.ts'
import type { TurnRefusal } from '../src/harness/adapter.ts'
import type { NodeStatus } from '../src/journal/events.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import { LaneRecycleError, LaneSetupError } from '../src/lanes/pool.ts'
import type { EffectExecutor, EffectInvocation, EffectOutcome } from '../src/pipeline/effects.ts'
import type { GuardContext } from '../src/pipeline/guard.ts'
import { STANDARD_PHASE } from '../src/pipeline/standard.ts'
import { verdictFollowUp } from '../src/prompts/index.ts'
import { MAESTRO_NODE_ENV, MAESTRO_TURN_ENV, MAESTRO_URL_ENV } from '../src/resources/agent-leases.ts'
import { ResourcePools } from '../src/resources/pools.ts'
import {
  createScheduler,
  ReassignRefused,
  StepRefused,
  type RunReport,
  type Scheduler,
} from '../src/scheduler/index.ts'
import { WorkflowSchema, type EffectId, type Workflow } from '../src/types.ts'

const HARNESS = 'claude-code'
const CODEX = 'codex'

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

/** Lets every pending microtask run. Nothing here needs a real timer. */
const flush = async (turns = 5): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function fakeClock(): { clock: Clock; advance: (ms: number) => Promise<void> } {
  let now = 0
  let seq = 0
  const timers = new Map<number, { at: number; wake: () => void }>()

  return {
    clock: {
      now: () => now,
      at: (at, wake) => {
        const id = (seq += 1)
        timers.set(id, { at, wake })
        return () => timers.delete(id)
      },
    },
    async advance(ms: number): Promise<void> {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.wake()
        }
      }
      await flush()
    },
  }
}

interface Call {
  readonly nodeId: string
  readonly effect: string
  readonly verb: EffectId
  /** The guard context the effect saw — where a queued steering message lands. */
  readonly context: GuardContext
  /** The effect's params as the scheduler passed them, which may add its own. */
  readonly params: Readonly<Record<string, unknown>>
}

/**
 * Wraps an adapter so its session stalls after `session_started` until the
 * test lets it go. Without it a `MockAdapter` run drains in microtasks and
 * there is no moment at which a §9 operation could reach a live session —
 * which is exactly the moment these tests are about.
 */
function stalling(inner: HarnessAdapter): {
  readonly adapter: HarnessAdapter
  /** True while a session is parked mid-stream. */
  live(): boolean
  release(): void
} {
  let parked = 0
  let open!: () => void
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const attachPty = inner.attachPty

  const adapter: HarnessAdapter = {
    id: inner.id,
    capabilities: inner.capabilities,
    preflight: () => inner.preflight(),
    async spawn(task) {
      const outcome = await inner.spawn(task)
      if (!outcome.ok) return outcome
      const session = outcome.session
      const stalled: AgentSession = {
        id: session.id,
        events: {
          async *[Symbol.asyncIterator]() {
            let first = true
            for await (const event of session.events) {
              yield event
              if (first) {
                first = false
                parked += 1
                await gate
                parked -= 1
              }
            }
          },
        },
        send: (text) => session.send(text),
        interrupt: () => session.interrupt(),
        kill: () => session.kill(),
      }
      return { ok: true, session: stalled }
    },
    // Transparent about what the harness can do, terminal included: a wrapper
    // that dropped `attachPty` would make a takeover-capable harness look
    // unattachable, which is the thing these tests are checking.
    ...(attachPty === undefined ? {} : { attachPty: attachPty.bind(inner) }),
  }
  return { adapter, live: () => parked > 0, release: () => open() }
}

/** Polls `read` until it is true. Nothing here waits on a fixed delay. */
async function until(read: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (read()) return
    await flush(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/**
 * Runs a `standard-phase` workflow and answers the question each named node
 * stops on — an exhausted fix budget or an unapproved review (§16) — with
 * `stop`: the answer that ends the phase, so the assertions after it are about
 * the failure rather than about the question in front of it.
 */
async function runAnsweringStop(r: Rig, ...nodeIds: readonly string[]): Promise<RunReport> {
  const running = r.scheduler.run()
  for (const nodeId of nodeIds) {
    await until(() => r.scheduler.statuses[nodeId] === 'awaiting_human', `${nodeId} to ask`)
    r.scheduler.answer(nodeId, { human: { answer: 'stop' } })
  }
  return await running
}

interface Recorder extends EffectExecutor {
  readonly calls: Call[]
}

/**
 * The effect seam. Outcomes are keyed by `effectId`, or by `nodeId:effectId`
 * when one node needs a different answer from the rest; a list is a
 * per-invocation script whose last entry repeats.
 */
function recorder(
  outcomes: Readonly<Record<string, EffectOutcome | readonly EffectOutcome[]>> = {},
  tap?: (call: Call) => unknown,
): Recorder {
  const calls: Call[] = []
  const seen = new Map<string, number>()

  return {
    calls,
    async execute(invocation: EffectInvocation): Promise<EffectOutcome> {
      const nodeId = String(invocation.context.node?.['id'] ?? '?')
      const call: Call = {
        nodeId,
        effect: invocation.effect.id,
        verb: invocation.effect.definitionId,
        context: invocation.context,
        params: invocation.effect.params,
      }
      calls.push(call)
      const tapped = tap?.(call)
      if (tapped instanceof Promise) await tapped

      const key = `${nodeId}:${call.effect}`
      const scripted = outcomes[key] ?? outcomes[call.effect]
      if (scripted === undefined) return {}
      if (!Array.isArray(scripted)) return scripted as EffectOutcome

      const list = scripted as readonly EffectOutcome[]
      const nth = seen.get(key) ?? 0
      seen.set(key, nth + 1)
      return list[Math.min(nth, list.length - 1)] ?? {}
    },
  }
}

interface Rig {
  readonly scheduler: Scheduler
  readonly pools: ResourcePools
  readonly journal: Journal
  readonly admission: AdmissionControl
  readonly adapter: MockAdapter
  /** The second harness, when the rig was asked for one. */
  readonly codex: MockAdapter | null
  readonly calls: Call[]
  readonly advance: (ms: number) => Promise<void>
  readonly poolNames: readonly string[]
  /** Where the lane slots would live. Empty until a test plants a checkout in one. */
  readonly laneRoot: string
  /** Present when `stall` was asked for: holds every session open mid-stream. */
  readonly stall: { live(): boolean; release(): void }
  /**
   * This run's takeover registry — its own, never the process-wide one, so
   * what a test sees offered was offered by the scheduler it built.
   */
  readonly takeovers: PtyRegistry
}

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function rig(
  workflow: Workflow,
  options: {
    readonly spawns?: readonly (SpawnRefusalKind | 'ok')[]
    readonly outcomes?: Readonly<Record<string, EffectOutcome | readonly EffectOutcome[]>>
    /** Sees every effect; one that returns a promise holds the effect open until it settles. */
    readonly tap?: (call: Call) => unknown
    readonly register?: boolean
    /** Holds every session open after `session_started`, for the §9 operations. */
    readonly stall?: boolean
    readonly capabilities?: Partial<HarnessCapabilities>
    /** One per session, in spawn order (`MockAdapterOptions.scripts`). */
    readonly scripts?: readonly MockScript[]
    /** `LanePool.recycle`'s seam: called as a used lane is handed on (§8). */
    readonly recycleLane?: (name: string) => Promise<void>
    /** `LanePool.addLane`'s seam: a spare crew member's worktree. */
    readonly addLane?: (name: string) => Promise<void>
    /** `project.lane_seed`'s seam. */
    readonly seedLane?: (lane: string, from: readonly string[]) => Promise<readonly { path: string; from: string }[]>
    /** Session ids this harness has forgotten (§15.4). */
    readonly staleSessions?: readonly string[]
    /**
     * A window the vendor closes *inside* the first turn (§6.1's
     * `TurnRefusal`), rather than refusing the spawn.
     */
    readonly midTurnRefusal?: TurnRefusal
    /**
     * What a failed node does. Defaults to `stop` here; production defaults to
     * `retry`. `null` passes nothing, which is how one test exercises the real
     * default rather than the rig's.
     */
    readonly onFailure?: 'stop' | 'retry' | 'ask' | null
    /** Automatic attempts under `retry`. */
    readonly retries?: number
    /** The harness's configured admission ceiling. Defaults to 8. */
    readonly ceiling?: number
    /** A second harness, `codex`, for moving phases between harnesses. Never stalled. */
    readonly codex?: MockAdapterOptions
    /** `run --coordinator-authority`. */
    readonly coordinatorAuthority?: 'standard' | 'full'
    /** `EffectExecutor.setupInputs`: what a node's setup is built from. */
    readonly setupInputs?: (nodeId: string) => { readonly key: string; readonly label: string } | null
    /** `EffectExecutor.waveInputs`: what the wave a node completes is built from. */
    readonly waveInputs?: (nodeId: string) => { readonly key: string; readonly label: string } | null
  readonly retryAfterMs?: number
    /** `LanePool`'s `Lane.env`: what makes a lane isolated, by slot name. */
    readonly laneEnv?: (name: string) => Readonly<Record<string, string>>
    /** Told when a session's stream drains, with its turn id. */
    readonly onTurnEnded?: (nodeId: string, turnId: string) => void
    /**
     * The state a killed process left in the journal, by node id: the run is
     * then built as a resume of it.
     *
     * Written as the `node_status` events the dead run would have written,
     * rather than as hand-built rows, so the scheduler resumes from a real
     * projection and the duplicate-event assertions are counting the same log
     * the post-mortem reads.
     */
    readonly resumeFrom?: Readonly<Record<string, NodeStatus>>
    /** What that process had assigned, for the fields a row carries past a status. */
    readonly assigned?: Readonly<Record<string, { readonly session_id?: string }>>
    /** Decisions the dead process had kept, per node (`src/decisions`). */
    readonly decisions?: Readonly<Record<string, readonly Decision[]>>
  } = {},
): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-scheduler-'))
  const journal = openJournal(dir)
  const runId = 'run-1'
  if (options.register !== false) journal.createRun(runId, workflow)

  for (const [nodeId, payload] of Object.entries(options.assigned ?? {})) {
    journal.append({ runId, nodeId, type: 'node_assigned', payload })
  }
  for (const [nodeId, status] of Object.entries(options.resumeFrom ?? {})) {
    journal.append({ runId, nodeId, type: 'node_status', payload: { status } })
  }
  for (const [nodeId, kept] of Object.entries(options.decisions ?? {})) {
    for (const entry of kept) journal.appendDecision(runId, nodeId, entry)
  }

  // Strict FIFO: the aging window is a wall-clock affordance, and a test that
  // depended on it would be asserting about `Date.now()`.
  const pools = new ResourcePools(workflow.resources, { agingMs: 0 })
  const { clock, advance } = fakeClock()
  const adapter = new MockAdapter({
    id: HARNESS,
    ...(options.spawns === undefined ? {} : { spawns: options.spawns }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.scripts === undefined ? {} : { scripts: options.scripts }),
    ...(options.staleSessions === undefined ? {} : { staleSessions: options.staleSessions }),
    ...(options.midTurnRefusal === undefined ? {} : { midTurnRefusal: options.midTurnRefusal }),
  })
  const stall = stalling(adapter)
  const codex = options.codex === undefined ? null : new MockAdapter({ id: CODEX, ...options.codex })
  const admission = new AdmissionControl({
    journal,
    runId,
    ceilings: { [HARNESS]: options.ceiling ?? 8, [CODEX]: 8 },
    clock,
    // Full jitter with a fixed draw: the backoff is then the cap itself, which
    // is a number this test can advance past exactly.
    random: () => 1,
    baseBackoffMs: 1_000,
  })
  const inputsOf = options.setupInputs
  const waveOf = options.waveInputs
  const executor = Object.assign(
    recorder(options.outcomes ?? {}, options.tap),
    inputsOf === undefined ? {} : { setupInputs: async (nodeId: string) => inputsOf(nodeId) },
    waveOf === undefined ? {} : { waveInputs: async (nodeId: string) => waveOf(nodeId) },
  )
  const takeovers = new PtyRegistry()

  const scheduler = createScheduler({
    workflow,
    runId,
    journal,
    pools,
    admission,
    adapters: {
      [HARNESS]: options.stall === true ? stall.adapter : adapter,
      ...(codex === null ? {} : { [CODEX]: codex }),
    },
    ...(options.coordinatorAuthority === undefined ? {} : { coordinatorAuthority: options.coordinatorAuthority }),
    executor,
    laneRoot: join(dir, 'lanes'),
    takeovers,
    ...(options.recycleLane === undefined ? {} : { recycleLane: options.recycleLane }),
    ...(options.addLane === undefined ? {} : { addLane: options.addLane }),
    ...(options.seedLane === undefined ? {} : { seedLane: options.seedLane }),
    ...(options.laneEnv === undefined ? {} : { laneEnv: options.laneEnv }),
    ...(options.onTurnEnded === undefined ? {} : { onTurnEnded: options.onTurnEnded }),
    ...(options.resumeFrom === undefined ? {} : { resumeFrom: journal.nodes(runId) }),
    // **`stop` unless a test says otherwise, and production's default is
    // `retry`.** Every test below that asserts about a failure — containment,
    // the reason text, which dependents block — is about what a *final* failure
    // does, not about the recovery policy in front of it. Left on the
    // production default they would all silently be testing the second attempt.
    //
    // The divergence is deliberate and is itself covered: `the default recovery
    // policy` asserts that a scheduler built without this option retries. A rig
    // default that quietly disagreed with production, with nothing holding the
    // two together, is how a mode gets asserted by name instead of behaviour.
    ...(options.onFailure === null ? {} : { onFailure: options.onFailure ?? 'stop' }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
    ...(options.retryAfterMs === undefined ? {} : { retryAfterMs: options.retryAfterMs, clock }),
  })

  cleanups.push(() => {
    admission.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    scheduler,
    pools,
    journal,
    admission,
    adapter,
    calls: executor.calls,
    codex,
    advance,
    poolNames: Object.keys(workflow.resources),
    laneRoot: join(dir, 'lanes'),
    stall,
    takeovers,
  }
}

/** Every journalled §9 operation for a node, in order. */
const operationsOf = (rig_: Rig, nodeId: string): unknown[] =>
  rig_.journal
    .events('run-1')
    .filter((event) => event.type === 'node_operation' && event.nodeId === nodeId)
    .map((event) => event.payload)

/**
 * Every status this node's log claims, in order — including the ones a
 * previous process wrote, which is what makes a duplicated transition visible.
 */
const statusesOf = (rig_: Rig, nodeId: string): string[] =>
  rig_.journal
    .events('run-1')
    .filter((event) => event.type === 'node_status' && event.nodeId === nodeId)
    .map((event) => String((event.payload as { status?: unknown }).status))

/** Every §15 session decision for a node, in order. */
const sessionsOf = (rig_: Rig, nodeId: string): unknown[] =>
  rig_.journal
    .events('run-1')
    .filter((event) => event.type === 'node_session' && event.nodeId === nodeId)
    .map((event) => event.payload)

/**
 * The node's normalized transcript, which is where a session's own record is.
 *
 * Entries also carry `by` — who wrote the line (`journal/transcript.ts`) — which
 * is why the assertions below match on the fields they mean rather than on the
 * whole object. A test that pinned the exact shape would fail on every key the
 * daemon ever adds, without any of them being wrong.
 */
const transcriptOf = (
  rig_: Rig,
  nodeId: string,
): { type: string; text?: string; result?: string; by?: { role: string; slot?: string } }[] =>
  rig_.journal.tailTranscript('run-1', nodeId, 100) as {
    type: string
    text?: string
    result?: string
    by?: { role: string; slot?: string }
  }[]

/** No leaked leases: every pool back to zero, and nobody still queued. */
function expectDrained(rig_: Rig): void {
  for (const name of rig_.poolNames) expect([name, rig_.pools.held(name)]).toEqual([name, 0])
  expect(rig_.pools.waiting).toBe(0)
  expect(rig_.journal.leases()).toEqual([])
  // A member held past the end of a run is not a leaked resource the pools can
  // see: nothing counts them, so a stall would show up only as a later phase
  // waiting forever on an agent that no longer exists.
  expect(rig_.scheduler.busyCrew()).toEqual([])
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

const dep = (id: string) => ({ node: id, artifact: `${id}'s artifact` })

/**
 * A node with a fix budget of 4, so a test whose gate never goes green ends.
 * The shipped default is no budget at all; the tests that exercise it pass
 * `max_fix_rounds: undefined`.
 */
const node = (
  id: string,
  deps: readonly string[] = [],
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name: id,
  depends_on: deps.map(dep),
  prompt_ref: `plan.md#${id}`,
  max_fix_rounds: 4,
  ...extra,
})

const spawn = (id: string, role: string): Record<string, unknown> => ({
  id,
  definitionId: 'spawn_agent',
  params: { role },
})

/** One agent turn, then done. The graph tests care about order, not pipelines. */
const SOLO = {
  states: [
    { id: 'work', name: 'Work', position: { x: 0, y: 0 }, onEnter: [spawn('e-work', 'implementer')] },
    { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [{ id: 't-done', from: 'work', to: 'done' }],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

/** Reaches a final state the host marked as failure. */
/**
 * A pipeline with nowhere to go: `work` has one outgoing transition and a guard
 * that can never hold, so the interpreter gets stuck rather than reaching a
 * final state. The shape a plan defect takes at runtime.
 */
const STUCK = {
  states: [
    { id: 'work', name: 'Work', position: { x: 0, y: 0 }, onEnter: [spawn('e-work', 'implementer')] },
    { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [{ id: 't-never', from: 'work', to: 'done', guard: "review.verdict == 'nope'" }],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

const EXPLODE = {
  states: [
    { id: 'work', name: 'Work', position: { x: 0, y: 0 }, onEnter: [spawn('e-work', 'implementer')] },
    { id: 'failed', name: 'Failed', position: { x: 200, y: 0 }, data: { outcome: 'failed' } },
  ],
  transitions: [{ id: 't-failed', from: 'work', to: 'failed' }],
  initialStateIds: ['work'],
  finalStateIds: ['failed'],
}

/** Several steps, so a node can still be in flight when another one fails. */
const LONG = {
  states: [
    { id: 's1', name: 'S1', position: { x: 0, y: 0 }, onEnter: [spawn('e-1', 'implementer')] },
    { id: 's2', name: 'S2', position: { x: 200, y: 0 }, onEnter: [spawn('e-2', 'implementer')] },
    { id: 's3', name: 'S3', position: { x: 400, y: 0 }, onEnter: [spawn('e-3', 'implementer')] },
    { id: 'done', name: 'Done', position: { x: 600, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-12', from: 's1', to: 's2' },
    { id: 't-23', from: 's2', to: 's3' },
    { id: 't-3done', from: 's3', to: 'done' },
  ],
  initialStateIds: ['s1'],
  finalStateIds: ['done'],
}

/**
 * The gate and the agent in one state, so the node is still holding the gate
 * pool while its session is live — the shape an operator pause has to unwind.
 */
const GATE_WORK = {
  states: [
    {
      id: 'work',
      name: 'Work',
      position: { x: 0, y: 0 },
      onEnter: [
        { id: 'e-gate', definitionId: 'run_gate', params: {} },
        spawn('e-work', 'implementer'),
      ],
    },
    { id: 'wrap', name: 'Wrap', position: { x: 200, y: 0 }, onEnter: [spawn('e-wrap', 'implementer')] },
    { id: 'done', name: 'Done', position: { x: 400, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-wrap', from: 'work', to: 'wrap' },
    { id: 't-done', from: 'wrap', to: 'done' },
  ],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

/** A gate, then a question — the two resources rules in one machine. */
const GATED = {
  states: [
    {
      id: 'gate',
      name: 'Gate',
      position: { x: 0, y: 0 },
      onEnter: [
        { id: 'e-gate', definitionId: 'run_gate', params: {} },
        { id: 'e-ask', definitionId: 'await_human', params: { reason: 'gate-review' } },
      ],
    },
    { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [{ id: 't-answered', from: 'gate', to: 'done', guard: "human.answer == 'ship'" }],
  initialStateIds: ['gate'],
  finalStateIds: ['done'],
}

const slotSpawn = (id: string, role: string, session: string): Record<string, unknown> => ({
  id,
  definitionId: 'spawn_agent',
  params: { role, session },
})

/** Two turns on one slot (§15.1): the second must continue the first. */
const REUSE = {
  states: [
    {
      id: 'first',
      name: 'First',
      position: { x: 0, y: 0 },
      onEnter: [slotSpawn('e-first', 'implementer', 'main')],
    },
    {
      id: 'second',
      name: 'Second',
      position: { x: 200, y: 0 },
      onEnter: [slotSpawn('e-second', 'implementer', 'main')],
    },
    { id: 'done', name: 'Done', position: { x: 400, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-second', from: 'first', to: 'second' },
    { id: 't-done', from: 'second', to: 'done' },
  ],
  initialStateIds: ['first'],
  finalStateIds: ['done'],
}

/**
 * Two slots that must never cross: the implementer's `main`, and a slot of its
 * own between two of its turns — what a chore declaring `session: audit` gets.
 */
const SLOTS = {
  states: [
    {
      id: 'work',
      name: 'Work',
      position: { x: 0, y: 0 },
      onEnter: [slotSpawn('e-work', 'implementer', 'main')],
    },
    {
      id: 'audit',
      name: 'Audit',
      position: { x: 200, y: 0 },
      onEnter: [slotSpawn('e-audit', 'chore', 'audit')],
    },
    {
      id: 'rework',
      name: 'Rework',
      position: { x: 400, y: 0 },
      onEnter: [slotSpawn('e-rework', 'implementer', 'main')],
    },
    { id: 'done', name: 'Done', position: { x: 600, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-audit', from: 'work', to: 'audit' },
    { id: 't-rework', from: 'audit', to: 'rework' },
    { id: 't-done', from: 'rework', to: 'done' },
  ],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

/**
 * Fix rounds on the implementer's slot. `check` carries no effects and exists
 * only to give the loop somewhere to evaluate `fix_rounds` from, exactly as
 * `standard-phase` evaluates it on the way out of `fix`.
 */
const FIXES = {
  states: [
    {
      id: 'implement',
      name: 'Implement',
      position: { x: 0, y: 0 },
      onEnter: [slotSpawn('e-implement', 'implementer', 'main')],
    },
    {
      id: 'fix',
      name: 'Fix',
      position: { x: 200, y: 0 },
      onEnter: [slotSpawn('e-fix', 'fixer', 'main')],
    },
    { id: 'check', name: 'Check', position: { x: 400, y: 0 } },
    { id: 'done', name: 'Done', position: { x: 600, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-fix', from: 'implement', to: 'fix' },
    { id: 't-check', from: 'fix', to: 'check' },
    { id: 't-again', from: 'check', to: 'fix', guard: 'fix_rounds < node.max_fix_rounds' },
    { id: 't-done', from: 'check', to: 'done', guard: 'fix_rounds >= node.max_fix_rounds' },
  ],
  initialStateIds: ['implement'],
  finalStateIds: ['done'],
}

/** `FIXES`, but the exhausted budget ends the phase instead of completing it. */
const FIX_THEN_FAIL = {
  ...FIXES,
  states: FIXES.states.map((state) =>
    state.id === 'done' ? { ...state, data: { outcome: 'failed' } } : state,
  ),
}

/**
 * An implementer, then the node's chores, on the implementer's own slot —
 * `standard-phase`'s `implement → polish` with the review taken out, since a
 * chore's behaviour has nothing to do with a verdict.
 */
const CHORES = {
  states: [
    {
      id: 'implement',
      name: 'Implement',
      position: { x: 0, y: 0 },
      onEnter: [slotSpawn('e-implement', 'implementer', 'main')],
    },
    {
      id: 'polish',
      name: 'Polish',
      position: { x: 200, y: 0 },
      onEnter: [{ id: 'e-chores', definitionId: 'run_chore', params: {} }],
    },
    { id: 'done', name: 'Done', position: { x: 400, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-polish', from: 'implement', to: 'polish' },
    { id: 't-done', from: 'polish', to: 'done' },
  ],
  initialStateIds: ['implement'],
  finalStateIds: ['done'],
}

function makeWorkflow(
  nodes: readonly Record<string, unknown>[],
  options: {
    readonly lanes?: number
    readonly resources?: Record<string, unknown>
    readonly gates?: Record<string, unknown>
    readonly chores?: Record<string, unknown>
    readonly defaultChores?: readonly string[]
    readonly pipelines?: Record<string, unknown>
    readonly pipeline?: string
    readonly crew?: Record<string, unknown>
    readonly modelFallbacks?: Record<string, string>
    readonly harnessFallbacks?: Record<string, { harness: string; model: string }>
    readonly substitution?: 'same_tier' | 'up_one_tier' | 'any'
    readonly maxSpareCrew?: number
  } = {},
): Workflow {
  return WorkflowSchema.parse({
    schema_version: 1,
    id: 'test-flow',
    base_branch: 'main',
    ...(options.crew === undefined ? {} : { crew: options.crew }),
    defaults: {
      harness: HARNESS,
      model: 'opus',
      pipeline: options.pipeline ?? 'solo',
      ...(options.defaultChores === undefined ? {} : { chores: options.defaultChores }),
      ...(options.modelFallbacks === undefined ? {} : { model_fallbacks: options.modelFallbacks }),
      ...(options.harnessFallbacks === undefined ? {} : { harness_fallbacks: options.harnessFallbacks }),
      ...(options.substitution === undefined ? {} : { substitution: options.substitution }),
      ...(options.maxSpareCrew === undefined ? {} : { max_spare_crew: options.maxSpareCrew }),
    },
    resources: options.resources ?? { lane: { capacity: options.lanes ?? 4, kind: 'worktree' } },
    gates: options.gates ?? {},
    ...(options.chores === undefined ? {} : { chores: options.chores }),
    nodes,
    pipelines: options.pipelines ?? {
      solo: SOLO,
      explode: EXPLODE,
      stuck: STUCK,
      long: LONG,
      gated: GATED,
      'gate-work': GATE_WORK,
      reuse: REUSE,
      slots: SLOTS,
      fixes: FIXES,
      'fix-then-fail': FIX_THEN_FAIL,
      chores: CHORES,
    },
  })
}

const nodeIdsOf = (calls: readonly Call[]): string[] => {
  const seen: string[] = []
  for (const call of calls) if (!seen.includes(call.nodeId)) seen.push(call.nodeId)
  return seen
}

// ---------------------------------------------------------------------------
// 1: graph shapes
// ---------------------------------------------------------------------------

describe('continuous DAG dispatch', () => {
  it('runs a chain in dependency order, one wave per link', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a']), node('c', ['b'])]))
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expect(nodeIdsOf(r.calls)).toEqual(['a', 'b', 'c'])
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a', 'b', 'c'])
    expect(report.waves).toEqual({ a: 1, b: 2, c: 3 })
    expectDrained(r)
  })

  it('runs every turn of a phase at the phase’s effort, and leaves an unset one to the harness', async () => {
    const r = rig(makeWorkflow([node('a', [], { effort: 'high' }), node('b', ['a'])]))
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    const of = (id: string) => r.adapter.spawned.filter((task) => task.nodeId === id)
    expect(of('a').length).toBeGreaterThan(0)
    expect(of('a').every((task) => task.effort === 'high')).toBe(true)
    expect(of('b').every((task) => !('effort' in task))).toBe(true)
    expectDrained(r)
  })

  it('runs a diamond with the middle pair together and the join last', async () => {
    const r = rig(
      makeWorkflow([node('a'), node('b', ['a']), node('c', ['a']), node('d', ['b', 'c'])]),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done', d: 'done' })
    expect(nodeIdsOf(r.calls)).toEqual(['a', 'b', 'c', 'd'])
    expect(report.waves).toEqual({ a: 1, b: 2, c: 2, d: 3 })
    expectDrained(r)
  })

  it('runs a wide fan-out, every leaf in the same wave', async () => {
    const leaves = ['b', 'c', 'd', 'e', 'f'].map((id) => node(id, ['a']))
    const r = rig(makeWorkflow([node('a'), ...leaves]))
    const report = await r.scheduler.run()

    expect(Object.values(report.statuses)).toEqual(Array(6).fill('done'))
    expect(report.waves).toEqual({ a: 1, b: 2, c: 2, d: 2, e: 2, f: 2 })
    expectDrained(r)
  })

  it('runs disconnected components without either waiting on the other', async () => {
    const r = rig(
      makeWorkflow([node('a'), node('b', ['a']), node('c'), node('d', ['c'])], { lanes: 2 }),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done', d: 'done' })
    // Both roots start before either child: the wave never gated anything.
    expect(nodeIdsOf(r.calls).slice(0, 2).sort()).toEqual(['a', 'c'])
    expect(report.waves).toEqual({ a: 1, b: 2, c: 1, d: 2 })
    expectDrained(r)
  })

  it('starts a node the moment its own dependencies are green, not when its wave fills', async () => {
    // `b` depends only on `a`; `c` is a long-running root in the same wave as
    // `a`. If dispatch waited for wave 1 to drain, `b` could not overlap `c`.
    const order: string[] = []
    const r = rig(
      makeWorkflow([node('a'), node('c', [], { pipeline: 'long' }), node('b', ['a'])]),
      { tap: (call) => order.push(`${call.nodeId}:${call.effect}`) },
    )
    await r.scheduler.run()

    const bStart = order.indexOf('b:e-work')
    const cEnd = order.lastIndexOf('c:e-3')
    expect(bStart).toBeGreaterThan(-1)
    expect(bStart).toBeLessThan(cEnd)
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 2: capacity
// ---------------------------------------------------------------------------

describe('capacity', () => {
  /**
   * §6.1 for the refusal that arrives *after* the spawn succeeded: the plan
   * window that closes while an agent is twenty minutes into a phase.
   *
   * Before this the turn was an ordinary failure. The node burnt its retries
   * against a closed window and then failed, and every node downstream of it
   * blocked — which is the exact outcome §6.1 exists to prevent, reached by the
   * one path that did not go through admission control.
   */
  it('unwinds a node whose window closed mid-turn and re-drives it after the wait', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), {
      midTurnRefusal: { kind: 'quota', reason: 'plan-limit-reached' },
    })

    const running = r.scheduler.run()
    await flush()

    // Waiting, not failed: the turn stopped because the vendor's window closed,
    // and that is backpressure.
    expect(r.scheduler.statuses).toEqual({ a: 'waiting_on_capacity' })
    // And the lane went back *before* the wait. A lane held across a shared
    // window starves the pool to do no work.
    expect(r.pools.held('lane')).toBe(0)

    await r.advance(5_000)
    const report = await running

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done' })
    // Two spawns: the turn the window closed under, and the one after the wait.
    expect(r.adapter.spawned).toHaveLength(2)
    expectDrained(r)
  })

  /**
   * A phase dispatched into a parked harness recycled a lane, cut a branch and
   * built a base, only to be refused at its first spawn. One observed run
   * dispatched a phase two minutes into a plan limit announced for an hour
   * later. It stays pending until the reset.
   */
  it('does not dispatch a phase into a parked harness, and dispatches it at the reset', async () => {
    const r = rig(
      makeWorkflow([node('a'), node('c', [], { harness: CODEX }), node('b', ['c'])], { lanes: 3 }),
      { spawns: ['quota'], codex: {} },
    )
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['c'] === 'done', 'the codex phase')
    await flush()

    expect(r.scheduler.statuses['a']).toBe('waiting_on_capacity')
    // Ready, and held: never running, so no lane, no branch, no spawn.
    expect(r.scheduler.statuses['b']).toBe('pending')
    expect(
      r.journal.events('run-1').filter((event) => event.type === 'node_status' && event.nodeId === 'b'),
    ).toEqual([])

    await r.advance(5_000)
    expect((await running).statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expectDrained(r)
  })

  /** The wait was journalled twice in a row, by admission and again by the scheduler. */
  it('journals a capacity wait once', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), { spawns: ['quota'] })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the refusal')
    await r.advance(5_000)
    await running

    const statuses = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_status' && event.nodeId === 'a')
      .map((event) => (event.payload as { status: string }).status)
    expect(statuses.filter((status) => status === 'waiting_on_capacity')).toHaveLength(1)
  })

  /**
   * Three hours of a network outage in one observed run charged every turn it
   * ended to the phase running it: failed attempts, a setup-failure streak,
   * and phases parked for a person for a DNS server that was down. A turn
   * that ends on the infrastructure's error is the run's outage: the harness
   * parks with backoff, nothing is charged, and the run resumes on its own.
   */
  it('parks the harness on a turn that ended on a network error, and charges the phase nothing', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), {
      scripts: [
        {
          events: [{ type: 'error', message: "API Error: Can't reach the API server (ENOTFOUND)" }],
          result: 'error',
        },
      ],
      onFailure: 'retry',
      retries: 3,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the outage wait')
    const types = () => r.journal.events('run-1').map((event) => event.type)
    expect(types()).toContain('outage_started')
    expect(types()).not.toContain('node_error')

    await r.advance(60_000)
    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expect(types()).not.toContain('node_error')
    const ended = r.journal.events('run-1').filter((event) => event.type === 'outage_ended')
    expect(ended.map((event) => (event.payload as { cause: string }).cause)).toEqual(['network'])
    expectDrained(r)
  })

  /**
   * A review's parallel Bash calls left a hung `docker compose run` beside a
   * finished turn, and nothing said so. A session that ends with a shell call
   * that never returned is journalled for the coordinator.
   */
  it('journals shell calls a session ended without a result for', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), {
      scripts: [
        {
          events: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'docker compose run --rm api pytest' } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } },
            { type: 'tool_result', id: 't2', ok: true, summary: 'ok' },
            { type: 'assistant_text', text: 'VERDICT: pass' },
          ],
          result: 'ok',
        },
      ],
    })
    const report = await r.scheduler.run()
    expect(report.statuses).toEqual({ a: 'done' })
    const unfinished = r.journal.events('run-1').filter((event) => event.type === 'tool_calls_unfinished')
    expect(unfinished.map((event) => event.payload)).toEqual([{ harness: HARNESS, tools: ['Bash'], count: 1 }])
    expectDrained(r)
  })

  it('reads an agent writing about an error as the agent’s work, not an outage', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), {
      scripts: [
        {
          events: [{ type: 'assistant_text', text: 'Fixed the handler that returned 401 on ECONNREFUSED.' }],
          result: 'ok',
        },
      ],
    })
    const report = await r.scheduler.run()
    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.journal.events('run-1').some((event) => event.type === 'outage_started')).toBe(false)
    expectDrained(r)
  })

  it('holds a harness whose login lapsed mid-turn for the operator, without charging the phase', async () => {
    const r = rig(makeWorkflow([node('a')], { lanes: 1 }), {
      scripts: [
        {
          events: [{ type: 'error', message: 'API Error: 401 OAuth access token has expired' }],
          result: 'error',
        },
      ],
      onFailure: 'retry',
      retries: 3,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the login question')
    const started = r.journal.events('run-1').filter((event) => event.type === 'outage_started')
    expect(started.map((event) => (event.payload as { cause: string }).cause)).toEqual(['auth'])
    expect(r.journal.events('run-1').some((event) => event.type === 'node_error')).toBe(false)

    r.scheduler.answer('a', { human: { answer: 'logged in' } })
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  /**
   * `defaults.model_fallbacks`: a model out of quota is retried on its
   * fallback at once, rather than parking the harness for a reset that a
   * credit allowance may never have.
   */
  describe('a model out of quota with a fallback', () => {
    const fallbacks = { opus: 'sonnet' }

    it('runs the spawn on the fallback without waiting', async () => {
      const r = rig(makeWorkflow([node('a'), node('b', ['a'])], { lanes: 1, modelFallbacks: fallbacks }), {
        spawns: ['quota'],
      })

      // No clock advance: nothing parked, so nothing to wait out.
      const report = await r.scheduler.run()

      expect(report.status).toBe('completed')
      expect(r.adapter.spawned.map((task) => task.model)).toEqual(['sonnet', 'sonnet'])
      // `a` was refused and fell back; `b` went straight onto the fallback,
      // without spending a spawn on `opus` to be told the same thing again.
      const fellBack = r.journal
        .events('run-1')
        .filter((e) => e.type === 'node_model_fallback')
        .map((e) => ('nodeId' in e ? [e.nodeId, e.payload] : null))
      expect(fellBack).toEqual([
        ['a', { harness: HARNESS, from: 'opus', to: 'sonnet', known: false }],
        ['b', { harness: HARNESS, from: 'opus', to: 'sonnet', known: true }],
      ])
      const statuses = r.journal
        .events('run-1')
        .filter((e) => e.type === 'node_status')
        .map((e) => (e.payload as { status: string }).status)
      expect(statuses).not.toContain('waiting_on_capacity')
      expectDrained(r)
    })

    it('re-drives a turn whose model ran out mid-turn on the fallback, without waiting', async () => {
      const r = rig(makeWorkflow([node('a')], { lanes: 1, modelFallbacks: fallbacks }), {
        midTurnRefusal: { kind: 'quota', reason: 'credits-exhausted' },
      })

      const report = await r.scheduler.run()

      expect(report.status).toBe('completed')
      expect(r.adapter.spawned.map((task) => task.model)).toEqual(['opus', 'sonnet'])
      expectDrained(r)
    })
  })

  it('never exceeds capacity("lane"), and keeps it saturated', async () => {
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => node(id))
    // Sampling has to happen where the lane is held, which is inside an effect.
    const sampled: number[] = []
    const r = rig(makeWorkflow(nodes, { lanes: 2 }), {
      tap: () => sampled.push(r.pools.held('lane')),
    })

    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(Math.max(...sampled)).toBe(2)
    expect(sampled.every((held) => held <= 2)).toBe(true)
    expectDrained(r)
  })

  it('holds the lane while queued for a gate, and queues gates behind capacity', async () => {
    const gates = { unit: { cmd: 'true', requires: ['test-suite'] } }
    const resources = {
      lane: { capacity: 3, kind: 'worktree' },
      'test-suite': { capacity: 1, kind: 'semaphore' },
    }
    const nodes = ['a', 'b', 'c'].map((id) => node(id, [], { gates: ['unit'], pipeline: 'gate' }))

    const held: { lane: number; gate: number; waiting: number }[] = []
    const r = rig(
      makeWorkflow(nodes, {
        resources,
        gates,
        pipelines: {
          gate: {
            states: [
              {
                id: 'gate',
                name: 'Gate',
                position: { x: 0, y: 0 },
                onEnter: [{ id: 'e-gate', definitionId: 'run_gate', params: {} }],
              },
              { id: 'done', name: 'Done', position: { x: 200, y: 0 } },
            ],
            transitions: [{ id: 't-done', from: 'gate', to: 'done' }],
            initialStateIds: ['gate'],
            finalStateIds: ['done'],
          },
        },
        pipeline: 'gate',
      }),
      {
        tap: (call) => {
          if (call.verb === 'run_gate') {
            held.push({
              lane: r.pools.held('lane'),
              gate: r.pools.held('test-suite'),
              waiting: r.pools.waiting,
            })
          }
        },
      },
    )

    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(held).toHaveLength(3)
    // The first gate to run held one of three lanes while the other two nodes
    // sat in the `test-suite` queue — still holding *their* lanes. That is the
    // §6 rule: an idle lane is just disk, and the gate queue is what serializes.
    expect(held[0]).toEqual({ lane: 3, gate: 1, waiting: 2 })
    // And the single gate slot was never over-subscribed.
    expect(held.every((sample) => sample.gate === 1 && sample.lane >= 1)).toBe(true)
    expectDrained(r)
  })

  /**
   * The wait above is real and, until these events existed, invisible: the
   * scheduler took those pools through `leases`, a table cleared on open whose
   * rows vanish on release, so §13.3's "is gate capacity the constraint, or
   * lane count" was half unanswerable. All three edges are journalled, in
   * order, per node — and `analyzeRun` reading them back off a *real* journal
   * is what proves the producer and the consumer agree.
   */
  /**
   * A gate "killed at its time limit while queued" never ran a test. The
   * command's `timeout_s` starts at its spawn; the wait is bounded only by
   * `queue_timeout_s`, and its failure names the wait, the pool and who held it.
   */
  it('fails a gate that waited past its queue_timeout_s, naming the pool and its holder', async () => {
    const gatePipeline = {
      states: [
        { id: 'gate', name: 'Gate', position: { x: 0, y: 0 }, onEnter: [{ id: 'e-gate', definitionId: 'run_gate', params: {} }] },
        { id: 'done', name: 'Done', position: { x: 200, y: 0 } },
      ],
      transitions: [{ id: 't-done', from: 'gate', to: 'done' }],
      initialStateIds: ['gate'],
      finalStateIds: ['done'],
    }
    const r = rig(
      makeWorkflow([node('a', [], { gates: ['unit'], pipeline: 'gate' })], {
        resources: { lane: { capacity: 1, kind: 'worktree' }, 'test-suite': { capacity: 1, kind: 'semaphore' } },
        gates: { unit: { cmd: 'true', requires: ['test-suite'], queue_timeout_s: 1 } },
        pipelines: { gate: gatePipeline },
        pipeline: 'gate',
      }),
      { onFailure: 'stop' },
    )
    const held = await r.pools.acquire(['test-suite'])
    r.journal.acquireLease('test-suite', 'p6')
    const report = await r.scheduler.run()
    held.release()

    expect(report.statuses['a']).toBe('failed')
    expect(report.failures['a']).toMatch(/^gate unit waited 0m for test-suite behind p6, past its queue_timeout_s; it never ran/)
  }, 10_000)

  it('journals every edge of a gate-pool acquisition', async () => {
    const nodes = ['a', 'b', 'c'].map((id) => node(id, [], { gates: ['unit'], pipeline: 'gate' }))
    const r = rig(
      makeWorkflow(nodes, {
        resources: {
          lane: { capacity: 3, kind: 'worktree' },
          'test-suite': { capacity: 1, kind: 'semaphore' },
        },
        gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
        pipelines: {
          gate: {
            states: [
              {
                id: 'gate',
                name: 'Gate',
                position: { x: 0, y: 0 },
                onEnter: [{ id: 'e-gate', definitionId: 'run_gate', params: {} }],
              },
              { id: 'done', name: 'Done', position: { x: 200, y: 0 } },
            ],
            transitions: [{ id: 't-done', from: 'gate', to: 'done' }],
            initialStateIds: ['gate'],
            finalStateIds: ['done'],
          },
        },
        pipeline: 'gate',
      }),
    )

    await r.scheduler.run()

    for (const id of ['a', 'b', 'c']) {
      const edges = r.journal
        .events('run-1')
        .filter((event) => event.type === 'gate_pool' && event.nodeId === id)
      expect(edges.map((event) => (event.payload as { phase: string }).phase)).toEqual([
        'requested',
        'granted',
        'released',
      ])
      // Pool ids and a phase. Nothing about the gate's command or its output.
      expect(edges.map((event) => Object.keys(event.payload).sort())).toEqual([
        ['phase', 'resources'],
        ['phase', 'resources'],
        ['phase', 'resources'],
      ])
      expect((edges[0]?.payload as { resources: string[] }).resources).toEqual(['test-suite'])
    }

    // The consumer's half: a pool that used to come back `unattributed` is now
    // measured off exactly these events, on a journal nothing hand-wrote.
    const pool = analyzeRun(r.journal, 'run-1').pools.find((p) => p.resource === 'test-suite')
    expect(pool).toMatchObject({ attribution: 'exact', capacity: 1, peakHeld: 1 })
    expect(analyzeRun(r.journal, 'run-1').gaps).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 2b: lane reuse (§8)
//
// A plan with more phases than lanes is the normal case, so a lane slot serves
// several phases in turn. What these assert is *when* the pool is asked to
// recycle one — between the phases that share it, never at the end of a run,
// where §8 keeps the last phase's lane as evidence.
// ---------------------------------------------------------------------------

/**
 * A lane's isolation is a set of environment variables — its compose project,
 * the override that strips the host ports its siblings also publish, its own
 * connection strings — and for a long time they reached gates and not agents.
 *
 * Which is the half that matters least. A gate is a declared command run once;
 * an agent spends a whole phase in that worktree running `docker compose up`
 * and the project's test suite, and with the daemon's bare environment every
 * lane's agent resolved to the *same* compose project. The isolation existed
 * and the processes that needed it could not see it.
 */
describe('the lane’s environment', () => {
  it('reaches the agent, not only the gate', async () => {
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 2 }), {
      laneEnv: (name) => ({ COMPOSE_PROJECT_NAME: `app_${name}`, LANE_PORT_API_8000: '21080' }),
    })

    await r.scheduler.run()

    expect(r.adapter.spawned).not.toHaveLength(0)
    for (const task of r.adapter.spawned) {
      // Each task carries the environment of the lane it is dispatched into,
      // and the lane is the directory it was given.
      expect(task.env?.['COMPOSE_PROJECT_NAME']).toBe(`app_${basename(task.cwd)}`)
      expect(task.env?.['LANE_PORT_API_8000']).toBe('21080')
    }
    // Two lanes, two compose projects. One would be the bug.
    const projects = new Set(r.adapter.spawned.map((task) => task.env?.['COMPOSE_PROJECT_NAME']))
    expect(projects.size).toBe(2)
  })

  it('carries nothing where the host owns its own lanes', async () => {
    // A host that injected its own executor has no `Lane` to ask about, and a
    // task with no environment is a child inheriting the daemon's — which is
    // exactly what every such host had before this existed.
    const r = rig(makeWorkflow([node('a')]))

    await r.scheduler.run()

    expect(r.adapter.spawned[0]?.env).toBeUndefined()
  })
})

/**
 * A command an agent backgrounds with `&` outlives the session that started
 * it, and used to keep its lease or its place in a queue for as long as it
 * lived. Each session's environment names it, and the daemon is told when it
 * ends, so what its commands hold can be taken back then.
 */
describe('the turn id', () => {
  it('is fresh per session, reaches the agent beside the node id, and is reported when the session ends', async () => {
    const ended: [string, string][] = []
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 2 }), {
      laneEnv: () => ({ [MAESTRO_URL_ENV]: 'http://127.0.0.1:1' }),
      onTurnEnded: (nodeId, turnId) => {
        ended.push([nodeId, turnId])
      },
    })

    await r.scheduler.run()

    expect(r.adapter.spawned).toHaveLength(2)
    const turns = r.adapter.spawned.map((task) => {
      const turn = task.env?.[MAESTRO_TURN_ENV]
      expect(turn).toEqual(expect.any(String))
      expect(task.env?.[MAESTRO_NODE_ENV]).toBe(task.nodeId)
      return [task.nodeId, turn as string] as [string, string]
    })
    expect(new Set(turns.map(([, turn]) => turn)).size).toBe(2)
    expect([...ended].sort()).toEqual([...turns].sort())
  })

  it('is absent, and nothing is reported, where the host exposes no daemon', async () => {
    const ended: string[] = []
    const r = rig(makeWorkflow([node('a')]), { onTurnEnded: (_node, turn) => ended.push(turn) })

    await r.scheduler.run()

    expect(r.adapter.spawned[0]?.env).toBeUndefined()
    expect(ended).toEqual([])
  })
})

describe('lane reuse', () => {
  it('recycles a lane between the phases that share it, and never after the last', async () => {
    // Three nodes, one lane: the slot is handed on twice.
    const recycled: string[] = []
    const timeline: string[] = []
    const r = rig(makeWorkflow([node('a'), node('b'), node('c')], { lanes: 1 }), {
      tap: (call) => timeline.push(`run:${call.nodeId}`),
      recycleLane: async (name) => {
        recycled.push(name)
        timeline.push(`recycle:${name}`)
      },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    // Twice, not three times: the first node gets the lane the pool
    // provisioned, and the run ends without touching the third node's.
    expect(recycled).toEqual(['run-1-lane-1', 'run-1-lane-1'])
    expect(timeline).toEqual([
      'run:a',
      'recycle:run-1-lane-1',
      'run:b',
      'recycle:run-1-lane-1',
      'run:c',
    ])
    expectDrained(r)
  })

  it('seeds a lane from the lane its dependency ran in, and journals what it copied', async () => {
    const asked: [string, readonly string[]][] = []
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])], { lanes: 2 }), {
      seedLane: async (lane, from) => {
        asked.push([lane, from])
        return from.length === 0 ? [] : [{ path: 'apps/api/.testmondata', from: from[0] as string }]
      },
    })
    const report = await r.scheduler.run()
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    const laneOfA = r.journal.nodes('run-1').find((row) => row.node_id === 'a')?.lane as string
    // `a` had nothing to seed from; `b` is pointed at `a`'s lane.
    expect(asked.map(([, from]) => from)).toEqual([[], [laneOfA]])
    const seeded = r.journal.events('run-1').filter((event) => event.type === 'lane_seeded')
    expect(seeded.map((event) => event.payload)).toEqual([
      expect.objectContaining({ node: 'b', seeded: [{ path: 'apps/api/.testmondata', from: laneOfA }] }),
    ])
    expectDrained(r)
  })

  it('leaves a lane alone when every node had one of its own', async () => {
    const recycled: string[] = []
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 2 }), {
      recycleLane: async (name) => {
        recycled.push(name)
      },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(recycled).toEqual([])
    expectDrained(r)
  })

  /**
   * Files a container created as root in a bind-mounted lane made it
   * impossible to clean, and one observed phase failed six times in a row on
   * that lane before it was moved. The lane is what failed: it is replaced,
   * and the phase runs in the replacement without being charged.
   */
  it('replaces a lane whose recycle failed and runs the phase there, charging it nothing', async () => {
    const recycled: string[] = []
    const added: string[] = []
    const r = rig(makeWorkflow([node('a'), node('b'), node('c')], { lanes: 1 }), {
      recycleLane: async (name) => {
        recycled.push(name)
        if (name === 'run-1-lane-1') {
          throw new LaneRecycleError(
            name,
            'worktree',
            [],
            'exited 1\nwarning: failed to remove apps/api/.venv/: Permission denied',
          )
        }
      },
      addLane: async (name) => {
        added.push(name)
      },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expect(added).toEqual(['run-1-lane-1-r1'])
    // The replacement is fresh for b, and recycled for c like any lane.
    expect(recycled).toEqual(['run-1-lane-1', 'run-1-lane-1-r1'])
    const events = r.journal.events('run-1')
    expect(events.some((event) => event.type === 'node_error')).toBe(false)
    const unhealthy = events.filter((event) => event.type === 'lane_unhealthy').map((event) => event.payload)
    expect(unhealthy).toEqual([
      {
        node: 'b',
        lane: 'run-1-lane-1',
        replacement: 'run-1-lane-1-r1',
        stage: 'worktree',
        unremovable: [{ path: 'apps/api/.venv', uid: -1 }],
      },
    ])
    expect(describeUnhealthyLane(unhealthy[0] as Parameters<typeof describeUnhealthyLane>[0])).toBe(
      'run-1-lane-1 is unhealthy (worktree would not recycle) and was replaced by run-1-lane-1-r1; ' +
        'could not remove apps/api/.venv',
    )
    expectDrained(r)
  })

  it('fails the node rather than running it in a lane that would not recycle', async () => {
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 1 }), {
      recycleLane: async () => {
        throw new Error('dropdb: connection refused to db "app_wt_run_1_lane_1"')
      },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'failed' })
    // The second node never started: no effect of its ever ran, so it cannot
    // have implemented anything in the first node's worktree.
    expect(nodeIdsOf(r.calls)).toEqual(['a'])
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a'])
    // Loud, and by lane name: §11 keeps the recycle command's own output —
    // database names, paths, whatever it printed — out of the failure.
    // The kind is on the message, and the lane's own contents are not. This
    // fixture throws a bare `Error`, so `Error` is all there is to say about
    // it; a real `LaneRecycleError` names which of its three stages failed.
    // Without that suffix "could not be recycled" sends a reader to three
    // different pieces of machinery — which is exactly what it did on Windows.
    expect(report.failures['b']).toBe('lane "run-1-lane-1" could not be recycled (Error)')
    expect(report.failures['b']).not.toContain('dropdb')
    // And the lane went back on the free list rather than stranding capacity.
    expectDrained(r)
  })

  it('carries the cause the pool gave, in the failure and in the attempt record', async () => {
    // Twenty attempts of one observed run failed on "could not be recycled
    // (worktree)" alone, in the journal and in the daemon log.
    const r = rig(makeWorkflow([node('a'), node('b'), node('c')], { lanes: 1 }), {
      recycleLane: async (name) => {
        if (recycled++ === 0) {
          throw new LaneRecycleError(name, 'worktree', [], 'exited 128\nfatal: Unable to create index.lock: File exists')
        }
        throw new LaneSetupError(name, 2, "ModuleNotFoundError: No module named 'settings.local'", 'reset_cmd')
      },
    })
    let recycled = 0

    const report = await r.scheduler.run()

    expect(report.failures['b']).toBe(
      'lane "run-1-lane-1" could not be recycled (worktree): exited 128\nfatal: Unable to create index.lock: File exists',
    )
    expect(errorsOf(r, 'c')).toEqual([
      `lane "run-1-lane-1" could not be recycled: lane "run-1-lane-1": the project's reset_cmd exited 2\n` +
        "ModuleNotFoundError: No module named 'settings.local'",
    ])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 3: failure containment
// ---------------------------------------------------------------------------

describe('failure containment', () => {
  it('blocks exactly the transitive dependents and lets everything else finish', async () => {
    const workflow = makeWorkflow([
      node('a'),
      node('b', ['a'], { pipeline: 'explode' }),
      node('c', ['a'], { pipeline: 'long' }),
      node('d', ['b']),
      node('e', ['d']),
      node('f', ['c']),
    ])

    let sawFailureWhileRunning = false
    const r = rig(workflow, {
      tap: (call) => {
        if (call.nodeId === 'c' && r.scheduler.statuses['b'] === 'failed') {
          sawFailureWhileRunning = true
        }
      },
    })

    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({
      a: 'done',
      b: 'failed',
      c: 'done',
      d: 'blocked',
      e: 'blocked',
      f: 'done',
    })
    // `c` was in flight when `b` failed and ran to completion rather than
    // being killed.
    expect(sawFailureWhileRunning).toBe(true)
    expect(Object.keys(report.failures)).toEqual(['b'])
    expectDrained(r)
  })

  it('fails a node whose harness refuses fatally, without ending the run', async () => {
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 1 }), { spawns: ['fatal'] })
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses['a']).toBe('failed')
    expect(report.statuses['b']).toBe('done')
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 4–5: waiting versus stopping
// ---------------------------------------------------------------------------

describe('critical path first (§6.1)', () => {
  it('gives a throttled harness slot to the node with the longest chain in front of it', async () => {
    // `leaf2` is declared — and so queues — before `spine`, but `spine` has two
    // nodes waiting on it and `leaf2` has none.
    const r = rig(
      makeWorkflow(
        [node('leaf1'), node('leaf2'), node('spine'), node('mid', ['spine']), node('tail', ['mid'])],
        { lanes: 5 },
      ),
      { ceiling: 1 },
    )

    const report = await r.scheduler.run()
    expect(report.status).toBe('completed')

    const first = (id: string) => r.adapter.spawned.findIndex((t) => t.nodeId === id)
    expect(first('leaf1')).toBe(0) // nothing queued yet: the first spawn goes straight in
    expect(first('spine')).toBeLessThan(first('leaf2'))
    expectDrained(r)
  })
})

describe('a logged-out harness (§6.1)', () => {
  const questions = (r: Rig) =>
    r.journal
      .events('run-1')
      .filter((event) => event.type === 'human_question')
      .map((event) => ({ node: event.nodeId, ...(event.payload as unknown as { question: string; choices: string[] }) }))

  it('parks the node on a login question with no fallback, whatever the failure policy', async () => {
    const r = rig(makeWorkflow([node('a')]), {
      spawns: ['unauthenticated'],
      // Every automatic path a failure could take, armed: none may fire.
      onFailure: 'retry',
      retries: 3,
      retryAfterMs: 60_000,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the login question')
    const [asked] = questions(r)
    expect(asked?.question).toMatch(/is not logged in/)
    expect(asked?.choices).toEqual(['logged in', 'stop'])

    // Hours pass: no unattended retry, no automatic attempt, no failure.
    await r.advance(6 * 60 * 60 * 1_000)
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    expect(r.adapter.spawned).toHaveLength(0)
    expect(r.journal.events('run-1').some((event) => event.type === 'human_answered')).toBe(false)

    r.scheduler.answer('a', { human: { answer: 'logged in' } })
    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  /**
   * A login lapses for the harness, not for one phase: one observed run asked
   * it on every phase that was running. One question, and the other nodes
   * wait on its answer.
   */
  it('asks once per harness and resumes every node it refused on that answer', async () => {
    const r = rig(makeWorkflow([node('a'), node('b'), node('c')], { lanes: 3 }), {
      spawns: ['unauthenticated'],
    })

    const running = r.scheduler.run()
    await until(
      () =>
        Object.values(r.scheduler.statuses).filter((status) => status === 'awaiting_human').length === 1 &&
        Object.values(r.scheduler.statuses).filter((status) => status === 'waiting_on_capacity').length === 2,
      'one node asking, two waiting on it',
    )
    // One refusal was spent; the other two were told without spawning.
    const asked = questions(r)
    expect(asked).toHaveLength(1)

    r.scheduler.answer(asked[0]?.node as string, { human: { answer: 'logged in' } })
    const report = await running
    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expectDrained(r)
  })

  it('fails only the node whose question was answered stop, with no retry', async () => {
    const r = rig(makeWorkflow([node('a')]), {
      spawns: ['unauthenticated'],
      onFailure: 'retry',
      retries: 3,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the login question')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(questions(r)).toHaveLength(1) // not re-offered as a failure to retry
    expect(r.adapter.spawned).toHaveLength(0)
    expectDrained(r)
  })

  it('asks again if the harness is still logged out after the answer', async () => {
    const r = rig(makeWorkflow([node('a')]), { spawns: ['unauthenticated', 'unauthenticated'] })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first question')
    r.scheduler.answer('a', { human: { answer: 'logged in' } })
    await until(() => questions(r).length === 2, 'the second question')
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')

    r.scheduler.answer('a', { human: { answer: 'logged in' } })
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })
})

describe('deadlock detection', () => {
  it('does not call a run that is entirely inside a capacity window a deadlock', async () => {
    // One refusal is enough to park both: `b` waits at the start gate behind
    // `a`'s spawn, and joins the wait it ends in.
    const r = rig(makeWorkflow([node('a'), node('b')], { lanes: 2 }), {
      spawns: ['quota'],
    })

    const running = r.scheduler.run()
    await flush()

    // Nothing running, nothing ready, everything pending — §6's deadlock
    // shape, reached legitimately.
    expect(r.scheduler.statuses).toEqual({ a: 'waiting_on_capacity', b: 'waiting_on_capacity' })
    // The lane went back before the wait: a lane held here starves the pool.
    expect(r.pools.held('lane')).toBe(0)

    await r.advance(5_000)
    const report = await running

    expect(report.status).toBe('completed')
    expect(report.stop).toBeUndefined()
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expectDrained(r)
  })

  it('stops on a dependency cycle and names it', async () => {
    const workflow = makeWorkflow([node('a', ['b']), node('b', ['a'])])
    // `createRun` computes waves, which a cyclic graph has none of — the
    // scheduler refuses the workflow before anything is journalled.
    const r = rig(workflow, { register: false })

    const report = await r.scheduler.run()

    expect(report.status).toBe('stopped')
    expect(report.stop?.kind).toBe('cycle')
    expect(report.stop).toMatchObject({ cycle: expect.arrayContaining(['a', 'b']) })
    expect(r.adapter.spawned).toEqual([])
    expectDrained(r)
  })

  it('stops on a resource requirement no pool can ever meet', async () => {
    const workflow = makeWorkflow([node('a', [], { gates: ['e2e'] })], {
      gates: { e2e: { cmd: 'true', requires: ['gpu'] } },
    })
    const r = rig(workflow)

    const report = await r.scheduler.run()

    expect(report.status).toBe('stopped')
    expect(report.stop).toEqual({ kind: 'unsatisfiable', nodeId: 'a', resource: 'gpu' })
    expect(r.adapter.spawned).toEqual([])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 5b: resuming a run the journal already has
//
// The process that started the run was killed, so everything it held is gone
// and everything it wrote is not. These tests are about the seam between those
// two: which phases the resume believes, which it re-runs, and what it is
// careful *not* to write a second time into a log the post-mortem folds.
// ---------------------------------------------------------------------------

describe('resuming a run', () => {
  it('does not re-dispatch a node the journal left done', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { resumeFrom: { a: 'done' } })

    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // The phase that finished before the kill is not paid for twice.
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['b'])
    expectDrained(r)
  })

  it('re-dispatches a node the journal left running', async () => {
    const r = rig(makeWorkflow([node('a')]), { resumeFrom: { a: 'running' } })

    const report = await r.scheduler.run()

    // Nothing was behind that `running` — the process holding its session died
    // with it — so the phase runs again from the start of its pipeline.
    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a'])
    expectDrained(r)
  })

  it('re-dispatches the nodes a previous failure left failed and blocked', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), {
      resumeFrom: { a: 'failed', b: 'blocked' },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a', 'b'])
    expectDrained(r)
  })

  it('seeds a done node without journalling its status a second time', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), {
      resumeFrom: { a: 'done', b: 'running' },
    })

    await r.scheduler.run()

    // One `done`: the one the dead process wrote. A second would read as a
    // phase that finished twice.
    expect(statusesOf(r, 'a')).toEqual(['done'])
    // `b` is the other half of the rule. The projection was claiming `running`
    // with nothing behind it, so the correction to `pending` *is* journalled,
    // and the re-run follows it.
    expect(statusesOf(r, 'b')).toEqual(['running', 'pending', 'running', 'done'])
    expectDrained(r)
  })

  it('settles immediately when the journal says every node is done', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a']), node('c', ['b'])]), {
      resumeFrom: { a: 'done', b: 'done', c: 'done' },
    })

    const report = await r.scheduler.run()

    // Completed rather than hung, and not mistaken for a deadlock: `#settled`
    // is asked before `#deadlock` is.
    expect(report.status).toBe('completed')
    expect(report.stop).toBeUndefined()
    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expect(r.adapter.spawned).toEqual([])
    // One turn of the loop: dispatch nothing, settle, stop.
    expect(report.iterations).toBe(1)
    expectDrained(r)
  })

  it('dispatches a wave whose dependencies were done before the resume', async () => {
    const r = rig(
      makeWorkflow([node('a'), node('b', ['a']), node('c', ['a']), node('d', ['b', 'c'])]),
      { resumeFrom: { a: 'done', b: 'done' } },
    )

    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done', d: 'done' })
    // `#dispatchReady` counts a dependency green only when its *state* says
    // `done`, so `c` starting at all is the seeding working, and `d` starting
    // after it is the half of its dependency set that survived the kill.
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['c', 'd'])
    expect(report.waves).toEqual({ a: 1, b: 2, c: 2, d: 3 })
    expectDrained(r)
  })

  it('does not hand the resumed node the session id the journal recorded', async () => {
    const r = rig(makeWorkflow([node('a')]), {
      resumeFrom: { a: 'running' },
      assigned: { a: { session_id: 'sess-before-the-kill' } },
    })

    await r.scheduler.run()

    // `solo` names no slot, which is the one path a staged id would reach
    // (§15's `takeoverSessionId`). The row's id says which role spawned *last*
    // and nothing about the lane, the harness or the turns behind it, so there
    // is no §15.2 rule that could decline it — and the phase is re-driven from
    // its initial state anyway. Cold is the only honest spawn.
    expect(r.adapter.spawned).toHaveLength(1)
    expect(r.adapter.spawned[0]?.resumeSessionId).toBeUndefined()
    expect(sessionsOf(r, 'a')).toEqual([])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 6: await_human
// ---------------------------------------------------------------------------

describe('await_human', () => {
  it('keeps the lane, gives the gate resources back, and resumes on the answer', async () => {
    const workflow = makeWorkflow([node('a', [], { gates: ['unit'], pipeline: 'gated' })], {
      resources: {
        lane: { capacity: 2, kind: 'worktree' },
        'test-suite': { capacity: 1, kind: 'semaphore' },
      },
      gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
    })
    let gateHeld = 0
    const r = rig(workflow, {
      tap: (call) => {
        if (call.verb === 'run_gate') gateHeld = r.pools.held('test-suite')
      },
    })

    const running = r.scheduler.run()
    await flush()

    expect(gateHeld).toBe(1)
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    // The lane stays — the human is being asked about the work in it.
    expect(r.pools.held('lane')).toBe(1)
    // The gate slot does not.
    expect(r.pools.held('test-suite')).toBe(0)

    r.scheduler.answer('a', { human: { answer: 'ship' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('refuses an answer for a node that is not waiting for one', async () => {
    const r = rig(makeWorkflow([node('a')]))
    expect(() => r.scheduler.answer('a', {})).toThrow(/not awaiting an answer/)
    await r.scheduler.run()
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 7: the loop itself
// ---------------------------------------------------------------------------

describe('the loop', () => {
  it('turns a bounded number of times — it waits on changes, never polls', async () => {
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => node(id))
    const r = rig(makeWorkflow(nodes, { lanes: 2 }))
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    // Two status changes per node plus the final turn. A poll loop would run
    // orders of magnitude more.
    expect(report.iterations).toBeLessThanOrEqual(2 * nodes.length + 2)
    expectDrained(r)
  })

  it('journals every node status change and the lane it was given', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]))
    await r.scheduler.run()

    const rows = r.journal.nodes('run-1')
    expect(rows.map((row) => row.status)).toEqual(['done', 'done'])
    expect(rows.every((row) => row.lane?.startsWith('run-1-lane-') === true)).toBe(true)
    expect(rows.every((row) => row.session_id !== null)).toBe(true)
    expect(r.journal.run('run-1')?.status).toBe('done')
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// The shipped pipeline, end to end
// ---------------------------------------------------------------------------

/** The review chore a `plan-feature` plan declares (§16). */
const REVIEW_CHORE = {
  prompt: 'Run the thermo-nuclear-review-loop skill over this phase’s diff until its reviewer approves it.',
  skill: 'thermo-nuclear-review-loop',
  when: 'review',
}

/** A polish chore, on the default `after_review` timing. */
const DESLOP_CHORE = { prompt: 'Rewrite the comments.' }

/** What a review chore's turn ended on, as the host read it back from its `VERDICT:` line. */
const verdict = (said: 'pass' | 'fail'): EffectOutcome => ({ facts: { review: { verdict: said } } })

const exited = (code: number): EffectOutcome => ({ facts: { gate: { id: 'unit', exit_code: code } } })

/**
 * Green gates, both times they run, and a review that approves.
 *
 * The review chore's turn is keyed `e-review:review`: `#chores` gives each
 * chore's spawn the pipeline effect's id and the chore's own, and the host
 * reads that spawn's verdict — which is the seam a recorder answers at.
 */
const APPROVED = {
  'e-gate': exited(0),
  'e-verify': exited(0),
  'e-review:review': verdict('pass'),
}

const standardWorkflow = (
  nodes: readonly Record<string, unknown>[],
  chores: Record<string, unknown> = {},
): Workflow =>
  makeWorkflow(nodes, {
    resources: {
      lane: { capacity: 2, kind: 'worktree' },
      'test-suite': { capacity: 1, kind: 'semaphore' },
    },
    gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
    chores,
    pipelines: { 'standard-phase': STANDARD_PHASE },
    pipeline: 'standard-phase',
  })

/** One `standard-phase` node with the review chore, and optionally the polish one. */
const reviewedWorkflow = (chores: readonly string[] = ['review']): Workflow =>
  standardWorkflow([node('a', [], { gates: ['unit'], chores })], {
    review: REVIEW_CHORE,
    deslop: DESLOP_CHORE,
  })

/** Every `human_answered` row this run journalled, payload only. */
const answersOf = (r: Rig): unknown[] =>
  r.journal
    .events('run-1')
    .filter((event) => event.type === 'human_answered')
    .map((event) => event.payload)

/** How many times an effect ran, by its pipeline id. */
const countOf = (r: Rig, effect: string): number =>
  r.calls.filter((call) => call.effect === effect).length

/** The effects that ran, in order, kept to the ones named. */
const orderOf = (r: Rig, effects: readonly string[]): string[] =>
  r.calls.map((call) => call.effect).filter((effect) => effects.includes(effect))

describe('a review that leaves the lane dirty', () => {
  /**
   * One review ran a mutation experiment in the lane — an old migration put
   * back, a new one generated — approved, and left both behind for the gates
   * after it. What a review leaves uncommitted is set aside and the lane put
   * back at HEAD.
   */
  it('sets what the review left aside under a ref and puts the lane back at HEAD', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: APPROVED,
      tap: (call) => {
        if (call.effect !== 'e-review:review') return
        for (const lane of ['run-1-lane-1', 'run-1-lane-2']) {
          const path = join(r.laneRoot, lane)
          writeFileSync(join(path, 'tracked.txt'), 'mutated by the reviewer\n')
          writeFileSync(join(path, '0005_experiment.py'), 'x\n')
        }
      },
    })
    for (const lane of ['run-1-lane-1', 'run-1-lane-2']) {
      const path = join(r.laneRoot, lane)
      mkdirSync(path, { recursive: true })
      const git = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'pipe' })
      git('init', '-q', '-b', 'main')
      git('config', 'user.email', 'fixture@example.invalid')
      git('config', 'user.name', 'fixture')
      git('config', 'commit.gpgsign', 'false')
      writeFileSync(join(path, 'tracked.txt'), 'as committed\n')
      writeFileSync(join(path, 'plan.md'), '## a\n\nAdd invoices.\n')
      git('add', '.')
      git('commit', '-q', '-m', 'base')
    }

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    const dirtied = r.journal.events('run-1').filter((event) => event.type === 'review_left_lane_dirty')
    expect(dirtied).toHaveLength(1)
    const payload = dirtied[0]?.payload as unknown as { ref: string; paths: string[] }
    expect(payload.paths.sort()).toEqual(['0005_experiment.py', 'tracked.txt'])
    const lane = (r.journal.nodes('run-1').find((row) => row.node_id === 'a')?.lane ?? '') as string
    const path = join(r.laneRoot, lane)
    expect(readFileSync(join(path, 'tracked.txt'), 'utf8')).toBe('as committed\n')
    expect(existsSync(join(path, '0005_experiment.py'))).toBe(false)
    expect(execFileSync('git', ['show', `${payload.ref}:tracked.txt`], { cwd: path, encoding: 'utf8' })).toBe(
      'mutated by the reviewer\n',
    )
    // Only what the review left: never the scratch index the rescue was made with.
    const files = execFileSync('git', ['show', '--name-only', '--format=', payload.ref], { cwd: path, encoding: 'utf8' })
    expect(files.trim().split('\n').sort()).toEqual(['0005_experiment.py', 'tracked.txt'])
  })

  /**
   * A review fixed a bug in four files and left the fix uncommitted; it was set
   * aside, the phase moved lanes, and the next review redid the work from
   * scratch. Every later turn of the phase is told where the edits are.
   */
  it('tells every later turn of the phase where the set-aside edits are', async () => {
    const r = rig(reviewedWorkflow(['review', 'deslop']), {
      outcomes: APPROVED,
      tap: (call) => {
        if (call.effect !== 'e-review:review') return
        for (const lane of ['run-1-lane-1', 'run-1-lane-2']) writeFileSync(join(r.laneRoot, lane, 'tracked.txt'), 'pageKey\n')
      },
    })
    for (const lane of ['run-1-lane-1', 'run-1-lane-2']) {
      const path = join(r.laneRoot, lane)
      mkdirSync(path, { recursive: true })
      const git = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'pipe' })
      git('init', '-q', '-b', 'main')
      git('config', 'user.email', 'fixture@example.invalid')
      git('config', 'user.name', 'fixture')
      git('config', 'commit.gpgsign', 'false')
      writeFileSync(join(path, 'tracked.txt'), 'pageIndex\n')
      writeFileSync(join(path, 'plan.md'), '## a\n\nAdd invoices.\n')
      git('add', '.')
      git('commit', '-q', '-m', 'base')
    }

    await r.scheduler.run()

    const ref = (r.journal.events('run-1').find((event) => event.type === 'review_left_lane_dirty')?.payload as { ref: string }).ref
    const after = r.adapter.spawned.at(-1)?.prompt ?? ''
    expect(after).toContain('## Work set aside from this phase')
    expect(after).toContain(`- ${ref} — left by the review chore: tracked.txt`)
  })
})

describe('standard-phase under the scheduler', () => {
  it('runs implement → gate → review → polish → verify → integrate → done', async () => {
    const r = rig(reviewedWorkflow(), { outcomes: APPROVED })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.calls.map((call) => call.effect)).toEqual([
      'e-branch',
      'e-implement',
      'e-gate',
      // The review chore's turn, then the `run_chore` it ran under.
      'e-review:review',
      'e-review',
      // No polish chore declared: the state is a no-op, and spawns nothing.
      'e-chores',
      'e-verify',
      // Tracking before the merge: the phase record has to be in the commit
      // the wave branch merges — see the `integrate` state in `standard.ts`.
      'e-tracking',
      'e-merge',
      'e-push',
      'e-pr',
      // The `after_pr` chores, once the PR is open. None declared: a no-op.
      'e-pr-chores',
    ])
    expectDrained(r)
  })

  it('counts a fixer turn as a fix round and fails the node when they run out', async () => {
    const r = rig(
      standardWorkflow([node('a', [], { gates: ['unit'] }), node('b', ['a'])]),
      { outcomes: { 'e-gate': exited(2) } },
    )

    const report = await runAnsweringStop(r, 'a')

    // A budget of 4, and `fix_rounds` is the count of fixer turns taken — so
    // four fixers run, the fifth red gate is put to the operator, and `stop`
    // fails the phase.
    expect(countOf(r, 'e-fix')).toBe(4)
    expect(countOf(r, 'e-exhausted')).toBe(1)
    expect(report.statuses).toEqual({ a: 'failed', b: 'blocked' })
    expect(countOf(r, 'e-failed')).toBe(1)
    expectDrained(r)
  })

  it('keeps fixing a red gate with no budget set, and never asks', async () => {
    const r = rig(
      standardWorkflow([node('a', [], { gates: ['unit'], max_fix_rounds: undefined })]),
      { outcomes: { ...APPROVED, 'e-gate': [...Array(6).fill(exited(2)), exited(0)] } },
    )

    const report = await r.scheduler.run()

    // Past the old default of four, with nobody asked: the fixer works until
    // the gate is green.
    expect(report.statuses).toEqual({ a: 'done' })
    expect(countOf(r, 'e-fix')).toBe(6)
    expect(countOf(r, 'e-exhausted')).toBe(0)
    expectDrained(r)
  })

  describe('a fix loop that stops moving the tree (§13.4)', () => {
    const T1 = '1'.repeat(40)
    const T2 = '2'.repeat(40)
    const T3 = '3'.repeat(40)
    /** A `unit` result as the real executor states it: id, exit, whether cached, the tree. */
    const red = (tree: string, cached: boolean): EffectOutcome => ({
      facts: { gate: { id: 'unit', exit_code: 1, status: 'failed', cached, tree } },
    })
    const green = (tree: string): EffectOutcome => ({
      facts: { gate: { id: 'unit', exit_code: 0, status: 'passed', cached: false, tree } },
    })
    const stalls = (r: Rig): unknown[] =>
      r.journal
        .events('run-1')
        .filter((event) => event.type === 'gate_stalled')
        .map((event) => event.payload)
    const gateParams = (r: Rig): unknown[] =>
      r.calls.filter((call) => call.effect === 'e-gate').map((call) => call.params['no_cache'])
    /** No budget: before this, nothing but an operator ended such a loop. */
    const unbudgeted = (): Workflow =>
      standardWorkflow([node('a', [], { gates: ['unit'], max_fix_rounds: undefined })])

    it('reruns a cached red once, fresh, and asks rather than spending another fixer when it holds', async () => {
      const r = rig(unbudgeted(), {
        // Red; the fixer changes nothing, so the cache replays it; the fresh
        // rerun is red on the same tree too.
        outcomes: { ...APPROVED, 'e-gate': [red(T1, false), red(T1, true), red(T1, false)] },
      })

      const report = await runAnsweringStop(r, 'a')

      expect(countOf(r, 'e-fix')).toBe(1)
      // The third run is the scheduler's own, skipping the cache for the red
      // gate only.
      expect(gateParams(r)).toEqual([undefined, undefined, 'unit'])
      expect(countOf(r, 'e-exhausted')).toBe(1)
      expect(stalls(r)).toEqual([{ gate: 'unit', tree: T1, outcome: 'escalated' }])
      expect(report.statuses).toEqual({ a: 'failed' })
      expect(report.failures['a']).toContain('gate "unit" exited 1 again on a tree the last fixer left unchanged')
      expectDrained(r)
    })

    it('carries on with the fresh answer when the rerun overturns a stale cached red', async () => {
      // The field case: the cause was ignored files, they went, and the tree
      // hash never saw either.
      const r = rig(unbudgeted(), {
        outcomes: { ...APPROVED, 'e-gate': [red(T1, false), red(T1, true), green(T1)] },
      })

      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done' })
      expect(countOf(r, 'e-fix')).toBe(1)
      expect(countOf(r, 'e-exhausted')).toBe(0)
      expect(stalls(r)).toEqual([{ gate: 'unit', tree: T1, outcome: 'rerun_cleared' }])
      expectDrained(r)
    })

    it('asks straight away when the repeat was already a fresh run', async () => {
      const r = rig(unbudgeted(), { outcomes: { ...APPROVED, 'e-gate': [red(T1, false), red(T1, false)] } })

      await runAnsweringStop(r, 'a')

      // A third run of the same command on the same tree would learn nothing.
      expect(countOf(r, 'e-gate')).toBe(2)
      expect(countOf(r, 'e-fix')).toBe(1)
      expect(stalls(r)).toEqual([{ gate: 'unit', tree: T1, outcome: 'escalated' }])
    })

    it('never fires on a fixer that moved the tree, however often the gate stays red', async () => {
      const r = rig(unbudgeted(), {
        outcomes: { ...APPROVED, 'e-gate': [red(T1, false), red(T2, false), red(T3, true), green(T3)] },
      })

      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done' })
      expect(countOf(r, 'e-fix')).toBe(3)
      expect(countOf(r, 'e-exhausted')).toBe(0)
      expect(stalls(r)).toEqual([])
      expect(gateParams(r).every((param) => param === undefined)).toBe(true)
    })

    it('spends the granted round when the operator continues, and asks again if it stalls again', async () => {
      const r = rig(unbudgeted(), {
        outcomes: { ...APPROVED, 'e-gate': [red(T1, false), red(T1, false), red(T1, true), red(T1, false)] },
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'a to ask')
      r.scheduler.answer('a', { human: { answer: 'continue' } })
      await until(() => countOf(r, 'e-exhausted') === 2 && r.scheduler.statuses['a'] === 'awaiting_human', 'a to ask again')
      r.scheduler.answer('a', { human: { answer: 'stop' } })
      const report = await running

      // One fixer per question: a stall is never answered with a loop.
      expect(countOf(r, 'e-fix')).toBe(2)
      expect(stalls(r)).toEqual([
        { gate: 'unit', tree: T1, outcome: 'escalated' },
        { gate: 'unit', tree: T1, outcome: 'escalated' },
      ])
      expect(report.statuses).toEqual({ a: 'failed' })
    })
  })

  it('tells a review turn that stated no verdict apart from a rejection', async () => {
    // One run recorded 22 attempts as `review verdict "fail"; 0 fix rounds
    // spent`: every one was a review turn its harness ended while the
    // reviewer was still working, and none had rejected anything.
    const r = rig(
      standardWorkflow(
        [node('a', [], { gates: ['unit'], chores: ['review'], max_fix_rounds: undefined })],
        { review: REVIEW_CHORE },
      ),
      { outcomes: { ...APPROVED, 'e-review:review': { facts: { review: { verdict: 'fail', stated: false } } } } },
    )

    const report = await runAnsweringStop(r, 'a')

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(errorsOf(r, 'a')).toEqual([
      'pipeline ended in state "failed" via "t-review-stop"; the review turn stated no verdict; ' +
        '0 gate fix rounds spent',
    ])
  })

  it('names no budget in a failure reason when the node set none', async () => {
    const r = rig(
      standardWorkflow(
        [node('a', [], { gates: ['unit'], chores: ['review'], max_fix_rounds: undefined })],
        { review: REVIEW_CHORE },
      ),
      { outcomes: { ...APPROVED, 'e-review:review': verdict('fail') } },
    )

    const report = await runAnsweringStop(r, 'a')

    expect(report.statuses).toEqual({ a: 'failed' })
    const reasons = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_error')
      .map((event) => (event.payload as { reason?: string }).reason)
    expect(reasons).toEqual([
      'pipeline ended in state "failed" via "t-review-stop"; review verdict "fail"; 0 gate fix rounds spent',
    ])
  })

  /**
   * Every spawn on a node appends to the same transcript file whatever its
   * role, so a phase that took a fix round and a review holds three agents'
   * output in one stream. Both facts needed to tell them apart — the role and
   * the session slot — were in scope at the append and simply not written
   * down, and the one question the file could not answer was who said what.
   */
  it('records which agent wrote each transcript entry, and on which slot', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-gate': [exited(2), exited(0)] },
    })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })

    const attributions = r.journal
      .tailTranscript('run-1', 'a', 200)
      .map((entry) => (entry as { by?: { role: string; slot?: string; chore?: string } }).by)

    // Not one entry unattributed, and the roles are the pipeline's own.
    expect(attributions.every((by) => by !== undefined)).toBe(true)
    expect(new Set(attributions.map((by) => by?.role))).toEqual(
      new Set(['implementer', 'fixer', 'chore']),
    )
    // §15's slots: the fixer and the review both continue the implementer's,
    // which is exactly what the transcript now says out loud.
    const slotFor = (role: string): Set<string | undefined> =>
      new Set(attributions.filter((by) => by?.role === role).map((by) => by?.slot))
    expect(slotFor('implementer')).toEqual(new Set(['main']))
    expect(slotFor('fixer')).toEqual(new Set(['main']))
    expect(slotFor('chore')).toEqual(new Set(['main']))
    expect(
      new Set(attributions.filter((by) => by?.role === 'chore').map((by) => by?.chore)),
    ).toEqual(new Set(['review']))
  })

  /**
   * The complaint a real 14-hour run produced: three `node_error` events, all
   * three reading `pipeline ended in state "failed"`, which is the name of a
   * state and not a cause. `standard-phase` has two ways into `failed` — a red
   * gate with the budget spent, and a review that never approved — and from
   * the state id alone they are the same sentence. An operator learned that a
   * phase failed twice and nothing about why, which is the complaint the event
   * was added to answer one level out.
   *
   * Both shapes are driven here in one test, because what is being asserted is
   * that they *differ*: either reason alone would have passed against the old
   * text too.
   */
  it('says which of the two ways a phase reached `failed` it took', async () => {
    const reasonsFor = (r: Rig, nodeId: string): string[] =>
      r.journal
        .events('run-1')
        .filter((event) => event.type === 'node_error' && event.nodeId === nodeId)
        .map((event) => String((event.payload as { reason: unknown }).reason))

    // A gate that stays red: gate → fix until the budget is spent, then the
    // operator says `stop`. The review never runs.
    const red = rig(reviewedWorkflow(), { outcomes: { 'e-gate': exited(2) } })
    expect((await runAnsweringStop(red, 'a')).statuses).toEqual({ a: 'failed' })

    // A review that never approves, on gates that passed: the operator is
    // asked once and says `stop`. No fixer ran, and the green gate that let
    // the review start is not named against it.
    const rejected = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
    })
    expect((await runAnsweringStop(rejected, 'a')).statuses).toEqual({ a: 'failed' })

    expect(reasonsFor(red, 'a')).toEqual([
      'pipeline ended in state "failed" via "t-stop"; gate "unit" exited 2; ' +
        '4 of 4 gate fix rounds spent',
    ])
    expect(reasonsFor(rejected, 'a')).toEqual([
      'pipeline ended in state "failed" via "t-review-stop"; review verdict "fail"; ' +
        '0 of 4 gate fix rounds spent',
    ])

    // §11: a gate id and an exit code, never what the gate printed. The
    // review's own words are in the transcript and reach nothing here — the
    // verdict is one of two fixed strings.
    for (const reason of [...reasonsFor(red, 'a'), ...reasonsFor(rejected, 'a')]) {
      expect(reason).not.toContain('log_ref')
      expect(reason).not.toContain(red.laneRoot)
    }

    expectDrained(red)
    expectDrained(rejected)
  })

  /**
   * A gate that ran out of time exits `TIMEOUT_EXIT` (124), which is the gate
   * runner's own convention and means nothing to the person reading the
   * journal. "exited 124" and "exited 2" send them to the same place; "timed
   * out" and "exited 2" do not.
   */
  it('says a gate timed out rather than quoting the runner’s exit convention', async () => {
    const r = rig(standardWorkflow([node('a', [], { gates: ['unit'] })]), {
      outcomes: {
        'e-gate': { facts: { gate: { id: 'unit', exit_code: 124, status: 'timed_out' } } },
      },
    })

    expect((await runAnsweringStop(r, 'a')).statuses).toEqual({ a: 'failed' })
    expect(
      r.journal
        .events('run-1')
        .filter((event) => event.type === 'node_error')
        .map((event) => String((event.payload as { reason: unknown }).reason)),
    ).toEqual([
      'pipeline ended in state "failed" via "t-stop"; gate "unit" timed out; ' +
        '4 of 4 gate fix rounds spent',
    ])
    expectDrained(r)
  })

  /**
   * The stale-fact guard, on a pipeline that does nothing else, so the green
   * gate is the only fact the reason could misread. Any pipeline that keeps
   * going after a gate passes can reach the shape — `standard-phase` does on an
   * unapproved review — and there the last gate that ran is a gate that had
   * nothing to do with the failure: naming it would read as evidence.
   */
  it('leaves a gate that passed out of the reason', async () => {
    const workflow = makeWorkflow([node('a', [], { gates: ['unit'] })], {
      resources: {
        lane: { capacity: 2, kind: 'worktree' },
        'test-suite': { capacity: 1, kind: 'semaphore' },
      },
      gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
      pipelines: {
        'green-gate-then-fail': {
          states: [
            {
              id: 'gate',
              name: 'Gate',
              position: { x: 0, y: 0 },
              onEnter: [{ id: 'e-gate', definitionId: 'run_gate', params: {} }],
            },
            {
              id: 'failed',
              name: 'Failed',
              position: { x: 200, y: 0 },
              data: { outcome: 'failed' },
            },
          ],
          transitions: [{ id: 't-gave-up', from: 'gate', to: 'failed' }],
          initialStateIds: ['gate'],
          finalStateIds: ['failed'],
        },
      },
      pipeline: 'green-gate-then-fail',
    })
    const r = rig(workflow, { outcomes: { 'e-gate': { facts: { gate: { id: 'unit', exit_code: 0 } } } } })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'failed' })
    expect(r.calls.some((call) => call.effect === 'e-gate')).toBe(true)

    // The gate ran and it is not in the sentence. The fix-round count is,
    // because `0 of 4` is itself the news: nothing was even tried.
    expect(
      r.journal
        .events('run-1')
        .filter((event) => event.type === 'node_error')
        .map((event) => String((event.payload as { reason: unknown }).reason)),
    ).toEqual(['pipeline ended in state "failed" via "t-gave-up"; 0 of 4 gate fix rounds spent'])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// §16: the review, as a chore on the implementer's own session
//
// The loop itself — one reviewer sub-agent, findings argued and fixed — runs
// inside a single turn and is the prompt's business. What the scheduler owns is
// where that turn sits in the phase, what its verdict decides, and the two
// questions the pipeline puts to the operator: an unapproved review and an
// exhausted fix budget. Each is driven through the shipped pipeline rather than
// a pipeline written for the test.
// ---------------------------------------------------------------------------

describe('§16 the review', () => {
  it('runs the review only once the gates are green', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-gate': [exited(2), exited(0)] },
    })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    // The red gate went to a fixer, not to the review: a review of code that
    // does not build is a review that has to happen again.
    expect(orderOf(r, ['e-gate', 'e-fix', 'e-review:review'])).toEqual([
      'e-gate',
      'e-fix',
      'e-gate',
      'e-review:review',
    ])
    expectDrained(r)
  })

  it('reviews again after a red verify sends the tree back through a fix', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-verify': [exited(2), exited(0)] },
    })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    // The fixer changed code the review had already approved, so the review
    // reads it again before anything merges.
    expect(orderOf(r, ['e-gate', 'e-review:review', 'e-verify', 'e-fix'])).toEqual([
      'e-gate',
      'e-review:review',
      'e-verify',
      'e-fix',
      'e-gate',
      'e-review:review',
      'e-verify',
    ])
    expectDrained(r)
  })

  it('passes the review when the node runs no review chore', async () => {
    const r = rig(standardWorkflow([node('a', [], { gates: ['unit'] })]), {
      outcomes: { 'e-gate': exited(0), 'e-verify': exited(0) },
    })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    // The implementer is the only turn, and nobody was asked anything.
    expect(r.adapter.spawned).toHaveLength(1)
    expect(countOf(r, 'e-review')).toBe(1)
    expect(countOf(r, 'e-unapproved')).toBe(0)
    expect(choresOf(r, 'a')).toEqual([])
    expectDrained(r)
  })

  /**
   * `running` covered a phase from its first turn to its PR, and `integrate`
   * — a merge and a suite with no agent — read as a frozen phase. Each state is
   * journalled as its first effect starts, with the attempt it belongs to.
   */
  it('journals each pipeline state as the node enters it', async () => {
    const r = rig(reviewedWorkflow(['review', 'deslop']), { outcomes: APPROVED })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    const steps = r.journal
      .events('run-1')
      .flatMap((event) => (event.type === 'node_step' ? [event.payload] : []))
    expect(steps.map((step) => step.state)).toEqual(['implement', 'gate', 'review', 'polish', 'verify', 'integrate'])
    expect(new Set(steps.map((step) => step.attempt))).toEqual(new Set([1]))
    expect(r.journal.nodeSteps('run-1').get('a')).toBe('integrate')
  })

  it('runs the polish chores only once the review approved, and gates what they leave', async () => {
    const r = rig(reviewedWorkflow(['review', 'deslop']), { outcomes: APPROVED })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    expect(orderOf(r, ['e-gate', 'e-review:review', 'e-chores:deslop', 'e-verify'])).toEqual([
      'e-gate',
      'e-review:review',
      'e-chores:deslop',
      'e-verify',
    ])
    // The implementer, the review and the polish pass: three turns.
    expect(r.adapter.spawned).toHaveLength(3)
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  it('neither polishes nor verifies a phase whose review did not approve', async () => {
    const r = rig(reviewedWorkflow(['review', 'deslop']), {
      outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
    })

    expect((await runAnsweringStop(r, 'a')).statuses).toEqual({ a: 'failed' })
    // A comment pass over code the review is about to send back is wasted.
    expect(countOf(r, 'e-chores')).toBe(0)
    expect(countOf(r, 'e-verify')).toBe(0)
    expect(r.adapter.spawned).toHaveLength(2)
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'failed', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  /**
   * The observed review: it started the tests in the background and ended its
   * turn on "waiting on the inner-loop tests". Read as a review that stated
   * nothing, the phase — gates green an hour before — was failed and
   * restarted from the implementer. The same session is asked for the verdict.
   */
  it('asks a review that stated no verdict for one, once, in the same session', async () => {
    const silent: EffectOutcome = { facts: { review: { verdict: 'fail', stated: false } } }
    const r = rig(reviewedWorkflow(), { outcomes: { ...APPROVED, 'e-review:review': [silent, verdict('pass')] } })

    expect((await r.scheduler.run()).statuses).toEqual({ a: 'done' })
    // The implementer, the review, and the review again in its own session.
    const [, , followUp] = r.adapter.spawned
    expect(r.adapter.spawned).toHaveLength(3)
    expect(followUp?.prompt).toBe(verdictFollowUp())
    expect(followUp?.resumeSessionId).toEqual(expect.any(String))
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'user_message', text: verdictFollowUp(), by: { role: 'monitor' } }),
    )
    expect(choresOf(r, 'a')).toEqual([{ chore: 'review', status: 'ran', duration_ms: expect.any(Number) }])
    expectDrained(r)
  })

  it('asks only once, and a review still silent is put to the operator as before', async () => {
    const silent: EffectOutcome = { facts: { review: { verdict: 'fail', stated: false } } }
    const r = rig(reviewedWorkflow(), { outcomes: { ...APPROVED, 'e-review:review': silent } })
    expect((await runAnsweringStop(r, 'a')).statuses).toEqual({ a: 'failed' })
    expect(r.adapter.spawned.filter((task) => task.prompt === verdictFollowUp())).toHaveLength(1)
    expectDrained(r)
  })

  it('does not ask a harness that cannot resume the session', async () => {
    const silent: EffectOutcome = { facts: { review: { verdict: 'fail', stated: false } } }
    const r = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-review:review': silent },
      capabilities: { resume: false },
    })
    expect((await runAnsweringStop(r, 'a')).statuses).toEqual({ a: 'failed' })
    expect(r.adapter.spawned.some((task) => task.prompt === verdictFollowUp())).toBe(false)
    expectDrained(r)
  })

  it('asks when the review does not approve: continue reviews again, stop fails the phase', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first unapproved review')
    const asked = r.journal.events('run-1').filter((event) => event.type === 'human_question')
    expect(asked.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        effect_id: 'e-unapproved',
        kind: 'choice',
        choices: ['continue', 'accept', 'stop'],
      }),
    ])

    r.scheduler.answer('a', { human: { answer: 'continue' } })
    // Waited on by review count rather than by status: answering does not move
    // the status synchronously, so `awaiting_human` would match the park the
    // node was just told to leave.
    await until(() => countOf(r, 'e-review:review') === 2, 'the second review')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second unapproved review')

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(countOf(r, 'e-unapproved')).toBe(2)
    expect(report.failures['a']).toContain('via "t-review-stop"')
    // An unapproved review is not a red gate: it costs no fix round.
    expect(countOf(r, 'e-fix')).toBe(0)
    // Both reviews continue the implementer's session, so the second picks the
    // argument up where the first left it.
    expect(sessionsOf(r, 'a').slice(1)).toEqual([
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
    ])
    expectDrained(r)
  })

  /**
   * Operators answered `stop` meaning "take it as it is", and it failed the
   * attempt, which under `--on-failure retry` starts the phase over. `accept`
   * is that answer: the review loop ends, the work stays, and the phase goes
   * on through polish, the gates and integration.
   */
  it('accepts an unapproved phase as it is: polish, verify and integrate, no failure', async () => {
    const r = rig(reviewedWorkflow(['review', 'deslop']), {
      outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the unapproved review')
    const asked = r.journal.events('run-1').filter((event) => event.type === 'human_question')
    const question = asked[0]?.payload as unknown as { choices: string[]; question: string }
    expect(question.choices).toEqual(['continue', 'accept', 'stop'])
    // Each choice says what it does — `stop` was read as "accept" for want of it.
    expect(question.question).toContain('accept')
    expect(question.question).toContain('starts the phase over')

    r.scheduler.answer('a', { human: { answer: 'accept' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(countOf(r, 'e-review:review')).toBe(1)
    expect(countOf(r, 'e-chores')).toBe(1)
    expect(countOf(r, 'e-verify')).toBe(1)
    expect(answersOf(r)).toEqual([{ effect_id: 'e-unapproved', answer: 'accept' }])
    expectDrained(r)
  })

  /**
   * `continue` once, then `stop`. A straight `stop` failed the phase, and the
   * unattended retry that followed re-drove it from `implement` on a cold
   * session — observed as twelve failed attempts in one run, each a review that
   * only needed another round.
   */
  it('answers the unapproved question with continue, then stop, when nobody is there', async () => {
    const r = rig(reviewedWorkflow(), {
      retryAfterMs: 60_000,
      outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the unapproved review')
    await r.advance(60_000)
    await until(() => countOf(r, 'e-review:review') === 2, 'the second review round')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second unapproved review')
    await r.advance(60_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(countOf(r, 'e-review:review')).toBe(2)
    expect(answersOf(r)).toEqual([
      { effect_id: 'e-unapproved', answer: 'continue', unattended: true },
      { effect_id: 'e-unapproved', answer: 'stop', unattended: true },
    ])
  })

  /**
   * `on_failure: continue` is every chore's default, and on a review it would
   * merge a phase nobody approved. A review turn that broke is a review that
   * did not approve, so it goes to the operator like any other.
   */
  it('reads a review turn that broke as unapproved, rather than failing the phase', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: APPROVED,
      // The implementer, then the review — refused twice, because a turn that
      // carried a resume token gets §15.4's one cold retry before it is
      // allowed to be a failure.
      spawns: ['ok', 'fatal', 'fatal'],
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the unapproved review')
    expect(r.journal.pendingQuestion('run-1', 'a')?.question.choices).toEqual(['continue', 'accept', 'stop'])

    r.scheduler.answer('a', { human: { answer: 'continue' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'failed', duration_ms: expect.any(Number) },
      { chore: 'review', status: 'ran', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  /**
   * A review the harness had no capacity for is never skipped — that merges a
   * phase nobody reviewed — and no longer re-drives the finished phase either:
   * it waits in place and runs when the harness answers.
   */
  it('waits in place for a review the harness had no capacity for, re-running nothing', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: APPROVED,
      spawns: ['ok', 'rate_limit'],
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the refusal')
    await r.advance(5_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(countOf(r, 'e-implement')).toBe(1)
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'ran', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  it('grants the budget again on continue, and fails the phase on stop', async () => {
    const r = rig(standardWorkflow([node('a', [], { gates: ['unit'], max_fix_rounds: 1 })]), {
      outcomes: { 'e-gate': exited(2) },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first exhaustion')
    expect(countOf(r, 'e-fix')).toBe(1)

    r.scheduler.answer('a', { human: { answer: 'continue' } })
    // Waited on by fixer count rather than by status, for the same reason as
    // the unapproved review above.
    await until(() => countOf(r, 'e-fix') === 2, 'the granted round')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second exhaustion')
    expect(countOf(r, 'e-grant')).toBe(1)

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    // Two fixers in all: the one the plan budgeted and the one `continue` bought.
    expect(countOf(r, 'e-fix')).toBe(2)
    expect(countOf(r, 'e-exhausted')).toBe(2)
    expect(report.failures['a']).toContain('via "t-stop"')
    expectDrained(r)
  })

  it('answers the exhausted question with continue, then stop, when nobody is there', async () => {
    const r = rig(standardWorkflow([node('a', [], { gates: ['unit'], max_fix_rounds: 1 })]), {
      retryAfterMs: 60_000,
      outcomes: { 'e-gate': exited(2) },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the exhaustion')
    await r.advance(60_000)
    await until(() => countOf(r, 'e-grant') === 1, 'the granted round')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second exhaustion')
    await r.advance(60_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(countOf(r, 'e-grant')).toBe(1)
    expect(answersOf(r)).toEqual([
      { effect_id: 'e-exhausted', answer: 'continue', unattended: true },
      { effect_id: 'e-exhausted', answer: 'stop', unattended: true },
    ])
  })
})

// ---------------------------------------------------------------------------
// Prompt composition, at the scheduler's seam
//
// `#spawn` used to hand every role `node.prompt_ref` as its whole prompt. It
// now composes one (`src/prompts`), selected by the effect's `prompt_template`,
// out of a brief resolved from the lane. Both halves of that are asserted here:
// what the agent is handed, and what happens when the reference resolves to
// nothing.
// ---------------------------------------------------------------------------

/** A plan in every lane slot — which is what makes a lane slot a checkout. */
function plant(r: Rig, body: string): void {
  for (const slot of ['run-1-lane-1', 'run-1-lane-2']) {
    mkdirSync(join(r.laneRoot, slot), { recursive: true })
    writeFileSync(join(r.laneRoot, slot, 'plan.md'), body)
  }
}

describe('prompt composition', () => {
  it('hands each role a composed prompt rather than the bare reference', async () => {
    const r = rig(reviewedWorkflow(), { outcomes: APPROVED })
    plant(r, '## a\n\nAdd the Folder model and its migration.\n')

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    const prompts = r.adapter.spawned.map((task) => task.prompt)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('You are implementing a')
    expect(prompts[0]).toContain('Add the Folder model and its migration.')
    // The review chore: the loop's rules, and the line its verdict is read from.
    expect(prompts[1]).toContain('This turn is the phase’s code review')
    expect(prompts[1]).toContain('VERDICT: pass')
    expect(prompts.every((prompt) => prompt !== 'plan.md#a')).toBe(true)
    expectDrained(r)
  })

  it('fails the node, naming it and the reference, when the brief resolves to nothing', async () => {
    const r = rig(standardWorkflow([node('a', [], { gates: ['unit'] })]))
    plant(r, '## some other phase\n\nBRIEF BODY\n')

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(report.failures['a']).toContain('node "a"')
    expect(report.failures['a']).toContain('plan.md#a')
    // Identifiers only: the file it did read never reaches the failure reason.
    expect(report.failures['a']).not.toContain('BRIEF BODY')
    expect(r.adapter.spawned).toEqual([])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 8: the four remaining operations of §9
//
// Each one needs a live `AgentSession`, so every test here holds one open
// mid-stream with `stall` and drives the operation against it. The session is
// `MockAdapter`'s own, so what it did is visible where a real one would be
// visible: in the node's transcript.
// ---------------------------------------------------------------------------

describe('§9 operations', () => {
  it('sends added context into the live session and journals it', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.addContext('a', 'the composite index is the fast one')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // The message reached the session: §15's rule is that it shows up in the
    // transcript of the run it steered.
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({
        type: 'user_message',
        text: 'the composite index is the fast one',
        // §7: the operator's, never the implementer's — even though the adapter
        // echoes it back on the implementer's own event stream, which is how it
        // reaches this file in the first place.
        by: { role: 'operator' },
      }),
    )
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'add_context', text: 'the composite index is the fast one', delivery: 'sent' },
    ])
    expectDrained(r)
  })

  it('labels the coordinator’s context as its own, to the agent and in the journal', async () => {
    // An implementer told "stop rerunning the suite" should know a colleague
    // said it, not the person who owns the run; the record says the same.
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.addContext('a', 'the database is on port 55432', 'coordinator')
    r.stall.release()
    await running

    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'user_message', text: 'From the run coordinator: the database is on port 55432' }),
    )
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'add_context', text: 'the database is on port 55432', delivery: 'sent', by: 'coordinator' },
    ])
    expectDrained(r)
  })

  it('queues added context for a harness that cannot inject, and delivers it on the resume', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), {
      stall: true,
      capabilities: { inject: false },
    })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    // No throw at the operator, even though `session.send` would reject here.
    await r.scheduler.addContext('a', 'prefer a migration over a backfill')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // It reaches the transcript even though the harness cannot inject: the
    // delivery moment differs (the next spawn, via `AgentTask.operatorText`),
    // but the record of what the operator said must not. That is what §7's
    // `user_message` variant exists for.
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({
        type: 'user_message',
        text: 'prefer a migration over a backfill',
      }),
    )
    // Delivered on the node's next resume, into the guard context every later
    // effect reads — including the one that composes the next agent turn.
    const next = r.calls.find((call) => call.effect === 'e-2')
    expect(next?.context.human?.['pending_context']).toBe('prefer a migration over a backfill')
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'add_context', text: 'prefer a migration over a backfill', delivery: 'queued' },
      { op: 'add_context', text: 'prefer a migration over a backfill', delivery: 'delivered' },
    ])
    expectDrained(r)
  })

  it('interrupts the live session on a redirect and carries the instruction into the resume', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.redirect('a', 'use the queue, not a cron')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // The interrupt reached the session: its first turn ended early and said so.
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'session_ended', result: 'interrupted' }),
    )
    const next = r.calls.find((call) => call.effect === 'e-2')
    expect(next?.context.human?.['pending_context']).toBe('use the queue, not a cron')
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'redirect', text: 'use the queue, not a cron', delivery: 'queued' },
      { op: 'redirect', text: 'use the queue, not a cron', delivery: 'delivered' },
    ])
    expectDrained(r)
  })

  it('pauses after the current turn, keeping the lane and giving the gate slot back', async () => {
    const workflow = makeWorkflow([node('a', [], { gates: ['unit'], pipeline: 'gate-work' })], {
      resources: {
        lane: { capacity: 2, kind: 'worktree' },
        'test-suite': { capacity: 1, kind: 'semaphore' },
      },
      gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
    })
    const r = rig(workflow, { stall: true })

    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    // The gate pool is held right now, and the pause has to give it back.
    expect(r.pools.held('test-suite')).toBe(1)

    await r.scheduler.pause('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    // §6 and §9.1: the lane stays — the human is being asked about the work in
    // it — and the expensive slot is freed at once.
    expect(r.pools.held('lane')).toBe(1)
    expect(r.pools.held('test-suite')).toBe(0)
    expect(r.journal.pendingQuestion('run-1', 'a')?.question.kind).toBe('confirm')
    expect(operationsOf(r, 'a')).toEqual([{ op: 'pause', delivery: 'sent' }])

    r.scheduler.answer('a', { human: { answer: 'resume' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.journal.pendingQuestion('run-1', 'a')).toBeUndefined()
    expectDrained(r)
  })

  it('resumes a paused node with `resume`, rather than an answer to a question nobody documented', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })

    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.pause('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    expect(r.scheduler.resume('a')).toBe('delivered')
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'pause', delivery: 'sent' },
      { op: 'resume', delivery: 'delivered' },
    ])
    expect(r.scheduler.resume('a')).toBe('ignored')
    expectDrained(r)
  })

  /**
   * The observed run: `node pause p5`, `node abort p5` a minute later, and a
   * `node retry p5` half an hour after that. The pause was still set on the
   * retry, which was then passed over in the integration queue until somebody
   * resumed a phase nobody remembered pausing.
   */
  it('drops a pause with the attempt it was asked of, so the retry is not paused', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true, onFailure: 'retry' })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.pause('a')
    await r.scheduler.abortNode('a')
    r.stall.release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    r.scheduler.retry('a')
    await until(
      () => r.scheduler.statuses['a'] === 'done' || r.scheduler.statuses['a'] === 'awaiting_human',
      'the retry to finish or park',
    )

    expect(r.scheduler.statuses['a']).toBe('done')
    expect(r.journal.pendingQuestion('run-1', 'a')).toBeUndefined()
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('aborts a node: kills the session, fails it, and blocks exactly its dependents', async () => {
    const workflow = makeWorkflow([node('a'), node('b', ['a']), node('c', ['b']), node('d')])
    const r = rig(workflow, { stall: true })

    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.abortNode('a')

    // Containment is immediate: the operator does not wait for the node's own
    // loop to unwind before seeing what the abort took with it.
    expect(r.scheduler.statuses['a']).toBe('failed')
    expect(r.scheduler.statuses['b']).toBe('blocked')
    expect(r.scheduler.statuses['c']).toBe('blocked')
    expect(r.scheduler.statuses['d']).not.toBe('blocked')

    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed', b: 'blocked', c: 'blocked', d: 'done' })
    expect(report.failures).toEqual({ a: 'aborted by the operator' })
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'session_ended', result: 'interrupted' }),
    )
    expect(operationsOf(r, 'a')).toEqual([{ op: 'abort', delivery: 'sent' }])
    expectDrained(r)
  })

  it('aborts a node that is parked on a question, without stranding its lane', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'gated' }), node('b', ['a'])])
    const r = rig(workflow)

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')
    expect(r.journal.pendingQuestion('run-1', 'a')).toBeDefined()

    await r.scheduler.abortNode('a')
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed', b: 'blocked' })
    // The pause ended without being answered, so nothing is still pending on it.
    expect(r.journal.pendingQuestion('run-1', 'a')).toBeUndefined()
    expectDrained(r)
  })

  it('records every operation on a node that is not running, and throws at none of them', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'explode' }), node('b', ['a'])])
    const r = rig(workflow)
    const report = await r.scheduler.run()
    expect(report.statuses).toEqual({ a: 'failed', b: 'blocked' })

    // Every verb, against a failed node and against a blocked one. An operator
    // clicking a button on a node that settled a second ago gets a recorded
    // no-op, never a rejected promise nobody is waiting on.
    await expect(
      Promise.all([
        r.scheduler.addContext('a', 'too late'),
        r.scheduler.redirect('a', 'too late'),
        r.scheduler.pause('a'),
        r.scheduler.abortNode('a'),
        r.scheduler.addContext('b', 'too late'),
        r.scheduler.redirect('b', 'too late'),
        r.scheduler.pause('b'),
        r.scheduler.abortNode('b'),
      ]),
    ).resolves.toHaveLength(8)

    expect(r.scheduler.statuses).toEqual({ a: 'failed', b: 'blocked' })
    for (const nodeId of ['a', 'b']) {
      expect(operationsOf(r, nodeId)).toEqual([
        { op: 'add_context', text: 'too late', delivery: 'ignored' },
        { op: 'redirect', text: 'too late', delivery: 'ignored' },
        { op: 'pause', delivery: 'ignored' },
        { op: 'abort', delivery: 'ignored' },
      ])
    }
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// Taking a phase over: interrupt, reassign, step, switch-harness
//
// Moving a phase to somebody else used to take abort, amend and retry, and the
// retry started the pipeline from the top: a phase in review went back to
// implementing. Each test here asserts the phase carried on where it was.
// ---------------------------------------------------------------------------

/** The journalled payloads of one event type, for one node or for the run. */
const eventsOf = (rig_: Rig, type: string, nodeId?: string): unknown[] =>
  rig_.journal
    .events('run-1')
    .filter(
      (event) => event.type === type && (nodeId === undefined || (event as { nodeId?: string }).nodeId === nodeId),
    )
    .map((event) => event.payload)

/** How many times an effect ran. */
const ranTimes = (rig_: Rig, effect: string): number => rig_.calls.filter((call) => call.effect === effect).length

describe('interrupt, reassign, step', () => {
  it('interrupts a running node now and holds it, keeping its lane, and runs the cut step again on resume', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    expect(await r.scheduler.interrupt('a')).toBe('sent')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to be held')

    // Held, not failed: the lane is still the phase's, and nothing but a
    // person releases it — not the coordinator.
    expect(r.pools.held('lane')).toBe(1)
    expect(r.journal.pendingQuestion('run-1', 'a')?.question.question).toBe('The operator interrupted this node. Resume it?')
    expect(() => r.scheduler.answer('a', { human: { answer: 'resume' } }, 'coordinator')).toThrow(CoordinatorForbidden)

    expect(r.scheduler.resume('a')).toBe('delivered')
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // The cut turn's state ran again; nothing after it ran twice.
    expect([ranTimes(r, 'e-1'), ranTimes(r, 'e-2'), ranTimes(r, 'e-3')]).toEqual([2, 1, 1])
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'interrupt', delivery: 'sent' },
      { op: 'resume', delivery: 'delivered' },
    ])
    expectDrained(r)
  })

  it('holds a node already parked on a question, as pause does', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'gated' })]), { retryAfterMs: 60_000 })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    expect(await r.scheduler.interrupt('a', 'operator', 'checking the migration by hand')).toBe('held')
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'interrupt', delivery: 'held', reason: 'checking the migration by hand' },
    ])
    r.scheduler.answer('a', { human: { answer: 'ship' } })
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('reassigns a running node to another harness: the step runs again there, fresh, with a handoff', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    expect(await r.scheduler.reassign('a', { harness: CODEX, model: 'gpt-5' }, { reason: 'claude account is out' })).toBe(
      'sent',
    )
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // No question in between: a reassignment is its own answer.
    expect(eventsOf(r, 'human_question', 'a')).toEqual([])
    // s1 again, then s2 and s3, all on the new harness and model.
    expect(r.adapter.spawned).toHaveLength(1)
    expect(r.codex?.spawned.map((task) => task.model)).toEqual(['gpt-5', 'gpt-5', 'gpt-5'])
    expect(r.codex?.spawned[0]?.operatorText).toContain('You are taking this phase over from claude-code (opus)')
    // Spent by the first turn it reached.
    expect(r.codex?.spawned[1]?.operatorText).toBeUndefined()
    expect(eventsOf(r, 'node_reassigned', 'a')).toEqual([
      {
        from: { harness: HARNESS, model: 'opus' },
        to: { harness: CODEX, model: 'gpt-5' },
        session: 'fresh',
        reason: 'claude account is out',
      },
    ])
    expect(operationsOf(r, 'a')).toEqual([
      { op: 'reassign', text: 'codex gpt-5', delivery: 'sent', reason: 'claude account is out' },
    ])
    expectDrained(r)
  })

  it('lets the turn finish under --after-turn, and changes who takes the next one', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    expect(await r.scheduler.reassign('a', { harness: CODEX, model: 'gpt-5' }, { when: 'after_turn' })).toBe('queued')
    r.stall.release()
    expect((await running).statuses).toEqual({ a: 'done' })

    expect(ranTimes(r, 'e-1')).toBe(1)
    expect(r.adapter.spawned).toHaveLength(1)
    expect(r.codex?.spawned).toHaveLength(2)
    expectDrained(r)
  })

  it('keeps the session when only the model changes', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.reassign('a', { model: 'sonnet' }, { when: 'after_turn' })
    r.stall.release()
    await running

    expect(r.adapter.spawned.map((task) => task.model)).toEqual(['opus', 'sonnet', 'sonnet'])
    expect(r.adapter.spawned[1]?.operatorText).toBeUndefined()
    expect(eventsOf(r, 'node_reassigned', 'a')).toEqual([
      { from: { harness: HARNESS, model: 'opus' }, to: { harness: HARNESS, model: 'sonnet' }, session: 'kept' },
    ])
    expectDrained(r)
  })

  it('reassigns a held node at once and releases it', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.interrupt('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to be held')

    expect(await r.scheduler.reassign('a', { harness: CODEX, model: 'gpt-5' })).toBe('delivered')
    expect((await running).statuses).toEqual({ a: 'done' })
    expect(ranTimes(r, 'e-1')).toBe(2)
    expect(r.codex?.spawned).toHaveLength(3)
    expectDrained(r)
  })

  it('takes an amendment of a held node: the new harness runs the cut step on resume', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'long' })])
    const r = rig(workflow, { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.interrupt('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to be held')

    const amended = await amendRun({
      journal: r.journal,
      runId: 'run-1',
      proposed: { ...workflow, nodes: [{ ...workflow.nodes[0], harness: CODEX, model: 'gpt-5' }] },
      runner: {
        statuses: () => r.scheduler.statuses,
        adopt: (next) => r.scheduler.adopt(next),
        vet: (next) => r.scheduler.vetAmendment(next),
      },
    })
    expect(amended.ok).toBe(true)
    expect(r.scheduler.resume('a')).toBe('delivered')
    expect((await running).statuses).toEqual({ a: 'done' })

    expect(ranTimes(r, 'e-1')).toBe(2)
    expect(r.codex?.spawned.map((task) => task.model)).toEqual(['gpt-5', 'gpt-5', 'gpt-5'])
    expect(eventsOf(r, 'node_reassigned', 'a')).toEqual([
      {
        from: { harness: HARNESS, model: 'opus' },
        to: { harness: CODEX, model: 'gpt-5' },
        session: 'fresh',
        cause: 'amendment',
      },
    ])
    expectDrained(r)
  })

  it('hands a phase to another crew member, who works in the worktree the phase is in', async () => {
    const workflow = makeWorkflow([node('a', [], { crew: 'a1', pipeline: 'long' }), node('b', ['a'], { crew: 'b1' })], {
      crew: { a1: { tier: 1, model: 'm1' }, b1: { tier: 1, model: 'm2', harness: CODEX } },
      maxSpareCrew: 0,
    })
    const r = rig(workflow, { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.interrupt('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to be held')

    await expect(r.scheduler.reassign('a', { crew: 'nobody' })).rejects.toThrow(ReassignRefused)
    expect(await r.scheduler.reassign('a', { crew: 'b1' })).toBe('delivered')
    // a1's desk holds the work, so a1 stays busy beside b1 until the phase lets it go.
    expect(r.scheduler.busyCrew()).toEqual(['a1', 'b1'])

    expect((await running).statuses).toEqual({ a: 'done', b: 'done' })
    expect(eventsOf(r, 'node_reassigned', 'a')).toEqual([
      {
        from: { member: 'a1', harness: HARNESS, model: 'm1' },
        to: { member: 'b1', harness: CODEX, model: 'm2' },
        session: 'fresh',
      },
    ])
    // The phase stayed on a1's desk.
    const lanes = eventsOf(r, 'node_assigned', 'a').flatMap((payload) => {
      const lane = (payload as { lane?: string }).lane
      return lane === undefined ? [] : [lane]
    })
    expect(new Set(lanes).size).toBe(1)
    expect(lanes[0]).toContain('a1')
    expectDrained(r)
  })

  it('refuses a crew member who is working on another phase', async () => {
    const workflow = makeWorkflow([node('a', [], { crew: 'a1' }), node('b', [], { crew: 'b1' })], {
      crew: { a1: { tier: 1, model: 'm1' }, b1: { tier: 1, model: 'm2' } },
    })
    const r = rig(workflow, { stall: true })
    const running = r.scheduler.run()
    await until(() => r.scheduler.busyCrew().length === 2 && r.stall.live(), 'both members to start')

    await expect(r.scheduler.reassign('a', { crew: 'b1' })).rejects.toThrow('working on another phase')
    r.stall.release()
    await running
    expectDrained(r)
  })

  it('steps a held node to a later state by hand, and the gates still decide', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.interrupt('a')
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to be held')

    await expect(r.scheduler.step('a', 'done')).rejects.toThrow(StepRefused)
    await expect(r.scheduler.step('a', 'nowhere')).rejects.toThrow(StepRefused)
    await expect(r.scheduler.step('a', 's3', 'coordinator', 'finished by hand')).rejects.toThrow(CoordinatorForbidden)
    expect(await r.scheduler.step('a', 's3', 'operator', 'finished by hand')).toBe('delivered')

    expect((await running).statuses).toEqual({ a: 'done' })
    expect([ranTimes(r, 'e-1'), ranTimes(r, 'e-2'), ranTimes(r, 'e-3')]).toEqual([1, 0, 1])
    expectDrained(r)
  })

  it('steps a running node: the turn is cut and the pipeline goes where it was sent', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    expect(await r.scheduler.step('a', 's3')).toBe('sent')
    r.stall.release()
    expect((await running).statuses).toEqual({ a: 'done' })
    expect([ranTimes(r, 'e-1'), ranTimes(r, 'e-2'), ranTimes(r, 'e-3')]).toEqual([1, 0, 1])
    expectDrained(r)
  })

  it('lets the coordinator lift its own interrupt, and not the operator’s', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' }), node('b', [], { pipeline: 'long' })]), {
      stall: true,
    })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), 'sessions to open')
    await r.scheduler.interrupt('a', 'coordinator', 'a is looping on the same test')
    await r.scheduler.interrupt('b', 'operator')
    r.stall.release()
    await until(
      () => r.scheduler.statuses['a'] === 'awaiting_human' && r.scheduler.statuses['b'] === 'awaiting_human',
      'both to be held',
    )

    expect(r.journal.pendingQuestion('run-1', 'a')?.question.question).toBe(
      'The run coordinator interrupted this node. Resume it?',
    )
    expect(() => r.scheduler.resume('b', 'coordinator')).toThrow(CoordinatorForbidden)
    expect(r.scheduler.resume('a', 'coordinator', 'fixed the fixture')).toBe('delivered')
    expect(r.scheduler.resume('b')).toBe('delivered')
    expect((await running).statuses).toEqual({ a: 'done', b: 'done' })
    expectDrained(r)
  })

  it('lets the coordinator answer a plan question only under --coordinator-authority full', async () => {
    for (const authority of ['standard', 'full'] as const) {
      const r = rig(makeWorkflow([node('a', [], { pipeline: 'gated' })]), { coordinatorAuthority: authority })
      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')
      const answer = (): void =>
        r.scheduler.answer('a', { human: { answer: 'ship' } }, 'coordinator', 'the gate log is clean')
      if (authority === 'standard') {
        expect(answer).toThrow(CoordinatorForbidden)
        r.scheduler.answer('a', { human: { answer: 'ship' } })
      } else {
        answer()
        expect(eventsOf(r, 'human_answered', 'a')).toContainEqual(
          expect.objectContaining({ by: 'coordinator', reason: 'the gate log is clean' }),
        )
      }
      expect((await running).statuses).toEqual({ a: 'done' })
    }
  })
})

describe('switch-harness and harness_fallbacks', () => {
  it('moves every phase on a harness to another, without a pause and resume', async () => {
    const workflow = makeWorkflow([
      node('a', [], { pipeline: 'long' }),
      node('b', [], { pipeline: 'long' }),
      node('c', ['a']),
    ])
    const r = rig(workflow, { stall: true, codex: {} })
    const running = r.scheduler.run()
    await until(() => r.stall.live() && r.scheduler.statuses['b'] === 'running', 'a and b to start')

    expect(await r.scheduler.switchHarness(HARNESS, CODEX, 'gpt-5', { reason: 'credits ran out' })).toEqual(['a', 'b'])
    r.stall.release()
    expect((await running).statuses).toEqual({ a: 'done', b: 'done', c: 'done' })

    // Only the turns that were live when it switched ran on the old harness;
    // c, which had not started, never touched it.
    expect(r.adapter.spawned.map((task) => task.nodeId).sort()).toEqual(['a', 'b'])
    expect(r.codex?.spawned.filter((task) => task.nodeId === 'c')).toHaveLength(1)
    expect(eventsOf(r, 'harness_switched')).toEqual([
      { from: HARNESS, to: CODEX, model: 'gpt-5', reason: 'credits ran out' },
    ])
    expect(eventsOf(r, 'node_reassigned')).toHaveLength(2)
    expectDrained(r)
  })

  it('falls back to another harness when the one it asked for is out of quota at the spawn', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'long' })], {
      harnessFallbacks: { [HARNESS]: { harness: CODEX, model: 'gpt-5' } },
    })
    const r = rig(workflow, { spawns: ['quota'], codex: {} })
    const report = await r.scheduler.run()

    // No wait for the window: the run moved on at once.
    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(0)
    expect(r.codex?.spawned).toHaveLength(3)
    expect(eventsOf(r, 'harness_switched')).toEqual([
      { from: HARNESS, to: CODEX, model: 'gpt-5', cause: 'harness_fallback', reason: 'claude-code is out of quota' },
    ])
    expect(statusesOf(r, 'a').at(-1)).toBe('done')
    expectDrained(r)
  })

  it('falls back mid-turn and runs the same step again on the fallback', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'long' })], {
      harnessFallbacks: { [HARNESS]: { harness: CODEX, model: 'gpt-5' } },
    })
    const r = rig(workflow, { midTurnRefusal: { kind: 'quota', reason: 'credits' }, codex: {} })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(1)
    // s1 again, then s2 and s3 — the attempt was not re-driven from the top.
    expect(r.codex?.spawned).toHaveLength(3)
    expect(eventsOf(r, 'node_reassigned', 'a')).toEqual([
      {
        from: { harness: HARNESS, model: 'opus' },
        to: { harness: CODEX, model: 'gpt-5' },
        session: 'fresh',
        cause: 'harness_fallback',
        reason: 'claude-code is out of quota',
      },
    ])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 8.1: §9's fifth operation — the offer the PTY channel resolves against
//
// The registry is the daemon's third security boundary: nothing is reachable
// by default, and a node becomes reachable only while it has a live session in
// its own lane. So the assertions here are as much about what is *not* offered
// — a settled node, a finished turn, a harness with no terminal — as about
// what is.
// ---------------------------------------------------------------------------

/** The id the live session actually announced, read back off the transcript. */
const sessionIdOf = (rig_: Rig, nodeId: string): string | undefined =>
  (
    rig_.journal
      .tailTranscript('run-1', nodeId, 100)
      .find((event) => (event as { type: string }).type === 'session_started') as
      | { sessionId: string }
      | undefined
  )?.sessionId

describe('§9 take over', () => {
  it('offers a live turn, with the session id of that turn and the lane it runs in', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    const target = r.takeovers.find('run-1', 'a')
    expect(target).toBeDefined()
    // The handoff token is this session's, not an id the registry invented.
    expect(target?.sessionId).toBe(sessionIdOf(r, 'a'))
    // And the terminal opens in the lane worktree this node was assigned,
    // never in the repository.
    const lane = r.journal.nodes('run-1').find((row) => row.node_id === 'a')?.lane
    expect(lane).toBeTruthy()
    expect(target?.cwd).toBe(join(r.laneRoot, lane as string))
    expect(target?.adapter.id).toBe(HARNESS)
    expect(target?.adapter.capabilities.pty).toBe(true)

    r.stall.release()
    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('withdraws the offer as each turn ends, and leaves none behind when the run does', async () => {
    let registry: PtyRegistry | null = null
    const offeredAtEndOfTurn: (string | undefined)[] = []
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), {
      // A spawn effect reaches the host executor only once its session's
      // stream has ended, so this samples the registry at exactly the moment
      // the turn it pointed at is over.
      tap: (call) => {
        if (call.verb === 'spawn_agent') {
          offeredAtEndOfTurn.push(registry?.find('run-1', 'a')?.sessionId)
        }
      },
    })
    registry = r.takeovers

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    // Three turns, and after each one there is nothing pointing at a stream
    // that has already ended.
    expect(offeredAtEndOfTurn).toEqual([undefined, undefined, undefined])
    expect(r.takeovers.find('run-1', 'a')).toBeUndefined()
    expectDrained(r)
  })

  it('withdraws the offer when the operator aborts the node', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    expect(r.takeovers.find('run-1', 'a')).toBeDefined()

    await r.scheduler.abortNode('a')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    await until(() => r.takeovers.find('run-1', 'a') === undefined, 'the offer to be withdrawn')
    expectDrained(r)
  })

  it('never offers a harness that has no terminal', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true, capabilities: { pty: false } })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    // The channel refuses `pty: false` too, but a target whose only possible
    // answer is a refusal has no business being reachable at all.
    expect(r.takeovers.find('run-1', 'a')).toBeUndefined()

    r.stall.release()
    await running
    expectDrained(r)
  })

  it('interrupts and parks on the takeover, then resumes headless from the same session id', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    const target = r.takeovers.find('run-1', 'a')
    const sessionId = target?.sessionId as string
    expect(sessionId).toBe(sessionIdOf(r, 'a'))

    // §9's first step. The headless turn is stopped before a terminal exists,
    // and the node parks rather than stepping on into the lane the operator is
    // about to be typing in.
    await target?.interrupt()
    r.stall.release()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'session_ended', result: 'interrupted' }),
    )
    expect(r.pools.held('lane')).toBe(1)

    // §9's last step, which the channel hangs off the terminal's exit.
    await target?.resume(sessionId)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // A resume, not a new session: the id the terminal held reached the task.
    expect(r.adapter.spawned[1]?.resumeSessionId).toBe(sessionId)
    // And it is spent once, not carried into every later turn.
    expect(r.adapter.spawned[2]?.resumeSessionId).toBeUndefined()
    expect(r.takeovers.find('run-1', 'a')).toBeUndefined()
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 9: §9.1's question, journalled with the pause
// ---------------------------------------------------------------------------

describe('the coordinator leaves a question to a person', () => {
  const asking = {
    states: [
      {
        id: 'gate',
        name: 'Gate',
        position: { x: 0, y: 0 },
        onEnter: [{ id: 'e-ask', definitionId: 'await_human', params: { question: 'Ship?', kind: 'confirm' } }],
      },
      { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
    ],
    transitions: [{ id: 't-done', from: 'gate', to: 'done', guard: 'human.answer == true' }],
    initialStateIds: ['gate'],
    finalStateIds: ['done'],
  }

  it('journals question_deferred for the open question and leaves the node parked', async () => {
    const r = rig(makeWorkflow([node('a')], { pipelines: { asking }, pipeline: 'asking' }))
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    expect(r.scheduler.deferQuestion('a', 'coordinator', 'the spec leaves it open')).toBe('delivered')
    expect(r.journal.events('run-1').find((event) => event.type === 'question_deferred')?.payload).toEqual({
      effect_id: 'e-ask',
      by: 'coordinator',
      reason: 'the spec leaves it open',
    })
    // Still parked: only an answer moves it.
    expect(r.journal.pendingQuestion('run-1', 'a')?.effectId).toBe('e-ask')
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')

    r.scheduler.answer('a', { human: { answer: true } })
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('ignores a defer for a node that is not parked on a question', async () => {
    const r = rig(makeWorkflow([node('a')]))
    await r.scheduler.run()
    expect(r.scheduler.deferQuestion('a', 'coordinator', 'nothing to defer')).toBe('ignored')
    expect(r.journal.events('run-1').some((event) => event.type === 'question_deferred')).toBe(false)
  })
})

describe('human gates journal their question', () => {
  it('journals the whole question shape from the effect params, and the answer', async () => {
    const asking = {
      states: [
        {
          id: 'gate',
          name: 'Gate',
          position: { x: 0, y: 0 },
          onEnter: [
            {
              id: 'e-ask',
              definitionId: 'await_human',
              params: {
                question: 'Two migrations landed. Ship the branch?',
                kind: 'choice',
                choices: ['ship', 'hold'],
                context: { diffRef: 'phase/a', gateLogRef: 'unit', transcriptCursor: 7 },
              },
            },
          ],
        },
        { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
      ],
      transitions: [{ id: 't-done', from: 'gate', to: 'done', guard: "human.answer == 'ship'" }],
      initialStateIds: ['gate'],
      finalStateIds: ['done'],
    }
    const r = rig(makeWorkflow([node('a')], { pipelines: { asking }, pipeline: 'asking' }))

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    expect(r.journal.pendingQuestion('run-1', 'a')).toMatchObject({
      effectId: 'e-ask',
      question: {
        question: 'Two migrations landed. Ship the branch?',
        kind: 'choice',
        choices: ['ship', 'hold'],
        context: { diffRef: 'phase/a', gateLogRef: 'unit', transcriptCursor: 7 },
      },
    })
    // Asked once. A second ask is a second notification, which §9.1 forbids.
    expect(
      r.journal.events('run-1').filter((event) => event.type === 'human_question'),
    ).toHaveLength(1)

    r.scheduler.answer('a', { human: { answer: 'ship' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(
      r.journal.events('run-1').find((event) => event.type === 'human_answered')?.payload,
    ).toEqual({ effect_id: 'e-ask', answer: 'ship' })
    expect(r.journal.pendingQuestions('run-1')).toEqual([])
    expectDrained(r)
  })

  it('falls back to the older one-line `reason` param as the question', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'gated' })]))
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    expect(r.journal.pendingQuestion('run-1', 'a')?.question).toEqual({
      question: 'gate-review',
      kind: 'confirm',
    })

    r.scheduler.answer('a', { human: { answer: 'ship' } })
    await running
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 9: session reuse (§15)
// ---------------------------------------------------------------------------

describe('session slots', () => {
  it('continues the slot’s session on the next turn', async () => {
    const workflow = makeWorkflow([node('a', [], { pipeline: 'reuse' })])
    const r = rig(workflow)
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    const [first, second] = r.adapter.spawned
    // The first turn opens the session; nothing to continue yet.
    expect(first?.resumeSessionId).toBeUndefined()
    // The second continues it — the whole point of §15.
    expect(second?.resumeSessionId).toBe('claude-code-session-1')
    expectDrained(r)
  })

  it('journals what each turn decided, with the id it continued', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]))
    await r.scheduler.run()

    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
    ])
  })

  it('starts the next turn cold when the operator drops the session', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's first turn to open")

    expect(r.scheduler.freshSession('a')).toBe('queued')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    // The turn in flight was not cut short; the next one did not continue it.
    expect(r.adapter.spawned.map((task) => task.resumeSessionId)).toEqual([undefined, undefined])
    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'fresh', reason: 'operator_fresh' },
    ])
    expect(operationsOf(r, 'a')).toEqual([{ op: 'fresh', delivery: 'queued' }])
    expectDrained(r)
  })

  it('ignores a dropped session on a settled node: there is no next turn', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]))
    await r.scheduler.run()

    expect(r.scheduler.freshSession('a')).toBe('ignored')
    expect(operationsOf(r, 'a')).toEqual([{ op: 'fresh', delivery: 'ignored' }])
  })

  it('keeps a turn on another slot out of the implementer’s session', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'slots' })]))
    await r.scheduler.run()

    const [work, audit, rework] = r.adapter.spawned
    expect(work?.resumeSessionId).toBeUndefined()
    // A separate slot opens its own session rather than inheriting `main`'s.
    expect(audit?.resumeSessionId).toBeUndefined()
    // ...and the implementer picks its own session back up, not the audit's.
    expect(rework?.resumeSessionId).toBe('claude-code-session-1')
    expectDrained(r)
  })

  it('starts fresh on a harness that cannot resume, and says so', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), {
      capabilities: { resume: false },
    })
    await r.scheduler.run()

    expect(r.adapter.spawned.map((task) => task.resumeSessionId)).toEqual([undefined, undefined])
    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_resume_capability' },
      { slot: 'main', disposition: 'fresh', reason: 'no_resume_capability' },
    ])
    expectDrained(r)
  })

  it('starts fresh once the slot hits its turn ceiling', async () => {
    const workflow = WorkflowSchema.parse({
      ...makeWorkflow([node('a', [], { pipeline: 'reuse' })]),
      defaults: { harness: HARNESS, model: 'opus', pipeline: 'reuse', max_session_turns: 1 },
    })
    const r = rig(workflow)
    await r.scheduler.run()

    expect(r.adapter.spawned.map((task) => task.resumeSessionId)).toEqual([undefined, undefined])
    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'fresh', reason: 'turn_ceiling' },
    ])
    expectDrained(r)
  })

  /**
   * Turns are a guess at size; the harness says the size. A session past the
   * cap starts over with the whole brief, and so does one the harness
   * compacted, however small it is now.
   */
  it('starts fresh once the session’s context passes its cap, or the harness compacted it', async () => {
    const said = (extra: MockScript['events'][number]): MockScript => ({
      events: [{ type: 'assistant_text', text: 'done' }, extra],
      result: 'ok',
    })
    const capped = WorkflowSchema.parse({
      ...makeWorkflow([node('a', [], { pipeline: 'reuse' })]),
      defaults: { harness: HARNESS, model: 'opus', pipeline: 'reuse', max_session_context_tokens: 100_000 },
    })

    const big = rig(capped, { scripts: [said({ type: 'usage', input: 1, output: 1, context: 100_000 })] })
    await big.scheduler.run()
    expect((sessionsOf(big, 'a') as { reason?: string }[]).map((row) => row.reason)).toEqual(['no_prior_session', 'context_ceiling'])

    const small = rig(capped, { scripts: [said({ type: 'usage', input: 1, output: 1, context: 99_999 })] })
    await small.scheduler.run()
    expect(sessionsOf(small, 'a')[1]).toMatchObject({ disposition: 'reused' })

    const compacted = rig(capped, { scripts: [said({ type: 'context_compacted', trigger: 'auto' })] })
    await compacted.scheduler.run()
    expect((sessionsOf(compacted, 'a') as { reason?: string }[]).map((row) => row.reason)).toEqual(['no_prior_session', 'compacted'])
  })

  it('forgets its sessions when a capacity refusal re-drives the node', async () => {
    // The lane usually comes back with the same *name* — the free list hands
    // back what was just released — and is then recycled, so the worktree the
    // sessions describe is gone while nothing about the name says so. Resuming
    // into it would give an agent a memory of files it wrote and a tree with
    // none of them.
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })], { lanes: 1 }), {
      // First turn admitted, then a refusal that unwinds the whole attempt.
      spawns: ['ok', 'rate_limit', 'ok', 'ok'],
    })
    const run = r.scheduler.run()
    // Both halves matter. `held === 0` is true before the node ever acquires,
    // so on its own it lets the clock advance past a backoff that has not been
    // set yet and the run then waits forever. One admitted spawn is what says
    // the attempt happened, and the refusal is the turn after it.
    await until(
      () => r.adapter.spawned.length === 1 && r.pools.held('lane') === 0,
      'the node to take a turn and then release its lane',
    )
    await r.advance(2_000)
    const report = await run

    expect(report.statuses).toEqual({ a: 'done' })
    // Attempt two starts from the initial state with an empty ledger, so its
    // first turn is cold — not a continuation of a session from attempt one.
    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-2' },
    ])
    expectDrained(r)
  })

  it('records nothing for a pipeline that named no slot', async () => {
    // The regression guard: every workflow written before §15 must behave
    // exactly as it did, which means a cold session every turn and a silent journal.
    const r = rig(makeWorkflow([node('a')]))
    await r.scheduler.run()

    expect(r.adapter.spawned.map((task) => task.resumeSessionId)).toEqual([undefined])
    expect(sessionsOf(r, 'a')).toEqual([])
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// Chores: the agent turns a phase runs beside its gates
// ---------------------------------------------------------------------------

/** Every chore outcome for a node, in order. */
const choresOf = (rig_: Rig, nodeId: string): unknown[] =>
  rig_.journal
    .events('run-1')
    .filter((event) => event.type === 'chore_result' && event.nodeId === nodeId)
    .map((event) => event.payload)

/** A one-node standard-phase run with a review, a polish and an `after_pr` chore. */
const prChoreRig = (prFacts: Readonly<Record<string, string | number | boolean>> | undefined) =>
  rig(
    standardWorkflow([node('a', [], { gates: ['unit'], chores: ['review', 'deslop', 'canvas'] })], {
      review: REVIEW_CHORE,
      deslop: DESLOP_CHORE,
      canvas: { prompt: 'Post a review canvas.', skill: 'pr-review-canvas', when: 'after_pr' },
    }),
    {
      outcomes: {
        ...APPROVED,
        ...(prFacts === undefined ? {} : { 'e-pr': { facts: { pr: prFacts } } }),
      },
    },
  )

describe('after_pr chores', () => {
  it('runs after the PR opens, not with the polish chores', async () => {
    const r = prChoreRig({ opened: true, url: 'https://github.com/acme/app/pull/7', number: 7 })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    // The polish pass runs only `deslop`; `canvas` waits for the PR.
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'canvas', status: 'ran', duration_ms: expect.any(Number) },
    ])
    const verbs = r.calls.map((call) => call.verb)
    expect(verbs.lastIndexOf('run_chore')).toBeGreaterThan(verbs.indexOf('open_pr'))
    // Implementer, review, deslop, canvas.
    expect(r.adapter.spawned).toHaveLength(4)
    expectDrained(r)
  })

  /**
   * Observed: a review canvas took up to four minutes a phase, on the critical
   * path of every one, and failed on most of them. What a dependent builds on
   * is merged and pushed before the canvas starts.
   */
  it('releases the dependents while they run, when none of them can fail the phase', async () => {
    const PR = { facts: { pr: { opened: true, url: 'https://github.com/acme/app/pull/7', number: 7 } } }
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const r: Rig = rig(
      standardWorkflow(
        [
          node('a', [], { gates: ['unit'], chores: ['canvas'] }),
          node('b', ['a'], { gates: ['unit'], chores: [] }),
        ],
        { canvas: { prompt: 'Post a review canvas.', skill: 'pr-review-canvas', when: 'after_pr' } },
      ),
      {
        outcomes: { ...APPROVED, 'e-pr': PR },
        tap: (call) => (call.nodeId === 'a' && call.effect === 'e-pr-chores' ? held : undefined),
      },
    )
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'done', 'b to finish while a decorates its PR')
    expect(r.scheduler.statuses['a']).toBe('running')
    release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expectDrained(r)
  })

  it('holds the dependents when an after_pr chore may fail the phase', async () => {
    const PR = { facts: { pr: { opened: true, url: 'https://github.com/acme/app/pull/7', number: 7 } } }
    const r = rig(
      standardWorkflow(
        [
          node('a', [], { gates: ['unit'], chores: ['canvas'] }),
          node('b', ['a'], { gates: ['unit'], chores: [] }),
        ],
        { canvas: { prompt: 'Post it.', when: 'after_pr', on_failure: 'fail' } },
      ),
      { outcomes: { ...APPROVED, 'e-pr': PR } },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    const statuses = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_status')
      .map((event) => `${event.nodeId}:${(event.payload as { status: string }).status}`)
    expect(statuses.indexOf('a:done')).toBeLessThan(statuses.indexOf('b:running'))
    expectDrained(r)
  })

  /** Observed: a canvas whose `pr-review prepare` failed twice was journalled `ran`. */
  it('records a canvas whose report said FAILURE as failed', async () => {
    const PR = { facts: { pr: { opened: true, url: 'https://github.com/acme/app/pull/7', number: 7 } } }
    const r = rig(
      standardWorkflow([node('a', [], { gates: ['unit'], chores: ['canvas'] })], {
        canvas: { prompt: 'Post a review canvas.', skill: 'pr-review-canvas', when: 'after_pr' },
      }),
      { outcomes: { ...APPROVED, 'e-pr': PR, 'e-pr-chores:canvas': { facts: { node: { report: 'failure' } } } } },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(choresOf(r, 'a')).toEqual([{ chore: 'canvas', status: 'failed', duration_ms: expect.any(Number) }])
    expectDrained(r)
  })

  it('is skipped, and the phase still done, when no PR opened', async () => {
    const r = prChoreRig({ opened: false })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'review', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'canvas', status: 'skipped', duration_ms: expect.any(Number) },
    ])
    expect(r.adapter.spawned).toHaveLength(3)
    expectDrained(r)
  })
})

/** A chore registry with the two shapes every test below draws from. */
const CHORE_SET = {
  deslop: { prompt: 'Rewrite the comments.' },
  changelog: { prompt: 'Add a CHANGELOG entry.' },
}

describe('chores', () => {
  it('runs the node’s chores in order, each one its own turn', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop', 'changelog'] })], {
        chores: CHORE_SET,
      }),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    // The implementer, then one turn per chore.
    expect(r.adapter.spawned).toHaveLength(3)
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
      { chore: 'changelog', status: 'ran', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  it('continues the implementer’s session rather than paying for a cold one', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop'] })], {
        chores: CHORE_SET,
      }),
    )
    await r.scheduler.run()

    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
    ])
    expectDrained(r)
  })

  it('attributes each turn to the chore that ran it', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop', 'changelog'] })], {
        chores: CHORE_SET,
      }),
    )
    await r.scheduler.run()

    // Two chores on one slot are one undifferentiated stretch without the id.
    const attributed = transcriptOf(r, 'a')
      .map((entry) => entry.by as { role: string; chore?: string } | undefined)
      .filter((by) => by?.role === 'chore')
      .map((by) => by?.chore)
    expect(new Set(attributed)).toEqual(new Set(['deslop', 'changelog']))
  })

  it('takes the run-wide default when the node names none', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores' })], {
        chores: CHORE_SET,
        defaultChores: ['deslop'],
      }),
    )
    await r.scheduler.run()

    expect(choresOf(r, 'a')).toEqual([
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
    ])
  })

  it('lets an empty list opt one phase out of the run-wide default', async () => {
    const r = rig(
      makeWorkflow(
        [node('a', [], { pipeline: 'chores', chores: [] }), node('b', [], { pipeline: 'chores' })],
        { chores: CHORE_SET, defaultChores: ['deslop'] },
      ),
    )
    await r.scheduler.run()

    expect(choresOf(r, 'a')).toEqual([])
    expect(choresOf(r, 'b')).toHaveLength(1)
  })

  it('runs nothing, and passes, when no chore is declared anywhere', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'chores' })]))
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(1)
    expect(choresOf(r, 'a')).toEqual([])
    expectDrained(r)
  })

  it('does not fail the phase when a chore turn fails', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop', 'changelog'] })], {
        chores: CHORE_SET,
      }),
      // The implementer, then the first chore — refused twice, because a turn
      // that carried a resume token gets §15.4's one cold retry before it is
      // allowed to be a failure. Then the second chore's turn.
      { spawns: ['ok', 'fatal', 'fatal', 'ok'] },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    // And the chore after the failed one still runs: one bad chore is not a
    // reason to skip the rest of them.
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'deslop', status: 'failed', duration_ms: expect.any(Number) },
      { chore: 'changelog', status: 'ran', duration_ms: expect.any(Number) },
    ])
    expectDrained(r)
  })

  it('records a chore whose report said FAILURE as failed, and leaves the phase done', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop', 'changelog'] })], {
        chores: CHORE_SET,
      }),
      { outcomes: { 'e-chores:deslop': { facts: { node: { report: 'failure' } } } } },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'deslop', status: 'failed', duration_ms: expect.any(Number) },
      { chore: 'changelog', status: 'ran', duration_ms: expect.any(Number) },
    ])
    // Every chore turn is asked for its report; nothing else is.
    const asked = r.calls.filter((call) => call.verb === 'spawn_agent').map((call) => call.params['report'])
    expect(asked).toEqual([undefined, true, true])
    expectDrained(r)
  })

  it('fails the phase when a chore that said to reports FAILURE', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['required'] })], {
        chores: { required: { prompt: 'Do the thing.', on_failure: 'fail' } },
      }),
      { outcomes: { 'e-chores:required': { facts: { node: { report: 'failure' } } } } },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expectDrained(r)
  })

  it('fails the phase when the chore that failed said to', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['required'] })], {
        chores: { required: { prompt: 'Do the thing.', on_failure: 'fail' } },
      }),
      { spawns: ['ok', 'fatal', 'fatal'] },
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expectDrained(r)
  })

  /**
   * One observed run skipped a deslop pass and a review canvas because the
   * plan's window had closed, and opened the PRs without them; the implement
   * turn in the same place waits. So the chore waits, in place, and runs.
   */
  it('waits for a chore the harness had no capacity for and runs it, re-driving nothing', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop'] })], {
        chores: CHORE_SET,
      }),
      { spawns: ['ok', 'rate_limit'] },
    )
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the refusal')
    // The lane is the phase's still: nothing was released to wait.
    expect(r.pools.held('lane')).toBe(1)
    await r.advance(5_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(choresOf(r, 'a')).toEqual([
      { chore: 'deslop', status: 'ran', duration_ms: expect.any(Number) },
    ])
    // The implementer once, then the chore once it was let in.
    expect(r.adapter.spawned).toHaveLength(2)
    expectDrained(r)
  })

  it('runs a chore at its own model rather than the phase’s', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { pipeline: 'chores', chores: ['deslop'] })], {
        chores: { deslop: { prompt: 'Rewrite the comments.', model: 'haiku' } },
      }),
    )
    await r.scheduler.run()

    expect(r.adapter.spawned.map((task) => task.model)).toEqual(['opus', 'haiku'])
  })
})

describe('the last fix round (§15.5)', () => {
  it('reuses the implementer’s session, then escalates the final round', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'fixes', max_fix_rounds: 2 })]))
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    const [implement, firstFix, lastFix] = r.adapter.spawned
    expect(implement?.resumeSessionId).toBeUndefined()
    // The agent that wrote the code fixes it: it knows why the code is that way.
    expect(firstFix?.resumeSessionId).toBe('claude-code-session-1')
    // And when that failed, the work goes to an agent that has not seen it —
    // the original assumptions are now the likeliest suspect.
    expect(lastFix?.resumeSessionId).toBeUndefined()

    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
      { slot: 'main', disposition: 'fresh', reason: 'final_fix_round' },
    ])
    expectDrained(r)
  })

  it('does not escalate a single-round budget', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'fixes', max_fix_rounds: 1 })]))
    await r.scheduler.run()

    const [, onlyFix] = r.adapter.spawned
    expect(onlyFix?.resumeSessionId).toBe('claude-code-session-1')
    expectDrained(r)
  })
})

describe('a session the vendor has forgotten (§15.4)', () => {
  it('retries once, cold, and the node still completes', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), {
      staleSessions: ['claude-code-session-1'],
    })
    const report = await r.scheduler.run()

    // Not a failure and not a capacity wait: the run finishes normally.
    expect(report.statuses).toEqual({ a: 'done' })
    // Two turns ran. The second was refused with the stale token and
    // immediately re-spawned without one.
    expect(r.adapter.spawned).toHaveLength(2)
    expect(r.adapter.spawned[1]?.resumeSessionId).toBeUndefined()
    expect(sessionsOf(r, 'a')).toEqual([
      { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' },
      { slot: 'main', disposition: 'fresh', reason: 'stale_session' },
    ])
    expectDrained(r)
  })

  it('retries cold when a resuming spawn comes back broken, whatever it was called', async () => {
    // The safety net, not the classification. The vendor wording each adapter
    // matches on was inferred rather than observed, and a pattern that misses
    // would otherwise turn a routine expired token into a failed node and a
    // blocked subtree. The second turn is the resuming one.
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), {
      spawns: ['ok', 'fatal', 'ok'],
    })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned[1]?.resumeSessionId).toBeUndefined()
    expectDrained(r)
  })

  it('lets a cold spawn fail immediately, because a retry would change nothing', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), { spawns: ['fatal'] })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    // One attempt. A broken harness must not be spawned against twice per turn.
    expect(r.adapter.spawned).toHaveLength(0)
    expectDrained(r)
  })

  it('does not park the harness, so other nodes are untouched', async () => {
    // The reason `stale_session` is not a `CapacityRefusalKind`: parking would
    // stall every other node behind one node's expired token.
    const r = rig(
      makeWorkflow(
        [node('a', [], { pipeline: 'reuse' }), node('b', [], { pipeline: 'reuse' })],
        { lanes: 2 },
      ),
      { staleSessions: ['claude-code-session-1', 'claude-code-session-2'] },
    )
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expectDrained(r)
  })
})

describe('a turn the agent never took part in', () => {
  /** Started and ended, with no text, no tool call and a zero usage row. */
  const EMPTY: MockScript = { events: [{ type: 'usage', input: 0, output: 0 }], result: 'ok' }

  it('re-runs a resumed turn that came back empty, cold and with the whole brief', async () => {
    // Observed: claude-code replays the notifications of work its last process
    // was killed under and closes the replay with a `result` before it reads
    // the prompt. Read as the end of the turn, a review stated no verdict and a
    // new phase's brief was never seen.
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), {
      scripts: [DEFAULT_SCRIPT, EMPTY, DEFAULT_SCRIPT],
    })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(3)
    expect(r.adapter.spawned[1]?.resumeSessionId).toBeDefined()
    expect(r.adapter.spawned[2]?.resumeSessionId).toBeUndefined()
    expect(sessionsOf(r, 'a').map((row) => (row as { reason?: string }).reason ?? 'reused')).toEqual([
      'no_prior_session',
      'reused',
      'empty_turn',
    ])
    expectDrained(r)
  })

  it('fails the turn when a cold one is empty too, rather than reading it as work', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'reuse' })]), {
      scripts: [DEFAULT_SCRIPT, EMPTY, EMPTY],
    })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(r.adapter.spawned).toHaveLength(3)
    expectDrained(r)
  })

  it('does not retry a cold turn that was empty, because a retry would change nothing', async () => {
    const r = rig(makeWorkflow([node('a')]), { scripts: [EMPTY, DEFAULT_SCRIPT] })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  /**
   * Observed right after a run moved its desks to codex: "ended the turn
   * without the agent doing anything" failed 20 attempts across 4 phases in
   * about two minutes, every automatic retry buying the same empty turn.
   */
  it('parks the phase on a question after two empty turns in a row, and backs off', async () => {
    const r = rig(makeWorkflow([node('a')]), {
      onFailure: 'retry',
      retries: 5,
      retryAfterMs: 60_000,
      scripts: [EMPTY, EMPTY, EMPTY, DEFAULT_SCRIPT],
    })

    const running = r.scheduler.run()
    // One empty turn is an attempt; the second is the harness. Four automatic
    // attempts were left, and none was spent on it.
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the question after the second empty turn')
    expect(r.adapter.spawned).toHaveLength(2)
    expect(errorsOf(r, 'a')).toEqual([
      'claude-code ended the turn without the agent doing anything',
      'claude-code ended 2 turns in a row without the agent doing anything — treated as a harness fault, ' +
        'so it is not retried automatically',
    ])
    const [question] = questionsOf(r, 'a')
    expect(question?.question).toContain('2 turns in a row without the agent doing anything')
    expect(question?.question).toContain('retry with a member on another harness')

    // The unattended retry still comes, one interval later.
    await r.advance(60_000)
    await until(() => r.adapter.spawned.length === 3, 'the unattended retry')
    await until(() => questionsOf(r, 'a').length === 2, 'the question again')

    // The next waits twice as long.
    await r.advance(60_000)
    expect(r.adapter.spawned).toHaveLength(3)
    await r.advance(60_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(answersOf(r)).toEqual([
      { effect_id: 'retry:a:1', answer: 'retry', unattended: true },
      { effect_id: 'retry:a:2', answer: 'retry', unattended: true },
    ])
    expectDrained(r)
  })

  it('keeps the automatic retry for an empty turn that is not one of two in a row', async () => {
    const r = rig(makeWorkflow([node('a')]), {
      onFailure: 'retry',
      retries: 1,
      scripts: [EMPTY, DEFAULT_SCRIPT],
    })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(2)
    expectDrained(r)
  })
})

// ---------------------------------------------------------------------------
// 9: staffing
// ---------------------------------------------------------------------------

describe('crew', () => {
  const CREW = {
    tier1: { tier: 1, model: 'cheap' },
    'tier2-1': { tier: 2, model: 'medium' },
    'tier2-2': { tier: 2, model: 'medium' },
    tier4: { tier: 4, model: 'dear' },
  } as const

  /** Every spawn's model, in the order the harness was asked for them. */
  const modelsOf = (r: Rig): string[] => r.adapter.spawned.map((task) => task.model)

  const crewEvents = (r: Rig): Record<string, unknown>[] =>
    r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_crew')
      .map((event) => event.payload as Record<string, unknown>)

  it('runs each node on its member’s model, not on defaults.model', async () => {
    const r = rig(
      makeWorkflow(
        [node('a', [], { crew: 'tier1' }), node('b', ['a'], { crew: 'tier4' })],
        { crew: { tier1: CREW.tier1, tier4: CREW.tier4 } },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.status).toBe('completed')
    expect(modelsOf(r)).toEqual(['cheap', 'dear'])
    expectDrained(r)
  })

  /**
   * Observed: a Tier 1 phase was rejected by its review 16 times over six
   * hours before the coordinator moved it with four amendments.
   */
  describe('after repeated review rejections', () => {
    const escalating = (limit: number, crew: Record<string, unknown>, desk = 'tier1'): Workflow => {
      // Every member has a phase of its own: a roster member assigned none is a
      // plan defect the amend path refuses.
      const nodes = [
        node('a', [], { gates: ['unit'], chores: ['review'], crew: desk }),
        ...Object.keys(crew)
          .filter((member) => member !== desk)
          .map((member) => node(`on-${member}`, ['a'], { gates: ['unit'], crew: member })),
      ]
      const workflow = makeWorkflow(nodes, {
        resources: { lane: { capacity: 2, kind: 'worktree' }, 'test-suite': { capacity: 1, kind: 'semaphore' } },
        gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
        chores: { review: REVIEW_CHORE },
        pipelines: { 'standard-phase': STANDARD_PHASE },
        pipeline: 'standard-phase',
        crew,
      })
      return WorkflowSchema.parse({
        ...workflow,
        defaults: { ...workflow.defaults, escalate_after_rejections: limit },
      })
    }
    const answerEach = async (r: Rig, answers: readonly string[]): Promise<void> => {
      for (const [index, answer] of answers.entries()) {
        await until(
          () => r.scheduler.statuses['a'] === 'awaiting_human' && questionsOf(r, 'a').length > index,
          `question ${index + 1}`,
        )
        r.scheduler.answer('a', { human: { answer } })
      }
    }

    it('moves the phase up a tier, as an amendment with its reason', async () => {
      const r = rig(escalating(2, { tier1: CREW.tier1, 'tier2-1': CREW['tier2-1'] }), {
        onFailure: 'retry',
        retries: 1,
        outcomes: { ...APPROVED, 'e-review:review': [verdict('fail'), verdict('fail'), verdict('pass')] },
      })

      const running = r.scheduler.run()
      // Rejected, continued, rejected again — the second is the limit — and
      // stopped, which the automatic retry picks up on the new desk.
      await answerEach(r, ['continue', 'stop'])
      const report = await running

      expect(report.statuses).toEqual({ a: 'done', 'on-tier2-1': 'done' })
      const amended = r.journal.events('run-1').filter((event) => event.type === 'workflow_amended')
      expect(amended.map((event) => event.payload)).toMatchObject([
        {
          amendment: 1,
          author: 'scheduler',
          targets: ['node:a'],
          reason: 'review did not approve 2 times on tier1; moved up to tier2-1',
          rule: {
            kind: 'review_rejections',
            node: 'a',
            from: 'tier1',
            to: 'tier2-1',
            from_tier: 1,
            to_tier: 2,
            rejections: 2,
          },
        },
      ])
      expect(r.journal.readWorkflow('run-1').nodes[0]?.crew).toBe('tier2-1')
      // The first attempt stayed on its desk; the retry took the new one.
      const members = crewEvents(r).map((event) => event['member'])
      expect(members[0]).toBe('tier1')
      expect(members.at(-2)).toBe('tier2-1')
      expect(r.adapter.spawned.filter((task) => task.nodeId === 'a').at(-1)?.model).toBe('medium')
      expectDrained(r)
    })

    it('leaves the phase where it is at the top tier, and when turned off', async () => {
      for (const [limit, crew] of [
        [1, { tier1: CREW.tier1 }],
        [0, { tier1: CREW.tier1, tier4: CREW.tier4 }],
      ] as const) {
        const r = rig(escalating(limit, crew), {
          outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
        })
        const report = await runAnsweringStop(r, 'a')

        expect(report.statuses['a']).toBe('failed')
        expect(r.journal.events('run-1').filter((event) => event.type === 'workflow_amended')).toEqual([])
      }
    })

    /** Tier 4 is the plan's to give: a rejected Tier 3 phase stays on Tier 3. */
    it('never moves a phase planned below Tier 4 into it', async () => {
      const r = rig(escalating(1, { tier3: { tier: 3, model: 'strong' }, tier4: CREW.tier4 }, 'tier3'), {
        outcomes: { ...APPROVED, 'e-review:review': verdict('fail') },
      })
      const report = await runAnsweringStop(r, 'a')

      expect(report.statuses['a']).toBe('failed')
      expect(r.journal.events('run-1').filter((event) => event.type === 'workflow_amended')).toEqual([])
      expect(r.adapter.spawned.filter((task) => task.nodeId === 'a').map((task) => task.model)).not.toContain(
        'dear',
      )
    })
  })

  it('leaves an unstaffed workflow on the model it always used', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'], { model: 'override' })]))
    await r.scheduler.run()

    expect(modelsOf(r)).toEqual(['opus', 'override'])
    expectDrained(r)
  })

  /**
   * The substitution, end to end. Two same-wave phases are both assigned to
   * `tier2-1`; `tier2-2` is free and equally qualified, so the wave still runs
   * two wide instead of serialising behind one member.
   */
  it('covers for a busy member with a free peer at the same tier', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier2-1' }), node('b', [], { crew: 'tier2-1' })], {
        lanes: 2,
        crew: { 'tier2-1': CREW['tier2-1'], 'tier2-2': CREW['tier2-2'] },
      }),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // Both ran, both on the tier the plan asked for, and exactly one of them
    // was somebody else's work.
    expect(modelsOf(r)).toEqual(['medium', 'medium'])
    const members = crewEvents(r)
    expect(members.map((event) => event['member']).sort()).toEqual(['tier2-1', 'tier2-2'])
    expect(members.filter((event) => event['substitute'] === true)).toHaveLength(1)
    expect(members.find((event) => event['substitute'] === true)?.['instead_of']).toBe('tier2-1')
    expectDrained(r)
  })

  describe('a spare taken on (`max_spare_crew`)', () => {
    /** The worktrees the host was asked to add, in order. */
    const lanesAdded = (): { added: string[]; addLane: (name: string) => Promise<void> } => {
      const added: string[] = []
      return {
        added,
        addLane: async (name) => {
          added.push(name)
        },
      }
    }

    it('takes on a member in the busy one’s image, with a desk of its own, instead of waiting', async () => {
      const host = lanesAdded()
      const r = rig(
        makeWorkflow([node('a', [], { crew: 'tier2-1' }), node('b', [], { crew: 'tier2-1' })], {
          lanes: 1,
          crew: { 'tier2-1': CREW['tier2-1'] },
        }),
        { addLane: host.addLane },
      )
      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done', b: 'done' })
      expect(host.added).toEqual(['run-1-crew-2-tier2-1-spare-1'])
      // Its desk came with a slot to put it in.
      expect(r.pools.capacity('lane')).toBe(2)
      expect(modelsOf(r)).toEqual(['medium', 'medium'])
      expect(crewEvents(r)).toContainEqual({
        member: 'tier2-1-spare-1',
        tier: 2,
        substitute: true,
        instead_of: 'tier2-1',
        planned_tier: 2,
        reason: 'spare_crew',
      })
      expectDrained(r)
    })

    /**
     * The rule the spare exists for. `tier2-2` is free and qualified, and a
     * phase still to come is planned for them: borrowing them would move the
     * wait onto that phase.
     */
    it('does not borrow a member a pending phase is planned for', async () => {
      const host = lanesAdded()
      const r = rig(
        makeWorkflow(
          [
            node('a', [], { crew: 'tier2-1' }),
            node('b', [], { crew: 'tier2-1' }),
            node('c', ['a'], { crew: 'tier2-2' }),
          ],
          { lanes: 2, crew: { 'tier2-1': CREW['tier2-1'], 'tier2-2': CREW['tier2-2'] } },
        ),
        { addLane: host.addLane },
      )
      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
      expect(host.added).toHaveLength(1)
      const covering = crewEvents(r).filter((event) => event['substitute'] === true)
      expect(covering.map((event) => [event['member'], event['reason']])).toEqual([['tier2-1-spare-1', 'spare_crew']])
      expectDrained(r)
    })

    it('still borrows a free member nobody else is planned for, and adds no desk', async () => {
      const host = lanesAdded()
      const r = rig(
        makeWorkflow([node('a', [], { crew: 'tier2-1' }), node('b', [], { crew: 'tier2-1' })], {
          lanes: 2,
          crew: { 'tier2-1': CREW['tier2-1'], 'tier2-2': CREW['tier2-2'] },
        }),
        { addLane: host.addLane },
      )
      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done', b: 'done' })
      expect(host.added).toEqual([])
      expect(crewEvents(r).map((event) => event['member']).sort()).toEqual(['tier2-1', 'tier2-2'])
      expectDrained(r)
    })

    it('waits as before when the budget is zero', async () => {
      const host = lanesAdded()
      const r = rig(
        makeWorkflow([node('a', [], { crew: 'tier2-1' }), node('b', [], { crew: 'tier2-1' })], {
          lanes: 2,
          crew: { 'tier2-1': CREW['tier2-1'] },
          maxSpareCrew: 0,
        }),
        { addLane: host.addLane },
      )
      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done', b: 'done' })
      expect(host.added).toEqual([])
      expect(crewEvents(r).every((event) => event['member'] === 'tier2-1')).toBe(true)
      expectDrained(r)
    })

    it('falls back to waiting, and takes nobody else on, when a desk cannot be provisioned', async () => {
      const tried: string[] = []
      const r = rig(
        makeWorkflow(
          [
            node('a', [], { crew: 'tier2-1' }),
            node('b', [], { crew: 'tier2-1' }),
            // Ready the moment `a` frees the member, so it and `b` contend for
            // them after the failed provisioning — and nobody tries again.
            node('c', ['a'], { crew: 'tier2-1' }),
          ],
          { lanes: 3, crew: { 'tier2-1': CREW['tier2-1'] } },
        ),
        {
          addLane: async (name) => {
            tried.push(name)
            throw new Error('no space left on device')
          },
        },
      )
      const report = await r.scheduler.run()

      expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
      expect(tried).toHaveLength(1)
      expect(crewEvents(r).every((event) => event['member'] === 'tier2-1')).toBe(true)
      expectDrained(r)
    })
  })

  /**
   * The floor, end to end, and the one case where staffing costs throughput:
   * two lanes, a free Tier 1 member, a ready phase — and it waits anyway,
   * because the phase is Tier 2 work.
   */
  it('leaves a lane idle rather than run a phase below its tier', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier2-1' }),
          node('b', [], { crew: 'tier2-1' }),
          node('c', [], { crew: 'tier1' }),
        ],
        { lanes: 3, crew: { tier1: CREW.tier1, 'tier2-1': CREW['tier2-1'] } },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    // Three phases, two members, and nothing ran on a tier it was not entitled
    // to: the Tier 1 model appears exactly once.
    expect(modelsOf(r).filter((model) => model === 'cheap')).toHaveLength(1)
    expect(modelsOf(r).filter((model) => model === 'medium')).toHaveLength(2)
    expect(crewEvents(r).some((event) => event['substitute'] === true)).toBe(false)
    expectDrained(r)
  })

  it('runs every turn of a phase at its member’s own desk', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier2-1', pipeline: 'reuse' })], {
        crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 },
      }),
    )
    await r.scheduler.run()

    const cwds = new Set(r.adapter.spawned.map((task) => task.cwd))
    expect(cwds.size).toBe(1)
    // Named for the member rather than numbered, so their session's paths hold.
    expect([...cwds][0]).toContain('tier2-1')
    expectDrained(r)
  })

  /**
   * The point of the whole thing. Two phases, one member, one session — so the
   * second phase does not pay to rediscover the repository the first one
   * already read.
   */
  it('keeps a member’s session across the phases it takes', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier4', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier4', pipeline: 'reuse' }),
        ],
        { crew: { tier4: CREW.tier4 }, lanes: 1 },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // Four turns, one session: cold once, and continued every turn after —
    // including across the phase boundary, which is the turn that used to be
    // cold for no reason but the lane's name.
    const resumed = r.adapter.spawned.map((task) => task.resumeSessionId)
    expect(resumed[0]).toBeUndefined()
    expect(resumed.slice(1).every((id) => id === resumed[1])).toBe(true)
    expect(sessionsOf(r, 'b')).toEqual([
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
      { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' },
    ])
    expectDrained(r)
  })

  /**
   * The ledgers are per member and do not leak between them.
   *
   * **The tiers here are load-bearing and were the other way round.** It used
   * to be a warm `tier2-1` followed by a `tier1` phase, which stopped testing
   * this the moment warmth became a staffing input: `tier2-1` clears a Tier 1
   * floor, so the second phase was promoted to `tier2-1` and legitimately
   * resumed — the assertion failed on the feature working, not on a leak. The
   * Tier 4 floor is the one thing a warm `tier2-1` cannot clear, so `b` is
   * still guaranteed to be staffed to a member who has never run, which is
   * what makes "cold" mean "did not inherit" rather than "was not promoted".
   */
  it('does not carry one member’s session into another member’s phase', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier2-1', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier4', pipeline: 'reuse' }),
        ],
        { crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 }, lanes: 2 },
      ),
    )
    await r.scheduler.run()

    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier2-1', 'tier4'])
    // `tier4` has never run: its first turn is cold, whatever `tier2-1` built up.
    expect(sessionsOf(r, 'b')[0]).toEqual({
      slot: 'main',
      disposition: 'fresh',
      reason: 'no_prior_session',
    })
    expectDrained(r)
  })

  /**
   * Warmth, end to end, and the whole point of computing it from `planSession`
   * rather than from "has this member run before".
   *
   * `a` is `tier3`'s; `b` is `tier2-1`'s and `tier2-1` is free. Today's rule
   * staffs `b` as written and opens a second session. The new one hands it to
   * `tier3` — dearer per token, and it resumes instead of cold-starting, which
   * is the trade. Both halves are asserted, because either alone would pass on
   * a bug: the promotion without the resume is the failure mode that costs on
   * both axes.
   */
  it('gives a phase to a warm higher-tier member rather than cold-start the member the plan named', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier3', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier2-1', pipeline: 'reuse' }),
        ],
        // Opted in: by default a warm session never moves a phase up a tier.
        { crew: { 'tier2-1': CREW['tier2-1'], tier3: { tier: 3, model: 'dear' } }, lanes: 2, substitution: 'any' },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // `medium` never appears: the Tier 2 phase ran on the Tier 3 model.
    expect(modelsOf(r)).toEqual(['dear', 'dear', 'dear', 'dear'])
    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier3', 'tier3'])
    // The reason token, which is the only thing that tells this apart from a
    // busy-peer cover afterwards — and `tier2-1` was never busy.
    expect(crewEvents(r)[1]).toMatchObject({
      member: 'tier3',
      substitute: true,
      instead_of: 'tier2-1',
      reason: 'warm_session',
    })
    // What was actually bought: `b`'s first turn continued rather than opened.
    expect(sessionsOf(r, 'b')[0]).toMatchObject({
      slot: 'main',
      disposition: 'reused',
      session_id: 'claude-code-session-1',
    })
    expectDrained(r)
  })

  /**
   * The other side of the user's rule: only when a session is already up.
   * `tier4` here has never run, so both members would open one and the dearer
   * model would buy nothing whatsoever. The plan's own level stands.
   */
  it('staffs a phase as written when the higher tier is cold, however idle they are', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier2-1', pipeline: 'reuse' })], {
        crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 },
        lanes: 2,
      }),
    )
    await r.scheduler.run()

    expect(modelsOf(r)).toEqual(['medium', 'medium'])
    expect(crewEvents(r)).toEqual([{ member: 'tier2-1', tier: 2, substitute: false }])
    expectDrained(r)
  })

  /**
   * The floor, against the new pressure. A Tier 1 member with a warm session is
   * the cheapest possible way to avoid a cold start, and a Tier 2 phase still
   * does not go to them. Warmth reorders who qualifies; it never widens the set.
   */
  it('will not promote a phase down to a warm lower-tier member', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier1', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier2-1', pipeline: 'reuse' }),
        ],
        { crew: { tier1: CREW.tier1, 'tier2-1': CREW['tier2-1'] }, lanes: 2 },
      ),
    )
    await r.scheduler.run()

    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier1', 'tier2-1'])
    expect(crewEvents(r)[1]).toMatchObject({ substitute: false })
    expectDrained(r)
  })

  /**
   * The refusals are the reason warmth is `planSession`'s answer and not a
   * `has-run-before` flag. `tier4`'s slot is at its ceiling, so its next
   * turn is cold whatever we do — and a promotion bought on that would pay the
   * Tier 4 rate *and* cold-start, which is strictly worse than changing
   * nothing. `turn_ceiling` stands in for its siblings here because it is the
   * one a test can reach without a second vendor.
   */
  it('does not count a member as warm when their next turn would be refused', async () => {
    const workflow = WorkflowSchema.parse({
      ...makeWorkflow(
        [
          node('a', [], { crew: 'tier4', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier2-1', pipeline: 'reuse' }),
        ],
        { crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 }, lanes: 2 },
      ),
      defaults: { harness: HARNESS, model: 'opus', pipeline: 'solo', max_session_turns: 1 },
    })
    const r = rig(workflow)
    await r.scheduler.run()

    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier4', 'tier2-1'])
    expect(crewEvents(r)[1]).toMatchObject({ member: 'tier2-1', substitute: false })
    expectDrained(r)
  })

  /** A harness that cannot resume makes nobody warm, so nothing is promoted. */
  it('promotes nothing on a harness that cannot continue a session', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier4', pipeline: 'reuse' }),
          node('b', ['a'], { crew: 'tier2-1', pipeline: 'reuse' }),
        ],
        { crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 }, lanes: 2 },
      ),
      { capabilities: { resume: false } },
    )
    await r.scheduler.run()

    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier4', 'tier2-1'])
    expectDrained(r)
  })

  /**
   * A member whose last phase failed is `prior_phase_failed` on their next
   * turn, so they are cold — and promoting a phase onto a poisoned session
   * would be buying the one context §15.2 deliberately throws away.
   */
  it('does not treat a poisoned member as warm', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier4', pipeline: 'explode' }),
          node('b', [], { crew: 'tier2-1', pipeline: 'reuse' }),
        ],
        { crew: { 'tier2-1': CREW['tier2-1'], tier4: CREW.tier4 }, lanes: 1 },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses['a']).toBe('failed')
    expect(crewEvents(r).find((event) => event['instead_of'] !== undefined)).toBeUndefined()
    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier4', 'tier2-1'])
    expectDrained(r)
  })

  /**
   * A failed phase's context is the context that failed. Carrying it forward
   * carries whatever wrong turn it took, and a wrong conclusion costs more to
   * inherit than a repository costs to re-read.
   */
  it('starts a member cold after their phase failed', async () => {
    const r = rig(
      makeWorkflow(
        [
          node('a', [], { crew: 'tier4', pipeline: 'explode' }),
          node('b', [], { crew: 'tier4', pipeline: 'reuse' }),
        ],
        { crew: { tier4: CREW.tier4 }, lanes: 1 },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses['a']).toBe('failed')
    expect(sessionsOf(r, 'b')[0]).toEqual({
      slot: 'main',
      disposition: 'fresh',
      reason: 'prior_phase_failed',
    })
    expectDrained(r)
  })

  it('gives the member back when a waiting node is aborted', async () => {
    // `b` cannot start: the roster has one Tier 4 member and `a` is holding
    // them. An abort has to reach it *while it waits*, and has to leave the
    // roster in a state where a third phase could still be staffed.
    const r = rig(
      makeWorkflow(
        [node('a', [], { crew: 'tier4' }), node('b', [], { crew: 'tier4' })],
        { lanes: 2, crew: { tier4: CREW.tier4 } },
      ),
      { stall: true },
    )

    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    expect(r.scheduler.busyCrew()).toEqual(['tier4'])

    await r.scheduler.abortNode('b')
    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'failed' })
    expectDrained(r)
  })

  it('gives the member back when the node settles, so the next one can have them', async () => {
    const r = rig(
      makeWorkflow(
        [node('a', [], { crew: 'tier4' }), node('b', ['a'], { crew: 'tier4' })],
        { lanes: 2, crew: { tier4: CREW.tier4 } },
      ),
    )
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(crewEvents(r).map((event) => event['member'])).toEqual(['tier4', 'tier4'])
    expectDrained(r)
  })
})

/**
 * Recovering from a failed phase without re-running the plan.
 *
 * A failure is usually environmental — a permission wall, a missing grant, a
 * gate that needed a service that was not up — and until now the only recovery
 * was to start the whole plan again, re-running every phase that had already
 * succeeded. These cover the operator being asked instead.
 *
 * `EXPLODE` is a pipeline that always fails, which is what makes the retries
 * observable: a node that recovered would prove the plumbing once, while one
 * that fails every time can be asked, answered, and asked again.
 */
/**
 * `fixRounds` was set to 0 when a node was created and never again. So a phase
 * that spent its whole budget on attempt 1 started attempt 2 already exhausted:
 * one review, one fix, and the exhaustion transition fired straight away.
 * Observed with `max_fix_rounds: 4` — the retry got a single round before the
 * operator was asked about it again, forty seconds standing in for four rounds
 * of work.
 */
describe('the fix budget on a second attempt', () => {
  const phase = () =>
    makeWorkflow([{ ...node('a'), max_fix_rounds: 2 }], { pipeline: 'fix-then-fail' })

  it('starts over rather than inheriting the count that ended attempt one', async () => {
    const r = rig(phase(), { onFailure: 'ask' })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
    // One implementer plus two fixers: the budget, spent.
    expect(r.adapter.spawned).toHaveLength(3)

    r.scheduler.answer('a', { human: { answer: 'retry' } })
    // Waited on by spawn count rather than by status: answering does not change
    // the status synchronously, so waiting for `awaiting_human` would match the
    // park the node was just told to leave. Three more spawns, not one — a node
    // that inherited the count would go from its implementer straight to the
    // exhaustion transition, and this wait would time out at four.
    await until(
      () => r.adapter.spawned.length >= 6,
      'the second attempt to spend a fresh budget',
    )
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second offer')

    expect(r.adapter.spawned).toHaveLength(6)

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })

  it('starts over on an automatic retry too', async () => {
    // Same reset, the other door into it — and the one the default policy uses,
    // so it is the one an operator hits without choosing to.
    const r = rig(phase(), { onFailure: 'retry', retries: 1 })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after the retry')

    expect(r.adapter.spawned).toHaveLength(6)

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })
})

describe('a failed phase the operator can retry', () => {
  const ROSTER = {
    tier1: { tier: 1, model: 'cheap' },
    tier4: { tier: 4, model: 'dear' },
  } as const

  /** Every spawn's model, in the order the harness was asked for them. */
  const modelsOf = (r: Rig): string[] => r.adapter.spawned.map((task) => task.model)

  /**
   * The production default, exercised here and nowhere else — the rig pins
   * `stop` so the failure tests stay about failures. Without this, the two
   * could drift apart with nothing to notice.
   */
  it('retries once and then asks, with no policy given', async () => {
    // `null` is the rig passing nothing, so this is production's own default.
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: null })

    const running = r.scheduler.run()
    // Two attempts, unprompted, and then it waits for a person.
    await until(() => r.adapter.spawned.length === 2, 'the automatic second attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after it')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    // The reason says how hard it tried, which no event otherwise records.
    expect(report.failures['a']).toContain('after 2 attempts')
    expectDrained(r)
  })

  /**
   * The gap a real run fell into: a phase failed three times in provisioning —
   * before any agent ran, so with no transcript and no gate log either — and
   * the journal held a status, a lane and a question offering a retry, with
   * nothing anywhere saying what went wrong. The reason was computed at the
   * failure site and then handed to `#fail`, which is reached only when
   * `#recover` declines to recover; under the default policy it does not.
   */
  it('journals why every attempt failed, including the ones it recovers from', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
      onFailure: 'retry',
      retries: 1,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')

    // Both attempts are on the record *before* the operator is asked anything —
    // which is the point: the question offers a retry, and answering it is the
    // only thing that used to be possible without knowing why.
    const errors = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_error')
    expect(errors.map((event) => (event.payload as { attempt: number }).attempt)).toEqual([1, 2])
    for (const event of errors) {
      expect((event.payload as { reason: string }).reason).toBeTruthy()
    }

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })

  /**
   * A pipeline that cannot progress said `"Error"` and nothing else.
   *
   * The interpreter composes an id-safe sentence for exactly this — which state,
   * and which trigger failed to match — and the scheduler threw it as a bare
   * `Error`. `failureReason` reports an unrecognised error by its *name*, so the
   * sentence was discarded at the one moment it was worth keeping. The same
   * shape as the non-zero git exit `GitCommandError` was added for.
   */
  it('journals which state a stuck pipeline could not leave', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'stuck' }), { onFailure: 'stop' })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    const reason = String(report.failures['a'])
    expect(reason).toContain('work')
    expect(reason).not.toBe('Error')

    const errors = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_error' && event.nodeId === 'a')
    expect(errors).toHaveLength(1)
    const journalled = String((errors[0]?.payload as { reason: string }).reason)
    // The state it could not leave, rather than the word "Error".
    expect(journalled).toContain('work')
    expect(journalled).not.toBe('Error')
    // §11: a state id, never the guard expression or anything it read.
    expect(journalled).not.toContain('verdict ==')
    expectDrained(r)
  })

  /**
   * The four hours this exists for.
   *
   * An observed fourteen-hour run spent 4h07m — 29% of its wall clock — parked
   * on "This phase failed. Try it again?" with nobody at the keyboard. The
   * answer, when it finally came, was `retry`, and it worked.
   */
  describe('an unanswered failure question', () => {
    it('answers itself after the interval, and says so on the record', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 900_000,
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
      // Nothing happens before the interval is up: the operator still owns the
      // decision for as long as they were given.
      await r.advance(899_000)
      expect(r.scheduler.statuses['a']).toBe('awaiting_human')

      await r.advance(2_000)
      await until(() => r.adapter.spawned.length === 2, 'the unattended second attempt')

      const answered = r.journal
        .events('run-1')
        .filter((event) => event.type === 'human_answered')
      expect(answered).toHaveLength(1)
      const payload = answered[0]?.payload as { answer: string; unattended?: true }
      expect(payload.answer).toBe('retry')
      // The flag that separates "a human said try again" from "nobody was here":
      // a post-mortem without it reports a decision that was never made.
      expect(payload.unattended).toBe(true)

      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    it('does not answer for a node the operator paused while it was parked', async () => {
      // An operator paused a phase parked on its failure question, to keep its
      // unattended retry out of the integration worktree during a manual
      // repair. The pause was recorded as ignored and the timer fired anyway.
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer')
      expect(await r.scheduler.pause('a')).toBe('held')
      expect(r.journal.heldNodes('run-1')).toEqual(new Set(['a']))

      await r.advance(60_000 * 10)
      expect(r.adapter.spawned.length).toBe(1)
      expect(r.scheduler.statuses['a']).toBe('awaiting_human')

      // A person's answer releases it, and the hold with it.
      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expect(r.journal.heldNodes('run-1')).toEqual(new Set())
      expect(await r.scheduler.pause('a')).toBe('ignored')
      expectDrained(r)
    })

    /**
     * `node pause` had no undo: a held phase was released only by answering
     * its question by hand, and a paused one only by answering a synthesized
     * "Resume it?" nobody had documented. `resume` gives the timer back.
     */
    it('resumes a held node: the withheld timer answers it after all', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer')
      expect(await r.scheduler.pause('a')).toBe('held')
      await r.advance(60_000)
      expect(r.adapter.spawned.length).toBe(1)

      expect(r.scheduler.resume('a')).toBe('delivered')
      expect(r.journal.heldNodes('run-1')).toEqual(new Set())
      await r.advance(60_000)
      await until(() => r.adapter.spawned.length === 2, 'the unattended retry')

      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second failure')
      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    it('lets the coordinator answer what a timer could, attributed to it', async () => {
      // The coordinator stands in for `--retry-after`, never for a person: a
      // failure's retry/stop is exactly what it is woken to decide once it has
      // fixed what made the phase fail.
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'retry', retries: 0 })
      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer')

      r.scheduler.answer('a', { human: { answer: 'stop' } }, 'coordinator')
      await running
      const answered = r.journal.events('run-1').filter((event) => event.type === 'human_answered')
      expect(answered.map((event) => event.payload)).toEqual([expect.objectContaining({ answer: 'stop', by: 'coordinator' })])
      expectDrained(r)
    })

    it('refuses the coordinator an answer the operator is holding', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })
      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer')
      await r.scheduler.pause('a')

      expect(() => r.scheduler.answer('a', { human: { answer: 'retry' } }, 'coordinator')).toThrow(CoordinatorForbidden)
      expect(r.scheduler.statuses['a']).toBe('awaiting_human')

      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    it('keeps going rather than stalling at a cap', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      // Three unattended retries off one `retries: 0` budget. A version bounded
      // by that budget would stall after the first and idle for the rest of the
      // night, which is the failure this is for. Each attempt here fails
      // instantly, so the wait doubles — slower, never stopped.
      for (let attempt = 2; attempt <= 4; attempt += 1) {
        await until(() => r.scheduler.statuses['a'] === 'awaiting_human', `offer ${attempt}`)
        await r.advance(60_000 * 2 ** (attempt - 2) + 1_000)
        await until(() => r.adapter.spawned.length === attempt, `attempt ${attempt}`)
      }

      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    /**
     * The ten retries this exists for: a phase whose attempts died within
     * seconds, re-tried on a flat fifteen-minute timer for two and a half
     * hours. The timer was the only thing pacing it.
     */
    it('doubles its wait while attempts fail faster than it, up to eight times', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      const waits = [60_000, 120_000, 240_000, 480_000, 480_000]
      for (const [index, wait] of waits.entries()) {
        const attempt = index + 2
        await until(() => r.scheduler.statuses['a'] === 'awaiting_human', `offer ${attempt}`)
        // Not a moment early: the operator still owns the question until then.
        await r.advance(wait - 1_000)
        expect(r.adapter.spawned.length).toBe(attempt - 1)
        await r.advance(2_000)
        await until(() => r.adapter.spawned.length === attempt, `attempt ${attempt}`)
      }

      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    it('goes back to the interval once an attempt runs at least that long', async () => {
      let slow = false
      const r: Rig = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
        // The attempt's own work is where its time goes: moving the clock
        // inside the spawn is an attempt that took that long.
        tap: () => {
          if (slow) void r.advance(90_000)
        },
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer 2')
      await r.advance(61_000)
      await until(() => r.adapter.spawned.length === 2, 'attempt 2')
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer 3')
      // Two quick failures: this wait is doubled.
      await r.advance(61_000)
      expect(r.adapter.spawned.length).toBe(2)
      slow = true
      await r.advance(60_000)
      await until(() => r.adapter.spawned.length === 3, 'attempt 3, the slow one')
      slow = false
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'offer 4')
      // Attempt 3 ran longer than the interval, so the next wait is the interval.
      await r.advance(61_000)
      await until(() => r.adapter.spawned.length === 4, 'attempt 4')

      r.scheduler.answer('a', { human: { answer: 'stop' } })
      await running
      expectDrained(r)
    })

    it('does not fire once the operator has answered', async () => {
      const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
      r.scheduler.answer('a', { human: { answer: 'stop' } })
      const report = await running

      // A timer left armed would fire against a node that has settled, and
      // `answer` throws for a node that is not awaiting one.
      await r.advance(600_000)
      expect(report.statuses).toEqual({ a: 'failed' })
      expect(r.journal.events('run-1').filter((e) => e.type === 'human_answered')).toHaveLength(1)
      expectDrained(r)
    })

    /**
     * The line this must not cross. A plan-authored `await_human` is a question
     * the plan wanted a person to answer — "is this migration safe to deploy" —
     * and both it and the failure offer park through the same `#park`. A timer
     * there would be the orchestrator overruling the plan on the operator's
     * behalf, so a plan question is answered only when it names its own
     * `unattended_answer` (§16), and this one names none.
     */
    it('never answers a plan’s own await_human gate', async () => {
      const r = rig(makeWorkflow([node('a', [], { pipeline: 'gated' })]), {
        onFailure: 'retry',
        retries: 0,
        retryAfterMs: 60_000,
      })

      const running = r.scheduler.run()
      await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the plan’s own gate')

      await r.advance(3_600_000)
      // An hour later it is still waiting, because a person has to decide.
      expect(r.scheduler.statuses['a']).toBe('awaiting_human')
      expect(r.journal.events('run-1').filter((e) => e.type === 'human_answered')).toEqual([])

      r.scheduler.answer('a', { human: { answer: 'ship' } })
      await running
      expectDrained(r)
    })
  })

  it('spends its whole budget before asking', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
      onFailure: 'retry',
      retries: 3,
    })

    const running = r.scheduler.run()
    await until(() => r.adapter.spawned.length === 4, 'three retries after the first attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.failures['a']).toContain('after 4 attempts')
    expectDrained(r)
  })

  /** `ask` skips the automatic attempts: the operator wanted the question. */
  it('asks immediately when asked to', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'ask' })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')

    expect(r.adapter.spawned).toHaveLength(1)
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
  })

  /**
   * The operator pointing at a stopped phase, rather than answering a question
   * about one. It brings back the subtree the failure blocked, because a phase
   * that failed for an environmental reason held up work that was never broken.
   */
  it('runs a failed phase again when the operator asks, and unblocks what it held', async () => {
    // `c` is independent and parks, which is what keeps the run in flight while
    // the operator deals with `a`. That is not a contrivance — it is the only
    // situation a manual retry applies to, since a run whose nodes have all
    // settled has already returned.
    const r = rig(
      makeWorkflow([node('a'), node('b', ['a']), node('c')], { pipeline: 'explode', lanes: 3 }),
      { onFailure: 'ask' },
    )

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'a to park')
    await until(() => r.scheduler.statuses['c'] === 'awaiting_human', 'c to park')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await until(() => r.scheduler.statuses['a'] === 'failed', 'a to fail')
    expect(r.scheduler.statuses['b']).toBe('blocked')

    r.scheduler.retry('a')

    // Back in the ready set, and its dependent with it.
    expect(r.scheduler.statuses['b']).toBe('pending')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'a to park again')

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    r.scheduler.answer('c', { human: { answer: 'stop' } })
    const report = await running

    // `a` was spawned twice: once on its own, once because the operator said so.
    expect(r.adapter.spawned.filter((task) => task.nodeId === 'a')).toHaveLength(2)
    expect(report.statuses['b']).toBe('blocked')
    expectDrained(r)
  })

  it('refuses to retry a phase that has not failed', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'stop' })
    expect(() => r.scheduler.retry('a')).toThrow(/not failed/)
    expect(() => r.scheduler.retry('nope')).toThrow(/unknown node/)
  })

  /**
   * A run that has ended has no loop left to dispatch into. Saying so is the
   * difference between an operator re-running the plan and one clicking a
   * button that does nothing.
   */
  it('refuses once the run has ended, because there is nothing left to dispatch', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'stop' })
    await r.scheduler.run()

    // The honest refusal. A button that silently did nothing here is worse than
    // one that says the plan has to be started again.
    expect(() => r.scheduler.retry('a')).toThrow(/run has ended/)
  })

  /**
   * The observed run: `node abort` on the only runnable phase, every other
   * pending phase depending on it, ended the run `failed` in the same turn —
   * and the `node retry` sent a moment later was refused as `run has ended`.
   */
  it('keeps a run whose last runnable phase was aborted alive, for the retry', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { stall: true, onFailure: 'retry' })
    let ended = false
    const running = r.scheduler.run().finally(() => {
      ended = true
    })
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.abortNode('a')
    r.stall.release()
    // Long enough for the loop to have ended the run, had it been going to.
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(ended).toBe(false)
    expect(r.scheduler.statuses).toEqual({ a: 'failed', b: 'blocked' })
    expect(r.journal.events('run-1').some((event) => event.type === 'run_ended')).toBe(false)

    r.scheduler.retry('a')
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(r.adapter.spawned.filter((task) => task.nodeId === 'a')).toHaveLength(2)
    expectDrained(r)
  })

  it('queues a retry sent while the aborted attempt is still unwinding', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { stall: true, onFailure: 'retry' })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.abortNode('a')
    // The killed turn is still draining: its body has not left yet.
    r.scheduler.retry('a')
    expect(r.scheduler.statuses['a']).toBe('failed')

    r.stall.release()
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // Exactly one more attempt: the old body never stepped on after the retry.
    expect(r.adapter.spawned.filter((task) => task.nodeId === 'a')).toHaveLength(2)
    expectDrained(r)
  })

  it('ends a run held for a retry as whatever halted it', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { stall: true, onFailure: 'retry' })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")
    await r.scheduler.abortNode('a')
    r.stall.release()
    await new Promise((resolve) => setTimeout(resolve, 20))

    await r.scheduler.halt('cancelled')
    const report = await running

    expect(report.halted).toBe('cancelled')
    const ended = r.journal.events('run-1').filter((event) => event.type === 'run_ended')
    expect(ended.map((event) => event.payload)).toEqual([{ status: 'cancelled' }])
    expect(() => r.scheduler.retry('a')).toThrow(/run has ended/)
    expectDrained(r)
  })

  /** `stop` is for CI, where waiting is worse than failing. */
  it('fails without asking when nobody said to ask', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }))

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(r.journal.pendingQuestion('run-1', 'a')).toBeUndefined()
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  it('parks the node on a question instead of failing it', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'ask' })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'node a to park')

    const question = r.journal.pendingQuestion('run-1', 'a')?.question
    expect(question?.kind).toBe('choice')
    expect(question?.choices).toEqual(['retry', 'stop'])
    // §6.1: everything is back before the wait. An operator at lunch must not
    // be holding a lane that another phase could be using.
    expect(r.pools.held('lane')).toBe(0)

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  it('runs the phase again when the operator asks it to', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'ask' })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first offer')
    r.scheduler.answer('a', { human: { answer: 'retry' } })

    // It fails again — `EXPLODE` always does — and asks again rather than
    // giving up on the strength of one answer.
    await until(() => r.adapter.spawned.length === 2, 'the second attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second offer')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'failed' })
    expectDrained(r)
  })

  /**
   * The attempt starts cold. The context that failed is what is being retried
   * away from, and the branch it built is gone — the worktree under it gets
   * recycled — so a resumed session would carry a memory of files it wrote and
   * a tree without them.
   */
  it('starts the retry cold rather than resuming the session that failed', async () => {
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), { onFailure: 'ask' })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first offer')
    r.scheduler.answer('a', { human: { answer: 'retry' } })
    await until(() => r.adapter.spawned.length === 2, 'the second attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second offer')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running

    expect(r.adapter.spawned.map((task) => task.resumeSessionId)).toEqual([undefined, undefined])
  })

  /**
   * The alternatives are members of the crew, not models. A staffed run has no
   * free-floating models in it — a phase is taken by a member, and the tier
   * floor that decides who may take it is the assigned member's own — so a
   * model is something the plan cannot express and nobody could be found to
   * hold.
   */
  it('offers the members who could take the phase, and honours the pick', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier1' })], {
        pipeline: 'explode',
        crew: { tier1: ROSTER.tier1, tier4: ROSTER.tier4 },
      }),
      { onFailure: 'ask' },
    )

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first offer')

    expect(r.journal.pendingQuestion('run-1', 'a')?.question.choices).toEqual([
      'retry',
      'retry with tier4',
      'stop',
    ])

    r.scheduler.answer('a', { human: { answer: 'retry with tier4' } })
    await until(() => r.adapter.spawned.length === 2, 'the second attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second offer')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running

    // `tier1` took the first attempt and `tier4` the second.
    expect(modelsOf(r)).toEqual(['cheap', 'dear'])
    expectDrained(r)
  })

  /**
   * The pick is a tier and a model, not a claim on a person. `tier4` is the
   * member the next phase is planned for: putting the retry on them would move
   * this phase's failure onto that one's schedule.
   */
  it('takes the retry on a spare in the pick’s image when the pick is planned for another phase', async () => {
    const added: string[] = []
    const r = rig(
      makeWorkflow(
        [node('a', [], { crew: 'tier1', pipeline: 'explode' }), node('b', ['a'], { crew: 'tier4' })],
        { crew: { tier1: ROSTER.tier1, tier4: ROSTER.tier4 } },
      ),
      {
        onFailure: 'ask',
        addLane: async (name) => {
          added.push(name)
        },
      },
    )

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first offer')
    r.scheduler.answer('a', { human: { answer: 'retry with tier4' } })
    await until(() => r.adapter.spawned.length === 2, 'the second attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the second offer')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running

    expect(modelsOf(r)).toEqual(['cheap', 'dear'])
    expect(added).toEqual(['run-1-crew-3-tier4-spare-1'])
    const second = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_crew' && event.nodeId === 'a')
      .map((event) => event.payload as Record<string, unknown>)[1]
    expect(second).toMatchObject({ member: 'tier4-spare-1', tier: 4, reason: 'spare_crew' })
    expectDrained(r)
  })

  /**
   * The member that actually ran is never offered as the alternative to itself.
   *
   * Both phases are assigned `tier1`, so one of them is covered by `tier3` —
   * and it is that substituted phase whose failure is offered here. The menu
   * used to exclude only the member the *plan* named, so it offered "retry with
   * tier3" to a phase `tier3` had just failed: an escalation that had already
   * happened, and a third of the menu doing nothing.
   */
  it('does not offer the member that just failed the phase', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier1' }), node('b', [], { crew: 'tier1' })], {
        pipeline: 'explode',
        lanes: 2,
        crew: { tier1: ROSTER.tier1, tier3: { tier: 3, model: 'dear' } },
      }),
      { onFailure: 'ask' },
    )

    const running = r.scheduler.run()
    await until(
      () => r.scheduler.statuses['a'] === 'awaiting_human' && r.scheduler.statuses['b'] === 'awaiting_human',
      'both offers',
    )

    // Whichever phase `tier3` covered: its menu names neither the member the
    // plan asked for nor the one that ran, so nothing is left to escalate to.
    const covered = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_crew')
      .find((event) => (event.payload as Record<string, unknown>)['substitute'] === true)
    expect(covered).toBeDefined()
    const substituted = String(covered?.nodeId)
    const offered = r.journal.pendingQuestion('run-1', substituted)?.question.choices ?? []
    expect(offered).not.toContain('retry with tier3')
    // And the phase that ran on the member the plan named still gets the
    // escalation, because there really is a higher tier that could take it.
    const other = substituted === 'a' ? 'b' : 'a'
    expect(r.journal.pendingQuestion('run-1', other)?.question.choices).toContain('retry with tier3')

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    r.scheduler.answer('b', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })

  /**
   * A member below the phase's tier is not offered. The floor is the whole
   * point of staffing a plan, and an operator answering a question is not a
   * reason to hand a phase to somebody the plan judged too low a tier for it.
   */
  it('never offers a member below the phase’s tier', async () => {
    const r = rig(
      makeWorkflow([node('a', [], { crew: 'tier4' })], {
        pipeline: 'explode',
        crew: { tier1: ROSTER.tier1, tier4: ROSTER.tier4 },
      }),
      { onFailure: 'ask' },
    )

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')

    expect(r.journal.pendingQuestion('run-1', 'a')?.question.choices).toEqual(['retry', 'stop'])

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
  })
})

// ---------------------------------------------------------------------------
// Halting a run: `pause` and `stop`
// ---------------------------------------------------------------------------

describe('halt', () => {
  const runEnded = (r: Rig): unknown[] =>
    r.journal
      .events('run-1')
      .filter((event) => event.type === 'run_ended')
      .map((event) => event.payload)

  it('pauses by draining: the step in flight finishes, and nothing new starts', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    // What the drain is waiting on, which the halt reports and logs.
    expect(r.scheduler.activity()).toEqual([{ node: 'a', doing: 'agent_turn', harness: HARNESS }])
    await r.scheduler.halt('paused')
    // Nothing was killed: the turn is still open until the agent finishes it.
    expect(r.stall.live()).toBe(true)
    r.stall.release()
    const report = await running

    // `solo` is one turn, so finishing it finishes the phase. `b` never starts.
    expect(report.statuses).toEqual({ a: 'done', b: 'pending' })
    expect(report.halted).toBe('paused')
    expect(runEnded(r)).toEqual([{ status: 'paused' }])
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  it('stops a longer pipeline at its next step and puts the node back to pending', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.halt('paused')
    r.stall.release()
    const report = await running

    // The first turn ran to its end; the second was never spawned.
    expect(r.adapter.spawned).toHaveLength(1)
    expect(report.statuses).toEqual({ a: 'pending' })
    expect(r.journal.nodes('run-1').find((row) => row.node_id === 'a')?.status).toBe('pending')
    expectDrained(r)
  })

  it('cancels by killing the live turn first', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' }), node('b', ['a'])]), {
      stall: true,
    })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.halt('cancelled')
    r.stall.release()
    const report = await running

    expect(report.halted).toBe('cancelled')
    expect(runEnded(r)).toEqual([{ status: 'cancelled' }])
    // The turn ended because it was killed, not because it finished.
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'session_ended', result: 'interrupted' }),
    )
    expect(r.adapter.spawned).toHaveLength(1)
    expectDrained(r)
  })

  it('wakes a node parked on a question, and drops the question with it', async () => {
    const workflow = makeWorkflow([node('a', [], { gates: ['unit'], pipeline: 'gated' })], {
      resources: {
        lane: { capacity: 2, kind: 'worktree' },
        'test-suite': { capacity: 1, kind: 'semaphore' },
      },
      gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
    })
    const r = rig(workflow)
    const running = r.scheduler.run()
    await flush()
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    expect(r.journal.pendingQuestions('run-1')).toHaveLength(1)

    await r.scheduler.halt('paused')
    const report = await running

    expect(report.halted).toBe('paused')
    expect(report.statuses).toEqual({ a: 'pending' })
    expect(r.journal.pendingQuestions('run-1')).toEqual([])
    expectDrained(r)
  })

  it('ends as what it was when the last node settles in the same turn', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.halt('paused')
    r.stall.release()
    const report = await running

    // Every node settled, so the pause found nothing left to pause.
    expect(report.halted).toBeUndefined()
    expect(runEnded(r)).toEqual([{ status: 'done' }])
  })

  it('upgrades a pause to a cancel, and never the other way round', async () => {
    const r = rig(makeWorkflow([node('a', [], { pipeline: 'long' })]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.halt('paused')
    await r.scheduler.halt('cancelled')
    await r.scheduler.halt('paused')
    r.stall.release()
    const report = await running

    expect(report.halted).toBe('cancelled')
    expect(runEnded(r)).toEqual([{ status: 'cancelled' }])
  })
})

// ---------------------------------------------------------------------------
// An agent stops to ask (`src/questions`)
// ---------------------------------------------------------------------------

describe('an agent that stops to ask', () => {
  const ASKING: MockScript = {
    events: [
      { type: 'tool_use', name: 'Read', input: { path: 'src/widget.ts' }, id: 'tool-1' },
      { type: 'tool_result', id: 'tool-1', ok: true, summary: '42 lines' },
      {
        type: 'assistant_text',
        text: [
          'I need a decision before going on.',
          '',
          '```yaml',
          'status: NEEDS_INPUT',
          'blocked_on: where invoices are stored',
          'done_so_far: parser committed',
          'questions:',
          '  - header: Storage',
          '    question: Keep invoices in the existing table?',
          '    multi_select: false',
          '    options:',
          '      - label: Existing table (Recommended)',
          '        description: No migration.',
          '      - label: New table',
          '        description: Adds a migration.',
          '```',
        ].join('\n'),
      },
    ],
    result: 'ok',
  }
  const DONE: MockScript = { events: [{ type: 'assistant_text', text: 'Status: SUCCESS' }], result: 'ok' }

  const questionsOf = (r: Rig) =>
    r.journal.events('run-1').filter((event) => event.type === 'human_question').map((event) => event.payload)
  const answersOf_ = (r: Rig) =>
    r.journal.events('run-1').filter((event) => event.type === 'human_answered').map((event) => event.payload)

  it('parks on the question, and resumes the same session with the answer', async () => {
    const r = rig(makeWorkflow([node('a')]), { scripts: [ASKING, DONE] })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the agent question')

    // The journal holds a fixed sentence and the effect id — never the agent's
    // words (§11). Those are in the transcript, under the same id.
    const [asked] = questionsOf(r)
    expect(asked).toEqual({
      question: 'The agent stopped to ask for a decision.',
      kind: 'agent',
      effect_id: 'agent-question:a:1',
    })
    const entry = transcriptOf(r, 'a').find((line) => line.type === 'agent_question') as
      | { effectId: string; questions: { header: string }[]; by?: { role: string } }
      | undefined
    expect(entry?.effectId).toBe('agent-question:a:1')
    expect(entry?.questions[0]?.header).toBe('Storage')
    expect(entry?.by?.role).toBe('implementer')
    // The effect that spawned the turn has not returned: the turn is not over.
    expect(r.calls.filter((call) => call.effect === 'e-work')).toHaveLength(0)

    r.scheduler.answer('a', { human: { answer: JSON.stringify([{ selected: [1] }]) } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(r.adapter.spawned).toHaveLength(2)
    const resumed = r.adapter.spawned[1]
    expect(resumed?.resumeSessionId).toBe(`${HARNESS}-session-1`)
    expect(resumed?.prompt).toContain('1. Storage — Keep invoices in the existing table?\n   Answer: New table')
    // The answer is in the record as the operator's, and in the journal as
    // indices plus their own words.
    const operator = transcriptOf(r, 'a').find((line) => line.type === 'user_message')
    expect(operator?.by?.role).toBe('operator')
    expect(answersOf_(r)).toEqual([
      { effect_id: 'agent-question:a:1', answer: '[{"selected":[1]}]' },
    ])
    expect(r.calls.filter((call) => call.effect === 'e-work')).toHaveLength(1)
    expectDrained(r)
  })

  /**
   * An observed run took the first option on a product question its spec left
   * open for the project lead, sixty seconds after it was asked. No timer
   * answers an agent: the question is the coordinator's or a person's.
   */
  it('is never answered by a timer, however long it waits under --retry-after', async () => {
    const r = rig(makeWorkflow([node('a')]), { scripts: [ASKING, DONE], retryAfterMs: 60_000 })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the agent question')

    await r.advance(24 * 60 * 60_000)
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    expect(answersOf_(r)).toEqual([])

    // The coordinator may answer it.
    r.scheduler.answer('a', { human: { answer: JSON.stringify([{ selected: [0] }]) } }, 'coordinator', 'the plan says so')
    expect((await running).statuses).toEqual({ a: 'done' })
    expect(answersOf_(r)).toEqual([
      expect.objectContaining({ effect_id: 'agent-question:a:1', by: 'coordinator' }),
    ])
  })

  it('does not park on a harness that cannot resume, since nothing could deliver the answer', async () => {
    const r = rig(makeWorkflow([node('a')]), { scripts: [ASKING], capabilities: { resume: false } })
    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    expect(questionsOf(r)).toEqual([])
    expect(r.adapter.spawned).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// A phase's decisions (`src/decisions`): kept where they are made, handed to
// every later prompt whichever session it reaches
// ---------------------------------------------------------------------------

describe('a phase’s decisions', () => {
  const ASKING: MockScript = {
    events: [
      {
        type: 'assistant_text',
        text: [
          'status: NEEDS_INPUT',
          'questions:',
          '  - header: Storage',
          '    question: Keep invoices in the existing table?',
          '    options:',
          '      - label: Existing table (Recommended)',
          '        description: No migration.',
          '      - label: New table',
          '        description: Adds a migration.',
        ].join('\n'),
      },
    ],
    result: 'ok',
  }
  const DONE: MockScript = { events: [{ type: 'assistant_text', text: 'Status: SUCCESS' }], result: 'ok' }
  /** A review turn's report, streamed in two pieces the way a harness may send it. */
  const REVIEWED: MockScript = {
    events: [
      { type: 'tool_use', name: 'Agent', input: { prompt: 'review' }, id: 'tool-r' },
      { type: 'tool_result', id: 'tool-r', ok: true, summary: 'one finding' },
      { type: 'assistant_text', text: 'Passes: 2.\nREJECTED: Add a null check to parse() — every caller vali' },
      { type: 'assistant_text', text: 'dates first (src/api.ts:12)\nVERDICT: pass' },
    ],
    result: 'ok',
  }

  const keptOf = (r: Rig): Decision[] => r.journal.decisions('run-1', 'a')

  it('keeps an answered question and hands it to the review, whose rejections it keeps too', async () => {
    const r = rig(reviewedWorkflow(), { outcomes: APPROVED, scripts: [ASKING, DONE, REVIEWED] })
    plant(r, '## a\n\nAdd invoices.\n')
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the agent question')
    r.scheduler.answer('a', { human: { answer: JSON.stringify([{ selected: [1] }]) } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(keptOf(r)).toEqual([
      {
        kind: 'answer',
        by: 'operator',
        text: 'Storage — Keep invoices in the existing table?\nAnswer: New table (Adds a migration.)',
        effect: 'agent-question:a:1',
      },
      {
        kind: 'rejected',
        by: 'review',
        text: 'Add a null check to parse() — every caller validates first (src/api.ts:12)',
      },
    ])
    // The review turn is the third spawn: the question's, the answer's, then it.
    const review = r.adapter.spawned[2]?.prompt ?? ''
    expect(review).toContain('## Decisions already made in this phase')
    expect(review).toContain(
      '- The operator answered: Storage — Keep invoices in the existing table?\n  Answer: New table (Adds a migration.)',
    )
    expect(review).toContain('## Findings that re-open a decision')
    expect(review).toContain('REJECTED: <the finding, in one sentence>')
    expectDrained(r)
  })

  it('marks an answer the coordinator gave as the coordinator’s', async () => {
    const r = rig(makeWorkflow([node('a')]), { scripts: [ASKING, DONE], retryAfterMs: 60_000 })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the agent question')
    r.scheduler.answer('a', { human: { answer: JSON.stringify([{ selected: [0] }]) } }, 'coordinator', 'settled by the plan')
    await running

    expect(keptOf(r)).toEqual([
      expect.objectContaining({ kind: 'answer', by: 'coordinator', text: expect.stringContaining('Existing table') }),
    ])
  })

  it('keeps the operator’s context, sent or queued, once', async () => {
    const r = rig(makeWorkflow([node('a')]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.addContext('a', 'use the composite index')
    await r.scheduler.addContext('a', 'use the  composite index')
    await r.scheduler.addContext('a', 'the database is on 55432', 'coordinator')
    r.stall.release()
    await running

    expect(keptOf(r)).toEqual([
      { kind: 'context', by: 'operator', text: 'use the composite index' },
      { kind: 'context', by: 'coordinator', text: 'the database is on 55432' },
    ])
  })

  it('rebuilds them from the journal on resume and renders them in the first prompt', async () => {
    const r = rig(reviewedWorkflow(), {
      outcomes: APPROVED,
      resumeFrom: { a: 'running' },
      decisions: {
        a: [
          { kind: 'context', by: 'operator', text: 'keep the v1 endpoint' },
          { kind: 'rejected', by: 'review', text: 'Validate twice — validated upstream' },
        ],
      },
    })
    plant(r, '## a\n\nAdd invoices.\n')

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'done' })
    const [implementer, review] = r.adapter.spawned.map((task) => task.prompt)
    expect(implementer).toContain('- The operator said: keep the v1 endpoint')
    expect(implementer).toContain('- A review finding rejected with counter-evidence: Validate twice — validated upstream')
    expect(review).toContain('- The operator said: keep the v1 endpoint')
  })

  it('keeps them across a retry, which starts everything else over', async () => {
    const composed = {
      ...EXPLODE,
      states: EXPLODE.states.map((state) =>
        state.id === 'work'
          ? { ...state, onEnter: [{ ...spawn('e-work', 'implementer'), params: { role: 'implementer', prompt_template: 'implementer' } }] }
          : state,
      ),
    }
    const r = rig(makeWorkflow([node('a')], { pipelines: { composed }, pipeline: 'composed' }), {
      scripts: [ASKING, DONE],
      onFailure: 'retry',
      retries: 1,
    })
    // Four lane slots in this workflow, and the free list hands out the last.
    for (const slot of ['run-1-lane-3', 'run-1-lane-4']) {
      mkdirSync(join(r.laneRoot, slot), { recursive: true })
      writeFileSync(join(r.laneRoot, slot, 'plan.md'), '## a\n\nAdd invoices.\n')
    }
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the agent question')
    r.scheduler.answer('a', { human: { answer: JSON.stringify([{ selected: [0] }]) } })
    await until(() => r.adapter.spawned.length === 3, 'the second attempt')

    expect(r.adapter.spawned[0]?.prompt).not.toContain('Decisions already made')
    expect(r.adapter.spawned[2]?.prompt).toContain('- The operator answered: Storage — Keep invoices in the existing table?')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after the retry')
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
  })
})

// ---------------------------------------------------------------------------
// Setup failures: the shared integration worktree, and a retry that cannot help
// ---------------------------------------------------------------------------

/** Branch first, then one turn: the shape of a phase whose base is built in the integration worktree. */
const BRANCH_FIRST = {
  states: [
    {
      id: 'branch',
      name: 'Branch',
      position: { x: 0, y: 0 },
      onEnter: [{ id: 'e-branch', definitionId: 'git_branch', params: {} }],
    },
    { id: 'work', name: 'Work', position: { x: 200, y: 0 }, onEnter: [spawn('e-work', 'implementer')] },
    { id: 'done', name: 'Done', position: { x: 400, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [
    { id: 't-branched', from: 'branch', to: 'work' },
    { id: 't-done', from: 'work', to: 'done' },
  ],
  initialStateIds: ['branch'],
  finalStateIds: ['done'],
}

const branchFirstWorkflow = (): Workflow =>
  makeWorkflow([node('a')], { pipelines: { 'branch-first': BRANCH_FIRST }, pipeline: 'branch-first' })

/** Every `node_error` reason a node journalled, in order. */
const errorsOf = (r: Rig, nodeId: string): string[] =>
  r.journal
    .events('run-1')
    .filter((event) => event.type === 'node_error' && event.nodeId === nodeId)
    .map((event) => String((event.payload as { reason?: unknown }).reason))

/** Every question a node was parked on, in order. */
const questionsOf = (r: Rig, nodeId: string): { question: string; choices?: readonly string[] }[] =>
  r.journal
    .events('run-1')
    .filter((event) => event.type === 'human_question' && event.nodeId === nodeId)
    .map((event) => event.payload as { question: string; choices?: readonly string[] })

describe('a failure before any agent ran', () => {
  const MID_MERGE = 'error: you need to resolve your current index first'

  /**
   * The observed run: four phases whose base was built in a worktree left
   * mid-merge failed in their own setup, on the same line, up to twenty-three
   * times each — `--retry-after` answering "retry" every window to a failure
   * no retry could change.
   */
  it('is not retried unattended once it has repeated verbatim', async () => {
    const r = rig(branchFirstWorkflow(), {
      onFailure: null,
      retryAfterMs: 60_000,
      tap: (call) => {
        if (call.verb === 'git_branch') throw new GitCommandError('checkout', 1, MID_MERGE)
      },
    })

    const running = r.scheduler.run()
    // One automatic attempt, then the question — the production default.
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after two attempts')
    expect(countOf(r, 'e-branch')).toBe(2)

    // Git's own words reach the record, not just "exited 1".
    expect(errorsOf(r, 'a')).toEqual([
      `git checkout exited 1: ${MID_MERGE}`,
      `git checkout exited 1: ${MID_MERGE}`,
    ])
    // The question says why it will wait for a person.
    const [question] = questionsOf(r, 'a')
    expect(question?.question).toContain('before any agent ran')
    expect(question?.question).toContain('2 times in a row')

    // The window passes, several times over, and nothing retries.
    await r.advance(60_000 * 64)
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    expect(countOf(r, 'e-branch')).toBe(2)
    expect(r.adapter.spawned).toHaveLength(0)
    expect(answersOf(r)).toEqual([])

    // A person can still retry it — the question is a question.
    r.scheduler.answer('a', { human: { answer: 'stop' } })
    const report = await running
    expect(report.statuses).toEqual({ a: 'failed' })
    expect(report.failures['a']).toContain(MID_MERGE)
    expectDrained(r)
  })

  it('keeps the unattended retry for a red gate on the merged base', async () => {
    // Observed: a base gate failed once on a test that broke only near
    // midnight, and every retry was reported as "failed during setup, before
    // any agent ran" with the unattended retry withheld. A red base is a
    // verdict on code a retry can take back, not the machinery failing.
    class BaseGateError extends Error {
      override name = 'BaseGateError'
    }
    let attempt = 0
    const r = rig(branchFirstWorkflow(), {
      onFailure: null,
      retryAfterMs: 60_000,
      tap: (call) => {
        if (call.verb !== 'git_branch') return
        attempt += 1
        if (attempt <= 2) throw new BaseGateError('the base of a (plan/x/integ-a) merged, but gate "unit" failed on it (exit 1)')
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after two attempts')
    const [question] = questionsOf(r, 'a')
    expect(question?.question).not.toContain('before any agent ran')
    const setupFlags = r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_error' && event.nodeId === 'a')
      .map((event) => (event.payload as { setup?: boolean }).setup ?? false)
    expect(setupFlags).toEqual([false, false])

    await r.advance(60_000)
    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expect(answersOf(r)).toEqual([{ effect_id: 'retry:a:1', answer: 'retry', unattended: true }])
    expectDrained(r)
  })

  /**
   * The observed run: three phases failed their base gate 37 to 40 times
   * each, retried a minute apart, a full suite every time, on the same
   * one-line break between two dependencies whose tips never moved.
   */
  it('stops retrying a red base unattended once it has failed twice on the same inputs, until they move', async () => {
    class BaseGateError extends Error {
      override name = 'BaseGateError'
    }
    let tip = 'p3@aaaaaaa'
    let attempt = 0
    const r = rig(branchFirstWorkflow(), {
      onFailure: null,
      retryAfterMs: 60_000,
      setupInputs: () => ({ key: tip, label: tip }),
      tap: (call) => {
        if (call.verb !== 'git_branch') return
        attempt += 1
        if (tip === 'p3@aaaaaaa') throw new BaseGateError('the base of a merged, but gate "unit" failed on it (exit 1)')
      },
    })

    const running = r.scheduler.run()
    // The automatic retry runs once — a flaky test gets its second chance.
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer after two attempts')
    expect(attempt).toBe(2)
    const [question] = questionsOf(r, 'a')
    expect(question?.question).toContain('2 times in a row on the same inputs (p3@aaaaaaa)')

    // Windows pass and the inputs stay put: nothing retries.
    await r.advance(60_000 * 30)
    expect(attempt).toBe(2)
    expect(answersOf(r)).toEqual([])

    // A dependency moves: the watch retries it, unattended.
    tip = 'p3@bbbbbbb'
    await r.advance(60_000)
    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expect(attempt).toBe(3)
    expect(answersOf(r)).toEqual([{ effect_id: 'retry:a:1', answer: 'retry', unattended: true }])
    expectDrained(r)
  })

  it('keeps retrying unattended while the inputs move between failures', async () => {
    let attempt = 0
    const r = rig(branchFirstWorkflow(), {
      onFailure: null,
      retryAfterMs: 60_000,
      setupInputs: () => ({ key: `tip-${attempt}`, label: `p3@${attempt}` }),
      tap: (call) => {
        if (call.verb !== 'git_branch') return
        attempt += 1
        if (attempt <= 2) throw new GitCommandError('checkout', 1, `error ${attempt}`)
      },
    })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
    expect(questionsOf(r, 'a')[0]?.question).not.toContain('same inputs')
    await r.advance(60_000)
    expect((await running).statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('keeps the unattended retry while the setup failures differ', async () => {
    let attempt = 0
    const r = rig(branchFirstWorkflow(), {
      onFailure: null,
      retryAfterMs: 60_000,
      tap: (call) => {
        if (call.verb !== 'git_branch') return
        attempt += 1
        // Two different transient refusals, then a clean branch.
        if (attempt === 1) throw new GitCommandError('checkout', 128, 'fatal: index.lock exists')
        if (attempt === 2) throw new GitCommandError('checkout', 1, 'error: unable to write index')
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
    await r.advance(60_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done' })
    expect(answersOf(r)).toEqual([{ effect_id: 'retry:a:1', answer: 'retry', unattended: true }])
    expectDrained(r)
  })

  it('keeps the unattended retry for a failure after an agent ran', async () => {
    // The same line twice, but after a turn: that is the phase's failure, and
    // the timer is the operator's declared policy for it.
    const r = rig(makeWorkflow([node('a')], { pipeline: 'explode' }), {
      onFailure: null,
      retryAfterMs: 60_000,
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer')
    await r.advance(60_000)
    await until(() => r.adapter.spawned.length === 3, 'the unattended third attempt')
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the offer again')

    r.scheduler.answer('a', { human: { answer: 'stop' } })
    await running
    expect(answersOf(r)[0]).toMatchObject({ answer: 'retry', unattended: true })
    expectDrained(r)
  })
})

describe('a wave that cannot be assembled', () => {
  /** What the executor raises when the wave a phase completes cannot be built. */
  class WaveBuildError extends Error {
    override name = 'WaveBuildError'
    readonly wave = 2
  }

  /** `a` completes wave 2, whose build fails `failures` times; `b` builds on `a`. */
  const waveRig = (failures: number, options: Parameters<typeof rig>[1] = {}) => {
    let merges = 0
    const r = rig(
      standardWorkflow([node('a', [], { gates: ['unit'] }), node('b', ['a'], { gates: ['unit'] })]),
      {
        outcomes: APPROVED,
        ...options,
        tap: (call) => {
          if (call.nodeId !== 'a' || call.effect !== 'e-merge') return
          merges += 1
          if (merges <= failures) throw new WaveBuildError('wave 2 could not be assembled: merge of plan/x/phase-p2 fails gate unit')
        },
      },
    )
    return { r, merges: () => merges }
  }

  /**
   * The observed phase: last of its wave, it ran its whole pipeline four
   * times, an hour each, failing each time on a sibling's merge into the wave.
   */
  it('parks the phase on the wave rather than failing it, and lets its dependents start', async () => {
    const { r, merges } = waveRig(1)
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the wave question')
    // Landed: b starts on a's branch while a waits on its wave.
    await until(() => r.scheduler.statuses['b'] === 'done', 'the dependent to finish')
    const [question] = questionsOf(r, 'a')
    expect(question?.question).toContain('Wave 2 could not be assembled')
    expect(question?.choices).toEqual(['retry', 'skip', 'stop'])

    r.scheduler.answer('a', { human: { answer: 'retry' } })
    const report = await running
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    // The wave again, and nothing else of a's: one implementer turn, one gate.
    expect(merges()).toBe(2)
    expect(r.adapter.spawned.filter((task) => task.nodeId === 'a')).toHaveLength(1)
    expect(r.calls.filter((call) => call.nodeId === 'a' && call.effect === 'e-gate')).toHaveLength(1)
    expectDrained(r)
  })

  /**
   * One observed wave retry fired sixty seconds into a plan limit the run had
   * been told of, was refused before it did anything, and still counted
   * against its unchanged inputs. It waits for the reset.
   */
  it('holds the unattended retry until a plan limit resets', async () => {
    const { r, merges } = waveRig(1, { retryAfterMs: 60_000 })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the wave question')
    // The plan's window closes, announced to reset in an hour.
    r.admission.refusedMidTurn(HARNESS, 'b', {
      kind: 'quota',
      reason: 'plan-limit-reached',
      retryAfter: new Date(60 * 60_000),
    })

    await r.advance(10 * 60_000)
    expect(merges()).toBe(1)
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')

    await r.advance(60 * 60_000)
    await until(() => merges() === 2, 'the retry after the reset')
    expect((await running).statuses).toMatchObject({ a: 'done' })
  })

  it('lets the phase finish without its wave on skip', async () => {
    const { r, merges } = waveRig(5)
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the wave question')
    r.scheduler.answer('a', { human: { answer: 'skip' } })
    expect((await running).statuses).toEqual({ a: 'done', b: 'done' })
    expect(merges()).toBe(1)
    expectDrained(r)
  })

  it('fails the phase on stop, with no automatic attempt behind it', async () => {
    const { r } = waveRig(5, { onFailure: 'retry' })
    const report = await runAnsweringStop(r, 'a')
    expect(report.statuses['a']).toBe('failed')
    expect(report.failures['a']).toContain('wave 2 could not be assembled')
    expect(r.adapter.spawned.filter((task) => task.nodeId === 'a')).toHaveLength(1)
    expectDrained(r)
  })

  it('retries unattended once, and then waits for the wave’s inputs to move', async () => {
    let tip = 'p2@aaaa'
    const { r, merges } = waveRig(2, {
      retryAfterMs: 60_000,
      waveInputs: () => ({ key: tip, label: tip }),
    })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the first wave question')
    // The first failure on these inputs gets the timer's retry.
    await r.advance(60_000)
    await until(() => merges() === 2 && r.scheduler.statuses['a'] === 'awaiting_human', 'the second wave question')
    expect(questionsOf(r, 'a').at(-1)?.question).toContain('2 times in a row on the same inputs (p2@aaaa)')

    // The same inputs: windows pass and nothing retries.
    await r.advance(60_000 * 30)
    expect(merges()).toBe(2)

    // A member's tip moves: retried, and built.
    tip = 'p2@bbbb'
    await r.advance(60_000)
    expect((await running).statuses).toEqual({ a: 'done', b: 'done' })
    expect(merges()).toBe(3)
    expectDrained(r)
  })
})

/**
 * A finished phase parked on its wave's question kept its crew member, and
 * the phase planned for the same member waited behind it — `running`, no
 * lane, no agent, no line in the journal — for thirteen hours. "Landed" used
 * to mean "about to be free", which a parked phase is not.
 */
describe('a phase waiting for a crew member a parked phase holds', () => {
  class WaveBuildError extends Error {
    override name = 'WaveBuildError'
    readonly wave = 1
  }

  /** `a` and `c` are both planned for `tier2-1`; `a`'s wave fails, so it parks, landed, and `c` may start. */
  const parked = (options: Parameters<typeof rig>[1] = {}) =>
    rig(
      makeWorkflow(
        [
          node('a', [], { gates: ['unit'], crew: 'tier2-1' }),
          node('c', ['a'], { gates: ['unit'], crew: 'tier2-1' }),
        ],
        {
          resources: {
            lane: { capacity: 2, kind: 'worktree' },
            'test-suite': { capacity: 1, kind: 'semaphore' },
          },
          gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
          pipelines: { 'standard-phase': STANDARD_PHASE },
          pipeline: 'standard-phase',
          crew: { 'tier2-1': { tier: 2, model: 'medium' } },
        },
      ),
      {
        outcomes: APPROVED,
        ...options,
        tap: (call) => {
          if (call.nodeId === 'a' && call.effect === 'e-merge') throw new WaveBuildError('wave 1 could not be assembled')
        },
      },
    )

  const crewWaitsOf = (r: Rig, nodeId: string): Record<string, unknown>[] =>
    r.journal
      .events('run-1')
      .filter((event) => event.type === 'node_wait' && event.nodeId === nodeId)
      .map((event) => event.payload as Record<string, unknown>)
      .filter((payload) => payload['on'] === 'crew')

  it('journals who it waits for and behind which phase, and that it was let in', async () => {
    const r = parked()
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the wave question')
    await until(() => crewWaitsOf(r, 'c').length > 0, 'the crew wait')

    // Once, however many times the run changed state under it.
    expect(crewWaitsOf(r, 'c')).toEqual([{ on: 'crew', state: 'queued', member: 'tier2-1', holder: 'a' }])
    expect(r.journal.crewWaits('run-1').get('c')).toMatchObject({ member: 'tier2-1', holder: 'a' })
    // Not an integration-worktree wait, to the readers of those.
    expect(r.journal.integrationWaits('run-1').has('c')).toBe(false)

    r.scheduler.answer('a', { human: { answer: 'skip' } })
    expect((await running).statuses).toEqual({ a: 'done', c: 'done' })
    expect(crewWaitsOf(r, 'c').map((payload) => payload['state'])).toEqual(['queued', 'granted'])
    expect(r.journal.crewWaits('run-1').size).toBe(0)
    expectDrained(r)
  })

  it('takes a spare instead of waiting on the parked phase', async () => {
    const added: string[] = []
    const r = parked({
      addLane: async (name) => {
        added.push(name)
      },
    })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the wave question')
    // `c` runs to the end while `a` is still parked, on a member of its own.
    await until(() => r.scheduler.statuses['c'] === 'done', 'the dependent to finish on a spare')
    expect(r.scheduler.statuses['a']).toBe('awaiting_human')
    expect(added).toHaveLength(1)

    r.scheduler.answer('a', { human: { answer: 'skip' } })
    expect((await running).statuses).toEqual({ a: 'done', c: 'done' })
    expectDrained(r)
  })
})

describe('a wave whose conflict fixer the harness refused', () => {
  /**
   * The plan's session limit stopped the fixer of a wave merge. Thrown on, it
   * re-drove the finished phase from its implementer; counted as rounds, it
   * failed the wave on a gate nobody had been able to fix. It waits where it
   * is, landed, with its lane, and builds the wave when the window opens.
   */
  it('waits in place for the harness and then builds the wave, re-running nothing', async () => {
    let merges = 0
    const r = rig(
      standardWorkflow([node('a', [], { gates: ['unit'] }), node('b', ['a'], { gates: ['unit'] })]),
      {
        outcomes: APPROVED,
        tap: (call) => {
          if (call.nodeId !== 'a' || call.effect !== 'e-merge') return
          merges += 1
          if (merges === 1) {
            throw new ConflictFixerRefused(HARNESS, 'opus', 'quota', undefined, 'plan-limit-reached', {
              nodeId: 'a',
              round: 1,
            })
          }
        },
      },
    )

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the wait')
    // Backpressure: no failure, no question, the lane still its own.
    expect(errorsOf(r, 'a')).toEqual([])
    expect(questionsOf(r, 'a')).toEqual([])
    expect(r.pools.held('lane')).toBeGreaterThan(0)

    await r.advance(5_000)
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(merges).toBe(2)
    // The phase's own pipeline ran once: its branch was cut once.
    expect(r.calls.filter((call) => call.nodeId === 'a' && call.effect === 'e-branch')).toHaveLength(1)
    expectDrained(r)
  })
})

describe('a conflict fixer the harness refused', () => {
  it('parks the phase on the harness’s wait rather than failing it', async () => {
    let refusals = 0
    const r = rig(branchFirstWorkflow(), {
      tap: (call) => {
        if (call.verb === 'git_branch' && refusals === 0) {
          refusals += 1
          throw new ConflictFixerRefused(HARNESS, 'opus', 'quota', undefined, 'usage limit reached')
        }
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'waiting_on_capacity', 'the park')
    // Backpressure, not a failure: nothing journalled as one, lane released.
    expect(errorsOf(r, 'a')).toEqual([])
    expect(r.pools.held('lane')).toBe(0)

    await r.advance(5_000)
    const report = await running

    expect(report.status).toBe('completed')
    expect(report.statuses).toEqual({ a: 'done' })
    expect(countOf(r, 'e-branch')).toBe(2)
    expectDrained(r)
  })

  it('still fails the phase for a refusal that no wait ends', async () => {
    const r = rig(branchFirstWorkflow(), {
      tap: (call) => {
        if (call.verb === 'git_branch') {
          throw new ConflictFixerRefused(HARNESS, 'opus', 'fatal', undefined, 'binary-not-found')
        }
      },
    })

    const report = await r.scheduler.run()

    expect(report.statuses).toEqual({ a: 'failed' })
    expect(report.failures['a']).toContain('conflict fixer spawn refused: fatal')
    expect(report.failures['a']).toContain('binary-not-found')
    expectDrained(r)
  })
})

describe('a merge commit git refused', () => {
  const failure = (): CommitFailure => ({
    nodeId: 'z',
    forNode: 'a',
    branch: 'plan/test-flow/integ-a',
    incoming: 'plan/test-flow/phase-z',
    error: new GitCommandError('commit', 1, "ModuleNotFoundError: No module named 'settings.local'"),
    attempt: 1,
    conflicted: true,
  })

  it('asks on the node whose merge it is, and returns what the operator chose', async () => {
    let decided: CommitDecision | null = null
    const r = rig(branchFirstWorkflow(), {
      tap: async (call) => {
        if (call.verb === 'git_branch' && decided === null) {
          // What the integrator does from inside the effect: ask, and wait.
          decided = await r.scheduler.decideCommit(failure())
        }
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the question')

    const [question] = questionsOf(r, 'a')
    expect(question?.question).toContain('plan/test-flow/phase-z into plan/test-flow/integ-a')
    expect(question?.question).toContain('git commit exited 1')
    expect(question?.choices).toEqual(['commit', 'commit --no-verify', 'abort merge'])
    // The reason is on the record (§11 keeps it out of the question itself).
    expect(errorsOf(r, 'a')).toEqual([
      "merge of plan/test-flow/phase-z into plan/test-flow/integ-a: git commit exited 1: ModuleNotFoundError: No module named 'settings.local'",
    ])
    expect(question?.question).not.toContain('ModuleNotFoundError')

    r.scheduler.answer('a', { human: { answer: 'commit --no-verify' } })
    await until(() => decided !== null, 'the decision')
    expect(decided).toBe('no-verify')

    const report = await running
    expect(report.statuses).toEqual({ a: 'done' })
    expectDrained(r)
  })

  it('aborts the merge for an operator who is not there', async () => {
    let decided: CommitDecision | null = null
    const r = rig(branchFirstWorkflow(), {
      retryAfterMs: 60_000,
      tap: async (call) => {
        if (call.verb === 'git_branch' && decided === null) {
          decided = await r.scheduler.decideCommit(failure())
        }
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the question')
    await r.advance(60_000)
    await until(() => decided !== null, 'the unattended answer')

    expect(decided).toBe('abort')
    expect(answersOf(r)).toEqual([{ effect_id: 'host:a:1', answer: 'abort merge', unattended: true }])
    await running
    expectDrained(r)
  })

  it('withdraws the question on a halt, so the integrator can clean up', async () => {
    let settled: 'answered' | 'thrown' | null = null
    const r = rig(branchFirstWorkflow(), {
      tap: async (call) => {
        if (call.verb === 'git_branch' && settled === null) {
          try {
            await r.scheduler.decideCommit(failure())
            settled = 'answered'
          } catch (error) {
            settled = 'thrown'
            throw error
          }
        }
      },
    })

    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['a'] === 'awaiting_human', 'the question')
    await r.scheduler.halt('paused')
    await until(() => settled !== null, 'the withdrawal')

    expect(settled).toBe('thrown')
    const report = await running
    expect(report.status).toBe('stopped')
    expect(report.statuses).toEqual({ a: 'pending' })
    expectDrained(r)
  })
})

describe('a deferred phase', () => {
  const SOAK = 'until the flag has soaked two weeks at 100% in production.'
  const deferredWorkflow = (): Workflow =>
    makeWorkflow([node('a'), node('b', ['a'], { deferred: SOAK }), node('c', ['b'])])

  it('is never started by the coordinator: no timer may answer it, so neither may it', async () => {
    const r = rig(deferredWorkflow())
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'awaiting_human', 'the deferred question')

    expect(() => r.scheduler.answer('b', { human: { answer: 'start' } }, 'coordinator')).toThrow(CoordinatorForbidden)
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a'])

    r.scheduler.answer('b', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })

  it('parks on a question once its dependencies are done, and starts at the operator’s word', async () => {
    const r = rig(deferredWorkflow())
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'awaiting_human', 'the deferred question')

    // `a` ran; nothing ran for `b`, and `c` behind it is untouched.
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a'])
    expect(r.scheduler.statuses['c']).toBe('pending')
    const [question] = questionsOf(r, 'b')
    expect(question?.question).toContain(SOAK)
    expect(question?.choices).toEqual(['start', 'stop'])

    r.scheduler.answer('b', { human: { answer: 'start' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done', c: 'done' })
    expect(r.adapter.spawned.map((task) => task.nodeId)).toEqual(['a', 'b', 'c'])
    expectDrained(r)
  })

  it('fails on `stop`, with the plan’s reason, and blocks what depends on it', async () => {
    const r = rig(deferredWorkflow())
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'awaiting_human', 'the deferred question')

    r.scheduler.answer('b', { human: { answer: 'stop' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'failed', c: 'blocked' })
    expect(report.failures['b']).toContain('deferred phase not started')
    expect(report.failures['b']).toContain('soaked')
    expectDrained(r)
  })

  it('is left pending by a pause, and asked again on the next run', async () => {
    const r = rig(deferredWorkflow())
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'awaiting_human', 'the deferred question')

    await r.scheduler.halt('paused')
    const report = await running

    expect(report.halted).toBe('paused')
    expect(report.statuses).toMatchObject({ a: 'done', b: 'pending', c: 'pending' })
    expect(r.journal.pendingQuestions('run-1')).toEqual([])
    expectDrained(r)
  })

  it('is not answered unattended, however long the window', async () => {
    const r = rig(deferredWorkflow(), { retryAfterMs: 60_000 })
    const running = r.scheduler.run()
    await until(() => r.scheduler.statuses['b'] === 'awaiting_human', 'the deferred question')
    await r.advance(60_000 * 64)
    expect(r.scheduler.statuses['b']).toBe('awaiting_human')
    expect(answersOf(r)).toEqual([])
    r.scheduler.answer('b', { human: { answer: 'stop' } })
    await running
    expectDrained(r)
  })
})

describe('an interrupted run', () => {
  it('kills the live turn like a cancel and ends resumable like a pause', async () => {
    const r = rig(makeWorkflow([node('a'), node('b', ['a'])]), { stall: true })
    const running = r.scheduler.run()
    await until(() => r.stall.live(), "node a's session to open")

    await r.scheduler.halt('interrupted')
    r.stall.release()
    const report = await running

    expect(report.halted).toBe('interrupted')
    expect(
      r.journal.events('run-1').filter((event) => event.type === 'run_ended').map((event) => event.payload),
    ).toEqual([{ status: 'interrupted' }])
    expect(transcriptOf(r, 'a')).toContainEqual(
      expect.objectContaining({ type: 'session_ended', result: 'interrupted' }),
    )
    // Nothing started after the signal, and nothing is left running.
    expect(r.adapter.spawned).toHaveLength(1)
    expect(report.statuses).toEqual({ a: 'pending', b: 'pending' })
    expectDrained(r)
  })
})
