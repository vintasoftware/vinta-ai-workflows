/**
 * The Features tab's reading of maestro's authoring sessions (SPEC §21–23): labels and tones as
 * the page's `ui/src/Authoring.tsx` has them, where tapping a session goes, and sessions grouped
 * into features by their `origin` chain (spec → prototype → architecture → plan).
 */
import type { Href } from 'expo-router'

import type { AuthoringRecord, AuthoringStatus } from '../../../../vinta-ai-maestro/src/authoring/wire.ts'
import { describeError } from '../../api/query'
import type { IconName } from '../../ui/icon'
import type { Tone } from '../../theme'

export type { AuthoringRecord, AuthoringStatus }

export const STATUS: Readonly<Record<AuthoringStatus, { readonly tone: Tone; readonly label: string }>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'Working' },
  awaiting_answers: { tone: 'attention', label: 'Your answers' },
  awaiting_review: { tone: 'attention', label: 'In review' },
  awaiting_feedback: { tone: 'attention', label: 'Your feedback' },
  interrupted: { tone: 'wait', label: 'Interrupted' },
  stalled: { tone: 'attention', label: 'Needs you' },
  done: { tone: 'ok', label: 'Done' },
  failed: { tone: 'error', label: 'Failed' },
  cancelled: { tone: 'idle', label: 'Discarded' },
}

export const LIVE: ReadonlySet<AuthoringStatus> = new Set(['starting', 'working'])
export const FINAL: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

export const needsYou = (session: AuthoringRecord): boolean => STATUS[session.status].tone === 'attention'

/** Waits on a screen of its own (a round, a review, a prototype) rather than on its conversation. */
export const waitsOnScreen = (session: AuthoringRecord): boolean =>
  session.status === 'awaiting_answers' || session.status === 'awaiting_review' || session.status === 'awaiting_feedback'

/** A feature's four stages, and `setup`: a project-setup session, which belongs to no feature's pipeline. */
export type Stage = 'spec' | 'prototype' | 'architecture' | 'plan' | 'setup'

export const STAGES: readonly Stage[] = ['spec', 'prototype', 'architecture', 'plan']

export const STAGE_OF: Readonly<Record<AuthoringRecord['skill'], Stage>> = {
  'create-spec': 'spec',
  'build-prototype': 'prototype',
  'plan-architecture': 'architecture',
  'plan-feature': 'plan',
  'vinta-bootstrap-ai-tools': 'setup',
}

export const STAGE_LABEL: Readonly<Record<Stage, string>> = {
  spec: 'Spec',
  prototype: 'Prototype',
  architecture: 'Architecture',
  plan: 'Plan',
  setup: 'Project setup',
}

export const STAGE_ICON: Readonly<Record<Stage, IconName>> = {
  spec: 'spec',
  prototype: 'prototype',
  architecture: 'architecture',
  plan: 'plan',
  setup: 'sparkles',
}

/** What a stall's fixed reasons mean, for a person (the page's table). Anything else is the agent's own line. */
export const REASONS: Readonly<Record<string, string>> = {
  no_status_block: 'The agent ended two turns in a row without a status block.',
  question_tool: 'The agent asked a question in its terminal, which nobody reads, instead of in a round.',
  review_unsupported: 'The agent claimed a review this session does not have.',
  review_taken_over: 'A terminal took the review over, which ended this session.',
  ui_restarted: 'The ui stopped while a turn was running.',
  stopped: 'You stopped the running turn.',
  host_error: 'Maestro hit an error running the turn. The daemon log has the details.',
  spawn_unauthenticated: 'The harness is not logged in. Log in to it on the computer, then retry.',
  spawn_quota: 'The model is out of quota. Retry later, or start a session on another model.',
  spawn_rate_limit: 'The harness is rate limited. Retry in a moment.',
  spawn_concurrency: 'The harness is at its concurrency limit. Retry in a moment.',
  spawn_transient: 'The harness did not start. Retry.',
  spawn_fatal: 'The harness could not start. Check on the computer that it is installed.',
  spawn_stale_session: 'The harness forgot the session twice in a row. Retry starts it again.',
}

