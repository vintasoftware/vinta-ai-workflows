/**
 * §24: sharing an authoring stage's files through git, for teammates to
 * review before anything is built.
 *
 * Each stage (spec, prototype, architecture, plan) gets its own branch,
 * stacked on the branch of the stage it was built from when that one was
 * shared, and its own pull request into that branch. Four steps, each its own
 * click: create the branch, commit the stage's files, push, open the PR.
 *
 * **The person's checkout is never touched.** The branch is created with
 * `update-ref` and the commit is built in a temporary index with `read-tree`,
 * `add`, `write-tree` and `commit-tree`, so HEAD, the working tree and the
 * person's own index stay as they were, and so does any unrelated work in
 * them. Only the stage's own paths go into the commit.
 *
 * **Nothing is ever forced.** Ref updates name the value they replace, and the
 * push refspec has no `+` and no `--force`. A branch someone moved is a
 * refusal, not an overwrite.
 *
 * What a log line carries is the session and a code. Git's stderr reaches only
 * the page, redacted, with any credentials in a URL masked, and bounded.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

import { markdownNameFor } from '../architecture/document.ts'
import { openPullRequest, prNumberOf } from '../integration/pr.ts'
import { redactText } from '../log/index.ts'
import type { Logger } from '../log/index.ts'
import { ARCHITECTURE_SUBJECT, PLAN_SUBJECT, subjectOf } from '../review/index.ts'
import { sessionDir } from './record.ts'
import {
  GH_INSTALL,
  SHARE_ACTIONS,
  SHARE_STAGES,
  type ShareBranchRequest,
  type ShareCommitRequest,
  type SharePullRequest,
  type ShareStage,
  type ShareView,
} from './share-wire.ts'
import type { AuthoringRecord, AuthoringSkill } from './wire.ts'

const exec = promisify(execFile)

/** Project setup (`vinta-bootstrap-ai-tools`) is not a stage, so it has no share. */
const STAGE_OF: Partial<Record<AuthoringSkill, ShareStage>> = {
  'create-spec': 'spec',
  'build-prototype': 'prototype',
  'plan-architecture': 'architecture',
  'plan-feature': 'plan',
}

export const SHARE_FILE = 'share.json'

const ShareRecordSchema = z.strictObject({
  version: z.literal(1),
  stage: z.enum(SHARE_STAGES),
  branch: z.string(),
  base: z.string(),
  /** The session whose share branch this one is stacked on, when it is. */
  parent: z.string().nullable(),
  remote: z.string().nullable(),
  created_at: z.string(),
  commits: z.array(z.strictObject({ sha: z.string(), at: z.string() })),
  pushed: z.strictObject({ sha: z.string(), at: z.string() }).nullable(),
  pr: z.strictObject({ url: z.string(), number: z.number().int().nullable(), draft: z.boolean(), at: z.string() }).nullable(),
})
type ShareRecord = z.infer<typeof ShareRecordSchema>

export type ShareRefusal =
  | 'unknown_session'
  | 'nothing_to_share'
  | 'not_a_repo'
  | 'already_branched'
  | 'invalid_branch'
  | 'branch_exists'
  | 'base_missing'
  | 'branch_failed'
  | 'no_branch'
  | 'branch_missing'
  | 'nothing_to_commit'
  | 'paths_ignored'
  | 'git_identity_missing'
  | 'branch_moved'
  | 'commit_failed'
  | 'no_remote'
  | 'push_rejected'
  | 'push_failed'
  | 'not_pushed'
  | 'base_not_pushed'
  | 'gh_missing'
  | 'pr_failed'

export type ShareResult = { readonly ok: true; readonly view: ShareView } | { readonly ok: false; readonly code: ShareRefusal }

export interface StageSharesOptions {
  readonly repoDir: string
  readonly storeRoot: string
  readonly sessions: () => readonly AuthoringRecord[]
  readonly plansDir: () => string
  readonly prototypesDir: () => string
  /** Overridden in tests. */
  readonly ghPath?: string
  readonly logger?: Logger
  readonly now?: () => Date
}

/** Thrown inside an action to end it with a refusal. */
class Refused extends Error {
  constructor(
    readonly code: ShareRefusal,
    readonly detail = '',
  ) {
    super(code)
  }
}

