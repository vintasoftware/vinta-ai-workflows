/**
 * Starting a run, for whoever is hosting it.
 *
 * This used to be the middle of `cli/run.ts`, where it was inseparable from the
 * process that typed the command: the daemon was built by the run, so the run
 * could not outlive it, so closing a terminal threw away hours of agent work
 * with no way back. Everything below is the same composition with one thing
 * taken out of it — the decision about *who waits*.
 *
 * Three callers now share it, and the sharing is the point:
 *
 * - `run` starts a daemon, starts a run on it, and awaits the report.
 * - `POST /api/runs` starts a run on a daemon that is already up and answers
 *   with its id. Nobody awaits; the terminal that submitted it is irrelevant.
 * - `run --resume` / `POST /api/runs {"resume": id}` do either of the above
 *   against a run the journal already knows, rather than creating one.
 *
 * **Nothing here prints.** A daemon-hosted run has no stdout to print to, and a
 * composition that reached for `io` would be one the API could only call by
 * inventing a fake terminal. Refusals come back as values, the run's own
 * narration goes to the journal, and formatting is the caller's business.
 *
 * **What a resume is, exactly.** The journal is the run: node statuses,
 * branches, lanes and session ids all survive the process that wrote them, and
 * §8 leaves the worktrees standing. So resuming is not replay — it is the same
 * composition pointed at state that already exists. Finished phases stay
 * finished, their worktrees are adopted rather than recreated, and a phase that
 * was mid-turn when the process died runs again from the top of its pipeline,
 * because the turn it was in the middle of belonged to a process that is gone.
 */
import { liveGates, stopLiveGate } from '../gates/runner.ts'
import { readProcessTable } from '../platform/processes.ts'
import { nodeProcesses, stopNodeProcess, type ProcessSources } from '../processes/list.ts'
import { createGateGuard } from '../guard/guard.ts'
import { AdmissionControl } from '../admission/admission.ts'
import type { AmendRunner } from '../amend/amend.ts'
import type { Daemon, DaemonRun } from '../daemon/index.ts'
import { fixerControl, runControl } from '../daemon/index.ts'
import type { CoordinatorAuthority } from '../scheduler/index.ts'
import { takeovers } from '../daemon/pty.ts'
import { runDoctor, type DoctorReport } from '../doctor/index.ts'
import type { DoctorOverrides } from '../cli/doctor.ts'
import type { HarnessAdapter } from '../harness/adapter.ts'
import type { AgentPermission } from '../harness/permissions.ts'
import type { Journal, NodeRow } from '../journal/journal.ts'
import { LanePrepareError, prepareInfrastructure } from '../lanes/pool.ts'
import type { EffectExecutor } from '../pipeline/effects.ts'
import {
  postMortem,
  writePostMortem,
  type IntegrationWaveRecord,
} from '../postmortem/postmortem.ts'
import { defaultHostSlotsRoot, HostSlots } from '../resources/host-slots.ts'
import { ResourcePools } from '../resources/pools.ts'
import {
  AgentLeaseBroker,
  MAESTRO_RUN_ENV,
  MAESTRO_TOKEN_ENV,
  MAESTRO_URL_ENV,
} from '../resources/agent-leases.ts'
import { errorFields, stackFields, type Logger } from '../log/index.ts'
import { collectNodeUsage } from '../usage/usage.ts'
import { createScheduler, type RunReport } from '../scheduler/index.ts'
import type { Workflow } from '../types.ts'
import { laneRootFor } from '../cli/paths.ts'
import { liveBranches } from '../landing/live.ts'
import { projectSpec } from '../cli/project.ts'
import { defaultAdapters, provision, refusal, type HostWiring } from './host.ts'
import type { StackStop } from '../lanes/pool.ts'
import { startCoordinatorLoop, type CoordinatorLoop } from '../coordinator/loop.ts'
import { watchRunAttention, type RunAttentionWatch } from '../attention/run-watcher.ts'
import type { AttentionSink } from '../attention/sink.ts'
import type { ErrorFeed } from '../coordinator/errors.ts'
import { execHolder, execPort, type ExecPortOptions, resolveExecTarget } from '../coordinator/exec.ts'
import { startOrphanSweep } from '../lanes/orphans.ts'
import type { TriggerOptions } from '../coordinator/triggers.ts'
import { startConfigReloader, type ConfigReloader } from '../config/reload.ts'
import { commitOf, ensurePlanBranch, planBranchName } from './plan-branch.ts'
import { PROJECT_CONFIG_FILE, readFileAt } from '../config/project-config.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readSources, repoRelative, writeSources, type RunSources, type RunSourcesInput } from './sources.ts'
import { ensureLauncher, selfSource, withLauncherOnPath } from './launcher.ts'
import type { Monitor } from '../monitor/monitor.ts'
import type { SystemOne } from '../system-one/config.ts'
import { createPermissionJudge } from '../system-one/permission.ts'

