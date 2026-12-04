/**
 * The pure half of the review screens: a document cut into commentable sections, anchors in words,
 * the one write protocol plans and architectures share (SPEC §19.2, §23), and refusals as sentences.
 *
 * `splitMarkdown` is the page's `splitPlan` (ui/src/plan-model.ts). That module can't be imported
 * here: it reaches the editor model, which imports the DAG editor's index and registers a Web
 * Component. The slug rule is the same, so a section id here is the anchor the page and the agent
 * use for the same heading.
 */
import type { ArchitectureSection } from '../../../../vinta-ai-maestro/src/architecture/document.ts'
import type { Anchor, AnyAnchor, ArchitectureAnchor, Comment, CommentStatus } from '../../../../vinta-ai-maestro/src/review/document.ts'
import { describeError } from '@/api/query'

/** A comment on either review: the plan's `Comment` with its own anchor. */
export type CommentOn<A extends AnyAnchor> = Omit<Comment, 'anchor'> & { readonly anchor: A }

export interface MarkdownSection {
  readonly id: string
  readonly title: string
  readonly depth: number
  /** The section's own Markdown, heading included, up to the next heading. */
  readonly markdown: string
}

/** The Markdown cut at every heading `maxDepth` deep or shallower, skipping fenced code. */
export function splitMarkdown(markdown: string, maxDepth: number): { readonly preamble: string; readonly sections: readonly MarkdownSection[] } {
  const sections: MarkdownSection[] = []
  const preamble: string[] = []
  let current: { id: string; title: string; depth: number; lines: string[] } | null = null
  let fence: string | null = null
  const seen = new Map<string, number>()
  const close = (s: { id: string; title: string; depth: number; lines: string[] }): MarkdownSection => ({ id: s.id, title: s.title, depth: s.depth, markdown: s.lines.join('\n').trim() })

  for (const line of markdown.split('\n')) {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1]
    if (mark !== undefined) {
      if (fence === null) fence = mark
      else if (mark.startsWith(fence)) fence = null
    }
    const heading = fence === null ? /^(#{1,6})\s+(.*)$/.exec(line) : null
    const hashes = heading?.[1]
    if (heading !== null && hashes !== undefined && hashes.length <= maxDepth) {
      if (current !== null) sections.push(close(current))
      const title = (heading[2] ?? '').trim()
      const base = slug(title)
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      current = { id: count === 0 ? base : `${base}-${count}`, title, depth: hashes.length, lines: [line] }
      continue
    }
    if (current === null) preamble.push(line)
    else current.lines.push(line)
  }
  if (current !== null) sections.push(close(current))
  return { preamble: preamble.join('\n').trim(), sections }
}

/** `src/prompts/prompts.ts`'s slug, so a section here and a `prompt_ref` anchor agree. */
export function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

/** A heading as plain words: no inline code ticks, emphasis or links. */
export function plainHeading(title: string): string {
  return title
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*|__|\*|_/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
}

// ---------------------------------------------------------------------------
// Anchors

export function planAnchorKey(anchor: Anchor): string {
  switch (anchor.kind) {
    case 'plan':
      return 'plan'
    case 'section':
      return `section:${anchor.section}`
    case 'phase':
      return `phase:${anchor.node}`
    case 'prompt':
      return `prompt:${anchor.node}:${anchor.role}`
    case 'gate':
      return anchor.node === undefined ? `gate:${anchor.gate}` : `gate:${anchor.gate}@${anchor.node}`
  }
}

export function planAnchorLabel(anchor: Anchor): string {
  switch (anchor.kind) {
    case 'plan':
      return 'Whole plan'
    case 'section':
      return plainHeading(anchor.heading ?? anchor.section)
    case 'phase':
      return `Phase ${anchor.node}`
    case 'prompt':
      return `${anchor.role === 'implementer' ? 'Implementer' : 'Fixer'} prompt · ${anchor.node}`
    case 'gate':
      return anchor.node === undefined ? `Gate ${anchor.gate}` : `Gate ${anchor.gate} · ${anchor.node}`
  }
}

export function architectureAnchorKey(anchor: ArchitectureAnchor): string {
  switch (anchor.kind) {
    case 'architecture':
      return 'architecture'
    case 'section':
      return `section:${anchor.section}`
    case 'item':
      return `item:${anchor.section}:${anchor.id}`
    case 'diagram':
      return `diagram:${anchor.id}`
  }
}

