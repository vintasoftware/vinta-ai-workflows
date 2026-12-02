/**
 * What a review is about: a plan (§19) or an architecture (§23).
 *
 * The two reviews are one protocol: comments, a conversation, delivery and
 * approval, the same store, lock, presence and hosted claim. What differs is
 * listed here and nowhere else: the document the review sits beside, the
 * review's own filename and schema, the key its id is kept under, the page it
 * is read on, and the names of its per-machine state files. A plan and its
 * architecture share an id (the feature folder's name), so their state files
 * must not.
 */
import { basename } from 'node:path'
import type { z } from 'zod'
import { ARCHITECTURE_SUFFIX } from '../architecture/document.ts'
import {
  ARCHITECTURE_REVIEW_SUFFIX,
  ArchitectureReviewSchema,
  type ArchitectureReview,
  emptyArchitectureReview,
  emptyReview,
  PlanReviewSchema,
  type PlanReview,
  REVIEW_SUFFIX,
} from './document.ts'

const ID = /^[a-z0-9][a-z0-9-]*$/

export interface ReviewSubject<R extends PlanReview | ArchitectureReview> {
  readonly kind: R extends ArchitectureReview ? 'architecture' : 'plan'
  /** The reviewed document's suffix: `<id>.workflow.json`, `<id>.architecture.json`. */
  readonly documentSuffix: string
  /** The review's suffix, beside the document. */
  readonly reviewSuffix: string
  /** The key the review keeps its id under. Also the handover's. */
  readonly idKey: R extends ArchitectureReview ? 'architecture_id' : 'workflow_id'
  readonly schema: z.ZodType<R>
  empty(id: string): R
  idOf(review: R): string
  /** `.vinta-ai-maestro/reviews/<stem>.lock` and `<stem>.listener.json`. */
  stateStem(id: string): string
  /** The page, as a URL fragment. */
  fragment(id: string): string
  /** The document, in words: "plan", "architecture". */
  readonly noun: string
}

export const PLAN_SUBJECT: ReviewSubject<PlanReview> = {
  kind: 'plan',
  documentSuffix: '.workflow.json',
  reviewSuffix: REVIEW_SUFFIX,
  idKey: 'workflow_id',
  schema: PlanReviewSchema,
  empty: emptyReview,
  idOf: (review) => review.workflow_id,
  stateStem: (id) => id,
  fragment: (id) => `#/plans/${encodeURIComponent(id)}`,
  noun: 'plan',
}

export const ARCHITECTURE_SUBJECT: ReviewSubject<ArchitectureReview> = {
  kind: 'architecture',
  documentSuffix: ARCHITECTURE_SUFFIX,
  reviewSuffix: ARCHITECTURE_REVIEW_SUFFIX,
  idKey: 'architecture_id',
  schema: ArchitectureReviewSchema,
  empty: emptyArchitectureReview,
  idOf: (review) => review.architecture_id,
  stateStem: (id) => `${id}.architecture`,
  fragment: (id) => `#/architectures/${encodeURIComponent(id)}`,
  noun: 'architecture',
}

export type AnySubject = typeof PLAN_SUBJECT | typeof ARCHITECTURE_SUBJECT

/** The subject and id a reviewed document's filename names, or null. */
export function subjectOf(path: string): { readonly subject: AnySubject; readonly id: string } | null {
  const name = basename(path)
  for (const subject of [ARCHITECTURE_SUBJECT, PLAN_SUBJECT] as const) {
    if (!name.endsWith(subject.documentSuffix)) continue
    const id = name.slice(0, -subject.documentSuffix.length)
    return ID.test(id) ? { subject, id } : null
  }
  return null
}
