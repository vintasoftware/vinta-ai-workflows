/**
 * §21's routes: hosted `create-spec` and `plan-feature` sessions.
 *
 * The operator's alone, like the settings editor: the coordinator steers runs,
 * and a run's lanes reach none of this (`AGENT_ROUTES`). Each session's
 * interview is §20.2's own app, mounted under `/api/authoring/<id>/interview`
 * and checked against the operator's token rather than a token of its own, so
 * validation, write-once and `409` are the standalone server's to the byte.
 *
 * §22's prototype conversation is the one part a second client reaches: the
 * Maestro tab in prototype-lab's viewer, holding a token scoped to one
 * session's `/prototype` routes (`prototypeTokenMayReach`), from the one
 * origin `prototypeCors` answers.
 *
 * What a response carries is the session's own record and transcript, which
 * the person wrote or the agent wrote for them; what a refusal or a log line
 * carries is a code.
 */
import { bootstrapScope, bootstrapSkillFile } from '../authoring/bootstrap.ts'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { streamSSE } from 'hono/streaming'

import { skillFile } from '../authoring/brief.ts'
import type { AuthoringHost, HostRefusal } from '../authoring/host.ts'
import { FINAL_STATUSES, SESSION_ID } from '../authoring/record.ts'
import {
  type AuthoringDetail,
  type AuthoringIndex,
  CreateSessionRequestSchema,
  HostReviewRequestSchema,
  type InstallResult,
  InstallRequestSchema,
  MessageRequestSchema,
} from '../authoring/wire.ts'
import { runInstall } from '../authoring/install.ts'
import { PROTOCOL_HEADER, PROTOTYPE_PROTOCOL, PrototypeMessageRequestSchema, TAB_PACKAGE } from '../authoring/prototype-wire.ts'
import { type ShareRefusal, StageShares } from '../authoring/share.ts'
import { ShareBranchRequestSchema, ShareCommitRequestSchema, SharePullRequestSchema } from '../authoring/share-wire.ts'
import { createInterviewApp } from '../interview/server.ts'
import type { Logger } from '../log/index.ts'

export interface AuthoringRoutesOptions {
  readonly repoDir: string
  readonly host: AuthoringHost
  /** The operator's token, which each mounted interview app checks. */
  readonly token: string
  readonly isOperator: (c: Context) => boolean
  /** Whether the request came with a prototype server's scoped token (§22.4). */
  readonly isScoped?: (c: Context) => boolean
  readonly logger?: Logger
  /** How often the prototype event stream looks for a change. */
  readonly pollMs?: number
  /** §24's git sharing. Built from `host` when absent. */
  readonly shares?: StageShares
}

/** The `/prototype` routes a scoped token may reach, for its own session only (§22.4). */
const TAB_ROUTES: readonly { readonly method: string; readonly tail: string }[] = [
  { method: 'GET', tail: '' },
  { method: 'GET', tail: '/events' },
  { method: 'POST', tail: '/messages' },
  { method: 'POST', tail: '/approve' },
]

export function prototypeTokenMayReach(session: string, method: string, path: string): boolean {
  const base = `/api/authoring/${session}/prototype`
  return TAB_ROUTES.some((route) => route.method === method && path === `${base}${route.tail}`)
}

const PROTOTYPE_PATH = /^\/api\/authoring\/([^/]+)\/prototype(?:\/|$)/

/**
 * CORS for the Maestro tab, ahead of the token check because a preflight
 * carries no token. Only a session's own prototype server's origin is
 * answered, and only on that session's `/prototype` routes.
 */
export function prototypeCors(host: AuthoringHost): MiddlewareHandler {
  return async (c, next) => {
    const match = PROTOTYPE_PATH.exec(c.req.path)
    const origin = c.req.header('origin')
    const allowed = match === null || origin === undefined ? null : host.prototypeOrigin(match[1] as string)
    if (allowed === null || origin !== allowed) return await next()
    const headers: Record<string, string> = { 'access-control-allow-origin': allowed, vary: 'Origin' }
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204, {
        ...headers,
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': `authorization, content-type, ${PROTOCOL_HEADER}`,
        'access-control-max-age': '600',
      })
    }
    await next()
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value)
  }
}

/** What a project without the skills runs, printed instead of a session that would improvise them. */
export const BOOTSTRAP_COMMAND = 'npx vinta-ai-workflows install, then run the vinta-bootstrap-ai-tools skill'

/** What puts the bootstrap skills where a hosted bootstrap (§21.6) finds them. Never run for the person. */
export const BOOTSTRAP_INSTALL = 'npx vinta-ai-workflows install'

/** Largest artifact served to the page. A spec or a plan, not a dump. */
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024

