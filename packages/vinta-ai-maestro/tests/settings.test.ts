/**
 * The Settings routes (§18.6), driven over a real socket against a real file.
 *
 * What is under test is the file a person keeps: a form edit changes the one
 * value it names and leaves the comments, the key order and the quoting
 * around it alone; nothing is written that either validator refuses, or over
 * a read that went stale; a refusal names paths and rules and never the value
 * that broke them; and only the operator's token reaches any of it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applyEdits,
  CONFIG_SCHEMA_FILE,
  hashText,
} from '../src/config/settings.ts'
import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import {
  ErrorResponseSchema,
  SettingsCheckResponseSchema,
  SettingsResponseSchema,
  SettingsSaveResponseSchema,
} from '../src/daemon/schemas.ts'
import { openJournal } from '../src/journal/journal.ts'

const FILE = '.vinta-ai-workflows.yaml'

/** Synthetic: a bootstrapped project's file, commented the way a person would. */
const CONFIG = `# The project's AI tooling. Written by the bootstrap; tuned by hand.
schema_version: 1
vinta_ai_workflows_version: 0.10.0
project:
  name: acme
  default_branch: main
  code_host: github
  stack_summary: Django
  ai_plans_dir: ai-plans
commands:
  # ruff, not flake8: see the migration notes
  lint: 'ruff check'   # quoted on purpose
  build: mypy .
  test_unit: pytest
policies:
  pr_creation: agents-create
  ai_coauthor: allowed
  commit_style: conventional
  stage_pattern: git add <paths>
vendors: [claude]
foundation_skills:
  plan-feature: enabled
foundation_agents:
  implementer: enabled
maestro:
  gates:
    # The suite is slow; lanes share one slot.
    test:
      requires: [test-suite]
  resources:
    test-suite:
      capacity: 1
      kind: semaphore
`

/** A value that must never come back in a response body. */
const SECRET = 'SECRET-VALUE-7f3a'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  readonly daemon: Daemon
  readonly dir: string
  readonly path: string
}

async function rig(text: string | null = CONFIG): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-settings-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, FILE)
  if (text !== null) writeFileSync(path, text)
  const journal = openJournal(dir)
  const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {} })
  cleanups.push(async () => {
    await daemon.close()
    journal.close()
  })
  return { daemon, dir, path }
}