/** Authoring refusals the page explains, plus the device's own. */
const REFUSALS: Readonly<Record<string, string>> = {
  device_forbidden: 'This device isn’t allowed to do that. Use the computer.',
  skill_missing: 'This project is missing the skill under ai-tools/skills/.',
  spec_missing: 'The spec is no longer in the plans directory.',
  plan_missing: 'The plan is no longer in the plans directory.',
  architecture_missing: 'The architecture is no longer in the plans directory.',
  session_closed: 'This session has ended.',
  not_waiting: 'There is nothing to retry: the session is not stalled or interrupted.',
  invalid_request: 'The daemon refused the request as malformed.',
  coordinator_forbidden: 'Only the operator can start or steer authoring sessions. Use the computer.',
  prototype_lab_missing: 'This project has no vinta-prototype-lab installed.',
  prototype_tab_missing: 'The project’s prototype-lab tabs module does not include the Maestro tab.',
  unknown_session: 'No such session. It may have been purged.',
  unauthorized: 'This device was removed on the computer. Pair again.',
}

/** The code maestro's authoring and interview clients put on a refusal. */
export const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

/** True for a refusal that means "this device may not": the screen says "Use the computer". */
export const isForbidden = (error: unknown): boolean => {
  const code = codeOf(error)
  return code === 'device_forbidden' || code === 'coordinator_forbidden' || code === 'http_403'
}

/** A short reason for a failed read or write. Never includes what was sent. */
export function refusalText(error: unknown): string {
  const code = codeOf(error)
  const known = code === null ? undefined : (REFUSALS[code] ?? (code === 'http_403' ? REFUSALS.device_forbidden : undefined))
  return known ?? describeError(error)
}

const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** What a session answers the review of, if anything: a plan (§21.3) or an architecture (§23.3). */
export function reviewOf(session: AuthoringRecord): { readonly id: string; readonly noun: 'plan' | 'architecture'; readonly href: Href } | null {
  if (session.review === null) return null
  const name = fileName(session.review)
  if (name.endsWith('.architecture.json')) {
    const id = name.slice(0, -'.architecture.json'.length)
    return { id, noun: 'architecture', href: { pathname: '/features/architecture/[id]', params: { id } } }
  }
  const id = name.replace(/\.workflow\.json$/, '')
  return { id, noun: 'plan', href: { pathname: '/features/plan/[id]', params: { id } } }
}

/** The spec a finished `create-spec` session wrote, repo-relative. */
export const specOf = (session: AuthoringRecord): string | undefined =>
  session.skill === 'create-spec' && session.status === 'done' ? session.artifacts.find((path) => path.endsWith('.md')) : undefined

/** The page's title for a session: the prompt's first line, else what it works on. */
export function titleOf(session: AuthoringRecord): string {
  const line = session.prompt.split('\n').find((text) => text.trim() !== '')?.trim()
  if (line !== undefined) return line.length > 90 ? `${line.slice(0, 87)}…` : line
  const spec = session.inputs.spec === undefined ? null : prettySpec(session.inputs.spec)
  if (session.skill === 'build-prototype' && spec !== null) return `Prototype of ${spec}`
  if (session.skill === 'plan-architecture' && spec !== null) return `Architecture for ${spec}`
  if (spec !== null) return `Plan for ${spec}`
  const reviewing = reviewOf(session)
  if (reviewing !== null) return `Review of ${reviewing.id}`
  if (session.skill === 'vinta-bootstrap-ai-tools') return 'Project setup'
  return `${STAGE_LABEL[STAGE_OF[session.skill]]} session`
}

/** `ai-plans/2026-12-03-READING_LISTS_SPEC.md` → `Reading lists`. */
function prettySpec(path: string): string {
  const base = fileName(path)
    .replace(/\.md$/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}-/, '')
    .replace(/_SPEC$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
  if (base === '') return fileName(path)
  return base.charAt(0).toUpperCase() + base.slice(1).toLowerCase()
}

export interface Destination {
  readonly href: Href
  /** The verb on the button that leads there. */
  readonly action: string
  readonly icon: IconName
}

export const sessionHref = (id: string): Href => ({ pathname: '/features/session/[id]', params: { id } })

