/**
 * The per-user "notifier present" record (§9.1, desktop app phase 3).
 *
 * While Maestro Desktop runs it is the OS notifier for every project it has
 * open: it reads each project's `/api/attention` stream and raises
 * notifications under its own name. A run job is a separate process that
 * fires the OS channel itself, so without this record a person would get every
 * notification twice. The app writes the record; the job's sink reads it on
 * every delivery and stays quiet while it says so.
 *
 * **It lists projects, not just "the app is up".** A project the app has
 * closed is not watched, so its runs must keep notifying by themselves.
 *
 * **What it holds.** A pid and the real paths of the open projects. No token,
 * no project content. It is the one maestro file outside a project, which
 * SPEC §11 states. A record whose pid is gone, or that does not parse, is no
 * record at all: a crashed app never silences a run.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

import { isAlive } from '../job/job.ts'

/** Where the record lives, unless the environment says otherwise. Maestro Desktop writes here. */
export const NOTIFIER_RECORD_ENV = 'VINTA_AI_MAESTRO_NOTIFIER_RECORD'

export function notifierRecordPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[NOTIFIER_RECORD_ENV]
  if (override !== undefined && override !== '') return override
  return join(homedir(), '.vinta-ai-maestro', 'notifier.json')
}

const NotifierRecordSchema = z.object({
  pid: z.number().int().positive(),
  /** Real paths of the projects whose attention the app is raising. */
  projects: z.array(z.string()),
})

export type NotifierRecord = z.infer<typeof NotifierRecordSchema>

export function readNotifierRecord(path = notifierRecordPath()): NotifierRecord | null {
  try {
    const parsed = NotifierRecordSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Whether a live notifier has `repoPath` open, so this process should not notify for it. */
export function notifierPresent(
  repoPath: string,
  options: { readonly path?: string; readonly alive?: (pid: number) => boolean } = {},
): boolean {
  const record = readNotifierRecord(options.path)
  if (record === null || !(options.alive ?? isAlive)(record.pid)) return false
  const real = realOrSame(repoPath)
  return record.projects.some((project) => realOrSame(project) === real)
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
