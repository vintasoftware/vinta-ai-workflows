/**
 * Where a review is kept, and how two processes share it.
 *
 * The review page (the `ui` daemon) and the agent (`vinta-ai-maestro review
 * wait` / `reply`) are different processes writing one file. Each change is a
 * read-modify-write under an exclusive lock file, so neither can write over a
 * comment the other just added. The changes are small and synchronous, so the
 * lock is held for microseconds and a plain retry loop is enough.
 *
 * Two files, in two places, on purpose:
 *
 * - **The review** is `ai-plans/<feature>/<id>.review.json` — the committed document
 *   (`document.ts`). Written atomically, like the workflow beside it. An
 *   architecture's is `<id>.architecture-review.json` beside the
 *   architecture (§23); `subject.ts` lists everything the two differ in.
 * - **The presence** of an agent is `.vinta-ai-maestro/reviews/<id>.listener.json`
 *   (`<id>.architecture.listener.json` for an architecture) — a pid and a
 *   heartbeat, which is per-machine state and must not be committed. So is
 *   the lock.
 *
 * **A hosted reviewer** (§21.4) is a claim in the same presence file: `host`
 * names the authoring session that answers this plan's review. A claim stands
 * while that session's record exists and is not `done`, `failed` or
 * `cancelled`; a claim that does not stand is ignored, never an error.
 *
 * Nothing here logs and nothing here throws a message carrying file contents:
 * a review holds a person's prose about a repository (§11).
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { readRecord } from '../authoring/record.ts'
import type { AuthoringStatus } from '../authoring/wire.ts'
import { ReviewRefusal, awaitingAgent, type AnyReview, type PlanReview } from './document.ts'
import { type AnySubject, PLAN_SUBJECT, type ReviewSubject, subjectOf } from './subject.ts'

/** Under the project's gitignored store, beside the journal. */
export const REVIEWS_DIRNAME = 'reviews'

/** A lock older than this was left by a process that died holding it. */
const STALE_LOCK_MS = 10_000
/** How long a writer waits for the lock before giving up. */
const LOCK_WAIT_MS = 5_000
const LOCK_RETRY_MS = 20

/**
 * How long a heartbeat counts as an agent listening. `review wait` beats every
 * few seconds; three missed beats is a process that is gone, not one that is
 * slow.
 */
export const LISTENING_WINDOW_MS = 15_000

/**
 * How long after an agent last listened it is still assumed to be working on
 * what it picked up. Long, because revising a plan is a real turn — but not
 * for ever, or a session that was closed would be "working" until somebody
 * deleted a file.
 */
export const WORKING_WINDOW_MS = 30 * 60_000

export type ReviewRead<R extends AnyReview = PlanReview> =
  | { readonly ok: true; readonly review: R; readonly exists: boolean }
  | { readonly ok: false; readonly reason: 'unreadable' | 'invalid' }

/**
 * Whether an agent is on the other end, as the chat shows it.
 *
 * - `listening`: blocked in `review wait` right now — a message is read at once.
 * - `working`: it picked up a message and has not answered yet.
 * - `hosted`: a maestro authoring session is this plan's reviewer (§21.4).
 * - `away`: neither. A message waits until an agent runs `review wait`.
 */
export type Presence =
  | { readonly state: 'hosted'; readonly session: string; readonly status: AuthoringStatus }
  | { readonly state: 'listening'; readonly since: string }
  | { readonly state: 'working'; readonly lastSeenAt: string }
  | { readonly state: 'away'; readonly lastSeenAt: string | null }

interface ListenerRecord {
  readonly pid: number | null
  readonly since: string | null
  readonly heartbeat_at: string
  readonly host: { readonly kind: 'authoring'; readonly session: string } | null
}

/** A hosted reviewer whose claim stands. */
export interface HostedListener {
  readonly session: string
  readonly status: AuthoringStatus
}

const CLAIM_ENDS: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

