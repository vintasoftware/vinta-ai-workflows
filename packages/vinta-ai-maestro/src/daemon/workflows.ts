/**
 * The workflow files the editor (§10's Editor row) reads and writes.
 *
 * **These are source, not run state.** A workflow is authored by `plan-feature`
 * beside its markdown plan, reviewed by a human, and committed — it is the
 * document a run is started *from*, and the same file `vinta-ai-maestro run` is
 * pointed at. `.vinta-ai-maestro/` is the opposite category: journal, transcripts,
 * gate logs and each run's *frozen* `workflow.json` (§5.3, §11), gitignored and
 * purgeable. So the editor edits the repository's `ai-plans/`, which is where
 * `plan-feature` writes and where a reviewer looks, and nothing here ever
 * touches a run's snapshot.
 *
 * Five rules, all of them enforced below rather than documented:
 *
 * - **The filename is `<id>.workflow.json`, and the id is the schema's.** That
 *   is the name `plan-feature` emits, and the suffix is what keeps the
 *   markdown plan's other JSON siblings — `<feature>.postmortem.json`,
 *   `<feature>.review.json` — from being offered as workflows. Ids match the
 *   workflow schema's own kebab-case rule, which contains no `/`, no `.` and
 *   no `..`, so a request cannot name a path outside the directory. Validating
 *   the id is the whole of the traversal defence; there is no second
 *   sanitiser to disagree with it.
 * - **A feature has its own folder.** Everything written for one feature —
 *   spec, architecture, plan, workflow, reviews — sits in
 *   `ai-plans/<date>-<feature-kebab>/`, whose name is the workflow's id:
 *   `ai-plans/2026-03-04-bookmark-folders/2026-03-04-bookmark-folders.workflow.json`.
 *   A workflow is found in its own folder, then flat in `ai-plans/` (a plan
 *   written before folders existed), then in any other feature folder. A new
 *   workflow is written into its id's folder. Folder names come from
 *   `readdir`, never from a request, so the id rule still bounds every path.
 * - **Writes are atomic.** A workflow is written to a temporary file in the
 *   same directory and renamed over the target, so a crash mid-write leaves the
 *   previous document intact rather than a truncated one. `rename` within a
 *   directory is atomic on both platforms this package targets.
 * - **A failed write leaves nothing behind.** The temporary file is removed if
 *   the rename never happens. This directory is committed and read by people; a
 *   stray `…workflow.json.4711.tmp` in a reviewed diff is litter that
 *   `.vinta-ai-maestro/` could absorb and `ai-plans/` cannot.
 * - **Nothing here logs.** A workflow carries plan prose and repository paths
 *   (§11); a read that fails answers with a reason code, never with the bytes
 *   it could not parse or the path it could not open.
 */
import {
  type Dirent,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/** The workflow schema's own id rule. Kebab-case, so never a path segment. */
const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]*$/

/**
 * Where workflows live when the daemon is not told otherwise: the project's
 * plan directory, committed, beside the markdown plan each one was derived
 * from. Not under `.vinta-ai-maestro/` — see the note above.
 */
export const PLANS_DIRNAME = 'ai-plans'

/** `plan-feature`'s filename convention, and the only one this store reads. */
export const WORKFLOW_SUFFIX = '.workflow.json'

/** The plan directory of a project checkout. */
export function plansDirFor(projectDir: string): string {
  return join(projectDir, PLANS_DIRNAME)
}

export type WorkflowRead =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'missing' | 'unreadable' }

export interface WorkflowStore {
  readonly dir: string
  /** Every `<id>.workflow.json` whose stem is a legal workflow id, flat or one folder down, sorted. */
  list(): string[]
  read(id: string): WorkflowRead
  /** Where workflow `id` is, or null. */
  locate(id: string): string | null
  /** Where workflow `id` is, or where a new one goes: its own folder. */
  pathOf(id: string): string
  /** Pretty-printed, atomic. Creates the folder on first write. */
  write(id: string, workflow: unknown): void
}

export function isWorkflowId(value: string): boolean {
  return WORKFLOW_ID.test(value)
}

export function createWorkflowStore(dir: string): WorkflowStore {
  return {
    dir,

    list(): string[] {
      return [...index(dir).keys()].sort()
    },

    read(id: string): WorkflowRead {
      const path = locateWorkflow(dir, id)
      if (path === null) return { ok: false, reason: 'missing' }
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch {
        return { ok: false, reason: 'missing' }
      }
      try {
        return { ok: true, value: JSON.parse(text) }
      } catch {
        return { ok: false, reason: 'unreadable' }
      }
    },

    locate(id: string): string | null {
      return locateWorkflow(dir, id)
    },

    pathOf(id: string): string {
      return workflowPathFor(dir, id)
    },

    write(id: string, workflow: unknown): void {
      if (!isWorkflowId(id)) throw new Error('workflow id is not writable')
      const target = workflowPathFor(dir, id)
      mkdirSync(dirname(target), { recursive: true })
      const temporary = `${target}.${process.pid}.tmp`
      try {
        writeFileSync(temporary, `${JSON.stringify(workflow, null, 2)}\n`, 'utf8')
        renameSync(temporary, target)
      } catch (error) {
        rmSync(temporary, { force: true })
        throw error
      }
    },
  }
}

/** Workflow `id` under `plansDir`, or null. An absent directory has no workflows. */
export function locateWorkflow(plansDir: string, id: string): string | null {
  if (!isWorkflowId(id)) return null
  return index(plansDir).get(id) ?? null
}

/** Where workflow `id` is, or where a new one is written: `<plansDir>/<id>/<id>.workflow.json`. */
export function workflowPathFor(plansDir: string, id: string): string {
  return locateWorkflow(plansDir, id) ?? join(plansDir, id, `${id}${WORKFLOW_SUFFIX}`)
}

/** id → path for every workflow: its own folder first, then flat, then any other folder. */
function index(plansDir: string): Map<string, string> {
  const found = new Map<string, string>()
  let entries: Dirent[]
  try {
    entries = readdirSync(plansDir, { withFileTypes: true })
  } catch {
    return found
  }
  const folders = entries
    .filter((entry) => entry.isDirectory() && isWorkflowId(entry.name))
    .map((entry) => entry.name)
    .sort()
  for (const folder of folders) {
    const own = join(plansDir, folder, `${folder}${WORKFLOW_SUFFIX}`)
    if (isFile(own)) found.set(folder, own)
  }
  for (const entry of entries) {
    const stem = entry.isFile() ? stemOf(entry.name) : null
    if (stem !== null && !found.has(stem)) found.set(stem, join(plansDir, entry.name))
  }
  for (const folder of folders) {
    let names: string[]
    try {
      names = readdirSync(join(plansDir, folder)).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const stem = stemOf(name)
      const path = join(plansDir, folder, name)
      if (stem !== null && !found.has(stem) && isFile(path)) found.set(stem, path)
    }
  }
  return found
}

function stemOf(name: string): string | null {
  if (!name.endsWith(WORKFLOW_SUFFIX)) return null
  const stem = name.slice(0, -WORKFLOW_SUFFIX.length)
  return isWorkflowId(stem) ? stem : null
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
