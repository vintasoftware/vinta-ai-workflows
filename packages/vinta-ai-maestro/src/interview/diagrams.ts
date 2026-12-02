/**
 * The Mermaid in an interview round that will not draw: fences in the round's
 * Markdown fields, and in the Markdown explainers under `docs/` it points at.
 * A hosted session's `AWAITING_ANSWERS` and `interview wait` both refuse a
 * round with one, so the agent that wrote it fixes it.
 */
import { readFileSync } from 'node:fs'

import { jsonDiagramIssues, locateIssues, markdownDiagramIssues } from '../mermaid/check.ts'
import { docFile, roundPath } from './store.ts'

/** One line per failing diagram, located by file and JSON path or line. Empty when every diagram parses. */
export async function roundDiagramIssues(dir: string, round: number): Promise<string[]> {
  const name = `round-${String(round).padStart(2, '0')}.json`
  let document: unknown
  try {
    document = JSON.parse(readFileSync(roundPath(dir, round), 'utf8'))
  } catch {
    return []
  }
  const failures = locateIssues(name, await jsonDiagramIssues(document))
  for (const doc of docPaths(document)) {
    const file = docFile(dir, doc)
    if (file === null) continue
    failures.push(...locateIssues(`docs/${doc.replace(/^docs\//, '')}`, await markdownDiagramIssues(readFileSync(file, 'utf8'))))
  }
  return failures
}

/** The Markdown explainers a round points at, as written. */
function docPaths(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) for (const item of node) docPaths(item, out)
  else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'path' && typeof value === 'string' && /\.(md|markdown)$/i.test(value)) out.push(value)
      else docPaths(value, out)
    }
  }
  return out
}