export interface StartRunOptions {
  /** The frozen snapshot to execute. On a resume, read back from the journal. */
  readonly workflow: Workflow
  readonly runId: string
  readonly journal: Journal
  /** Already listening. This function never starts one — see the module note. */
  readonly daemon: Daemon
  readonly repoPath: string
  readonly permission: AgentPermission
  readonly onFailure?: 'stop' | 'retry' | 'ask'
  /** `run --coordinator-authority` (§9.2). Absent is `standard`. */
  readonly coordinatorAuthority?: CoordinatorAuthority
  readonly retries?: number
  /**
   * Milliseconds an unanswered *failure* question waits before retrying itself.
   * Absent waits for a person, which is what every run did before the flag.
   */
  readonly retryAfterMs?: number
  /**
   * Pick up a run the journal already holds instead of creating one.
   *
   * The caller has already established that the run exists and read its frozen
   * workflow back; what this changes here is the three things that would
   * otherwise destroy the work being resumed — the run is not re-created, the
   * lanes are adopted rather than provisioned over, and the scheduler is seeded
   * from the journal instead of starting every node `pending`.
   */
  readonly resume?: boolean
  /** Replaces the whole host composition. Tests and out-of-tree hosts. */
  readonly executor?: EffectExecutor
  readonly adapters?: Readonly<Record<string, HarnessAdapter>>
  readonly perLaneBytes?: number
  readonly waveResults?: () => readonly IntegrationWaveRecord[]
  /** Replaces the pool's `stopStacks`, for a host that composed none. Tests. */
  readonly stopStacks?: () => Promise<readonly StackStop[]>
  /**
   * The daemon's log, handed on to the scheduler this composes. Absent for a
   * host that wired none, and then nothing is written.
   */
  readonly logger?: Logger
  /**
   * Told what the start is doing, one line per step — the plan branch, then
   * each step of provisioning. The job prints these, which is what a terminal
   * waiting on `run` sees while lanes are built. Names and counts only.
   */
  readonly progress?: (message: string) => void
  /**
   * Builds the run's coordinator (`monitor/monitor.ts`), which the loop in
   * `coordinator/loop.ts` wakes when something goes wrong.
   *
   * Passed in rather than imported, because the factory lives in `cli/serve.ts`
   * and that module imports this one. It is also what makes the feature
   * optional in one place: a caller that supplies none gets no coordinator,
   * which is what every test host and every out-of-tree host wants. The same
   * factory instance should back the daemon's conversation endpoint, so the
   * operator and the wake-ups talk to one coordinator.
   */
  readonly monitorFor?: (runId: string) => Monitor | null
  /**
   * `--no-coordinator` (`--no-intervene`). Nothing wakes the coordinator; the
   * operator can still ask it things.
   */
  readonly intervene?: boolean
  /**
   * Builds where what this run needs a person for is announced (§9.1),
   * given how many things are open. The job passes the OS channel; a caller
   * that supplies none announces nothing, which is what every test host
   * wants. See `attention/run-watcher.ts`.
   */
  readonly attention?: (openCount: () => number) => AttentionSink
  /** How long an agent's question waits on the coordinator before a person is told anyway. */
  readonly agentQuestionWaitMs?: number
  /** Overrides what wakes the coordinator. Tests, and an operator who wants a tighter leash. */
  readonly watchdog?: Omit<TriggerOptions, 'now'> & { readonly tickMs?: number; readonly cooldownMs?: number }
  /** How many times this run may wake its coordinator. */
  readonly interventionBudget?: number
  /**
   * Errors maestro logs while this run is hosted (`coordinator/errors.ts`).
   * The coordinator is woken for them.
   */
  readonly errors?: ErrorFeed
  /**
   * The operator's classifier (§17), from `--system-one`. Absent: judge gates
   * answer as unavailable, no built-in judge runs, and `judged` is refused by
   * the preflight before this is reached.
   */
  readonly systemOne?: SystemOne
  /**
   * Told when an operator halts the run (`pause` / `stop`), before the drain
   * begins. The host's chance to say so, and to bound how long a cancel may
   * take to wind down.
   */
  readonly onHalt?: (mode: 'paused' | 'cancelled') => void
  /**
   * The layers a fresh run's workflow was resolved from. With them the run
   * keeps watching its plan branch and applies committed configuration changes
   * (`src/config/reload.ts`); without them — a test host, an out-of-tree one —
   * it runs the definition it was given and nothing moves it but an amendment.
   * A resume reads them back from the run's own directory instead.
   */
  readonly sources?: RunSourcesInput
  /** How often the plan branch is checked for new commits. */
  readonly configReloadMs?: number
  /**
   * How often idle lanes are swept for one-off containers nobody owns
   * (`lanes/orphans.ts`); 0 turns the sweep off. Five minutes by default.
   */
  readonly orphanSweepMs?: number
}

