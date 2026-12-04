/**
 * An authoring session's record on disk (§21.1).
 *
 * `.vinta-ai-maestro/authoring/<id>/session.json` holds what the session is and
 * where it stands; `transcript.jsonl` beside it holds what was said, in the
 * normalized entries a phase's transcript uses. Both live in the project's
 * gitignored store and nowhere else: the feature prompt is the person's text
 * about their codebase (§11), so it is written here, read back by the `ui`, and
 * never logged.
 */
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { INTERVIEWS_ROOT } from '../interview/store.ts'
import { type AuthoringRecord, AuthoringRecordSchema, type AuthoringSkill, SESSION_ID } from './wire.ts'

export const AUTHORING_DIR = 'authoring'
export const SESSION_FILE = 'session.json'
export const TRANSCRIPT_FILE = 'transcript.jsonl'

export {
  AUTHORING_SESSION_ENV,
  AUTHORING_SKILLS,
  AUTHORING_STATUSES,
  AuthoringRecordSchema,
  FINAL_STATUSES,
  LIVE_STATUSES,
  SESSION_ID,
  type AuthoringRecord,
  type AuthoringSkill,
  type AuthoringStatus,
} from './wire.ts'

export const authoringRoot = (storeRoot: string): string => join(storeRoot, AUTHORING_DIR)
export const sessionDir = (storeRoot: string, id: string): string => join(authoringRoot(storeRoot), id)
export const sessionFile = (storeRoot: string, id: string): string => join(sessionDir(storeRoot, id), SESSION_FILE)
export const transcriptFile = (storeRoot: string, id: string): string =>
  join(sessionDir(storeRoot, id), TRANSCRIPT_FILE)

/** The interview directory a session is given, repo-relative with forward slashes. */
export const interviewDirFor = (id: string): string => `${INTERVIEWS_ROOT.replace(/\\/g, '/')}/${id}`

const SESSION_PREFIX: Readonly<Record<AuthoringSkill, string>> = {
  'create-spec': 'spec',
  'plan-architecture': 'arch',
  'plan-feature': 'plan',
  'build-prototype': 'proto',
  'vinta-bootstrap-ai-tools': 'boot',
}

export function newSessionId(skill: AuthoringSkill, now: Date): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '')
  return `${SESSION_PREFIX[skill]}-${day}-${randomBytes(3).toString('hex')}`
}

/** The record, or null when it is missing or does not parse. */
export function readRecord(storeRoot: string, id: string): AuthoringRecord | null {
  if (!SESSION_ID.test(id)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(sessionFile(storeRoot, id), 'utf8'))
  } catch {
    return null
  }
  const parsed = AuthoringRecordSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** Atomic: written beside the record and renamed over it. */
export function writeRecord(storeRoot: string, record: AuthoringRecord): void {
  const dir = sessionDir(storeRoot, record.id)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, SESSION_FILE)
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, target)
}

/** Every readable record, newest first. One that does not parse is skipped. */
export function listRecords(storeRoot: string): AuthoringRecord[] {
  let names: string[]
  try {
    names = readdirSync(authoringRoot(storeRoot))
  } catch {
    return []
  }
  return names
    .filter((name) => SESSION_ID.test(name))
    .map((name) => readRecord(storeRoot, name))
    .filter((record): record is AuthoringRecord => record !== null)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
}

/** One JSON value per line. O_APPEND, so a concurrent read never sees half a line. */
export function appendTranscript(storeRoot: string, id: string, entry: unknown): void {
  mkdirSync(sessionDir(storeRoot, id), { recursive: true })
  appendFileSync(transcriptFile(storeRoot, id), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

/** The last `limit` entries. A line that does not parse is dropped, not guessed at. */
export function readTranscript(storeRoot: string, id: string, limit = 500): unknown[] {
  let text: string
  try {
    text = readFileSync(transcriptFile(storeRoot, id), 'utf8')
  } catch {
    return []
  }
  const entries: unknown[] = []
  for (const line of text.split('\n').filter(Boolean).slice(-limit)) {
    try {
      entries.push(JSON.parse(line))
    } catch {
      // A torn final line from a killed process: skipped.
    }
  }
  return entries
}

export function removeSession(storeRoot: string, id: string): void {
  if (!SESSION_ID.test(id)) return
  rmSync(sessionDir(storeRoot, id), { recursive: true, force: true })
}

export function sessionExists(storeRoot: string, id: string): boolean {
  return SESSION_ID.test(id) && existsSync(sessionFile(storeRoot, id))
}

/**
 * `review wait --take-over` (§21.4): the hosted reviewer ends `done`, and the
 * terminal listens instead. Run by the CLI, not the daemon, so it writes the
 * record directly; a turn the daemon still has running sees the final status
 * when it ends and records nothing over it.
 */
export function takeOverReview(storeRoot: string, id: string, now: string): void {
  const record = readRecord(storeRoot, id)
  if (record === null || record.status === 'done' || record.status === 'failed' || record.status === 'cancelled') return
  writeRecord(storeRoot, { ...record, status: 'done', reason: 'review_taken_over', updated_at: now })
}
