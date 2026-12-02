/**
 * The status block a hosted turn ends with, and the check that it is true
 * (§21.2).
 *
 * The block is the agent's claim about what it left on disk. Maestro does not
 * take it on trust, because everything after it — showing a round, resuming on
 * answers, handing over to the plan's review — depends on the files being what
 * the block says. A failed check is reported by location (a file name, a JSON
 * path, an issue count), never with the file's text: that text is the
 * person's and the agent's, and it goes back to the agent that wrote it, not
 * into a log.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { type Architecture, componentsToBuild } from '../architecture/document.ts'
import { readArchitectureFile } from '../architecture/files.ts'
import { roundDiagramIssues } from '../interview/diagrams.ts'
import { hasAnswers, readRound } from '../interview/store.ts'
import type { ProjectConfig } from '../config/project-config.ts'
import { resolveWorkflow } from '../config/resolve.ts'
import { type DiagramIssue, jsonDiagramIssues, locateIssues, markdownDiagramIssues } from '../mermaid/check.ts'

export type StatusBlock =
  | { readonly status: 'AWAITING_ANSWERS'; readonly round: number }
  | { readonly status: 'AWAITING_REVIEW' }
  | { readonly status: 'AWAITING_FEEDBACK' }
  | { readonly status: 'DONE'; readonly artifacts: readonly string[] }
  | { readonly status: 'BLOCKED'; readonly reason: string }

/** Longest `BLOCKED` reason carried to the page. One line, for a person. */
const REASON_LIMIT = 300

/**
 * The last status block in a turn's final message, or null when there is none
 * or it is malformed.
 *
 * The last one, because an agent may quote the contract before following it.
 * Fences are ignored: the skills show the block fenced and agents copy that.
 */
export function parseStatusBlock(text: string): StatusBlock | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => !/^\s*```/.test(line))
  let start = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*status:\s*[A-Z_]+\s*$/.test(lines[i] as string)) {
      start = i
      break
    }
  }
  if (start === -1) return null
  const status = (lines[start] as string).replace(/^\s*status:\s*/, '').trim()
  const rest = lines.slice(start + 1)
  const field = (name: string): string | null => {
    for (const line of rest) {
      const match = new RegExp(`^\\s*${name}:\\s*(.*)$`).exec(line)
      if (match !== null) return (match[1] as string).trim()
    }
    return null
  }

  switch (status) {
    case 'AWAITING_ANSWERS': {
      const round = field('round')
      if (round === null || !/^\d{1,4}$/.test(round) || Number(round) < 1) return null
      return { status, round: Number(round) }
    }
    case 'AWAITING_REVIEW':
    case 'AWAITING_FEEDBACK':
      return { status }
    case 'DONE': {
      // A reviewer's `DONE` after an approval lists nothing (§21.4); whether a
      // list was owed is the host's call, not the parser's.
      const at = rest.findIndex((line) => /^\s*artifacts:\s*$/.test(line))
      if (at === -1) return { status, artifacts: [] }
      const artifacts: string[] = []
      for (const line of rest.slice(at + 1)) {
        const item = /^\s*-\s+(.+)$/.exec(line)
        if (item === null) break
        artifacts.push((item[1] as string).trim().replace(/^`|`$/g, ''))
      }
      return { status, artifacts }
    }
    case 'BLOCKED': {
      const reason = field('reason')
      if (reason === null || reason === '') return null
      return { status, reason: reason.slice(0, REASON_LIMIT) }
    }
    default:
      return null
  }
}

export type ClaimCheck =
  | { readonly ok: true; readonly artifacts: readonly string[] }
  | { readonly ok: false; readonly failures: readonly string[] }

export interface ClaimContext {
  readonly repoDir: string
  /** Absolute. */
  readonly interviewDir: string
  /** Absolute. */
  readonly plansDir: string
  /**
   * The project's `.vinta-ai-workflows.yaml`, which a workflow is layered over
   * before it is checked, as `validate` and a run do: a typed gate takes its
   * command from there. Absent or null checks the workflow on its own.
   */
  readonly config?: ProjectConfig | null
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** `AWAITING_ANSWERS`: the round parses under interview-round.v1 and is unanswered. */
export function checkRound(context: ClaimContext, round: number): ClaimCheck {
  const name = `round-${pad(round)}.json`
  const read = readRound(context.interviewDir, round)
  if (!read.ok) {
    if (read.reason === 'missing') return { ok: false, failures: [`${name}: missing`] }
    if (read.reason === 'invalid_json') return { ok: false, failures: [`${name}: not valid JSON`] }
    return {
      ok: false,
      failures: read.issues.slice(0, 10).map((issue) => `${name}: /${issue.path.replace(/\./g, '/')}: ${issue.message}`),
    }
  }
  if (hasAnswers(context.interviewDir, round)) return { ok: false, failures: [`${name}: already answered`] }
  return { ok: true, artifacts: [] }
}

/**
 * `DONE`: every artifact is a file inside the plans directory after symlinks
 * are followed, and every workflow document passes `validate`. Returns the
 * artifacts repo-relative with forward slashes, the form the record keeps.
 */
export function checkArtifacts(context: ClaimContext, artifacts: readonly string[]): ClaimCheck {
  const failures: string[] = []
  const kept: string[] = []
  let plansReal: string
  try {
    plansReal = realpathSync(context.plansDir)
  } catch {
    return { ok: false, failures: [`${relativeName(context, context.plansDir)}: the plans directory does not exist`] }
  }
  for (const artifact of artifacts) {
    const absolute = isAbsolute(artifact) ? artifact : resolve(context.repoDir, artifact)
    const shown = relativeName(context, absolute)
    if (!existsSync(absolute)) {
      failures.push(`${shown}: missing`)
      continue
    }
    let real: string
    try {
      real = realpathSync(absolute)
    } catch {
      failures.push(`${shown}: unreadable`)
      continue
    }
    if (real !== plansReal && !real.startsWith(plansReal + sep)) {
      failures.push(`${shown}: outside the plans directory`)
      continue
    }
    if (real.endsWith('.workflow.json')) {
      const issues = workflowIssues(real, context.config ?? null)
      if (issues !== null) failures.push(`${shown}: validate: ${issues}`)
    }
    if (real.endsWith('.architecture.json')) failures.push(...architectureFailures(context, real, shown))
    kept.push(shown)
  }
  return failures.length === 0 ? { ok: true, artifacts: kept } : { ok: false, failures }
}

/**
 * An architecture holds (§23.3) when it parses under architecture.v1, passes
 * `checkArchitecture`, names inputs that exist, and its Markdown is exactly
 * what `render` writes. Located failures, the first few of each kind.
 */
function architectureFailures(context: ClaimContext, path: string, shown: string): string[] {
  const read = readArchitectureFile(path)
  if (!read.ok) return read.issues.slice(0, 10).map((issue) => `${shown}: ${issue.path === '' ? '' : `${issue.path}: `}${issue.message}`)
  const failures = read.issues.slice(0, 10).map((issue) => `${shown}: validate: ${issue.path}: ${issue.message}`)
  for (const [key, input] of Object.entries(read.architecture.inputs)) {
    if (input !== undefined && !existsSync(resolve(context.repoDir, input))) failures.push(`${shown}: /inputs/${key}: ${input} does not exist`)
  }
  if (!read.fresh) {
    failures.push(`${relativeName(context, read.markdownPath)}: not what \`vinta-ai-maestro architecture render\` writes; render it again`)
  }
  return failures
}

