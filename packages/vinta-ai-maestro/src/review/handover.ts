/**
 * What an agent is handed when a person sends something on the review page
 * (§19.3): each message, with the threads it sent spelled out.
 *
 * One shape for both listeners. `review wait` prints it on stdout, and a
 * hosted reviewer (§21.4) is sent it as its next turn, so the skill handles a
 * message the same way whichever way it arrived.
 */
import type { AnyAnchor, AnyComment, AnyReview, Message } from './document.ts'
import { markDelivered, undelivered } from './document.ts'
import type { ReviewStore } from './store.ts'
import { PLAN_SUBJECT } from './subject.ts'

export interface HandoverTarget {
  /** The reviewed document's id. */
  readonly id: string
  /** Repo-relative, `/`-separated. */
  readonly reviewPath: string
  /** Which review: a plan's (the default) or an architecture's. Names the id's key. */
  readonly subject?: { readonly idKey: 'workflow_id' | 'architecture_id'; readonly noun: string }
}

/**
 * `workflow_id` for a plan's review, `architecture_id` for an architecture's:
 * the key the review file itself keeps the id under, so a skill reads the
 * same name in both.
 */
export type Handover = {
  readonly kind: 'messages' | 'approved'
  readonly review_path: string
  readonly status: AnyReview['status']
  readonly messages: readonly unknown[]
} & ({ readonly workflow_id: string } | { readonly architecture_id: string })

/** The id under the key its subject uses. */
export function idField(target: HandoverTarget): { workflow_id: string } | { architecture_id: string } {
  return (target.subject ?? PLAN_SUBJECT).idKey === 'architecture_id'
    ? { architecture_id: target.id }
    : { workflow_id: target.id }
}

export function handover(target: HandoverTarget, review: AnyReview, picked: readonly Message[]): Handover {
  const comments: readonly AnyComment[] = review.comments
  const byId = new Map(comments.map((comment) => [comment.id, comment]))
  const last = picked[picked.length - 1]
  const noun = (target.subject ?? PLAN_SUBJECT).noun
  return {
    kind: review.status === 'approved' && last?.kind === 'approval' ? 'approved' : 'messages',
    ...idField(target),
    review_path: target.reviewPath,
    status: review.status,
    messages: picked.map((message) => ({
      id: message.id,
      kind: message.kind,
      body: message.body,
      created_at: message.created_at,
      comments: (message.comment_ids ?? [])
        .map((id) => byId.get(id))
        .filter((comment): comment is AnyComment => comment !== undefined)
        .map((comment) => ({
          id: comment.id,
          where: describeAnchor(comment.anchor, noun),
          anchor: comment.anchor,
          ...(comment.quote === undefined ? {} : { quote: comment.quote }),
          body: comment.body,
          status: comment.status,
          replies: comment.replies.map((reply) => ({
            author: reply.author.kind,
            body: reply.body,
          })),
        })),
    })),
  }
}

/**
 * Hand over every undelivered message and mark it delivered, in one locked
 * write, so the set handed over is exactly the set marked even if the person
 * sends another message in between. Null when there is nothing to hand over.
 */
export function deliver<R extends AnyReview>(store: ReviewStore<R>, target: HandoverTarget, now: string): Handover | null {
  // A read first, so a plan nobody has written to is not given an empty review file.
  const current = store.read()
  if (current.ok && undelivered(current.review).length === 0) return null
  let picked: Message[] = []
  const written = store.update((review) => {
    picked = undelivered(review)
    return picked.length === 0 ? review : markDelivered(review, picked.map((message) => message.id), now)
  })
  return picked.length === 0 ? null : handover(target, written, picked)
}

/** A comment's anchor in words, so the agent knows where to look without a lookup table. */
export function describeAnchor(anchor: AnyAnchor, noun = 'plan'): string {
  switch (anchor.kind) {
    case 'plan':
      return 'the plan as a whole'
    case 'architecture':
      return 'the architecture as a whole'
    case 'section':
      return noun === 'architecture'
        ? `architecture section ${anchor.section}`
        : `${noun} section "${('heading' in anchor ? anchor.heading : undefined) ?? anchor.section}" (#${anchor.section})`
    case 'item':
      return `${anchor.section} item ${anchor.id}`
    case 'diagram':
      return `diagram ${anchor.id}`
    case 'phase':
      return `phase ${anchor.node}`
    case 'prompt':
      return `the ${anchor.role} prompt of phase ${anchor.node}`
    case 'gate':
      return anchor.node === undefined ? `gate ${anchor.gate}` : `gate ${anchor.gate} on phase ${anchor.node}`
  }
}