const DEFAULT_ORPHAN_SWEEP_MS = 5 * 60 * 1000

/**
 * `PATH` with the daemon's launcher first, under whichever spelling of the
 * variable this process has — Windows keeps it as `Path`, and an overlay that
 * added `PATH` beside it would leave the child with two.
 */
export function launcherPath(storeDir: string): Record<string, string> {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
  return { [key]: withLauncherOnPath(ensureLauncher(storeDir, selfSource()), process.env[key]) }
}

/**
 * §13.5's preflight, as its own step because its callers can afford to refuse
 * at different moments.
 *
 * It is *not* part of `startRun`, and that is deliberate. `run` must be able to
 * refuse having created nothing at all — no lane root, no store, not even a
 * journal — which means checking before it opens one. A daemon already has its
 * journal open before any request arrives, so the earliest it can refuse is
 * after. Folding the check into `startRun` would have quietly cost `run` the
 * stronger guarantee to give the daemon one it cannot have.
 *
 * Both callers run it; neither duplicates it.
 */
export interface PreflightOptions {
  readonly workflow: Workflow
  readonly repoPath: string
  /**
   * The run this preflight is for, when it is for a resume — set wherever
   * `startRun` is given `resume: true`, and nowhere else.
   *
   * Without it the doctor reads the resume's own lanes, still holding their
   * phase branches from the phase the kill interrupted, as leftovers of a
   * foreign run, and refuses the resume with a remedy that would delete them.
   */
  readonly resumeRunId?: string
  readonly doctor?: DoctorOverrides
  /** Checked by the doctor: a `judged` run needs a harness that can host it (§17.6). */
  readonly permission?: AgentPermission
  readonly systemOne?: SystemOne
  /** Told which check is running, so a slow `prepare_cmd` is not silence. */
  readonly progress?: (message: string) => void
}

export type PreflightResult =
  | { readonly ok: true; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly message: string; readonly report?: DoctorReport }

export async function preflightRun(options: PreflightOptions): Promise<PreflightResult> {
  const { workflow, repoPath } = options
  const project = projectSpec(workflow.project)

  try {
    // **Before the checks, not after them.** The hook's job is to make the
    // shared servers reachable and the preflight's is to check that they are;
    // in the other order the check reports the world as it was, and a project
    // that can bring its own stack up still fails to start.
    if (project.prepareCmd !== undefined) options.progress?.('running prepare_cmd…')
    await prepareInfrastructure(project, repoPath)
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof LanePrepareError
          ? `vinta-ai-maestro: ${error.message}`
          : 'vinta-ai-maestro: the project’s prepare_cmd could not be run.',
    }
  }

  options.progress?.('checking the environment (git, harnesses, docker, disk)…')
  const report = await runDoctor({
    workflow,
    repoPath,
    poolRoot: laneRootFor(repoPath),
    // Without this the compose check is dead: `needsCompose(undefined)` is
    // false, so a workflow with a compose-delivered database was preflighted as
    // though docker were irrelevant to it.
    project,
    ...(options.resumeRunId === undefined ? {} : { resumeRunId: options.resumeRunId }),
    ...(options.permission === undefined ? {} : { permission: options.permission }),
    ...(options.systemOne === undefined ? {} : { systemOne: options.systemOne }),
    ...options.doctor,
  })
  if (!report.ok) {
    return {
      ok: false,
      message: 'vinta-ai-maestro: refusing to start — this environment cannot run this workflow.',
      report,
    }
  }

  const warnings = report.checks
    .filter((check) => check.status === 'warn')
    .map((check) => `vinta-ai-maestro: ${check.label}`)
  if (options.resumeRunId === undefined) {
    const drift = await uncommittedConfig(repoPath, workflow)
    if (drift !== null) warnings.push(drift)
  }
  return { ok: true, warnings }
}

/**
 * A run starts from the configuration in the checkout and from then on follows
 * its plan branch. When the two differ, the first config commit on the branch
 * re-resolves from the committed file and the uncommitted edits quietly stop
 * applying — worth saying at the one moment it can still be fixed.
 */
