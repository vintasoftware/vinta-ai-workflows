/**
 * What an agent is handed when a person sends something on the review page
 * (§19.3): each message, with the threads it sent spelled out.
 *
 * One shape for both listeners. `review wait` prints it on stdout, and a
 * hosted reviewer (§21.4) is sent it as its next turn, so the skill handles a
 * message the same way whichever way it arrived.
 */
import type { Anchor, Comment, Message, PlanReview } from './document.ts'
import { markDelivered, undelivered } from './document.ts'
import type { ReviewStore } from './store.ts'

export interface HandoverTarget {
  readonly workflowId: string
  /** Repo-relative, `/`-separated. */
  readonly reviewPath: string
}

export interface Handover {
  readonly kind: 'messages' | 'approved'
  readonly workflow_id: string
  readonly review_path: string
  readonly status: PlanReview['status']
  readonly messages: readonly unknown[]
}

export function handover(target: HandoverTarget, review: PlanReview, picked: readonly Message[]): Handover {
  const byId = new Map(review.comments.map((comment) => [comment.id, comment]))
  const last = picked[picked.length - 1]
  return {
    kind: review.status === 'approved' && last?.kind === 'approval' ? 'approved' : 'messages',
    workflow_id: target.workflowId,
    review_path: target.reviewPath,
    status: review.status,
    messages: picked.map((message) => ({
      id: message.id,
      kind: message.kind,
      body: message.body,
      created_at: message.created_at,
      comments: (message.comment_ids ?? [])
        .map((id) => byId.get(id))
        .filter((comment): comment is Comment => comment !== undefined)
        .map((comment) => ({
          id: comment.id,
          where: describeAnchor(comment.anchor),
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
export function deliver(store: ReviewStore, target: HandoverTarget, now: string): Handover | null {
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
export function describeAnchor(anchor: Anchor): string {
  switch (anchor.kind) {
    case 'plan':
      return 'the plan as a whole'
    case 'section':
      return `plan section "${anchor.heading ?? anchor.section}" (#${anchor.section})`
    case 'phase':
      return `phase ${anchor.node}`
    case 'prompt':
      return `the ${anchor.role} prompt of phase ${anchor.node}`
    case 'gate':
      return anchor.node === undefined ? `gate ${anchor.gate}` : `gate ${anchor.gate} on phase ${anchor.node}`
  }
}
