/**
 * §24: sharing an authoring stage through git, against real repositories.
 *
 * Every test builds a project with a bare remote beside it, writes session
 * records the way the host does, and drives `StageShares` or its routes. What
 * is asserted is what a person relies on: the checkout is never touched, only
 * the stage's own files are committed, each stage stacks on the one before
 * it, nothing is forced, and `gh` is only ever run on the click.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, describe, expect, it } from 'vitest'

import { AuthoringHost } from '../src/authoring/host.ts'
import { writeRecord } from '../src/authoring/record.ts'
import { prBody, scrubDetail, StageShares } from '../src/authoring/share.ts'
import { ShareViewSchema } from '../src/authoring/share-wire.ts'
import type { AuthoringRecord } from '../src/authoring/wire.ts'
import { prototypeTokenMayReach, registerAuthoringRoutes } from '../src/daemon/authoring.ts'
import { fakeCliFromSource } from './support/fake-cli.ts'
import { FAKE_BIN_VIA_EXECFILE } from './support/platform.ts'

const temps: string[] = []
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

const FOLDER = 'ai-plans/2026-11-29-order-tags'
const SPEC = `${FOLDER}/2026-11-29-ORDER_TAGS_SPEC.md`
const WORKFLOW = `${FOLDER}/2026-11-29-order-tags.workflow.json`
const PLAN_MD = `${FOLDER}/2026-11-29-ORDER_TAGS_PLAN.md`

interface Project {
  readonly root: string
  readonly repo: string
  readonly remote: string
  readonly store: string
}

function project(): Project {
  const root = mkdtempSync(join(tmpdir(), 'maestro-share-'))
  temps.push(root)
  const repo = join(root, 'repo')
  const remote = join(root, 'remote.git')
  git(root, 'init', '--quiet', '--bare', '-b', 'main', remote)
  git(root, 'init', '--quiet', '-b', 'main', repo)
  git(repo, 'config', 'user.email', 'dev@example.invalid')
  git(repo, 'config', 'user.name', 'Dev')
  // As on CI runners whose git prints no push advice: the verdict must come from the porcelain line.
  git(repo, 'config', 'advice.pushFetchFirst', 'false')
  git(repo, 'config', 'advice.pushNonFFCurrent', 'false')
  git(repo, 'config', 'advice.pushUpdateRejected', 'false')
  writeFileSync(join(repo, '.gitignore'), '.vinta-ai-maestro/\n')
  writeFileSync(join(repo, 'app.ts'), 'export const app = 1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '--quiet', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '--quiet', 'origin', 'main')
  git(repo, 'remote', 'set-head', 'origin', 'main')
  mkdirSync(join(repo, FOLDER), { recursive: true })
  writeFileSync(join(repo, SPEC), '# Order tags\n')
  return { root, repo, remote, store: join(repo, '.vinta-ai-maestro') }
}

const record = (overrides: Partial<AuthoringRecord> = {}): AuthoringRecord => ({
  version: 1,
  id: 'spec-20261129-abcdef',
  skill: 'create-spec',
  harness: 'claude-code',
  model: 'opus',
  effort: null,
  permission: 'auto',
  status: 'done',
  vendor_session: null,
  interview_dir: '.vinta-ai-workflows/interviews/spec-20261129-abcdef',
  prompt: 'p',
  inputs: {},
  artifacts: [SPEC],
  origin: null,
  review: null,
  prototype: null,
  approved_at: null,
  delivered: 0,
  round: null,
  reason: null,
  claim_failures: 0,
  out_of_scope: [],
  created_at: '2026-11-29T00:00:00.000Z',
  updated_at: '2026-11-29T00:00:00.000Z',
  ...overrides,
})

const PLAN_ID = 'plan-20261129-abcdef'
const planRecord = (): AuthoringRecord =>
  record({
    id: PLAN_ID,
    skill: 'plan-feature',
    status: 'awaiting_review',
    interview_dir: `.vinta-ai-workflows/interviews/${PLAN_ID}`,
    inputs: { spec: SPEC },
    artifacts: [PLAN_MD, WORKFLOW],
    origin: 'spec-20261129-abcdef',
    review: WORKFLOW,
    updated_at: '2026-11-29T01:00:00.000Z',
  })

function shares(p: Project, records: readonly AuthoringRecord[], ghPath?: string): StageShares {
  for (const each of records) writeRecord(p.store, each)
  return new StageShares({
    repoDir: p.repo,
    storeRoot: p.store,
    sessions: () => records,
    plansDir: () => 'ai-plans',
    prototypesDir: () => 'prototypes',
    ghPath: ghPath ?? join(p.root, 'no-such-gh'),
  })
}

function expectOk<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}

/** A `gh` that records its arguments and prints a PR URL. */
function stubGh(root: string): { readonly path: string; readonly args: () => string[] } {
  const log = join(root, 'gh.log')
  const path = fakeCliFromSource(
    root,
    'gh',
    [
      `import { appendFileSync } from 'node:fs'`,
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      `if (process.argv[2] !== '--version') process.stdout.write('https://github.com/acme/shop/pull/12\\n')`,
    ].join('\n'),
  )
  return {
    path,
    args: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as string[])
        .filter((args) => args[0] !== '--version')
        .flat(),
  }
}

