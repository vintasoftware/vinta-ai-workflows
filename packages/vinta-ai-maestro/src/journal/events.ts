/**
 * The event vocabulary.
 *
 * This is deliberately small. `events` is the only durable truth in the
 * journal, so every fact the `runs` and `nodes` projections hold must be
 * derivable from a fold over this union — if a field cannot be reconstructed
 * from these payloads, it does not belong in a projection.
 *
 * Separate from the store so the scheduler and the pipeline interpreter can
 * name events without pulling SQLite in behind them.
 */

/**
 * `paused` and `cancelled` are ends an operator chose, not ones the DAG
 * reached. `paused` is resumable and says so; `cancelled` is not, and
 * `--resume` refuses it exactly as it refuses `done`. `failed` stays what it
 * was: the run did not complete and nobody asked it to stop, which includes a
 * host process that died under it.
 */
/**
 * `interrupted` is a run whose process was ended by a signal: its agents were
 * killed, the integration worktree was left with no merge in progress, and
 * `--resume` picks it up. Before it existed a signal wrote `failed`, which
 * reads as the plan's verdict rather than the operator's terminal closing.
 */
export type RunStatus = 'running' | 'done' | 'failed' | 'paused' | 'cancelled' | 'interrupted'

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'waiting_on_capacity'
  | 'awaiting_human'
  | 'blocked'
  | 'done'
  | 'failed'

/**
 * §9.1's question, as it is journalled. The pause is the question — a bare
 * flag would survive a restart while the thing the operator has to answer
 * would not, which is the same as not surviving at all.
 */
export type HumanQuestionKind = 'confirm' | 'choice' | 'text' | 'agent'

export interface HumanQuestion {
  readonly question: string
  readonly kind: HumanQuestionKind
  readonly choices?: readonly string[]
  /** What the node view renders alongside the question. References, not content. */
  readonly context?: {
    readonly diffRef?: string
    readonly gateLogRef?: string
    readonly transcriptCursor?: number
  }
}

/** The scalar the answer re-enters the guard context with, as `human.answer`. */
export type HumanAnswer = string | number | boolean | null

/**
 * The §9 operations that steer a node. `take over` is a PTY attach, not an
 * event. `interrupt`, `reassign` and `step` move a phase to somebody else, or
 * to another step of its pipeline, without failing it.
 */
export type OperatorOp =
  | 'add_context'
  | 'redirect'
  | 'pause'
  | 'resume'
  | 'abort'
  | 'fresh'
  | 'interrupt'
  | 'reassign'
  | 'step'
  /** A failed phase run again. Journalled only when the coordinator retries, or a reason was given. */
  | 'retry'
  /** The coordinator left the phase's question to a person (`question_deferred`). */
  | 'defer'

/**
 * Which edge of a gate-pool acquisition a `gate_pool` event marks.
 *
 * All three are needed and none is redundant: `requested` → `granted` is the
 * queue time §13.3 asks for, and `granted` → `released` is the occupancy
 * window without which saturation cannot be computed at all. The scheduler
 * also writes a `leases` row at the grant, but that table is cleared on open
 * and its rows are deleted on release, so it carries no history — see the note
 * on `leases` in `journal.ts`.
 */
export type GatePoolPhase = 'requested' | 'granted' | 'released'

/**
 * Which edge of an agent-held lease an `agent_lease` event marks.
 *
 * Two, where `gate_pool` has three, and the missing one is `requested`. An
 * agent does not queue *here*: the daemon's lease endpoint answers "not yet"
 * on a short cycle and the client asks again, so a wait is a sequence of
 * requests that each entered and left the pool queue. A `requested` row per
 * hop would count polls, not waiting — and the one row that could honestly
 * mark the start of a wait is the client's, which this process never sees.
 */
export type AgentLeasePhase = 'acquired' | 'released'

/** Which System One judge a `system_one_judged` row came from. */
export type SystemOneJudge = 'gate' | 'gate_triage' | 'permission'

/** The gate runner's verdict, as journalled. Mirrors `GateStatus` in `gates/runner.ts`. */
export type GateStatus = 'passed' | 'failed' | 'timed_out'

/**
 * What became of one chore turn.
 *
 * `failed` and `skipped` are deliberately different words for two things a
 * reader has to be able to tell apart. A `failed` chore took a turn and the
 * turn went wrong — or, for a review chore, ended without the reviewer's
 * approval; a `skipped` one never ran, because the harness had no
 * capacity for it and the chore was not worth re-driving the phase over. Only
 * the first is a reason to go and read a transcript.
 */
export type ChoreStatus = 'ran' | 'failed' | 'skipped'

/** Whether a spawn continued its slot's session or started a new one (§15). */
export type SessionDisposition = 'reused' | 'fresh'

/**
 * Why a spawn started a fresh session instead of continuing one. A closed set,
 * because these rows are what make "reuse is not happening" diagnosable — a
 * free-text reason would be unqueryable, and a vendor's own words about a
 * session are prose this payload may not carry (§11).
 *
 * `no_slot` is the ordinary case and not a degradation: a `spawn_agent` that
 * names no `session` is asking for a cold turn, which is what every pipeline
 * authored before §15 does.
 */
export type SessionFreshReason =
  /** The effect named no slot. Today's default behaviour. */
  | 'no_slot'
  /** The slot has no entry yet — the first turn of a session has to be one. */
  | 'no_prior_session'
  /** This turn runs on a different harness than the one that opened the slot. */
  | 'harness_changed'
  /**
   * The node is in a different lane than the slot's session ran in. A capacity
   * refusal re-drives a node's whole pipeline in a fresh lane (§6.1, §15.2), and
   * a session resumed into a worktree it has never seen would be reasoning about
   * paths and file states that are no longer there.
   */
  | 'lane_changed'
  /** The harness cannot continue a session at all (`capabilities.resume`). */
  | 'no_resume_capability'
  /** The slot hit `defaults.max_session_turns` (§15.5). */
  | 'turn_ceiling'
  /** The session's context reached `defaults.max_session_context_tokens` (§15.5). */
  | 'context_ceiling'
  /**
   * The harness compacted the session: what it holds is a summary of what it
   * was told, and a continuation would assume the detail is still there.
   */
  | 'compacted'
  /**
   * The last fix round, deliberately handed to an agent that has not seen the
   * work (§15.5). The author already tried and failed; its assumptions are now
   * a liability rather than context.
   */
  | 'final_fix_round'
  /** The vendor no longer has the session; the spawn was retried cold (§15.4). */
  | 'stale_session'
  /**
   * The turn before this one ended without the model doing anything — no text,
   * no tool call — so its prompt never reached the agent, and this is the same
   * turn again, cold and with the whole brief (§15.4).
   */
  | 'empty_turn'
  /**
   * The member's previous phase failed. Its session is the context that failed
   * with it, and carrying that into the next phase propagates whatever wrong
   * turn it took — a cold start is cheaper than a poisoned one.
   */
  | 'prior_phase_failed'
  /**
   * An operator (or the coordinator) dropped the node's session (`node
   * fresh`): its next turn starts cold whatever the ledger would have
   * continued.
   */
  | 'operator_fresh'

