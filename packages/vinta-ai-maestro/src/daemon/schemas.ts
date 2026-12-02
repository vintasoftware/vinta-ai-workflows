/**
 * The wire contract, in the package's schema language.
 *
 * Every request body and every response body has a schema here, and both
 * directions are checked:
 *
 * - **Requests**, because the UI is a client of this API, not a trusted peer.
 *   It is a browser page, reachable by anything that got hold of the token,
 *   and "the only client is ours" is a sentence that stops being true the
 *   first time someone scripts against it.
 * - **Responses**, because the schemas are the contract the UI codegens and
 *   asserts against. A projection that quietly grows a field or nulls one is
 *   exactly the drift the run view cannot detect on its own.
 *
 * Two shape conventions, both from `tsconfig`'s `exactOptionalPropertyTypes`
 * and both worth stating: response fields that may be absent are **nullable,
 * never optional** — a client that has to distinguish "missing key" from
 * "null" has been handed a puzzle instead of a contract. Request fields are
 * the opposite: strict objects with no unknown keys, so a typo is a 400 rather
 * than a silently ignored instruction.
 *
 * Error bodies carry a code, a path and zod's own message. They never carry
 * the offending value: a request body may hold steering text or a pasted
 * excerpt of the repository, and an error is the one place that must not
 * become a second copy of it.
 */
import { z } from 'zod'
import { AUTHORING_STATUSES } from '../authoring/wire.ts'
import type { HarnessCapabilities } from '../harness/adapter.ts'
import type { NodeStatus, OperatorDelivery, RunStatus } from '../journal/events.ts'
import { AgentAnswersSchema, AgentAskSchema } from '../questions/shape.ts'
import { EFFORT_LEVELS, WorkflowSchema } from '../types.ts'
import {
  AnchorSchema,
  ArchitectureAnchorSchema,
  ArchitectureReviewSchema,
  COMMENT_STATUSES,
  MAX_BODY,
  MAX_QUOTE,
  PlanReviewSchema,
  REVIEW_STATUSES,
} from '../review/document.ts'
import { ArchitectureSchema } from '../architecture/document.ts'
import { PtyServerFrameSchema } from './pty-frames.ts'

/** Compile-time exhaustiveness: a new status must be added to the enum below. */
type Covers<Union extends string, Listed extends string> = [Exclude<Union, Listed>] extends [never]
  ? true
  : never

const NODE_STATUSES = [
  'pending',
  'running',
  'waiting_on_capacity',
  'awaiting_human',
  'blocked',
  'done',
  'failed',
] as const satisfies readonly NodeStatus[]
const RUN_STATUSES = ['running', 'done', 'failed', 'paused', 'cancelled', 'interrupted'] as const satisfies readonly RunStatus[]

export type _NodeStatusCovered = Covers<NodeStatus, (typeof NODE_STATUSES)[number]>
export type _RunStatusCovered = Covers<RunStatus, (typeof RUN_STATUSES)[number]>
const OPERATOR_DELIVERIES = ['sent', 'queued', 'delivered', 'held', 'ignored'] as const satisfies readonly OperatorDelivery[]
export type _OperatorDeliveryCovered = Covers<OperatorDelivery, (typeof OPERATOR_DELIVERIES)[number]>

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const IssueSchema = z.strictObject({
  /** Dotted path into the body. Empty string means the body itself. */
  path: z.string(),
  code: z.string(),
  message: z.string(),
})

export const ErrorResponseSchema = z.strictObject({
  /** A stable code, not prose: `unauthorized`, `invalid_request`, `unknown_run`… */
  error: z.string(),
  issues: z.array(IssueSchema).nullable(),
})

// ---------------------------------------------------------------------------
// Requests — the five operations of §9
// ---------------------------------------------------------------------------

export const AddContextRequestSchema = z.strictObject({ text: z.string().min(1) })
export const RedirectRequestSchema = z.strictObject({ instruction: z.string().min(1) })
/** Pause and abort take no arguments; the strict empty object rejects the typo. */
export const NoArgsRequestSchema = z.strictObject({})

/**
 * Why the caller acted, URI-encoded, on any request that acts on a live run.
 * A header rather than a body field so that every verb — an amendment whose
 * body is a whole workflow included — carries it the same way. The run
 * coordinator is refused without one (`reason_required`); a person may leave
 * it out. Journalled as payload with what it explains, never logged.
 */
export const REASON_HEADER = 'x-maestro-reason'

/** The longest reason journalled; the rest is cut. A sentence, not a transcript. */
export const MAX_REASON_CHARS = 2_000

const When = z.enum(['now', 'after_turn'])

/**
 * `POST …/nodes/:nodeId/reassign` — hand the phase to a crew member, or to a
 * harness and a model (or a model alone, which keeps the session).
 * `when` defaults to `now`: the live turn is cut and its step runs again.
 */
export const ReassignRequestSchema = z
  .strictObject({
    crew: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    when: When.optional(),
  })
  .refine((body) => body.crew !== undefined || body.harness !== undefined || body.model !== undefined, {
    message: 'name a crew member, or a harness and a model',
  })

/** `POST …/nodes/:nodeId/step` — move the pipeline to `to` by hand. */
export const StepRequestSchema = z.strictObject({ to: z.string().min(1) })

/** `POST /api/runs/:runId/switch-harness` — move the whole run off a harness. */
export const SwitchHarnessRequestSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  model: z.string().min(1),
  when: When.optional(),
})

export const SwitchHarnessResponseSchema = z.strictObject({
  ok: z.literal(true),
  /** The phases in flight it moved. Phases yet to start take the switch when they do. */
  moved: z.array(z.string()),
})

/** `POST /api/runs/:runId/fixer/reassign` — who fixes the conflict's later rounds. */
export const FixerReassignRequestSchema = z.strictObject({
  harness: z.string().min(1),
  model: z.string().min(1),
  /** End the running round now, so the next starts on these. Default true. */
  now: z.boolean().optional(),
})

export const FixerResponseSchema = z.strictObject({
  ok: z.literal(true),
  /** Whether a round was running and was ended. */
  ended: z.boolean(),
})

/**
 * `POST /api/runs/:runId/exec` — one shell command, run in a lane (by name)
 * or in the integration worktree (`integration`).
 */
export const ExecRequestSchema = z.strictObject({
  target: z.string().min(1),
  command: z.string().min(1),
  /** Answer with the command's id at once and run it with nobody attached; its output goes to a log. */
  detach: z.boolean().optional(),
  /** In `integration`: wait only for the current holder, ahead of every phase queued. */
  priority: z.boolean().optional(),
})

/** `POST /api/runs/:runId/branches/propagate` — carry a fix on a phase into the branches built from it. */
export const PropagateRequestSchema = z.strictObject({
  phase: z.string().min(1),
  dryRun: z.boolean().optional(),
  push: z.boolean().optional(),
})

/** `POST /api/runs/:runId/branches/sync-base` — bring a moved `base_branch` into the plan branch and every wave. */
export const SyncBaseRequestSchema = z.strictObject({
  dryRun: z.boolean().optional(),
  push: z.boolean().optional(),
})

/**
 * Forgetting one gate's cached results (§13.4). No `tree` is every tree. A tree
 * is a git object id, so it is held to that shape rather than passed to SQLite
 * as whatever arrived.
 */
