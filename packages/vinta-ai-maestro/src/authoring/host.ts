/**
 * Hosting `create-spec`, `plan-feature` and prototype-lab's `build-prototype`
 * sessions from the `ui` (§21, §22).
 *
 * **Maestro hosts; the skill authors.** This module starts an agent session,
 * carries the person's answers and messages to it one turn at a time, checks
 * the status block each turn ends with against the files, and records where
 * the session stands. It never writes a word of a spec, a plan or a round.
 *
 * **Turn-based, never blocking.** A hosted turn ends as soon as the agent has
 * written a round, and the answers start the next one, so no process is alive
 * while a person reads (§21.1). The session is the coordinator's pattern
 * (`monitor/monitor.ts`): `spawn` with the brief, keep the vendor's session
 * id, `resumeSessionId` on every later turn, down the model fallbacks when a
 * model is out of quota, a stale session absorbed with a cold brief, and one
 * turn at a time per session.
 *
 * **A plan session becomes its plan's reviewer** (§21.3–21.4). Its checked
 * `DONE` claims the review's listener file for the session, and from then on a
 * message sent on the review page is delivered under the review lock and
 * carried to the session as a turn — the object `review wait` would print.
 * An approval ends it `done`, and the claim with it.
 *
 * **A prototype session takes feedback in its viewer** (§22). Its checked
 * `DONE` starts `prototype-lab dev` for it, and from then on a message sent
 * from the viewer's Maestro tab is carried to it as a turn, with references
 * to what the person was looking at. Its reply is the turn's final text. An
 * approval ends it `done`, and the server with it.
 *
 * **What it logs is identifiers.** Session ids, statuses, refusal kinds and
 * counts. The feature prompt, the transcript and every round are the person's
 * and the agent's text about the codebase (§11), and live only in the
 * session's directory.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { parseProjectConfig, PROJECT_CONFIG_FILE, type ProjectConfig } from '../config/project-config.ts'
import type { AgentSession, HarnessAdapter } from '../harness/adapter.ts'
import { ClaudeCodeAdapter } from '../harness/claude-code.ts'
import { CodexAdapter } from '../harness/codex.ts'
import { type ModelFallbacks, spawnWithFallbacks } from '../harness/fallback.ts'
import { OpencodeAdapter } from '../harness/opencode.ts'
import type { AgentPermission } from '../harness/permissions.ts'
import { serializeInterviewAnswersSchema, serializeInterviewRoundSchema } from '../interview/schema.ts'
import { ensureLayout } from '../interview/store.ts'
import { OPERATOR_ROLE } from '../journal/transcript.ts'
import { nullLogger, type Logger } from '../log/index.ts'
import { QUESTION_TOOLS } from '../questions/agent-questions.ts'
import { locateWorkflow } from '../daemon/workflows.ts'
import { readArchitectureFile, listArchitectures, serializeArchitectureSchema } from '../architecture/index.ts'
import {
  deliver,
  repoRelative,
  reviewPathFor,
  storeForDocument,
  subjectOf,
  undelivered,
  WORKFLOW_FILE_SUFFIX,
  type AnyReview,
  type ReviewStore,
} from '../review/index.ts'
import type { Effort } from '../types.ts'
import {
  answeredBrief,
  type BriefContext,
  claimBrief,
  contractBrief,
  firstBrief,
  ARCHITECTURE_SCHEMA_FILE,
  INTERVIEW_SCHEMA_FILES,
  operatorBrief,
  prototypeApprovedBrief,
  prototypeTurnBrief,
  resumeBrief,
  reviewOpenBrief,
  reviewTurnBrief,
  skillFile,
} from './brief.ts'
import {
  absoluteIn,
  architectureCoverage,
  artifactDiagramFailures,
  checkArtifacts,
  checkRound,
  parseStatusBlock,
  roundDiagramFailures,
  type ClaimContext,
} from './claims.ts'
import {
  appendTranscript,
  AUTHORING_SESSION_ENV,
  type AuthoringRecord,
  type AuthoringSkill,
  FINAL_STATUSES,
  interviewDirFor,
  listRecords,
  LIVE_STATUSES,
  newSessionId,
  readRecord,
  readTranscript,
  sessionDir,
  writeRecord,
} from './record.ts'
import { authoringAttention, reasonOf } from '../attention/attention.ts'
import type { AttentionSink } from '../attention/sink.ts'
import { outOfScope, ownDirsWithin, snapshot as gitSnapshot, type Snapshot } from './scope.ts'
import {
  appendChat,
  BUILD_LOG,
  checkPrototypeFolder,
  checkSetup,
  newEntryId,
  type PrototypeBuilder,
  type SetupRefusal,
  prototypesDirOf,
  prototypeSkillFile,
  readChat,
  replyOf,
  runBuild,
  undeliveredMessages,
} from './prototype.ts'
import { BOOTSTRAP_SKILL, bootstrapScope, bootstrapSkillFile, checkBootstrapDone } from './bootstrap.ts'
import { PrototypeServers } from './prototype-server.ts'
import type { ChatEntry, PrototypeMessageRequest, PrototypeView } from './prototype-wire.ts'
import { PrototypeMessageRequestSchema } from './prototype-wire.ts'

/** The role maestro's own messages to the agent are filed under in the transcript. */
export const MAESTRO_ROLE = 'maestro'

/** Claims that may fail in a row before the session stops for a person (§21.2). */
const CLAIM_RETRIES = 1

const DEFAULT_PLANS_DIR = 'ai-plans'

export interface AdapterSpec {
  readonly harness: AuthoringRecord['harness']
  readonly permission: AgentPermission
  /** Where claude-code's per-session settings file goes. */
  readonly settingsDir: string
  /** Absolute directories the editing tools may write in. */
  readonly writeScope: readonly string[]
}