async function uncommittedConfig(repoPath: string, workflow: Workflow): Promise<string | null> {
  try {
    const branch = planBranchName(workflow.id)
    const ref = (await commitOf(repoPath, `refs/heads/${branch}`)) ?? workflow.base_branch
    const committed = await readFileAt(repoPath, ref, PROJECT_CONFIG_FILE)
    let local: string | null = null
    try {
      local = await readFile(join(repoPath, PROJECT_CONFIG_FILE), 'utf8')
    } catch {
      local = null
    }
    if (local === committed) return null
    return (
      `vinta-ai-maestro: ${PROJECT_CONFIG_FILE} has changes that are not committed on ${branch}. ` +
      'The run starts with them; a later config commit on that branch is read as committed, ' +
      'and replaces them.'
    )
  } catch {
    return null
  }
}

/**
 * Why a run did not start. Identifiers and a message, never a tool's output
 * (§11) — `refusal` in `host.ts` is what keeps git's stderr out of this.
 *
 * There is no doctor report here: by the time `startRun` is reached the
 * preflight has already passed, because its caller ran it at the last moment it
 * could still refuse having built nothing. What can fail from here on is the
 * lane pool, and its own errors already name the lane and the step.
 */
export interface StartRunRefusal {
  readonly ok: false
  readonly message: string
}

export interface StartedRun {
  readonly ok: true
  readonly runId: string
  /** Registered on the daemon before this returns, so the UI is reachable at once. */
  readonly registered: DaemonRun
  /**
   * Settles when the run does, having already written the post-mortem and
   * closed this run's handles.
   *
   * The whole point of the split: `run` awaits it, the daemon does not. A
   * daemon-hosted run therefore tidies up after itself — nothing is waiting to
   * do it on the way out of a request that returned hours ago.
   */
  readonly finished: Promise<RunOutcome>
  /**
   * The process is ending on a signal. Kills every live agent turn and gate,
   * the fix round in progress and any merge standing in the integration
   * worktree, and ends the run `interrupted` — resumable, with nothing left
   * running behind it. Resolves once the kills are sent; `finished` settles
   * after the drain.
   */
  interrupt(): Promise<void>
}

export interface RunOutcome {
  /** `null` when the scheduler threw. The journal is intact either way. */
  readonly report: RunReport | null
  /** Where §13.6's artifact was written, or `null` when it could not be. */
  readonly postMortem: string | null
  /** The compose stacks a `done` run stopped. Absent when it stopped none. */
  readonly stacks?: readonly StackStop[]
}

export type StartRunResult = StartedRun | StartRunRefusal