export const GateCacheInvalidateSchema = z.strictObject({
  tree: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .optional(),
  /**
   * Every tree the gate has a result on. Explicit, because it is the wide
   * one: with neither this nor `tree`, only the tree of the gate's last
   * cached failure is forgotten.
   */
  all: z.boolean().optional(),
  /** Also start the gate's next integration-worktree run from fresh state. */
  databases: z.boolean().optional(),
})

/** A command inside an agent turn asks for semaphore resources as one lease. */
export const AgentLeaseRequestSchema = z.strictObject({
  resources: z.array(z.string().min(1)).min(1).max(32),
  holderNode: z.string().min(1),
  /**
   * The `waitToken` from this client's last `202`, if it has one. Absent on a
   * first ask — and absent is not an error, it just starts a new wait.
   */
  waitToken: z.string().min(1).optional(),
  /**
   * The session the command was started from (`VINTA_AI_MAESTRO_TURN_ID`).
   * A request from a session that has ended is refused `turn_ended`: nothing
   * is waiting for its answer. Absent from a client that predates it.
   */
  turn: z.string().min(1).optional(),
  /** The asking process, so a waiter queued behind this lease can be told whose it is. */
  pid: z.number().int().positive().optional(),
})

/**
 * An agent asking the daemon to run one declared gate in its own lane.
 *
 * A gate *id*, never a command. The whole reason the verb exists is that the
 * id resolves to the workflow's own `cmd` on this side, so an agent cannot run
 * a scoped approximation of the suite and report it as the gate.
 */
export const AgentGateRequestSchema = z.strictObject({
  gate: z.string().min(1),
  holderNode: z.string().min(1),
  /** `gate <id> --no-cache`. Absent is false, so an older client still parses. */
  noCache: z.boolean().optional(),
  /** `gate <id> --full`: the whole `cmd`, not the scoped form. Absent is false. */
  full: z.boolean().optional(),
  /** As on `AgentLeaseRequestSchema`. */
  turn: z.string().min(1).optional(),
})

/**
 * The gate guard's hook asking about one Bash line (`src/guard/`). The command
 * is matched and dropped; only the verdict's ids are journalled.
 */
export const GuardRequestSchema = z.strictObject({
  holderNode: z.string().min(1),
  command: z.string(),
})

/**
 * §17.6 — one tool call a `judged` session's hook asks about. `input` is the
 * call's own input, repository-shaped content, and is passed to the classifier
 * and nowhere else.
 */
export const PermissionRequestSchema = z.strictObject({
  holderNode: z.string().min(1),
  tool: z.string().min(1),
  input: z.unknown(),
  cwd: z.string(),
})

/**
 * §9.1 — the answer lands in the guard context as `human.answer`.
 *
 * Exactly one of the two. `answer` is the scalar a pipeline's question takes;
 * `answers` is one entry per question an agent asked, in order — option
 * indices plus free text — and is what a `kind: 'agent'` question is answered
 * with (`src/questions`).
 */
export const AnswerRequestSchema = z
  .strictObject({
    answer: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    answers: AgentAnswersSchema.optional(),
  })
  .refine((body) => (body.answer === undefined) !== (body.answers === undefined), {
    message: 'send exactly one of "answer" and "answers"',
  })

/**
 * `POST /api/runs` — start a plan, or pick an interrupted run back up.
 *
 * Exactly one of the two, rejected here rather than resolved by precedence.
 * They name the work in incompatible ways: `workflow` is a document in
 * `ai-plans/` whose snapshot has yet to be frozen, `resume` is a run whose
 * snapshot was frozen hours ago and may no longer match that document at all.
 * Any rule for which one wins when both are sent is a rule for silently running
 * a plan the caller did not ask for.
 */
export const StartRunRequestSchema = z
  .strictObject({
    /** A workflow id — the basename of `ai-plans/<id>/<id>.workflow.json`. */
    workflow: z.string().min(1).optional(),
    /** A run id from `GET /api/runs`. */
    resume: z.string().min(1).optional(),
  })
  .refine(
    (body) => (body.workflow === undefined) !== (body.resume === undefined),
    { message: 'Send exactly one of "workflow" or "resume"' },
  )

/** What `POST /api/runs` answers with. The id is how everything else addresses it. */
export const StartRunResponseSchema = z.strictObject({ runId: z.string() })

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export const OkResponseSchema = z.strictObject({ ok: z.literal(true) })

/**
 * What a §9 node operation answers with. `delivery` is what the scheduler
 * journalled — `ignored` when the node had nothing for the operation to act
 * on, which an `ok` alone used to hide. Absent for a host that does not say.
 */
export const OperationResponseSchema = z.strictObject({
  ok: z.literal(true),
  delivery: z.enum(OPERATOR_DELIVERIES).optional(),
})

export const AgentLeaseGrantSchema = z.strictObject({
  leaseId: z.string().min(1),
  expiresAt: z.number().int(),
  ttlMs: z.number().int().positive(),
})

export type AgentLeaseGrantResponse = z.infer<typeof AgentLeaseGrantSchema>

/**
 * Who holds a pool a waiter is queued for. Identifiers only (§11): the node,
 * its lane, and how it holds the pool — `with` (an agent's lease, with the
 * process holding it where the client said), `gate` (a gate an agent asked the
 * daemon to run) or `gate_step` (the phase's own gate step). An empty list
 * means nobody holds it and the waiter is behind others queued first.
 */
export const ResourceHolderSchema = z.strictObject({
  resource: z.string().min(1),
  node: z.string().min(1),
  lane: z.string().min(1).nullable(),
  via: z.enum(['with', 'gate', 'gate_step']),
  gate: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
})

export type ResourceHolder = z.infer<typeof ResourceHolderSchema>

/**
 * The 202 body: still queued, ask again. Distinct from every failure shape on
 * purpose — a client must be able to tell "wait" from "no", because the two
 * deserve opposite reactions and conflating them is what sent agents around
 * the lease entirely.
 */
export const AgentLeaseWaitingSchema = z.strictObject({
  waiting: z.literal(true),
  /**
   * This client's place in the queue, to send back on the next ask. Without it
   * the next POST is a *new* waiter at the tail, behind everyone who arrived
   * during the hop — which is how an agent's wait used to be overtaken without
   * bound while an in-process one was not.
   */
  waitToken: z.string().min(1),
  /**
   * Who holds what this wait is queued for. Without it the client said
   * "held by another lane" about a lease its own phase held, which was the
   * one case where waiting could never end.
   */
  holders: z.array(ResourceHolderSchema).optional(),
})

export type AgentLeaseWaitingResponse = z.infer<typeof AgentLeaseWaitingSchema>

/**
 * What a gate returned.
 *
 * `logRef` is a path and the output is not here, for §11's reason: gate output
 * is repository content verbatim, it already lives in the log file, and a
 * second copy of it on the wire is a second place it can leak from. The agent
 * reads the file — it is in the agent's own lane's run store, which it can
 * read — and this says where.
 */
export const AgentGateResultSchema = z.strictObject({
  gateId: z.string().min(1),
  status: z.string().min(1),
  exitCode: z.number().int(),
  cached: z.boolean(),
  logRef: z.string().min(1),
})

export type AgentGateResultResponse = z.infer<typeof AgentGateResultSchema>