const REFUSAL_STATUS: Record<HostRefusal, 404 | 409> = {
  skill_missing: 409,
  bootstrap_missing: 409,
  spec_missing: 404,
  unknown_session: 404,
  session_closed: 409,
  not_waiting: 409,
  not_stoppable: 409,
  plan_missing: 404,
  architecture_missing: 404,
  review_hosted: 409,
  review_attended: 409,
  prototype_lab_missing: 409,
  prototype_tab_missing: 409,
  prototyping_disabled: 409,
  prototype_missing: 404,
  not_prototype: 409,
  server_failed: 409,
}

/**
 * §24's refusals. A `409` is a state the person can change from the page
 * (commit first, push first, install `gh`); a `502` is git or `gh` failing on
 * the way out, with its words on the share view's `last_error`.
 */
const SHARE_STATUS: Record<ShareRefusal, 400 | 404 | 409 | 502> = {
  unknown_session: 404,
  nothing_to_share: 409,
  not_a_repo: 409,
  already_branched: 409,
  invalid_branch: 400,
  branch_exists: 409,
  base_missing: 404,
  branch_failed: 502,
  no_branch: 409,
  branch_missing: 409,
  nothing_to_commit: 409,
  paths_ignored: 409,
  git_identity_missing: 409,
  branch_moved: 409,
  commit_failed: 502,
  no_remote: 409,
  push_rejected: 409,
  push_failed: 502,
  not_pushed: 409,
  base_not_pushed: 409,
  gh_missing: 409,
  pr_failed: 502,
}

/** Between two looks at a prototype session for the event stream, and between pings. */
const POLL_MS = 1000
const PING_MS = 15_000

