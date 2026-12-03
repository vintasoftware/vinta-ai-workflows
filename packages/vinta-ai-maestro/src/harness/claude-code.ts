/**
 * The `claude-code` adapter: the Claude Code CLI supervised as a child process.
 *
 * §7 fixes the invocation — `-p --output-format stream-json --input-format
 * stream-json --verbose`. That is the only mode that is both machine-parseable
 * *and* writable while a turn is running, which is why this is the one harness
 * whose `inject` capability is true: steering is a JSON line on stdin, not an
 * interrupt-and-resume dance.
 *
 * Three properties this file exists to guarantee.
 *
 * **The binary is configuration, never a constant.** `claude` is frequently a
 * shell alias or a wrapper rather than something on `PATH`; hardcoding it makes
 * the adapter unusable on exactly the machines it is meant to run on. Option,
 * then `VINTA_AI_MAESTRO_CLAUDE_BIN`, then `"claude"`.
 *
 * **Unknown output is ignored, never fatal.** The CLI's stream-json vocabulary
 * grows. A variant this file has never seen must fall out of the mapping as
 * zero events; a run must not die because the vendor shipped a new event type
 * on a Tuesday.
 *
 * **A refusal is classified, not thrown** (§6.1). Rate limits, per-account
 * concurrency caps and exhausted usage windows are `rate_limit`/`concurrency`/
 * `quota` — waits, which return the node to the ready set. `fatal` is reserved
 * for broken: no binary, no login. Where the vendor states a reset time it is
 * used verbatim as `retryAfter`, because a guessed backoff either wastes an
 * hour or hammers a closed window.
 *
 * Nothing here forwards prompt text, file contents or agent output into a
 * refusal message or an error event. Those carry node ids, vendor status
 * tokens and exit codes only; the content lives in the transcript stream.
 */
import { spawn as spawnChild, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import {
  type AgentEvent,
  type AgentSession,
  type AgentTask,
  type HarnessAdapter,
  type HarnessCapabilities,
  type PreflightResult,
  type PtyAttach,
  type PtyHandle,
  type SpawnOutcome,
  type SpawnRefusalKind,
  type TurnRefusal,
} from './adapter.ts'
import {
  CLAUDE_CODE_COMPACTION_ENV,
  CLAUDE_CODE_COMPACTION_SETTINGS,
} from './compaction.ts'
import { type AgentPermission, claudeCodeArgs, DEFAULT_PERMISSION } from './permissions.ts'
import { addDirArgs, scopeDenyRules, writeDenyRules, type ReadGrant } from './read-access.ts'
import { openPty } from './pty.ts'
import {
  EventQueue,
  JsonLines,
  type RefusalSignature,
  agentSpawn,
  asNumber,
  asRecord,
  asString,
  childEnv,
  classifier,
  operatorGuidance,
  probe,
  resumeContext,
  signalGroup,
} from './shared.ts'

/** §7's invocation, in one place so preflight probes the same path a run takes. */
const BASE_ARGS = [
  '-p',
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
] as const

const CAPABILITIES: HarnessCapabilities = {
  inject: true,
  interrupt: true,
  resume: true,
  pty: true,
  permissionControl: true,
  autoCompact: true,
  backgroundWork: true,
}

/**
 * How long a session held open for background work may go without a frame
 * before it is ended anyway. Long enough for a backgrounded test suite, which
 * says nothing until it exits; a sub-agent at work reports progress well inside
 * it.
 */
const BACKGROUND_IDLE_MS = 30 * 60_000

/**
 * How long a session held open only for a wake turn the CLI has not started
 * yet may stay silent. The CLI starts that turn within a second of its
 * `result`; this only bounds the case where it never comes.
 */
const WAKE_GRACE_MS = 60_000

/** Tool results can be whole files. The transcript keeps them; an event carries a look. */
const SUMMARY_LIMIT = 2_000

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

const summarize = (content: unknown): string => {
  const direct = asString(content)
  const text =
    direct ??
    (Array.isArray(content)
      ? content
          .map((block) => asString(asRecord(block)?.['text']) ?? '')
          .filter((part) => part.length > 0)
          .join('\n')
      : '')
  const rendered = text.length > 0 ? text : JSON.stringify(content ?? null)
  return rendered.length > SUMMARY_LIMIT ? `${rendered.slice(0, SUMMARY_LIMIT)}…` : rendered
}

const mapAssistant = (value: Record<string, unknown>): AgentEvent[] => {
  const content = asRecord(value['message'])?.['content']
  if (!Array.isArray(content)) return []
  const events: AgentEvent[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block) continue
    switch (block['type']) {
      case 'text': {
        const text = asString(block['text'])
        if (text !== undefined && text.length > 0) events.push({ type: 'assistant_text', text })
        break
      }
      case 'thinking': {
        const text = asString(block['thinking'])
        if (text !== undefined && text.length > 0) events.push({ type: 'thinking', text })
        break
      }
      case 'tool_use': {
        const id = asString(block['id'])
        const name = asString(block['name'])
        if (id !== undefined && name !== undefined) {
          events.push({ type: 'tool_use', id, name, input: block['input'] })
        }
        break
      }
      default:
        // A block type this version does not know is not an error.
        break
    }
  }
  return events
}

/**
 * The CLI reports tool results as a synthetic `user` turn. Text on a `user`
 * event is the prompt or an injected steer, both of which this adapter already
 * emitted itself — mapping it again would double every steering message in the
 * transcript.
 */
const mapUser = (value: Record<string, unknown>): AgentEvent[] => {
  const content = asRecord(value['message'])?.['content']
  if (!Array.isArray(content)) return []
  const events: AgentEvent[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block || block['type'] !== 'tool_result') continue
    const id = asString(block['tool_use_id'])
    if (id === undefined) continue
    events.push({
      type: 'tool_result',
      id,
      ok: block['is_error'] !== true,
      summary: summarize(block['content']),
    })
  }
  return events
}