/**
 * The gate's `202`: still running, ask again.
 *
 * Distinct from every failure shape for `AgentLeaseWaitingSchema`'s reason —
 * "wait" and "no" deserve opposite reactions, and a client that conflates them
 * goes around the mechanism. There is no `waitToken` here: a gate is found
 * again by `(holderNode, gateId)`, so a client that was killed mid-wait needs
 * nothing in hand to attach to its own run.
 */
export const AgentGateWaitingSchema = z.strictObject({
  waiting: z.literal(true),
  gateId: z.string().min(1),
  /** Queued for its pools, or running. Absent from a daemon that predates it. */
  state: z.enum(['queued', 'running']).optional(),
  /** Who holds the pools a queued gate is waiting for. See `ResourceHolderSchema`. */
  holders: z.array(ResourceHolderSchema).optional(),
})

export type AgentGateWaitingResponse = z.infer<typeof AgentGateWaitingSchema>

/**
 * A node a halt is still waiting on, and what it is in the middle of. A pause
 * ends when every running node reaches a step boundary, so this is the list
 * of steps it is waiting for.
 */
export const NodeActivitySchema = z.strictObject({
  node: z.string().min(1),
  doing: z.enum(['agent_turn', 'gate', 'question', 'step']),
  /** The harness of a live agent turn. */
  harness: z.string().min(1).optional(),
})

export type NodeActivity = z.infer<typeof NodeActivitySchema>

/** `POST /pause` and `/stop`, once the job has the request. */
export const HaltResponseSchema = z.strictObject({
  ok: z.literal(true),
  waitingOn: z.array(NodeActivitySchema).optional(),
})

export type HaltResponse = z.infer<typeof HaltResponseSchema>

export const RunSummarySchema = z.strictObject({
  runId: z.string(),
  workflowId: z.string(),
  status: z.enum(RUN_STATUSES),
  baseBranch: z.string(),
  startedAt: z.number().int(),
  endedAt: z.number().int().nullable(),
})

export const RunListResponseSchema = z.strictObject({ runs: z.array(RunSummarySchema) })

export const NodeSummarySchema = z.strictObject({
  nodeId: z.string(),
  /**
   * The display name from the frozen workflow (§5.3), not the row: node rows
   * are projected from events and the name is plan prose, not run state. Falls
   * back to the id for a node the snapshot no longer declares.
   */
  name: z.string(),
  status: z.enum(NODE_STATUSES),
  wave: z.number().int(),
  lane: z.string().nullable(),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  harness: z.string(),
  /**
   * The phase's planned effort, from the run's current workflow — an amendment
   * changes it for the phase's next turn. Null when the plan set none, and the
   * harness runs at its own default.
   */
  effort: z.enum(EFFORT_LEVELS).nullable(),
  sessionId: z.string().nullable(),
  /** The pipeline state this attempt last entered (`node_step`), or null before its first. */
  step: z.string().nullable(),
})

/** One step a node took in the integration worktree (`integration_step`, paired). Identifiers only. */
export const IntegrationStepSchema = z.strictObject({
  step: z.enum(['hold', 'merge', 'fix_round', 'verify', 'base_gate', 'wave_gate', 'push', 'open_pr']),
  branch: z.string().nullable(),
  incoming: z.string().nullable(),
  wave: z.number().int().nullable(),
  gate: z.string().nullable(),
  round: z.number().int().nullable(),
  /** The gate's log, served by the gate-log route. */
  log: z.string().nullable(),
  startedAt: z.number().int(),
  /** Null while it is still going: the client's clock counts from `startedAt`. */
  finishedAt: z.number().int().nullable(),
  outcome: z.enum(['ok', 'resolved', 'failed', 'interrupted']).nullable(),
})

/** A timeline row on the node view: the step, and the end of its gate log when it has one. */
export const IntegrationTimelineEntrySchema = IntegrationStepSchema.extend({
  /** The log's last 64 KiB, as a gate panel row carries it. Null when the step has no log. */
  logTail: z.string().nullable(),
})

/** The integration worktree: who holds it, what they are doing, who waits. */
export const IntegrationWorktreeSchema = z.strictObject({
  holder: z.string().nullable(),
  since: z.number().int().nullable(),
  step: IntegrationStepSchema.nullable(),
  queue: z.array(z.string()),
})

/** One capacity pool as of now (§10's pool meters). `holders` are node ids. */
export const ResourceStateSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['worktree', 'semaphore']),
  capacity: z.number().int(),
  held: z.number().int(),
  holders: z.array(z.string()),
})

/**
 * §7's capability block, on the wire.
 *
 * It lives on the harness rather than on the node because that is whose
 * property it is. A node carries a harness *id*; repeating the block per node
 * would put thirty copies of one fact in a snapshot and make it possible for
 * two of them to disagree — the same drift this field exists to end, moved
 * inside a single response.
 *
 * The keys are held to the adapter interface at compile time below, and the
 * values are read off the adapters themselves in `harnesses.ts`, so there is
 * no second declaration of what a harness can do.
 */
export const HarnessCapabilitiesSchema = z.strictObject({
  /** Deliver a message into a running turn. */
  inject: z.boolean(),
  interrupt: z.boolean(),
  /** Continue a prior session by id. */
  resume: z.boolean(),
  /** Interactive takeover. */
  pty: z.boolean(),
  /** Non-interactive tool permission policy. */
  permissionControl: z.boolean(),
  /** Compacts its own context instead of failing the turn when the window fills. */
  autoCompact: z.boolean(),
  /** Keeps a session alive while background work it started runs, and wakes the agent when it reports. */
  backgroundWork: z.boolean(),
})

type WireCapability = keyof z.infer<typeof HarnessCapabilitiesSchema>

/** Compile-time, both ways: a capability added or dropped by §7 breaks here. */
export type _CapabilitiesCovered = Covers<keyof HarnessCapabilities, WireCapability> &
  Covers<WireCapability, keyof HarnessCapabilities>

/** §6.1's per-harness state: the discovered ceiling and any wait window. */
export const HarnessStateSchema = z.strictObject({
  id: z.string(),
  ceiling: z.number().int(),
  inFlight: z.number().int(),
  /** Epoch ms, or null when the harness is not parked. */
  wakeAt: z.number().int().nullable(),
  /**
   * What this harness can do, or null when the daemon has no adapter under
   * that id — a test double, an out-of-tree adapter. Null is not "nothing":
   * it is "not declared", and the UI degrades to assuming nothing rather than
   * claiming a capability nobody stated.
   */
  capabilities: HarnessCapabilitiesSchema.nullable(),
})

/**
 * The gate queue. `waiting` is every holder enqueued in the pools, and
 * `holders` is who currently occupies a gate pool. Positions are not served:
 * `ResourcePools` publishes an aggregate count and no per-waiter identity, so
 * a position would have to be invented here.
 */
export const GateQueueSchema = z.strictObject({
  waiting: z.number().int(),
  holders: z.array(
    z.strictObject({ resource: z.string(), nodeId: z.string(), acquiredAt: z.number().int() }),
  ),
})

/**
 * One dependency, as §10's graph draws it: an arrow from the upstream node to
 * the one that needs it, labelled with what it needs. `artifact` is required
 * in the workflow schema for exactly this reason — an unlabelled edge says
 * only that an order exists, not why.
 */