async function call(
  rig: Rig,
  method: string,
  path: string,
  body?: unknown,
  token: string = rig.daemon.token,
): Promise<{ status: number; json: unknown; raw: string }> {
  const response = await fetch(`${rig.daemon.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const raw = await response.text()
  return { status: response.status, json: raw === '' ? null : JSON.parse(raw), raw }
}

// ---------------------------------------------------------------------------

describe('the bundled schema', () => {
  it('is the repo root’s, byte for byte', () => {
    const bundled = readFileSync(join(import.meta.dirname, '..', 'src', 'config', CONFIG_SCHEMA_FILE), 'utf8')
    const root = readFileSync(join(import.meta.dirname, '..', '..', '..', 'schemas', CONFIG_SCHEMA_FILE), 'utf8')
    // On failure: `cp schemas/${CONFIG_SCHEMA_FILE} packages/vinta-ai-maestro/src/config/` from the repo root.
    expect(bundled, `src/config/${CONFIG_SCHEMA_FILE} drifted from schemas/${CONFIG_SCHEMA_FILE}`).toBe(root)
  })
})

describe('applyEdits', () => {
  it('changes the value it names and keeps comments, key order and quoting', () => {
    const next = applyEdits(CONFIG, [{ op: 'set', path: ['commands', 'lint'], value: 'ruff check .' }])
    expect(next).toContain("lint: 'ruff check .'")
    expect(next).toContain('# quoted on purpose')
    expect(next).toContain('# ruff, not flake8: see the migration notes')
    expect(next).toContain("# The project's AI tooling.")
    expect(next).toContain('# The suite is slow; lanes share one slot.')
    // Only that line changed.
    const before = CONFIG.split('\n')
    const after = next.split('\n')
    expect(after).toHaveLength(before.length)
    expect(after.filter((line, index) => line !== before[index])).toEqual([
      "  lint: 'ruff check .' # quoted on purpose",
    ])
  })

  it('creates missing parents and drops a parent a delete left empty', () => {
    const added = applyEdits(CONFIG, [
      { op: 'set', path: ['maestro', 'gates', 'lint', 'cmd'], value: 'ruff check' },
      { op: 'set', path: ['maestro', 'defaults', 'gates'], value: ['lint', 'test'] },
    ])
    expect(added).toMatch(/ {4}lint:\n {6}cmd: ruff check/)
    expect(added).toMatch(/ {2}defaults:\n {4}gates:\n {6}- lint\n {6}- test/)
    const removed = applyEdits(added, [{ op: 'delete', path: ['maestro', 'gates', 'lint', 'cmd'] }])
    expect(removed).not.toMatch(/ {4}lint:/)
    expect(removed).toContain('    test:\n      requires: [test-suite]')
  })

  it('refuses the bootstrap’s fields and prototype keys', () => {
    expect(() => applyEdits(CONFIG, [{ op: 'set', path: ['vendors'], value: ['codex'] }])).toThrow(
      /bootstrap_owned/,
    )
    expect(() =>
      applyEdits(CONFIG, [{ op: 'set', path: ['commands', '__proto__', 'x'], value: 'y' }]),
    ).toThrow(/invalid_path/)
  })
})

describe('GET /api/settings', () => {
  it('returns the text, the parsed value, its hash and the schema', async () => {
    const r = await rig()
    const { status, json } = await call(r, 'GET', '/api/settings')
    expect(status).toBe(200)
    const body = SettingsResponseSchema.parse(json)
    expect(body.text).toBe(CONFIG)
    expect(body.hash).toBe(hashText(CONFIG))
    expect(body.parses).toBe(true)
    expect((body.value as { commands: { lint: string } }).commands.lint).toBe('ruff check')
    expect(body.issues).toEqual([])
    expect(body.schema['$id']).toMatch(/vinta-ai-workflows-config\.v1\.schema\.json$/)
    expect(body.bootstrapOwned).toContain('foundation_skills')
    expect(body.bootstrapSkill).toBe('vinta-update-project-skills')
  })

  it('says the project is not bootstrapped, and writes nothing', async () => {
    const r = await rig(null)
    const read = await call(r, 'GET', '/api/settings')
    expect(read.status).toBe(404)
    expect(ErrorResponseSchema.parse(read.json).error).toBe('not_bootstrapped')
    const save = await call(r, 'PUT', '/api/settings', { hash: hashText(''), text: CONFIG })
    expect(save.status).toBe(404)
    expect(existsSync(r.path)).toBe(false)
  })

  it('reads a file that does not parse without quoting it', async () => {
    const broken = `${CONFIG}\ncommands: [${SECRET}\n`
    const r = await rig(broken)
    const body = SettingsResponseSchema.parse((await call(r, 'GET', '/api/settings')).json)
    expect(body.parses).toBe(false)
    expect(body.value).toBeNull()
    expect(body.issues.map((issue) => issue.code)).toEqual(['yaml:parse'])
    expect(JSON.stringify(body.issues)).not.toContain(SECRET)
  })
})

describe('PUT /api/settings', () => {
  it('writes the form’s edits into the file it read, comments intact', async () => {
    const r = await rig()
    const { status, json } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      edits: [
        { op: 'set', path: ['commands', 'lint'], value: 'ruff check .' },
        { op: 'set', path: ['maestro', 'resources', 'test-suite', 'capacity'], value: 2 },
      ],
    })
    expect(status).toBe(200)
    const body = SettingsSaveResponseSchema.parse(json)
    const written = readFileSync(r.path, 'utf8')
    expect(body.settings.text).toBe(written)
    expect(body.settings.hash).toBe(hashText(written))
    expect(body.bootstrapChanged).toEqual([])
    expect(written).toContain("lint: 'ruff check .' # quoted on purpose")
    expect(written).toContain('capacity: 2')
    expect(written).toContain('# The suite is slow; lanes share one slot.')
  })

  it('refuses a stale read with 409 and leaves the file as the other writer left it', async () => {
    const r = await rig()
    const elsewhere = CONFIG.replace('build: mypy .', 'build: mypy --strict .')
    writeFileSync(r.path, elsewhere)
    const { status, json } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      edits: [{ op: 'set', path: ['commands', 'lint'], value: 'ruff' }],
    })
    expect(status).toBe(409)
    expect(ErrorResponseSchema.parse(json).error).toBe('stale')
    expect(readFileSync(r.path, 'utf8')).toBe(elsewhere)
  })

  it('refuses what the schema refuses, by path and rule, without the value', async () => {
    const r = await rig()
    const { status, json, raw } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      edits: [{ op: 'set', path: ['policies', 'pr_creation'], value: SECRET }],
    })
    expect(status).toBe(422)
    const body = ErrorResponseSchema.parse(json)
    expect(body.error).toBe('invalid_settings')
    expect(body.issues).toContainEqual(
      expect.objectContaining({ path: 'policies.pr_creation', code: 'schema:enum' }),
    )
    expect(raw).not.toContain(SECRET)
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })

  it('refuses what only maestro’s own load refuses, without the value', async () => {
    const r = await rig()
    // The schema leaves `maestro.project` open; the load a run does types it.
    const { status, json, raw } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      edits: [{ op: 'set', path: ['maestro', 'project', 'migrate_cmd'], value: [SECRET] }],
    })
    expect(status).toBe(422)
    const issues = ErrorResponseSchema.parse(json).issues ?? []
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'maestro.project.migrate_cmd', code: 'config:invalid_type' }),
    )
    expect(issues.every((issue) => issue.code.startsWith('config:'))).toBe(true)
    expect(raw).not.toContain(SECRET)
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })

  it('refuses a form edit to a field the bootstrap owns', async () => {
    const r = await rig()
    const { status, json } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      edits: [{ op: 'set', path: ['foundation_skills', 'plan-feature'], value: 'disabled' }],
    })
    expect(status).toBe(400)
    expect(ErrorResponseSchema.parse(json).error).toBe('bootstrap_owned')
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })

  it('saves the YAML tab’s text, naming the bootstrap fields it changed', async () => {
    const r = await rig()
    const text = CONFIG.replace('vendors: [claude]', 'vendors: [claude, codex]')
    const { status, json } = await call(r, 'PUT', '/api/settings', { hash: hashText(CONFIG), text })
    expect(status).toBe(200)
    expect(SettingsSaveResponseSchema.parse(json).bootstrapChanged).toEqual(['vendors'])
    expect(readFileSync(r.path, 'utf8')).toBe(text)
  })

  it('never rewrites an unparseable file from the form, but takes the YAML tab’s fix', async () => {
    const broken = 'schema_version: 1\ncommands: [\n'
    const r = await rig(broken)
    const form = await call(r, 'PUT', '/api/settings', {
      hash: hashText(broken),
      edits: [{ op: 'set', path: ['commands', 'lint'], value: 'ruff' }],
    })
    expect(form.status).toBe(409)
    expect(ErrorResponseSchema.parse(form.json).error).toBe('unparseable')
    expect(readFileSync(r.path, 'utf8')).toBe(broken)

    const fixed = await call(r, 'PUT', '/api/settings', { hash: hashText(broken), text: CONFIG })
    expect(fixed.status).toBe(200)
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })

  it('refuses YAML-tab text that does not parse, and keeps the file', async () => {
    const r = await rig()
    const { status, json, raw } = await call(r, 'PUT', '/api/settings', {
      hash: hashText(CONFIG),
      text: `commands: [${SECRET}\n`,
    })
    expect(status).toBe(422)
    expect(ErrorResponseSchema.parse(json).issues?.map((issue) => issue.code)).toEqual(['yaml:parse'])
    expect(raw).not.toContain(SECRET)
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })
})

describe('POST /api/settings/check', () => {
  it('validates the same way without writing', async () => {
    const r = await rig()
    const bad = await call(r, 'POST', '/api/settings/check', {
      hash: hashText(CONFIG),
      text: CONFIG.replace('code_host: github', `code_host: ${SECRET}`),
    })
    expect(bad.status).toBe(200)
    const body = SettingsCheckResponseSchema.parse(bad.json)
    expect(body.valid).toBe(false)
    expect(body.issues).toContainEqual(expect.objectContaining({ path: 'project.code_host', code: 'schema:enum' }))
    expect(bad.raw).not.toContain(SECRET)

    const good = await call(r, 'POST', '/api/settings/check', {
      hash: hashText(CONFIG),
      text: CONFIG.replace('stacks', 'stacks').replace('vendors: [claude]', 'vendors: [codex]'),
    })
    expect(SettingsCheckResponseSchema.parse(good.json)).toEqual({
      valid: true,
      issues: [],
      bootstrapChanged: ['vendors'],
    })
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })
})

describe('tokens', () => {
  it('answers the agents’ token 403 on every settings route', async () => {
    const r = await rig()
    const token = r.daemon.agentToken
    const change = { hash: hashText(CONFIG), text: CONFIG }
    for (const [method, path, body] of [
      ['GET', '/api/settings', undefined],
      ['PUT', '/api/settings', change],
      ['POST', '/api/settings/check', change],
    ] as const) {
      const { status, json } = await call(r, method, path, body, token)
      expect(status, `${method} ${path}`).toBe(403)
      expect(ErrorResponseSchema.parse(json).error).toBe('agent_forbidden')
    }
  })

  it('answers the coordinator’s token 403 too: the file is the operator’s', async () => {
    const r = await rig()
    const read = await call(r, 'GET', '/api/settings', undefined, r.daemon.coordinatorToken)
    expect(read.status).toBe(403)
    expect(ErrorResponseSchema.parse(read.json).error).toBe('coordinator_forbidden')
    const save = await call(
      r,
      'PUT',
      '/api/settings',
      { hash: hashText(CONFIG), text: CONFIG.replace('build: mypy .', 'build: true') },
      r.daemon.coordinatorToken,
    )
    expect(save.status).toBe(403)
    expect(readFileSync(r.path, 'utf8')).toBe(CONFIG)
  })

  it('answers no token 401', async () => {
    const r = await rig()
    expect((await call(r, 'GET', '/api/settings', undefined, 'nope')).status).toBe(401)
  })
})