const mapResult = (value: Record<string, unknown>): AgentEvent[] => {
  const events: AgentEvent[] = []
  const usage = asRecord(value['usage'])
  if (usage) {
    // Only the terminal event carries usage. Per-message usage is a delta and
    // this total is the sum of them; emitting both makes every consumer that
    // adds up `usage` events report double.
    const cost = asNumber(value['total_cost_usd'])
    // The cache counters sit in the same object as the two token counts and
    // were previously read past (§15.6). `input_tokens` here is the *fresh*
    // prefix only — Anthropic reports cached prompt tokens under these two
    // fields instead, not inside it — so the three add up to the whole prompt
    // and none of them double-counts another.
    //
    // A field the CLI did not send stays absent rather than becoming 0: a
    // session that reported no cache figures is unknown, and §15.6 needs that
    // distinct from a session that genuinely read nothing from cache.
    const cacheRead = asNumber(usage['cache_read_input_tokens'])
    const cacheWrite = asNumber(usage['cache_creation_input_tokens'])
    events.push({
      type: 'usage',
      input: asNumber(usage['input_tokens']) ?? 0,
      output: asNumber(usage['output_tokens']) ?? 0,
      ...(cost === undefined ? {} : { costUsd: cost }),
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
    })
  }
  const subtype = asString(value['subtype'])
  const failed = value['is_error'] === true || (subtype !== undefined && subtype !== 'success')
  if (failed) {
    // The vendor's `result` string is agent output; the subtype is a fixed
    // status token. Only the token is safe to put in an error field.
    //
    // `is_error: true` beside `subtype: "success"` is how the CLI reports a
    // turn it ended itself — a plan limit, for one: the subtype says the loop
    // finished, the flag says the turn did not. Printing the subtype alone
    // wrote `claude-code result: success` into the record as a failure reason,
    // 189 times in one observed run, which reads as nothing having gone wrong.
    const status = subtype === undefined || subtype === 'success' ? 'is_error' : subtype
    events.push({ type: 'error', message: `claude-code result: ${status}` })
  }
  events.push({ type: 'session_ended', result: failed ? 'error' : 'ok' })
  return events
}

/**
 * The refusal that never asks: `{"type":"system","subtype":"permission_denied",
 * "tool_name":"Read","decision_reason_type":"workingDir", …}`.
 *
 * The CLI emits this instead of a `can_use_tool` control request whenever the
 * answer is already decided — a path outside the working directory, a mode that
 * forbids the tool. Nothing can be replied to, so the only thing to do with it
 * is say it happened.
 *
 * Both the token and the sentence are carried. The token alone was the first
 * version, and `reason: "other"` turned out to be exactly as useful as no event
 * at all — the sentence beside it ("the following parts require approval:
 * command -v ruff, …") is the whole diagnosis. The CLI puts that text in
 * `decision_reason` for some refusals and in `message` for others, so both are
 * read and the first present one wins.
 */
const mapPermissionDenied = (value: Record<string, unknown>): AgentEvent[] => {
  const tool = asString(value['tool_name'])
  if (tool === undefined) return []
  const detail = asString(value['decision_reason']) ?? asString(value['message'])
  return [
    {
      type: 'permission_denied',
      tool,
      reason: asString(value['decision_reason_type']) ?? 'denied',
      ...(detail === undefined || detail === '' ? {} : { detail: detail.slice(0, DETAIL_LIMIT) }),
    },
  ]
}

/** A refusal explains itself in a sentence; anything longer is not one. */
const DETAIL_LIMIT = 500

const TURN_BLOCKED = 'claude-code: the turn ended blocked'

/**
 * The CLI's own verdict on the turn it just finished.
 *
 * `{"type":"system","subtype":"post_turn_summary","status_category":"blocked",
 * "needs_action":"Please grant access…"}` — the frame that says the agent
 * stopped without doing what it was asked and wants a person. It is emitted
 * *before* a `result` frame that then reports `is_error: false`, which is how a
 * phase came to succeed having written nothing.
 *
 * Only `blocked` is acted on. The other categories are the ordinary ones and
 * the set is the vendor's to grow, so anything unrecognised means nothing here.
 *
 * `needs_action` and `status_detail` are the agent's own words and are dropped
 * (§11); the fixed sentence below is this adapter's, and says the one thing the
 * category actually establishes.
 *
 * The session keeps it only for a turn that was also refused a tool (`ingest`).
 */
const mapTurnSummary = (value: Record<string, unknown>): AgentEvent[] =>
  value['status_category'] === 'blocked' ? [{ type: 'error', message: TURN_BLOCKED }] : []

/**
 * The moment the session's memory got thinner:
 * `{"type":"system","subtype":"compact_boundary","compact_metadata":
 * {"trigger":"auto","pre_tokens":183000,"post_tokens":24000}}`.
 *
 * The CLI emits this itself, which is the only reason this adapter can report
 * compaction at all — the turn carries on across the boundary with no other
 * outward sign, and the next assistant frame looks exactly like any other.
 *
 * `trigger` is narrowed to the two values the union admits rather than passed
 * through: it is the vendor's field and the vendor may grow it, and an unknown
 * value read as `auto` would claim the window filled when it may have been a
 * person at a takeover terminal. Anything unrecognised means this frame is not
 * one we can describe, so it produces no event — the same rule every other
 * mapper here follows, for the same reason.
 *
 * The token counts are carried and the summary is not. The counts are the half
 * that says how much was lost; the summary is agent prose about the repository
 * and stays in the transcript's text events (§11).
 */
const mapCompactBoundary = (value: Record<string, unknown>): AgentEvent[] => {
  const metadata = asRecord(value['compact_metadata']) ?? {}
  const trigger = asString(metadata['trigger'])
  if (trigger !== 'auto' && trigger !== 'manual') return []
  const preTokens = asNumber(metadata['pre_tokens'])
  const postTokens = asNumber(metadata['post_tokens'])
  return [
    {
      type: 'context_compacted',
      trigger,
      ...(preTokens === undefined ? {} : { preTokens }),
      ...(postTokens === undefined ? {} : { postTokens }),
    },
  ]
}

const mapControlRequest = (value: Record<string, unknown>): AgentEvent[] => {
  const request = asRecord(value['request'])
  if (!request || request['subtype'] !== 'can_use_tool') return []
  const tool = asString(request['tool_name'])
  return tool === undefined ? [] : [{ type: 'permission_request', tool, detail: request['input'] }]
}

/**
 * One parsed CLI frame to zero or more normalized events. Zero is the correct
 * answer for anything unrecognized, at every level: the frame type, a content
 * block type, a frame missing the fields its type promises.
 */
export function mapCliEvent(raw: unknown): AgentEvent[] {
  const value = asRecord(raw)
  if (!value) return []
  switch (value['type']) {
    case 'system': {
      if (value['subtype'] === 'permission_denied') return mapPermissionDenied(value)
      if (value['subtype'] === 'post_turn_summary') return mapTurnSummary(value)
      if (value['subtype'] === 'compact_boundary') return mapCompactBoundary(value)
      const sessionId = asString(value['session_id'])
      return value['subtype'] === 'init' && sessionId !== undefined
        ? [{ type: 'session_started', sessionId }]
        : []
    }
    case 'assistant':
      return mapAssistant(value)
    case 'user':
      return mapUser(value)
    case 'result':
      return mapResult(value)
    case 'control_request':
      return mapControlRequest(value)
    default:
      return []
  }
}