export const RunEdgeSchema = z.strictObject({
  /** The upstream node id — the dependency. */
  from: z.string(),
  /** The node that declared the dependency. */
  to: z.string(),
  artifact: z.string(),
})

export const RunSnapshotSchema = z.strictObject({
  run: RunSummarySchema,
  /**
   * The id of the newest event this snapshot reflects, or 0 for a run with
   * none. A client with no stored position streams from here: it is already
   * current as of this id, so `?since=<cursor>` costs no replay and can skip
   * nothing — the cursor is read before the projections beside it, so it can
   * only lag them, never lead them.
   */
  cursor: z.number().int(),
  nodes: z.array(NodeSummarySchema),
  /** The frozen workflow's dependencies, in declaration order (§10). */
  edges: z.array(RunEdgeSchema),
  resources: z.array(ResourceStateSchema),
  gateQueue: GateQueueSchema,
  harnesses: z.array(HarnessStateSchema),
  /**
   * Every merge, wave suite and conflict fix runs in one worktree, one at a
   * time, and a phase waiting on it looks exactly like a phase working.
   */
  integration: IntegrationWorktreeSchema,
})

/**
 * §9.1's question, rendered inline in the node view with its context.
 *
 * `kind: 'agent'` is a question the agent asked rather than the pipeline. Its
 * `question` is a fixed sentence, and `ask` holds what the agent actually
 * asked — read from the transcript, where agent prose lives (§11), not from
 * the journal row. Absent when that entry cannot be found, and the UI then
 * falls back to a free-text answer.
 */
export const HumanQuestionSchema = z.strictObject({
  question: z.string(),
  kind: z.enum(['confirm', 'choice', 'text', 'agent']),
  ask: AgentAskSchema.optional(),
  choices: z.array(z.string()).optional(),
  context: z
    .strictObject({
      diffRef: z.string().optional(),
      gateLogRef: z.string().optional(),
      transcriptCursor: z.number().int().optional(),
    })
    .optional(),
})

/**
 * §9's sixth verb, and the only one that is a question rather than an order.
 *
 * The body is the operator's own words, so it is bounded here rather than
 * trusted: this becomes a prompt, and an unbounded one is a bill.
 */
export const MonitorAskSchema = z.strictObject({
  text: z.string().min(1).max(4_000),
})

/**
 * What asking returns, which is not an answer.
 *
 * It used to be `{ answer, model }` — the finished prose, produced inside the
 * request. That made the turn's lifetime the browser's connection, so a tab
 * that navigated or a laptop that slept killed the monitor mid-thought. The
 * turn belongs to the daemon now and the answer arrives in the conversation,
 * so this says only that the question was accepted and who is working on it.
 */
export const MonitorAskedSchema = z.strictObject({
  asked: z.literal(true),
  /** The model that will answer, so the operator knows what they are waiting for. */
  model: z.string(),
})

export type MonitorAsked = z.infer<typeof MonitorAskedSchema>

/**
 * The conversation so far. Entries are transcript entries and are deliberately
 * unvalidated here, exactly as a phase's are: the UI owns that union
 * (`ui/src/transcript.ts`) and validates each row as it renders it, so a new
 * event kind reaches the operator as an unknown row rather than a failed page.
 *
 * `pending` is true while a turn is running. The monitor journals as it thinks,
 * so this is what tells a client the difference between an answer still
 * arriving and a conversation that has stopped growing.
 */
export const MonitorHistorySchema = z.strictObject({
  entries: z.array(z.unknown()),
  pending: z.boolean(),
})

/**
 * What a `git diff` needs, not the diff itself. Computing it means running git
 * in the lane, which is the git unit's job; the node view asks for it by ref.
 */
export const DiffRefSchema = z.strictObject({
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  lane: z.string().nullable(),
})

/**
 * What a phase changed (§10): the files with their line counts, and the patch
 * when asked for. Read by the git unit (`integration/changes.ts`) from the
 * lane's working tree while the lane holds the branch, and from the branch
 * itself after that — `source` says which, because they can differ: a working
 * tree has edits no commit has yet.
 *
 * `patch` is null when the client did not ask (`?patch=true`), and the summary
 * card never does. `truncated` is about the patch alone; the per-file counts
 * come from `--numstat` and are complete whatever the patch's size.
 */
export const ChangedFileSchema = z.strictObject({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'type_changed',
    'unmerged',
    'untracked',
    'unknown',
  ]),
  /** Null for a binary file. */
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  binary: z.boolean(),
})

export const NodeChangesSchema = z.strictObject({
  runId: z.string(),
  nodeId: z.string(),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  lane: z.string().nullable(),
  source: z.enum(['worktree', 'branch', 'none']),
  files: z.array(ChangedFileSchema),
  totals: z.strictObject({
    files: z.number().int(),
    additions: z.number().int(),
    deletions: z.number().int(),
  }),
  patch: z.string().nullable(),
  truncated: z.boolean(),
})

/**
 * One agent turn's session decision (§15), on the wire.
 *
 * A closed `reason` vocabulary rather than a sentence, for the same reason the
 * journal's is closed: the browser renders the wording, so a daemon that sent
 * prose would be deciding how a UI reads, and a vendor's own words about a
 * session are exactly what §11 keeps off this wire. `sessionId` is an
 * identifier, like the one `NodeSummary` already carries.
 *
 * The schema is deliberately permissive about `reason` — a string, not an
 * enum. A daemon newer than the browser serving it must not have its node view
 * fail to parse over a reason token that was added since; an unknown token
 * renders as itself, which is worse than a sentence and much better than a
 * blank page.
 */
export const SessionTurnSchema = z.strictObject({
  /** The slot named by `spawn_agent`, or `takeover` for §9's handoff. */
  slot: z.string(),
  disposition: z.enum(['reused', 'fresh']),
  /** The id being continued. Present on `reused`. */
  sessionId: z.string().optional(),
  /** Why this turn was cold. Present on `fresh`. */
  reason: z.string().optional(),
  /** Epoch ms, so the panel can order and age its rows. */
  at: z.number().int(),
})

/**
 * The phase's pull request, as `open_pr` recorded it. `url` only when it
 * opened; `reason` only when it did not — `unavailable` (no `gh`) or `failed`.
 */
export const PullRequestRefSchema = z.strictObject({
  opened: z.boolean(),
  url: z.string().nullable(),
  number: z.number().int().nullable(),
  reason: z.enum(['unavailable', 'failed']).nullable(),
})

/** One process a node is running (`processes/list.ts`). The command is the agent's or the gate's own text. */
export const NodeProcessSchema = z.strictObject({
  pid: z.number().int(),
  kind: z.enum(['agent', 'gate']),
  mode: z.enum(['foreground', 'background']),
  command: z.string(),
  gateId: z.string().nullable(),
  /** Epoch ms. */
  startedAt: z.number(),
  descendants: z.number().int(),
})