/**
 * Why a phase went to somebody other than the member the plan named. A closed
 * set, for the same reason the one above is: a `substitute` row is how a run
 * comes in dearer than the roster predicted, and it is only answerable if the
 * row says which kind of substitution it was.
 *
 * Declared here rather than in `scheduler/crew.ts` so the payload's vocabulary
 * lives with the payload, exactly as `SessionFreshReason` does for the module
 * that decides it (`scheduler/sessions.ts` imports this file, not the reverse).
 */
export type CrewSubstituteReason =
  /**
   * The named member was working, and somebody at or above their tier covered
   * so the phase would not queue behind them. Costs what the plan budgeted:
   * the floor guarantees the cover was qualified, and `assignCrew` takes the
   * cheapest member who is.
   */
  | 'peer_busy'
  /**
   * The phase was promoted to a member who already holds a session it can
   * resume, ahead of a cheaper member who would have started cold (§15).
   *
   * The one substitution that is a deliberate overspend rather than the roster
   * absorbing load: the named member may well have been free. What it buys is
   * the context a cold session would have to rebuild before writing a line;
   * what it costs is the dearer model for the whole phase. Both halves are
   * real, which is why this is its own token instead of another `peer_busy`.
   */
  | 'warm_session'
  /**
   * The named member was busy, and the phase went to a spare taken on in their
   * image — same tier, same model, a worktree of its own (`max_spare_crew`) —
   * rather than to a member another pending phase is planned for, or to a wait.
   * Costs what the plan budgeted per token; what it adds is a worktree and a
   * cold session.
   */
  | 'spare_crew'

/**
 * Where the operation went. `sent` reached the live session; `queued` is
 * waiting for the node's next resume (§9's queue for harnesses that cannot
 * inject); `delivered` is that queue draining; `held` is a pause that reached
 * a node parked on a question — no timer answers it until a person does;
 * `ignored` is an operation on a node that has nothing for it to act on.
 */
export type OperatorDelivery = 'sent' | 'queued' | 'delivered' | 'held' | 'ignored'

/**
 * How one node's definition moved between the run's frozen snapshot and the
 * amendment proposed against it (§9's amend path).
 *
 * These are *classifications*, not content: an amendment is recorded as which
 * nodes changed and in what way, never as the prose that changed. The split
 * between the topology kinds (`dependency_*`, `base_branch_changed`,
 * `node_added`, `node_removed`) and the content kinds (everything else) is the
 * one that matters at apply time — topology moves a node's *base*, content
 * moves what its branch *contains*.
 */
export type AmendmentKind =
  | 'node_added'
  | 'node_removed'
  | 'dependency_added'
  | 'dependency_removed'
  /** Same dependency set, different order — §8 merges `integ-` in that order. */
  | 'dependency_reordered'
  | 'base_branch_changed'
  | 'gates_changed'
  | 'harness_changed'
  | 'model_changed'
  /** `nodes[].effort` — read per turn, so a running phase takes it at its next one. */
  | 'effort_changed'
  | 'pipeline_changed'
  /** Name, `prompt_ref`, `touches` or `max_fix_rounds` — the phase body. */
  | 'body_changed'
  /** The crew member the phase is assigned to (`nodes[].crew`). */
  | 'crew_changed'

/**
 * Who amended a run.
 *
 * `operator` covers every amendment that came from a person — the editor's
 * save, the API — and is the absence of the field on rows written before the
 * monitor could amend anything.
 *
 * `monitor` is the run tuning itself (`src/intervention/`). It is a separate
 * token rather than a flag because almost everything about an autonomous
 * amendment is answered by folding for it: whether the budget is spent,
 * whether this gate has already been retuned, whether a change about to be
 * made would undo one the monitor made itself. A `boolean` would answer all
 * three and read like an afterthought in the one place the history is audited.
 *
 * `config` is the project's configuration moving under the run: a commit on
 * the run's plan branch that changed `.vinta-ai-workflows.yaml` or the plan's
 * workflow file, re-resolved and applied (`src/config/reload.ts`). Not the
 * run's own decision and not a person's at the console, so it is neither of
 * the other two — and the intervention budget, which folds `monitor` rows only,
 * is not spent by it.
 *
 * `scheduler` is a rule the scheduler applies on its own, with the rule named
 * in the row's `rule`: today only escalating a phase's desk after repeated
 * review rejections (`defaults.escalate_after_rejections`).
 */
export type AmendmentAuthor = 'operator' | 'monitor' | 'coordinator' | 'config' | 'scheduler'

/**
 * Why the scheduler amended its own run. `review_rejections`: the phase's
 * review did not approve `rejections` times on `from`'s desk, so the phase
 * moved to `to`, the cheapest member of the next tier up.
 */
export interface AmendmentReason {
  readonly kind: 'review_rejections'
  readonly node: string
  readonly from: string
  readonly to: string
  readonly from_tier: number
  readonly to_tier: number
  readonly rejections: number
}

/**
 * Who reached a live run through its API. `operator` is a person — the UI,
 * the CLI from a terminal; `coordinator` is the run's coordinator agent
 * (`src/coordinator/`), which authenticates with a token of its own so that
 * what it may do, and what it did, never depends on it saying who it is.
 */
export type Actor = 'operator' | 'coordinator'

/** Who works a phase: a crew member when the run is staffed, and the harness and model its turns run on. */
export interface Assignee {
  readonly member?: string
  readonly harness: string
  readonly model: string
}

/** One node and one way it moved. Both fields are identifiers. */
export interface AmendmentChange {
  readonly node: string
  readonly kind: AmendmentKind
}