export interface AuthoringHostOptions {
  readonly repoDir: string
  /** `<repo>/.vinta-ai-maestro`. */
  readonly storeRoot: string
  /** The `ui`'s `--permission`. `judged` runs at `auto`, as the coordinator's does. */
  readonly permission: AgentPermission
  /** Builds the adapter for one session. Tests pass a fake. */
  readonly adapterFor?: (spec: AdapterSpec) => HarnessAdapter
  /** Injected for tests; defaults to `git status`. */
  readonly snapshot?: (repoDir: string) => Promise<Snapshot | null>
  readonly logger?: Logger
  readonly now?: () => Date
  /** §22.3's servers. Tests pass a fake `serve`. */
  readonly prototypeServers?: PrototypeServers
  /** §22.2's build check. Tests pass a fake. */
  readonly buildPrototype?: PrototypeBuilder
  /** The daemon's origin, for the Maestro tab. Set later with `setDaemonUrl` when the port is not known yet. */
  readonly daemonUrl?: string
  /**
   * Told when a session moves into a status that waits on a person: an
   * interview round, something to review, a stall or a failure (§9.1). The
   * `ui` passes the OS channel. Only transitions are announced, so a re-save
   * of the same status, and a `ui` restart that finds a session already
   * waiting, announce nothing.
   */
  readonly attention?: AttentionSink
  /**
   * §21.6: a `vinta-ai-workflows` CLI this `ui` may run to install the
   * bootstrap skills, from the page and after the person confirms the dry run.
   * Maestro Desktop passes the one in its runtime; absent everywhere else.
   */
  readonly workflowsCli?: string | null
}

export interface CreateInput {
  readonly skill: AuthoringSkill
  readonly harness: AuthoringRecord['harness']
  readonly model: string
  readonly effort: Effort | null
  readonly prompt: string
  /** Repo-relative, for a plan session. */
  readonly spec?: string
  /** Repo-relative: a plan or architecture session's agreed prototype folder (§22.7). */
  readonly prototype?: string
  /** Repo-relative: a plan session's approved `.architecture.json` (§23.4). */
  readonly architecture?: string
  readonly origin?: string
}

/** **Host an agent here** (§21.4). */
export interface HostReviewInput {
  /** The workflow id, for a plan's review. */
  readonly workflow?: string
  /** The architecture id, for an architecture's (§23.3). */
  readonly architecture?: string
  readonly harness: AuthoringRecord['harness']
  readonly model: string
  readonly effort: Effort | null
}

export type HostRefusal =
  | 'skill_missing'
  | 'bootstrap_missing'
  | 'spec_missing'
  | 'unknown_session'
  | 'session_closed'
  | 'not_waiting'
  | 'not_stoppable'
  | 'plan_missing'
  | 'architecture_missing'
  | 'review_hosted'
  | 'review_attended'
  | 'prototype_lab_missing'
  | 'prototype_tab_missing'
  | 'prototyping_disabled'
  | 'prototype_missing'
  | 'not_prototype'
  | 'server_failed'

export type HostResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: HostRefusal }

type Turn =
  | { readonly kind: 'first' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'message'; readonly text: string; readonly shown: string; readonly role: string }
  /** Hand the review's undelivered messages over, if there still are any when the turn runs. */
  | { readonly kind: 'review' }
  /** Hand the prototype tab's undelivered messages over, likewise (§22.5). */
  | { readonly kind: 'prototype' }

/** The project's plans directory, repo-relative with forward slashes. */
export function plansDirOf(repoDir: string): string {
  const config = readConfig(repoDir)
  const declared = (config?.project as { ai_plans_dir?: unknown } | undefined)?.ai_plans_dir
  if (typeof declared !== 'string' || declared.trim() === '' || isAbsolute(declared)) return DEFAULT_PLANS_DIR
  const rel = relative(repoDir, resolve(repoDir, declared))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return DEFAULT_PLANS_DIR
  return rel.split(sep).join('/')
}

/** Whether the project opted in to §22 with `integrations.prototype-lab: enabled`. */
export function prototypingEnabledOf(repoDir: string): boolean {
  return readConfig(repoDir)?.integrations?.['prototype-lab'] === 'enabled'
}

function fallbacksOf(repoDir: string): ModelFallbacks | undefined {
  return readConfig(repoDir)?.maestro?.defaults?.model_fallbacks as ModelFallbacks | undefined
}

function readConfig(repoDir: string): ProjectConfig | null {
  let text: string
  try {
    text = readFileSync(join(repoDir, PROJECT_CONFIG_FILE), 'utf8')
  } catch {
    return null
  }
  const parsed = parseProjectConfig(text)
  return parsed.ok ? parsed.config : null
}

/** The adapter the `ui` gives a session: the one its record names, scoped as §21.1 says. */
export function defaultAdapterFor(spec: AdapterSpec): HarnessAdapter {
  const permission = spec.permission === 'judged' ? 'auto' : spec.permission
  // A hosted turn ends at its status block: whatever the agent left running in
  // the background is killed with it, rather than holding the turn open while
  // a person waits on the page.
  switch (spec.harness) {
    case 'claude-code':
      return new ClaudeCodeAdapter({
        permission,
        settingsDir: spec.settingsDir,
        writeScope: spec.writeScope,
        backgroundWork: false,
      })
    case 'codex':
      return new CodexAdapter({ permission, backgroundWork: false })
    case 'opencode':
      return new OpencodeAdapter()
  }
}

export class AuthoringHost {
  readonly #options: AuthoringHostOptions
  readonly #log: Logger
  /** One turn at a time per session. */
  readonly #queues = new Map<string, Promise<unknown>>()
  /** The live turn's session, so Stop can cut it. */
  readonly #live = new Map<string, AgentSession>()
  /** Bumped by Stop and Discard, so turns queued before them do not run. */
  readonly #epochs = new Map<string, number>()
  /** Sessions whose live turn Stop or Discard cut. */
  readonly #cut = new Set<string>()
  readonly #servers: PrototypeServers
  #daemonUrl: string | null

  constructor(options: AuthoringHostOptions) {
    this.#options = options
    this.#log = options.logger ?? nullLogger()
    this.#servers = options.prototypeServers ?? new PrototypeServers({ logger: this.#log })
    this.#daemonUrl = options.daemonUrl ?? null
  }

  /** The daemon's origin, once it is bound. The Maestro tab calls it. */
  setDaemonUrl(url: string): void {
    const parsed = new URL(url)
    // The tab runs on loopback beside the prototype server, whatever `--host` bound.
    if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') parsed.hostname = '127.0.0.1'
    this.#daemonUrl = parsed.origin
  }