export const NodeDetailSchema = z.strictObject({
  runId: z.string(),
  node: NodeSummarySchema,
  /** What this attempt has done in the integration worktree, oldest first. */
  integration: z.array(IntegrationTimelineEntrySchema),
  diff: DiffRefSchema,
  /** Null until the node reaches `open_pr`. */
  pullRequest: PullRequestRefSchema.nullable(),
  transcript: z.strictObject({
    stream: z.enum(['transcript', 'raw']),
    /** The last `limit` entries. Transcripts are tailed, never paged backwards. */
    entries: z.array(z.unknown()),
  }),
  /**
   * One entry per declared gate the journal has seen run, newest verdict
   * first-class, with the log tail-truncated.
   *
   * The verdict used to be absent, and the node view could only name the one
   * gate §9.1's question happened to point at — so a phase whose lint gate
   * passed and whose unit gate failed showed two identical rows unless a
   * human gate had been raised about one of them. `status` comes off the
   * journal's own `gate_result`, which is the same fact the guard read.
   *
   * `running` is the pair that has not closed: a `gate_started` with no
   * result after it. It is the state the panel's live clock is for, and the
   * reason `startedAt` is on the wire at all — the elapsed time has to be
   * measured from the daemon's clock, not from when the browser first saw
   * the row.
   */
  gates: z.array(
    z.strictObject({
      gateId: z.string(),
      log: z.string(),
      status: z.enum(['running', 'passed', 'failed', 'timed_out']),
      /** Epoch ms the latest attempt began, or null where only a result is on record. */
      startedAt: z.number().int().nullable(),
      /** Epoch ms the latest verdict landed. Null while it is still running. */
      finishedAt: z.number().int().nullable(),
      /** The runner's measurement of the latest run. Null while it is still running. */
      durationMs: z.number().int().nullable(),
      /** The latest verdict was served from the cache — `durationMs` is what it cost then. */
      cached: z.boolean(),
      /** How many verdicts this gate has produced on this node, cached ones included. */
      runs: z.number().int(),
    }),
  ),
  /** Every agent turn's session decision, oldest first (§15). */
  sessions: z.array(SessionTurnSchema),
  question: HumanQuestionSchema.nullable(),
  /**
   * What the node is running right now as processes — its agent's commands,
   * foreground and background, and its gates — so a phase waiting on one is
   * not read as stuck (`processes/list.ts`). Null when there is no list to
   * give: the run is not live here, or the process table cannot be read.
   */
  processes: z.array(NodeProcessSchema).nullable(),
})

// ---------------------------------------------------------------------------
// The run-level rollup — §15.6, §13.7
// ---------------------------------------------------------------------------

/**
 * A reported total, or an honest statement that it is not reported.
 *
 * This mirrors `usage.ts`'s `CostTotal`/`CacheTotal` onto the wire *including
 * their three statuses*, rather than flattening them to numbers. A flattened
 * wire would put the decision "what does a silent harness count as" in the
 * browser, where it would be made by whichever `?? 0` was written first — and
 * the answer that falls out of that is 0%, which is precisely the claim §15.6
 * exists to prevent. codex reports no cost at all; a run of codex nodes has an
 * unknown bill, not a free one.
 *
 * `…SoFar` names survive the crossing for the same reason they exist in the
 * module: a caller cannot reach a partial figure without saying so in the type.
 */
export const CostTotalSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('complete'),
    usd: z.number(),
    reportedSessions: z.number().int(),
  }),
  z.strictObject({
    status: z.literal('partial'),
    usdSoFar: z.number(),
    reportedSessions: z.number().int(),
    missingSessions: z.number().int(),
  }),
  z.strictObject({ status: z.literal('unreported'), missingSessions: z.number().int() }),
])

export const CacheTotalSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('complete'),
    readTokens: z.number().int(),
    writeTokens: z.number().int(),
    promptTokens: z.number().int(),
    reportedSessions: z.number().int(),
  }),
  z.strictObject({
    status: z.literal('partial'),
    readTokensSoFar: z.number().int(),
    writeTokensSoFar: z.number().int(),
    promptTokensSoFar: z.number().int(),
    reportedSessions: z.number().int(),
    missingSessions: z.number().int(),
  }),
  z.strictObject({ status: z.literal('unreported'), missingSessions: z.number().int() }),
])

/**
 * How often reuse engaged (§15). `fresh` is an open tally rather than a field
 * per reason, so a daemon that learns a new reason token does not need the
 * browser to be redeployed before the number stops being wrong.
 */
export const ReuseTotalsSchema = z.strictObject({
  turns: z.number().int(),
  reused: z.number().int(),
  fresh: z.array(z.strictObject({ reason: z.string(), count: z.number().int() })),
})

/**
 * Who worked, against who the plan said would. `substituted` is the field to
 * read next to a cost that overran: every substitution ran at a tier at or
 * above the one budgeted for, so a run can be entirely green and still have
 * been staffed dearer than planned. `warmReuse` is the part of that the
 * scheduler chose rather than was forced into — phases promoted to a member
 * whose session was already open, trading model rate against cold starts —
 * and it is a subset of `substituted`, never an addition to it.
 *
 * Empty `members` is the normal shape for an unstaffed workflow, not an error.
 */
export const CrewTotalsSchema = z.strictObject({
  members: z.array(
    z.strictObject({
      member: z.string(),
      tier: z.number().int(),
      /** Phases implemented. */
      nodes: z.number().int(),
      coveredFor: z.number().int(),
    }),
  ),
  asPlanned: z.number().int(),
  substituted: z.number().int(),
  warmReuse: z.number().int(),
  /** Substitutions that ran above the planned member's tier. */
  promoted: z.number().int(),
  idle: z.array(z.string()),
})

/**
 * What one run's agents cost and what reuse bought — the two halves that only
 * mean something together (§15.6). Its own endpoint rather than a block on the
 * snapshot: computing it reads every node's transcript in full, and the
 * snapshot is re-read on every event that lands.
 */
/**
 * What the run decided with nobody watching (`src/decisions/unattended.ts`):
 * questions a `--retry-after` timer or the coordinator answered, and the
 * coordinator's own operations, oldest first. `summary` is the line `status`
 * prints, an agent's question header and picked option included.
 */
export const UnattendedResponseSchema = z.strictObject({
  runId: z.string(),
  decisions: z.array(
    z.strictObject({
      at: z.number().int(),
      node: z.string().nullable(),
      by: z.enum(['unattended', 'coordinator']),
      category: z.enum(['retry', 'agent_question', 'plan_question', 'merge_commit', 'other', 'action', 'reverted_deletion']),
      summary: z.string(),
    }),
  ),
})

/**
 * `GET /api/runs/:runId/integration`: every step every node took in the
 * integration worktree, newest first. The run view's "what has the worktree
 * been doing" — the phase view's timeline is one attempt of one node, this is
 * the whole run. Log tails are not here: the phase view has them, and tailing
 * every step's file to answer a list would read the run's logs on every poll.
 */
export const IntegrationHistoryResponseSchema = z.strictObject({
  runId: z.string(),
  steps: z.array(IntegrationStepSchema.extend({ nodeId: z.string() })),
})

/** `analytics.ts`'s `TimeSplit`, on the wire. The four buckets partition `spanMs`. */
export const TimeSplitSchema = z.strictObject({
  spanMs: z.number().int(),
  laneQueueMs: z.number().int(),
  workingMs: z.number().int(),
  capacityWaitMs: z.number().int(),
  suspendedMs: z.number().int(),
  gatePoolQueueMs: z.number().int(),
  gateRunMs: z.number().int(),
})

