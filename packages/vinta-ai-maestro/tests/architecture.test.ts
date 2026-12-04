/**
 * A feature's architecture (§23): the document and its checks, the Markdown
 * maestro renders from it, the files on disk, the `architecture` command, the
 * plan's coverage of it, its review (the plan review's protocol on a second
 * subject) and the daemon's architecture routes.
 *
 * The document is the committed schema fixture, so the example the schema
 * ships with is the one these tests prove valid.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  architectureIdOf,
  checkArchitecture,
  componentsToBuild,
  listArchitectures,
  markdownNameFor,
  readArchitecture,
  readArchitectureFile,
  renderArchitecture,
  serializeArchitectureSchema,
  type Architecture,
} from '../src/architecture/index.ts'
import { architectureCoverage } from '../src/authoring/claims.ts'
import { architectureCommand } from '../src/cli/architecture.ts'
import type { Io } from '../src/cli/io.ts'
import { reviewCommand } from '../src/cli/review.ts'
import {
  ArchitectureListResponseSchema,
  ArchitectureReviewResponseSchema,
  ArchitectureViewResponseSchema,
  startDaemon,
  type Daemon,
} from '../src/daemon/index.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import {
  addComment,
  ARCHITECTURE_SUBJECT,
  createReviewStore,
  describeAnchor,
  emptyArchitectureReview,
  handover,
  PLAN_SUBJECT,
  postMessage,
  storeForDocument,
  subjectOf,
} from '../src/review/index.ts'
import { serializeArchitectureReviewSchema } from '../src/review/schema.ts'

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..')
const EXAMPLE = join(REPO_ROOT, 'tests', 'schema-fixtures', 'architecture.v1', 'valid', 'order-tags.json')
const ID = '2026-12-01-order-tags'
const DIR = `ai-plans/${ID}`
const FILE = `${DIR}/${ID}.architecture.json`
const HUMAN = { kind: 'human' } as const
const T0 = '2026-12-01T10:00:00.000Z'

function example(): Architecture {
  const read = readArchitecture(JSON.parse(readFileSync(EXAMPLE, 'utf8')))
  if (!read.ok) throw new Error('the committed example does not parse')
  return read.architecture
}

function edited(change: (doc: Record<string, any>) => void): Architecture {
  const doc = JSON.parse(readFileSync(EXAMPLE, 'utf8')) as Record<string, any>
  change(doc)
  const read = readArchitecture(doc)
  if (!read.ok) throw new Error(`the edited example does not parse: ${JSON.stringify(read.issues)}`)
  return read.architecture
}

/** A checkout holding the example architecture in its feature folder, and the spec it names. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-architecture-'))
  mkdirSync(join(dir, DIR), { recursive: true })
  mkdirSync(join(dir, 'prototypes', 'order-tags'), { recursive: true })
  cpSync(EXAMPLE, join(dir, FILE))
  writeFileSync(join(dir, DIR, '2026-12-01-ORDER_TAGS_SPEC.md'), '# Order tags\n', 'utf8')
  return dir
}

function recordingIo(): Io & { readonly outs: string[]; readonly errs: string[] } {
  const outs: string[] = []
  const errs: string[] = []
  return { outs, errs, out: (line) => outs.push(line), err: (line) => errs.push(line), confirm: async () => false }
}

describe('the architecture document', () => {
  it('keeps both committed JSON Schemas in step with the zod source', () => {
    expect(readFileSync(join(REPO_ROOT, 'schemas', 'architecture.v1.schema.json'), 'utf8')).toBe(serializeArchitectureSchema())
    expect(readFileSync(join(REPO_ROOT, 'schemas', 'architecture-review.v1.schema.json'), 'utf8')).toBe(
      serializeArchitectureReviewSchema(),
    )
  })

  it('accepts the committed example with nothing to report', () => {
    expect(checkArchitecture(example())).toEqual([])
  })

  it('reports by path, never with the text', () => {
    const read = readArchitecture({ ...JSON.parse(readFileSync(EXAMPLE, 'utf8')), components: [] })
    expect(read.ok).toBe(false)
    expect(read.issues.map((issue) => issue.path)).toEqual(['/components'])
  })

  it('finds what the schema cannot say', () => {
    const issues = checkArchitecture(
      edited((doc) => {
        doc.flows[0].id = 'tag-model'
        doc.flows[0].diagram = 'erd'
        doc.components[1].depends_on = ['nowhere']
        doc.decisions[0].options[1].chosen = true
        doc.risks[0].components = ['ghost']
        doc.build_order[2].component = 'missing'
        delete doc.inputs.prototype
      }),
    )
    expect(issues.map((issue) => issue.path)).toEqual([
      '/flows/0/id',
      '/components/1/depends_on/0',
      '/flows/0/diagram',
      '/decisions/0/options',
      '/risks/0/components/0',
      // F1 was renamed, so the trace that named it now points nowhere.
      '/traceability/0/addressed_by/0',
      '/build_order/2/component',
      '/traceability',
    ])
    for (const issue of issues) expect(issue.message).not.toContain('Order page')
  })

  it('asks the plan to build everything the feature adds, changes or removes', () => {
    expect(componentsToBuild(example())).toEqual(['tag-model', 'orders-api', 'order-page'])
  })

  it('names the Markdown the way the spec and plan are named', () => {
    expect(markdownNameFor(ID)).toBe('2026-12-01-ORDER_TAGS_ARCHITECTURE.md')
    expect(markdownNameFor('order-tags')).toBe('ORDER_TAGS_ARCHITECTURE.md')
  })
})

describe('the rendered Markdown', () => {
  it('is the same every time, and carries every diagram as Mermaid', () => {
    const doc = example()
    const markdown = renderArchitecture(doc)
    expect(renderArchitecture(example())).toBe(markdown)
    expect(markdown.match(/```mermaid/g)?.length).toBe(doc.diagrams.length)
    for (const heading of ['Context', 'Components', 'Key flows', 'Data model', 'Decisions', 'Risks', 'Build order']) {
      expect(markdown).toMatch(new RegExp(`^## ${heading}$`, 'm'))
    }
    expect(markdown).toContain('AD1')
    expect(markdown).toContain('A new tagging service')
  })
})

describe('the files on disk', () => {
  it('reads an architecture and says whether its Markdown is up to date', () => {
    const dir = repo()
    const path = join(dir, FILE)
    const before = readArchitectureFile(path)
    if (!before.ok) throw new Error('expected the example to read')
    expect(before.issues).toEqual([])
    expect(before.fresh).toBe(false)
    expect(before.markdownPath).toBe(join(dir, DIR, '2026-12-01-ORDER_TAGS_ARCHITECTURE.md'))
    writeFileSync(before.markdownPath, before.rendered, 'utf8')
    const after = readArchitectureFile(path)
    expect(after.ok && after.fresh).toBe(true)
  })

  it('says why it could not read one', () => {
    const dir = repo()
    expect(readArchitectureFile(join(dir, DIR, 'architecture.json'))).toMatchObject({ ok: false, reason: 'misnamed' })
    expect(readArchitectureFile(join(dir, DIR, 'nope.architecture.json'))).toMatchObject({ ok: false, reason: 'missing' })
    writeFileSync(join(dir, DIR, 'broken.architecture.json'), '{', 'utf8')
    expect(readArchitectureFile(join(dir, DIR, 'broken.architecture.json'))).toMatchObject({ ok: false, reason: 'invalid_json' })
    writeFileSync(join(dir, DIR, 'empty.architecture.json'), '{}', 'utf8')
    expect(readArchitectureFile(join(dir, DIR, 'empty.architecture.json'))).toMatchObject({ ok: false, reason: 'invalid' })
    cpSync(join(dir, FILE), join(dir, DIR, 'other.architecture.json'))
    const renamed = readArchitectureFile(join(dir, DIR, 'other.architecture.json'))
    expect(renamed.ok && renamed.issues[0]?.path).toBe('/id')
  })

  it('lists architectures in feature folders and flat, preferring the id’s own folder', () => {
    const dir = repo()
    const plans = join(dir, 'ai-plans')
    cpSync(join(dir, FILE), join(plans, `${ID}.architecture.json`))
    mkdirSync(join(plans, 'elsewhere'))
    cpSync(join(dir, FILE), join(plans, 'elsewhere', `${ID}.architecture.json`))
    cpSync(join(dir, FILE), join(plans, 'legacy.architecture.json'))
    const found = listArchitectures(plans)
    expect([...found.keys()].sort()).toEqual([ID, 'legacy'])
    expect(found.get(ID)).toBe(join(dir, FILE))
    expect(architectureIdOf('x/Bad_Name.architecture.json')).toBeNull()
  })
})

describe('vinta-ai-maestro architecture', () => {
  it('validates, renders, and then calls the Markdown fresh', async () => {
    const dir = repo()
    const path = join(dir, FILE)
    const io = recordingIo()
    expect(await architectureCommand(['validate', path, '--json'], io)).toBe(0)
    expect(JSON.parse(io.outs[0] ?? '{}')).toEqual({ valid: true, fresh: false, issues: [] })

    const rendered = recordingIo()
    expect(await architectureCommand(['render', path], rendered)).toBe(0)
    expect(rendered.outs).toEqual([join(dir, DIR, '2026-12-01-ORDER_TAGS_ARCHITECTURE.md')])

    const again = recordingIo()
    expect(await architectureCommand(['validate', path, '--json'], again)).toBe(0)
    expect(JSON.parse(again.outs[0] ?? '{}')).toMatchObject({ valid: true, fresh: true })
  })

  it('fails an invalid document by path, and refuses a bad command line', async () => {
    const dir = repo()
    const path = join(dir, FILE)
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    doc.build_order[0].component = 'missing'
    writeFileSync(path, JSON.stringify(doc), 'utf8')
    const io = recordingIo()
    expect(await architectureCommand(['validate', path], io)).toBe(1)
    expect(io.errs).toEqual([`${path}: /build_order/0/component: no component "missing"`])
    expect(await architectureCommand(['validate'], recordingIo())).toBe(2)
    expect(await architectureCommand(['render', path, '--json'], recordingIo())).toBe(2)
    expect(await architectureCommand(['nope'], recordingIo())).toBe(2)
  })

  it('prints the schema it validates against', async () => {
    const io = recordingIo()
    expect(await architectureCommand(['schema'], io)).toBe(0)
    expect(`${io.outs[0]}\n`).toBe(serializeArchitectureSchema())
  })
})

describe('the plan’s coverage of the architecture', () => {
  const plan = (lines: string): string => `# Plan\n\n### Phase 1\n\n${lines}\n`

  it('passes a plan whose phases name every component the feature builds', () => {
    const text = plan(
      [
        '**Architecture**: `tag-model`, `tag` (AD1)',
        '',
        '### Phase 2',
        '',
        '**Architecture**: `orders-api`, `AD2`, `F1`',
        '',
        '- **Architecture**: `order-page`, `R1`, `seq-tag`',
      ].join('\n'),
    )
    expect(architectureCoverage(text, example(), 'PLAN.md')).toEqual([])
  })

  it('names what no phase covers, and ids the architecture does not have', () => {
    const failures = architectureCoverage(plan('**Architecture**: `tag-model`, `search-service`'), example(), 'PLAN.md')
    expect(failures).toEqual([
      'PLAN.md: no phase\'s **Architecture** line names `orders-api`, `order-page`',
      'PLAN.md: **Architecture** names `search-service`, which the architecture does not have',
    ])
  })
})

describe('the architecture review', () => {
  it('knows which review a document gets from its filename', () => {
    expect(subjectOf(`/r/${FILE}`)).toEqual({ subject: ARCHITECTURE_SUBJECT, id: ID })
    expect(subjectOf(`/r/${DIR}/${ID}.workflow.json`)).toEqual({ subject: PLAN_SUBJECT, id: ID })
    expect(subjectOf('/r/notes.md')).toBeNull()
  })

  it('sits beside the architecture under its own key, and never shares the plan’s lock', () => {
    const dir = repo()
    const stateRoot = join(dir, '.vinta-ai-maestro')
    const found = storeForDocument(join(dir, FILE), stateRoot)
    if (found === null) throw new Error('expected a store')
    expect(found.subject).toBe(ARCHITECTURE_SUBJECT)
    found.store.update((review) => addComment(review, { anchor: { kind: 'diagram', id: 'erd' }, body: 'x', author: HUMAN }, T0))
    const onDisk = JSON.parse(readFileSync(join(dir, DIR, `${ID}.architecture-review.json`), 'utf8'))
    expect(onDisk).toMatchObject({ architecture_id: ID, comments: [{ anchor: { kind: 'diagram', id: 'erd' } }] })
    expect(onDisk).not.toHaveProperty('workflow_id')

    const sessionStatus = () => 'awaiting_feedback' as const
    const architecture = createReviewStore({ dir: join(dir, DIR), stateRoot, id: ID, subject: ARCHITECTURE_SUBJECT, sessionStatus })
    const plan = createReviewStore({ dir: join(dir, DIR), stateRoot, id: ID, sessionStatus })
    architecture.claim('arch-20261201-abcdef')
    expect(architecture.hosted()?.session).toBe('arch-20261201-abcdef')
    expect(plan.hosted()).toBeNull()
  })

  it('hands over under architecture_id, saying where each comment sits', () => {
    let review = emptyArchitectureReview(ID)
    review = addComment(review, { anchor: { kind: 'item', section: 'decisions', id: 'AD2' }, body: 'lag?', author: HUMAN }, T0)
    review = postMessage(review, { body: 'one thing', author: HUMAN, send: 'unsent' }, T0)
    const out = handover({ id: ID, reviewPath: `${DIR}/${ID}.architecture-review.json`, subject: ARCHITECTURE_SUBJECT }, review, review.conversation)
    expect(out).toMatchObject({ kind: 'messages', architecture_id: ID, messages: [{ comments: [{ where: 'decisions item AD2' }] }] })
    expect(out).not.toHaveProperty('workflow_id')
    expect(describeAnchor({ kind: 'section', section: 'risks' }, 'architecture')).toBe('architecture section risks')
    expect(describeAnchor({ kind: 'architecture' }, 'architecture')).toBe('the architecture as a whole')
  })

  it('`review wait` takes the architecture and answers in its terms', async () => {
    const dir = repo()
    const io = recordingIo()
    let now = Date.parse(T0)
    const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) }
    expect(await reviewCommand(['wait', join(dir, FILE), '--repo', dir, '--timeout', '2'], io, clock)).toBe(0)
    expect(JSON.parse(io.outs[0] ?? '{}')).toMatchObject({ kind: 'timeout', architecture_id: ID })
  })
})

describe('architecture routes', () => {
  const open: { daemon: Daemon; journal: Journal }[] = []
  afterEach(async () => {
    for (const { daemon, journal } of open.splice(0)) {
      await daemon.close()
      journal.close()
    }
  })

  async function serve(dir: string): Promise<Daemon> {
    const journal = openJournal(dir)
    const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {} })
    open.push({ daemon, journal })
    return daemon
  }

  async function call(daemon: Daemon, path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
    const token = init.token === undefined ? daemon.token : init.token
    const response = await fetch(`${daemon.url}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    return { status: response.status, body: (await response.json()) as unknown }
  }

  it('lists architectures and serves one, behind the token', async () => {
    const daemon = await serve(repo())
    expect((await call(daemon, '/api/architectures', { token: null })).status).toBe(401)
    const list = ArchitectureListResponseSchema.parse((await call(daemon, '/api/architectures')).body)
    expect(list.architectures).toEqual([
      {
        id: ID,
        title: 'Order tags — architecture',
        path: FILE,
        documentStatus: 'draft',
        valid: true,
        status: 'open',
        openComments: 0,
        unsentComments: 0,
      },
    ])
    const view = ArchitectureViewResponseSchema.parse((await call(daemon, `/api/architectures/${ID}`)).body)
    expect(view).toMatchObject({ id: ID, valid: true, fresh: false, issues: [], markdownPath: `${DIR}/2026-12-01-ORDER_TAGS_ARCHITECTURE.md` })
    expect(view.architecture?.components).toHaveLength(4)
    expect((await call(daemon, '/api/architectures/..%2F..%2Fetc')).status).toBe(404)
    expect((await call(daemon, '/api/architectures/nope')).status).toBe(404)
  })

  it('records a person’s comments on diagrams and items, sends them, and approves', async () => {
    const dir = repo()
    const daemon = await serve(dir)
    const base = `/api/architectures/${ID}`

    const bad = await call(daemon, `${base}/comments`, { method: 'POST', body: { anchor: { kind: 'phase', node: 'p1' }, body: 'x' } })
    expect(bad.status).toBe(400)

    const commented = ArchitectureReviewResponseSchema.parse(
      (await call(daemon, `${base}/comments`, { method: 'POST', body: { anchor: { kind: 'diagram', id: 'containers' }, body: 'move search out' } })).body,
    )
    expect(commented.review.comments[0]).toMatchObject({ id: 'c1', author: HUMAN, anchor: { kind: 'diagram', id: 'containers' } })
    expect(commented.path).toBe(`${DIR}/${ID}.architecture-review.json`)

    await call(daemon, `${base}/comments`, { method: 'POST', body: { anchor: { kind: 'item', section: 'decisions', id: 'AD1' }, body: 'why not a service?' } })
    const sent = ArchitectureReviewResponseSchema.parse(
      (await call(daemon, `${base}/messages`, { method: 'POST', body: { body: 'two notes', send: 'unsent' } })).body,
    )
    expect(sent.review.conversation[0]?.comment_ids).toEqual(['c1', 'c2'])

    const approved = ArchitectureReviewResponseSchema.parse((await call(daemon, `${base}/approve`, { method: 'POST', body: {} })).body)
    expect(approved.review.status).toBe('approved')
    const onDisk = JSON.parse(readFileSync(join(dir, DIR, `${ID}.architecture-review.json`), 'utf8'))
    expect(onDisk).toMatchObject({ architecture_id: ID, status: 'approved' })
  })
})
