/**
 * The production `EffectExecutor`: the bodies of §5.2's catalog, composed out
 * of the units that already implement them.
 *
 * The scheduler owns *when* work happens — dispatch, lanes, admission, gate
 * pools, `fix_rounds`, and the park on `await_human`. It owns two verb bodies
 * outright (`spawn_agent`'s session, and the pools around `run_gate`) and
 * delegates every other body here. So this module composes rather than
 * implements: `executeGate` + `GateCache` for gates, `Integrator` and
 * `openPullRequest` for git and PRs, `Journal` for paths and records, and
 * `Notifier` for the OS channel. Anything here that reads like new logic is a
 * bug — the piece almost certainly exists already.
 *
 * ## The fact contract
 *
 * `EffectOutcome.facts` is merged into the guard context **by root key**, and
 * `GuardContext`'s roots are closed (§5.2: `review`, `gate`, `human`, `node`,
 * `run`, `fix_rounds`). That closure *is* the contract: a verb either produces
 * one of those roots or it produces nothing, and the guards the shipped
 * `standard-phase` reads resolve exactly because of what is listed below.
 *
 * | verb | facts | who reads it |
 * |---|---|---|
 * | `spawn_agent` (`verdict: true`) | `review.verdict` — `'pass'` \| `'fail'` | the scheduler's `run_chore`, which states it for `t-review-pass` / `t-review-fail` |
 * | `spawn_agent` (`report: true`) | `node.report` — `'success'` \| `'failure'`, absent when the turn stated neither | the scheduler's `run_chore`, which journals a chore that reported FAILURE as `failed` |
 * | `spawn_agent` (otherwise) | none | — |
 * | `run_gate` | `gate.id`, `gate.exit_code`, `gate.status`, `gate.cached`, `gate.log_ref` | `t-gate-pass` / `t-gate-fail`, `t-verify-*` |
 * | `git_branch` | none | — |
 * | `git_merge` | none | — |
 * | `git_push` | none | — |
 * | `open_pr` | none | — |
 * | `write_tracking` | none | — |
 * | `await_human` | none — the *answer* arrives as `human.answer`, from the scheduler | any guard on `human.*` |
 * | `notify` | none | — |
 * | `grant_fix_rounds` | none — the scheduler resets `fix_rounds` itself | — |
 *
 * `fix_rounds` is the scheduler's, fed in on every step; nothing here writes it.
 *
 * **Where `review.verdict` comes from.** The scheduler owns the `spawn_agent`
 * body: it admits the turn, drains the session into the transcript, and *then*
 * calls this executor with the same invocation. The turn's meaning is left
 * deliberately unanswered there — "what did the review decide" is not a
 * scheduling question — and the drained stream is already durable, so the
 * verdict is read back out of the transcript the scheduler just wrote
 * (`Journal.tailTranscript`). A review chore states its verdict in its own
 * last words as `VERDICT: pass` or `VERDICT: fail` — read by `readVerdict`,
 * which `src/prompts` also uses to *ask* for it, so the protocol has one
 * definition rather than a prompt and a parser free to drift apart. A turn
 * that errored, or one that stated nothing, takes `defaultVerdict` — `'fail'`,
 * because a merge on a review's silence is the one failure mode a review step
 * exists to prevent. The transcript text is matched and discarded: it never reaches a fact, a log
 * field, an error message or a notification.
 *
 * **How caching composes without double-acquiring.** `runGateCached` wraps
 * `runGate`, and `runGate`'s first act is to acquire the gate's pools — which
 * the scheduler is already holding for the whole `run_gate` effect, so calling
 * it here would self-deadlock the moment any of those pools has capacity 1.
 * The cache is not in `runGate` though, it is *in front of* it, and its two
 * halves are public: `laneTreeHash` + `GateCache.lookup` before, `GateCache
 * .store` after. So the same composition is rebuilt around `executeGate`, the
 * entry point that takes no `pools` precisely so this mistake is unwritable.
 * A hit still skips the run entirely, which is where the value was.
 *
 * **`run_gate` journals its verdict.** One `gate_result` per gate that ran —
 * gate id, exit code, status — because a gate result that reaches only the
 * guard context dies with the step, and §13.6 has to be able to say that this
 * gate failed, something landed, and then it passed. The gate's *output* is
 * not in it and cannot be: the payload has no field it would fit in.
 *
 * **Identifiers only, everywhere.** Gate output goes to the gate log, agent
 * output to the transcript, diffs and hunks stay in the worktree. Nothing in
 * this file puts any of them into a fact, an error, a tracking record or a
 * notification body.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import {
  type CodegenCache,
  codegenGateId,
  codegenLogName,
  codegenMessage,
  commitOutputs,
  runCodegen,
} from '../codegen/codegen.ts'
import { gateConfigKey, laneTreeHash, type GateCache } from '../gates/cache.ts'
import { changedFiles, choosePhaseGate } from '../gates/scope.ts'
import { executeGate, TIMEOUT_EXIT, type GateResult, type RunGateOptions } from '../gates/runner.ts'
import { failedChores } from '../chores.ts'
import { computeWaves, transitiveDependents } from '../graph.ts'
import { git, gitLines, gitOk } from '../integration/git.ts'
import type { Integrator } from '../integration/integrator.ts'
import { prNumberOf } from '../integration/pr.ts'
import { describeUnattended, runAgentDetails, unattendedDecisions } from '../decisions/index.ts'
import type { Journal, NodeRow } from '../journal/journal.ts'
import { GATE_ROLE } from '../journal/transcript.ts'
import type { EffectExecutor, EffectInvocation, EffectOutcome, SetupInputs } from '../pipeline/effects.ts'
import type { ContextValue } from '../pipeline/guard.ts'
import { readReportStatus, readVerdict, resolveBrief } from '../prompts/index.ts'
import { looksStale, staleSchemaNote, type IntegrationFreshness } from '../integration/fresh.ts'
import { isJudgeGate, type CommandGate, type JudgeGate, type Node, type Workflow } from '../types.ts'
import type { IntegrationStepPayload, SystemOneJudge } from '../journal/events.ts'
import type { SystemOne } from '../system-one/config.ts'
import {
  judgeCacheKey,
  runJudgeGate,
  triageGateFailure,
  type Judgement,
} from '../system-one/judges.ts'
import {
  composeIntegrationPrBody,
  composePlanPrBody,
  composePrBody,
  readPrContext,
  type Landing,
  type PlanPrStep,
  type PrText,
} from '../integration/pr-body.ts'
import type { PrResult } from '../integration/pr.ts'
import { createOsNotifier, notifyReason, type Notifier } from './notify.ts'
import {
  renderPhase,
  renderRun,
  renderWave,
  trackingPath,
  writeTrackingFile,
  type PhaseFacts,
  type TrackingScope,
} from './tracking.ts'

/** A provisioned lane, as `LanePool.Lane` already provides it. */
export interface ExecutorLane {
  readonly name: string
  readonly path: string
  /** Gates and agents in this lane run with this applied (forked database urls, …). */
  readonly env: Readonly<Record<string, string>>
}

export interface RunExecutorOptions {
  /** The frozen snapshot the run executes. */
  readonly workflow: Workflow
  readonly runId: string
  readonly journal: Journal
  /** Branch topology, wave merges and PRs. Built by the host, which owns the fixer. */
  readonly integrator: Integrator
  /** The dedicated integration worktree — the same one the `Integrator` was given. */
  readonly integrationPath: string
  /**
   * The scheduler's `laneRoot`. Kept for symmetry with the rest of the wiring;
   * it is no longer a fallback for a lane the host did not describe, because
   * guessing a path with an empty environment turned out to cost more than the
   * refusal does — see `#lane`.
   */
  readonly laneRoot: string
  /** Provisioned lanes by name. A node assigned one that is not here is refused. */
  readonly lanes?: readonly ExecutorLane[]
  /** §13.4's gate result cache. Omitted means every gate runs. */
  readonly cache?: GateCache
  /** What codegen steps produced from which inputs. Omitted means every step runs. */
  readonly codegenCache?: CodegenCache
  /** Verdict for a review turn that stated none. Conservative by default. */
  readonly defaultVerdict?: 'pass' | 'fail'
  /** Injected in tests, and on a platform with no notification channel. */
  readonly notifier?: Notifier
  /**
   * Set when the run's attention watcher (`attention/run-watcher.ts`) is the
   * OS channel for its pauses, failures and end. Then `await_human` raises
   * nothing here, and a `notify` effect whose reason the watcher already
   * announces from the journal is dropped: one notification per thing, from
   * where the thing is journalled. A plan's own `notify` with any other reason
   * still goes out from here.
   */
  readonly attentionWatched?: boolean
  /**
   * Told when a node queues behind the integration worktree and when it is
   * let in — the one wait a node can be in that no status shows. The host
   * journals it as `node_wait`.
   */
  readonly onIntegrationWait?: (nodeId: string, state: 'queued' | 'granted' | 'paused', holder: string | null) => void
  /**
   * The operator's classifier (§17). Absent when the run was started without
   * `--system-one`: judge gates then answer as unavailable, and no built-in
   * judge runs.
   */
  readonly systemOne?: SystemOne
  /**
   * The integration worktree's environment, agent overlay included — what the
   * wave gate runs with, for the reason the conflict fixer gets it: without it
   * a suite resolves to the main checkout's database and compose project.
   */
  readonly integrationEnv?: Readonly<Record<string, string>>
  /**
   * Picks `fresh_cmd` for a gate in the integration worktree when the state an
   * earlier run left there may belong to another tree (`integration/fresh.ts`).
   * Absent, those gates run `cmd`.
   */
  readonly integrationFreshness?: IntegrationFreshness
  /**
   * Reinstalls a worktree's dependencies when the tree now checked out in it
   * has other lockfiles than the ones it last installed for (`lanes/deps.ts`).
   * Called with the node's lane once its branch is checked out, and with the
   * integration worktree before its base and wave gates. Absent, nothing is
   * reinstalled.
   */
  readonly refreshDependencies?: (place: ExecutorLane, nodeId: string) => Promise<void>
}

/**
 * A wave merged cleanly and the full form of a gate its phases only ran
 * narrowed failed on the result. Ids and an exit code (§11); the gate's log is
 * where its output is.
 */
/**
 * A multi-dependency phase's base merged and failed a gate its dependencies
 * declare, run in full on it. Each dependency passed alone; together they do
 * not, so nothing is built on them until that is fixed.
 */