/** One activity of `activity.ts`: a pipeline step, a gate run, a chore, or an integration step. */
export const ActivitySchema = z.strictObject({
  node: z.string(),
  kind: z.enum(['step', 'gate', 'chore', 'integration']),
  id: z.string(),
  attempt: z.number().int().nullable(),
  harness: z.string(),
  model: z.string(),
  crew: z.string().nullable(),
  tier: z.number().int().nullable(),
  startedAt: z.number().int(),
  /** Null while in progress: the client's clock counts from `startedAt`. */
  endedAt: z.number().int().nullable(),
  outcome: z.string().nullable(),
  cached: z.boolean(),
})

/**
 * `GET /api/runs/:runId/analytics`: where the run's time has gone so far —
 * `analytics.ts`'s per-node split and critical path beside `activity.ts`'s
 * flat list of what each node did and for how long. Computed on request, so
 * a run in progress reports floors and says so (`partial`).
 */
export const RunAnalyticsResponseSchema = z.strictObject({
  runId: z.string(),
  status: z.enum(RUN_STATUSES),
  startedAt: z.number().int(),
  endedAt: z.number().int().nullable(),
  /** The moment every figure is true as of. */
  asOf: z.number().int(),
  elapsedMs: z.number().int(),
  partial: z.boolean(),
  nodes: z.array(
    z.strictObject({
      nodeId: z.string(),
      name: z.string(),
      wave: z.number().int(),
      status: z.enum(NODE_STATUSES),
      harness: z.string(),
      model: z.string(),
      crew: z.string().nullable(),
      tier: z.number().int().nullable(),
      startedAt: z.number().int().nullable(),
      finishedAt: z.number().int().nullable(),
      inFlight: z.boolean(),
      split: TimeSplitSchema,
    }),
  ),
  activities: z.array(ActivitySchema),
  criticalPath: z.array(
    z.strictObject({
      nodeId: z.string(),
      wave: z.number().int(),
      gapMs: z.number().int(),
      startedAt: z.number().int(),
      endsAt: z.number().int(),
      split: TimeSplitSchema,
    }),
  ),
  tailGapMs: z.number().int(),
  laneIdleness: z.strictObject({
    capacity: z.number().int(),
    slotMs: z.number().int(),
    idleSlotMs: z.number().int(),
    idleFraction: z.number(),
    freeWallMs: z.number().int(),
  }),
  gaps: z.array(
    z.strictObject({
      kind: z.enum(['gate_pool_events_missing', 'gate_durations_unrecorded']),
      resources: z.array(z.string()),
      gates: z.array(z.string()).optional(),
      needs: z.string(),
    }),
  ),
})

export const RunUsageResponseSchema = z.strictObject({
  runId: z.string(),
  reuse: ReuseTotalsSchema,
  crew: CrewTotalsSchema,
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Sessions counted — one per session, however many turns a node took. */
  sessions: z.number().int(),
  cost: CostTotalSchema,
  cache: CacheTotalSchema,
})

// ---------------------------------------------------------------------------
// Workflows — §10's Editor row
// ---------------------------------------------------------------------------

/**
 * The documents a run can be started from, by id. Deliberately thin: the list
 * exists so the editor can offer something to open, and anything richer would
 * mean parsing every file on disk to answer a menu.
 */
export const WorkflowListResponseSchema = z.strictObject({
  workflows: z.array(z.strictObject({ id: z.string() })),
})

/**
 * One workflow, validated on the way out with the same schema the executor
 * parses it with. A document the daemon cannot vouch for is refused rather
 * than served: the editor's whole claim is that it cannot bless a workflow the
 * executor would reject, and that claim has to hold in both directions.
 */
export const WorkflowResponseSchema = z.strictObject({
  id: z.string(),
  workflow: WorkflowSchema,
})

/**
 * A save. The body is the workflow itself rather than a wrapper — there is no
 * second field to carry, and `parseWorkflow` is the validation either way.
 */
export const SaveWorkflowRequestSchema = WorkflowSchema

/**
 * What a save did to a run that was still in flight (§9's amend path).
 *
 * A save against a workflow with no live run answers `{ok: true}` as before;
 * one that amended a run answers with this instead, because "the document was
 * written" and "three branches were rebased under a running plan" are not the
 * same event and an editor that could not tell them apart would say nothing
 * about the second.
 *
 * Every field is a node id or a classification from the journal's own
 * vocabulary. There is no field a phase body could reach.
 */
export const AmendResponseSchema = z.strictObject({
  ok: z.literal(true),
  /** 1 for the run's first amendment. Matches the journalled ordinal. */
  amendment: z.number().int(),
  runId: z.string(),
  changes: z.array(z.strictObject({ node: z.string(), kind: z.string() })),
  /** Changed nodes plus their transitive dependents, topologically ordered. */
  affected: z.array(z.string()),
  /** Not-yet-started nodes that took the change immediately. */
  applied: z.array(z.string()),
  /** Already-`done` nodes rebased, in the order they were rebased. */
  rebased: z.array(z.string()),
  /**
   * Affected nodes that took neither: running, waiting or parked, they pick
   * the change up only once they stop — their next attempt or step. Absent
   * from an older daemon.
   */
  waiting: z.array(z.strictObject({ node: z.string(), status: z.string() })).optional(),
})

// ---------------------------------------------------------------------------
// Plan review — §19
// ---------------------------------------------------------------------------

/**
 * Where an issue came from, so the page can say which file to open: the
 * workflow document, the project's `.vinta-ai-workflows.yaml`, or a reference
 * from the workflow into the plan.
 */
export const PlanIssueSchema = z.strictObject({
  path: z.string(),
  source: z.enum(['workflow', 'config', 'reference']),
  message: z.string(),
})

/** One row of the plan list. Enough to choose one, and to see which need attention. */
export const PlanSummarySchema = z.strictObject({
  id: z.string(),
  title: z.string().nullable(),
  planRef: z.string().nullable(),
  phases: z.number().int().nullable(),
  valid: z.boolean(),
  status: z.enum(REVIEW_STATUSES),
  openComments: z.number().int(),
  unsentComments: z.number().int(),
})

export const PlanListResponseSchema = z.strictObject({ plans: z.array(PlanSummarySchema) })

export const PhaseMaterialsSchema = z.strictObject({
  brief: z.string().nullable(),
  prompts: z.strictObject({
    implementer: z.string().nullable(),
    fixer: z.string().nullable(),
  }),
  chores: z.record(z.string(), z.string()),
  error: z.string().nullable(),
})

/**
 * Everything the review page draws. The workflow is the *resolved* one, as on
 * the editor's endpoint, and it is nullable for the same reason the page still
 * opens on a broken plan: the issue list is the most useful thing on it then.
 */
export const PlanViewResponseSchema = z.strictObject({
  id: z.string(),
  stamp: z.string(),
  workflow: WorkflowSchema.nullable(),
  valid: z.boolean(),
  issues: z.array(PlanIssueSchema),
  /** Worth reading before the run, and no part of `valid`: two parallel phases adding migrations to one app. */
  warnings: z.array(PlanIssueSchema),
  waves: z.record(z.string(), z.number().int()),
  plan: z
    .strictObject({ ref: z.string(), title: z.string().nullable(), markdown: z.string() })
    .nullable(),
  phases: z.record(z.string(), PhaseMaterialsSchema),
})