/** A git or gh failure's stderr as the page may show it. */
export function scrubDetail(stderr: string): string {
  const masked = stderr.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@').trim()
  const tail = masked.length <= 500 ? masked : `…${masked.slice(-500)}`
  return redactText(tail)
}

export function isShareable(record: AuthoringRecord): boolean {
  return STAGE_OF[record.skill] !== undefined
}

export function stageOf(record: AuthoringRecord): ShareStage {
  const stage = STAGE_OF[record.skill]
  if (stage === undefined) throw new Error(`${record.skill} sessions have no share stage`)
  return stage
}

const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}-/

/** `<date>-<FEATURE>_PLAN.md` beside a workflow, as `plan-feature` names it. */
export function planMarkdownNameFor(id: string): string {
  return markdownNameFor(id).replace(/_ARCHITECTURE\.md$/, '_PLAN.md')
}

/** A path as git and the page see it. */
const slash = (path: string): string => path.split(sep).join('/')

export class StageShares {
  readonly #options: StageSharesOptions
  readonly #errors = new Map<string, { action: (typeof SHARE_ACTIONS)[number]; code: string; detail: string }>()
  #queue: Promise<unknown> = Promise.resolve()
  #ghChecked: { at: number; present: boolean } | null = null

  constructor(options: StageSharesOptions) {
    this.#options = options
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date()
  }