/**
 * A plan built from an architecture (§23.4) builds every component the
 * architecture adds, changes or removes: each one is named on some phase's
 * `**Architecture**:` line, in backticks (`` **Architecture**: `tag-service`, `AD2` ``).
 * Ids the lines name that the architecture does not
 * have are failures too, since a plan citing a component nobody designed has
 * drifted from it.
 */
export function architectureCoverage(plan: string, architecture: Architecture, shown: string): string[] {
  const named = new Set<string>()
  for (const match of plan.matchAll(/^\s*[-*]?\s*\*\*Architecture\*\*:\s*(.+)$/gm)) {
    for (const id of (match[1] as string).matchAll(/`([A-Za-z0-9][A-Za-z0-9_-]*)`/g)) named.add(id[1] as string)
  }
  const known = new Set([
    ...architecture.components.map((component) => component.id),
    ...architecture.decisions.map((decision) => decision.id),
    ...architecture.data_model.entities.map((entity) => entity.id),
    ...architecture.flows.map((flow) => flow.id),
  ])
  const failures: string[] = []
  const missing = componentsToBuild(architecture).filter((id) => !named.has(id))
  if (missing.length > 0) {
    failures.push(`${shown}: no phase's **Architecture** line names ${missing.map((id) => `\`${id}\``).join(', ')}`)
  }
  return failures.concat(
    [...named].filter((id) => !known.has(id)).slice(0, 5).map((id) => `${shown}: **Architecture** names \`${id}\`, which the architecture does not have`),
  )
}

/** `AWAITING_ANSWERS`, after `checkRound` passed: the round's diagrams draw. */
export const roundDiagramFailures = (context: ClaimContext, round: number): Promise<string[]> =>
  roundDiagramIssues(context.interviewDir, round)

/**
 * The diagrams in a session's artifacts that will not draw: fences in its
 * Markdown, and diagrams and fences in its JSON (an architecture's
 * `diagrams[]`). A diagram the rendered Markdown repeats from its JSON is
 * reported once, at the first file that has it.
 */
export async function artifactDiagramFailures(context: ClaimContext, artifacts: readonly string[]): Promise<string[]> {
  const failures: string[] = []
  const seen = new Set<string>()
  for (const artifact of artifacts) {
    const absolute = isAbsolute(artifact) ? artifact : resolve(context.repoDir, artifact)
    const shown = relativeName(context, absolute)
    let text: string
    try {
      text = readFileSync(absolute, 'utf8')
    } catch {
      continue
    }
    let issues: DiagramIssue[]
    if (/\.json$/i.test(absolute)) {
      try {
        issues = await jsonDiagramIssues(JSON.parse(text))
      } catch {
        continue
      }
    } else if (/\.(md|markdown)$/i.test(absolute)) {
      issues = await markdownDiagramIssues(text)
    } else {
      continue
    }
    const fresh = issues.filter((issue) => !seen.has(issue.source.trim()))
    for (const issue of fresh) seen.add(issue.source.trim())
    failures.push(...locateIssues(shown, fresh))
  }
  return failures
}

/** A count and the first issue's path, or null when the document is valid. */
function workflowIssues(path: string, config: ProjectConfig | null): string | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return 'not valid JSON'
  }
  const parsed = resolveWorkflow(raw, config)
  if (parsed.ok) return null
  const first = parsed.issues[0]
  const where = first === undefined ? '' : ` (first at /${first.path.join('/')})`
  return `${parsed.issues.length} issue${parsed.issues.length === 1 ? '' : 's'}${where}`
}

function relativeName(context: ClaimContext, absolute: string): string {
  const rel = relative(context.repoDir, absolute)
  return (rel.startsWith('..') || isAbsolute(rel) ? absolute : rel).split(sep).join('/')
}

/** The interview directory as an absolute path, for a record's repo-relative one. */
export const absoluteIn = (repoDir: string, rel: string): string => join(repoDir, ...rel.split('/'))
