/**
 * The New feature view's half of the wire (§21): hosted `create-spec` and
 * `plan-feature` sessions.
 *
 * Its own client for the reason `settings-client.ts` is: a session is neither
 * a run nor a plan. The token rides in a header, the daemon's zod schemas are
 * the contract both ways, and a refusal carries a code. Each session's
 * interview is §20's own client pointed at the session's mount.
 */
import { z } from 'zod'
import {
  AuthoringDetailSchema,
  AuthoringIndexSchema,
  InstallResultSchema,
  SessionResponseSchema,
  type AuthoringDetail,
  type AuthoringIndex,
  type AuthoringRecord,
  type CreateSessionRequest,
  type HostReviewRequest,
  type InstallRequest,
  type InstallResult,
} from '../../src/authoring/wire.ts'
import { PrototypeViewSchema, type PrototypeView } from '../../src/authoring/prototype-wire.ts'
import {
  ShareViewSchema,
  type ShareBranchRequest,
  type ShareCommitRequest,
  type SharePullRequest,
  type ShareView,
} from '../../src/authoring/share-wire.ts'
import { ErrorResponseSchema } from '../../src/daemon/schemas.ts'
import { createInterviewClient, type InterviewClient } from './interview-client.ts'
import { currentToken } from './token.ts'

const API = '/api/authoring'

/** A refusal the daemon explained: `skill_missing`, `session_closed`, `not_waiting`… */
export class AuthoringRefused extends Error {
  readonly code: string
  constructor(code: string) {
    super(`authoring request refused: ${code}`)
    this.name = 'AuthoringRefused'
    this.code = code
  }
}

export interface AuthoringClient {
  readonly index: () => Promise<AuthoringIndex>
  readonly create: (request: CreateSessionRequest) => Promise<AuthoringRecord>
  /** §21.6's install step, when the `ui` has the CLI: the dry run, or the confirmed install. */
  readonly install: (request: InstallRequest) => Promise<InstallResult>
  /** **Host an agent here** on a plan's review page (§21.4). */
  readonly hostReview: (request: HostReviewRequest) => Promise<AuthoringRecord>
  readonly detail: (id: string) => Promise<AuthoringDetail>
  /** An artifact the session's checked `DONE` listed, as text. */
  readonly artifact: (id: string, path: string) => Promise<string>
  readonly message: (id: string, text: string) => Promise<void>
  readonly stop: (id: string) => Promise<AuthoringRecord>
  readonly discard: (id: string) => Promise<AuthoringRecord>
  readonly retry: (id: string) => Promise<void>
  readonly interview: (id: string) => InterviewClient
  /** §22: a prototype session's conversation and server. */
  readonly prototype: (id: string) => Promise<PrototypeView>
  readonly approvePrototype: (id: string) => Promise<void>
  /** **Start prototype server** after a `ui` restart; answers the viewer's address. */
  readonly startPrototypeServer: (id: string) => Promise<string>
  /** §24: the stage's git share, and its four steps. Each answers the view after. */
  readonly share: (id: string) => Promise<ShareView>
  readonly shareBranch: (id: string, request: ShareBranchRequest) => Promise<ShareView>
  readonly shareCommit: (id: string, request: ShareCommitRequest) => Promise<ShareView>
  readonly sharePush: (id: string) => Promise<ShareView>
  readonly sharePullRequest: (id: string, request: SharePullRequest) => Promise<ShareView>
}

const ServerStartedSchema = z.strictObject({ url: z.string() })

export function createAuthoringClient(origin: string, token: string): AuthoringClient {
  const session = (id: string): string => `${API}/${encodeURIComponent(id)}`
  return {
    index: () => call('GET', API, AuthoringIndexSchema),
    create: async (request) => (await call('POST', API, SessionResponseSchema, request)).session,
    install: (request) => call('POST', `${API}/setup/install`, InstallResultSchema, request),
    hostReview: async (request) => (await call('POST', `${API}/reviews`, SessionResponseSchema, request)).session,
    detail: (id) => call('GET', session(id), AuthoringDetailSchema),
    artifact: async (id, path) => {
      const response = await fetch(`${origin}${session(id)}/artifact?path=${encodeURIComponent(path)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      if (!response.ok) throw await refusal(response)
      return await response.text()
    },
    message: async (id, text) => {
      await call('POST', `${session(id)}/messages`, null, { text })
    },
    stop: async (id) => (await call('POST', `${session(id)}/stop`, SessionResponseSchema)).session,
    discard: async (id) => (await call('POST', `${session(id)}/discard`, SessionResponseSchema)).session,
    retry: async (id) => {
      await call('POST', `${session(id)}/retry`, null)
    },
    interview: (id) => createInterviewClient(origin, token, `${session(id)}/interview`),
    prototype: (id) => call('GET', `${session(id)}/prototype`, PrototypeViewSchema),
    approvePrototype: async (id) => {
      await call('POST', `${session(id)}/prototype/approve`, null)
    },
    startPrototypeServer: async (id) => (await call('POST', `${session(id)}/prototype/server`, ServerStartedSchema)).url,
    share: (id) => call('GET', `${session(id)}/share`, ShareViewSchema),
    shareBranch: (id, request) => call('POST', `${session(id)}/share/branch`, ShareViewSchema, request),
    shareCommit: (id, request) => call('POST', `${session(id)}/share/commit`, ShareViewSchema, request),
    sharePush: (id) => call('POST', `${session(id)}/share/push`, ShareViewSchema, {}),
    sharePullRequest: (id, request) => call('POST', `${session(id)}/share/pull-request`, ShareViewSchema, request),
  }

  async function call<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<T> {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw await refusal(response)
    if (schema === null) return undefined as T
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

/** The page's own origin and the token the daemon put in the URL (§10). */
export function pageAuthoringClient(): AuthoringClient {
  return createAuthoringClient(location.origin, currentToken())
}

async function refusal(response: Response): Promise<AuthoringRefused> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json())
    return new AuthoringRefused(parsed.success ? parsed.data.error : `http_${response.status}`)
  } catch {
    return new AuthoringRefused(`http_${response.status}`)
  }
}