export const PresenceSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('listening'), since: z.string() }),
  z.strictObject({ state: z.literal('working'), lastSeenAt: z.string() }),
  z.strictObject({ state: z.literal('away'), lastSeenAt: z.string().nullable() }),
  /** A maestro authoring session is the plan's reviewer (§21.4). */
  z.strictObject({ state: z.literal('hosted'), session: z.string(), status: z.enum(AUTHORING_STATUSES) }),
])

/**
 * The review document as it is on disk, the agent's presence, and the stamp
 * of the files the view is built from. Polled: the page re-reads the view only
 * when `stamp` moves, which is how an edit the agent makes shows up.
 */
export const PlanReviewResponseSchema = z.strictObject({
  id: z.string(),
  stamp: z.string(),
  /** Repo-relative path of the review file, for the "it lives here" line. */
  path: z.string(),
  review: PlanReviewSchema,
  presence: PresenceSchema,
})

export const CommentRequestSchema = z.strictObject({
  anchor: AnchorSchema,
  body: z.string().trim().min(1).max(MAX_BODY),
  quote: z.string().max(MAX_QUOTE).optional(),
})

export const ReplyRequestSchema = z.strictObject({ body: z.string().trim().min(1).max(MAX_BODY) })

export const CommentStatusRequestSchema = z.strictObject({ status: z.enum(COMMENT_STATUSES) })

/**
 * A chat message. `send: 'unsent'` also sends every comment the agent has not
 * seen yet — the review page's "Send to agent". The body may then be empty.
 */
export const ChatRequestSchema = z.strictObject({
  body: z.string().max(MAX_BODY),
  send: z.enum(['unsent', 'none']).default('none'),
})

// ---------------------------------------------------------------------------
// Architecture review — §23
// ---------------------------------------------------------------------------

/** One row of the architecture list. */
export const ArchitectureSummarySchema = z.strictObject({
  id: z.string(),
  title: z.string().nullable(),
  /** Repo-relative path of the `.architecture.json`. */
  path: z.string(),
  /** The document's own status, `null` when it does not parse. */
  documentStatus: z.enum(['draft', 'agreed']).nullable(),
  valid: z.boolean(),
  status: z.enum(REVIEW_STATUSES),
  openComments: z.number().int(),
  unsentComments: z.number().int(),
})

export const ArchitectureListResponseSchema = z.strictObject({ architectures: z.array(ArchitectureSummarySchema) })

/**
 * Everything the architecture page draws. The document is null when it does
 * not parse, and the issues then say why, by path: the page still opens, as
 * the plan page does on a broken plan.
 */
export const ArchitectureViewResponseSchema = z.strictObject({
  id: z.string(),
  stamp: z.string(),
  path: z.string(),
  architecture: ArchitectureSchema.nullable(),
  valid: z.boolean(),
  issues: z.array(z.strictObject({ path: z.string(), message: z.string() })),
  /** Repo-relative path of the rendered Markdown, and whether it matches the JSON. */
  markdownPath: z.string().nullable(),
  fresh: z.boolean(),
})

export const ArchitectureReviewResponseSchema = z.strictObject({
  id: z.string(),
  stamp: z.string(),
  path: z.string(),
  review: ArchitectureReviewSchema,
  presence: PresenceSchema,
})

export const ArchitectureCommentRequestSchema = z.strictObject({
  anchor: ArchitectureAnchorSchema,
  body: z.string().trim().min(1).max(MAX_BODY),
  quote: z.string().max(MAX_QUOTE).optional(),
})

/** §13.1's projection, for a plan that has not run: when each phase would start and end. */
export const PlanScheduleResponseSchema = z.strictObject({
  status: z.enum(['completed', 'stopped']),
  projectedMs: z.number(),
  nodes: z.array(
    z.strictObject({
      id: z.string(),
      wave: z.number().int(),
      startedAtMs: z.number().nullable(),
      finishedAtMs: z.number().nullable(),
      busyMs: z.number(),
      queueMs: z.number(),
    }),
  ),
  criticalPath: z.array(z.string()),
})

// ---------------------------------------------------------------------------
// Settings — §18.6
// ---------------------------------------------------------------------------

/** A path into `.vinta-ai-workflows.yaml`: keys, and indices into sequences. */
export const SettingsPathSchema = z
  .array(z.union([z.string().min(1).max(200), z.number().int().min(0)]))
  .min(1)
  .max(16)

/** One change the form made. The form sends these, never the document (§18.6). */
export const SettingsEditSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('set'), path: SettingsPathSchema, value: z.json() }),
  z.strictObject({ op: z.literal('delete'), path: SettingsPathSchema }),
])

/** sha256 of the file's text, as the read returned it. */
const SettingsHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** A save or a check: the form's edits, or the YAML tab's whole text, over the read's hash. */
export const SettingsChangeRequestSchema = z.union([
  z.strictObject({ hash: SettingsHashSchema, edits: z.array(SettingsEditSchema).min(1).max(1000) }),
  z.strictObject({ hash: SettingsHashSchema, text: z.string().max(1_000_000) }),
])

export const SettingsResponseSchema = z.strictObject({
  /** The file's name, relative to the checkout. */
  file: z.string(),
  text: z.string(),
  hash: SettingsHashSchema,
  /** `false` when the text is not YAML: the page shows the YAML tab alone. */
  parses: z.boolean(),
  /** The parsed file, or `null` when it does not parse. */
  value: z.unknown(),
  /** What is wrong with the file as it stands. Paths and rules, never values. */
  issues: z.array(IssueSchema),
  /** The bundled `vinta-ai-workflows-config.v1.schema.json` the form is drawn from. */
  schema: z.record(z.string(), z.unknown()),
  /** Top-level fields the form shows read-only, and the skill that changes them. */
  bootstrapOwned: z.array(z.string()),
  bootstrapSkill: z.string(),
})

export const SettingsCheckResponseSchema = z.strictObject({
  valid: z.boolean(),
  issues: z.array(IssueSchema),
  /** Bootstrap-owned fields the change would alter — warned about, not refused. */
  bootstrapChanged: z.array(z.string()),
})

export const SettingsSaveResponseSchema = z.strictObject({
  settings: SettingsResponseSchema,
  bootstrapChanged: z.array(z.string()),
})

// ---------------------------------------------------------------------------
// The WebSocket envelope
// ---------------------------------------------------------------------------

/**
 * Every frame is discriminated by `channel`, and both members are now here:
 * journalled events, and the PTY bytes `stream.ts` puts on the same socket.
 * A client that parses with `FrameSchema` therefore sees every frame the
 * daemon can send — which is what lets one socket carry a run *and* the
 * terminal attached to one of its nodes, instead of the terminal opening a
 * second connection because the first would have called its frames garbage.
 */
/**
 * One journalled event on the wire.
 *
 * Named rather than inlined because two endpoints now serve it — the live
 * frame below and §13.2's bounded page — and replay is only worth having if
 * what it folds is byte-for-byte what the live view folded. One schema is how
 * that stays true.
 */
export const JournalEventSchema = z.strictObject({
  id: z.number().int(),
  ts: z.number().int(),
  runId: z.string(),
  nodeId: z.string().nullable(),
  type: z.string(),
  payload: z.unknown(),
})