/** Events about a run as a whole. */
interface RunPayloads {
  /**
   * A command run by hand in a live run's worktree (`vinta-ai-maestro exec`).
   * The target, who ran it and how it ended; the command and its output are
   * repository content and are not recorded (§11).
   */
  workspace_exec: {
    readonly target: string
    readonly exit_code: number
    readonly duration_ms: number
    readonly by?: Actor
    /** The `--reason` it was run with, when it was given one. */
    readonly reason?: string
    /** The command's id, as `exec list` and `exec cancel` name it. */
    readonly id?: string
    /** Ended by `exec cancel` or by its client going away, rather than by itself. */
    readonly cancelled?: boolean
    /** `--priority`: queued for the integration worktree ahead of every phase waiting. */
    readonly priority?: boolean
  }
  /**
   * Gate results forgotten by hand (`vinta-ai-maestro gate-cache invalidate`,
   * §13.4): one gate's, for one tree or for every tree. `removed` is how many
   * entries went. Ids and a git object id only.
   */
  gate_cache_invalidated: {
    readonly gate: string
    /** The tree forgotten: the one named, or the one the gate's last cached failure was on. */
    readonly tree?: string
    /**
     * What was asked for: a named `tree`, `all` of them, or — the default —
     * the `last_failure`'s tree, which with no `tree` means none was cached
     * and nothing went. Absent on rows from before the default changed, where
     * no `tree` meant every tree.
     */
    readonly scope?: 'tree' | 'all' | 'last_failure'
    readonly removed: number
    /**
     * `--databases`: whether the gate's next integration-worktree run will
     * start from fresh state — false for a gate with no `fresh_cmd`.
     */
    readonly databases?: boolean
    readonly by?: Actor
    /** Why, in the caller's words. Payload, never a log field. The coordinator always gives one. */
    readonly reason?: string
  }
  /**
   * The conflict fixer's round, by hand (`fixer interrupt` / `fixer reassign`):
   * whether a round was running and was ended, who it ran on, and who fixes the
   * rounds after it. Harness and model ids, and the caller's reason.
   */
  fixer_operation: {
    readonly op: 'interrupt' | 'reassign'
    readonly ended: boolean
    readonly from?: { readonly harness: string; readonly model: string }
    readonly to?: { readonly harness: string; readonly model: string }
    readonly by?: Actor
    readonly reason?: string
  }
  /**
   * The run was asked to end early — `pause` drains it, `stop` cancels it —
   * by whom and why. `run_ended` records when it actually did.
   */
  run_halt_requested: {
    readonly mode: 'paused' | 'cancelled'
    readonly by?: Actor
    readonly reason?: string
  }
  /**
   * The run moved off a harness: every turn that would have run on `from` runs
   * on `to` with `model` from here on (`switch-harness`, or
   * `defaults.harness_fallbacks` when `from` ran out of quota — `cause`). The
   * phases it moved each have a `node_reassigned` row. Harness and model ids,
   * and the caller's reason.
   */
  harness_switched: {
    readonly from: string
    readonly to: string
    readonly model: string
    readonly by?: Actor
    /** Set when the run switched by itself; absent when a person or the coordinator did. */
    readonly cause?: 'harness_fallback'
    readonly reason?: string
  }
  /**
   * A run's own branches moved by hand while it ran: `propagate` carrying a
   * fix on a phase into the branches built from it, or `sync-base` bringing a
   * moved `base_branch` into the plan branch and every wave. Made in the job,
   * holding the integration worktree's queue. Branch names, the outcome and
   * any conflicted paths; nothing of their content.
   */
  branches_moved: {
    readonly op: 'propagate' | 'sync_base'
    readonly node?: string
    readonly moved: readonly string[]
    readonly outcome: 'done' | 'conflict' | 'held'
    readonly at?: string
    readonly paths?: readonly string[]
    readonly by?: Actor
  }
  /**
   * A finished run's compose stacks, stopped (`docker compose down`, volumes
   * kept). Projects only; `failed` are the ones that would not stop.
   */
  stacks_stopped: {
    readonly stopped: readonly string[]
    readonly failed: readonly string[]
  }
  /**
   * One-off compose containers found running in a lane no phase held, and
   * stopped (`lanes/orphans.ts`): what a killed command outside maestro's own
   * kills left behind. The lane and a count, never the container's command.
   */
  /**
   * A gate in the integration worktree ran its `fresh_cmd` instead of `cmd`
   * (`integration/fresh.ts`), and why: the tree moved anywhere but forward
   * since it last ran there, it had not run there in this process, its red
   * output read as a stale schema, or a conflict fixer reported the
   * environment stale.
   */
  integration_fresh_state: {
    readonly gate: string
    readonly reason:
      | 'tree_moved'
      | 'first_run'
      | 'stale_schema'
      | 'fixer_reported'
      | 'interrupted'
      | 'inputs_changed'
      | 'requested'
  }
  /**
   * A harness could not be reached (`network`: DNS, connection refused, a
   * gateway's 5xx) or its login lapsed (`auth`), and every phase on it waits in
   * place rather than failing (`harness/outage.ts`). Once per outage, at run
   * level: no phase is charged for it.
   */
  outage_started: {
    readonly harness: string
    readonly cause: 'network' | 'auth'
  }
  /** The first turn on the harness that completed after `outage_started`. */
  outage_ended: {
    readonly harness: string
    readonly cause: 'network' | 'auth'
    readonly duration_ms: number
  }
  /**
   * A lane whose recycle failed was taken out of the run and `replacement`
   * provisioned in its place; the phase that was handed it moved there without
   * being charged. The old lane is left on disk as it was. `unremovable` is
   * the paths git could not remove for want of permission, relative to the
   * lane, with their owner's uid (-1 when it could not be read): files a
   * container created as root in a bind-mounted worktree, typically.
   */
  /**
   * `project.lane_seed` caches copied into a lane it was handed without them:
   * each path, relative to the lane, and where it came from (a lane name,
   * `integration` or `checkout`). Paths only, never contents.
   */
  lane_seeded: {
    readonly node: string
    readonly lane: string
    readonly seeded: readonly { readonly path: string; readonly from: string }[]
  }
  /**
   * A worktree's dependencies were reinstalled because the tree checked out in
   * it has other dependency inputs (lockfiles) than it last installed for:
   * `changed` names them (the first twenty, paths only), `steps` what ran.
   * Filed against the node whose turn it was; a conflict verify's has none.
   */
  dependencies_refreshed: {
    /** `integration`, or the lane's name. */
    readonly where: string
    readonly changed: readonly string[]
    /** Command labels (`npm ci`, `pnpm install --frozen-lockfile (apps/web)`, `setup_cmd`), never `setup_cmd`'s text. */
    readonly steps: readonly string[]
    readonly status: 'ok' | 'failed'
    readonly exit_code: number | null
    readonly duration_ms: number
  }
  /**
   * A review chore left uncommitted changes in its lane; they were set aside
   * under `ref` and the lane put back at `HEAD` before the gates that follow.
   * Paths (the first twenty) and a count, never contents. Ignored files —
   * the lane's databases included — are not restored.
   */
  /**
   * `workflow.post_merge` ran on the files a clean merge combined: `clean`
   * (it changed nothing), `changed` (its changes were committed on top of the
   * merge) or `failed` (it exited non-zero; the merge stands, and the merged
   * tree's gates judge it). Counts and an exit code; its output is in the
   * integration worktree's `post-merge` gate log.
   */
  post_merge_result: {
    readonly node: string
    readonly status: 'clean' | 'changed' | 'failed'
    readonly files: number
    readonly changed: number
    readonly exit_code: number
  }
  review_left_lane_dirty: {
    readonly node: string
    readonly chore: string
    readonly ref: string
    readonly paths: readonly string[]
    readonly count: number
  }
  lane_unhealthy: {
    /** The phase that was handed the lane when its recycle failed. */
    readonly node: string
    readonly lane: string
    readonly replacement: string
    readonly stage: 'preserve' | 'worktree' | 'database' | 'reprovision'
    readonly unremovable?: readonly { readonly path: string; readonly uid: number }[]
  }
  orphan_containers_stopped: {
    readonly lane: string
    readonly count: number
  }
  /**
   * The run coordinator was woken (`coordinator/`). What woke it, as kinds and
   * identifiers, and how the turn ended; what it said and did is in its
   * conversation and in the events its actions wrote.
   */
  coordinator_woke: {
    readonly triggers: readonly { readonly kind: string; readonly node?: string; readonly gate?: string }[]
    readonly outcome: 'answered' | 'unavailable' | 'budget_spent'
  }
  run_started: { readonly workflow_id: string; readonly base_branch: string }
  run_ended: { readonly status: Exclude<RunStatus, 'running'> }
  /**
   * A run picked up again by a process that did not start it.
   *
   * Its own event rather than a second `run_started`, for a reason the
   * projection makes plain: `run_started` is an `INSERT OR REPLACE` carrying
   * `started_at`, so replaying it would move the run's start to whenever
   * someone last resumed it. A run that took three days across four processes
   * would report having begun on the last one, and every duration derived from
   * that row — the post-mortem's, the UI's — would be wrong by the length of
   * the outage.
   *
   * `attempt` counts *hosting* processes, not retries: 2 on the first resume.
   * It is what lets the history distinguish a phase that ran twice because it
   * failed from one that ran twice because the machine rebooted underneath it.
   */
  run_resumed: { readonly attempt: number }
  /**
   * An unfinished merge of this run's found standing in the integration
   * worktree — a pause, a stop or a kill caught it half-way, or a conflict was
   * left for a person and the phase was retried — taken down so it can be
   * redone (`Integrator.reclaim`, §8). Branch and ref names only: `kept` is
   * where whatever the merge had in its tree was saved, null when it could
   * not be.
   */
  integration_reclaimed: {
    readonly into: string
    readonly incoming: string
    readonly kept: string | null
  }
  /**
   * A plan-branch commit the run could not take, or could not take yet
   * (`src/config/reload.ts`). An applied one is a `workflow_amended` row with
   * `author: 'config'` and needs nothing more.
   *
   * `deferred` is a node §9 says is in flight: the commit is retried on the
   * next tick, and the row is written once per commit rather than per tick.
   * `refused` passes the commit over. `issues` are the same located messages a
   * refused amendment or an invalid workflow reports — ids and paths.
   */
  config_reload: {
    readonly source: string
    readonly outcome: 'deferred' | 'refused'
    readonly code: string
    readonly issues: readonly { readonly path: readonly string[]; readonly message: string }[]
  }
  /**
   * The plan-level PR: the final wave branch into `base_branch`, opened once
   * the last wave merges. `node_pr`'s fields, for `node_pr`'s reasons — and no
   * node, because it belongs to all of them.
   */
  run_pr: {
    readonly opened: boolean
    readonly base: string
    readonly head: string
    readonly url?: string
    readonly reason?: 'unavailable' | 'failed'
  }
  /**
   * §9's amend, as the run's own history: the reason a node's base moved.
   *
   * Deliberately *not* projected. The frozen snapshot on disk is the run's
   * definition and the `nodes` projection is folded out of `node_registered`,
   * `node_status` and `node_assigned` — all three of which an amendment emits
   * for the nodes it actually moves. This row is the audit trail beside them:
   * dropping every projection and replaying the log still reproduces the same
   * `runs` and `nodes` rows, which is the invariant §5.3 states.
   *
   * Every field is an identifier or a classification. `superseded` is the
   * run-relative path the previous snapshot was kept at, so the history points
   * at the old definition rather than carrying a copy of it.
   */
  workflow_amended: {
    /** 1 for the first amendment of a run, and one more for each after it. */
    readonly amendment: number
    readonly changes: readonly AmendmentChange[]
    /** The changed nodes plus their transitive dependents, topologically ordered. */
    readonly affected: readonly string[]
    /** Not-yet-started nodes that took the change immediately. */
    readonly applied: readonly string[]
    /** Already-`done` nodes rebased, in the order they were rebased. */
    readonly rebased: readonly string[]
    readonly superseded: string
    /**
     * Who made it. Absent on rows written before a run could amend itself,
     * which read as `operator` because that is what they all were.
     */
    readonly author?: AmendmentAuthor
    /**
     * What the amendment changed, as `gate:<id>` / `node:<id>` / `chore:<id>` /
     * `resource:<id>` / `crew:<id>` / `defaults.<field>` / `project` tokens.
     * On a `monitor` row they are the verbs' targets; on every other row they
     * are computed from the snapshot and the proposal. Absent on rows written
     * before operator rows carried them.
     *
     * A config reload reads them back to leave alone whatever a person or the
     * monitor already changed in this run (`src/config/reload.ts`): the
     * project's configuration is the layer *under* a run's own amendments,
     * and a commit to it must not quietly undo a retune somebody made.
     *
     * The cooldown is keyed on these, so they are journalled rather than
     * recomputed: the proposal that produced them is a file on disk beside the
     * run, and a policy that could only be enforced by reading it would stop
     * being enforced the moment that file was missing. Identifiers only — the
     * monitor's reasoning stays in the intervention record, where prose
     * belongs (§11).
     */
    readonly targets?: readonly string[]
    /** On a `config` row: the plan-branch commit the configuration was read at. */
    readonly source?: string
    /** On a `scheduler` row: the rule that made it, and its facts. Identifiers and counts. */
    readonly rule?: AmendmentReason
    /** Why, in the author's words. The coordinator always gives one. Payload, never a log field. */
    readonly reason?: string
  }
}

