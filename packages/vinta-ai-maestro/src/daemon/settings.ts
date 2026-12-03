/**
 * The Settings view's half of the wire (§18.6): `.vinta-ai-workflows.yaml`,
 * read, checked and saved.
 *
 * - **The operator's token only.** The agents' token never reaches here
 *   (`AGENT_ROUTES` in `api.ts` refuses it before routing), and the
 *   coordinator's is refused below: the file decides what every later run and
 *   skill does, and neither of them is the person who decides that.
 * - **A save is validated whole and refused on a stale read.** The logic lives
 *   in `config/settings.ts`; this module turns its refusals into status codes.
 * - **Nothing from the file reaches an error body or a log.** A refusal is a
 *   code, and an invalid save's issues are paths and rules.
 */
import type { Context, Hono } from 'hono'
import {
  BOOTSTRAP_OWNED,
  BOOTSTRAP_SKILL,
  configSchema,
  prepareChange,
  readSettings,
  saveChange,
  SettingsRefusal,
  type SettingsChange,
} from '../config/settings.ts'
import { PROJECT_CONFIG_FILE } from '../config/project-config.ts'
import {
  SettingsChangeRequestSchema,
  toIssues,
  type Issue,
  type SettingsCheckResponse,
  type SettingsResponse,
  type SettingsSaveResponse,
} from './schemas.ts'

export interface SettingsRoutesOptions {
  /** The checkout whose `.vinta-ai-workflows.yaml` is edited. */
  readonly repoDir: string
  /** Whether the request carries the operator's token rather than the coordinator's. */
  readonly isOperator: (c: Context) => boolean
}

/** Each refusal's status. Anything unlisted is the server's own failure. */
const REFUSAL_STATUS: Record<string, 400 | 404 | 409 | 500> = {
  not_bootstrapped: 404,
  stale: 409,
  unparseable: 409,
  not_a_mapping: 409,
  bootstrap_owned: 400,
  invalid_path: 400,
  path_conflict: 400,
  unreadable: 500,
  write_failed: 500,
}

export function registerSettingsRoutes(app: Hono, options: SettingsRoutesOptions): void {
  const { repoDir } = options

  app.use('/api/settings', operatorOnly)
  app.use('/api/settings/*', operatorOnly)

  app.get('/api/settings', (c) => {
    try {
      const read = response()
      return read === null ? fail(c, 404, 'not_bootstrapped') : c.json(read satisfies SettingsResponse)
    } catch (error) {
      return refused(c, error)
    }
  })

  app.post('/api/settings/check', async (c) => {
    const body = await readChange(c)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    try {
      const candidate = prepareChange(repoDir, body.hash, body.change)
      return c.json({
        valid: candidate.ok,
        issues: candidate.ok ? [] : [...candidate.issues],
        bootstrapChanged: [...candidate.bootstrapChanged],
      } satisfies SettingsCheckResponse)
    } catch (error) {
      return refused(c, error)
    }
  })

  app.put('/api/settings', async (c) => {
    const body = await readChange(c)
    if ('issues' in body) return fail(c, 400, 'invalid_request', body.issues)
    try {
      const saved = saveChange(repoDir, body.hash, body.change)
      if (!saved.ok) return c.json({ error: 'invalid_settings', issues: [...saved.issues] }, 422)
      const settings = response()
      if (settings === null) return fail(c, 404, 'not_bootstrapped')
      return c.json({
        settings,
        bootstrapChanged: [...saved.bootstrapChanged],
      } satisfies SettingsSaveResponse)
    } catch (error) {
      return refused(c, error)
    }
  })

  async function operatorOnly(c: Context, next: () => Promise<void>): Promise<Response | void> {
    if (!options.isOperator(c)) return fail(c, 403, 'coordinator_forbidden')
    await next()
  }

  function response(): SettingsResponse | null {
    const read = readSettings(repoDir)
    if (!read.exists) return null
    return {
      file: PROJECT_CONFIG_FILE,
      text: read.text,
      hash: read.hash,
      parses: read.parses,
      value: read.value,
      issues: [...read.issues],
      schema: configSchema(),
      bootstrapOwned: [...BOOTSTRAP_OWNED],
      bootstrapSkill: BOOTSTRAP_SKILL,
    }
  }
}

async function readChange(
  c: Context,
): Promise<{ readonly hash: string; readonly change: SettingsChange } | { readonly issues: Issue[] }> {
  let raw: unknown
  try {
    raw = JSON.parse(await c.req.text())
  } catch {
    return { issues: [{ path: '', code: 'invalid_json', message: 'Body is not valid JSON' }] }
  }
  const parsed = SettingsChangeRequestSchema.safeParse(raw)
  if (!parsed.success) return { issues: toIssues(parsed.error) }
  const body = parsed.data
  return 'edits' in body
    ? { hash: body.hash, change: { kind: 'edits', edits: body.edits.map((edit) => ({ ...edit })) } }
    : { hash: body.hash, change: { kind: 'text', text: body.text } }
}

function refused(c: Context, error: unknown): Response {
  if (!(error instanceof SettingsRefusal)) throw error
  return fail(c, REFUSAL_STATUS[error.code] ?? 500, error.code)
}

function fail(c: Context, status: 400 | 403 | 404 | 409 | 500, error: string, issues?: Issue[]): Response {
  return c.json({ error, issues: issues ?? null }, status)
}
