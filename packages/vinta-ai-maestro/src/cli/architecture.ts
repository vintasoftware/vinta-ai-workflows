/**
 * `vinta-ai-maestro architecture` — the `plan-architecture` skill's tools (§23).
 *
 *   architecture validate <id>.architecture.json   schema + cross-reference check
 *   architecture render   <id>.architecture.json   write the Markdown beside it
 *   architecture schema                            print architecture.v1
 *
 * The Markdown is generated: a hosted session's `DONE` fails when it is not
 * exactly what `render` writes, so `render` is the only way to write it.
 * Issues are printed by JSON path, never with the document's text.
 */
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { readArchitectureFile, serializeArchitectureSchema } from '../architecture/index.ts'
import { jsonDiagramIssues } from '../mermaid/check.ts'
import { FAILED, OK, USAGE, type Io } from './io.ts'

export const ARCHITECTURE_USAGE = `usage: vinta-ai-maestro architecture validate <id>.architecture.json [--json]
       vinta-ai-maestro architecture render   <id>.architecture.json
       vinta-ai-maestro architecture schema

  A feature's architecture, as plan-architecture writes it: JSON under
  architecture.v1, in the feature's folder beside its spec.

  validate  Check it against the schema and what the schema cannot say: ids
            unique across the document, every reference resolves, a section's
            diagram is of the right kind, an accepted decision chose exactly one
            option, every diagram parses as Mermaid. Also says whether the
            Markdown beside it is up to date.
            --json prints {"valid", "fresh", "issues": [{"path", "message"}]}.
  render    Write <date>-<FEATURE>_ARCHITECTURE.md beside it and print its path.
            Never edit that file: edit the JSON and render again.
  schema    Print architecture.v1.schema.json.`

export async function architectureCommand(argv: readonly string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === 'schema' && rest.length === 0) {
    io.out(serializeArchitectureSchema().trimEnd())
    return OK
  }
  if (sub !== 'validate' && sub !== 'render') {
    io.err(ARCHITECTURE_USAGE)
    return USAGE
  }
  let parsed
  try {
    parsed = parseArgs({ args: [...rest], options: { json: { type: 'boolean' } }, allowPositionals: true })
  } catch {
    io.err(ARCHITECTURE_USAGE)
    return USAGE
  }
  const path = parsed.positionals[0]
  if (path === undefined || parsed.positionals.length > 1 || (sub === 'render' && parsed.values.json === true)) {
    io.err(ARCHITECTURE_USAGE)
    return USAGE
  }

  const file = readArchitectureFile(resolve(path))
  if (sub === 'validate') {
    const diagrams = file.ok ? await jsonDiagramIssues(file.architecture) : []
    const issues = [...file.issues, ...diagrams.map((issue) => ({ path: issue.where, message: `Mermaid: ${issue.message}` }))]
    const valid = file.ok && issues.length === 0
    const fresh = file.ok && file.fresh
    if (parsed.values.json === true) {
      io.out(JSON.stringify({ valid, fresh, issues }))
    } else {
      for (const issue of issues) io.err(`${path}: ${issue.path === '' ? '' : `${issue.path}: `}${issue.message}`)
      if (valid) io.out(fresh ? `${path}: valid` : `${path}: valid, but the Markdown is out of date — run \`architecture render\``)
    }
    return valid ? OK : FAILED
  }

  if (!file.ok) {
    for (const issue of file.issues) io.err(`${path}: ${issue.path === '' ? '' : `${issue.path}: `}${issue.message}`)
    return FAILED
  }
  // A document that parses renders even with cross-reference issues, so the
  // person can read what is there while the agent fixes them; `validate` is
  // still what gates `DONE`.
  for (const issue of file.issues) io.err(`${path}: ${issue.path}: ${issue.message}`)
  writeFileSync(file.markdownPath, file.rendered)
  io.out(file.markdownPath)
  return OK
}
