/**
 * The architecture page's half of the wire (§23.2).
 *
 * The same three rules as `plans-client.ts`: the daemon's zod schemas are the
 * contract in both directions, the token rides in a header, and a failure
 * carries a code, never the text that was refused.
 */
import type { z } from 'zod'
import {
  ArchitectureListResponseSchema,
  ArchitectureReviewResponseSchema,
  ArchitectureViewResponseSchema,
  ErrorResponseSchema,
  type ArchitectureListResponse,
  type ArchitectureReviewResponse,
  type ArchitectureViewResponse,
} from '../../src/daemon/schemas.ts'
import type { ArchitectureAnchor, CommentStatus } from '../../src/review/document.ts'

const TOKEN_QUERY = 'token'

/** A refusal the daemon explained, by code. */
export class ArchitectureRefused extends Error {
  readonly code: string
  constructor(code: string) {
    super(`architecture request refused: ${code}`)
    this.name = 'ArchitectureRefused'
    this.code = code
  }
}

export interface NewArchitectureComment {
  readonly anchor: ArchitectureAnchor
  readonly body: string
  readonly quote?: string
}

export interface ArchitecturesClient {
  readonly list: () => Promise<ArchitectureListResponse['architectures']>
  readonly view: (id: string) => Promise<ArchitectureViewResponse>
  readonly review: (id: string) => Promise<ArchitectureReviewResponse>
  readonly comment: (id: string, input: NewArchitectureComment) => Promise<ArchitectureReviewResponse>
  readonly reply: (id: string, commentId: string, body: string) => Promise<ArchitectureReviewResponse>
  readonly setStatus: (id: string, commentId: string, status: CommentStatus) => Promise<ArchitectureReviewResponse>
  readonly discard: (id: string, commentId: string) => Promise<ArchitectureReviewResponse>
  readonly message: (id: string, body: string, send: 'unsent' | 'none') => Promise<ArchitectureReviewResponse>
  readonly approve: (id: string) => Promise<ArchitectureReviewResponse>
}

export function createArchitecturesClient(origin: string, token: string): ArchitecturesClient {
  const base = (id: string): string => `/api/architectures/${encodeURIComponent(id)}`
  const comment = (id: string, commentId: string): string => `${base(id)}/comments/${encodeURIComponent(commentId)}`

  return {
    list: async () => (await call('GET', '/api/architectures', ArchitectureListResponseSchema)).architectures,
    view: (id) => call('GET', base(id), ArchitectureViewResponseSchema),
    review: (id) => call('GET', `${base(id)}/review`, ArchitectureReviewResponseSchema),
    comment: (id, input) =>
      call('POST', `${base(id)}/comments`, ArchitectureReviewResponseSchema, {
        anchor: input.anchor,
        body: input.body,
        ...(input.quote === undefined || input.quote === '' ? {} : { quote: input.quote }),
      }),
    reply: (id, commentId, body) =>
      call('POST', `${comment(id, commentId)}/replies`, ArchitectureReviewResponseSchema, { body }),
    setStatus: (id, commentId, status) =>
      call('PUT', `${comment(id, commentId)}/status`, ArchitectureReviewResponseSchema, { status }),
    discard: (id, commentId) => call('DELETE', comment(id, commentId), ArchitectureReviewResponseSchema),
    message: (id, body, send) => call('POST', `${base(id)}/messages`, ArchitectureReviewResponseSchema, { body, send }),
    approve: (id) => call('POST', `${base(id)}/approve`, ArchitectureReviewResponseSchema, {}),
  }

  async function call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw await refusal(response)
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

/** The page's own origin and the token the daemon put in the URL (§10). */
export function pageArchitecturesClient(): ArchitecturesClient {
  return createArchitecturesClient(location.origin, new URLSearchParams(location.search).get(TOKEN_QUERY) ?? '')
}

async function refusal(response: Response): Promise<ArchitectureRefused> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json())
    return new ArchitectureRefused(parsed.success ? parsed.data.error : `http_${response.status}`)
  } catch {
    return new ArchitectureRefused(`http_${response.status}`)
  }
}