/**
 * Where a session's work for the person is: its open round, its review, its prototype, its spec.
 * Null when the session waits on nothing but its conversation.
 */
export function destinationOf(session: AuthoringRecord): Destination | null {
  const id = session.id
  if (session.status === 'awaiting_answers') {
    return { href: { pathname: '/features/interview/[id]', params: { id } }, action: session.round === null ? 'Answer the round' : `Answer round ${session.round}`, icon: 'interview' }
  }
  const reviewing = reviewOf(session)
  if (reviewing !== null && session.status === 'awaiting_review') {
    return { href: reviewing.href, action: `Review the ${reviewing.noun}`, icon: reviewing.noun === 'plan' ? 'plan' : 'architecture' }
  }
  if (session.skill === 'build-prototype' && (session.status === 'awaiting_feedback' || session.prototype !== null)) {
    return { href: { pathname: '/features/prototype/[id]', params: { id } }, action: session.status === 'awaiting_feedback' ? 'Give feedback on the prototype' : 'Open the prototype', icon: 'prototype' }
  }
  if (reviewing !== null) {
    return { href: reviewing.href, action: `Open the ${reviewing.noun}`, icon: reviewing.noun === 'plan' ? 'plan' : 'architecture' }
  }
  if (specOf(session) !== undefined) return { href: { pathname: '/features/spec/[id]', params: { id } }, action: 'Read the spec', icon: 'spec' }
  return null
}

/** One feature: a root session and every session started from it. */
export interface Feature {
  readonly root: AuthoringRecord
  readonly sessions: readonly AuthoringRecord[]
  /** The latest session of each stage the feature has reached. */
  readonly stages: Readonly<Partial<Record<Stage, AuthoringRecord>>>
  /** What a tap opens: the session waiting on the person, else the latest one. */
  readonly focus: AuthoringRecord
  readonly waiting: boolean
  readonly live: boolean
  readonly updated: number
}

const time = (iso: string): number => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

/** Sessions into features by their `origin` chain, waiting ones first, then the most recently touched. */
export function featuresOf(sessions: readonly AuthoringRecord[]): readonly Feature[] {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const rootId = (session: AuthoringRecord): string => {
    let at = session
    const seen = new Set<string>([at.id])
    while (at.origin !== null) {
      const parent = byId.get(at.origin)
      if (parent === undefined || seen.has(parent.id)) break
      seen.add(parent.id)
      at = parent
    }
    return at.id
  }
  const groups = new Map<string, AuthoringRecord[]>()
  for (const session of sessions) {
    const key = rootId(session)
    const list = groups.get(key) ?? []
    list.push(session)
    groups.set(key, list)
  }
  const features: Feature[] = []
  for (const [key, list] of groups) {
    const root = byId.get(key)
    if (root === undefined) continue
    const byRecent = [...list].sort((a, b) => time(b.updated_at) - time(a.updated_at))
    const stages: Partial<Record<Stage, AuthoringRecord>> = {}
    for (const session of [...list].sort((a, b) => time(a.created_at) - time(b.created_at))) {
      stages[STAGE_OF[session.skill]] = session
    }
    const waiting = byRecent.find(needsYou)
    features.push({
      root,
      sessions: byRecent,
      stages,
      focus: waiting ?? (byRecent[0] as AuthoringRecord),
      waiting: waiting !== undefined,
      live: byRecent.some((s) => LIVE.has(s.status)),
      updated: time((byRecent[0] as AuthoringRecord).updated_at),
    })
  }
  return features.sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.updated - a.updated)
}

/** One line on what the waiting session wants. */
export function waitingFor(session: AuthoringRecord): string {
  const stage = STAGE_LABEL[STAGE_OF[session.skill]]
  switch (session.status) {
    case 'awaiting_answers':
      return `${stage} interview · ${session.round === null ? 'a round' : `round ${session.round}`} is ready`
    case 'awaiting_review':
      return `${stage} · ready for your review`
    case 'awaiting_feedback':
      return `${stage} · waiting for your feedback`
    case 'stalled':
      return `${stage} · the session stopped`
    default:
      return `${stage} · ${STATUS[session.status].label.toLowerCase()}`
  }
}
