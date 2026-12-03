/**
 * Where a running `ui` says it is serving a project, and which release.
 *
 * `.vinta-ai-maestro/ui/<pid>.json`, holding the pid, the version it loaded
 * and when it started. No URL and no token: this file exists so other commands
 * can tell the operator a `ui` is there or stale, and that needs nothing that
 * grants access.
 *
 * **One `ui` per project** (`claimUi`). A `ui` hosts the project's authoring
 * sessions (§21), and at startup it marks every session recorded mid-turn as
 * interrupted, because the `ui` that ran the turn is gone. A second `ui` beside
 * a live one would make that untrue and cut the first one's sessions short, so
 * it refuses to start instead.
 *
 * `run` and `status` read the records and warn when a live `ui` loaded a
 * different version than the one they are; the `ui` itself rereads its own
 * manifest (`installedVersion`) and warns when the package under it was
 * replaced.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

import { isAlive } from '../job/job.ts'
import { RUNNING_VERSION } from '../version.ts'
import type { Io } from './io.ts'
import { storeFor } from './paths.ts'

const UiRecordSchema = z.object({
  pid: z.number().int().positive(),
  version: z.string(),
  startedAt: z.number(),
})

export type UiRecord = z.infer<typeof UiRecordSchema>

const uiDirFor = (repoPath: string): string => join(storeFor(repoPath), 'ui')

export function writeUiRecord(repoPath: string, record: UiRecord): void {
  const dir = uiDirFor(repoPath)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${record.pid}.json`)
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(record)}\n`)
  renameSync(temp, path)
}

export function removeUiRecord(repoPath: string, pid: number): void {
  rmSync(uiRecordPath(repoPath, pid), { force: true })
}

/** The record a `ui` with this pid writes. Inside the project's store; carries no secret. */
export function uiRecordPath(repoPath: string, pid: number): string {
  return join(uiDirFor(repoPath), `${pid}.json`)
}

export type UiClaim = { readonly ok: true } | { readonly ok: false; readonly holder: UiRecord }

/**
 * Records this `ui`, unless another live one already serves the project.
 *
 * The record is written first and the others read after, so two `ui`s starting
 * at the same moment each see the other and both refuse: at most one ever
 * serves, and a retry settles it. Deciding by start time instead would let both
 * through, since each takes its time before the other's record exists. A
 * refused claim leaves no record behind.
 */
export function claimUi(repoPath: string, record: UiRecord, alive: (pid: number) => boolean = isAlive): UiClaim {
  writeUiRecord(repoPath, record)
  const holder = liveUis(repoPath, alive).find((ui) => ui.pid !== record.pid)
  if (holder === undefined) return { ok: true }
  removeUiRecord(repoPath, record.pid)
  return { ok: false, holder }
}

/** Every `ui` serving this project whose process is alive. A dead one's record is dropped. */
export function liveUis(repoPath: string, alive: (pid: number) => boolean = isAlive): UiRecord[] {
  let names: string[]
  try {
    names = readdirSync(uiDirFor(repoPath)).filter((name) => /^\d+\.json$/.test(name))
  } catch {
    return []
  }
  const live: UiRecord[] = []
  for (const name of names) {
    let record: UiRecord | null = null
    try {
      const parsed = UiRecordSchema.safeParse(JSON.parse(readFileSync(join(uiDirFor(repoPath), name), 'utf8')))
      record = parsed.success ? parsed.data : null
    } catch {
      record = null
    }
    if (record !== null && alive(record.pid)) live.push(record)
    else rmSync(join(uiDirFor(repoPath), name), { force: true })
  }
  return live
}

/** One line per live `ui` serving a release other than `version`. On stderr; never fails the command. */
export function warnStaleUis(
  repoPath: string,
  io: Io,
  version: string = RUNNING_VERSION,
  alive?: (pid: number) => boolean,
): void {
  for (const ui of liveUis(repoPath, alive)) {
    if (ui.version === version) continue
    io.err(
      `vinta-ai-maestro: the ui running as pid ${ui.pid} is serving ${ui.version}, but this is ${version}. ` +
        'Restart it (stop it, then run `vinta-ai-maestro ui` again) to serve this version.',
    )
  }
}
