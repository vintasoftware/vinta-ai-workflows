/**
 * An architecture on disk: the `.architecture.json`, the Markdown rendered
 * beside it, and whether the two agree. Shared by `vinta-ai-maestro
 * architecture`, the hosted session's claim check (§23.3) and the daemon.
 *
 * Nothing here logs or returns the document's text in a message: an issue is
 * a path and a reason.
 */
import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  ARCHITECTURE_ID,
  ARCHITECTURE_SUFFIX,
  type Architecture,
  type ArchitectureIssue,
  markdownNameFor,
  readArchitecture,
} from './document.ts'
import { renderArchitecture } from './render.ts'

export type ArchitectureFile =
  | {
      readonly ok: true
      readonly id: string
      readonly path: string
      readonly architecture: Architecture
      /** `checkArchitecture`'s findings. Empty for a valid document. */
      readonly issues: readonly ArchitectureIssue[]
      /** Beside the JSON: `<date>-<FEATURE>_ARCHITECTURE.md`. */
      readonly markdownPath: string
      /** What `render` writes. */
      readonly rendered: string
      /** Whether the file on disk is exactly `rendered`. False when it is missing too. */
      readonly fresh: boolean
    }
  | {
      readonly ok: false
      readonly reason: 'missing' | 'misnamed' | 'invalid_json' | 'invalid'
      readonly issues: readonly ArchitectureIssue[]
    }

/** The id a path names, or null when it is not `<id>.architecture.json`. */
export function architectureIdOf(path: string): string | null {
  const name = basename(path)
  if (!name.endsWith(ARCHITECTURE_SUFFIX)) return null
  const id = name.slice(0, -ARCHITECTURE_SUFFIX.length)
  return ARCHITECTURE_ID.test(id) ? id : null
}

export function readArchitectureFile(path: string): ArchitectureFile {
  const id = architectureIdOf(path)
  if (id === null) return { ok: false, reason: 'misnamed', issues: [{ path: '', message: `the file is not named <id>${ARCHITECTURE_SUFFIX}` }] }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { ok: false, reason: 'missing', issues: [{ path: '', message: 'missing' }] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid_json', issues: [{ path: '', message: 'not valid JSON' }] }
  }
  const read = readArchitecture(raw)
  if (!read.ok) return { ok: false, reason: 'invalid', issues: read.issues }
  const issues = [...read.issues]
  if (read.architecture.id !== id) issues.unshift({ path: '/id', message: `the id is not the filename's stem "${id}"` })
  const markdownPath = join(dirname(path), markdownNameFor(id))
  const rendered = renderArchitecture(read.architecture)
  let onDisk: string | null = null
  try {
    onDisk = readFileSync(markdownPath, 'utf8')
  } catch {
    onDisk = null
  }
  return { ok: true, id, path, architecture: read.architecture, issues, markdownPath, rendered, fresh: onDisk === rendered }
}

/**
 * Every architecture under the plans directory, by id: in a feature folder or
 * flat. Folder names come from `readdir`, never a request, and an id must
 * match the id rule, so a request can only ever name a path this produced.
 */
export function listArchitectures(plansDir: string): Map<string, string> {
  const found = new Map<string, string>()
  let entries: Dirent[]
  try {
    entries = readdirSync(plansDir, { withFileTypes: true })
  } catch {
    return found
  }
  const take = (dir: string, name: string): void => {
    const id = architectureIdOf(name)
    if (id === null) return
    const path = join(dir, name)
    // The id's own folder wins over any other place the same id appears.
    if (!found.has(id) || basename(dir) === id) found.set(id, path)
  }
  for (const entry of entries) {
    if (entry.isFile()) take(plansDir, entry.name)
    else if (entry.isDirectory() && ARCHITECTURE_ID.test(entry.name)) {
      let inner: Dirent[]
      try {
        inner = readdirSync(join(plansDir, entry.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const file of inner) if (file.isFile()) take(join(plansDir, entry.name), file.name)
    }
  }
  return found
}