  #record(id: string): AuthoringRecord | null {
    return this.#options.sessions().find((record) => record.id === id && isShareable(record)) ?? null
  }

  // ---------------------------------------------------------------------------
  // What a stage shares
  // ---------------------------------------------------------------------------

  /**
   * The stage's own files, repo-relative, that exist now inside the directory
   * the stage writes to (after symlinks). A stage's paths come from its
   * record, never from a request.
   */
  paths(record: AuthoringRecord): string[] {
    const { repoDir } = this.#options
    const plans = this.#options.plansDir()
    const stage = stageOf(record)
    const wanted = new Set<string>()
    if (stage === 'prototype') {
      if (record.prototype !== null) wanted.add(`${this.#options.prototypesDir()}/${record.prototype}`)
    } else {
      for (const artifact of record.artifacts) wanted.add(artifact)
      if (record.review !== null && stage !== 'spec') {
        const named = subjectOf(record.review)
        const folder = slash(dirname(record.review))
        wanted.add(record.review)
        if (named !== null) {
          const subject = named.subject.kind === 'architecture' ? ARCHITECTURE_SUBJECT : PLAN_SUBJECT
          wanted.add(`${folder}/${named.id}${subject.reviewSuffix}`)
          wanted.add(
            `${folder}/${named.subject.kind === 'architecture' ? markdownNameFor(named.id) : planMarkdownNameFor(named.id)}`,
          )
        }
      }
    }
    const root = stage === 'prototype' ? this.#options.prototypesDir() : plans
    let realRoot: string
    try {
      realRoot = realpathSync(join(repoDir, ...root.split('/')))
    } catch {
      return []
    }
    return [...wanted]
      .filter((path) => {
        try {
          const real = realpathSync(resolve(repoDir, path))
          return real.startsWith(realRoot + sep)
        } catch {
          return false
        }
      })
      .sort()
  }

  /** The feature folder's name, which names the branch. */
  feature(record: AuthoringRecord): string {
    const plans = this.#options.plansDir()
    const anchor =
      record.skill === 'create-spec'
        ? record.artifacts.find((path) => path.endsWith('.md'))
        : (record.inputs.spec ?? record.review ?? record.artifacts[0])
    if (anchor !== undefined) {
      const folder = slash(dirname(anchor))
      if (folder !== plans && folder !== '.') return branchSafe(basename(folder))
      const stem = basename(anchor)
        .replace(/\.(workflow|architecture)\.json$/, '')
        .replace(/\.md$/, '')
        .replace(/_(SPEC|PLAN|ARCHITECTURE)$/i, '')
      const safe = branchSafe(stem.toLowerCase().replace(/_/g, '-'))
      if (safe !== '') return safe
    }
    return record.id
  }

  /**
   * The sessions of the stages this one was built from, nearest first: a
   * plan's architecture, then its prototype, then its spec.
   */
  #ancestors(record: AuthoringRecord): AuthoringRecord[] {
    const all = [...this.#options.sessions()].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    const prototypes = this.#options.prototypesDir()
    const { spec, prototype, architecture } = record.inputs
    const found: AuthoringRecord[] = []
    if (architecture !== undefined) {
      found.push(...all.filter((other) => other.skill === 'plan-architecture' && other.review === architecture))
    }
    if (prototype !== undefined) {
      found.push(
        ...all.filter(
          (other) => other.skill === 'build-prototype' && other.prototype !== null && `${prototypes}/${other.prototype}` === prototype,
        ),
      )
    }
    if (spec !== undefined) {
      found.push(...all.filter((other) => other.skill === 'create-spec' && other.artifacts.includes(spec)))
    }
    return found.filter((other) => other.id !== record.id)
  }

  #parent(record: AuthoringRecord): { session: string; stage: ShareStage; branch: string } | null {
    for (const ancestor of this.#ancestors(record)) {
      const share = this.#read(ancestor.id)
      if (share !== null) return { session: ancestor.id, stage: share.stage, branch: share.branch }
    }
    return null
  }

  // ---------------------------------------------------------------------------
  // The record
  // ---------------------------------------------------------------------------

  #file(id: string): string {
    return join(sessionDir(this.#options.storeRoot, id), SHARE_FILE)
  }

  #read(id: string): ShareRecord | null {
    try {
      const parsed = ShareRecordSchema.safeParse(JSON.parse(readFileSync(this.#file(id), 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  #write(id: string, share: ShareRecord): void {
    mkdirSync(dirname(this.#file(id)), { recursive: true })
    writeFileSync(this.#file(id), `${JSON.stringify(share, null, 2)}\n`)
  }

  // ---------------------------------------------------------------------------
  // Git
  // ---------------------------------------------------------------------------

  async #git(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    try {
      const { stdout } = await exec('git', [...args], {
        cwd: this.#options.repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
        maxBuffer: 8 * 1024 * 1024,
      })
      return stdout
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown }
      throw new GitFailed(typeof stderr === 'string' ? stderr : '', typeof stdout === 'string' ? stdout : '')
    }
  }

  async #gitOk(args: readonly string[]): Promise<boolean> {
    try {
      await this.#git(args)
      return true
    } catch {
      return false
    }
  }

  async #ref(ref: string): Promise<string | null> {
    try {
      return (await this.#git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null
    } catch {
      return null
    }
  }

  async #isRepo(): Promise<boolean> {
    return await this.#gitOk(['rev-parse', '--git-dir'])
  }

  async #remote(): Promise<string | null> {
    try {
      const remotes = (await this.#git(['remote'])).split('\n').filter((line) => line.length > 0)
      return remotes.includes('origin') ? 'origin' : (remotes[0] ?? null)
    } catch {
      return null
    }
  }

  async #defaultBase(remote: string | null): Promise<string> {
    if (remote !== null) {
      try {
        const head = (await this.#git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`])).trim()
        if (head.startsWith(`${remote}/`)) return head.slice(remote.length + 1)
      } catch {
        // No remote HEAD recorded: fall through to the checkout's branch.
      }
    }
    try {
      const current = (await this.#git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim()
      if (current !== '') return current
    } catch {
      // Detached.
    }
    return 'main'
  }

  async #gh(): Promise<boolean> {
    const checked = this.#ghChecked
    if (checked !== null && Date.now() - checked.at < 30_000) return checked.present
    let present: boolean
    try {
      await exec(this.#options.ghPath ?? 'gh', ['--version'], { cwd: this.#options.repoDir })
      present = true
    } catch {
      present = false
    }
    this.#ghChecked = { at: Date.now(), present }
    return present
  }

  async #compare(remote: string | null, base: string, branch: string): Promise<string | null> {
    if (remote === null) return null
    let url: string
    try {
      url = (await this.#git(['remote', 'get-url', remote])).trim()
    } catch {
      return null
    }
    const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url)
    if (match === null) return null
    const encode = (ref: string): string => ref.split('/').map(encodeURIComponent).join('/')
    return `https://github.com/${match[1]}/${match[2]}/compare/${encode(base)}...${encode(branch)}?expand=1`
  }

  /** The tree the branch tip would hold with the stage's files as they stand on disk. */
  async #treeWith(id: string, tip: string, paths: readonly string[]): Promise<string> {
    const index = join(sessionDir(this.#options.storeRoot, id), `share-${process.pid}-${Date.now()}.index`)
    mkdirSync(dirname(index), { recursive: true })
    const env = { GIT_INDEX_FILE: index }
    try {
      await this.#git(['read-tree', tip], env)
      try {
        await this.#git(['add', '-A', '--', ...paths.map((path) => `:(literal)${path}`)], env)
      } catch (error) {
        const detail = error instanceof GitFailed ? error.stderr : ''
        throw /ignored/i.test(detail) ? new Refused('paths_ignored', scrubDetail(detail)) : error
      }
      return (await this.#git(['write-tree'], env)).trim()
    } finally {
      rmSync(index, { force: true })
      rmSync(`${index}.lock`, { force: true })
    }
  }

  // ---------------------------------------------------------------------------
  // The view and the four actions
  // ---------------------------------------------------------------------------

  async view(id: string): Promise<ShareResult> {
    const record = this.#record(id)
    if (record === null) return { ok: false, code: 'unknown_session' }
    return { ok: true, view: await this.#view(record) }
  }

  async #view(record: AuthoringRecord): Promise<ShareView> {
    const stage = stageOf(record)
    const paths = this.paths(record)
    const repo = await this.#isRepo()
    const remote = repo ? await this.#remote() : null
    const parent = this.#parent(record)
    const feature = this.feature(record)
    const short = feature.replace(DATE_PREFIX, '') || feature
    const suggested = {
      branch: `${stage}/${feature}`,
      base: parent?.branch ?? (repo ? await this.#defaultBase(remote) : 'main'),
      message: `chore(ai-plans): ${stage} for ${short}`,
      title: `${stage[0]?.toUpperCase() ?? ''}${stage.slice(1)} for ${short}`,
    }
    const saved = this.#read(record.id)
    let share: ShareView['share'] = null
    if (saved !== null && repo) {
      const tip = await this.#ref(`refs/heads/${saved.branch}`)
      let pending = false
      if (tip !== null && paths.length > 0) {
        try {
          pending = (await this.#treeWith(record.id, tip, paths)) !== (await this.#git(['rev-parse', `${tip}^{tree}`])).trim()
        } catch {
          pending = false
        }
      }
      const tracking = saved.remote === null ? null : await this.#ref(`refs/remotes/${saved.remote}/${saved.branch}`)
      share = {
        branch: saved.branch,
        base: saved.base,
        tip,
        commits: saved.commits.length,
        pending,
        pushed: tip !== null && saved.commits.length > 0 && (tracking === tip || saved.pushed?.sha === tip),
        pr: saved.pr === null ? null : { url: saved.pr.url, number: saved.pr.number, draft: saved.pr.draft },
        compare: await this.#compare(saved.remote, saved.base, saved.branch),
      }
    }
    return {
      stage,
      paths,
      repo,
      remote,
      gh: await this.#gh(),
      install: GH_INSTALL,
      parent,
      suggested,
      share,
      last_error: this.#errors.get(record.id) ?? null,
    }
  }

  /** One action at a time across the project: they all move refs in one repository. */
  async #act(id: string, action: (typeof SHARE_ACTIONS)[number], work: (record: AuthoringRecord) => Promise<void>): Promise<ShareResult> {
    const run = this.#queue.then(async (): Promise<ShareResult> => {
      const record = this.#record(id)
      if (record === null) return { ok: false, code: 'unknown_session' }
      try {
        if (!(await this.#isRepo())) throw new Refused('not_a_repo')
        await work(record)
        this.#errors.delete(id)
        this.#options.logger?.info(`authoring.share.${action}`, { session: id, stage: stageOf(record) })
        return { ok: true, view: await this.#view(record) }
      } catch (error) {
        const refused =
          error instanceof Refused
            ? error
            : new Refused(FALLBACK[action], error instanceof GitFailed ? scrubDetail(error.stderr) : '')
        this.#errors.set(id, { action, code: refused.code, detail: refused.detail })
        this.#options.logger?.warn('authoring.share.refused', { session: id, action, code: refused.code })
        return { ok: false, code: refused.code }
      }
    })
    this.#queue = run.catch(() => undefined)
    return await run
  }

  createBranch(id: string, request: ShareBranchRequest): Promise<ShareResult> {
    return this.#act(id, 'branch', async (record) => {
      if (this.paths(record).length === 0) throw new Refused('nothing_to_share')
      if (this.#read(id) !== null) throw new Refused('already_branched')
      const { branch, base } = request
      if (!(await validBranch(branch, (args) => this.#gitOk(args)))) throw new Refused('invalid_branch')
      if (!(await validBranch(base, (args) => this.#gitOk(args)))) throw new Refused('base_missing')
      if ((await this.#ref(`refs/heads/${branch}`)) !== null) throw new Refused('branch_exists')
      const remote = await this.#remote()
      const parent = this.#parent(record)
      const stacked = parent !== null && parent.branch === base
      // A stage branch builds on its parent's local tip, which holds commits
      // not pushed yet; any other base on the remote's copy when there is one,
      // so a stale or ahead local branch does not leak into the review.
      const from = stacked
        ? await this.#ref(`refs/heads/${base}`)
        : ((remote === null ? null : await this.#ref(`refs/remotes/${remote}/${base}`)) ?? (await this.#ref(`refs/heads/${base}`)))
      if (from === null) throw new Refused('base_missing')
      try {
        await this.#git(['update-ref', '--create-reflog', '-m', 'vinta-ai-maestro: share', `refs/heads/${branch}`, from, ''])
      } catch (error) {
        throw new Refused('branch_failed', error instanceof GitFailed ? scrubDetail(error.stderr) : '')
      }
      this.#write(id, {
        version: 1,
        stage: stageOf(record),
        branch,
        base,
        parent: stacked ? parent.session : null,
        remote,
        created_at: this.#now().toISOString(),
        commits: [],
        pushed: null,
        pr: null,
      })
    })
  }

  commit(id: string, request: ShareCommitRequest): Promise<ShareResult> {
    return this.#act(id, 'commit', async (record) => {
      const share = this.#read(id)
      if (share === null) throw new Refused('no_branch')
      const paths = this.paths(record)
      if (paths.length === 0) throw new Refused('nothing_to_share')
      const tip = await this.#ref(`refs/heads/${share.branch}`)
      if (tip === null) throw new Refused('branch_missing')
      const tree = await this.#treeWith(id, tip, paths)
      if (tree === (await this.#git(['rev-parse', `${tip}^{tree}`])).trim()) throw new Refused('nothing_to_commit')
      let commit: string
      try {
        commit = (await this.#git(['commit-tree', tree, '-p', tip, '-m', request.message])).trim()
      } catch (error) {
        const detail = error instanceof GitFailed ? error.stderr : ''
        throw /tell me who you are|empty ident|user\.email|user\.name/i.test(detail)
          ? new Refused('git_identity_missing')
          : new Refused('commit_failed', scrubDetail(detail))
      }
      try {
        // The old value makes this a compare-and-swap: a branch moved since
        // the tip was read is refused, not overwritten.
        await this.#git(['update-ref', '-m', 'vinta-ai-maestro: share commit', `refs/heads/${share.branch}`, commit, tip])
      } catch {
        throw new Refused('branch_moved')
      }
      this.#write(id, { ...share, commits: [...share.commits, { sha: commit, at: this.#now().toISOString() }] })
    })
  }

  push(id: string): Promise<ShareResult> {
    return this.#act(id, 'push', async () => {
      const share = this.#read(id)
      if (share === null) throw new Refused('no_branch')
      const tip = await this.#ref(`refs/heads/${share.branch}`)
      if (tip === null) throw new Refused('branch_missing')
      if (share.commits.length === 0) throw new Refused('nothing_to_commit')
      const remote = share.remote ?? (await this.#remote())
      if (remote === null) throw new Refused('no_remote')
      const ref = `refs/heads/${share.branch}`
      try {
        // No `+` and no `--force`: a remote branch that moved is refused.
        await this.#git(['push', '--porcelain', remote, `${ref}:${ref}`])
      } catch (error) {
        const failed = error instanceof GitFailed ? error : new GitFailed('')
        // The verdict is the porcelain status line on stdout (`!<tab>ref<tab>[rejected] (fetch first)`).
        // stderr says only "failed to push some refs" unless git's advice hints are on.
        const refused = failed.stdout.split('\n').filter((line) => line.startsWith('!\t'))
        const detail = [...refused, failed.stderr].join('\n').trim()
        throw refused.some((line) => /\[rejected\]|non-fast-forward|fetch first/i.test(line))
          ? new Refused('push_rejected', scrubDetail(detail))
          : new Refused('push_failed', scrubDetail(detail))
      }
      this.#write(id, { ...share, remote, pushed: { sha: tip, at: this.#now().toISOString() } })
    })
  }

  openPr(id: string, request: SharePullRequest): Promise<ShareResult> {
    return this.#act(id, 'pull_request', async (record) => {
      const share = this.#read(id)
      if (share === null) throw new Refused('no_branch')
      if (share.pr !== null) return
      const tip = await this.#ref(`refs/heads/${share.branch}`)
      const tracking = share.remote === null ? null : await this.#ref(`refs/remotes/${share.remote}/${share.branch}`)
      if (tip === null || share.commits.length === 0 || (tracking !== tip && share.pushed?.sha !== tip)) {
        throw new Refused('not_pushed')
      }
      if (share.parent !== null) {
        const parent = this.#read(share.parent)
        if (parent === null || parent.pushed === null) throw new Refused('base_not_pushed')
      }
      if (!(await this.#gh())) throw new Refused('gh_missing')
      const draft = request.draft ?? true
      const result = await openPullRequest({
        cwd: this.#options.repoDir,
        base: share.base,
        head: share.branch,
        title: request.title,
        body: prBody(record, share, this.paths(record), share.parent === null ? null : this.#read(share.parent)),
        draft,
        label: `the ${share.stage}`,
        ...(this.#options.ghPath === undefined ? {} : { ghPath: this.#options.ghPath }),
      })
      if (!result.opened || result.url === undefined) {
        if (result.reason === 'unavailable') {
          this.#ghChecked = { at: Date.now(), present: false }
          throw new Refused('gh_missing')
        }
        throw new Refused('pr_failed', result.message ?? '')
      }
      this.#write(id, {
        ...share,
        pr: { url: result.url, number: prNumberOf(result.url) ?? null, draft, at: this.#now().toISOString() },
      })
    })
  }
}

const FALLBACK: Record<(typeof SHARE_ACTIONS)[number], ShareRefusal> = {
  branch: 'branch_failed',
  commit: 'commit_failed',
  push: 'push_failed',
  pull_request: 'pr_failed',
}

class GitFailed extends Error {
  constructor(
    readonly stderr: string,
    /** Read only where a command's stdout is status, never repository content: `push --porcelain`. */
    readonly stdout = '',
  ) {
    super('git failed')
  }
}

/** Lowercase letters, digits, `.`, `_`, `-` and `/`, as a suggested branch segment. */
function branchSafe(text: string): string {
  return text
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
}

async function validBranch(name: string, ok: (args: readonly string[]) => Promise<boolean>): Promise<boolean> {
  if (name.startsWith('-')) return false
  return await ok(['check-ref-format', '--branch', name])
}

/** The PR's body: what the stage is, what it holds, and what it stacks on. */
export function prBody(
  record: AuthoringRecord,
  share: { readonly stage: ShareStage; readonly base: string },
  paths: readonly string[],
  parent: { readonly stage: ShareStage; readonly pr: { readonly url: string } | null } | null,
): string {
  const lines = [
    `The ${share.stage} for this feature, shared for review before anything is implemented.`,
    '',
    '**Files**',
    '',
    ...paths.map((path) => `- \`${path}\``),
    '',
  ]
  if (parent !== null) {
    lines.push(
      `Stacked on the ${parent.stage} (\`${share.base}\`${parent.pr === null ? '' : `, ${parent.pr.url}`}). Merge that one first, then retarget this PR.`,
      '',
    )
  }
  lines.push(`Opened from vinta-ai-maestro, authoring session \`${record.id}\`.`)
  return lines.join('\n')
}