describe('a stage shared through git', () => {
  it('suggests a stage branch off the remote default, and lists only the stage’s files', async () => {
    const p = project()
    writeFileSync(join(p.repo, FOLDER, 'notes.md'), 'not the spec')
    const view = expectOk(await shares(p, [record()]).view('spec-20261129-abcdef')).view
    expect(ShareViewSchema.parse(view)).toEqual(view)
    expect(view).toMatchObject({
      stage: 'spec',
      paths: [SPEC],
      repo: true,
      remote: 'origin',
      gh: false,
      parent: null,
      suggested: {
        branch: 'spec/2026-11-29-order-tags',
        base: 'main',
        message: 'chore(ai-plans): spec for order-tags',
        title: 'Spec for order-tags',
      },
      share: null,
    })
  })

  it('gives project setup no share: it is not a stage', async () => {
    const p = project()
    const setup = record({ id: 'boot-20261129-abcdef', skill: 'vinta-bootstrap-ai-tools' })
    const s = shares(p, [setup])
    expect(await s.view(setup.id)).toEqual({ ok: false, code: 'unknown_session' })
    expect(await s.createBranch(setup.id, { branch: 'setup/x', base: 'main' })).toEqual({ ok: false, code: 'unknown_session' })
  })

  it('branches, commits only the stage, and never touches the checkout', async () => {
    const p = project()
    // The person's own work in progress, on their own branch.
    git(p.repo, 'switch', '--quiet', '-c', 'my-work')
    writeFileSync(join(p.repo, 'app.ts'), 'export const app = 2\n')
    writeFileSync(join(p.repo, 'wip.ts'), 'draft\n')
    git(p.repo, 'add', 'wip.ts')
    const before = { head: git(p.repo, 'rev-parse', 'HEAD'), status: git(p.repo, 'status', '--porcelain'), branch: git(p.repo, 'branch', '--show-current') }

    const s = shares(p, [record()])
    const id = 'spec-20261129-abcdef'
    const branched = expectOk(await s.createBranch(id, { branch: 'spec/2026-11-29-order-tags', base: 'main' })).view
    expect(branched.share).toMatchObject({ branch: 'spec/2026-11-29-order-tags', base: 'main', commits: 0, pending: true, pushed: false })
    expect(git(p.repo, 'rev-parse', 'spec/2026-11-29-order-tags')).toBe(git(p.repo, 'rev-parse', 'origin/main'))

    const committed = expectOk(await s.commit(id, { message: 'chore(ai-plans): spec for order-tags' })).view
    expect(committed.share).toMatchObject({ commits: 1, pending: false })
    expect(git(p.repo, 'show', '--name-only', '--format=%s', 'spec/2026-11-29-order-tags').split('\n')).toEqual([
      'chore(ai-plans): spec for order-tags',
      '',
      SPEC,
    ])
    expect(git(p.repo, 'show', 'spec/2026-11-29-order-tags:app.ts')).toBe('export const app = 1')

    expect(git(p.repo, 'rev-parse', 'HEAD')).toBe(before.head)
    expect(git(p.repo, 'branch', '--show-current')).toBe(before.branch)
    expect(git(p.repo, 'status', '--porcelain')).toBe(before.status)

    expect(await s.commit(id, { message: 'again' })).toEqual({ ok: false, code: 'nothing_to_commit' })
    writeFileSync(join(p.repo, SPEC), '# Order tags\n\nRevised.\n')
    expect(expectOk(await s.view(id)).view.share?.pending).toBe(true)
    expect(expectOk(await s.commit(id, { message: 'revise' })).view.share).toMatchObject({ commits: 2, pending: false })
  })

  it('refuses an existing or invalid branch, a missing base, and a second branch', async () => {
    const p = project()
    git(p.repo, 'branch', 'taken')
    const s = shares(p, [record()])
    const id = 'spec-20261129-abcdef'
    expect(await s.createBranch(id, { branch: 'taken', base: 'main' })).toEqual({ ok: false, code: 'branch_exists' })
    expect(await s.createBranch(id, { branch: 'bad..name', base: 'main' })).toEqual({ ok: false, code: 'invalid_branch' })
    expect(await s.createBranch(id, { branch: '-x', base: 'main' })).toEqual({ ok: false, code: 'invalid_branch' })
    expect(await s.createBranch(id, { branch: 'spec/x', base: 'nowhere' })).toEqual({ ok: false, code: 'base_missing' })
    expect(await s.commit(id, { message: 'm' })).toEqual({ ok: false, code: 'no_branch' })
    expectOk(await s.createBranch(id, { branch: 'spec/x', base: 'main' }))
    expect(await s.createBranch(id, { branch: 'spec/y', base: 'main' })).toEqual({ ok: false, code: 'already_branched' })
  })

  it('pushes without force, and refuses a remote branch that moved', async () => {
    const p = project()
    const s = shares(p, [record()])
    const id = 'spec-20261129-abcdef'
    expectOk(await s.createBranch(id, { branch: 'spec/x', base: 'main' }))
    expect(await s.push(id)).toEqual({ ok: false, code: 'nothing_to_commit' })
    expectOk(await s.commit(id, { message: 'spec' }))
    const pushed = expectOk(await s.push(id)).view
    expect(pushed.share?.pushed).toBe(true)
    expect(git(p.remote, 'rev-parse', 'spec/x')).toBe(git(p.repo, 'rev-parse', 'spec/x'))

    // A teammate pushes to the same branch; ours no longer fast-forwards.
    const other = join(p.root, 'other')
    git(p.root, 'clone', '--quiet', '-b', 'spec/x', p.remote, other)
    git(other, 'config', 'user.email', 'mate@example.invalid')
    git(other, 'config', 'user.name', 'Mate')
    writeFileSync(join(other, 'theirs.md'), 'theirs')
    git(other, 'add', '.')
    git(other, 'commit', '--quiet', '-m', 'theirs')
    git(other, 'push', '--quiet', 'origin', 'spec/x')
    const theirs = git(other, 'rev-parse', 'HEAD')

    writeFileSync(join(p.repo, SPEC), '# Order tags\n\nOurs.\n')
    expectOk(await s.commit(id, { message: 'ours' }))
    expect(await s.push(id)).toEqual({ ok: false, code: 'push_rejected' })
    expect(git(p.remote, 'rev-parse', 'spec/x')).toBe(theirs)
    const view = expectOk(await s.view(id)).view
    expect(view.last_error).toMatchObject({ action: 'push', code: 'push_rejected' })
    expect(view.last_error?.detail).toContain('[rejected]')
    expect(view.share?.pushed).toBe(false)
  })

  it('stacks a plan on its spec’s branch, and opens its PR into it only on the click', async () => {
    const p = project()
    writeFileSync(join(p.repo, WORKFLOW), '{}\n')
    writeFileSync(join(p.repo, PLAN_MD), '# Plan\n')
    writeFileSync(join(p.repo, `${FOLDER}/2026-11-29-order-tags.review.json`), '{}\n')
    const gh = stubGh(p.root)
    const s = shares(p, [record(), planRecord()], gh.path)

    // Before the spec is shared, the plan starts from the base branch.
    expect(expectOk(await s.view(PLAN_ID)).view).toMatchObject({ parent: null, suggested: { base: 'main' } })

    expectOk(await s.createBranch('spec-20261129-abcdef', { branch: 'spec/order-tags', base: 'main' }))
    expectOk(await s.commit('spec-20261129-abcdef', { message: 'spec' }))

    const plan = expectOk(await s.view(PLAN_ID)).view
    expect(plan).toMatchObject({
      stage: 'plan',
      paths: [PLAN_MD, `${FOLDER}/2026-11-29-order-tags.review.json`, WORKFLOW],
      parent: { session: 'spec-20261129-abcdef', stage: 'spec', branch: 'spec/order-tags' },
      suggested: { branch: 'plan/2026-11-29-order-tags', base: 'spec/order-tags' },
    })
    expectOk(await s.createBranch(PLAN_ID, { branch: 'plan/order-tags', base: 'spec/order-tags' }))
    expect(git(p.repo, 'rev-parse', 'plan/order-tags')).toBe(git(p.repo, 'rev-parse', 'spec/order-tags'))
    expectOk(await s.commit(PLAN_ID, { message: 'plan' }))
    expect(git(p.repo, 'diff', '--name-only', 'spec/order-tags', 'plan/order-tags').split('\n')).toEqual(plan.paths)

    expectOk(await s.push(PLAN_ID))
    expect(await s.openPr(PLAN_ID, { title: 'Plan for order-tags', draft: true })).toEqual({
      ok: false,
      code: 'base_not_pushed',
    })
    expectOk(await s.push('spec-20261129-abcdef'))

    if (!FAKE_BIN_VIA_EXECFILE) return
    expect(gh.args()).toEqual([])
    const opened = expectOk(await s.openPr(PLAN_ID, { title: 'Plan for order-tags', draft: true })).view
    expect(opened.share?.pr).toEqual({ url: 'https://github.com/acme/shop/pull/12', number: 12, draft: true })
    const args = gh.args()
    expect(args.slice(0, 6)).toEqual(['pr', 'create', '--base', 'spec/order-tags', '--head', 'plan/order-tags'])
    expect(args).toContain('--draft')
    // Asked again, the recorded PR is the answer and gh is not run twice.
    expectOk(await s.openPr(PLAN_ID, { title: 'x', draft: false }))
    expect(gh.args().filter((arg) => arg === 'create')).toHaveLength(1)
  })

  it('without gh, refuses the PR and offers the compare page instead', async () => {
    const p = project()
    git(p.repo, 'remote', 'set-url', 'origin', 'https://user:s3cret@github.com/acme/shop.git')
    git(p.repo, 'remote', 'set-url', '--push', 'origin', p.remote)
    const s = shares(p, [record()])
    const id = 'spec-20261129-abcdef'
    expectOk(await s.createBranch(id, { branch: 'spec/x', base: 'main' }))
    expectOk(await s.commit(id, { message: 'spec' }))
    expectOk(await s.push(id))
    expect(await s.openPr(id, { title: 't' })).toEqual({ ok: false, code: 'gh_missing' })
    const view = expectOk(await s.view(id)).view
    expect(view.gh).toBe(false)
    expect(view.install).toContain('https://cli.github.com')
    expect(view.share?.compare).toBe('https://github.com/acme/shop/compare/main...spec/x?expand=1')
    expect(JSON.stringify(view)).not.toContain('s3cret')
  })

  it('takes a prototype’s folder, and nothing outside the stage’s directory', async () => {
    const p = project()
    mkdirSync(join(p.repo, 'prototypes', 'order-tags', 'screens'), { recursive: true })
    writeFileSync(join(p.repo, 'prototypes', 'order-tags', 'prototype.md'), '# P\n')
    writeFileSync(join(p.repo, 'prototypes', 'order-tags', 'screens', 'home.tsx'), 'export default 1\n')
    const proto = record({
      id: 'proto-20261129-abcdef',
      skill: 'build-prototype',
      prototype: 'order-tags',
      inputs: { spec: SPEC },
      artifacts: ['prototypes/order-tags/prototype.md'],
    })
    const stray = record({ id: 'spec-20261129-000000', artifacts: ['app.ts', SPEC] })
    const s = shares(p, [record(), proto, stray])
    expect(expectOk(await s.view('proto-20261129-abcdef')).view).toMatchObject({
      stage: 'prototype',
      paths: ['prototypes/order-tags'],
      suggested: { branch: 'prototype/2026-11-29-order-tags' },
    })
    expect(expectOk(await s.view('spec-20261129-000000')).view.paths).toEqual([SPEC])
    expectOk(await s.createBranch('proto-20261129-abcdef', { branch: 'prototype/x', base: 'main' }))
    expectOk(await s.commit('proto-20261129-abcdef', { message: 'prototype' }))
    expect(git(p.repo, 'show', '--name-only', '--format=', 'prototype/x').split('\n').sort()).toEqual([
      'prototypes/order-tags/prototype.md',
      'prototypes/order-tags/screens/home.tsx',
    ])
  })

  it('a session with nothing written shares nothing', async () => {
    const p = project()
    const s = shares(p, [record({ status: 'awaiting_answers', artifacts: [] })])
    expect(expectOk(await s.view('spec-20261129-abcdef')).view.paths).toEqual([])
    expect(await s.createBranch('spec-20261129-abcdef', { branch: 'spec/x', base: 'main' })).toEqual({
      ok: false,
      code: 'nothing_to_share',
    })
  })
})