export function architectureAnchorLabel(anchor: ArchitectureAnchor, titles: Readonly<Record<ArchitectureSection, string>>): string {
  switch (anchor.kind) {
    case 'architecture':
      return 'Whole architecture'
    case 'section':
      return titles[anchor.section]
    case 'item':
      return `${titles[anchor.section]} · ${anchor.id}`
    case 'diagram':
      return `Diagram · ${anchor.id}`
  }
}

// ---------------------------------------------------------------------------
// The write protocol both reviews share

export type ReviewAction<A extends AnyAnchor> =
  | { readonly op: 'comment'; readonly anchor: A; readonly body: string }
  | { readonly op: 'reply'; readonly commentId: string; readonly body: string }
  | { readonly op: 'status'; readonly commentId: string; readonly status: CommentStatus }
  | { readonly op: 'discard'; readonly commentId: string }
  | { readonly op: 'message'; readonly body: string; readonly send: 'unsent' | 'none' }
  | { readonly op: 'approve' }

/** What `plans-client.ts` and `architectures-client.ts` have in common. */
export interface ReviewClient<A extends AnyAnchor, R> {
  readonly comment: (id: string, input: { readonly anchor: A; readonly body: string }) => Promise<R>
  readonly reply: (id: string, commentId: string, body: string) => Promise<R>
  readonly setStatus: (id: string, commentId: string, status: CommentStatus) => Promise<R>
  readonly discard: (id: string, commentId: string) => Promise<R>
  readonly message: (id: string, body: string, send: 'unsent' | 'none') => Promise<R>
  readonly approve: (id: string) => Promise<R>
}

export function runReviewAction<A extends AnyAnchor, R>(client: ReviewClient<A, R>, id: string, action: ReviewAction<A>): Promise<R> {
  switch (action.op) {
    case 'comment':
      return client.comment(id, { anchor: action.anchor, body: action.body })
    case 'reply':
      return client.reply(id, action.commentId, action.body)
    case 'status':
      return client.setStatus(id, action.commentId, action.status)
    case 'discard':
      return client.discard(id, action.commentId)
    case 'message':
      return client.message(id, action.body, action.send)
    case 'approve':
      return client.approve(id)
  }
}

/** Every thread holding a person's words the agent has not been sent yet (`unsentThreads`). */
export function isUnsent(comment: Pick<Comment, 'author' | 'sent_at' | 'replies'>): boolean {
  return (
    comment.author.kind === 'human' &&
    (comment.sent_at === undefined || comment.replies.some((reply) => reply.author.kind === 'human' && reply.sent_at === undefined))
  )
}

// ---------------------------------------------------------------------------
// Refusals

/** The code maestro's clients put on a refusal (`PlanRefused`, `ArchitectureRefused`, `AuthoringRefused`). */
export function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : null
}

/** A write or a read this device's token may not make (SPEC §25.3). */
export function isForbidden(error: unknown): boolean {
  const code = codeOf(error)
  return code === 'device_forbidden' || code === 'http_403' || code === 'coordinator_forbidden'
}

export function isMissing(error: unknown): boolean {
  const code = codeOf(error)
  return code === 'unknown_plan' || code === 'unknown_architecture' || code === 'unknown_session' || code === 'http_404' || code === 'not_found'
}

const REVIEW_REFUSALS: Readonly<Record<string, string>> = {
  comment_already_sent: 'That comment was already sent to the agent, so it stays. Resolve it instead.',
  review_busy: 'The review file is busy. Try again in a moment.',
  invalid_review: 'The review file isn’t valid JSON any more. Fix it on the computer.',
  empty_message: 'There is nothing to send.',
  unknown_comment: 'That comment no longer exists.',
  invalid_request: 'The daemon didn’t accept that. It may be too long.',
  session_closed: 'This session has ended.',
  not_prototype: 'This session has no prototype to talk about yet.',
  server_failed: 'The prototype server didn’t start. Its log is on the computer.',
}

/** A failed write, in words. Never includes what was sent. */
export function refusalText(error: unknown, noun: string): string {
  if (isForbidden(error)) return 'This device isn’t allowed to do that. Use the computer.'
  const code = codeOf(error)
  if (code === 'already_approved') return `This ${noun} is already approved.`
  if (code !== null && REVIEW_REFUSALS[code] !== undefined) return REVIEW_REFUSALS[code]
  return describeError(error)
}