export async function startRun(options: StartRunOptions): Promise<StartRunResult> {
  const { workflow, runId, journal, daemon, repoPath, permission } = options
  const resume = options.resume === true
  const adapters =
    options.adapters ?? defaultAdapters(workflow, permission, repoPath, options.systemOne)
  const laneRoot = laneRootFor(repoPath)

  // The plan branch, before anything else is created: a refusal here — a
  // branch that diverged from its base — must leave the store as it found it.
  // An injected executor owns its own git, and gets no branch.
  let planBranch: { readonly branch: string; readonly head: string } | undefined
  if (options.executor === undefined) {
    let ensured
    options.progress?.(`preparing plan branch ${planBranchName(workflow.id)}…`)
    try {
      ensured = await ensurePlanBranch(repoPath, workflow.id, workflow.base_branch, { resume })
    } catch {
      return { ok: false, message: `vinta-ai-maestro: could not create the plan branch for "${workflow.id}".` }
    }
    if (!ensured.ok) return { ok: false, message: ensured.message }
    planBranch = ensured
  }

  // Freezes the snapshot and journals `run_started` plus one `node_registered`
  // per node — the log the projections are rebuilt from (§5.3). Skipped on a
  // resume, where all of that is already written: `createRun` would rewrite the
  // frozen workflow and reset every node row to `pending`, which is the precise
  // opposite of resuming.
  if (resume) {
    journal.append({ runId, type: 'run_resumed', payload: { attempt: attemptOf(journal, runId) } })
  } else {
    journal.createRun(runId, workflow)
  }

  let sources: RunSources | null = null
  if (planBranch !== undefined) {
    if (resume) {
      sources = readSources(journal, runId)
    } else if (options.sources !== undefined) {
      sources = {
        workflow_path: repoRelative(repoPath, options.sources.path),
        plan_branch: planBranch.branch,
        head: planBranch.head,
        authored: options.sources.authored,
        config: options.sources.config,
      }
      writeSources(journal, runId, sources)
    }
  }

  let host: HostWiring
  try {
    host =
      options.executor === undefined
        ? await provision({
            workflow,
            runId,
            journal,
            repoPath,
            laneRoot,
            adapters,
            // The lanes are still on disk from the attempt that died, and the
            // uncommitted work inside them is the thing being resumed.
            adopt: resume,
            ...(planBranch === undefined ? {} : { planBranch: planBranch.branch }),
            ...(options.systemOne === undefined ? {} : { systemOne: options.systemOne }),
            agentEnv: {
              [MAESTRO_URL_ENV]: daemon.url,
              // The agents' own token, never the operator's: it reaches the lease,
              // gate and hook routes and nothing that steers the run.
              [MAESTRO_TOKEN_ENV]: daemon.agentToken,
              [MAESTRO_RUN_ENV]: runId,
              // The daemon's own launcher first on PATH, so the lease and gate
              // verbs the prompts name resolve from inside every lane however
              // maestro was installed (`launcher.ts`).
              ...launcherPath(journal.root),
            },
            ...(options.perLaneBytes === undefined ? {} : { perLaneBytes: options.perLaneBytes }),
            ...(options.progress === undefined ? {} : { progress: options.progress }),
          })
        : { executor: options.executor, close: () => {} }
  } catch (error) {
    // The kind and the frames, which no refusal line can carry. Both callers
    // log `run.provision_failed` with the operator's sentence as `reason`, and
    // that sentence is deliberately short — so without this record a provision
    // failure had no `error` field, no stack, and nothing to grep for but prose.
    options.logger?.error('run.provision_failed', {
      run: runId,
      ...errorFields(error),
      ...stackFields(error),
    })
    return { ok: false, message: refusal(error, workflow, laneRoot) }
  }

  // Pools declared `scope: host` share slots with every other run on this
  // machine; the rest are this run's alone.
  const pools = new ResourcePools(workflow.resources, {
    hostSlots: new HostSlots({ root: defaultHostSlotsRoot(), run: runId }),
  })
  const agentLeases = new AgentLeaseBroker(pools, journal, runId)
  // The `gate` verb's route in. Absent for a host with no lanes, and then the
  // verb refuses rather than running a gate against a directory it guessed.
  const agentGates = host.gatesFor?.(pools, agentLeases)
  const admission = new AdmissionControl({
    journal,
    runId,
    // A starting hint, not a contract: O1 settles that the real ceiling is
    // discovered at runtime, so the lane count is as good a first guess as any.
    ceilings: Object.fromEntries(
      Object.keys(adapters).map((id) => [id, workflow.resources['lane']?.capacity ?? 1]),
    ),
  })

  const scheduler = createScheduler({
    workflow,
    runId,
    journal,
    pools,
    admission,
    adapters,
    executor: host.executor,
    laneRoot,
    ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
    ...(options.retryAfterMs === undefined ? {} : { retryAfterMs: options.retryAfterMs }),
    ...(options.coordinatorAuthority === undefined ? {} : { coordinatorAuthority: options.coordinatorAuthority }),
    // A conflict fixer is spawned outside the scheduler, and moves with it.
    onHarnessSwitched: (from, to, model) => {
      const adapter = adapters[to]
      if (adapter !== undefined) host.fixer?.reroute?.(from, { adapter, model })
    },
    // §9's take over, wired: the scheduler offers each live turn here and the
    // daemon's PTY channel resolves an `attach` against the same registry.
    takeovers,
    // What makes this a resume rather than a re-run: the node rows as the
    // interrupted process left them. Done phases stay done.
    ...(resume ? { resumeFrom: journal.nodes(runId) } : {}),
    // §8: a lane slot outlives the phase that used it, and the next phase must
    // not start in the last one's worktree or against its rows.
    ...(host.recycleLane === undefined ? {} : { recycleLane: host.recycleLane }),
    // A spare crew member's desk (`defaults.max_spare_crew`).
    ...(host.addLane === undefined ? {} : { addLane: host.addLane }),
    ...(host.seedLane === undefined ? {} : { seedLane: host.seedLane }),
    // The lane's isolation, reaching the process that needs it. Without this a
    // turn runs in the right directory with the wrong compose project.
    ...(host.laneEnv === undefined ? {} : { laneEnv: host.laneEnv }),
    // §15.2: an implementer keeps one worktree, so continuing across a phase is
    // safe as long as the agent is told which files moved under it.
    ...(host.laneDelta === undefined ? {} : { laneDelta: host.laneDelta }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    // A session's leftover commands lose their leases and their places in
    // line the moment the session ends, rather than when they finally exit.
    onTurnEnded: (nodeId, turnId) => {
      agentLeases.endTurn(nodeId, turnId)
      agentGates?.endTurn(nodeId, turnId)
    },
  })
  // A merge commit git refused is the operator's call, asked on the node whose
  // merge it is; `abort` is answered for them under `--retry-after`.
  host.bindCommitDecision?.((failure) => scheduler.decideCommit(failure))
  // A conflict fixer spawns outside admission, and asks it first.
  host.bindCapacity?.((harness) => admission.parked(harness))

  // §9's amend needs two things this composition owns: the integration worktree
  // a `done` node's branch is moved in, and the live scheduler that hands an
  // amended definition to its unstarted nodes.
  // The run's definition as it stands, which is not `workflow` after the first
  // amendment. The watchdog proposes against this: a supervisor holding the
  // snapshot the run started with would offer its second intervention against
  // a document its first one already replaced.
  let current = workflow

  const amend: AmendRunner | undefined =
    host.rebase === undefined
      ? undefined
      : {
          rebase: host.rebase,
          adopt: (amended: Workflow) => {
            current = amended
            // The host side first, deliberately. `Scheduler.adopt` ends by
            // waking the dispatch loop, and a node it dispatches on that wake
            // reaches the executor immediately — so an executor still holding
            // the old definition would serve the very first node the amendment
            // made runnable. Doing the passive side first costs nothing: no
            // work starts because the executor learned something.
            host.adopt?.(amended)
            scheduler.adopt(amended)
          },
          vet: (amended: Workflow) =>
            scheduler.vetAmendment(amended).map((issue) => ({ path: issue.path, message: issue.message })),
        }
  // The scheduler's own amendments (a desk escalated after review rejections)
  // reach the host the way an operator's do.
  if (amend !== undefined) scheduler.bindAmendRunner(amend)

  // §17.6: only under `judged`. A judge registered for any other mode would
  // answer a hook nobody installed, which is harmless and also meaningless.
  const permissionJudge =
    permission === 'judged' && options.systemOne !== undefined
      ? createPermissionJudge({ systemOne: options.systemOne, journal, runId })
      : undefined

  // Before the scheduler's drain, which waits for every node to reach a step
  // boundary: an agent turn queued in `with` or `gate` never reaches one by
  // itself. Its waits are answered with this code and its client tells the
  // agent to end the turn, which is the boundary. Nothing is lost — whatever
  // it was waiting to run is run again after the resume.
  const haltAgents = (mode: 'paused' | 'cancelled' | 'interrupted'): void => {
    const code = mode === 'paused' ? 'run_pausing' : 'run_stopping'
    agentLeases.halt(code)
    agentGates?.halt(code)
  }

  const names = execNames(host.laneNames ?? (() => []), () => journal.nodes(runId), runId)
  const exec =
    host.workspace === undefined
      ? undefined
      : execPort({
          workspace: host.workspace,
          ...(host.holdIntegration === undefined ? {} : { holdIntegration: host.holdIntegration }),
          ...(host.integrationHolder === undefined ? {} : { integrationHolder: host.integrationHolder }),
          ...names,
          // A command's leases and queued waits end with it, as a turn's do.
          onEnded: (holder, turn) => {
            agentLeases.endTurn(holder, turn)
            agentGates?.endTurn(holder, turn)
          },
        })

  // What a node is running, for the node view. Its lane and the integration
  // worktree are the host's, resolved the way `exec` resolves them.
  const workspace = host.workspace
  const processSources: ProcessSources | undefined =
    workspace === undefined
      ? undefined
      : {
          liveTurn: (nodeId) => scheduler.liveTurn(nodeId),
          lanePath: (nodeId) => {
            const lane = journal.nodes(runId).find((node) => node.node_id === nodeId)?.lane ?? null
            return lane === null ? null : (workspace(lane)?.path ?? null)
          },
          integrationPath: workspace('integration')?.path ?? null,
          integrationHolder: host.integrationHolder ?? (() => null),
          gates: liveGates,
          table: () => readProcessTable(),
          stopGate: stopLiveGate,
        }

  const registered: DaemonRun = {
    runId,
    control: runControl(scheduler),
    ...(processSources === undefined
      ? {}
      : {
          processes: {
            list: (nodeId) => nodeProcesses(processSources, nodeId),
            stop: (nodeId, pid) => stopNodeProcess(processSources, nodeId, pid),
          },
        }),
    coordinatorAuthority: options.coordinatorAuthority ?? 'standard',
    ...(host.fixer === undefined ? {} : { fixer: fixerControl(host.fixer, adapters) }),
    pools,
    admission,
    agentLeases,
    // The `gate` verb's route in. Absent for a host with no lanes, and then the
    // verb refuses rather than running a gate against a directory it guessed.
    ...(agentGates === undefined ? {} : { agentGates }),
    ...(host.gateCache === undefined ? {} : { gateCache: host.gateCache }),
    ...(amend === undefined ? {} : { amend }),
    ...(permissionJudge === undefined ? {} : { permissionJudge }),
    // `vinta-ai-maestro exec`: a command by hand in a lane or the integration
    // worktree, for the operator and the coordinator alike.
    ...(exec === undefined ? {} : { exec }),
    // `propagate` and `sync-base` while the run is live: made here, holding
    // the integration worktree's queue, so no merge of the run's own can
    // interleave with theirs.
    ...(host.holdIntegration === undefined
      ? {}
      : {
          branches: liveBranches({
            repoPath,
            laneRoot,
            plan: () => ({ id: current.id, baseBranch: current.base_branch }),
            phaseBase: (nodeId) => journal.nodes(runId).find((node) => node.node_id === nodeId)?.base_branch ?? null,
            hold: host.holdIntegration,
            ...(host.mergeBranch === undefined ? {} : { mergeBranch: host.mergeBranch }),
          }),
        }),
    // Read through `current`, so a gate retuned mid-run is guarded on the
    // command it runs now rather than the one the run started with.
    gateGuard: createGateGuard({ journal, runId, workflow: () => current }),
    halt: async (mode) => {
      options.onHalt?.(mode)
      haltAgents(mode)
      await scheduler.halt(mode)
      return scheduler.activity()
    },
  }
  daemon.register(registered)

  // The coordinator's clock (`coordinator/loop.ts`). Off unless a coordinator
  // was supplied and the operator did not say no.
  const coordinator = options.intervene === false ? null : (options.monitorFor?.(runId) ?? null)
  const loop: CoordinatorLoop | null =
    coordinator === null
      ? null
      : startCoordinatorLoop({
          journal,
          runId,
          workflow: () => current,
          coordinator,
          ...(options.watchdog === undefined ? {} : { triggers: options.watchdog }),
          ...(options.watchdog?.tickMs === undefined ? {} : { tickMs: options.watchdog.tickMs }),
          ...(options.watchdog?.cooldownMs === undefined ? {} : { cooldownMs: options.watchdog.cooldownMs }),
          ...(options.interventionBudget === undefined ? {} : { budget: options.interventionBudget }),
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        })
  if (loop !== null) options.errors?.listen((trigger) => loop.notify(trigger))

  // §9.1's OS channel, fired from the journal rather than from an effect, so
  // an agent's question and every scheduler park reach it, once each.
  let attention: RunAttentionWatch | null = null
  const sink = options.attention?.(() => attention?.open().length ?? 1)
  attention =
    sink === undefined
      ? null
      : watchRunAttention({
          journal,
          runId,
          sink,
          coordinator: loop !== null,
          ...(options.agentQuestionWaitMs === undefined ? {} : { agentQuestionWaitMs: options.agentQuestionWaitMs }),
        })

  // The plan branch's watcher. Off without an `AmendRunner` for the reason the
  // supervisor is, and off for a run that recorded no sources to re-resolve.
  const reloader: ConfigReloader | null =
    amend === undefined || sources === null
      ? null
      : startConfigReloader({
          repoPath,
          journal,
          runId,
          sources,
          workflow: () => current,
          // The live statuses too: a node the scheduler has just dispatched is
          // in flight a moment before the journal says so, and a reload that
          // pins started nodes must see it.
          runner: { statuses: () => registered.control.statuses, ...amend },
          ...(options.configReloadMs === undefined ? {} : { tickMs: options.configReloadMs }),
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        })

  // Containers a killed command outside maestro's own kills left running in a
  // lane nobody holds (`lanes/orphans.ts`). Only with lanes to sweep.
  const sweepMs = options.orphanSweepMs ?? DEFAULT_ORPHAN_SWEEP_MS
  const laneEnv = host.laneEnv
  const sweeper =
    sweepMs <= 0 || laneEnv === undefined || host.laneNames === undefined
      ? null
      : startOrphanSweep({
          everyMs: sweepMs,
          lanes: () =>
            (host.laneNames?.() ?? []).map((name) => ({ name, project: laneEnv(name).COMPOSE_PROJECT_NAME })),
          busy: (lane) => (names.holder?.(lane) ?? null) !== null || (exec?.holds(execHolder(lane)) ?? false),
          onStopped: (lane, count) =>
            journal.append({ runId, type: 'orphan_containers_stopped', payload: { lane, count } }),
        })

  // Started, not awaited. The promise carries its own teardown so that the one
  // caller who never looks at it — the daemon — still gets it.
  const finished = (async (): Promise<RunOutcome> => {
    try {
      const report = await scheduler.run()
      // A paused run has not ended in the sense §13.6 means: it will be picked
      // up again, and a post-mortem now would describe half of it as the whole.
      if (report.halted === 'paused' || report.halted === 'interrupted') return { report, postMortem: null }
      // `scheduler.run` journalled `run_ended`, which is the one moment a
      // post-mortem is true (§13.6).
      const postMortem = emitPostMortem(journal, runId, options.waveResults ?? host.waveResults)
      // A run that is done has nothing left to run in its lanes: their compose
      // stacks are stopped, volumes kept. A failed run keeps them up — it is
      // resumable, and its stacks are what someone debugging it will want.
      const stopStacks = options.stopStacks ?? host.stopStacks
      if (journal.run(runId)?.status !== 'done' || stopStacks === undefined) return { report, postMortem }
      const stacks = await stopStacks()
      if (stacks.length > 0) {
        journal.append({
          runId,
          type: 'stacks_stopped',
          payload: {
            stopped: stacks.filter((stack) => stack.stopped).map((stack) => stack.project),
            failed: stacks.filter((stack) => !stack.stopped).map((stack) => stack.project),
          },
        })
      }
      return { report, postMortem, stacks }
    } catch {
      return { report: null, postMortem: null }
    } finally {
      // Everything closed here is a handle this run opened. The lanes are
      // deliberately absent — see `HostWiring.close`.
      loop?.stop()
      attention?.stop()
      reloader?.stop()
      sweeper?.stop()
      admission.close()
      agentLeases.close()
      host.close()
    }
  })()

  return {
    ok: true,
    runId,
    registered,
    finished,
    interrupt: async () => {
      haltAgents('interrupted')
      await Promise.all([scheduler.halt('interrupted'), host.interrupt?.()])
    },
  }
}

/**
 * Which hosting process this is: 1 for the original, one more per resume.
 *
 * Counted off the log rather than kept in the `runs` row, for §5.3's reason —
 * dropping every projection and replaying reproduces it. Reading the whole
 * event list to count two kinds of row is affordable exactly once per process.
 */
/**
 * How `exec` names a run's worktrees: the resolution an operator's typed name
 * goes through, the list a refusal shows, and which phase a lane is running —
 * read fresh each time, because phases move between lanes as the run goes.
 */
function execNames(
  laneNames: () => readonly string[],
  rows: () => readonly NodeRow[],
  runId: string,
): Pick<ExecPortOptions, 'resolve' | 'targets' | 'holder'> {
  const phaseLanes = (): Map<string, string> =>
    new Map(rows().flatMap((row) => (row.status === 'running' && row.lane !== null ? [[row.node_id, row.lane]] : [])))
  const phaseIn = (lane: string): string | null =>
    [...phaseLanes()].find(([, name]) => name === lane)?.[0] ?? null
  return {
    resolve: (target) => resolveExecTarget(target, { runId, lanes: laneNames(), phaseLanes: phaseLanes() }),
    targets: () => [
      'integration',
      ...laneNames().map((name) => {
        const short = name.startsWith(`${runId}-`) ? name.slice(runId.length + 1) : name
        const phase = phaseIn(name)
        return `${name} (${short}${phase === null ? '' : `, phase ${phase}`})`
      }),
    ],
    holder: (target) => (target === 'integration' ? null : phaseIn(target)),
  }
}

function attemptOf(journal: Journal, runId: string): number {
  let resumes = 0
  for (const event of journal.events(runId)) {
    if (event.type === 'run_resumed') resumes += 1
  }
  // The original attempt, plus the ones already recorded, plus this one.
  return resumes + 2
}

/**
 * Writes `runs/<id>/postmortem.json` (§13.6), the artifact `plan-feature` reads
 * when planning the next feature in this repo.
 *
 * Never fatal. The run is over and its journal is intact by the time this runs;
 * failing because a derived report could not be written would throw away the
 * work in order to report on the reporting.
 */
function emitPostMortem(
  journal: Journal,
  runId: string,
  waveResults: (() => readonly IntegrationWaveRecord[]) | undefined,
): string | null {
  try {
    const integration = waveResults?.()
    const report = postMortem(journal, runId, {
      ...(integration === undefined ? {} : { integration }),
      // What a phase cost, for its `crew_substitutions` entries. Read from the
      // transcripts, which is why it is asked only for substituted phases.
      nodeCostUsd: (nodeId) => {
        const cost = collectNodeUsage(journal, runId, nodeId).totals.cost
        return cost.status === 'complete' ? cost.usd : cost.status === 'partial' ? cost.usdSoFar : null
      },
    })
    return writePostMortem(journal.root, report)
  } catch {
    return null
  }
}