export interface ReviewStore<R extends AnyReview = PlanReview> {
  /** The committed document's path. */
  readonly path: string
  /** A missing file is an empty review, not an error: nobody has commented yet. */
  read(): ReviewRead<R>
  /** One read-modify-write under the lock. Returns what was written. */
  update(change: (review: R) => R): R
  presence(now?: number): Presence
  /** Called by `review wait` while it blocks. */
  heartbeat(since: string, now?: string): void
  /** Called when `review wait` returns: keeps the last-seen time, drops the pid. */
  leave(now?: string): void
  /** The hosted reviewer, if its claim stands (§21.4). */
  hosted(): HostedListener | null
  /** Make an authoring session this plan's listener. */
  claim(session: string, now?: string): void
  /** Drop the claim, if `session` holds it. */
  release(session: string, now?: string): void
}

export interface ReviewStoreOptions {
  /** The directory holding the reviewed document — its feature folder. The review is its sibling. */
  readonly dir: string
  /** `<project>/.vinta-ai-maestro`. */
  readonly stateRoot: string
  /** The reviewed document's id: the workflow's, or the architecture's. */
  readonly id: string
  /** Liveness of a pid. Injected so a test can say a process died. */
  readonly alive?: (pid: number) => boolean
  /** An authoring session's status, or null when it has no record. Injected for tests. */
  readonly sessionStatus?: (session: string) => AuthoringStatus | null
}

/**
 * A path as the review's readers see it: relative to the repository and
 * `/`-separated on every platform. The agent quotes it back in commands and
 * the page prints it, so a Windows `ai-plans\x.review.json` would be a path
 * neither of them could use on the next machine.
 */
export function repoRelative(repoDir: string, path: string): string {
  return relative(repoDir, path).split(sep).join('/')
}

export function reviewPathFor(
  dir: string,
  id: string,
  subject: { readonly reviewSuffix: string } = PLAN_SUBJECT,
): string {
  return join(dir, `${id}${subject.reviewSuffix}`)
}