export const EventFrameSchema = z.strictObject({
  channel: z.literal('events'),
  runId: z.string(),
  /** The id of the last event in this frame — the client's next `since`. */
  cursor: z.number().int(),
  events: z.array(JournalEventSchema),
})

export const FrameSchema = z.discriminatedUnion('channel', [
  EventFrameSchema,
  PtyServerFrameSchema,
])

/**
 * §13.2's read: a bounded window of the log, for scrubbing a run's history.
 *
 * The stream cannot serve this. It tails — it hands out everything after a
 * cursor and keeps going — which is the right shape for watching a run and the
 * wrong one for a slider, where the client wants a page at a time and wants to
 * stop. So replay reads pages over HTTP and the socket stays what it is.
 *
 * `remaining` is what makes a slider possible before the whole log is loaded:
 * the client knows how many events it has *not* fetched, so the track can span
 * the entire run from the first page onward while the events behind it arrive
 * on demand. Events below the run's last id are immutable, so a page fetched
 * once is never fetched again.
 */
export const EventPageSchema = z.strictObject({
  runId: z.string(),
  /** The id of the last event in this page, or the requested `since` when empty. */
  cursor: z.number().int(),
  /** Events the journal holds after `cursor` — how much more there is to read. */
  remaining: z.number().int(),
  events: z.array(JournalEventSchema),
})

// ---------------------------------------------------------------------------
// The daemon's own log
// ---------------------------------------------------------------------------

/**
 * One record of the daemon log on the wire.
 *
 * The one schema here that is a *narrowing* rather than a description. `fields`
 * is `Record<string, string | number | boolean | null>` because `log/record.ts`
 * admits nothing else, and restating that here means a record which somehow
 * acquired a nested object is rejected at the boundary instead of reaching a
 * browser. Serving the daemon's own diagnostics is the endpoint most likely to
 * be pointed at an unfamiliar file — the log directory is a directory, and
 * anything could be sitting in it — so this parses what it reads rather than
 * trusting that this process wrote it.
 *
 * Nullable rather than optional, like every other response here: `run` and
 * `node` are absent from most records, and a client should not have to tell
 * "missing key" from "null" to render a table.
 */
export const LogRecordSchema = z.strictObject({
  ts: z.number().int(),
  /** Per-process, monotonic. Orders records written in the same millisecond. */
  seq: z.number().int(),
  pid: z.number().int(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  /** A dotted identifier: `daemon.listening`, `scheduler.node_status`. */
  event: z.string(),
  runId: z.string().nullable(),
  nodeId: z.string().nullable(),
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
})

/**
 * A window onto the log, and where to continue from.
 *
 * `cursor` is a position in the *file*, not in this result set, so a filtered
 * follow advances past records it did not return — narrowing to `error` costs
 * the client nothing per poll. It is opaque: the browser stores it and hands
 * it back.
 */
export const LogPageSchema = z.strictObject({
  records: z.array(LogRecordSchema),
  cursor: z.string(),
  /**
   * Retention pruned the file this client's cursor pointed into. There is a
   * gap between what it last saw and this page, and the view says so rather
   * than joining the two ends into a stream that looks continuous.
   */
  reset: z.boolean(),
  /** More is already waiting — poll again immediately rather than on the timer. */
  more: z.boolean(),
  /** Where the log is on disk, so the operator can open it in an editor. */
  path: z.string(),
})

export type LogRecordResponse = z.infer<typeof LogRecordSchema>
export type LogPage = z.infer<typeof LogPageSchema>

export type AmendResponse = z.infer<typeof AmendResponseSchema>
export type HumanQuestion = z.infer<typeof HumanQuestionSchema>
export type RunSummary = z.infer<typeof RunSummarySchema>
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>
export type NodeDetail = z.infer<typeof NodeDetailSchema>
export type NodeChanges = z.infer<typeof NodeChangesSchema>
export type ChangedFile = z.infer<typeof ChangedFileSchema>
export type SessionTurn = z.infer<typeof SessionTurnSchema>
export type RunUsageResponse = z.infer<typeof RunUsageResponseSchema>
export type UnattendedResponse = z.infer<typeof UnattendedResponseSchema>
export type IntegrationHistoryResponse = z.infer<typeof IntegrationHistoryResponseSchema>
export type RunAnalyticsResponse = z.infer<typeof RunAnalyticsResponseSchema>
export type WireActivity = z.infer<typeof ActivitySchema>
export type StartRunResponse = z.infer<typeof StartRunResponseSchema>
export type EventFrame = z.infer<typeof EventFrameSchema>
export type EventPage = z.infer<typeof EventPageSchema>
export type JournalEvent = z.infer<typeof JournalEventSchema>
export type Frame = z.infer<typeof FrameSchema>
export type Issue = z.infer<typeof IssueSchema>
export type SettingsEdit = z.infer<typeof SettingsEditSchema>
export type SettingsChangeRequest = z.infer<typeof SettingsChangeRequestSchema>
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>
export type SettingsCheckResponse = z.infer<typeof SettingsCheckResponseSchema>
export type SettingsSaveResponse = z.infer<typeof SettingsSaveResponseSchema>
export type WorkflowResponse = z.infer<typeof WorkflowResponseSchema>
export type WorkflowListResponse = z.infer<typeof WorkflowListResponseSchema>
export type PlanIssueResponse = z.infer<typeof PlanIssueSchema>
export type PlanSummary = z.infer<typeof PlanSummarySchema>
export type PlanListResponse = z.infer<typeof PlanListResponseSchema>
export type PlanViewResponse = z.infer<typeof PlanViewResponseSchema>
export type PlanReviewResponse = z.infer<typeof PlanReviewResponseSchema>
export type ArchitectureSummary = z.infer<typeof ArchitectureSummarySchema>
export type ArchitectureListResponse = z.infer<typeof ArchitectureListResponseSchema>
export type ArchitectureViewResponse = z.infer<typeof ArchitectureViewResponseSchema>
export type ArchitectureReviewResponse = z.infer<typeof ArchitectureReviewResponseSchema>
export type PresenceResponse = z.infer<typeof PresenceSchema>
export type PlanScheduleResponse = z.infer<typeof PlanScheduleResponseSchema>

/**
 * `validate.ts`'s issues on the wire. Its path is an array of segments; the
 * wire's is the dotted-and-bracketed rendering, so the browser shows the same
 * location string the CLI prints and neither has to re-derive the other's.
 */
export function toWireIssues(
  issues: readonly { readonly path: readonly (string | number)[]; readonly message: string }[],
  code = 'invalid_workflow',
): Issue[] {
  return issues.map((issue) => ({ path: formatPath(issue.path), code, message: issue.message }))
}

/** `nodes[2].depends_on[0].artifact`. The empty path is the document itself. */
export function formatPath(path: readonly (string | number)[]): string {
  return path.reduce<string>(
    (acc, segment) =>
      typeof segment === 'number' ? `${acc}[${segment}]` : acc === '' ? segment : `${acc}.${segment}`,
    '',
  )
}

/**
 * zod issues, flattened and stripped. `unrecognized_keys` is the one code
 * whose message quotes input — the key name — so it is replaced; every other
 * zod v4 message describes the expectation and never the received value.
 */
export function toIssues(error: z.ZodError): Issue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
    message: issue.code === 'unrecognized_keys' ? 'Unrecognized key' : issue.message,
  }))
}