export function registerAuthoringRoutes(app: Hono, options: AuthoringRoutesOptions): void {
  const { host, repoDir } = options
  const interviews = new Map<string, Hono>()
  const shares =
    options.shares ??
    new StageShares({
      repoDir,
      storeRoot: host.storeRoot(),
      sessions: () => host.list(),
      plansDir: () => host.plansDir(),
      prototypesDir: () => host.prototypesDir(),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })

  app.use('/api/authoring', operatorOnly)
  app.use('/api/authoring/*', operatorOnly)

  app.get('/api/authoring', (c) => {
    const has = (skill: string): boolean => existsSync(join(repoDir, ...skillFile(skill).split('/')))
    return c.json({
      sessions: host.list(),
      plansDir: host.plansDir(),
      skills: {
        'create-spec': has('create-spec'),
        'plan-architecture': has('plan-architecture'),
        'plan-feature': has('plan-feature'),
        'build-prototype': host.hasPrototypeSkill(),
      },
      bootstrap: BOOTSTRAP_COMMAND,
      setup: {
        skill: bootstrapSkillFile(repoDir),
        install: BOOTSTRAP_INSTALL,
        installer: host.workflowsCli !== null,
        scope: [...bootstrapScope(host.plansDir())],
      },
      permission: host.permission,
      prototyping: {
        enabled: host.prototypingEnabled(),
        missing: host.prototypeSetup(),
        prototypesDir: host.prototypesDir(),
      },
    } satisfies AuthoringIndex)
  })

  /**
   * §21.6's install step, when this `ui` has the CLI: a dry run, then the
   * install the person confirmed after reading it. Refused once the skill is
   * found, so nothing is installed over a project that already has it.
   */
  app.post('/api/authoring/setup/install', async (c) => {
    const parsed = InstallRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const cli = host.workflowsCli
    if (cli === null) return fail(c, 409, 'installer_missing')
    if (bootstrapSkillFile(repoDir) !== null) return fail(c, 409, 'bootstrap_installed')
    const { tool, apply } = parsed.data
    const done = await runInstall({ cli, repoDir, tool, apply })
    options.logger?.info('authoring.setup_install', { tool, apply, ok: done.ok })
    return c.json({ ok: done.ok, applied: apply && done.ok, output: done.output } satisfies InstallResult)
  })

  app.post('/api/authoring', async (c) => {
    const body = await readJson(c)
    const parsed = CreateSessionRequestSchema.safeParse(body)
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const { spec, prototype, architecture, origin, ...rest } = parsed.data
    const made = host.create({
      ...rest,
      ...(spec === undefined ? {} : { spec }),
      ...(prototype === undefined ? {} : { prototype }),
      ...(architecture === undefined ? {} : { architecture }),
      ...(origin === undefined ? {} : { origin }),
    })
    if (!made.ok) return fail(c, REFUSAL_STATUS[made.code], made.code)
    return c.json({ session: made.value }, 201)
  })

  /** **Host an agent here** on a plan's (§21.4) or an architecture's (§23.3) review page. */
  app.post('/api/authoring/reviews', async (c) => {
    const parsed = HostReviewRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const { workflow, architecture, ...agent } = parsed.data
    const made = host.hostReview({
      ...agent,
      ...(workflow === undefined ? {} : { workflow }),
      ...(architecture === undefined ? {} : { architecture }),
    })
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

  // §24: share a stage's files through git. Each action is its own click; the
  // server never pushes or opens a PR on its own.
  const shared = (c: Context, result: Awaited<ReturnType<StageShares['view']>>): Response =>
    result.ok ? c.json(result.view) : fail(c, SHARE_STATUS[result.code], result.code)

  app.get('/api/authoring/:id/share', async (c) => shared(c, await shares.view(c.req.param('id'))))

  app.post('/api/authoring/:id/share/branch', async (c) => {
    const parsed = ShareBranchRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    return shared(c, await shares.createBranch(c.req.param('id'), parsed.data))
  })

  app.post('/api/authoring/:id/share/commit', async (c) => {
    const parsed = ShareCommitRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    return shared(c, await shares.commit(c.req.param('id'), parsed.data))
  })

  app.post('/api/authoring/:id/share/push', async (c) => shared(c, await shares.push(c.req.param('id'))))

  app.post('/api/authoring/:id/share/pull-request', async (c) => {
    const parsed = SharePullRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    return shared(c, await shares.openPr(c.req.param('id'), parsed.data))
  })

  // §22.4–22.5: the prototype conversation, the Maestro tab's and the page's.
  const tabProtocol = async (c: Context, next: () => Promise<void>): Promise<Response | void> => {
    if (options.isScoped?.(c) === true) {
      const declared = c.req.header(PROTOCOL_HEADER) ?? c.req.query('protocol')
      if (declared !== String(PROTOTYPE_PROTOCOL)) {
        return c.json({ error: 'protocol_mismatch', issues: null, protocol: PROTOTYPE_PROTOCOL, package: TAB_PACKAGE }, 409)
      }
    }
    await next()
  }
  app.use('/api/authoring/:id/prototype', tabProtocol)
  app.use('/api/authoring/:id/prototype/*', tabProtocol)

  app.get('/api/authoring/:id/prototype', (c) => {
    const view = host.prototypeView(c.req.param('id'))
    if (!view.ok) return fail(c, REFUSAL_STATUS[view.code], view.code)
    return c.json(view.value)
  })

  app.get('/api/authoring/:id/prototype/events', (c) => {
    const id = c.req.param('id')
    const first = host.prototypeView(id)
    if (!first.ok) return fail(c, REFUSAL_STATUS[first.code], first.code)
    const pollMs = options.pollMs ?? POLL_MS
    return streamSSE(c, async (stream) => {
      let last = ''
      let lastWrite = Date.now()
      while (!stream.aborted) {
        const view = host.prototypeView(id)
        if (!view.ok) break
        const state = JSON.stringify(view.value)
        if (state !== last) {
          last = state
          lastWrite = Date.now()
          await stream.writeSSE({ event: 'state', data: state })
        } else if (Date.now() - lastWrite >= PING_MS) {
          lastWrite = Date.now()
          await stream.write(': ping\n\n')
        }
        await stream.sleep(pollMs)
      }
    })
  })

  app.post('/api/authoring/:id/prototype/messages', async (c) => {
    const parsed = PrototypeMessageRequestSchema.safeParse(await readJson(c))
    if (!parsed.success) return fail(c, 400, 'invalid_request')
    const sent = host.prototypeMessage(c.req.param('id'), parsed.data)
    if (!sent.ok) return fail(c, REFUSAL_STATUS[sent.code], sent.code)
    return c.json({ entry: sent.value }, 201)
  })

  app.post('/api/authoring/:id/prototype/approve', (c) => {
    const approved = host.approvePrototype(c.req.param('id'))
    if (!approved.ok) return fail(c, REFUSAL_STATUS[approved.code], approved.code)
    return c.json({ session: approved.value })
  })

  /** **Start prototype server** (§22.3). The operator's only: a scoped token has no server to start. */
  app.post('/api/authoring/:id/prototype/server', async (c) => {
    const started = await host.startPrototypeServer(c.req.param('id'))
    if (!started.ok) return fail(c, REFUSAL_STATUS[started.code], started.code)
    return c.json(started.value)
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
    // A scoped token was held to its session's tab routes before routing.
    if (options.isScoped?.(c) === true) return await next()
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

function fail(c: Context, status: 400 | 403 | 404 | 409 | 413 | 502, error: string): Response {
  return c.json({ error, issues: null }, status)
}