export class BaseGateError extends Error {
  constructor(
    readonly nodeId: string,
    readonly branch: string,
    readonly gateId: string,
    readonly exitCode: number,
    readonly logPath: string,
    readonly staleSchema = false,
  ) {
    super(
      `the base of ${nodeId} (${branch}) merged, but gate "${gateId}" failed on it (exit ${exitCode}) — ` +
        (staleSchema ? `${staleSchemaNote(gateId)}. ` : '') +
        `${nodeId} does not start on it. Log: ${logPath} — \`vinta-ai-maestro logs --failures <log>\` ` +
        'prints its first failure',
    )
    this.name = 'BaseGateError'
  }
}

/**
 * Assembling a wave failed — a merge the fixer could not settle, a red gate on
 * the merged tree, git refusing. The original is the `cause`.
 *
 * Its own type because the failure is the wave's and not the phase's that
 * happened to complete it. Raised as that phase's failure, it re-drove the
 * phase's whole pipeline: one observed phase ran implement, gates, review,
 * polish and verify four times — an hour each — and failed every time on the
 * same sibling's merge into its wave. The scheduler parks the phase on it and
 * retries the wave alone (`Scheduler.#waveMerge`).
 */
export class WaveBuildError extends Error {
  constructor(
    readonly wave: number,
    cause: unknown,
  ) {
    super(`wave ${wave} could not be assembled: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'WaveBuildError'
  }
}

export class WaveGateError extends Error {
  constructor(
    readonly wave: number,
    readonly gateId: string,
    readonly exitCode: number,
    readonly logPath: string,
    readonly staleSchema = false,
  ) {
    super(
      `wave ${wave} merged, but gate "${gateId}" failed on the merged tree (exit ${exitCode}) — ` +
        (staleSchema ? `${staleSchemaNote(gateId)}. ` : '') +
        `Log: ${logPath} — \`vinta-ai-maestro logs --failures <log>\` prints its first failure`,
    )
    this.name = 'WaveGateError'
  }
}

/**
 * Where a wave gate's log is filed: the integration worktree's own pseudo-node,
 * the one the conflict loop's `verify` already logs under, so a wave's full
 * suite never overwrites a phase's log for the same gate id.
 */
const WAVE_GATE_NODE = '_integration'

/** How many transcript entries back to look for the verdict. */
const TRANSCRIPT_WINDOW = 50

/** One gate's answer, and the lane tree it is an answer about when that was hashed. */
interface GateRun {
  readonly result: GateResult
  readonly cached: boolean
  readonly tree?: string
}

/**
 * The lane's tree hash, or nothing when it cannot be had — a lane that is not
 * a git worktree, as a test's may be. The stall check it feeds is a
 * convenience on top of the fix loop, and must never be the reason a gate
 * result is lost.
 */
function treeHashOf(path: string): string | undefined {
  try {
    return laneTreeHash(path)
  } catch {
    return undefined
  }
}

