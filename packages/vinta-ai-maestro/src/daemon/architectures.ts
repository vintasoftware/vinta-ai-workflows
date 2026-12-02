/**
 * The architecture review page's half of the wire (§23.2): a feature's
 * `.architecture.json`, the review beside it, and the same comments,
 * conversation and approval §19's plan page has.
 *
 * The rules are `plans.ts`'s. Ids are kebab-case and only ever looked up in
 * the listing `listArchitectures` built from `readdir`, so a request cannot
 * name a path. Nothing a person wrote reaches a log or an error body. The
 * browser writes only as the person; the agent writes through `review reply`.
 */
import type { Context, Hono } from 'hono'
import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import { listArchitectures, readArchitectureFile } from '../architecture/index.ts'
import {
  addComment,
  addReply,
  approve,
  ARCHITECTURE_SUBJECT,
  createReviewStore,
  deleteDraft,
  postMessage,
  repoRelative,
  ReviewRefusal,
  setCommentStatus,
  unsentThreads,
  type ArchitectureReview,
  type ReviewStore,
} from '../review/index.ts'
import {
  ArchitectureCommentRequestSchema,
  ChatRequestSchema,
  CommentStatusRequestSchema,
  NoArgsRequestSchema,
  ReplyRequestSchema,
  type ArchitectureListResponse,
  type ArchitectureReviewResponse,
  type ArchitectureViewResponse,
} from './schemas.ts'
import { fail, readJson } from './plans.ts'

export interface ArchitectureRoutesOptions {
  readonly repoDir: string
  /** `<repo>/.vinta-ai-maestro`. */
  readonly stateRoot: string
  /** Absolute: the project's plans directory. */
  readonly plansDir: string
  /** A person's message or approval was saved, for the hosted reviewer. */
  readonly onSent?: (architectureId: string) => void
}

const HUMAN = { kind: 'human' } as const

export function registerArchitectureRoutes(app: Hono, options: ArchitectureRoutesOptions): void {
  const { repoDir, plansDir } = options

  /** The file for the id in the path, if the listing has it. */
  function locate(c: Context): { readonly id: string; readonly path: string } | null {
    const id = c.req.param('id') ?? ''
    const path = listArchitectures(plansDir).get(id)
    return path === undefined ? null : { id, path }
  }

  function storeFor(id: string, path: string): ReviewStore<ArchitectureReview> {
    return createReviewStore({ dir: dirname(path), stateRoot: options.stateRoot, id, subject: ARCHITECTURE_SUBJECT })
  }

  /** The JSON's and the Markdown's mtimes and sizes: the page re-reads the view when it moves. */
  function stampOf(path: string): string {
    const file = readArchitectureFile(path)
    const parts = [path, ...(file.ok ? [file.markdownPath] : [])].map((part) => {
      try {
        const info = statSync(part)
        return `${info.mtimeMs}:${info.size}`
      } catch {
        return 'none'
      }
    })
    return parts.join('|')
  }

  app.get('/api/architectures', (c) => {
    const architectures: ArchitectureListResponse['architectures'] = []
    for (const [id, path] of [...listArchitectures(plansDir)].sort(([a], [b]) => a.localeCompare(b))) {
      const file = readArchitectureFile(path)
      const read = storeFor(id, path).read()
      const review = read.ok ? read.review : null
      architectures.push({
        id,
        title: file.ok ? file.architecture.title : null,
        path: repoRelative(repoDir, path),
        documentStatus: file.ok ? file.architecture.status : null,
        valid: file.ok && file.issues.length === 0,
        status: review?.status ?? 'open',
        openComments: review?.comments.filter((comment) => comment.status === 'open').length ?? 0,
        unsentComments: review === null ? 0 : unsentThreads(review).length,
      })
    }
    return c.json({ architectures } satisfies ArchitectureListResponse)
  })

  app.get('/api/architectures/:id', (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const file = readArchitectureFile(found.path)
    return c.json({
      id: found.id,
      stamp: stampOf(found.path),
      path: repoRelative(repoDir, found.path),
      architecture: file.ok ? file.architecture : null,
      valid: file.ok && file.issues.length === 0,
      issues: [...file.issues],
      markdownPath: file.ok ? repoRelative(repoDir, file.markdownPath) : null,
      fresh: file.ok && file.fresh,
    } satisfies ArchitectureViewResponse)
  })

  app.get('/api/architectures/:id/review', (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const store = storeFor(found.id, found.path)
    const read = store.read()
    if (!read.ok) return fail(c, 409, 'invalid_review')
    return c.json(reviewResponse(found.id, found.path, store, read.review))
  })

  app.post('/api/architectures/:id/comments', async (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const body = await readJson(c, ArchitectureCommentRequestSchema)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    const { anchor, body: text, quote } = body.value
    return change(c, found, (review, now) =>
      addComment(review, { anchor, body: text, author: HUMAN, ...(quote === undefined ? {} : { quote }) }, now),
    )
  })

  app.post('/api/architectures/:id/comments/:commentId/replies', async (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const body = await readJson(c, ReplyRequestSchema)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    const commentId = c.req.param('commentId') ?? ''
    return change(c, found, (review, now) => addReply(review, commentId, { body: body.value.body, author: HUMAN }, now))
  })

  app.put('/api/architectures/:id/comments/:commentId/status', async (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const body = await readJson(c, CommentStatusRequestSchema)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    const commentId = c.req.param('commentId') ?? ''
    return change(c, found, (review, now) => setCommentStatus(review, commentId, body.value.status, now))
  })

  app.delete('/api/architectures/:id/comments/:commentId', (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const commentId = c.req.param('commentId') ?? ''
    return change(c, found, (review) => deleteDraft(review, commentId))
  })

  app.post('/api/architectures/:id/messages', async (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const body = await readJson(c, ChatRequestSchema)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    return sent(
      found.id,
      change(c, found, (review, now) =>
        postMessage(review, { body: body.value.body, author: HUMAN, send: body.value.send }, now),
      ),
    )
  })

  app.post('/api/architectures/:id/approve', async (c) => {
    const found = locate(c)
    if (found === null) return fail(c, 404, 'unknown_architecture')
    const body = await readJson(c, NoArgsRequestSchema)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    return sent(found.id, change(c, found, (review, now) => approve(review, HUMAN, now)))
  })

  function sent(id: string, response: Response): Response {
    if (response.ok) options.onSent?.(id)
    return response
  }

  function change(
    c: Context,
    found: { readonly id: string; readonly path: string },
    mutate: (review: ArchitectureReview, now: string) => ArchitectureReview,
  ): Response {
    const store = storeFor(found.id, found.path)
    let written: ArchitectureReview
    try {
      written = store.update((review) => mutate(review, new Date().toISOString()))
    } catch (error) {
      if (!(error instanceof ReviewRefusal)) throw error
      return fail(c, error.code === 'unknown_comment' ? 404 : 409, error.code)
    }
    return c.json(reviewResponse(found.id, found.path, store, written))
  }

  function reviewResponse(
    id: string,
    path: string,
    store: ReviewStore<ArchitectureReview>,
    review: ArchitectureReview,
  ): ArchitectureReviewResponse {
    return { id, stamp: stampOf(path), path: repoRelative(repoDir, store.path), review, presence: store.presence() }
  }
}
