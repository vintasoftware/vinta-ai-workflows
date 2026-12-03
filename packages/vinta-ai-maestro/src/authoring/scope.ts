/**
 * What a hosted turn changed outside its write scope (§21.1).
 *
 * A session runs in the main checkout, beside the person's own uncommitted
 * work, and may write only under the plans directory and its interview
 * directory. On claude-code the editing tools are held to that by the settings
 * file; the shell is not, on any harness, and codex and opencode have no such
 * file at all. So every turn is bracketed by a `git status` snapshot, and any
 * path whose state moved during the turn and lies outside the scope is listed
 * on the page. Paths only — never a diff or a file's bytes.
 *
 * Maestro's own store is never the agent's change. It holds the session's
 * record, transcript, settings file and interview schemas, all written by the
 * host around the turn, and a project that does not ignore it shows every one
 * of them in `git status`. It is told apart by where it resolves to, since the
 * store is wherever the caller put it, not necessarily `.vinta-ai-maestro`.
 */
import { execFile } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Path → a fingerprint of its state: git's status code, size and mtime. */
export type Snapshot = ReadonlyMap<string, string>

/** Null when the checkout is not a git repository, or git could not be run. */
export async function snapshot(repoDir: string): Promise<Snapshot | null> {
  let stdout: string
  try {
    ;({ stdout } = await run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd: repoDir,
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    }))
  } catch {
    return null
  }
  const found = new Map<string, string>()
  const records = stdout.split('\0')
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] as string
    if (record.length < 4) continue
    const code = record.slice(0, 2)
    const path = record.slice(3)
    // A rename carries its source as the next record; the destination is what changed.
    if (code[0] === 'R' || code[0] === 'C') i += 1
    found.set(path, `${code}:${fingerprint(join(repoDir, path))}`)
  }
  return found
}

function fingerprint(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return 'gone'
  }
}

/**
 * Repo-relative paths whose state moved between the snapshots and lie outside
 * every scope and every one of `own` — the directories maestro itself writes
 * (`ownDirsWithin`).
 */
export function outOfScope(
  before: Snapshot,
  after: Snapshot,
  scopes: readonly string[],
  own: readonly string[] = [],
): string[] {
  const moved = new Set<string>()
  for (const [path, state] of after) if (before.get(path) !== state) moved.add(path)
  for (const path of before.keys()) if (!after.has(path)) moved.add(path)
  const dirs = [...scopes, ...own].map((dir) => dir.replace(/\/+$/, ''))
  const covered = (path: string): boolean => dirs.some((dir) => path === dir || path.startsWith(`${dir}/`))
  return [...moved].filter((path) => !covered(path)).sort()
}

/**
 * `dir` as repo-relative, `/`-separated paths, when it lies inside `repoDir`:
 * once as spelled and once after symlinks, so a store reached through a link
 * and a repo reached through one (`/var` → `/private/var`) both still match.
 * Empty when it lies outside, or is the repository itself.
 */
export function ownDirsWithin(repoDir: string, dir: string): string[] {
  const found = new Set<string>()
  const add = (from: string, to: string): void => {
    const rel = relative(from, to)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return
    found.add(rel.split(sep).join('/'))
  }
  add(resolve(repoDir), resolve(dir))
  try {
    add(realpathSync(repoDir), realpathSync(dir))
  } catch {
    // Not created yet: nothing in it can have shown up in `git status` either.
  }
  return [...found]
}
