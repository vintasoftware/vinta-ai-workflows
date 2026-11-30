/**
 * §21's routes: hosted `create-spec` and `plan-feature` sessions.
 *
 * The operator's alone, like the settings editor: the coordinator steers runs,
 * and a run's lanes reach none of this (`AGENT_ROUTES`). Each session's
 * interview is §20.2's own app, mounted under `/api/authoring/<id>/interview`
 * and checked against the operator's token rather than a token of its own, so
 * validation, write-once and `409` are the standalone server's to the byte.
 *
 * What a response carries is the session's own record and transcript, which
 * the person wrote or the agent wrote for them; what a refusal or a log line
 * carries is a code.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Context, Hono } from 'hono'

import { skillFile } from '../authoring/brief.ts'
import type { AuthoringHost, HostRefusal } from '../authoring/host.ts'
import { FINAL_STATUSES, SESSION_ID } from '../authoring/record.ts'
import {
  type AuthoringDetail,
  type AuthoringIndex,
  CreateSessionRequestSchema,
  HostReviewRequestSchema,
  MessageRequestSchema,
} from '../authoring/wire.ts'
import { createInterviewApp } from '../interview/server.ts'
import type { Logger } from '../log/index.ts'

export interface AuthoringRoutesOptions {
  readonly repoDir: string
  readonly host: AuthoringHost
  /** The operator's token, which each mounted interview app checks. */
  readonly token: string
  readonly isOperator: (c: Context) => boolean
  readonly logger?: Logger
}

/** What a project without the skills runs, printed instead of a session that would improvise them. */
export const BOOTSTRAP_COMMAND = 'npx vinta-ai-workflows install, then run the vinta-bootstrap-ai-tools skill'

/** Largest artifact served to the page. A spec or a plan, not a dump. */
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024

const REFUSAL_STATUS: Record<HostRefusal, 404 | 409> = {
  skill_missing: 409,
  spec_missing: 404,
  unknown_session: 404,
  session_closed: 409,
  not_waiting: 409,
  not_stoppable: 409,
  plan_missing: 404,
  review_hosted: 409,
  review_attended: 409,
}

export function registerAuthoringRoutes(app: Hono, options: AuthoringRoutesOptions): void {
  const { host, repoDir } = options
  const interviews = new Map<string, Hono>()

  app.use('/api/authoring', operatorOnly)
  app.use('/api/authoring/*', operatorOnly)

  app.get('/api/authoring', (c) => {
    const has = (skill: string): boolean => existsSync(join(repoDir, ...skillFile(skill).split('/')))
    return c.json({
      sessions: host.list(),
      plansDir: host.plansDir(),
      skills: { 'create-spec': has('create-spec'), 'plan-feature': has('plan-feature') },
      bootstrap: BOOTSTRAP_COMMAND,
      permission: host.permission,
    } satisfies AuthoringIndex)
  })

  app.post('/api/authoring', async (c) => {
    const body = await readJson(c)
    const parsed = CreateSessionRequestSchema.safeParse(body)
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const { spec, origin, ...rest } = parsed.data
    const made = host.create({
      ...rest,
      ...(spec === undefined ? {} : { spec }),
      ...(origin === undefined ? {} : { origin }),
    })
    if (!made.ok) return fail(c, REFUSAL_STATUS[made.code], made.code)
    return c.json({ session: made.value }, 201)
  })

  /** **Host an agent here** on a plan's review page (§21.4). */
  app.post('/api/authoring/reviews', async (c) => {
    const parsed = HostReviewRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const made = host.hostReview(parsed.data)
    if (!made.ok) return fail(c, REFUSAL_STATUS[made.code], made.code)
    return c.json({ session: made.value }, 201)
  })

  app.get('/api/authoring/:id', (c) => {
    const session = host.get(c.req.param('id'))
    if (session === null) return fail(c, 404, 'unknown_session')
    return c.json({ session, transcript: host.transcript(session.id) } satisfies AuthoringDetail)
  })

  app.get('/api/authoring/:id/artifact', (c) => {
    const session = host.get(c.req.param('id'))
    if (session === null) return fail(c, 404, 'unknown_session')
    const path = c.req.query('path')
    if (path === undefined || !session.artifacts.includes(path)) return fail(c, 404, 'unknown_artifact')
    const plans = join(repoDir, ...host.plansDir().split('/'))
    let real: string
    try {
      real = realpathSync(join(repoDir, ...path.split('/')))
      if (!real.startsWith(realpathSync(plans) + sep)) return fail(c, 403, 'forbidden')
      if (statSync(real).size > MAX_ARTIFACT_BYTES) return fail(c, 413, 'artifact_too_large')
    } catch {
      return fail(c, 404, 'unknown_artifact')
    }
    return c.body(readFileSync(real, 'utf8'), 200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
  })

  app.post('/api/authoring/:id/messages', async (c) => {
    const parsed = MessageRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const sent = host.message(c.req.param('id'), parsed.data.text)
    if (!sent.ok) return fail(c, REFUSAL_STATUS[sent.code], sent.code)
    return c.json({ ok: true }, 202)
  })

  app.post('/api/authoring/:id/stop', async (c) => {
    const stopped = await host.stop(c.req.param('id'))
    if (!stopped.ok) return fail(c, REFUSAL_STATUS[stopped.code], stopped.code)
    return c.json({ session: stopped.value })
  })

  app.post('/api/authoring/:id/discard', async (c) => {
    const discarded = await host.discard(c.req.param('id'))
    if (!discarded.ok) return fail(c, REFUSAL_STATUS[discarded.code], discarded.code)
    return c.json({ session: discarded.value })
  })

  app.post('/api/authoring/:id/retry', (c) => {
    const retried = host.retry(c.req.param('id'))
    if (!retried.ok) return fail(c, REFUSAL_STATUS[retried.code], retried.code)
    return c.json({ ok: true }, 202)
  })

  const interview = async (c: Context): Promise<Response> => {
    const id = c.req.param('id') ?? ''
    if (!SESSION_ID.test(id)) return fail(c, 404, 'unknown_session')
    const session = host.get(id)
    if (session === null) return fail(c, 404, 'unknown_session')
    if (c.req.method === 'POST' && FINAL_STATUSES.has(session.status)) return fail(c, 409, 'session_closed')
    let mounted = interviews.get(id)
    if (mounted === undefined) {
      mounted = createInterviewApp({
        dir: host.interviewDir(session),
        token: options.token,
        prefix: `/api/authoring/${id}/interview`,
        serveUi: false,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
        onAnswered: (round, path) => {
          host.answered(id, round, relative(repoDir, path).split(sep).join('/'))
        },
      })
      interviews.set(id, mounted)
    }
    return await mounted.fetch(c.req.raw)
  }
  app.all('/api/authoring/:id/interview', interview)
  app.all('/api/authoring/:id/interview/*', interview)

  async function operatorOnly(c: Context, next: () => Promise<void>): Promise<Response | void> {
    if (!options.isOperator(c)) return fail(c, 403, 'coordinator_forbidden')
    await next()
  }
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return JSON.parse(await c.req.text())
  } catch {
    return undefined
  }
}

function fail(c: Context, status: 400 | 403 | 404 | 409 | 413, error: string): Response {
  return c.json({ error, issues: null }, status)
}
