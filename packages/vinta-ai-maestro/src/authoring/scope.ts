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
 */
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'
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

/** Repo-relative paths whose state moved between the snapshots and lie outside every scope. */
export function outOfScope(before: Snapshot, after: Snapshot, scopes: readonly string[]): string[] {
  const moved = new Set<string>()
  for (const [path, state] of after) if (before.get(path) !== state) moved.add(path)
  for (const path of before.keys()) if (!after.has(path)) moved.add(path)
  const prefixes = scopes.map((scope) => `${scope.replace(/\/+$/, '')}/`)
  return [...moved].filter((path) => !prefixes.some((prefix) => path.startsWith(prefix))).sort()
}