/** What a node is doing in the integration worktree (`integration_step`). */
export type IntegrationStepKind =
  | 'hold'
  | 'merge'
  | 'fix_round'
  | 'verify'
  | 'base_gate'
  | 'wave_gate'
  | 'push'
  | 'open_pr'

export interface IntegrationStepPayload {
  readonly step: IntegrationStepKind
  readonly state: 'started' | 'finished'
  /** The branch merged into, built, or pushed. */
  readonly branch?: string
  /** The phase whose branch is being merged. */
  readonly incoming?: string
  readonly wave?: number
  /** The gate a `verify` or `wave_gate` step ran — on `verify`, the one that went red. */
  readonly gate?: string
  /** A fix round, 1-based. */
  readonly round?: number
  /** Where the gate's output is. */
  readonly log?: string
  /** On `finished`: `ok`, a conflict a fixer settled (`resolved`), or `failed`. */
  readonly outcome?: 'ok' | 'resolved' | 'failed'
}

/**
 * Events about one node. `node_assigned` is a partial patch — the scheduler
 * learns a node's lane, its branch and its harness session id at three
 * different moments, and inventing an event per field buys nothing.
 */
interface NodePayloads {
  node_registered: { readonly wave: number; readonly harness: string }
  /**
   * A node's status, and on `failed` why.
   *
   * The reason used to live only in the scheduler's memory and the run's
   * terminal output, which meant a finished run could say *that* a node failed
   * and never *why*. Two runs failing for two different causes produced two
   * identical rows, and the only way back to the cause was the operator's
   * scrollback.
   *
   * It is a **sanitized** reason (`failureReason`), not an arbitrary error
   * message: the package's own errors are built from identifiers and are kept
   * verbatim, and anything else is reduced to its kind (§11). The journal is
   * durable and is served over the API; an exception message from a dependency
   * is exactly the place repository content leaks into one.
   */
  node_status: { readonly status: NodeStatus; readonly reason?: string }
  /**
   * Why one *attempt* at a node failed — written whatever happens next.
   *
   * Distinct from `node_status: 'failed'`, which records the node giving up.
   * Most failures never reach that: under the default `onFailure: retry` an
   * attempt is retried automatically or parked on a question, and the node is
   * `running` again moments later. Those attempts used to leave no trace at
   * all, so a phase that failed three times in provisioning — before any agent
   * ran, so with no transcript and no gate log either — was undiagnosable
   * after the fact, and the only offered action was to repeat it.
   *
   * Not projected, deliberately. `nodes` is folded out of `node_registered`,
   * `node_status` and `node_assigned`, and this must not disturb any of them:
   * the node's status is whatever the attempt after this one makes it. It is
   * the audit trail beside them, in §5.3's sense — drop every projection,
   * replay the log, and the same rows come back.
   *
   * `reason` is a classification, never a command's output (§11). The error
   * itself, message included, goes to the daemon log.
   */
  node_error: {
    readonly reason: string
    /** 1 for the first attempt at this node, and one more for each after it. */
    readonly attempt: number
    /**
     * The attempt failed before any agent ran: provisioning, a base merge, a
     * checkout. The machinery's failure, not the work's, and the kind that
     * repeats verbatim. Absent on rows written before it was recorded.
     */
    readonly setup?: true
  }
  /**
   * A node queued behind the one integration worktree, and then let in.
   *
   * The worktree is one and every base merge, wave merge and conflict fix
   * happens in it, so a phase whose turn is a merge waits for whoever holds
   * it — for as long as a fixer round takes. That wait used to be invisible:
   * the node read `running` with no agent process, and three phases queued
   * behind one looping fixer looked like a frozen run. `queued` names the
   * holder; `granted` closes the wait. Identifiers only.
   *
   * **Or behind a crew member** (`on: 'crew'`). A staffed phase is dispatched
   * — `running` — before it has anybody to run it, and waits for the member it
   * was planned for when no one else qualifies. One observed phase read
   * `running` for thirteen hours with no lane, no agent and no line anywhere:
   * its only member was held by a finished phase parked on a question.
   * `member` is who it waits for (null when the plan named nobody and every
   * qualified member is busy), `holder` the phase that has them. Written again
   * when either changes; `granted` when the phase is staffed.
   */
  node_wait:
    | {
        readonly on: 'integration_worktree'
        /** `paused`: passed over in the queue because the node is paused, until it is resumed. */
        readonly state: 'queued' | 'granted' | 'paused'
        /** The node holding the worktree when this one queued, or null when it was unknown. */
        readonly holder: string | null
      }
    | {
        readonly on: 'crew'
        readonly state: 'queued' | 'granted'
        readonly member: string | null
        /** The phase holding that member when this one queued, or null when none was found. */
        readonly holder: string | null
      }
  /**
   * The pipeline state an attempt at a node entered — `implement`, `gate`,
   * `review`, `integrate` — written as the state's first effect starts.
   *
   * A node's status says `running` from its first turn to its PR, and nothing
   * else said where in that it was. A phase in `integrate` runs no agent — a
   * merge, a suite on the merged tree, a push — and read as a frozen phase
   * with a silent transcript. `attempt` is the one `node_error` counts, so a
   * reader can tell this attempt's steps from the last one's.
   */
  node_step: { readonly state: string; readonly attempt: number }
  /**
   * One step of work in the integration worktree, as it starts and as it
   * finishes, filed against the node whose turn is doing it — the node an
   * operator is watching, not the incoming phase, which may be long done.
   *
   * `hold` brackets the whole time a node holds the worktree; the others are
   * the steps inside it. Identifiers, a round number and a log path only
   * (§11): never a gate's output or a conflicted hunk.
   */
  integration_step: IntegrationStepPayload
  /**
   * A merge conflict an agent settled, filed against the node whose merge hit
   * it.
   *
   * Conflicts are an ordinary outcome here, not an exception: the plan's file
   * overlap analysis is a guess, two sibling phases legitimately edit one file,
   * and the conflict fixer exists because of it. What was missing is any record
   * that one happened. A phase would sit in `running` for minutes while an
   * agent merged in a worktree nobody was looking at, and the only trace
   * afterwards was a reflog entry in the integration checkout.
   *
   * `where` separates the two merges that can produce one. `base` is a
   * multi-dependency node's `integ-<id>`, built *before* the phase runs — so a
   * conflict there delays work that has not started. `wave` is the spine merge
   * after a phase finishes, where the work is already done.
   *
   * Identifiers, paths and a count (§11) — never the conflicted hunks, which
   * are repository content and stay in the worktree.
   */
  /**
   * The pull request a finished phase opened, or did not.
   *
   * `openPullRequest` never throws — reporting a finished run is not the work
   * the run did, and a missing or unauthenticated `gh` must not turn hours of
   * completed phases into a failed run. But its result was discarded, so
   * "never fails" had quietly become "never tells you": one phase in an
   * observed run completed with no pull request, and the only way to find out
   * was to notice the gap in a list on the forge.
   *
   * A URL, a branch pair and a refusal code. The refusal's own `message` is
   * deliberately not carried: it is composed from whatever `gh` said, and this
   * row is served over the API.
   *
   * `kind` separates a phase's own PR from the one a multi-dependency phase
   * opens for its `integ-<id>` branch. Absent on rows written before there
   * was a second kind, which were all `phase`.
   */
  node_pr: {
    readonly kind?: 'phase' | 'integration'
    readonly opened: boolean
    readonly base: string
    readonly head: string
    readonly url?: string
    readonly reason?: 'unavailable' | 'failed'
  }
  node_conflict: {
    readonly where: 'base' | 'wave'
    /** The branch the merge was made on. */
    readonly branch: string
    /** Every node whose work is in the conflict, not only the incoming one. */
    readonly nodes: readonly string[]
    readonly paths: readonly string[]
    /** Fix rounds the agent needed. 1 is first-try. */
    readonly rounds: number
    /**
     * Paths where the resolution kept lines one side deleted, the phase whose
     * deletion it was, and how many lines (`integration/reverted.ts`). A
     * count, never the lines (§11). Absent when there were none, and on rows
     * written before it was checked.
     */
    readonly reverted_deletions?: readonly { readonly path: string; readonly node: string; readonly lines: number }[]
  }
  node_assigned: {
    readonly lane?: string
    readonly branch?: string
    readonly base_branch?: string
    readonly session_id?: string
    /**
     * The harness the node now runs on, when an amendment moved a node that is
     * past `pending` (§9). A pending node is re-registered instead, but
     * `node_registered` resets status, so a failed or blocked node waiting on
     * a retry needs this to carry the new harness onto its row — without it
     * `status` and the snapshot kept naming the harness it was amended away
     * from, and admission asked about one this run may never have loaded.
     */
    readonly harness?: string
    /**
     * What the phase branch pointed at *before* this attempt took it over, or
     * null on the first one. A commit id, which is an identifier and not
     * repository content.
     *
     * It exists because the alternative record was a reflog. A retry used to
     * reset the phase branch to base, and the only evidence that an attempt's
     * commits had ever existed was `git reflog show <branch>` — which nobody
     * reads unless they already suspect. Retries keep their predecessor's work
     * now, so this is mostly a no-op; it is recorded anyway, because the case
     * worth seeing is the one where something moved a branch and nothing in the
     * run said so.
     */
    readonly previous_head?: string | null
  }
  /**
   * §9.1's pause, question and all. Journalled *before* the effect that raises
   * the notification, so a daemon that comes back up reads the pending
   * question out of the log instead of re-asking it: delivery is once per
   * pause, and the pause is this row.
   */
  human_question: HumanQuestion & { readonly effect_id: string }
  /** The answer. It re-enters the guard context as `human.answer` (§9.1). */
  /**
   * `unattended` marks an answer the scheduler gave itself because nobody did
   * — the `retry_after` timer expiring on a failure question. Absent means a
   * person chose it.
   *
   * On the row rather than inferred, because the two are the same answer with
   * very different meanings: "a human looked at this and said try again" and
   * "nobody was here, so it tried again". A post-mortem that cannot tell them
   * apart reports an operator decision that was never made.
   */
  /**
   * The run coordinator read an agent's question and left it to a person
   * (`node defer`). This is when a person is told about it (§9.1): an agent's
   * question goes to the coordinator first, and notifying the moment it is
   * asked would be noise whenever the coordinator answers it seconds later.
   * The question stays open; only `human_answered` closes it.
   */
  question_deferred: {
    readonly effect_id: string
    readonly by: Actor
    /** Why, in the coordinator's words. Prose: payload, never a log field. */
    readonly reason?: string
  }
  human_answered: {
    readonly effect_id: string
    readonly answer: HumanAnswer
    readonly unattended?: true
    /** Set when the run coordinator answered, rather than a person. */
    readonly by?: Actor
    /** Why, in the answerer's words. The coordinator always gives one. */
    readonly reason?: string
  }
  /**
   * One §9 operation. `text` is the operator's own steering message: it is
   * payload, exactly as a transcript entry is, and it never reaches a log line
   * or an error string.
   */
  node_operation: {
    readonly op: OperatorOp
    readonly text?: string
    readonly delivery: OperatorDelivery
    /** Set when the run coordinator operated, rather than a person. */
    readonly by?: Actor
    /**
     * Why, in the caller's words — payload, like `text`, and never a log
     * field. The coordinator always gives one, so every decision it made
     * unattended can be listed with its reason.
     */
    readonly reason?: string
  }
  /**
   * The phase changed hands mid-run (`reassign`, an amendment of a held phase,
   * or a harness switch): who held it, who holds it now, and whether the agent
   * session survived the move. `kept` is the same member on the same harness —
   * a model change alone; `fresh` starts the next turn cold with a handoff.
   * Ids, and the caller's reason.
   */
  node_reassigned: {
    readonly from: Assignee
    readonly to: Assignee
    readonly session: 'kept' | 'fresh'
    readonly by?: Actor
    /**
     * Set when nobody called `reassign`: the run moved the phase off a harness
     * out of quota, or an amendment of the parked phase named someone else.
     */
    readonly cause?: 'harness_fallback' | 'amendment'
    readonly reason?: string
  }
  /**
   * What one spawn decided about its session slot (§15).
   *
   * Journalled at the spawn, which is the moment the decision is taken — not
   * at `session_started`, which is when the *id* becomes known and which
   * `node_assigned` already carries. A `fresh` row therefore always states why
   * it was fresh, from a closed set of tokens: a run that quietly stopped
   * reusing sessions and one that never started are otherwise identical from
   * the outside, and the first is a bug while the second is a configuration.
   *
   * `session_id` is present only on a `reused` row, and is the id being
   * continued. Ids are identifiers, exactly as `node_assigned.session_id` is;
   * no prompt text, no agent output and no vendor prose reaches this payload.
   */
  node_session: {
    readonly slot: string
    readonly disposition: SessionDisposition
    /** The id being continued. Present on `reused`, absent on `fresh`. */
    readonly session_id?: string
    /** Why fresh, from a closed set. Absent on `reused`. */
    readonly reason?: SessionFreshReason
  }
  /**
   * Who took this node, and whether the plan named them.
   *
   * Journalled once per attempt, at the claim — before the lane is acquired, so
   * a node that then waits on capacity is already on the record as staffed. A
   * `substitute` row is the interesting one: it says the plan's staffing and
   * the run's staffing diverged, which is how a feature comes in dearer than
   * the roster predicted without anything having gone wrong.
   *
   * Ids and an integer tier. A member is a staffing decision, not an agent's
   * words: nothing a model wrote reaches this payload (§11).
   */
  node_crew: {
    readonly member: string
    readonly tier: number
    /** True when the plan named someone else. */
    readonly substitute: boolean
    /** Who the plan named. Present only on a substitution. */
    readonly instead_of?: string
    /**
     * The named member's tier. Present only on a substitution, so a row says
     * whether it ran dearer than planned without the roster beside it.
     */
    readonly planned_tier?: number
    /**
     * Why somebody else took it. Present only on a substitution, and absent on
     * rows written before there were two ways to be one — which read as
     * `peer_busy`, because that was the only way then.
     *
     * The field that makes a `substitute` row answerable. `peer_busy` is the
     * roster absorbing its own load and costs what the plan budgeted. A
     * `warm_session` row is a phase that could have run as planned and was
     * promoted anyway to reuse a session already open: cheaper in cold starts,
     * dearer per token, and the trade an operator has to be able to see before
     * they can judge whether it was worth it.
     */
    readonly reason?: CrewSubstituteReason
  }
  /**
   * A spawn ran on a different model than the one it asked for, because the
   * one it asked for is out of quota (`defaults.model_fallbacks`, §6.1).
   *
   * One row per substituted spawn, not one per exhaustion: the question it
   * answers is "what model did this turn actually run on", and a run whose top
   * tier quietly ran a tier lower is otherwise indistinguishable from one that
   * ran as staffed. `known` separates the spawn that discovered the exhaustion
   * — it was refused, then retried — from every later one that went straight
   * to the fallback without spending a spawn to be told again.
   *
   * Model ids and a harness id. No vendor prose (§11).
   */
  node_model_fallback: {
    readonly harness: string
    readonly from: string
    readonly to: string
    readonly known: boolean
  }
  /**
   * One edge of a gate-pool acquisition, for the whole set the gate needs —
   * acquisition is all-or-nothing and in one `pools.acquire` call (§6), so a
   * per-resource event would claim an ordering the scheduler does not have.
   * Pool ids only; which gate is about to run is `gate_result`'s subject.
   */
  gate_pool: { readonly phase: GatePoolPhase; readonly resources: readonly string[] }
  /**
   * One gate began running, at this event's `ts`.
   *
   * Its own event rather than a field on the result, because the question it
   * answers — "what is this phase doing right now, and for how long" — can
   * only be asked while there is no result yet. The node view reads the pair
   * and shows a gate as running with a live clock until the result lands.
   *
   * Written by the runner's `onStart`, so the gap to the matching
   * `gate_result` is the gate's runtime and not its queue time. A gate served
   * from the cache never emits one: nothing started.
   */
  gate_started: {
    readonly gate: string
    /**
     * Which of the gate's commands ran (`gates/scope.ts`): `scoped`, the whole
     * `cmd` (`full`), or `cold_cmd` for a lane with no scope cache (`cold`).
     * Absent on rows written before it existed.
     */
    readonly form?: 'scoped' | 'full' | 'cold'
    /** Why it was not the scoped form, when it could have been. */
    readonly why?: string
  }
  /**
   * What one gate returned. Identifiers, an exit code and a status — the
   * gate's *output* is repository content and stays in `gates/<id>.log`
   * (§5.3, §11), which is why there is no field here it could reach.
   *
   * `duration_ms` and `cached` are the two facts a reader cannot reconstruct
   * from the surrounding events. Duration is the runner's own measurement
   * rather than the distance between two journal rows, so it survives a
   * cached verdict (where it is what the gate cost *when it last ran*) and a
   * restart between the start and the result. `cached` is what stops the
   * figure being read as time this run spent.
   */
  /**
   * The gate guard (`src/guard/`) refused a Bash line before it ran: it was a
   * gate's own command, or a command a pool's `match` names, run without going
   * through the daemon. `rule` says which, and the id says which gate or pool —
   * never the command, which is repository content (§11). `nested_gate` is a
   * `gate` run inside `with`, which holds the pool the gate then waits for.
   */
  bare_gate_blocked: {
    readonly rule: 'gate' | 'pool' | 'nested_gate'
    readonly gate?: string
    readonly pool?: string
    readonly harness: string
  }
  /**
   * The same, seen in the transcript after it ran, on a harness the guard
   * cannot stop a call on (codex has no per-call hook; opencode's is not
   * wired). A record of what happened rather than a prevention.
   */
  bare_gate_detected: {
    readonly rule: 'gate' | 'pool' | 'nested_gate'
    readonly gate?: string
    readonly pool?: string
    readonly harness: string
  }
  /**
   * An agent's session ended with tool calls that never reported a result —
   * a command it started in parallel that is still running, or hung, with
   * nobody waiting for it. One observed review's parallel Bash calls left a
   * hung `docker compose run` beside a finished turn. Tool names and a count;
   * the commands are in the transcript.
   */
  tool_calls_unfinished: {
    readonly harness: string
    readonly tools: readonly string[]
    readonly count: number
  }
  /**
   * The full form of a gate, run once on a wave's merged tree: because the
   * wave's phases ran it narrowed (`defaults.gate_scope: scoped`), or because
   * `defaults.wave_gates` asks for the merged tree to be checked. Filed
   * against the node whose merge built the wave; its log is the integration
   * worktree's, under `wave-<N>-<gate>`.
   */
  /**
   * A wave branch built: `members` merged, in plan order, onto the wave before
   * it. Filed against the node whose turn built it, which is not always one of
   * its members — a wave that could not be built when it completed (an earlier
   * wave was still missing) is built by whichever turn builds that earlier one.
   */
  wave_built: {
    readonly wave: number
    readonly members: readonly string[]
    readonly conflicts: number
  }
  /**
   * A phase reached its wave merge and the wave could not be built yet, because
   * an earlier wave is not built and still has phases running. Whoever
   * completes that earlier wave builds this one after it.
   */
  wave_deferred: {
    readonly wave: number
    readonly missing: number
  }
  /**
   * A wave could not be assembled (`WaveBuildError`): the phase that completed
   * it is parked on whether to try the wave again, instead of failing. `reason`
   * is the integrator's own message — branch names, node ids, a gate id and
   * its log path.
   */
  /**
   * A red merge turned green by fixes kept from earlier merges
   * (`refs/vinta-ai-maestro/fixes/`), with no fixer round spent on it. How
   * many files they changed; never the patch.
   */
  integration_fix_replayed: {
    readonly files: number
  }
  /**
   * The operator or the coordinator stopped one of a node's processes from
   * the node view (`processes/list.ts`): its pid and what it was. Never its
   * command line (§11).
   */
  process_stopped: {
    readonly pid: number
    readonly kind: 'agent' | 'gate'
    readonly mode: 'foreground' | 'background'
    readonly gate?: string
    readonly by?: Actor
    readonly reason?: string
  }
  wave_failed: {
    readonly wave: number
    readonly reason: string
  }
  wave_gate_result: {
    readonly wave: number
    readonly gate: string
    readonly exit_code: number
    readonly status: GateStatus
    readonly duration_ms: number
    /** As `gate_result`'s: present only on a gate that was killed in a compose project. */
    readonly orphan_check?: 'done' | 'failed'
  }
  gate_result: {
    readonly gate: string
    readonly exit_code: number
    readonly status: GateStatus
    readonly duration_ms: number
    readonly cached: boolean
    /**
     * Only on `timed_out`: what the runner saw as it killed the gate, so a
     * reader can tell a hung gate (`quiet_ms` near the timeout) from a slow one
     * (small `quiet_ms`, and `load_1m` well above `cpus` when it was
     * contention). Numbers only — never a byte of the output (§11). Absent on
     * rows written before it existed.
     */
    readonly timeout?: {
      readonly quiet_ms: number
      readonly output_bytes: number
      readonly load_1m?: number
      readonly cpus: number
    }
    /**
     * One-off compose containers the gate left running when it was killed
     * (a timeout or a cancel), all stopped before its pools were released.
     * Absent when there were none.
     */
    readonly containers_stopped?: number
    /**
     * Whether docker answered the check for those containers. `failed` means
     * it did not in time, and the next gate in the project checks first.
     */
    readonly orphan_check?: 'done' | 'failed'
  }
  /**
   * A gate red again on the tree it was red on before a fixer round, so the
   * round changed nothing the gate reads (§13.4). `rerun_cleared` is a stale
   * cached verdict the fresh rerun overturned; `escalated` is the same answer
   * twice, and the node went to the operator instead of another fixer.
   */
  gate_stalled: {
    readonly gate: string
    readonly tree: string
    readonly outcome: 'rerun_cleared' | 'escalated'
  }
  /**
   * One codegen step (`workflow.codegen`) that ran or was skipped: in a lane
   * before its gates, in the integration worktree around a merge, or from an
   * agent's `vinta-ai-maestro codegen`. Ids and numbers; its output is in its
   * log under the node's gates, as `codegen-<step>.log`.
   */
  codegen_result: {
    readonly step: string
    readonly where: 'lane' | 'integration' | 'agent'
    readonly status: 'passed' | 'failed' | 'timed_out' | 'skipped'
    readonly exit_code: number
    readonly duration_ms: number
    /** Why a skipped step was: its inputs and outputs matched a recorded run, or a formatter had no files. */
    readonly skipped?: 'cached' | 'no_files'
    /**
     * Set when the step wrote different outputs from inputs a recorded run
     * wrote other outputs from: the generator is not deterministic, and every
     * lane will regenerate it differently.
     */
    readonly nondeterministic?: true
  }
  /**
   * What became of one chore turn (`run_chore`).
   *
   * The turn itself is in the transcript, attributed to the `chore` role, which
   * is where somebody reading what the agent did looks. This row is the other
   * question — did the phase's declared chores actually run — and it is the
   * only place a chore that *didn't* leaves a mark at all: a skipped one writes
   * no transcript line, because no session was ever opened to write one.
   *
   * Identifiers and a duration. What the chore changed is in the diff and in
   * the transcript; nothing it wrote reaches this payload (§11).
   */
  chore_result: {
    readonly chore: string
    readonly status: ChoreStatus
    readonly duration_ms: number
  }
  /**
   * One edge of a lease an *agent* holds — a command it runs inside its own
   * turn through `vinta-ai-maestro with`, brokered by `resources/agent-leases.ts`.
   *
   * It exists because writing the `leases` row was not enough. That row is
   * read by the daemon's snapshot and reported correctly, but a projection
   * nobody is told changed is a projection nobody sees change: the browser
   * re-reads the snapshot when a frame arrives, so a table write with no event
   * behind it left the resource panel showing the holders it had last time
   * some unrelated event happened to land. The queue was moving and the screen
   * said it was stalled — worst for agent waits, which are the long ones.
   *
   * Separate from `gate_pool` because the holder is separate. A gate's pools
   * are taken by the scheduler around a gate it is about to run; an agent's
   * are taken by the agent's inner loop and held for as long as its command
   * lives. They land in the same table and the same meters, and only one of
   * them was ever announced.
   *
   * `lease_id` has no counterpart in `gate_pool` because one node can hold
   * several agent leases at once — the broker keys them by id — so without it
   * an `acquired` row could not be paired with the `released` row ending it.
   *
   * A renewal writes nothing. It is a liveness heartbeat on a lease already
   * reported, repeated every TTL for as long as the command runs, and nothing
   * about the holder set changes when one lands. Journalling it would bury the
   * two rows that are transitions under a heartbeat log.
   *
   * Pool ids and a lease id, beside the node id the event is already keyed by.
   * The broker is never told what command the lease is for, so there is no
   * field here that a command line or a line of repository text could reach
   * (§11).
   */
  agent_lease: {
    readonly phase: AgentLeasePhase
    readonly lease_id: string
    readonly resources: readonly string[]
  }
  /**
   * One System One judgement (§17): which judge asked, about what, and what it
   * decided.
   *
   * Every judge writes one, including the ones that decided nothing because
   * nobody answered. A classifier that silently stopped answering otherwise
   * looks exactly like one that kept approving — the same statuses, the same
   * merges — and `outcome` is the only field that tells them apart.
   *
   * `subject` is an identifier: a gate id, or a tool name for the permission
   * judge. Labels and scores are the classifier's own vocabulary and numbers.
   * What was judged — the diff, the gate log, the command — never reaches this
   * payload (§11); the gate log and the transcript already hold it.
   */
  system_one_judged: {
    readonly judge: SystemOneJudge
    readonly subject: string
    readonly adapter: string | null
    readonly outcome: 'answered' | 'unavailable' | 'invalid' | 'oversized' | 'unconfigured'
    readonly decision: string
    readonly top?: string
    readonly score?: number
    readonly latency_ms?: number
  }
}

type RunEventOf<T extends keyof RunPayloads> = T extends T
  ? { readonly runId: string; readonly type: T; readonly payload: RunPayloads[T] }
  : never

type NodeEventOf<T extends keyof NodePayloads> = T extends T
  ? {
      readonly runId: string
      readonly nodeId: string
      readonly type: T
      readonly payload: NodePayloads[T]
    }
  : never

/** An event as handed to `append`: no id, no timestamp — the journal assigns both. */
export type NewEvent = RunEventOf<keyof RunPayloads> | NodeEventOf<keyof NodePayloads>

/**
 * An event as read back: `id` is the total order, `ts` is epoch milliseconds.
 * Distributed over the union rather than intersected with it, so a `switch` on
 * `type` still narrows the payload.
 */
export type StoredEvent = NewEvent extends infer E
  ? E extends NewEvent
    ? E & { readonly id: number; readonly ts: number }
    : never
  : never