describe('share details and bodies', () => {
  it('masks credentials in a URL and bounds the length', () => {
    expect(scrubDetail('fatal: unable to access https://bot:ghp_abc123@github.com/acme/shop.git/')).toBe(
      'fatal: unable to access https://***@github.com/acme/shop.git/',
    )
    expect(scrubDetail('x'.repeat(2000)).length).toBeLessThanOrEqual(501)
  })

  it('names the files and the stage it stacks on', () => {
    const body = prBody(planRecord(), { stage: 'plan', base: 'spec/order-tags' }, [WORKFLOW], {
      stage: 'spec',
      pr: { url: 'https://github.com/acme/shop/pull/11' },
    })
    expect(body).toContain(`- \`${WORKFLOW}\``)
    expect(body).toContain('Stacked on the spec (`spec/order-tags`, https://github.com/acme/shop/pull/11)')
    expect(body).toContain(PLAN_ID)
  })
})

describe('share routes', () => {
  function app(p: Project, operator = true) {
    const host = new AuthoringHost({ repoDir: p.repo, storeRoot: p.store, permission: 'auto', snapshot: async () => null })
    writeRecord(p.store, record())
    const api = new Hono()
    registerAuthoringRoutes(api, {
      repoDir: p.repo,
      host,
      token: 'tok',
      isOperator: () => operator,
      shares: new StageShares({
        repoDir: p.repo,
        storeRoot: p.store,
        sessions: () => host.list(),
        plansDir: () => host.plansDir(),
        prototypesDir: () => host.prototypesDir(),
        ghPath: join(p.root, 'no-such-gh'),
      }),
    })
    return async (method: string, path: string, body?: unknown) =>
      await api.request(path, {
        method,
        headers: { authorization: 'Bearer tok', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
  }

  it('walks the steps over HTTP and answers each with the view', async () => {
    const p = project()
    mkdirSync(join(p.repo, 'ai-tools', 'skills', 'create-spec'), { recursive: true })
    const call = app(p)
    const base = '/api/authoring/spec-20261129-abcdef/share'
    expect((await call('GET', base)).status).toBe(200)
    expect((await call('POST', `${base}/branch`, { branch: 'spec/x' })).status).toBe(400)
    expect((await call('POST', `${base}/branch`, { branch: 'a..b', base: 'main' })).status).toBe(400)
    expect((await call('POST', `${base}/commit`, { message: 'm' })).status).toBe(409)
    const branched = await call('POST', `${base}/branch`, { branch: 'spec/x', base: 'main' })
    expect(branched.status).toBe(200)
    expect(((await branched.json()) as { share: { branch: string } }).share.branch).toBe('spec/x')
    expect((await call('POST', `${base}/commit`, { message: 'spec' })).status).toBe(200)
    expect((await call('POST', `${base}/push`, {})).status).toBe(200)
    expect(await (await call('POST', `${base}/pull-request`, { title: 't' })).json()).toEqual({ error: 'gh_missing', issues: null })
    expect((await call('GET', '/api/authoring/spec-20261129-ffffff/share')).status).toBe(404)
  })

  it('is the operator’s alone: a coordinator or a prototype tab reaches none of it', async () => {
    const p = project()
    const call = app(p, false)
    expect((await call('GET', '/api/authoring/spec-20261129-abcdef/share')).status).toBe(403)
    expect((await call('POST', '/api/authoring/spec-20261129-abcdef/share/push', {})).status).toBe(403)
    for (const tail of ['', '/branch', '/commit', '/push', '/pull-request']) {
      expect(prototypeTokenMayReach('spec-20261129-abcdef', 'POST', `/api/authoring/spec-20261129-abcdef/share${tail}`)).toBe(false)
      expect(prototypeTokenMayReach('spec-20261129-abcdef', 'GET', `/api/authoring/spec-20261129-abcdef/share${tail}`)).toBe(false)
    }
  })
})