export class RunEffectExecutor implements EffectExecutor {
  readonly #options: RunExecutorOptions
  /**
   * The run's definition as it stands *now*, not as it was wired.
   *
   * A field rather than `#options.workflow`, because §9's amend replaces a
   * live run's workflow and this is the object that reads the part an
   * amendment is most often about. `#runGate` looks the gate's command up
   * here, per gate run; an executor holding the snapshot it was constructed
   * with would keep running the old command after the run's own definition,
   * its journal and its scheduler had all moved on — the amendment would
   * appear to land everywhere except the one place it does anything.
   */
  #workflow: Workflow
  #nodes: ReadonlyMap<string, Node>
  #waves: ReadonlyMap<string, number>
  readonly #lanes: Map<string, ExecutorLane>
  readonly #notifier: Notifier
  /**
   * The nodes that reached their `git_merge` in this process. See
   * `#lastOfWave`, which also counts the ones the journal calls `done`.
   */
  readonly #arrived = new Set<string>()
  /** Waves whose completing turn is queued behind the integration worktree. */
  readonly #queuedBuilds = new Set<number>()
  /**
   * One integration worktree, one queue. Every merge and every conductor-owned
   * tracking write happens in the same checkout, and two nodes finishing at
   * once would otherwise interleave a `checkout -B` with someone else's merge.
   * `LanePool` serializes its `worktree add` calls for the same reason.
   */
  /** The node whose merge is in the integration worktree now, for `node_wait`. */
  #integrationHolder: string | null = null
  /** Whether a turn holds the integration worktree now. */
  #integrationBusy = false
  /** Turns waiting for it, in arrival order; a paused node's is passed over. */
  readonly #integrationWaiting: {
    readonly nodeId: string | null
    readonly label: string | null
    readonly priority: boolean
    readonly start: () => void
  }[] = []
  /** Nodes already journalled as passed over for a pause, until they are let in. */
  readonly #integrationPassedOver = new Set<string>()
  #integrationPaused: (nodeId: string) => boolean = () => false
  /**
   * Set when a node's `git_merge` built the final wave, and spent by that
   * node's `open_pr`, which opens the plan PR after its own. See `#merge`.
   */
  #planPrDue: { readonly wave: number; readonly by: string } | null = null

  constructor(options: RunExecutorOptions) {
    this.#options = options
    this.#workflow = options.workflow
    this.#nodes = new Map(options.workflow.nodes.map((node) => [node.id, node]))
    this.#waves = computeWaves(options.workflow.nodes)
    this.#lanes = new Map((options.lanes ?? []).map((lane) => [lane.name, lane]))
    this.#notifier = options.notifier ?? createOsNotifier()
  }

  /**
   * Take an amended workflow (§9). The scheduler's `adopt` has the same name
   * and the same contract, and both are called by the one `AmendRunner` the
   * host builds — because an amendment that reaches only one of them is worse
   * than one that reaches neither.
   *
   * Everything derived from the workflow is rebuilt, not patched: the node map
   * so a node the amendment *added* is dispatchable here as well as in the
   * scheduler, and the wave index because adding a node moves the waves under
   * the `git_merge` that counts a wave's members.
   *
   * Nothing in flight is disturbed. The queued integration turn is a promise
   * chain and is untouched; the next gate run, the next merge and the next
   * tracking write read the new definition, which is exactly the "safe point"
   * `src/amend/` already refuses to violate for the kinds that need one.
   */
  /** A lane provisioned mid-run, for a spare crew member (`LanePool.addLane`). */
  addLane(lane: ExecutorLane): void {
    this.#lanes.set(lane.name, lane)
  }

  adopt(workflow: Workflow): void {
    this.#workflow = workflow
    this.#nodes = new Map(workflow.nodes.map((node) => [node.id, node]))
    this.#waves = computeWaves(workflow.nodes)
  }

  async execute(invocation: EffectInvocation): Promise<EffectOutcome> {
    const nodeId = String(invocation.context.node?.['id'] ?? '')
    const params = invocation.effect.params

    switch (invocation.effect.definitionId) {
      case 'spawn_agent':
        if (params['verdict'] === true) return { facts: { review: this.#verdict(nodeId) } }
        if (params['report'] === true) {
          const report = this.#reportStatus(nodeId)
          return report === undefined ? {} : { facts: { node: { report } } }
        }
        return {}
      case 'run_gate':
        return await this.#runGate(nodeId, params)
      case 'run_chore':
        // The turns are already run: the scheduler owns spawning, exactly as it
        // does for `spawn_agent`, and reaches here on the way out. What a chore
        // did is in the diff, the transcript and its `chore_result` row; what a
        // chore states — a review's verdict, a report's status — came back from its turn.
        return {}
      case 'git_branch':
        return await this.#branch(nodeId, params)
      case 'git_merge':
        return await this.#merge(nodeId, params)
      case 'git_push':
        return await this.#stepped(nodeId, { step: 'push' }, () => this.#push(nodeId))
      case 'open_pr':
        return await this.#stepped(nodeId, { step: 'open_pr' }, () => this.#openPr(nodeId, params))
      case 'write_tracking':
        return await this.#writeTracking(nodeId, params)
      case 'await_human':
        // The question is already journalled — the scheduler writes it before
        // calling here, so the pause outlives a restart whatever this does.
        // §9.1's OS channel is what remains, and the browser channel is the
        // UI's, off the same journalled question.
        if (this.#options.attentionWatched === true) return {}
        return await this.#notify(nodeId, 'waiting for the operator')
      case 'notify':
        return await this.#notify(nodeId, params['text'])
      case 'grant_fix_rounds':
        // The scheduler owns the counter and has already moved it; there is no
        // body left for the host to run.
        return {}
    }
  }

  // -------------------------------------------------------------------------
  // spawn_agent — the scheduler ran the turn; this reads what it meant
  // -------------------------------------------------------------------------

  /**
   * The last verdict the review stated in the turn that just ended. A turn
   * that errored, or stated nothing, takes the fail-closed default, and says
   * it stated nothing: a review that rejected the phase and a turn that ended
   * before its reviewer answered both read `fail`, and only the second is a
   * harness's doing (§16.2).
   */
  #verdict(nodeId: string): { readonly verdict: 'pass' | 'fail'; readonly stated?: false } {
    const fallback = { verdict: this.#options.defaultVerdict ?? 'fail', stated: false } as const
    const turn = this.#lastTurn(nodeId)
    if (!turn.ok) return fallback
    for (const text of turn.texts) {
      // `src/prompts` owns the marker: the review prompt asks for exactly what
      // this reads, so the protocol cannot drift out of one of the two places.
      // The verdict only — the transcript text itself goes no further.
      const stated = readVerdict(text)
      if (stated !== undefined) return { verdict: stated }
    }
    return fallback
  }

  /**
   * What a chore turn reported on its `Status:` line. Observed: a review-canvas
   * chore whose `pr-review prepare` failed twice reported `Status: FAILURE`, and
   * was journalled `ran`, so nothing anywhere said its PR had no canvas.
   *
   * A turn that errored is a chore that did not finish, so `failure`. One that
   * ended cleanly and stated neither is left unanswered rather than guessed:
   * unlike a review, nothing merges on a chore's word, and a polish pass that
   * forgot its report line is not a failed one.
   */
  #reportStatus(nodeId: string): 'success' | 'failure' | undefined {
    const turn = this.#lastTurn(nodeId)
    if (!turn.ok) return 'failure'
    for (const text of turn.texts) {
      const stated = readReportStatus(text)
      if (stated !== undefined) return stated
    }
    return undefined
  }

  /**
   * The assistant text of the turn that just ended, newest first, and whether
   * that turn ended cleanly. Read backwards from the tail and stopped at the
   * previous `session_ended`, so an earlier round's words can never be read as
   * this one's.
   */
  #lastTurn(nodeId: string): { readonly ok: boolean; readonly texts: readonly string[] } {
    const entries = this.#options.journal.tailTranscript(
      this.#options.runId,
      nodeId,
      TRANSCRIPT_WINDOW,
    )

    const texts: string[] = []
    let sawEnd = false
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i] as { type?: string; text?: string; result?: string } | null
      if (entry === null || typeof entry !== 'object') continue
      if (entry.type === 'session_ended') {
        // The turn this effect is reporting on is the last one. A second
        // `session_ended` means we have walked into the previous round.
        if (sawEnd) break
        sawEnd = true
        if (entry.result !== 'ok') return { ok: false, texts }
        continue
      }
      if (entry.type === 'error') return { ok: false, texts }
      if (entry.type === 'assistant_text' && typeof entry.text === 'string') texts.push(entry.text)
    }
    return { ok: true, texts }
  }

  // -------------------------------------------------------------------------
  // run_gate — `executeGate`, in the node's lane, with the cache in front
  // -------------------------------------------------------------------------

  async #runGate(
    nodeId: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<EffectOutcome> {
    const named = params['gate']
    const gateIds = typeof named === 'string' ? [named] : (this.#node(nodeId)?.gates ?? [])
    // The generated files first, so the gates judge the tree that merges and
    // a phase branch never carries a stale one. A step that fails is the red
    // gate: a generator that crashes means code that does not build.
    if (Object.keys(this.#workflow.codegen).length > 0) {
      const red = await this.#codegen(nodeId, this.#lane(nodeId))
      if (red !== null) return { facts: { gate: red } }
    }
    // A node that declared no gates passes the gate state vacuously (§5.2).
    if (gateIds.length === 0) return { facts: { gate: { exit_code: 0, status: 'passed' } } }
    // `true` skips the cache for every gate this runs; a gate id, for that one
    // gate only. The second is the scheduler's stall rerun (§13.4): the gates
    // before the red one were green on this tree and stay hits, and the ones
    // after it still run if the rerun comes back green.
    const noCache = params['no_cache']
    const fresh = (gateId: string): boolean => noCache === true || noCache === gateId
    // `scope: 'full'` runs each gate's whole `cmd` whatever `gate_scope` says:
    // `verify`, after the review approved, is where the suite runs unnarrowed,
    // so a PR never ships what only a scoped run looked at — unless the plan
    // or the project chose to skip it (`verify_gates: scoped`).
    const full = params['scope'] === 'full' && this.#workflow.defaults.verify_gates === 'full'

    const lane = this.#lane(nodeId)
    let last: Record<string, ContextValue> = { exit_code: 0, status: 'passed' }
    for (const gateId of gateIds) {
      const gate = this.#workflow.gates[gateId]
      if (gate === undefined) continue
      const logPath = this.#options.journal.gateLogPath(this.#options.runId, nodeId, gateId)

      let { result, cached, tree } = isJudgeGate(gate)
        ? await this.#judgeGate(nodeId, gateId, gate, lane, logPath, fresh(gateId))
        : await this.#commandGate(nodeId, gateId, gate, lane, logPath, fresh(gateId), full)
      let exitCode = this.#recordGate(nodeId, gateId, result, cached)

      // §17.5: a red command gate the classifier calls flaky or environmental
      // is run again before a fixer is spent on it. Only a fresh failure: a
      // cached one is a verdict this tree already earned, reruns included.
      let triage: string | undefined
      const triageConfig = this.#options.systemOne?.judges.gate_triage
      const adapter = this.#options.systemOne?.adapter
      if (
        !isJudgeGate(gate) &&
        result.status === 'failed' &&
        !cached &&
        triageConfig !== undefined &&
        adapter !== undefined
      ) {
        for (let rerun = 0; rerun < triageConfig.max_reruns; rerun += 1) {
          const sorted = await triageGateFailure({ config: triageConfig, adapter, logPath: result.logPath })
          this.#judged(nodeId, 'gate_triage', gateId, sorted.judgement)
          triage = sorted.label ?? triage
          if (!sorted.rerun) break
          ;({ result, cached, tree } = await this.#commandGate(nodeId, gateId, gate, lane, logPath, true, full))
          exitCode = this.#recordGate(nodeId, gateId, result, cached)
          if (result.status !== 'failed') break
        }
      }

      // The tree a red verdict is about, so the scheduler can tell a fixer
      // that changed nothing from one that changed the wrong thing (§13.4). A
      // git object id, not content. Hashed here only when the cache did not
      // already, and only for a red gate: a green one ends no fix loop.
      if (exitCode !== 0) tree ??= treeHashOf(lane.path)
      last = {
        id: gateId,
        exit_code: exitCode,
        status: result.status,
        cached,
        log_ref: result.logPath,
        ...(full ? { scope: 'full' } : {}),
        ...(triage === undefined ? {} : { triage }),
        ...(tree === undefined ? {} : { tree }),
      }
      // Declaration order, and the first red gate is the answer: running the
      // rest costs the most contended pool in the system to learn nothing.
      // Red is failed *or* timed out — both leave a non-zero `exitCode`. The
      // fixer can only act on this gate, and the round after it re-runs every
      // gate from the top, so a `test` suite run behind a red `typecheck` is
      // minutes spent on a verdict the next round discards. The gates after it
      // are not journalled at all — no `gate_started`, no `gate_result` —
      // because `GateStatus` is what a run said and these were never asked;
      // and `last` is this gate, so the guard, `lastGate` and the fixer's
      // prompt all name the red one rather than whichever was declared last.
      if (exitCode !== 0) break
    }
    return { facts: { gate: last } }
  }

  /**
   * The plan's codegen steps in the node's lane, and a commit of what they
   * changed among their outputs. Null when they passed; the red gate fact when
   * one failed or the commit was refused. Formatters are scoped to the files
   * the phase changed against its base.
   */
  async #codegen(nodeId: string, lane: ExecutorLane): Promise<Record<string, ContextValue> | null> {
    const { runId, journal } = this.#options
    const base = this.#row(nodeId)?.base_branch ?? this.#options.integrator.base(nodeId).branch
    const outcome = await runCodegen({
      steps: this.#workflow.codegen,
      cwd: lane.path,
      env: lane.env,
      logPath: (id) => journal.gateLogPath(runId, nodeId, codegenLogName(id)),
      ...(this.#options.codegenCache === undefined ? {} : { cache: this.#options.codegenCache }),
      changedFiles: () => changedFiles({ lanePath: lane.path, base, touches: [] }),
      onResult: (run) => {
        journal.append({
          runId,
          nodeId,
          type: 'codegen_result',
          payload: {
            step: run.id,
            where: 'lane',
            status: run.status,
            exit_code: run.exitCode,
            duration_ms: run.durationMs,
            ...(run.skipped === undefined ? {} : { skipped: run.skipped }),
            ...(run.nondeterministic === true ? { nondeterministic: true } : {}),
          },
        })
      },
    })
    const red = (id: string, exitCode: number, status: string, logRef: string): Record<string, ContextValue> => {
      const tree = treeHashOf(lane.path)
      return {
        id,
        exit_code: exitCode,
        status,
        cached: false,
        log_ref: logRef,
        codegen: true,
        ...(tree === undefined ? {} : { tree }),
      }
    }
    const failed = outcome.failed
    if (failed !== null) return red(codegenGateId(failed.id), failed.exitCode, failed.status, failed.logPath)
    try {
      await commitOutputs(lane.path, outcome.changed, codegenMessage(outcome.runs))
    } catch (error) {
      // Git's own words, redacted (`GitCommandError`), in the log a fixer reads.
      const logPath = journal.gateLogPath(runId, nodeId, codegenLogName('commit'))
      writeFileSync(logPath, `${error instanceof Error ? error.message : String(error)}\n`)
      return red(codegenGateId('commit'), 1, 'failed', logPath)
    }
    return null
  }

  /** A command gate, in the node's lane, with the cache in front. */
  async #commandGate(
    nodeId: string,
    gateId: string,
    gate: CommandGate,
    lane: ExecutorLane,
    logPath: string,
    fresh = false,
    full = false,
  ): Promise<GateRun> {
    // The line that runs: the gate's scoped form when the run gates phases
    // narrowed and the gate has one, its full `cmd` otherwise. Resolved per run
    // of the gate, because the files the lane changed move with every fix.
    const node = this.#node(nodeId)
    const choice = await choosePhaseGate(gate, full ? 'full' : this.#workflow.defaults.gate_scope, {
      lanePath: lane.path,
      base: this.#row(nodeId)?.base_branch ?? this.#options.integrator.base(nodeId).branch,
      touches: node?.touches ?? [],
    })
    const effective = choice.gate
    return await this.#gate(
      gateId,
      lane,
      {
        gateId,
        gate: effective,
        cwd: lane.path,
        env: lane.env,
        logPath,
        // At the spawn, not here: the scheduler already holds this gate's
        // pools, but the cache sits in between and a hit must not announce a
        // start it never made.
        onStart: () => {
          this.#options.journal.append({
            runId: this.#options.runId,
            nodeId,
            type: 'gate_started',
            // Which form ran and why: a cold lane's full run and a scoped
            // run of the same gate cost an order of magnitude apart.
            payload: { gate: gateId, form: choice.form, ...(choice.why === undefined ? {} : { why: choice.why }) },
          })
        },
      },
      fresh,
    )
  }

  /**
   * The cache composed around `executeGate` rather than around `runGate` — see
   * the module comment. A hit never reaches the runner at all, which is the
   * point: the scheduler already holds the pools, but a real run's cost is the
   * gate command, not the lease.
   *
   * `fresh` skips the lookup — a triage rerun (§17.5) and a stall rerun
   * (§13.4) both exist to ask the same tree again, and the cache would answer
   * with the failure they are doubting. It drops the entry first, as
   * `runGateCached` does for `--no-cache`, and stores after, so the fresh
   * verdict is the one the next lookup gets — and a fresh run that times out
   * leaves no stale verdict behind.
   *
   * `'red'` replays a green hit and re-runs a red one — the merged base's
   * gates (`#baseGates`). See there for why.
   */
  async #gate(
    gateId: string,
    lane: ExecutorLane,
    options: Omit<RunGateOptions, 'pools'>,
    fresh: boolean | 'red' = false,
  ): Promise<GateRun> {
    const cache = this.#options.cache
    if (cache === undefined) return { result: await executeGate(options), cached: false }

    const treeHash = laneTreeHash(lane.path)
    const config = gateConfigKey(options.gate)
    if (fresh === true) {
      cache.invalidate(gateId, treeHash)
    } else {
      const hit = cache.lookup(gateId, treeHash, config)
      if (hit !== undefined && !(fresh === 'red' && hit.status !== 'passed')) {
        return { result: hit, cached: true, tree: treeHash }
      }
      if (hit !== undefined) cache.invalidate(gateId, treeHash)
    }
    const result = await executeGate(options)
    cache.store(treeHash, config, result)
    return { result, cached: false, tree: treeHash }
  }

  /**
   * A judge gate (§17.4): the lane's diff, asked of the operator's classifier.
   *
   * Cached on the same key shape as a command gate, with the resolved question
   * and the adapter standing in for the command. Only an *answered* question is
   * stored: an unavailable classifier is a fact about the network, not about
   * the tree, and caching it would make one outage that tree's verdict.
   */
  async #judgeGate(
    nodeId: string,
    gateId: string,
    gate: JudgeGate,
    lane: ExecutorLane,
    logPath: string,
    fresh = false,
  ): Promise<GateRun> {
    const { judge } = gate
    const question =
      judge.question ??
      resolveBrief(lane.path, nodeId, judge.question_ref as string, `gates.${gateId}.judge.question_ref`)
    const adapter = this.#options.systemOne?.adapter
    const cache = this.#options.cache
    const key = judgeCacheKey(judge, question, adapter?.id ?? 'none')
    const treeHash = cache === undefined ? undefined : laneTreeHash(lane.path)

    if (cache !== undefined && treeHash !== undefined) {
      if (fresh) {
        cache.invalidate(gateId, treeHash)
      } else {
        const hit = cache.lookup(gateId, treeHash, key)
        if (hit !== undefined) return { result: hit, cached: true, tree: treeHash }
      }
    }

    this.#options.journal.append({
      runId: this.#options.runId,
      nodeId,
      type: 'gate_started',
      payload: { gate: gateId },
    })
    const ran = await runJudgeGate({
      gateId,
      judge,
      question,
      lanePath: lane.path,
      base: this.#row(nodeId)?.base_branch ?? this.#options.integrator.base(nodeId).branch,
      logPath,
      adapter,
    })
    this.#judged(nodeId, 'gate', gateId, ran.judgement)
    if (cache !== undefined && treeHash !== undefined && ran.judgement.outcome === 'answered') {
      cache.store(treeHash, key, ran.result)
    }
    return { result: ran.result, cached: false, ...(treeHash === undefined ? {} : { tree: treeHash }) }
  }

  /**
   * Journals one gate's verdict and returns the exit code a guard reads.
   *
   * The result reaches the journal; the output does not. §13.6's
   * missing-dependency finding needs to know that *this* gate failed and later
   * passed, which is a fact about ids and an exit code — the lines the gate
   * printed stay in `log_ref`'s file, and nothing here reads them. The duration
   * rides along for the same reason and is the same kind of fact: a number the
   * runner measured, about the gate and not about what it printed. A cached hit
   * reports the duration of the run that filled the cache, which is what makes
   * a cheap hit distinguishable from a cheap gate.
   */
  #recordGate(nodeId: string, gateId: string, result: GateResult, cached: boolean): number {
    const exitCode = result.status === 'passed' ? 0 : (result.exitCode ?? TIMEOUT_EXIT)
    this.#options.journal.append({
      runId: this.#options.runId,
      nodeId,
      type: 'gate_result',
      payload: {
        gate: gateId,
        exit_code: exitCode,
        status: result.status,
        duration_ms: result.durationMs,
        cached,
        ...(result.timeout === undefined
          ? {}
          : {
              timeout: {
                quiet_ms: result.timeout.quietMs,
                output_bytes: result.timeout.outputBytes,
                ...(result.timeout.load1m === undefined ? {} : { load_1m: result.timeout.load1m }),
                cpus: result.timeout.cpus,
              },
            }),
        ...(result.containersStopped === undefined ? {} : { containers_stopped: result.containersStopped }),
        ...(result.orphanCheck === undefined ? {} : { orphan_check: result.orphanCheck }),
      },
    })
    // And again in the node's transcript, which is where somebody reading
    // what happened to this phase actually looks. The gates were the one
    // thing missing from it: four agents' output in order, and no sign of
    // the thing that judged them. Identifiers and an exit code only — the
    // gate's output stays in `logPath`'s file, which the node endpoint
    // already serves (§11).
    this.#options.journal.appendTranscript(this.#options.runId, nodeId, {
      type: 'gate_run',
      gate: gateId,
      exitCode,
      status: result.status,
      cached,
      by: { role: GATE_ROLE },
    })
    return exitCode
  }

  /** One `system_one_judged` row. Labels, scores and ids — never what was judged. */
  #judged(nodeId: string, judge: SystemOneJudge, subject: string, judgement: Judgement): void {
    this.#options.journal.append({
      runId: this.#options.runId,
      nodeId,
      type: 'system_one_judged',
      payload: {
        judge,
        subject,
        adapter: this.#options.systemOne?.adapter.id ?? null,
        outcome: judgement.outcome,
        decision: judgement.decision,
        ...(judgement.top === undefined ? {} : { top: judgement.top }),
        ...(judgement.score === undefined ? {} : { score: judgement.score }),
        ...(judgement.latencyMs === undefined ? {} : { latency_ms: judgement.latencyMs }),
      },
    })
  }

  // -------------------------------------------------------------------------
  // git_* and open_pr — the `Integrator`'s, on the node's derived base
  // -------------------------------------------------------------------------

  /**
   * The phase branch, cut at the dependency-derived base. `startNode` builds
   * the `integ-<id>` branch first where the node has several dependencies, so
   * `from` is only ever needed to override the topology rule deliberately.
   */
  async #branch(nodeId: string, params: Readonly<Record<string, unknown>>): Promise<EffectOutcome> {
    const { integrator } = this.#options
    const lane = this.#lane(nodeId)
    const branch = integrator.nodeBranch(nodeId)
    const from = params['from']

    // Whether this node has already been branched **in this run** — which is
    // the question, and which only the journal can answer. A phase branch's
    // name carries the plan id and not the run id, so an identically-named ref
    // left behind by an unrelated earlier run must still be cut fresh; a ref
    // this run assigned is the previous attempt, and resetting it is how a
    // retry used to erase the work it was meant to recover.
    const resume = this.#row(nodeId)?.branch === branch
    // Read before anything moves it. Computed after the checkout it would be
    // the *new* head, which is the one fact already recorded.
    const previousHead = await this.#head(lane.path, branch)

    if (typeof from === 'string') {
      await git(lane.path, resume ? ['checkout', branch] : ['checkout', '-B', branch, from])
    } else {
      await this.#integration(async () => {
        await integrator.startNode(nodeId, lane.path, resume)
        await this.#baseGates(nodeId)
      }, nodeId)
    }
    // The lane's dependencies were installed for whatever tree it had before:
    // the run base, or a previous phase's. Outside the integration worktree's
    // queue, which this does not touch.
    await this.#options.refreshDependencies?.(lane, nodeId)

    this.#options.journal.append({
      runId: this.#options.runId,
      nodeId,
      type: 'node_assigned',
      payload: {
        branch,
        base_branch: typeof from === 'string' ? from : integrator.base(nodeId).branch,
        // What the branch pointed at when this attempt took it over. Null on a
        // first attempt. It is the one fact that makes a reset — this one or a
        // hand-rolled one — visible in the journal rather than only in a reflog
        // somebody has to know to read.
        previous_head: previousHead,
      },
    })
    return {}
  }

  /** The branch's tip, or null where it does not exist yet. */
  async #head(lanePath: string, branch: string): Promise<string | null> {
    const lines = await gitLines(lanePath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]).catch(() => [])
    return lines[0] ?? null
  }

  /**
   * A named branch is merged straight into whatever the integration worktree
   * has checked out. With no `branch` this is the node's own phase branch, and
   * the merge that matters for it is its **wave** merge — §6's "on done: … maybe
   * build wave branch". So the wave branch is built by whichever node in the
   * wave finishes last, and every earlier one is a no-op: `mergeWave` merges
   * the whole wave in plan order, and a wave built twice would merge branches
   * that are not ready yet.
   */
  async #merge(nodeId: string, params: Readonly<Record<string, unknown>>): Promise<EffectOutcome> {
    const named = params['branch']
    if (typeof named === 'string') {
      await this.#integration(async () => {
        const cwd = this.#options.integrationPath
        try {
          await git(cwd, ['merge', '--no-ff', '--no-edit', named])
        } catch (error) {
          // No fixer reaches a named merge, so a conflict here is a failure,
          // and the merge it left must not outlive it: every other phase's
          // base and wave is built in this worktree.
          await gitOk(cwd, ['merge', '--abort'])
          throw error
        }
      })
      return {}
    }

    const wave = this.#waves.get(nodeId)
    if (wave === undefined) return {}
    // Both answers from one reading of the plan, taken synchronously: whether
    // the wave is complete, and which branches make it up. The merge itself is
    // queued behind the integration worktree and an amendment can land before
    // it runs, so deriving the membership later would let the wave that was
    // declared complete and the wave that is merged be different sets. Every
    // wave's membership is read here, because this turn may build more than
    // its own (`#buildWaves`).
    const plan = this.#wavePlan()
    if (!this.#lastOfWave(nodeId, plan.get(wave) ?? [])) return {}
    // Marked before the queue, so a turn ahead of this one leaves the wave to it.
    this.#queuedBuilds.add(wave)
    // Read with the membership, for the same reason: the plan this node counted
    // its wave against is the plan whose last wave this is or is not.
    const final = this.#finalWave()
    let built: readonly number[] = []
    try {
      await this.#integration(async () => {
        this.#queuedBuilds.delete(wave)
        built = await this.#buildWaves(nodeId, wave, plan)
      }, nodeId)
    } catch (error) {
      // A harness refusing the fixer is capacity, and the scheduler waits it
      // out where it waits out every other refusal.
      if (error instanceof Error && error.name === 'ConflictFixerRefused') throw error
      this.#options.journal.append({
        runId: this.#options.runId,
        nodeId,
        type: 'wave_failed',
        payload: { wave, reason: error instanceof Error ? error.message : String(error) },
      })
      throw new WaveBuildError(wave, error)
    }
    // Opened by this node's own `open_pr`, not here. `git_merge` runs before
    // `open_pr` in the phase pipeline, so a plan PR opened now would be written
    // before the last phase's PR exists and could not list it.
    if (built.includes(final)) this.#planPrDue = { wave: final, by: nodeId }
    return {}
  }

  /**
   * Builds `wave`, after any earlier wave the run never built and before any
   * later one that completed while this one was missing. Returns the waves it
   * built.
   *
   * **Why a turn may build more than its own wave.** A wave is built by the
   * turn that completes it, and that used to be the whole rule. Two things
   * break it. A run that restarts mid-wave had its earlier arrivals counted in
   * memory only, so no phase was ever last and the wave was never built; and a
   * wave can complete before the wave under it does — a wave-6 phase depends on
   * *some* wave-5 phase, not all of them. Either way the next wave's build ran
   * `checkout -B wave-6 wave-5` against a branch that did not exist, and the
   * phase failed on git's exit 128, every retry, until somebody built `wave-5`
   * by hand. So a turn looks down first: a missing wave whose phases are all in
   * is built now, and one whose phases are not is left to its own last phase,
   * which then builds this one too on its way up.
   *
   * **"Built" is read from git, not remembered.** A wave is built when its
   * branch has the wave under it and every member's branch tip in its history,
   * and its last wave gate was not red. That survives a restart, holds for a
   * run journalled before `wave_built` existed, and says "not built" for
   * exactly the waves that need building again — one whose phase was retried
   * and moved its tip, or one under a wave that was rebuilt.
   *
   * A wave whose own completing turn is still queued behind the integration
   * worktree (`#queuedBuilds`) is left to that turn either way, so no wave is
   * built twice by two turns that both saw it complete.
   */
  async #buildWaves(
    nodeId: string,
    wave: number,
    plan: ReadonlyMap<number, readonly string[]>,
  ): Promise<readonly number[]> {
    const built: number[] = []
    for (let earlier = 1; earlier < wave; earlier += 1) {
      const members = plan.get(earlier) ?? []
      if (await this.#waveBuilt(earlier, members)) continue
      // Not complete, or complete with its own building turn still queued
      // behind this one: either way that turn builds it and then this wave.
      if (!this.#waveComplete(members) || this.#queuedBuilds.has(earlier)) {
        this.#options.journal.append({
          runId: this.#options.runId,
          nodeId,
          type: 'wave_deferred',
          payload: { wave, missing: earlier },
        })
        return built
      }
      await this.#buildWave(nodeId, earlier, members)
      built.push(earlier)
    }
    // Its own wave always: a retried phase expects the rebuild, and the wave
    // gates, that its failed attempt did not get.
    await this.#buildWave(nodeId, wave, plan.get(wave) ?? [])
    built.push(wave)
    for (let later = wave + 1; plan.has(later); later += 1) {
      const members = plan.get(later) ?? []
      // A later wave whose own completing turn is queued is that turn's to build.
      if (!this.#waveComplete(members) || this.#queuedBuilds.has(later)) break
      if (await this.#waveBuilt(later, members)) continue
      await this.#buildWave(nodeId, later, members)
      built.push(later)
    }
    return built
  }

  /** One wave: merge, the merged-tree gates, push, record. */
  async #buildWave(nodeId: string, wave: number, members: readonly string[]): Promise<void> {
    const result = await this.#options.integrator.mergeWave(wave, members, nodeId)
    await this.#waveGates(nodeId, wave, members, result.conflicts.length > 0)
    // Pushed, because the plan PR is opened from the last one and a PR needs
    // a head the forge has seen. The rest are pushed for the same reason the
    // skills always pushed them: they are what a person resuming or landing
    // the plan by hand starts from.
    await this.#pushFrom(this.#options.integrationPath, result.branch)
    this.#options.journal.append({
      runId: this.#options.runId,
      nodeId,
      type: 'wave_built',
      payload: { wave, members: [...members], conflicts: result.conflicts.length },
    })
  }

  /**
   * Whether `wave`'s branch already carries the wave under it and every
   * member's branch. Wave 1's base is the run's own base, which a mid-run
   * config commit moves; it is caught up at the next wave rather than
   * counted against this one.
   */
  async #waveBuilt(wave: number, members: readonly string[]): Promise<boolean> {
    const integrator = this.#options.integrator
    const cwd = this.#options.integrationPath
    const branch = integrator.waveBranch(wave)
    if (!(await gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]))) return false
    const parts = [
      ...(wave > 1 ? [integrator.waveBranch(wave - 1)] : []),
      ...members.map((member) => integrator.nodeBranch(member)),
    ]
    for (const part of parts) {
      if (!(await gitOk(cwd, ['merge-base', '--is-ancestor', part, branch]))) return false
    }
    return !this.#waveRed(wave)
  }

  /**
   * Whether the last thing the journal says about this wave is a red wave
   * gate. Such a branch has every member merged and is still not built: the
   * turn that merged it failed on the merged tree, and building on top of it
   * would carry the regression up.
   */
  #waveRed(wave: number): boolean {
    let red = false
    for (const event of this.#options.journal.events(this.#options.runId)) {
      const payload = event.payload as { wave?: number; exit_code?: number }
      if (payload.wave !== wave) continue
      if (event.type === 'wave_built') red = false
      else if (event.type === 'wave_gate_result' && payload.exit_code !== 0) red = true
    }
    return red
  }

  /**
   * The gates that run in full, once each, on the wave's merged tree in the
   * integration worktree.
   *
   * Two reasons for one, and the set is their union:
   *
   * - **The payback.** Under `gate_scope: scoped` each phase ran a gate
   *   narrowed to its own changes, and the full suite it skipped runs here,
   *   on every wave, whatever `wave_gates` says.
   * - **The cross-phase check** (`defaults.wave_gates`). Every phase is green
   *   on its own branch, and two parallel phases can still disagree — one
   *   observed wave had a signal sender omit a keyword argument its sibling's
   *   receiver required, and 22 tests failed on the merged tree that no gate
   *   ever ran on. This used to be declared out of scope; it is now paid for
   *   where it is cheapest to pay. `final` checks the last wave with every gate
   *   in the plan, before the plan PR opens, and any wave whose merge needed a
   *   conflict resolution — a resolution is new code nobody's gate saw.
   *   `every` checks every wave, which costs a full suite per wave and names
   *   the wave that introduced a disagreement. `off` is the old behaviour.
   *
   * Without the scheduler's pools, for `verify`'s reason: the node running this
   * is inside its own `integrate` step and may still hold the pool a suite
   * would ask for. Not cached either: a merge produces a tree no lane has had.
   *
   * Red fails the merge, and the wave: the node that built it parks on the
   * wave (`WaveBuildError`, `Scheduler.#waveMerge`) and the branch is left as
   * it is, every merge before the red one kept, for the retry.
   */
  async #waveGates(
    nodeId: string,
    wave: number,
    members: readonly string[],
    conflicted: boolean,
  ): Promise<void> {
    const ids = this.#waveGateIds(wave, members, conflicted).filter((gateId) => {
      const gate = this.#workflow.gates[gateId]
      return gate !== undefined && !isJudgeGate(gate)
    })
    // A member that added packages merged them into a worktree installed for
    // the tree before; every suite would fail on "Cannot find package".
    if (ids.length > 0) await this.#refreshIntegration(nodeId)
    for (const gateId of ids) {
      const gate = this.#workflow.gates[gateId]
      if (gate === undefined || isJudgeGate(gate)) continue
      const logName = `wave-${wave}-${gateId}`
      const logPath = this.#options.journal.runLogPath(this.#options.runId, WAVE_GATE_NODE, logName)
      // The longest silent stretch of an `integrate` step: a full suite on the
      // merged tree, with no agent and nothing else to show for minutes.
      const step = { step: 'wave_gate', wave, gate: gateId, log: logPath } as const
      this.#step(nodeId, { ...step, state: 'started' })
      const runAt = (log: string) => (chosen: CommandGate) =>
        executeGate({
          gateId,
          gate: chosen,
          cwd: this.#options.integrationPath,
          env: this.#options.integrationEnv ?? {},
          logPath: log,
        })
      const freshness = this.#options.integrationFreshness
      const once = (log: string) =>
        freshness === undefined
          ? runAt(log)(gate)
          : freshness.run(gateId, gate, this.#options.integrationPath, runAt(log))
      const result = await once(logPath)
        .then((first) =>
          this.#triaged(nodeId, gateId, first, () =>
            once(this.#options.journal.runLogPath(this.#options.runId, WAVE_GATE_NODE, logName)),
          ),
        )
        .catch((error: unknown) => {
          this.#step(nodeId, { ...step, state: 'finished', outcome: 'failed' })
          throw error
        })
      this.#step(nodeId, { ...step, state: 'finished', outcome: result.status === 'passed' ? 'ok' : 'failed' })
      const exitCode = result.status === 'passed' ? 0 : (result.exitCode ?? TIMEOUT_EXIT)
      this.#options.journal.append({
        runId: this.#options.runId,
        nodeId,
        type: 'wave_gate_result',
        payload: {
          wave,
          gate: gateId,
          exit_code: exitCode,
          status: result.status,
          duration_ms: result.durationMs,
          ...(result.orphanCheck === undefined ? {} : { orphan_check: result.orphanCheck }),
        },
      })
      // First red stops the wave, for `run_gate`'s reason: the merge fails on
      // this gate whatever the rest say, and they are full suites.
      if (exitCode !== 0) {
        const red = result.logPath
        throw new WaveGateError(wave, gateId, exitCode, red, gate.fresh_cmd === undefined && (await looksStale(red)))
      }
    }
  }

  /**
   * §17.5 for a gate on a merged tree: a red result the classifier calls flaky
   * or environmental is run again, up to `gate_triage.max_reruns`, before it
   * fails a wave or a base. Returns the last result, whose log is its own.
   *
   * It ran for a phase's own gates only. One observed run had the same kind of
   * flake fail a base gate, fail the attempt, and need an operator to forget
   * the cached verdict by hand, while the phase gate beside it was rerun and
   * passed. A timeout is not triaged here, as it is not for a phase's gate.
   */
  async #triaged(
    nodeId: string,
    gateId: string,
    first: GateResult,
    rerun: () => Promise<GateResult>,
  ): Promise<GateResult> {
    const config = this.#options.systemOne?.judges.gate_triage
    const adapter = this.#options.systemOne?.adapter
    if (first.status !== 'failed' || config === undefined || adapter === undefined) return first
    let result = first
    for (let attempt = 0; attempt < config.max_reruns; attempt += 1) {
      const sorted = await triageGateFailure({ config, adapter, logPath: result.logPath })
      this.#judged(nodeId, 'gate_triage', gateId, sorted.judgement)
      if (!sorted.rerun) break
      result = await rerun()
      if (result.status !== 'failed') break
    }
    return result
  }

  /**
   * The full gates on a multi-dependency phase's base, before the phase starts
   * on it: every command gate its dependencies declare, whole `cmd`, in the
   * integration worktree where `prepareBase` left the base checked out.
   *
   * A clean merge used to run nothing, so two dependencies that each passed
   * alone and broke together handed the phase a red tree, and its own scoped
   * gates — narrowed to what it changed — never looked. Cached on the merged
   * tree, so a retry on the same base is a hit, not a second suite. Red stops
   * the phase in its setup and names the gate and its log.
   *
   * **Only green is replayed.** A red verdict on the base is re-run when the
   * phase comes back to it, which is only ever a retry: the base's tree is the
   * dependencies' merge, and nothing in this phase can change it, so a cached
   * red answered every retry with the same failure. One observed run failed a
   * base gate once on a test that broke only near midnight, and seven retries
   * replayed that verdict until an operator ran `gate-cache invalidate`. A red
   * that is real costs one more suite per retry and says the same thing.
   */
  async #baseGates(nodeId: string): Promise<void> {
    const base = this.#options.integrator.base(nodeId)
    if (base.kind !== 'integration' || this.#workflow.defaults.base_gates === 'off') return
    const ids = [...new Set(base.nodes.flatMap((id) => this.#node(id)?.gates ?? []))].filter((gateId) => {
      const gate = this.#workflow.gates[gateId]
      return gate !== undefined && !isJudgeGate(gate)
    })
    const integration = this.#integrationPlace()
    if (ids.length > 0) await this.#refreshIntegration(nodeId)
    for (const gateId of ids) {
      const gate = this.#workflow.gates[gateId]
      if (gate === undefined || isJudgeGate(gate)) continue
      const logName = `base-${nodeId}-${gateId}`
      const logPath = this.#options.journal.runLogPath(this.#options.runId, WAVE_GATE_NODE, logName)
      const step = { step: 'base_gate', branch: base.branch, gate: gateId, log: logPath } as const
      this.#step(nodeId, { ...step, state: 'started' })
      // `'red'` replays only a green verdict; a triage rerun asks again
      // whatever the cache holds, and its verdict replaces the entry.
      const runAt = (log: string, fresh: boolean | 'red') => async (chosen: CommandGate) => {
        const ran = await this.#gate(gateId, integration, {
          gateId,
          gate: chosen,
          cwd: integration.path,
          env: integration.env,
          logPath: log,
        }, fresh)
        return { ...ran.result, cached: ran.cached }
      }
      const freshness = this.#options.integrationFreshness
      const once = (log: string, fresh: boolean | 'red') =>
        freshness === undefined
          ? runAt(log, fresh)(gate)
          : freshness.run(gateId, gate, integration.path, runAt(log, fresh))
      const result = await once(logPath, 'red')
        .then((first) =>
          this.#triaged(nodeId, gateId, first, () =>
            once(this.#options.journal.runLogPath(this.#options.runId, WAVE_GATE_NODE, logName), true),
          ),
        )
        .catch((error: unknown) => {
          this.#step(nodeId, { ...step, state: 'finished', outcome: 'failed' })
          throw error
        })
      const exitCode = result.status === 'passed' ? 0 : (result.exitCode ?? TIMEOUT_EXIT)
      this.#step(nodeId, { ...step, state: 'finished', outcome: exitCode === 0 ? 'ok' : 'failed' })
      if (exitCode !== 0) {
        const red = result.logPath
        const stale = gate.fresh_cmd === undefined && (await looksStale(red))
        throw new BaseGateError(nodeId, base.branch, gateId, exitCode, red, stale)
      }
    }
  }

  /** The integration worktree as a place to run a command: its path and environment. */
  #integrationPlace(): ExecutorLane {
    return { name: 'integration', path: this.#options.integrationPath, env: this.#options.integrationEnv ?? {} }
  }

  /** The integration worktree's dependencies, for the tree a merge just left there. */
  async #refreshIntegration(nodeId: string): Promise<void> {
    await this.#options.refreshDependencies?.(this.#integrationPlace(), nodeId)
  }

  /** Which gates `#waveGates` runs on this wave, in first-declared order. */
  #waveGateIds(wave: number, members: readonly string[], conflicted: boolean): readonly string[] {
    const { gate_scope: scope, wave_gates: mode } = this.#workflow.defaults
    const gatesOf = (ids: readonly string[]): string[] => ids.flatMap((id) => this.#node(id)?.gates ?? [])
    const own = gatesOf(members)
    const ids: string[] = []
    if (scope === 'scoped') {
      ids.push(
        ...own.filter((id) => {
          const gate = this.#workflow.gates[id]
          return gate !== undefined && !isJudgeGate(gate) && gate.scoped_cmd !== undefined
        }),
      )
    }
    if (mode === 'every' || (mode === 'final' && conflicted)) ids.push(...own)
    if (mode !== 'off' && wave === this.#finalWave()) {
      ids.push(...gatesOf(this.#workflow.nodes.map((node) => node.id)))
    }
    return [...new Set(ids)]
  }

  /** The highest wave in the plan as it stands — the branch carrying every phase. */
  #finalWave(): number {
    let last = 0
    for (const wave of this.#waves.values()) last = Math.max(last, wave)
    return last
  }

  /** Every wave's phases, in plan order — the tie-break every merge order uses. */
  #wavePlan(): Map<number, string[]> {
    const plan = new Map<number, string[]>()
    for (const node of this.#workflow.nodes) {
      const wave = this.#waves.get(node.id)
      if (wave === undefined) continue
      plan.set(wave, [...(plan.get(wave) ?? []), node.id])
    }
    return plan
  }

  /**
   * Records that this node reached its merge, and answers whether it is the
   * last of its wave to do so.
   *
   * A member has arrived when it reached its merge **in this process**, or
   * when the journal calls it `done`. Neither alone is enough:
   *
   * - The statuses alone miss the siblings inside their own `integrate` step,
   *   which are still `running` — two nodes of one wave finishing together
   *   would each see the other unfinished and neither would build the wave.
   *   The in-memory count is taken synchronously, before any await, so the
   *   two cannot interleave.
   * - The in-memory count alone forgets every arrival before a restart. A
   *   `done` phase is not run again on a resume, so it never arrives again:
   *   one run that restarted three times never built waves 2 to 5, because in
   *   each some phases had merged before a restart and the rest after. A
   *   phase that was mid-merge when the process died is `pending` on the
   *   resume (`Scheduler.#seed`) and arrives again on its own.
   *
   * `members` is handed in rather than derived, so that the set this counts
   * against is exactly the set the merge will merge. A node an amendment adds
   * to this wave between the two readings would otherwise raise the bar here
   * and never be merged, and one it removes would lower the bar and then be
   * merged from a branch that was never cut.
   */
  #lastOfWave(nodeId: string, members: readonly string[]): boolean {
    this.#arrived.add(nodeId)
    // Counted against the same list the merge will use, rather than against a
    // size read separately: an amendment between the two readings would make
    // the wave "complete" at a count that no longer matches what is merged.
    return this.#waveComplete(members)
  }

  /** Every member arrived: merged in this process, or `done` in the journal. */
  #waveComplete(members: readonly string[]): boolean {
    if (members.length === 0) return false
    const done = new Set(
      this.#options.journal
        .nodes(this.#options.runId)
        .filter((row) => row.status === 'done')
        .map((row) => row.node_id),
    )
    return members.every((member) => this.#arrived.has(member) || done.has(member))
  }

  /**
   * Pushes the phase branch. A repository with no remote — every test repo,
   * and plenty of real ones — is a documented no-op, and a rejected push is
   * reported rather than thrown: hours of completed work must not be undone by
   * the reporting step, which is exactly why `openPullRequest` never throws.
   */
  async #push(nodeId: string): Promise<EffectOutcome> {
    const lane = this.#lane(nodeId)
    const remotes = await gitLines(lane.path, ['remote'])
    const remote = remotes[0]
    if (remote === undefined) return {}
    await gitOk(lane.path, [
      'push',
      '--set-upstream',
      remote,
      this.#options.integrator.nodeBranch(nodeId),
    ])
    return {}
  }

  /** One PR per node, on that node's own base. Never throws — see `pr.ts`. */
  async #openPr(nodeId: string, params: Readonly<Record<string, unknown>>): Promise<EffectOutcome> {
    const { integrator } = this.#options
    const base = integrator.base(nodeId)

    // `pull_requests: plan`: the plan PR is the only one, opened by whichever
    // phase builds the last wave. No phase PR means no facts for an `after_pr`
    // chore to work on, so those are skipped — which is the point.
    if (this.#workflow.defaults.pull_requests === 'plan') {
      await this.#openPlanPrIfDue(nodeId, params)
      return { facts: { pr: { opened: false } } }
    }

    // **A base nothing pushed is a PR nobody can open.** `git_push` pushes the
    // node's own branch and only that, so a phase based on an `integ-<id>`
    // branch — which is every phase with more than one dependency — asked the
    // forge to open against a ref it had never seen. `gh` refused, the refusal
    // was swallowed (see below), and the phase completed with no pull request
    // and nothing anywhere saying so. Exactly one node in the run that
    // surfaced this had two dependencies, and it was exactly the one with no PR.
    //
    // Only the integration branch: a `base_branch` is the operator's own and a
    // single-dependency base is another phase's branch, which that phase
    // pushed when it integrated — before this one could start, because it is a
    // dependency.
    if (base.kind === 'integration') {
      await this.#pushBranch(nodeId, base.branch)
      // **And the integration branch gets a PR of its own.** It used to be
      // pushed only so this phase's PR had something to target, and then
      // nothing targeted *it*: every PR stacked above it had no path to
      // `base_branch`, and landing the plan meant redoing the merges by hand.
      // Opened before the phase PR so the forge lists them in merge order.
      const node = this.#node(nodeId)
      const integration = await integrator.openIntegrationPr(nodeId, {
        draft: params['draft'] === true,
        text: composeIntegrationPrBody({
          nodeId,
          name: node?.name ?? nodeId,
          branch: base.branch,
          baseBranch: this.#workflow.base_branch,
          dependsOn: base.nodes,
          landing: this.#landing(),
        }),
      })
      if (integration !== null) this.#recordPr(nodeId, 'integration', integration)
    }

    const result = await integrator.openPr(nodeId, {
      draft: params['draft'] === true,
      text: this.#prText(nodeId),
    })

    // **Recorded rather than discarded.** `openPullRequest` never throws by
    // design — reporting a finished run is not the work the run did, and a
    // missing `gh` must not turn hours of completed phases into a failure — but
    // the result was then dropped on the floor, which turned "never fails" into
    // "never tells you". A PR that did not open is now as visible as one that
    // did, and the body's provenance with it: an operator reading a thin PR
    // should be able to see it was composed rather than written.
    this.#recordPr(nodeId, 'phase', result)

    await this.#openPlanPrIfDue(nodeId, params)

    // Stated as facts as well, for what follows in the same state: an
    // `after_pr` chore is handed the phase PR it is about, and is skipped when
    // there is none. The URL is the forge's own, not repository content.
    const number = result.url === undefined ? undefined : prNumberOf(result.url)
    return {
      facts: {
        pr: {
          opened: result.opened,
          ...(result.url === undefined ? {} : { url: result.url }),
          ...(number === undefined ? {} : { number }),
        },
      },
    }
  }

  /** The plan PR, when this node's merge built the last wave (`#planPrDue`). */
  async #openPlanPrIfDue(nodeId: string, params: Readonly<Record<string, unknown>>): Promise<void> {
    const { integrator, journal, runId } = this.#options
    if (this.#planPrDue?.by !== nodeId) return
    const { wave } = this.#planPrDue
    this.#planPrDue = null
    const plan = await integrator.openPlanPr(wave, {
      draft: params['draft'] === true,
      text: this.#planPrText(wave),
    })
    if (plan !== null) {
      journal.append({ runId, type: 'run_pr', payload: prPayload(plan) })
    }
  }

  #recordPr(nodeId: string, kind: 'phase' | 'integration', result: PrResult): void {
    const { journal, runId } = this.#options
    journal.append({ runId, nodeId, type: 'node_pr', payload: { kind, ...prPayload(result) } })
  }

  /**
   * The plan PR's body: every PR the plan needs, in an order that merges.
   *
   * Walked from the graph rather than from the journal, so a phase whose PR
   * did not open is still listed — as a gap somebody has to fill, which is the
   * point of listing it. The journal only supplies the URLs.
   */
  #planPrText(wave: number): PrText {
    const { integrator, journal, runId } = this.#options
    const urls = new Map<string, string>()
    const events = journal.events(runId)
    for (const event of events) {
      if (event.type !== 'node_pr' || event.payload.url === undefined) continue
      urls.set(`${event.payload.kind ?? 'phase'}:${event.nodeId}`, event.payload.url)
    }

    const ordered = [...this.#workflow.nodes].sort(
      (a, b) => (this.#waves.get(a.id) ?? 0) - (this.#waves.get(b.id) ?? 0),
    )
    const steps: PlanPrStep[] = []
    // Under `pull_requests: plan` there are no review units to list: every
    // phase would read as a PR that failed to open.
    const units = this.#workflow.defaults.pull_requests === 'plan' ? [] : ordered
    for (const node of units) {
      const base = integrator.base(node.id)
      if (base.kind === 'integration') {
        const url = urls.get(`integration:${node.id}`)
        steps.push({
          kind: 'integration',
          nodeId: node.id,
          head: base.branch,
          base: this.#workflow.base_branch,
          ...(url === undefined ? {} : { url }),
        })
      }
      const url = urls.get(`phase:${node.id}`)
      steps.push({
        kind: 'phase',
        nodeId: node.id,
        head: integrator.nodeBranch(node.id),
        base: base.branch,
        ...(url === undefined ? {} : { url }),
      })
    }

    const details = runAgentDetails(journal, runId)
    return composePlanPrBody({
      runId,
      planId: this.#workflow.id,
      baseBranch: this.#workflow.base_branch,
      head: integrator.waveBranch(wave),
      steps,
      unattended: unattendedDecisions(events).map((entry) => describeUnattended(entry, { details, published: true })),
      failedChores: failedChores(events),
    })
  }

  /** Pushes one branch to the lane's remote. Silent where there is no remote. */
  async #pushBranch(nodeId: string, branch: string): Promise<void> {
    await this.#pushFrom(this.#lane(nodeId).path, branch)
  }

  /** Pushes one branch from a checkout. Silent where there is no remote. */
  async #pushFrom(cwd: string, branch: string): Promise<void> {
    const remotes = await gitLines(cwd, ['remote'])
    const remote = remotes[0]
    if (remote === undefined) return
    await gitOk(cwd, ['push', remote, branch])
  }

  /**
   * What this phase's pull request says: the agent's own context file when
   * there is one, else a body composed from the run's record.
   *
   * Read from the lane rather than the integration worktree, because the lane
   * is where the phase worked and where an agent writing about its own change
   * would have put the file.
   */
  #prText(nodeId: string): PrText {
    const node = this.#nodes.get(nodeId)
    const planId = this.#options.workflow.id
    const written = readPrContext(this.#lane(nodeId).path, planId, nodeId)
    if (written !== null) return written
    if (node === undefined) throw new Error(`unknown node "${nodeId}"`)

    const events = this.#options.journal.events(this.#options.runId)

    // Last result per gate, in the order the node declared them: an early red
    // that a later round fixed is history, and the PR is about what landed.
    const finals = new Map<string, number>()
    for (const event of events) {
      if (event.type === 'gate_result' && event.nodeId === nodeId) {
        finals.set(event.payload.gate, event.payload.exit_code)
      }
    }
    // Counted in one pass rather than three filters, because `filter` does not
    // narrow the payload union for the `map` that follows it.
    let attempts = 1
    const conflicts: { paths: readonly string[]; rounds: number }[] = []
    for (const event of events) {
      if (event.type === 'node_error' && event.nodeId === nodeId) attempts += 1
      if (event.type === 'node_conflict' && event.nodeId === nodeId) {
        conflicts.push({ paths: event.payload.paths, rounds: event.payload.rounds })
      }
    }

    return composePrBody({
      nodeId,
      name: node.name,
      promptRef: node.prompt_ref,
      branch: this.#options.integrator.nodeBranch(nodeId),
      base: this.#options.integrator.base(nodeId).branch,
      dependsOn: node.depends_on.map((dep) => dep.node),
      gates: node.gates
        .filter((gate) => finals.has(gate))
        .map((gate) => ({ gate, exitCode: finals.get(gate) as number })),
      // One more than the failures recorded: an attempt that never failed
      // journals no `node_error`, so a clean phase counts 1.
      attempts,
      conflicts,
      touches: node.touches,
      landing: this.#landing(),
      leftOut: this.#leftOut(nodeId),
    })
  }

  /** How this plan lands: its final wave branch into `base_branch`. */
  #landing(): Landing {
    return {
      runId: this.#options.runId,
      planHead: this.#options.integrator.waveBranch(this.#finalWave()),
      baseBranch: this.#workflow.base_branch,
    }
  }

  /**
   * The phases a node's base leaves out: in its wave or earlier, and neither
   * its dependency nor its dependent. Its PR's CI runs without them, so a
   * failure in their area there is not its own (observed: a phase PR failed in
   * a test a sibling phase had already fixed on its own branch).
   */
  #leftOut(nodeId: string): readonly string[] {
    const wave = this.#waves.get(nodeId) ?? 0
    const deps = new Map(this.#workflow.nodes.map((node) => [node.id, node.depends_on.map((dep) => dep.node)]))
    const related = new Set<string>([nodeId, ...transitiveDependents(this.#workflow.nodes, nodeId)])
    const queue = [...(deps.get(nodeId) ?? [])]
    while (queue.length > 0) {
      const next = queue.shift() as string
      if (related.has(next)) continue
      related.add(next)
      queue.push(...(deps.get(next) ?? []))
    }
    return this.#workflow.nodes
      .filter((node) => !related.has(node.id) && (this.#waves.get(node.id) ?? 0) <= wave)
      .map((node) => node.id)
  }

  // -------------------------------------------------------------------------
  // write_tracking
  // -------------------------------------------------------------------------

  async #writeTracking(
    nodeId: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<EffectOutcome> {
    const raw = params['scope']
    const scope: TrackingScope = raw === 'run' || raw === 'wave' ? raw : 'phase'
    if (scope === 'phase') {
      // The lane's own file, on the phase branch — so it travels with the merge.
      await writeTrackingFile({
        cwd: this.#lane(nodeId).path,
        // `trackingPath`, never `join`: every one of these is a *git* path, and
        // `node:path`'s join puts a backslash in it on Windows (see
        // `tracking.ts`). The file was written and then never committed.
        relPath: trackingPath(this.#workflow, `phase-${nodeId}.md`),
        body: renderPhase(this.#phaseFacts(nodeId)),
        message: `tracking: phase ${nodeId}`,
      })
      return {}
    }

    // The conductor's two files, both in the integration worktree.
    const { runId, integrator, integrationPath } = this.#options
    const workflow = this.#workflow
    if (scope === 'run') {
      await this.#integration(() =>
        writeTrackingFile({
          cwd: integrationPath,
          relPath: trackingPath(workflow, 'run.md'),
          body: renderRun({
            runId,
            workflowId: workflow.id,
            baseBranch: workflow.base_branch,
            phases: workflow.nodes.map((node) => this.#phaseFacts(node.id)),
          }),
          message: `tracking: run ${runId}`,
        }),
      )
      return {}
    }

    const wave = this.#waves.get(nodeId) ?? 1
    await this.#integration(() =>
      writeTrackingFile({
        cwd: integrationPath,
        relPath: trackingPath(workflow, 'waves', `wave-${wave}.md`),
        body: renderWave({
          wave,
          branch: integrator.waveBranch(wave),
          merged: integrator
            .nodesAt(wave)
            .map((id) => ({ nodeId: id, branch: integrator.nodeBranch(id) })),
          conflicts: [],
        }),
        message: `tracking: wave ${wave}`,
      }),
    )
    return {}
  }

  #phaseFacts(nodeId: string): PhaseFacts {
    const node = this.#node(nodeId)
    const row = this.#row(nodeId)
    return {
      nodeId,
      wave: this.#waves.get(nodeId) ?? row?.wave ?? 1,
      status: row?.status ?? 'running',
      harness: node?.harness ?? this.#workflow.defaults.harness,
      lane: row?.lane ?? null,
      branch: this.#options.integrator.nodeBranch(nodeId),
      base: this.#options.integrator.base(nodeId).branch,
      dependsOn: node?.depends_on.map((dep) => dep.node) ?? [],
      gates: node?.gates ?? [],
    }
  }

  // -------------------------------------------------------------------------
  // notify
  // -------------------------------------------------------------------------

  /** Identifier plus a reason from a fixed vocabulary. Nothing else — see `notify.ts`. */
  async #notify(nodeId: string, text: unknown): Promise<EffectOutcome> {
    const reason = notifyReason(text)
    if (this.#options.attentionWatched === true && WATCHED_REASONS.has(reason)) return {}
    await this.#notifier.notify({
      scope: nodeId === '' ? 'run' : 'node',
      id: nodeId === '' ? this.#options.runId : nodeId,
      reason,
    })
    return {}
  }

  // -------------------------------------------------------------------------
  // Lookups
  // -------------------------------------------------------------------------

  #node(nodeId: string): Node | undefined {
    return this.#nodes.get(nodeId)
  }

  #row(nodeId: string): NodeRow | undefined {
    return this.#options.journal
      .nodes(this.#options.runId)
      .find((row) => row.node_id === nodeId)
  }

  /**
   * The lane the scheduler assigned, read back from the projection it wrote
   * (`node_assigned`). The scheduler does not put the lane in the guard
   * context — a lane path is not a fact a plan may branch on — and the journal
   * is the record it does keep.
   */
  #lane(nodeId: string): ExecutorLane {
    const name = this.#row(nodeId)?.lane
    if (name === null || name === undefined) {
      throw new Error(`node "${nodeId}" has no lane assigned`)
    }
    const known = this.#lanes.get(name)
    if (known === undefined) {
      // It used to fall back to `{ name, path: join(laneRoot, name), env: {} }`
      // — the right directory with **no environment**, which is this area's
      // recurring bug in miniature: a gate running against the wrong compose
      // project and no forked connection string, with nothing anywhere saying
      // a lane was missing. A guessed path is not worth what a silent empty
      // environment costs, so it is a refusal now.
      throw new Error(`node "${nodeId}" is in lane "${name}", which this executor was not given`)
    }
    return known
  }

  /** One `integration_step` row, filed against the node whose turn it is. */
  #step(nodeId: string, payload: IntegrationStepPayload): void {
    this.#options.journal.append({ runId: this.#options.runId, nodeId, type: 'integration_step', payload })
  }

  /** `work`, bracketed by its step's start and finish. */
  async #stepped<T>(
    nodeId: string,
    step: Omit<IntegrationStepPayload, 'state' | 'outcome'>,
    work: () => Promise<T>,
  ): Promise<T> {
    this.#step(nodeId, { ...step, state: 'started' })
    try {
      const result = await work()
      this.#step(nodeId, { ...step, state: 'finished', outcome: 'ok' })
      return result
    } catch (error) {
      this.#step(nodeId, { ...step, state: 'finished', outcome: 'failed' })
      throw error
    }
  }

  /**
   * Serializes work in the single integration worktree, first come first
   * served — except that a paused node is passed over until its pause is
   * lifted. One observed coordinator paused a phase queued behind the
   * worktree; the pause was only read between pipeline steps, the phase was
   * inside one, and it took the worktree forty-six minutes later and spent an
   * attempt there.
   */
  async #integration<T>(
    work: () => Promise<T>,
    nodeId: string | null = null,
    label: string | null = null,
    priority = false,
  ): Promise<T> {
    // Decided at the call, not when the work starts: two callers in one tick
    // must see each other, and the holder is whoever got here first.
    const queued = this.#integrationBusy || this.#integrationWaiting.length > 0
    const holder = queued ? this.#integrationHolder : null
    if (queued && nodeId !== null) this.#options.onIntegrationWait?.(nodeId, 'queued', holder)
    await new Promise<void>((start) => {
      // A priority hold goes in next, behind whoever holds the worktree now
      // and ahead of every phase waiting: a short command by hand should not
      // wait out a queue of full suites. Never ahead of another priority hold.
      const entry = { nodeId, label, priority, start }
      const at = priority ? this.#integrationWaiting.findIndex((waiting) => !waiting.priority) : -1
      if (at === -1) this.#integrationWaiting.push(entry)
      else this.#integrationWaiting.splice(at, 0, entry)
      this.#pumpIntegration()
    })
    if (queued && nodeId !== null) this.#options.onIntegrationWait?.(nodeId, 'granted', holder)
    // Who has the worktree, between its steps as well as during them.
    if (nodeId !== null) this.#step(nodeId, { step: 'hold', state: 'started' })
    let failed = true
    try {
      const result = await work()
      failed = false
      return result
    } finally {
      if (nodeId !== null) this.#step(nodeId, { step: 'hold', state: 'finished', outcome: failed ? 'failed' : 'ok' })
      this.#integrationBusy = false
      this.#integrationHolder = null
      this.#pumpIntegration()
    }
  }

  /** Lets the first waiter that is not paused in, when nothing holds the worktree. */
  #pumpIntegration(): void {
    // Pauses are read whether or not the worktree is free: a waiter paused or
    // resumed behind a long hold is reported when that happens, not when the
    // hold ends.
    for (const waiting of this.#integrationWaiting) {
      if (waiting.nodeId === null) continue
      if (this.#integrationPassedOver.has(waiting.nodeId)) {
        // Resumed while still in the queue, at the place it always had: said
        // so, or the journal goes on calling it paused until it is let in.
        if (!this.#integrationPaused(waiting.nodeId)) {
          this.#integrationPassedOver.delete(waiting.nodeId)
          this.#options.onIntegrationWait?.(waiting.nodeId, 'queued', this.#integrationHolder)
        }
        continue
      }
      if (this.#integrationPaused(waiting.nodeId)) {
        this.#integrationPassedOver.add(waiting.nodeId)
        this.#options.onIntegrationWait?.(waiting.nodeId, 'paused', this.#integrationHolder)
      }
    }
    if (this.#integrationBusy) return
    const index = this.#integrationWaiting.findIndex(
      (waiting) => waiting.nodeId === null || !this.#integrationPaused(waiting.nodeId),
    )
    if (index === -1) return
    const [next] = this.#integrationWaiting.splice(index, 1)
    if (next === undefined) return
    if (next.nodeId !== null) this.#integrationPassedOver.delete(next.nodeId)
    this.#integrationBusy = true
    this.#integrationHolder = next.nodeId ?? next.label ?? '?'
    next.start()
  }

  /**
   * What `nodeId`'s setup is built from (`EffectExecutor.setupInputs`): the run
   * base's tip, each branch its base merges at its tip, and the definitions of
   * the gates that run on that base. A setup that failed twice on the same
   * inputs will fail a third time; one whose dependency moved may not.
   */
  async setupInputs(nodeId: string): Promise<SetupInputs | null> {
    const node = this.#node(nodeId)
    if (node === undefined) return null
    const integrator = this.#options.integrator
    const branches = [
      integrator.runBase(),
      ...node.depends_on.map((dep) => integrator.nodeBranch(dep.node)),
    ]
    const gateIds = [...new Set(node.depends_on.flatMap((dep) => this.#node(dep.node)?.gates ?? []))]
    return await this.#inputsOf(branches, gateIds)
  }

  /** `EffectExecutor.waveInputs`: the wave under, every member's tip, the members' gates. */
  async waveInputs(nodeId: string): Promise<SetupInputs | null> {
    const wave = this.#waves.get(nodeId)
    if (wave === undefined) return null
    const integrator = this.#options.integrator
    const members = this.#wavePlan().get(wave) ?? []
    const branches = [
      integrator.runBase(),
      ...(wave > 1 ? [integrator.waveBranch(wave - 1)] : []),
      ...members.map((member) => integrator.nodeBranch(member)),
    ]
    return await this.#inputsOf(branches, [...new Set(members.flatMap((member) => this.#node(member)?.gates ?? []))])
  }

  /** Branch tips and gate definitions, as one key and a label of identifiers. */
  async #inputsOf(branches: readonly string[], gateIdsIn: readonly string[]): Promise<SetupInputs> {
    const tips: string[] = []
    for (const branch of branches) {
      const [tip] = await gitLines(this.#options.integrationPath, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}^{commit}`,
      ]).catch(() => [])
      tips.push(`${branch}@${tip === undefined ? '-' : tip.slice(0, 10)}`)
    }
    const gateIds = [...gateIdsIn].sort()
    const gates = createHash('sha256')
      .update(JSON.stringify(gateIds.map((id) => [id, this.#workflow.gates[id] ?? null])))
      .digest('hex')
      .slice(0, 10)
    const label = `${tips.join(', ')}; gates ${gates}`
    return { key: createHash('sha256').update(label).digest('hex'), label }
  }

  /** Who holds the integration worktree now: a node, a label (`coordinator`), or null. */
  integrationHolder(): string | null {
    return this.#integrationBusy ? this.#integrationHolder : null
  }

  integrationPause(isPaused: (nodeId: string) => boolean): () => void {
    this.#integrationPaused = isPaused
    return () => this.#pumpIntegration()
  }

  /**
   * The integration worktree's queue, for the one other thing that writes in
   * it: §9's rebase.
   *
   * There is one integration worktree and two writers. This executor merges
   * waves and prepares `integ-` bases in it; `amend/rebase.ts` moves `done`
   * branches in it while an amendment is being applied. Both run `checkout -B`,
   * and until now nothing sequenced them — an amendment is accepted whenever
   * the nodes it *blocks* are idle, which says nothing about whether some other
   * wave's merge is in flight in the same directory.
   *
   * Exposed rather than given a second queue of its own, because two queues
   * over one worktree serialize nothing. The third writer is a person or the
   * run coordinator working there by hand (`vinta-ai-maestro exec <run>
   * integration`), who holds it under `label` — the name a queued phase's
   * `node_wait` then gives as the holder.
   */
  async integration<T>(
    work: () => Promise<T>,
    nodeId: string | null = null,
    label: string | null = null,
    priority = false,
  ): Promise<T> {
    return await this.#integration(work, nodeId, label, priority)
  }
}

/** Convenience constructor, matching the shape the rest of the package uses. */
/** Reasons the attention watcher announces from the journal; a `notify` effect carrying one is redundant. */
const WATCHED_REASONS: ReadonlySet<string> = new Set([
  'waiting for the operator',
  'question waiting',
  'phase failed',
  'run failed',
  'run finished',
  'waiting on capacity',
])

export function createRunExecutor(options: RunExecutorOptions): RunEffectExecutor {
  return new RunEffectExecutor(options)
}

/** A PR result as the journal keeps it: no `message`, which quotes `gh`. */
function prPayload(result: PrResult): {
  opened: boolean
  base: string
  head: string
  url?: string
  reason?: 'unavailable' | 'failed'
} {
  return {
    opened: result.opened,
    base: result.base,
    head: result.head,
    ...(result.url === undefined ? {} : { url: result.url }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  }
}