// ---------------------------------------------------------------------------
// Refusal classification
// ---------------------------------------------------------------------------

/**
 * Ordered: the first match wins, so the more specific signature comes first.
 * The patterns are this vendor's wording and stay here; only the first-match
 * machinery is shared (`classifier`).
 */
const SIGNATURES: readonly RefusalSignature[] = [
  {
    // §15.4. `classifier` hoists this row above the rest and only consults it
    // when the task carried a `resumeSessionId`, which is what keeps "no
    // conversation found" from being read as a stale token on a spawn that
    // never offered one. The CLI's own wording for `--resume <unknown id>` is
    // "No conversation found with session ID: …"; the alternatives cover the
    // phrasings it has used for an expired or unreadable transcript.
    kind: 'stale_session',
    reason: 'resume-session-unknown',
    pattern:
      /no (conversation|session) found|(session|conversation)[^\n]{0,40}\b(not ?found|not exist|no longer exists|expired|unknown|invalid)\b|could not (find|resume|load)[^\n]{0,40}(session|conversation)/,
  },
  {
    kind: 'fatal',
    reason: 'binary-not-found',
    // `is not recognized` is cmd.exe's phrasing: on Windows every spawn goes
    // through it, so a missing binary arrives as its output rather than ENOENT.
    pattern: /enoent|command not found|no such file|is not recognized/,
  },
  {
    kind: 'unauthenticated',
    reason: 'not-authenticated',
    pattern:
      /\/login|not logged in|log ?in to|logged out|unauthorized|authentication_error|invalid api key|oauth token (has )?expired|credentials? (not found|expired|invalid)/,
  },
  {
    kind: 'quota',
    reason: 'usage-window-exhausted',
    pattern:
      /usage limit reached|usage limit will reset|quota (exceeded|exhausted)|credit balance|out of credits|insufficient_quota/,
  },
  {
    // An organization's spend cap, which resets on its own period. Wording from
    // the 2.1.274 binary: `billing_error` "spend limit reached (daily; resets
    // …)", the `org_spend_cap_reached` overage reason, and "usage credit limit
    // reached" — none of which the row above matches, so each was `fatal`.
    kind: 'quota',
    reason: 'spend-limit-reached',
    pattern: /spend (limit|cap) reached|spend_cap_reached|credit limit reached/,
  },
  {
    kind: 'concurrency',
    reason: 'account-concurrency-cap',
    pattern: /too many concurrent|concurrent (session|request|agent)|max(imum)? concurrent/,
  },
  {
    kind: 'rate_limit',
    reason: 'rate-limited',
    pattern: /rate[ _-]?limit|too many requests|\b429\b/,
  },
  {
    // The plan's own windows, which the row above does not describe and which
    // this CLI announces in its own words: "You've hit your session limit",
    // "Session limit reached · resets 3am", "5-hour limit reached",
    // "You've reached your weekly limit". None of those say "usage limit", so
    // every one of them fell past this whole table to the default — `fatal`,
    // which fails the node and blocks its subtree for a window that ends by
    // itself in a few hours. It is the same condition as
    // `usage-window-exhausted` and gets the same kind; the reason token is
    // separate so the log says which wording was seen.
    //
    // **Below `concurrency` and `rate_limit`, not above.** "concurrent session
    // limit reached" is a concurrency signal that this pattern would otherwise
    // swallow, and the two are not interchangeable: a concurrency refusal
    // halves the AIMD ceiling and a quota refusal must not, because a plan
    // window says nothing about how many agents may run at once.
    //
    // "approaching" is deliberately not matched. A warning that a limit is
    // near is not a refusal, and reading it as one would park a harness that
    // is still working.
    kind: 'quota',
    reason: 'plan-limit-reached',
    pattern:
      /(?:you|we)(?:'ve| have)? (?:hit|reached|used up) [^\n]{0,40}\blimit\b|\b(?:session|weekly|monthly|daily|\d+[- ]hour) limit\b[^\n]{0,24}?\b(?:reached|exceeded|resets?)\b|\byour limit (?:will )?resets?\b/,
  },
  {
    kind: 'transient',
    reason: 'upstream-unavailable',
    pattern:
      /overloaded|\b(500|502|503|504|529)\b|econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|network error|temporarily unavailable/,
  },
]

const REFUSALS = classifier('claude-code', SIGNATURES)

/**
 * Classify what the CLI said on its way out. The default is `fatal`; see
 * `classifier` for why an unrecognized failure must not become a wait.
 */
export const classifySpawnFailure = REFUSALS.classify

/**
 * A capacity refusal announced by the terminal `result` frame of a turn that
 * had already started, or nothing.
 *
 * Its own function because `mapResult` cannot answer it: that mapping carries
 * the *subtype* and deliberately drops the `result` string, since the string
 * is agent output (§11) — and the sentence about the window is in the string.
 * So the prose is read here, matched against the table, and thrown away; what
 * comes back is a kind, a fixed token and a reset time.
 *
 * The subtype is matched alongside it: a window that closes mid-turn is
 * reported by some releases as prose and by others only as the subtype, and
 * neither is worth missing.
 */
export function turnRefusal(raw: unknown, now?: Date): TurnRefusal | undefined {
  const value = asRecord(raw)
  if (!value || value['type'] !== 'result') return undefined
  const subtype = asString(value['subtype'])
  const failed = value['is_error'] === true || (subtype !== undefined && subtype !== 'success')
  if (!failed) return undefined
  const prose = [asString(value['result']), asString(value['error']), subtype]
    .filter((part): part is string => part !== undefined)
    .join(' ')
  return REFUSALS.capacity(prose, now)
}

// ---------------------------------------------------------------------------
// Process plumbing
// ---------------------------------------------------------------------------

/**
 * One headless session, which may span several turns (`backgroundWork`).
 *
 * **A `result` frame ends the turn, not necessarily the session.** An agent
 * that resumes a sub-agent with a message, or backgrounds a command, ends its
 * turn while that work runs. With stdin still open the CLI keeps the process
 * alive and, when the work reports, wakes the agent in a new turn — exactly
 * what an interactive session does. Ending the session on the first `result`
 * killed that work with the process: a review loop whose reviewer was
 * re-reviewing in the background ended its turn "waiting on the reviewer", with
 * no verdict, every time, and each continuation started a fresh reviewer that
 * met the same end.
 *
 * So the session ends on the first `result` that leaves no background task
 * running, and only once the prompt has actually been answered. The second
 * condition is for `--resume`: the CLI first replays the notifications of tasks
 * the previous process was killed under, and closes that replay with a `result`
 * of zero turns before it reads the prompt. Taken as the end, that frame made a
 * one-second turn that cost nothing and did nothing — and stated no verdict.
 *
 * A session held open is bounded by silence, not by length
 * (`backgroundIdleMs`): background work the agent started and forgot, a server
 * left running, must not hold a lane forever.
 */
class ClaudeCodeSession implements AgentSession {
  readonly #queue: EventQueue
  readonly #child: ChildProcess
  readonly #idleMs: number
  #taken = false
  #ended = false
  #stopping = false
  /** An error was reported during this turn. See `ingest`. */
  #errored = false
  /** The harness refused a tool during this turn. See `ingest`. */
  #denied = false
  #refusal: TurnRefusal | undefined
  /** Background tasks the CLI is still running for the main agent, by task id. */
  readonly #background = new Set<string>()
  /** Every task id this session has counted as background work. */
  readonly #backgrounded = new Set<string>()
  /**
   * Background work that reported after the agent's last model call began, so
   * the agent has not read it. The CLI hands it over in a turn of its own after
   * the `result`, and that turn is the one carrying a reviewer's answer.
   */
  readonly #unread = new Set<string>()
  /** A `result` that followed real model work arrived, not only a replay. */
  #answered = false
  /** What the last turn reported, while the session is held open past it. */
  #held: 'ok' | 'error' | undefined
  #idle: ReturnType<typeof setTimeout> | undefined
  /** The CLI's `total_cost_usd` is a running total for the process. */
  #costSoFar = 0
  /** The context size the last main-thread model call reported (`usage.context`). */
  #context: number | undefined

  /** Hold the session open for background work (`ClaudeCodeAdapterOptions.backgroundWork`). */
  readonly #holdsBackground: boolean

  constructor(readonly id: string, child: ChildProcess, queue: EventQueue, idleMs: number, holdsBackground = true) {
    this.#child = child
    this.#queue = queue
    this.#idleMs = idleMs
    this.#holdsBackground = holdsBackground
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  /**
   * What a raw frame says about the session's lifetime, read before the frame
   * is mapped: the mapping of a `result` is what asks whether to end.
   *
   * `background_tasks_changed` is the CLI's own list and replaces what was
   * known. `task_started` and `task_notification` keep the set right on a
   * release that does not send the list. A task a sub-agent started is its
   * own business, and it is not counted.
   *
   * Work can also finish *before* the turn does: a reviewer that answers while
   * the agent is still writing its last message. The list is then empty at the
   * `result`, but the agent has not read the answer — no frame says it has,
   * and the CLI wakes it in a new turn straight after. Observed on 2.1.285:
   * a notification followed by a main-thread `user` frame (a tool result) is
   * read in the same turn, because the next model call carries it, and no new
   * turn follows; one with nothing after it but the final message gets a turn
   * of its own. So a notification counts as unread until a main-thread `user`
   * frame or a new turn's `init`.
   */
  observe(raw: unknown): void {
    if (this.#ended) return
    const value = asRecord(raw)
    if (!value) return
    // One model call's usage, on every main-thread assistant frame: its prompt
    // is the session's context as it stood, so the last one is the size. A
    // sub-agent's frames are its own context, not this session's.
    if (value['type'] === 'assistant' && (value['parent_tool_use_id'] ?? null) === null) {
      const usage = asRecord(asRecord(value['message'])?.['usage'])
      const input = asNumber(usage?.['input_tokens'])
      if (input !== undefined) {
        this.#context =
          input +
          (asNumber(usage?.['cache_read_input_tokens']) ?? 0) +
          (asNumber(usage?.['cache_creation_input_tokens']) ?? 0) +
          (asNumber(usage?.['output_tokens']) ?? 0)
      }
    }
    if (this.#held !== undefined) {
      // A new turn has started; it is bounded the way every turn is, by the
      // scheduler, not by this session's silence timer.
      if (value['type'] === 'assistant' || (value['type'] === 'system' && value['subtype'] === 'init')) {
        this.#disarmIdle()
      } else if (this.#idle !== undefined) {
        this.#armIdle()
      }
    }
    if (value['type'] === 'result') {
      // Absent counts as answered: only an explicit zero is a replay.
      if (asNumber(value['num_turns']) !== 0) this.#answered = true
      return
    }
    if (value['type'] === 'user') {
      if (value['parent_tool_use_id'] === undefined || value['parent_tool_use_id'] === null) this.#unread.clear()
      return
    }
    if (value['type'] !== 'system') return
    const taskId = asString(value['task_id'])
    switch (value['subtype']) {
      case 'init':
        this.#unread.clear()
        // A turn's errors and refusals are that turn's. A held session's
        // earlier turn ended ok or it would not have been held.
        this.#errored = false
        this.#denied = false
        return
      case 'background_tasks_changed': {
        const tasks = value['tasks']
        if (!Array.isArray(tasks)) return
        this.#background.clear()
        for (const task of tasks) {
          const id = asString(asRecord(task)?.['task_id'])
          if (id !== undefined) this.#track(id)
        }
        return
      }
      case 'task_started':
        if (taskId !== undefined && value['is_backgrounded'] === true && value['owned_by_subagent'] !== true) {
          this.#track(taskId)
        }
        return
      case 'task_notification':
        if (taskId === undefined) return
        this.#background.delete(taskId)
        if (this.#backgrounded.has(taskId)) this.#unread.add(taskId)
        return
      default:
        return
    }
  }

  #track(taskId: string): void {
    this.#background.add(taskId)
    this.#backgrounded.add(taskId)
  }

  get refusal(): TurnRefusal | undefined {
    return this.#refusal
  }

  /**
   * The vendor's window closed under this turn (§6.1, `TurnRefusal`).
   *
   * Recorded for the caller *and* announced in the stream, as one fixed token.
   * Without the stream line the transcript of a turn that stopped for a window
   * shows an unexplained error and a run that then quietly waits for hours —
   * the same unreadable record a bare "could not provision the lane pool" left
   * behind, and the same fix: the token, never the prose.
   *
   * First one wins. A limit announced twice is one closed window, and the
   * earlier report is the one whose reset time was stated.
   */
  noteRefusal(refusal: TurnRefusal): void {
    if (this.#ended || this.#refusal !== undefined) return
    this.#refusal = refusal
    this.#errored = true
    this.#queue.push({ type: 'error', message: `claude-code refused mid-turn: ${refusal.reason}` })
  }

  get events(): AsyncIterable<AgentEvent> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => {
        // A second reader gets a finished stream, never a share of the events.
        if (this.#taken) return { next: async () => ({ done: true as const, value: undefined }) }
        this.#taken = true
        return this.#queue.iterate()
      },
    }
  }

  /**
   * One mapped event from the CLI. Terminal events close the stream exactly
   * once.
   *
   * **A session that reported an error did not end ok**, whatever the final
   * frame claims. The CLI announces a turn that ended blocked and then reports
   * `is_error: false` on the way out, because from its side nothing went wrong
   * — it was asked something it could not do and said so. From this side that
   * is a turn that produced nothing, and calling it a success is what let a
   * phase pass having written no code and fail two steps later under another
   * name.
   *
   * The rule is deliberately about `error` in general rather than about the
   * blocked summary in particular: every error here is one this adapter chose
   * to raise, and there is no error it raises that should leave a turn looking
   * clean.
   *
   * **The blocked summary counts only beside a refused tool.** It is the CLI's
   * model reading the turn's last message, and it reads "needs a person" into
   * any message that names a next step: a review ending "Nothing was pushed."
   * and `VERDICT: pass`, an implementer listing an open point, a canvas chore
   * saying what publishing would post. In one observed run 43 of a phase's
   * turns ended blocked that way, an approving review among them, and each was
   * recorded as a failure. The case the rule exists for — a turn the harness
   * refused, which then wrote nothing — always carries the refusal itself.
   * Whether the rest did their job is what verdicts, gates and the agent's own
   * questions decide.
   */
  ingest(event: AgentEvent): void {
    if (this.#ended) return
    if (event.type === 'permission_denied') this.#denied = true
    if (event.type === 'error' && event.message === TURN_BLOCKED && !this.#denied) return
    if (event.type === 'error') this.#errored = true
    if (event.type === 'session_ended') {
      const reported = this.#errored && event.result === 'ok' ? 'error' : event.result
      // A turn that went wrong ends the session whatever is still running: the
      // work it left behind belongs to a turn nobody is going to read as done.
      // A session that does not hold for background work still waits out a
      // `--resume` replay, which is not a turn at all.
      const waits = this.#holdsBackground && (this.#background.size > 0 || this.#unread.size > 0)
      if (!this.#stopping && reported === 'ok' && (waits || !this.#answered)) {
        this.#held = reported
        this.#armIdle()
        return
      }
      this.#finish(this.#stopping ? 'interrupted' : reported)
      return
    }
    if (event.type === 'usage') {
      const context = this.#context === undefined ? {} : { context: this.#context }
      if (event.costUsd === undefined) {
        this.#queue.push({ ...event, ...context })
        return
      }
      // Every `result` reports the process's cost so far; consumers add usage
      // events up, so each one carries only what its own turn added.
      const total = event.costUsd
      this.#queue.push({ ...event, ...context, costUsd: Math.max(0, total - this.#costSoFar) })
      this.#costSoFar = total
      return
    }
    this.#queue.push(event)
  }

  /**
   * The child died without a `result` frame — or after one, while the session
   * was held open. That turn did finish, and it ends the way it reported: what
   * the exit cost is the background work, as it did before sessions were held.
   */
  settleOnExit(): void {
    if (this.#ended) return
    if (this.#held !== undefined && !this.#stopping) return this.#finish(this.#held)
    if (!this.#stopping) {
      this.#queue.push({ type: 'error', message: 'claude-code exited before its turn completed' })
    }
    this.#finish(this.#stopping ? 'interrupted' : 'error')
  }

  /**
   * Silence while held open: the background work never reported. The session
   * ends the way its last turn did, which is what it would have done before it
   * waited — a review that was waiting on its reviewer still has no verdict.
   */
  #armIdle(): void {
    this.#disarmIdle()
    // Held only for a wake turn the CLI owes: that turn starts at once, so a
    // long silence here means it is not coming.
    const idleMs = this.#holdsBackground && this.#background.size > 0 ? this.#idleMs : Math.min(this.#idleMs, WAKE_GRACE_MS)
    this.#idle = setTimeout(() => {
      if (!this.#ended) this.#finish(this.#held ?? 'ok')
    }, idleMs)
    this.#idle.unref()
  }

  #disarmIdle(): void {
    if (this.#idle !== undefined) clearTimeout(this.#idle)
    this.#idle = undefined
  }

  #finish(result: 'ok' | 'error' | 'interrupted'): void {
    this.#disarmIdle()
    this.#ended = true
    this.#queue.push({ type: 'session_ended', result })
    this.#queue.close()
    this.#child.stdin?.end()
    signalGroup(this.#child, 'SIGKILL')
  }

  async send(text: string): Promise<void> {
    if (this.#ended) return
    // Ahead of anything still in flight from the CLI: the operator is reacting
    // to what they just read, so the transcript shows it where they sent it.
    this.#queue.push({ type: 'user_message', text })
    writeMessage(this.#child, text)
  }

  async interrupt(): Promise<void> {
    if (this.#ended) return
    this.#stopping = true
    signalGroup(this.#child, 'SIGINT')
    // A turn deep in a tool call may not take SIGINT. The scheduler is waiting
    // on a terminal event, so there is a deadline on being polite.
    setTimeout(() => signalGroup(this.#child, 'SIGKILL'), 2_000).unref()
  }

  async kill(): Promise<void> {
    if (this.#ended) return
    this.#stopping = true
    signalGroup(this.#child, 'SIGKILL')
  }
}

/**
 * The policy this spawn runs under: what it may read beyond its lane, what it
 * may not write, and whether it may run a shell command at all.
 *
 * **`Bash` is allowed under `auto`, and that is the whole of what makes `auto`
 * mean what it says.** `--permission-mode acceptEdits` accepts file *edits* and
 * nothing else: a shell command still goes to a permission prompt, and in `-p`
 * there is nobody to answer one. A run of eight phases died of this — the
 * agents wrote their code and were then refused `ruff`, `pytest`, `git add` and
 * `docker compose`, 69 denials between two lanes, every gate failing on work
 * that was never allowed to be checked. An orchestrator that stops to ask
 * before each command is not unattended, and a lane exists precisely so that
 * nobody has to be asked.
 *
 * What that costs is worth stating plainly: **`Bash` was never confined to the
 * lane** — the deny list below covers the file-editing tools, and a shell
 * redirection walks through it. Allowing it is allowing commands on this
 * machine. `auto` already promised that in words ("works unattended inside its
 * lane"); this is the first version where the words are true.
 *
 * `ask` deliberately does not allow it: that mode is for a human at the
 * browser, and its whole purpose is the prompt.
 *
 * `full` still gets no permission *rules* — it means "no checks" and is
 * documented as being for a box sandboxed by something else, so writing rules
 * the mode is chosen to ignore would make the flag look safer than it is. It
 * does now get a settings file, carrying nothing but the compaction assertion.
 * That is not a loophole in the paragraph above: `autoCompactEnabled` grants
 * the agent nothing and forbids it nothing, and a run told to skip every check
 * is still a run that must not die of a full context window.
 *
 * Every mode — `full` included — also gets the gate guard's hook when the run
 * supplies one (`src/guard/`). It is not a permission rule either: it never
 * allows anything, it only refuses a gate's own command run bare and tells the
 * agent which verb to use, and it fails open. A run with every check off still
 * should not run its test suite five times outside the pool that rations it.
 *
 * Which is why the early return for the "nothing to say" case is gone. There is
 * no such case any more — every spawn has at least one thing to put in the file
 * (`compaction.ts`), so every spawn writes one.
 *
 * The deny list is computed per spawn because it is per lane: it names the
 * *other* children at every level between a root and this agent's working
 * directory, which is the only shape the vendor's rules can express
 * (`read-access.ts`).
 */
function readAccessArgs(
  permission: AgentPermission,
  roots: readonly string[],
  lane: string,
  settingsDir: string,
  judgeHook: JudgeHook | undefined,
  guardHook?: GuardHook,
  writeScope?: readonly string[],
): readonly string[] | null {
  const grant: ReadGrant = { roots, lane }
  const dirs = roots.length === 0 ? [] : addDirArgs(grant)

  // `auto` is the only mode that allows the shell, and the allowance lives in
  // this file rather than in the grant — see the paragraph above.
  const allow = permission === 'auto' ? ['Bash'] : []
  // `judged` keeps the sibling-lane deny list `full` drops: the hook judges
  // shell calls, and these rules are what still holds for the editing tools.
  const list = (dir: string): readonly string[] => {
    try {
      return readdirSync(dir)
    } catch {
      // A directory that cannot be listed contributes no rules, which is
      // the safe direction only because the corridor is what it would
      // have named: an unlistable level leaves its siblings writable,
      // never the lane unwritable.
      return []
    }
  }
  const deny =
    permission === 'full'
      ? []
      : roots.length > 0
        ? writeDenyRules(grant, list)
        : writeScope === undefined
          ? []
          : scopeDenyRules(lane, writeScope, list)
  // Written to a file rather than passed as JSON, and this is forced rather
  // than tidy. On Windows every spawn goes through `cmd.exe`, where a `"`
  // cannot survive a quoted region: `platform.ts` refuses an argument
  // containing one instead of escaping it, so the whole spawn fails before the
  // binary is reached. A JSON object is nothing but quotes.
  const hook = permission === 'judged' ? judgeHook : undefined
  // `judged` with no hook to install is `full` with the check missing. That is
  // the one combination this refuses outright rather than degrading.
  if (permission === 'judged' && hook === undefined) return null
  const settings = writeSettings(settingsDir, lane, allow, deny, hook, guardHook)
  // And for the same reason a `judged` spawn whose settings could not be
  // written does not start: the hook lives in that file and nowhere else.
  if (permission === 'judged' && settings === null) return null
  // Fail *closed*. Without the policy the grant is a write grant, so a
  // directory that cannot be written to costs the read access rather than the
  // guard — the one direction in which this may silently do less. It costs the
  // shell allowance too, which fails the phase loudly rather than quietly
  // widening what it may touch.
  //
  // `full` is the exception, and was before this: it has no guard to lose, so
  // an unwritable settings directory costs it only the compaction assertion and
  // there is no reason to take its read access away as well.
  //
  // What that assertion's loss actually costs is worth stating, because it is
  // less than it looks: compaction is the vendor's default and the environment
  // has already been sanitized by the time this runs. What falls away is only
  // the override of a `settings.json` that had turned compaction off — a
  // machine-specific hole, not the feature.
  if (settings === null) return permission === 'full' ? dirs : []
  return [...dirs, '--settings', settings]
}

/**
 * The policy file for one lane, or null when it cannot be written.
 *
 * Named for the lane and rewritten on each spawn: the deny list is computed
 * from what is on disk *now*, and a stale file would describe a repository that
 * has moved on. One file per lane rather than per spawn so a killed session
 * leaves nothing to collect — the next spawn in that lane overwrites it, and
 * `purge` removes the directory with the rest of the store.
 */
function writeSettings(
  dir: string,
  lane: string,
  allow: readonly string[],
  deny: readonly string[],
  judgeHook?: JudgeHook,
  guardHook?: GuardHook,
): string | null {
  const name = `${lane.split(/[/\\]/).filter(Boolean).pop() ?? 'lane'}.settings.json`
  const path = join(dir, name)
  const permissions = {
    ...(allow.length === 0 ? {} : { allow: [...allow] }),
    ...(deny.length === 0 ? {} : { deny: [...deny] }),
  }
  // §17.6. `disableAllHooks: false` is asserted in the file with the highest
  // precedence because the agent writes in the lane: a `settings.local.json`
  // there turning hooks off would otherwise switch the judge off for the next
  // session started in it. Rewritten on every spawn, like everything here.
  // The judge first and the guard after: claude-code runs both, and a denial
  // from either stands.
  const preToolUse = [
    ...(judgeHook === undefined
      ? []
      : [
          {
            matcher: judgeHook.tools.join('|'),
            hooks: [{ type: 'command', command: judgeHook.command, timeout: judgeHook.timeoutS }],
          },
        ]),
    ...(guardHook === undefined
      ? []
      : [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: guardHook.command, timeout: guardHook.timeoutS }],
          },
        ]),
  ]
  const hooks = preToolUse.length === 0 ? {} : { disableAllHooks: false, hooks: { PreToolUse: preToolUse } }
  // The compaction assertion sits beside the permissions rather than inside
  // them because it is not one: it grants nothing and denies nothing. It is
  // here at all because this file is the only thing the adapter layers on top
  // of the user's own settings, and their `autoCompactEnabled: false` is the
  // one way a machine can turn compaction off that stripping the environment
  // does not reach (`compaction.ts`).
  const content = { ...CLAUDE_CODE_COMPACTION_SETTINGS, permissions, ...hooks }
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`, 'utf8')
    return path
  } catch {
    return null
  }
}

const writeMessage = (child: ChildProcess, text: string): void => {
  const line = `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`
  child.stdin?.write(line)
}

/**
 * What must not reach a child, for two unrelated reasons.
 *
 * The API keys are about *whose account pays*: a child must reach Anthropic
 * through the seat the user logged into, never through a key that would bill an
 * account nobody chose for this run.
 *
 * The compaction switches are about *whether the phase survives its own
 * length*, and they are here rather than in a second list because the mechanism
 * is identical and `childEnv` takes one array. A daemon that inherits
 * `DISABLE_AUTO_COMPACT` from whatever shell started it hands that variable to
 * every agent in every lane, and the phase that dies of a full window reports
 * nothing an operator could trace back to it (`compaction.ts`).
 */
const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  ...CLAUDE_CODE_COMPACTION_ENV,
] as const

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * The command a judged session's hook runs, and for which tools.
 *
 * A command line rather than a function because claude-code runs it: it is a
 * child of the agent's process, reaching the daemon over the same token-guarded
 * route `vinta-ai-maestro gate` uses (`system-one/hook.ts`).
 */
export interface JudgeHook {
  readonly command: string
  /** Tool names, joined into the hook's matcher. */
  readonly tools: readonly string[]
  /** The vendor's own ceiling on one hook run, in seconds. */
  readonly timeoutS: number
}

/**
 * The gate guard's hook (`src/guard/hook.ts`): Bash only, in every mode. A
 * command line for the reason `JudgeHook` is one.
 */
export interface GuardHook {
  readonly command: string
  readonly timeoutS: number
}

export interface ClaudeCodeAdapterOptions {
  /** Overrides `VINTA_AI_MAESTRO_CLAUDE_BIN`, which overrides `"claude"`. */
  readonly bin?: string
  /**
   * How much the agent may do unasked. The operator's choice, passed at
   * invocation — never read from the workflow document (`permissions.ts`).
   */
  readonly permission?: AgentPermission
  /**
   * Directories the agent may *read* beyond its lane, as absolute paths.
   *
   * Normally the repository root: a lane is a worktree cut from a branch, so
   * anything the operator has not committed — a plan written this morning, a
   * spec that never leaves their checkout — is present where they are and
   * missing where the agent is, and reaching for it is refused before the
   * model sees a byte.
   *
   * Granting a directory to `claude` grants writing in it too, so the grant is
   * paired with a deny list that keeps the lane as the only writable place
   * under it (`read-access.ts`). Empty means the working directory is the
   * whole world, which is what it was before this existed.
   */
  readonly readRoots?: readonly string[]
  /**
   * Where the per-lane settings file is written, when `readRoots` is set.
   *
   * A directory rather than a flag, because the policy cannot travel as one:
   * on Windows every spawn goes through `cmd.exe`, and a `"` cannot survive a
   * quoted region — `platform.ts` refuses such an argument outright rather than
   * escaping it cleverly. A JSON object is nothing but quotes. A path has none.
   *
   * Defaults to the OS temp directory. Hosts that have a store pass it there,
   * where `purge` can reach it.
   */
  readonly settingsDir?: string
  /**
   * The `PreToolUse` hook `judged` installs (§17.6). Required by that mode: a
   * `judged` spawn without one is refused rather than run unchecked.
   */
  readonly judgeHook?: JudgeHook
  /**
   * The gate guard's hook, installed whatever the permission mode. Absent: no
   * guard, which is what a host with no daemon to answer it supplies.
   */
  readonly guardHook?: GuardHook
  /**
   * Directories the agent's editing tools may write in, as absolute paths
   * under its working directory; every other place under it is denied
   * (`scopeDenyRules`). For a hosted authoring session (§21.1), which works in
   * the main checkout and writes only a spec or a plan and its interview.
   * Ignored under `full`, which drops deny rules for lanes too, and when
   * `readRoots` is set. The shell is not held by it on any mode.
   */
  readonly writeScope?: readonly string[]
  /** How long a spawn may go without an init frame before it is a `transient` refusal. */
  readonly startTimeoutMs?: number
  /**
   * How long a session held open for background work may go without a frame
   * before it ends anyway (`ClaudeCodeSession`). Thirty minutes by default.
   */
  readonly backgroundIdleMs?: number
  /**
   * Whether a turn that ends with background work running holds the session
   * open for it (`capabilities.backgroundWork`). True by default.
   *
   * False for a hosted authoring session (§21.1): its turn is over at its
   * status block, and a person is waiting on the page for it. Held open, a
   * `find /` the CLI moved to the background when the turn ended kept the
   * process alive, and maestro read nothing for as long as the scan ran. So
   * the first answered `result` ends the session and the process tree with
   * it, whatever is still running.
   */
  readonly backgroundWork?: boolean
  readonly preflightTimeoutMs?: number
}

const INSTALL_HINT =
  'npm install -g @anthropic-ai/claude-code (or point VINTA_AI_MAESTRO_CLAUDE_BIN at the binary)'

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = 'claude-code'
  readonly capabilities: HarnessCapabilities
  readonly bin: string

  #forced: SpawnRefusalKind | null = null

  constructor(private readonly options: ClaudeCodeAdapterOptions = {}) {
    this.bin = options.bin ?? process.env['VINTA_AI_MAESTRO_CLAUDE_BIN'] ?? 'claude'
    this.capabilities = { ...CAPABILITIES, backgroundWork: options.backgroundWork ?? true }
  }

  /**
   * Fault injection for the contract suite. A vendor cannot be asked for a
   * rate limit on demand, and an unexercised refusal path is one that first
   * runs in production at hour three of a run.
   */
  refuseNext(kind: SpawnRefusalKind): void {
    this.#forced = kind
  }

  /**
   * Two questions, two mechanisms, because the answers need different fixes.
   *
   * "Installed" is `--version`: a missing binary, or an alias that is not a
   * binary at all, fails to spawn. "Authenticated" is the real invocation with
   * stdin closed immediately — the CLI reaches the point where it would need
   * credentials and exits, with no message sent and therefore no model turn
   * spent. Only an explicit auth signature flips `authenticated` to false, so
   * an unfamiliar startup diagnostic cannot lock a working machine out of a run.
   *
   * Neither branch reads a credential store or performs a login. The `hint` is
   * the command the *user* runs.
   */
  async preflight(): Promise<PreflightResult> {
    const timeout = this.options.preflightTimeoutMs ?? 20_000
    const version = await probe(this.bin, ['--version'], timeout, childEnv(STRIPPED_ENV))
    if (!version.spawned || version.code !== 0) {
      return { installed: false, authenticated: false, hint: INSTALL_HINT }
    }
    const reported = version.output.trim().split('\n')[0]?.trim()

    const session = await probe(this.bin, BASE_ARGS, timeout, childEnv(STRIPPED_ENV))
    const authenticated = !isAuthFailure(session.output)
    return {
      installed: true,
      authenticated,
      ...(reported === undefined || reported.length === 0 ? {} : { version: reported }),
      ...(authenticated ? {} : { hint: `${this.bin} /login` }),
    }
  }

  async spawn(task: AgentTask): Promise<SpawnOutcome> {
    const permission = this.options.permission ?? DEFAULT_PERMISSION
    const forced = this.#forced
    this.#forced = null
    if (forced !== null) {
      return {
        ok: false,
        kind: forced,
        message: `claude-code refused to spawn node ${task.nodeId}: ${forced} (injected)`,
      }
    }

    const access = readAccessArgs(
      permission,
      this.options.readRoots ?? [],
      task.cwd,
      this.options.settingsDir ?? tmpdir(),
      this.options.judgeHook,
      this.options.guardHook,
      this.options.writeScope,
    )
    // Only `judged` returns null, and only when its hook could not be put in
    // place. `fatal`, because waiting changes nothing about either cause.
    if (access === null) {
      return {
        ok: false,
        kind: 'fatal',
        message: `claude-code refused to spawn node ${task.nodeId}: --permission judged could not install its safety hook`,
      }
    }

    const args = [
      ...BASE_ARGS,
      // Without this the CLI runs in its default mode and asks before every
      // write. In `-p` there is nobody to ask: the request surfaces as a
      // `permission_request` event, the transcript renders it, and no answer is
      // ever sent — so the agent reports a blocked working directory and the
      // phase fails having written nothing.
      ...claudeCodeArgs(permission),
      ...access,
      '--model',
      task.model,
      // Per process, so per turn: a resumed session takes the level its new
      // phase asked for. The CLI fits the level to the model itself.
      ...(task.effort === undefined ? [] : ['--effort', task.effort]),
      ...(task.resumeSessionId === undefined ? [] : ['--resume', task.resumeSessionId]),
    ]

    let child: ChildProcess
    try {
      // The platform decides how the binary is reached and whether the child
      // leads a group: on Windows `claude` is a `.cmd` shim behind `cmd.exe`.
      const spec = agentSpawn(this.bin, args)
      child = spawnChild(spec.file, spec.args, {
        cwd: task.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv(STRIPPED_ENV, task.env),
        ...spec.options,
      })
    } catch (error) {
      return classifySpawnFailure(String(error), null, task.nodeId, resumeContext(task))
    }

    // A closed pipe is how a refused spawn presents; it must not become an
    // unhandled 'error' on the way to being classified.
    child.stdin?.on('error', () => {})
    // The prompt goes in before the init frame is waited for: whether the CLI
    // announces itself before or after its first message is not this adapter's
    // business, and waiting on one to send the other would deadlock if it is
    // the latter.
    writeMessage(child, task.prompt)
    // Steering that queued up while this node had no live session (§9). It is
    // a second message rather than an addition to the brief, and it goes over
    // stdin like the brief does — never argv. `inject` being true does not
    // make this redundant: a node resumed after a capacity wait was not
    // running when the operator typed, so a resume is the only delivery it has.
    if (task.operatorText !== undefined) {
      writeMessage(child, operatorGuidance(task.operatorText))
    }

    return await this.#awaitStart(child, task)
  }

  /**
   * §9's take over. The *same* session the headless turn was running is
   * reopened interactively — no `-p`, no `--output-format`, because those are
   * exactly what makes it machine-parseable and unusable by a human. The
   * caller interrupted the headless turn before calling this and resumes from
   * `handle.sessionId` after the operator detaches; this adapter's only job is
   * that the id it is handed is the id the CLI is given.
   */
  async attachPty(sessionId: string, attach: PtyAttach): Promise<PtyHandle> {
    return openPty({
      sessionId,
      file: this.bin,
      args: ['--resume', sessionId],
      env: childEnv(STRIPPED_ENV, attach.env),
      attach,
    })
  }

  #awaitStart(child: ChildProcess, task: AgentTask): Promise<SpawnOutcome> {
    return new Promise<SpawnOutcome>((resolve) => {
      const queue = new EventQueue()
      const lines = new JsonLines()
      let session: ClaudeCodeSession | undefined
      let diagnostics = ''
      let settled = false

      const settle = (outcome: SpawnOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(outcome)
      }

      const timer = setTimeout(() => {
        signalGroup(child, 'SIGKILL')
        settle({
          ok: false,
          kind: 'transient',
          message: `claude-code refused to spawn node ${task.nodeId}: no session within start timeout`,
        })
      }, this.options.startTimeoutMs ?? 120_000)

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')

      child.stdout?.on('data', (chunk: string) => {
        for (const frame of lines.push(chunk)) {
          // Before the frame is mapped, because mapping it ends the session:
          // `ingest` sees the `session_ended` this same frame produces and
          // closes the queue, after which `noteRefusal` is a no-op. `observe`
          // goes first for the same reason — whether that `session_ended`
          // ends anything depends on what this frame said.
          const refused = turnRefusal(frame)
          if (refused !== undefined) session?.noteRefusal(refused)
          session?.observe(frame)
          for (const event of mapCliEvent(frame)) {
            if (event.type === 'session_started') {
              // Every turn opens with an init frame, and a held session has
              // several; only the first one is the session starting.
              if (session !== undefined) continue
              session = new ClaudeCodeSession(
                event.sessionId,
                child,
                queue,
                this.options.backgroundIdleMs ?? BACKGROUND_IDLE_MS,
                this.capabilities.backgroundWork,
              )
              queue.push(event)
              // The operator's words in the record of the run they steered
              // (§5.3, §15) — the same place `send` puts them. Pushed here
              // rather than at the write above because the queue only becomes
              // a stream anyone can read once the session exists.
              if (task.operatorText !== undefined) {
                queue.push({ type: 'user_message', text: task.operatorText })
              }
              settle({ ok: true, session })
              continue
            }
            session?.ingest(event)
          }
        }
      })

      child.stderr?.on('data', (chunk: string) => {
        // Kept only long enough to classify a refusal; never emitted as an event.
        diagnostics = `${diagnostics}${chunk}`.slice(-8_000)
      })

      child.on('error', (error) => {
        if (session !== undefined) return session.settleOnExit()
        settle(classifySpawnFailure(String(error), null, task.nodeId, resumeContext(task)))
      })

      child.on('close', (code) => {
        if (session !== undefined) {
          // The other shape of the same event: the CLI prints the window to
          // stderr and exits without a terminal frame. `diagnostics` is the
          // only place that sentence exists, and a turn that ends this way is
          // otherwise indistinguishable from a crash.
          const refused = REFUSALS.capacity(diagnostics)
          if (refused !== undefined) session.noteRefusal(refused)
          return session.settleOnExit()
        }
        settle(classifySpawnFailure(diagnostics, code, task.nodeId, resumeContext(task)))
      })
    })
  }
}

const isAuthFailure = (output: string): boolean => REFUSALS.matches('not-authenticated', output)