  /** Stops every prototype server. For the `ui`'s shutdown. */
  async shutdown(): Promise<void> {
    await this.#servers.stopAll()
  }

  /** The `ui`'s `--permission`, which every session runs under. */
  get permission(): AgentPermission {
    return this.#options.permission
  }

  /** §21.6: the `vinta-ai-workflows` CLI the page's install step runs, or null when there is none. */
  get workflowsCli(): string | null {
    return this.#options.workflowsCli ?? null
  }

  get #now(): Date {
    return this.#options.now?.() ?? new Date()
  }

  /**
   * A session recorded mid-turn by a `ui` that is gone has no turn: it is
   * `interrupted`, and Retry resumes it. Called once, at startup.
   */
  recover(): void {
    for (const record of listRecords(this.#options.storeRoot)) {
      if (!LIVE_STATUSES.has(record.status)) continue
      this.#save({ ...record, status: 'interrupted', reason: 'ui_restarted' })
      this.#log.info('authoring.recovered', { session: record.id })
    }
  }

  list(): AuthoringRecord[] {
    return listRecords(this.#options.storeRoot)
  }

  get(id: string): AuthoringRecord | null {
    return readRecord(this.#options.storeRoot, id)
  }

  transcript(id: string, limit?: number): unknown[] {
    return readTranscript(this.#options.storeRoot, id, limit)
  }

  /** The interview directory of a session, absolute. */
  interviewDir(record: AuthoringRecord): string {
    return absoluteIn(this.#options.repoDir, record.interview_dir)
  }

  /** Where the records live: §24's share records sit beside them. */
  storeRoot(): string {
    return this.#options.storeRoot
  }

  /** The repo's plans directory, repo-relative. */
  plansDir(): string {
    return plansDirOf(this.#options.repoDir)
  }

  /** The repo's prototypes directory, repo-relative (§22.2). */
  prototypesDir(): string {
    return prototypesDirOf(this.#options.repoDir)
  }

  /** Whether the project has prototype-lab's skill in one of §22.2's places. */
  hasPrototypeSkill(): boolean {
    return prototypeSkillFile(this.#options.repoDir) !== null
  }

  /** Whether the project opted in to prototyping (§22.6). */
  prototypingEnabled(): boolean {
    return prototypingEnabledOf(this.#options.repoDir)
  }

  /** The first piece of §22.6's setup the project lacks, or null. */
  prototypeSetup(): SetupRefusal | null {
    return checkSetup(this.#options.repoDir)
  }

  /** Waits for every queued turn. For tests and for a clean shutdown. */
  async idle(): Promise<void> {
    while (true) {
      const pending = [...this.#queues.values()]
      if (pending.length === 0) return
      await Promise.allSettled(pending)
      if ([...this.#queues.values()].every((queue) => pending.includes(queue))) return
    }
  }

  create(input: CreateInput): HostResult<AuthoringRecord> {
    const { repoDir } = this.#options
    if (input.skill === 'build-prototype') {
      if (!this.prototypingEnabled()) return { ok: false, code: 'prototyping_disabled' }
      const missing = checkSetup(repoDir)
      if (missing !== null) return { ok: false, code: missing }
    } else if (input.skill === BOOTSTRAP_SKILL) {
      // §21.6: the bootstrap is what a project without the skills runs, so it is never `skill_missing`.
      if (bootstrapSkillFile(repoDir) === null) return { ok: false, code: 'bootstrap_missing' }
    } else if (!existsSync(join(repoDir, ...skillFile(input.skill).split('/')))) {
      return { ok: false, code: 'skill_missing' }
    }
    if (input.spec !== undefined && !this.#insidePlans(input.spec)) return { ok: false, code: 'spec_missing' }
    if (input.prototype !== undefined && !this.#isPrototypeFolder(input.prototype)) {
      return { ok: false, code: 'prototype_missing' }
    }
    if (input.architecture !== undefined && !this.#isArchitecture(input.architecture)) {
      return { ok: false, code: 'architecture_missing' }
    }

    return { ok: true, value: this.#start(input, null) }
  }

  /**
   * **Host an agent here** (§21.4): a plan session that skips the interview and
   * answers the review of a plan written elsewhere.
   */
  hostReview(input: HostReviewInput): HostResult<AuthoringRecord> {
    const { repoDir } = this.#options
    const skill = input.architecture === undefined ? 'plan-feature' : 'plan-architecture'
    if (!existsSync(join(repoDir, ...skillFile(skill).split('/')))) return { ok: false, code: 'skill_missing' }
    const plans = join(repoDir, ...this.plansDir().split('/'))
    const located =
      input.architecture === undefined
        ? input.workflow === undefined
          ? null
          : locateWorkflow(plans, input.workflow)
        : (listArchitectures(plans).get(input.architecture) ?? null)
    const missing = input.architecture === undefined ? 'plan_missing' : 'architecture_missing'
    if (located === null) return { ok: false, code: missing }
    const document = relative(repoDir, located).split(sep).join('/')
    if (!this.#insidePlans(document)) return { ok: false, code: missing }
    const store = this.#reviewStore(document)
    if (store.hosted() !== null) return { ok: false, code: 'review_hosted' }
    if (store.presence().state === 'listening') return { ok: false, code: 'review_attended' }
    const { workflow: _workflow, architecture: _architecture, ...agent } = input
    const record = this.#start({ ...agent, skill, prompt: '' }, document)
    return { ok: true, value: record }
  }

  /**
   * The review page saved a message or an approval for the plan or
   * architecture `id`. If a hosted session holds its claim, its next turn
   * carries it.
   */
  reviewSent(id: string, kind: 'plan' | 'architecture' = 'plan'): void {
    for (const record of this.list()) {
      if (record.review === null || FINAL_STATUSES.has(record.status)) continue
      const named = subjectOf(record.review)
      if (named === null || named.id !== id || named.subject.kind !== kind) continue
      if (this.#reviewStore(record.review).hosted()?.session !== record.id) continue
      // A stalled or interrupted session waits for Retry, whose turn picks
      // the messages up when it ends in `AWAITING_REVIEW`.
      if (record.status === 'awaiting_review' || LIVE_STATUSES.has(record.status)) {
        this.#enqueue(record.id, { kind: 'review' })
      }
      return
    }
  }

  #start(input: CreateInput, review: string | null): AuthoringRecord {
    const { storeRoot } = this.#options
    const now = this.#now
    const id = newSessionId(input.skill, now)
    const record: AuthoringRecord = {
      version: 1,
      id,
      skill: input.skill,
      harness: input.harness,
      model: input.model,
      effort: input.effort,
      permission: this.#options.permission,
      status: 'starting',
      vendor_session: null,
      interview_dir: interviewDirFor(id),
      prompt: input.prompt,
      inputs: {
        ...(input.spec === undefined ? {} : { spec: input.spec }),
        ...(input.prototype === undefined ? {} : { prototype: input.prototype }),
        ...(input.architecture === undefined ? {} : { architecture: input.architecture }),
      },
      artifacts: [],
      origin: input.origin ?? null,
      review,
      prototype: null,
      approved_at: null,
      delivered: 0,
      round: null,
      reason: null,
      claim_failures: 0,
      out_of_scope: [],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    }
    ensureLayout(this.interviewDir(record))
    mkdirSync(sessionDir(storeRoot, id), { recursive: true })
    writeRecord(storeRoot, record)
    if (input.prompt.trim() !== '') {
      appendTranscript(storeRoot, id, { type: 'user_message', text: input.prompt, by: { role: OPERATOR_ROLE } })
    }
    if (review !== null) this.#reviewStore(review).claim(id, now.toISOString())
    this.#log.info('authoring.created', { session: id, skill: input.skill, harness: input.harness, review: review !== null })
    this.#enqueue(id, { kind: 'first' })
    return record
  }

  /** §21.2: a round was submitted on the page. */
  answered(id: string, round: number, path: string): HostResult<null> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status)) return { ok: false, code: 'session_closed' }
    const shown = answeredBrief(round, path)
    this.#enqueue(id, { kind: 'message', text: shown, shown, role: MAESTRO_ROLE })
    return { ok: true, value: null }
  }

  /** The person's free text, as the next turn (§21.2). */
  message(id: string, text: string): HostResult<null> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status)) return { ok: false, code: 'session_closed' }
    // §22.5: once a prototype takes feedback, the page's box joins the tab's conversation.
    if (record.prototype !== null) {
      const sent = this.prototypeMessage(id, { text })
      return sent.ok ? { ok: true, value: null } : sent
    }
    this.#enqueue(id, { kind: 'message', text: operatorBrief(text), shown: text, role: OPERATOR_ROLE })
    return { ok: true, value: null }
  }

  /** Cut the running turn and drop any queued one. The session is `interrupted`. */
  async stop(id: string): Promise<HostResult<AuthoringRecord>> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status)) return { ok: false, code: 'session_closed' }
    this.#epochs.set(id, (this.#epochs.get(id) ?? 0) + 1)
    const live = this.#live.get(id)
    if (live !== undefined) {
      this.#cut.add(id)
      await live.kill()
    }
    await this.#queues.get(id)?.catch(() => undefined)
    const now = this.get(id) ?? record
    if (FINAL_STATUSES.has(now.status)) return { ok: true, value: now }
    const stopped = LIVE_STATUSES.has(now.status) ? this.#save({ ...now, status: 'interrupted', reason: 'stopped' }) : now
    this.#log.info('authoring.stopped', { session: id })
    return { ok: true, value: stopped }
  }

  /** Stop, and close the session for good. The record stays until purged. */
  async discard(id: string): Promise<HostResult<AuthoringRecord>> {
    const stopped = await this.stop(id)
    if (!stopped.ok && stopped.code !== 'session_closed') return stopped
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (record.status === 'cancelled') return { ok: true, value: record }
    this.#log.info('authoring.discarded', { session: id })
    if (record.review !== null) this.#reviewStore(record.review).release(id)
    await this.#servers.stop(id)
    return { ok: true, value: this.#save({ ...record, status: 'cancelled' }) }
  }

  /** Pick up a stalled or interrupted session where its files stand. */
  retry(id: string): HostResult<null> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (record.status !== 'stalled' && record.status !== 'interrupted') return { ok: false, code: 'not_waiting' }
    this.#save({ ...record, claim_failures: 0 })
    this.#enqueue(id, record.vendor_session === null && record.status === 'stalled' ? { kind: 'first' } : { kind: 'resume' })
    return { ok: true, value: null }
  }

  // -------------------------------------------------------------------------
  // §22: the prototype conversation.

  /** What the Maestro tab and the page show of a prototype session. */
  prototypeView(id: string): HostResult<PrototypeView> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (record.skill !== 'build-prototype') return { ok: false, code: 'not_prototype' }
    const chat = readChat(this.#options.storeRoot, id)
    const server = this.#servers.get(id)
    const slug = record.prototype === null ? null : this.#slugOf(record.prototype)
    return {
      ok: true,
      value: {
        session: id,
        status: record.status,
        prototype: record.prototype,
        slug,
        approved_at: record.approved_at,
        server: server === null || slug === null ? null : { url: server.url, entry: `${server.url}/#/p/${slug}` },
        chat,
        queued: undeliveredMessages(chat, record.delivered).length,
      },
    }
  }

  /** A message from the tab or the page (§22.5). It waits in the conversation until a turn carries it. */
  prototypeMessage(id: string, request: PrototypeMessageRequest): HostResult<ChatEntry> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status) || record.approved_at !== null) return { ok: false, code: 'session_closed' }
    if (record.skill !== 'build-prototype' || record.prototype === null) return { ok: false, code: 'not_prototype' }
    const parsed = PrototypeMessageRequestSchema.parse(request)
    const now = this.#now
    const entry: ChatEntry = {
      id: newEntryId(now),
      from: 'person',
      text: parsed.text,
      references: parsed.references,
      problems: parsed.problems,
      at: now.toISOString(),
    }
    appendChat(this.#options.storeRoot, id, entry)
    this.#log.info('authoring.prototype_message', { session: id, references: entry.references.length })
    // A stalled or interrupted session waits for Retry, whose turn picks the
    // message up when it ends in `AWAITING_FEEDBACK`.
    if (record.status === 'awaiting_feedback' || LIVE_STATUSES.has(record.status)) this.#enqueue(id, { kind: 'prototype' })
    return { ok: true, value: entry }
  }

  /** **Approve prototype** (§22.5): the closing turn. */
  approvePrototype(id: string): HostResult<AuthoringRecord> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status) || record.approved_at !== null) return { ok: false, code: 'session_closed' }
    if (record.skill !== 'build-prototype' || record.prototype === null) return { ok: false, code: 'not_prototype' }
    const approved = this.#save({ ...record, approved_at: this.#now.toISOString() })
    this.#log.info('authoring.prototype_approved', { session: id })
    const text = prototypeApprovedBrief(record.prototype)
    this.#enqueue(id, { kind: 'message', text, shown: text, role: MAESTRO_ROLE })
    return { ok: true, value: approved }
  }

  /** **Start prototype server** (§22.3), for a session in feedback whose server is not running. */
  async startPrototypeServer(id: string): Promise<HostResult<{ readonly url: string }>> {
    const record = this.get(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    if (FINAL_STATUSES.has(record.status)) return { ok: false, code: 'session_closed' }
    if (record.skill !== 'build-prototype' || record.prototype === null) return { ok: false, code: 'not_prototype' }
    const running = this.#servers.get(id)
    if (running !== null) return { ok: true, value: { url: running.url } }
    const started = await this.#startServer(id)
    return started === null ? { ok: false, code: 'server_failed' } : { ok: true, value: started }
  }

  /** The session a scoped prototype token belongs to, or null (§22.4). */
  prototypeTokenSession(presented: string | null): string | null {
    return this.#servers.sessionOfToken(presented)
  }

  /** The origin of the session's prototype server, which alone gets CORS (§22.4). */
  prototypeOrigin(id: string): string | null {
    return this.#servers.get(id)?.origin ?? null
  }

  async #startServer(id: string): Promise<{ readonly url: string } | null> {
    if (this.#daemonUrl === null) return null
    return await this.#servers.start(id, {
      repoDir: this.#options.repoDir,
      daemonUrl: this.#daemonUrl,
      logFile: join(sessionDir(this.#options.storeRoot, id), 'prototype-lab.log'),
    })
  }

  #slugOf(folder: string): string {
    const root = this.prototypesDir()
    return folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : folder
  }

  /** The agent's reply, from a turn's final text, as its entry in the conversation. */
  #reply(id: string, lastText: string): void {
    const text = replyOf(lastText)
    if (text === '') return
    appendChat(this.#options.storeRoot, id, {
      id: newEntryId(this.#now),
      from: 'agent',
      text,
      references: [],
      problems: [],
      at: this.#now.toISOString(),
    })
  }

  /** §22.2: the prototype still builds. A failure by location only. */
  async #builds(record: AuthoringRecord): Promise<string | null> {
    const dir = sessionDir(this.#options.storeRoot, record.id)
    const built = await (this.#options.buildPrototype ?? runBuild)(this.#options.repoDir, join(dir, 'build'), join(dir, BUILD_LOG))
    if (built.ok) return null
    return built.location === null ? 'prototype-lab build: failed' : `prototype-lab build: ${built.location}: error`
  }

  #enqueue(id: string, turn: Turn): void {
    const epoch = this.#epochs.get(id) ?? 0
    const work = async (): Promise<void> => {
      if ((this.#epochs.get(id) ?? 0) !== epoch) return
      try {
        await this.#turn(id, turn)
      } catch (error) {
        this.#log.error('authoring.turn_threw', {
          session: id,
          error: error instanceof Error ? error.name : 'unknown',
        })
        const record = this.get(id)
        if (record !== null && !FINAL_STATUSES.has(record.status)) {
          this.#save({ ...record, status: 'failed', reason: 'host_error' })
        }
      }
    }
    const previous = this.#queues.get(id) ?? Promise.resolve()
    const next = previous.then(work, work)
    this.#queues.set(id, next)
    void next.finally(() => {
      if (this.#queues.get(id) === next) this.#queues.delete(id)
    })
  }

  async #turn(id: string, queued: Turn): Promise<void> {
    let turn = queued
    const { repoDir, storeRoot } = this.#options
    let record = this.get(id)
    if (record === null || FINAL_STATUSES.has(record.status)) return

    if (turn.kind === 'review') {
      const handed = record.review === null ? null : this.#deliver(record.review)
      if (handed === null) return
      const text = reviewTurnBrief(handed)
      turn = { kind: 'message', text, shown: text, role: MAESTRO_ROLE }
    }
    if (turn.kind === 'prototype') {
      if (record.prototype === null) return
      const pending = undeliveredMessages(readChat(storeRoot, id), record.delivered)
      if (pending.length === 0) return
      const text = prototypeTurnBrief(
        record.prototype,
        this.prototypesDir(),
        pending.map(({ id: message, text: said, references, problems, at }) => ({ id: message, text: said, references, problems, at })),
      )
      record = this.#save({ ...record, delivered: record.delivered + pending.length })
      turn = { kind: 'message', text, shown: text, role: MAESTRO_ROLE }
    }
    if (turn.kind === 'message') {
      appendTranscript(storeRoot, id, { type: 'user_message', text: turn.shown, by: { role: turn.role } })
    } else if (turn.kind === 'resume') {
      appendTranscript(storeRoot, id, { type: 'user_message', text: resumeBrief(record), by: { role: MAESTRO_ROLE } })
    }
    record = this.#save({ ...record, status: 'working', reason: null, round: null })

    const plansDir = this.plansDir()
    const prototyping = record.skill === 'build-prototype'
    // §22.2: a prototype session writes in the prototypes directory, never the plans one;
    // §21.6: a bootstrap writes the project's AI tooling.
    const scopes =
      record.skill === BOOTSTRAP_SKILL
        ? [...bootstrapScope(plansDir), record.interview_dir]
        : [prototyping ? this.prototypesDir() : plansDir, record.interview_dir]
    const before = await this.#snapshot()
    const ran = await this.#spawnTurn(record, turn, scopes, this.#briefContext(record))
    record = this.get(id) ?? record
    if (FINAL_STATUSES.has(record.status)) return

    if (this.#cut.delete(id)) {
      this.#save({ ...record, status: 'interrupted', reason: 'stopped' })
      return
    }
    if (ran.refused !== null) {
      this.#log.warn('authoring.spawn_refused', { session: id, kind: ran.refused })
      this.#save({ ...record, status: 'stalled', reason: `spawn_${ran.refused}` })
      return
    }

    const after = before === null ? null : await this.#snapshot()
    const out =
      before === null || after === null ? [] : outOfScope(before, after, scopes, ownDirsWithin(repoDir, storeRoot))
    if (out.length > 0) this.#log.warn('authoring.out_of_scope', { session: id, files: out.length })
    record = this.#save({ ...record, out_of_scope: out })

    const context: ClaimContext = {
      repoDir,
      interviewDir: this.interviewDir(record),
      plansDir: join(repoDir, ...plansDir.split('/')),
      config: readConfig(repoDir),
    }
    const block = ran.askedThroughTool ? null : parseStatusBlock(ran.lastText)
    if (block === null) {
      this.#failClaim(record, ran.askedThroughTool ? 'question_tool' : 'no_status_block', contractBrief(ran.askedThroughTool))
      return
    }
    switch (block.status) {
      case 'BLOCKED':
        this.#save({ ...record, status: 'stalled', reason: block.reason, claim_failures: 0 })
        return
      case 'AWAITING_FEEDBACK': {
        if (record.prototype === null) {
          this.#failClaim(record, 'feedback_unsupported', claimBrief(['AWAITING_FEEDBACK: this session takes no feedback yet']))
          return
        }
        const failure = await this.#builds(record)
        if (failure !== null) {
          this.#failClaim(record, failure, claimBrief([failure]))
          return
        }
        this.#reply(id, ran.lastText)
        const waiting = this.#save({ ...record, status: 'awaiting_feedback', claim_failures: 0 })
        if (this.#servers.get(id) === null) await this.#startServer(id)
        if (undeliveredMessages(readChat(storeRoot, id), waiting.delivered).length > 0) this.#enqueue(id, { kind: 'prototype' })
        return
      }
      case 'AWAITING_REVIEW': {
        if (record.review === null) {
          this.#failClaim(record, 'review_unsupported', claimBrief(['AWAITING_REVIEW: this session has nothing under review']))
          return
        }
        const check = checkArtifacts(context, [record.review])
        const failures = check.ok
          ? await artifactDiagramFailures(context, [...new Set([...record.artifacts, record.review])])
          : check.failures
        if (failures.length > 0) {
          this.#failClaim(record, failures.join('; '), claimBrief(failures))
          return
        }
        this.#save({ ...record, status: 'awaiting_review', claim_failures: 0 })
        // Sent while the turn ran: its `reviewSent` turn is queued already,
        // unless Retry brought the session back, which queues nothing.
        if (this.#undelivered(record.review)) this.#enqueue(id, { kind: 'review' })
        return
      }
      case 'AWAITING_ANSWERS': {
        const check = checkRound(context, block.round)
        const failures = check.ok ? await roundDiagramFailures(context, block.round) : check.failures
        if (failures.length > 0) {
          this.#failClaim(record, failures.join('; '), claimBrief(failures))
          return
        }
        this.#save({ ...record, status: 'awaiting_answers', round: block.round, claim_failures: 0 })
        return
      }
      case 'DONE': {
        if (record.review !== null) {
          this.#reviewDone(record, record.review)
          return
        }
        if (prototyping) {
          await this.#prototypeDone(record, block.artifacts, ran.lastText)
          return
        }
        if (record.skill === BOOTSTRAP_SKILL) {
          const failures = checkBootstrapDone(repoDir, plansDir, block.artifacts, readConfig(repoDir))
          if (failures.length > 0) {
            this.#failClaim(record, failures.join('; '), claimBrief(failures))
            return
          }
          this.#reply(id, ran.lastText)
          this.#save({ ...record, status: 'done', artifacts: [...block.artifacts], claim_failures: 0 })
          this.#log.info('authoring.done', { session: id, artifacts: block.artifacts.length })
          return
        }
        if (block.artifacts.length === 0) {
          this.#failClaim(record, 'artifacts: none listed', claimBrief(['artifacts: none listed']))
          return
        }
        const check = checkArtifacts(context, block.artifacts)
        const owed =
          record.skill === 'plan-feature' ? WORKFLOW_FILE_SUFFIX : record.skill === 'plan-architecture' ? '.architecture.json' : null
        const failures = !check.ok
          ? check.failures
          : owed !== null && !check.artifacts.some((path) => path.endsWith(owed))
            ? [`artifacts: ${record.skill === 'plan-feature' ? 'a plan lists its .workflow.json too' : 'an architecture lists its .architecture.json'}`]
            : this.#coverage(record, check.artifacts)
        if (check.ok && failures.length === 0) {
          const diagrams = await artifactDiagramFailures(context, check.artifacts)
          if (diagrams.length > 0) {
            this.#failClaim(record, diagrams.join('; '), claimBrief(diagrams))
            return
          }
        }
        if (!check.ok || failures.length > 0) {
          this.#failClaim(record, failures.join('; '), claimBrief(failures))
          return
        }
        const reviewed = owed === null ? undefined : check.artifacts.find((path) => path.endsWith(owed))
        if (reviewed !== undefined) {
          // §21.3, §23.3: the session does not end; it becomes the document's reviewer.
          const reviewing = this.#save({
            ...record,
            status: 'awaiting_review',
            artifacts: [...check.artifacts],
            review: reviewed,
            claim_failures: 0,
          })
          this.#reviewStore(reviewed).claim(id, this.#now.toISOString())
          this.#log.info('authoring.reviewing', { session: id })
          const text = reviewOpenBrief(reviewing, reviewed, { plansDir })
          this.#enqueue(id, { kind: 'message', text, shown: text, role: MAESTRO_ROLE })
          return
        }
        this.#save({ ...record, status: 'done', artifacts: [...check.artifacts], claim_failures: 0 })
        this.#log.info('authoring.done', { session: id, artifacts: check.artifacts.length })
        return
      }
    }
  }

  /** Answered once in the same session; the second failure in a row stops it (§21.2). */
  #failClaim(record: AuthoringRecord, reason: string, brief: string): void {
    const failures = record.claim_failures + 1
    this.#log.warn('authoring.claim_failed', { session: record.id, failures })
    if (failures > CLAIM_RETRIES) {
      this.#save({ ...record, status: 'stalled', reason, claim_failures: failures })
      return
    }
    this.#save({ ...record, claim_failures: failures })
    this.#enqueue(record.id, { kind: 'message', text: brief, shown: brief, role: MAESTRO_ROLE })
  }

  /** What the briefs need to know about the project. */
  #briefContext(record: AuthoringRecord): BriefContext {
    if (record.skill === BOOTSTRAP_SKILL) {
      const skill = bootstrapSkillFile(this.#options.repoDir)
      return {
        plansDir: this.plansDir(),
        schemasDir: this.#writeSchemas(record.id),
        writeScope: bootstrapScope(this.plansDir()),
        ...(skill === null ? {} : { skillFile: skill }),
      }
    }
    if (record.skill !== 'build-prototype') {
      return { plansDir: this.plansDir(), schemasDir: this.#writeSchemas(record.id) }
    }
    const skill = prototypeSkillFile(this.#options.repoDir)
    return {
      plansDir: this.plansDir(),
      prototypesDir: this.prototypesDir(),
      ...(skill === null ? {} : { skillFile: skill }),
    }
  }

  /**
   * The interview schemas, in the session's own directory, for the brief to
   * name: an agent that has no copy goes looking for one, and a `find /` held
   * a turn open for six minutes. Serialized from the zod schemas `checkRound`
   * validates with, so the copy is the running maestro's, whichever version
   * that is. The repo's `schemas/` and its URL are the same text only for the
   * version they were committed with, and the repo is private. Written every
   * turn: the files are small and a session from an older maestro has none.
   */
  #writeSchemas(id: string): string {
    const { repoDir, storeRoot } = this.#options
    const dir = sessionDir(storeRoot, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, INTERVIEW_SCHEMA_FILES.round), serializeInterviewRoundSchema())
    writeFileSync(join(dir, INTERVIEW_SCHEMA_FILES.answers), serializeInterviewAnswersSchema())
    writeFileSync(join(dir, ARCHITECTURE_SCHEMA_FILE), serializeArchitectureSchema())
    const rel = relative(repoDir, dir)
    return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? dir : rel.split(sep).join('/')
  }

  /**
   * A prototype session's `DONE` (§22.2, §22.5). The first holds when the
   * folder is a prototype and it builds, and opens the feedback stage; a later
   * one holds only after the person approved, and ends the session.
   */
  async #prototypeDone(record: AuthoringRecord, artifacts: readonly string[], lastText: string): Promise<void> {
    const { repoDir } = this.#options
    if (record.prototype !== null) {
      if (record.approved_at === null) {
        const failure = 'DONE: the prototype is not approved yet; end the turn with status: AWAITING_FEEDBACK'
        this.#failClaim(record, failure, claimBrief([failure]))
        return
      }
      this.#reply(record.id, lastText)
      this.#save({ ...record, status: 'done', claim_failures: 0 })
      await this.#servers.stop(record.id)
      this.#log.info('authoring.done', { session: record.id, artifacts: record.artifacts.length })
      return
    }
    const folder = checkPrototypeFolder(repoDir, this.prototypesDir(), artifacts)
    if (!folder.ok) {
      this.#failClaim(record, folder.failures.join('; '), claimBrief(folder.failures))
      return
    }
    const failure = await this.#builds(record)
    if (failure !== null) {
      this.#failClaim(record, failure, claimBrief([failure]))
      return
    }
    this.#reply(record.id, lastText)
    this.#save({
      ...record,
      status: 'awaiting_feedback',
      prototype: folder.folder,
      artifacts: [`${folder.folder}/prototype.md`],
      claim_failures: 0,
    })
    this.#log.info('authoring.prototype_built', { session: record.id })
    await this.#startServer(record.id)
  }

  async #spawnTurn(
    record: AuthoringRecord,
    turn: Turn,
    scopes: readonly string[],
    context: BriefContext,
  ): Promise<{ readonly refused: string | null; readonly lastText: string; readonly askedThroughTool: boolean }> {
    const { repoDir, storeRoot } = this.#options
    const adapter = (this.#options.adapterFor ?? defaultAdapterFor)({
      harness: record.harness,
      permission: record.permission,
      settingsDir: sessionDir(storeRoot, record.id),
      writeScope: scopes.map((scope) => join(repoDir, ...scope.split('/'))),
    })
    const textOf = (cold: boolean): string => {
      if (cold) {
        const brief = firstBrief(record, context, turn.kind !== 'first')
        return turn.kind === 'message' ? `${brief}\n\n---\n\n${turn.text}` : brief
      }
      return turn.kind === 'message' ? turn.text : turn.kind === 'resume' ? resumeBrief(record) : firstBrief(record, context)
    }

    let resume = record.vendor_session
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { outcome } = await spawnWithFallbacks(
        adapter,
        {
          nodeId: `authoring:${record.id}`,
          cwd: repoDir,
          prompt: textOf(resume === null),
          model: record.model,
          ...(record.effort === null ? {} : { effort: record.effort }),
          env: { [AUTHORING_SESSION_ENV]: record.id },
          ...(resume === null ? {} : { resumeSessionId: resume }),
        },
        fallbacksOf(repoDir),
      )
      if (!outcome.ok) {
        // §15.4: the vendor forgot the conversation. A cold brief that points
        // at the interview directory loses no decisions.
        if (outcome.kind === 'stale_session' && resume !== null) {
          resume = null
          this.#save({ ...record, vendor_session: null })
          continue
        }
        return { refused: outcome.kind, lastText: '', askedThroughTool: false }
      }
      return await this.#drain(record.id, outcome.session)
    }
    return { refused: 'stale_session', lastText: '', askedThroughTool: false }
  }

  async #drain(
    id: string,
    session: AgentSession,
  ): Promise<{ readonly refused: null; readonly lastText: string; readonly askedThroughTool: boolean }> {
    const { storeRoot } = this.#options
    this.#live.set(id, session)
    let lastText = ''
    let lastAct: 'text' | 'question' | 'other' = 'other'
    try {
      for await (const event of session.events) {
        if (event.type === 'session_started') {
          const record = this.get(id)
          if (record !== null && record.vendor_session !== event.sessionId) {
            this.#save({ ...record, vendor_session: event.sessionId })
          }
          continue
        }
        if (event.type === 'assistant_text' && event.text.trim() !== '') {
          lastText = event.text
          lastAct = 'text'
        } else if (event.type === 'tool_use') {
          lastAct = QUESTION_TOOLS.has(event.name) ? 'question' : 'other'
        }
        appendTranscript(storeRoot, id, event)
      }
    } finally {
      this.#live.delete(id)
    }
    return { refused: null, lastText, askedThroughTool: lastAct === 'question' }
  }

  /**
   * A reviewer's `DONE` holds only after the person approved. An architecture
   * must also say `agreed` and have been rendered again (§23.3), since the
   * approval is what the agent records in it.
   */
  #reviewDone(record: AuthoringRecord, document: string): void {
    const read = this.#reviewStore(document).read()
    const kind = document.endsWith('.architecture.json') ? 'architecture' : 'plan'
    const failures: string[] = []
    if (!read.ok || read.review.status !== 'approved') {
      failures.push(`DONE: the ${kind} is not approved yet; end the turn with status: AWAITING_REVIEW`)
    } else if (kind === 'architecture') {
      const file = readArchitectureFile(join(this.#options.repoDir, ...document.split('/')))
      if (!file.ok || file.architecture.status !== 'agreed') failures.push(`${document}: /status: set it to "agreed" now the person approved it`)
      else if (!file.fresh) failures.push(`${repoRelative(this.#options.repoDir, file.markdownPath)}: render it again`)
    }
    if (failures.length > 0) {
      this.#failClaim(record, failures.join('; '), claimBrief(failures))
      return
    }
    this.#save({ ...record, status: 'done', claim_failures: 0 })
    this.#reviewStore(document).release(record.id, this.#now.toISOString())
    this.#log.info('authoring.done', { session: record.id, artifacts: record.artifacts.length })
  }

  /** The review store beside a reviewed document: a plan's workflow, or an architecture. */
  #reviewStore(document: string): ReviewStore<AnyReview> {
    const absolute = join(this.#options.repoDir, ...document.split('/'))
    const found = storeForDocument(absolute, this.#options.storeRoot)
    // A record's `review` is only ever set from a checked artifact or a located document.
    if (found === null) throw new Error('review document has no review store')
    return found.store
  }

  #deliver(document: string) {
    const found = storeForDocument(join(this.#options.repoDir, ...document.split('/')), this.#options.storeRoot)
    if (found === null) return null
    const reviewPath = repoRelative(this.#options.repoDir, reviewPathFor(dirname(join(this.#options.repoDir, ...document.split('/'))), found.id, found.subject))
    return deliver(found.store, { id: found.id, reviewPath, subject: found.subject }, this.#now.toISOString())
  }

  #undelivered(document: string): boolean {
    const read = this.#reviewStore(document).read()
    return read.ok && undelivered(read.review).length > 0
  }

  /**
   * §23.4: a plan built from an architecture builds every component it
   * changes. Checked on the plan markdown the `DONE` lists.
   */
  #coverage(record: AuthoringRecord, artifacts: readonly string[]): string[] {
    const source = record.inputs.architecture
    if (record.skill !== 'plan-feature' || source === undefined) return []
    const { repoDir } = this.#options
    const architecture = readArchitectureFile(join(repoDir, ...source.split('/')))
    if (!architecture.ok) return [`${source}: the architecture no longer parses`]
    const plan = artifacts.find((path) => path.endsWith('_PLAN.md')) ?? artifacts.find((path) => path.endsWith('.md'))
    if (plan === undefined) return ['artifacts: the plan markdown is not listed']
    let text: string
    try {
      text = readFileSync(join(repoDir, ...plan.split('/')), 'utf8')
    } catch {
      return [`${plan}: unreadable`]
    }
    return architectureCoverage(text, architecture.architecture, plan)
  }

  /** An architecture inside the plans directory that parses (§23.4). */
  #isArchitecture(path: string): boolean {
    if (!path.endsWith('.architecture.json') || !this.#insidePlans(path)) return false
    return readArchitectureFile(resolve(this.#options.repoDir, path)).ok
  }

  async #snapshot(): Promise<Snapshot | null> {
    return await (this.#options.snapshot ?? gitSnapshot)(this.#options.repoDir)
  }

  /** A folder inside the prototypes directory, after symlinks, that holds a `prototype.md` (§22.7). */
  #isPrototypeFolder(path: string): boolean {
    const { repoDir } = this.#options
    try {
      const real = realpathSync(resolve(repoDir, path))
      const root = realpathSync(join(repoDir, ...this.prototypesDir().split('/')))
      return real.startsWith(root + sep) && statSync(join(real, 'prototype.md')).isFile()
    } catch {
      return false
    }
  }

  #insidePlans(path: string): boolean {
    const { repoDir } = this.#options
    try {
      const real = realpathSync(resolve(repoDir, path))
      const plans = realpathSync(join(repoDir, ...this.plansDir().split('/')))
      return real.startsWith(plans + sep)
    } catch {
      return false
    }
  }

  #save(record: AuthoringRecord): AuthoringRecord {
    const saved = { ...record, updated_at: this.#now.toISOString() }
    const before = this.#options.attention === undefined ? null : readRecord(this.#options.storeRoot, record.id)
    writeRecord(this.#options.storeRoot, saved)
    if (this.#options.attention !== undefined && before?.status !== saved.status) {
      const item = authoringAttention(saved)
      if (item !== null) this.#options.attention.deliver(item, reasonOf(item))
    }
    return saved
  }
}