/** A plan's review store, unless `subject` says it is an architecture's. */
export function createReviewStore(options: ReviewStoreOptions): ReviewStore<PlanReview>
export function createReviewStore<R extends AnyReview>(
  options: ReviewStoreOptions & { readonly subject: ReviewSubject<R> },
): ReviewStore<R>
export function createReviewStore(
  options: ReviewStoreOptions & { readonly subject?: ReviewSubject<AnyReview> },
): ReviewStore<AnyReview> {
  const { dir, id } = options
  const subject: ReviewSubject<AnyReview> = options.subject ?? PLAN_SUBJECT
  const path = reviewPathFor(dir, id, subject)
  const stateDir = join(options.stateRoot, REVIEWS_DIRNAME)
  const lockPath = join(stateDir, `${subject.stateStem(id)}.lock`)
  const listenerPath = join(stateDir, `${subject.stateStem(id)}.listener.json`)
  const alive = options.alive ?? processAlive
  const sessionStatus =
    options.sessionStatus ?? ((session: string) => readRecord(options.stateRoot, session)?.status ?? null)

  function read(): ReviewRead<AnyReview> {
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, review: subject.empty(id), exists: false }
      }
      return { ok: false, reason: 'unreadable' }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return { ok: false, reason: 'invalid' }
    }
    const parsed = subject.schema.safeParse(raw)
    if (!parsed.success || subject.idOf(parsed.data) !== id) return { ok: false, reason: 'invalid' }
    return { ok: true, review: parsed.data, exists: true }
  }

  return {
    path,
    read,

    update(change) {
      return withLock(() => {
        const current = read()
        // A file somebody broke by hand is not overwritten: their edit is the
        // only copy of whatever they were trying to say.
        if (!current.ok) throw new ReviewRefusal('invalid_review')
        const next = subject.schema.parse(change(current.review))
        mkdirSync(dir, { recursive: true })
        writeAtomic(path,`${JSON.stringify(next, null, 2)}\n`)
        return next
      })
    },

    presence(now = Date.now()) {
      const host = hosted()
      if (host !== null) return { state: 'hosted', session: host.session, status: host.status }
      const listener = readListener()
      if (listener === null) return { state: 'away', lastSeenAt: null }
      const beat = Date.parse(listener.heartbeat_at)
      if (
        listener.pid !== null &&
        listener.since !== null &&
        now - beat <= LISTENING_WINDOW_MS &&
        alive(listener.pid)
      ) {
        return { state: 'listening', since: listener.since }
      }
      const current = read()
      if (current.ok && awaitingAgent(current.review) && now - beat <= WORKING_WINDOW_MS) {
        return { state: 'working', lastSeenAt: listener.heartbeat_at }
      }
      return { state: 'away', lastSeenAt: listener.heartbeat_at }
    },

    heartbeat(since, now = new Date().toISOString()) {
      writeListener({ pid: process.pid, since, heartbeat_at: now, host: null })
    },

    leave(now = new Date().toISOString()) {
      writeListener({ pid: null, since: null, heartbeat_at: now, host: null })
    },

    hosted,

    claim(session, now = new Date().toISOString()) {
      writeListener({ pid: null, since: now, heartbeat_at: now, host: { kind: 'authoring', session } })
    },

    release(session, now = new Date().toISOString()) {
      if (readListener()?.host?.session !== session) return
      writeListener({ pid: null, since: null, heartbeat_at: now, host: null })
    },
  }

  function hosted(): HostedListener | null {
    const session = readListener()?.host?.session
    if (session === undefined) return null
    const status = sessionStatus(session)
    return status === null || CLAIM_ENDS.has(status) ? null : { session, status }
  }

  function readListener(): ListenerRecord | null {
    try {
      const raw = JSON.parse(readFileSync(listenerPath, 'utf8')) as Partial<ListenerRecord>
      if (typeof raw.heartbeat_at !== 'string') return null
      const host =
        raw.host?.kind === 'authoring' && typeof raw.host.session === 'string'
          ? { kind: 'authoring' as const, session: raw.host.session }
          : null
      return {
        pid: typeof raw.pid === 'number' ? raw.pid : null,
        since: typeof raw.since === 'string' ? raw.since : null,
        heartbeat_at: raw.heartbeat_at,
        host,
      }
    } catch {
      return null
    }
  }

  function writeListener(record: ListenerRecord): void {
    mkdirSync(stateDir, { recursive: true })
    writeAtomic(listenerPath, `${JSON.stringify(record)}\n`)
  }

  function withLock<T>(body: () => T): T {
    mkdirSync(stateDir, { recursive: true })
    const deadline = Date.now() + LOCK_WAIT_MS
    let fd: number | null = null
    while (fd === null) {
      try {
        fd = openSync(lockPath, 'wx')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (lockIsStale()) {
          rmSync(lockPath, { force: true })
          continue
        }
        if (Date.now() > deadline) throw new ReviewRefusal('review_busy')
        sleepSync(LOCK_RETRY_MS)
      }
    }
    try {
      return body()
    } finally {
      closeSync(fd)
      rmSync(lockPath, { force: true })
    }
  }

  function lockIsStale(): boolean {
    try {
      return Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS
    } catch {
      // Gone between the failed open and this stat: the next open will tell.
      return false
    }
  }
}

/** Temporary file in the same directory, then rename — never a half-written review. */
function writeAtomic(target: string, text: string): void {
  const temporary = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, 'utf8')
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM is a live process owned by somebody else, which still counts.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms)
}

/**
 * The review store beside a reviewed document — a `.workflow.json` or an
 * `.architecture.json` — or null when the filename names neither.
 */
export function storeForDocument(
  path: string,
  stateRoot: string,
): { readonly store: ReviewStore<AnyReview>; readonly id: string; readonly subject: AnySubject } | null {
  const named = subjectOf(path)
  if (named === null) return null
  const store = createReviewStore({
    dir: dirname(path),
    stateRoot,
    id: named.id,
    subject: named.subject as ReviewSubject<AnyReview>,
  })
  return { store, id: named.id, subject: named.subject }
}
