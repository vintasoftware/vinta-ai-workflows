/**
 * Editing `.vinta-ai-workflows.yaml` from the Settings view (§18.6).
 *
 * The file is the project's, not maestro's: the bootstrap wrote it, every skill
 * reads it, and a person has probably commented it. So an edit is applied to
 * the parsed `yaml` Document — which carries comments, key order and quoting —
 * and only the changed nodes are touched. Writing `JSON.stringify` of the
 * parsed value back would have been one line and would have erased all three.
 *
 * Every candidate is validated whole before a byte is written, twice over:
 * against the bundled JSON Schema (the same strict 2020-12 check
 * `npm run validate-schemas` makes) and against `ProjectConfigSchema`, which is
 * the load a run does. A file the schema accepts and a run refuses would save
 * cleanly and break the next run, so both have to agree.
 *
 * Nothing here quotes the file. An issue carries a path into the document and
 * the rule it broke, never the value that broke it (§11): the file lives in the
 * repository, and the messages reach the daemon's log as refusal codes and the
 * page as text.
 */
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormatsModule from 'ajv-formats'
import { isCollection, isMap, isScalar, parseDocument, type Document } from 'yaml'

import { PROJECT_CONFIG_FILE, ProjectConfigSchema } from './project-config.ts'

export const CONFIG_SCHEMA_FILE = 'vinta-ai-workflows-config.v1.schema.json'

/**
 * The fields the bootstrap owns (§18.6). Each decides what is installed in
 * `ai-tools/`, so changing one by hand leaves the file describing a project
 * that does not exist until the skill below re-runs.
 */
export const BOOTSTRAP_OWNED: readonly string[] = [
  'schema_version',
  'vinta_ai_workflows_version',
  'last_synced_at',
  'vendors',
  'stacks',
  'stack_specialist_agents',
  'foundation_skills',
  'foundation_agents',
  'integrations',
]

/** The skill that changes a bootstrap-owned field. Named on every one of them. */
export const BOOTSTRAP_SKILL = 'vinta-update-project-skills'

/** A path into the document: keys, and indices into sequences. */
export type SettingsPath = readonly (string | number)[]

export type SettingsEdit =
  | { readonly op: 'set'; readonly path: SettingsPath; readonly value: unknown }
  | { readonly op: 'delete'; readonly path: SettingsPath }

/**
 * One reason a candidate was refused. `code` is `<source>:<rule>` — `yaml:parse`,
 * `schema:enum`, `config:invalid_type` — so a page can tell the file's syntax,
 * the shared schema and maestro's own load apart without a second field.
 */
export interface SettingsIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

// ---------------------------------------------------------------------------
// The bundled schema
// ---------------------------------------------------------------------------

/**
 * Read once, beside this module: `src/config/` in the repo, `dist/config/` in
 * the tarball (`scripts/build.mjs` puts it there).
 */
let bundled: { readonly schema: Record<string, unknown>; readonly validate: ValidateFunction } | null =
  null

export function configSchema(): Record<string, unknown> {
  return loadBundled().schema
}

function loadBundled(): { readonly schema: Record<string, unknown>; readonly validate: ValidateFunction } {
  if (bundled !== null) return bundled
  // A path, not a `URL`: under jsdom (the UI's tests) the global `URL` is not
  // the one `node:fs` accepts.
  const file = join(dirname(fileURLToPath(import.meta.url)), CONFIG_SCHEMA_FILE)
  const schema = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  // The options `scripts/validate-schemas.mjs` compiles every schema with, so
  // the page and CI refuse the same files.
  const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true })
  // `ajv-formats` is CommonJS: under Node's ESM loader its default export is
  // the module object, whose own `default` is the function.
  const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ??
    addFormatsModule) as unknown as (instance: Ajv2020) => void
  addFormats(ajv)
  bundled = { schema, validate: ajv.compile(schema) }
  return bundled
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type SettingsRead =
  | { readonly exists: false }
  | {
      readonly exists: true
      readonly text: string
      readonly hash: string
      /** `null` when the text does not parse — the form then has nothing to draw. */
      readonly value: unknown
      readonly parses: boolean
      /** What is wrong with the file as it stands, so the page can show it on load. */
      readonly issues: readonly SettingsIssue[]
    }

export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function settingsPath(repoDir: string): string {
  return join(repoDir, PROJECT_CONFIG_FILE)
}

export function readSettings(repoDir: string): SettingsRead {
  const text = readText(repoDir)
  if (text === null) return { exists: false }
  const checked = checkText(text)
  return {
    exists: true,
    text,
    hash: hashText(text),
    value: checked.parses ? checked.value : null,
    parses: checked.parses,
    issues: checked.issues,
  }
}

function readText(repoDir: string): string | null {
  try {
    return readFileSync(settingsPath(repoDir), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SettingsRefusal('unreadable')
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface Checked {
  readonly parses: boolean
  readonly value: unknown
  readonly issues: readonly SettingsIssue[]
}

/** The whole check a save makes, on text. */
export function checkText(text: string): Checked {
  const document = parseDocument(text, { prettyErrors: false })
  const parseError = document.errors[0]
  if (parseError !== undefined) {
    // The parser's own message quotes the offending line. Its position does not.
    const line = parseError.linePos?.[0]?.line
    return {
      parses: false,
      value: null,
      issues: [
        {
          path: '',
          code: 'yaml:parse',
          message: `${PROJECT_CONFIG_FILE} is not valid YAML${line === undefined ? '' : ` (line ${line})`}`,
        },
      ],
    }
  }
  const value = document.toJS({ maxAliasCount: 100 }) as unknown
  return { parses: true, value, issues: checkValue(value) }
}

/** Both validators over a parsed value. Every message is built from the schema, never the value. */
export function checkValue(value: unknown): SettingsIssue[] {
  const issues: SettingsIssue[] = []
  const { validate } = loadBundled()
  if (!validate(value)) {
    for (const error of validate.errors ?? []) issues.push(schemaIssue(error))
  }
  const shape = ProjectConfigSchema.safeParse(value)
  if (!shape.success) {
    for (const issue of shape.error.issues) {
      issues.push({
        path: formatSettingsPath(issue.path.filter((s): s is string | number => typeof s !== 'symbol')),
        code: `config:${issue.code}`,
        // `unrecognized_keys` is the one zod v4 message that quotes input (the
        // key names); every other one states the expectation.
        message: issue.code === 'unrecognized_keys' ? 'Unrecognized key' : issue.message,
      })
    }
  }
  return dedupe(issues)
}

/**
 * Ajv's messages describe the schema (`must be equal to one of the allowed
 * values`, `must match pattern "…"`, `must have required property 'x'`) and
 * never the data. The two keywords whose offending *key* is in `params` get it
 * on the path instead, where a person looks for it.
 */
function schemaIssue(error: ErrorObject): SettingsIssue {
  const segments = pointerSegments(error.instancePath)
  const params = error.params as Record<string, unknown>
  if (error.keyword === 'additionalProperties' && typeof params['additionalProperty'] === 'string') {
    segments.push(params['additionalProperty'])
    return { path: formatSettingsPath(segments), code: 'schema:additionalProperties', message: 'is not a known field here' }
  }
  if (error.keyword === 'propertyNames' && typeof params['propertyName'] === 'string') {
    segments.push(params['propertyName'])
  }
  return {
    path: formatSettingsPath(segments),
    code: `schema:${error.keyword}`,
    message: error.message ?? 'is invalid',
  }
}

function pointerSegments(pointer: string): (string | number)[] {
  if (pointer === '') return []
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment))
}

export function formatSettingsPath(path: SettingsPath): string {
  return path.reduce<string>(
    (acc, segment) =>
      typeof segment === 'number' ? `${acc}[${segment}]` : acc === '' ? segment : `${acc}.${segment}`,
    '',
  )
}

function dedupe(issues: SettingsIssue[]): SettingsIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.path}\u0000${issue.code}\u0000${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/** A refusal with a stable code. Never the path's value or the file's text. */
export class SettingsRefusal extends Error {
  readonly code: string
  constructor(code: string) {
    super(`settings refused: ${code}`)
    this.name = 'SettingsRefusal'
    this.code = code
  }
}

/** Keys that mean something to a JS object rather than to the file. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * The form's edits applied to the file's text, keeping everything they do not
 * touch. A scalar replaced in place keeps its quoting and its comments; a
 * collection is replaced as a node. Deleting a field also drops a parent map
 * the deletion left empty, so clearing the last field of `maestro.gates.test`
 * does not leave `test: {}` behind.
 */
export function applyEdits(text: string, edits: readonly SettingsEdit[]): string {
  const document = parseDocument(text)
  if (document.errors.length > 0) throw new SettingsRefusal('unparseable')
  if (document.contents !== null && !isMap(document.contents)) throw new SettingsRefusal('not_a_mapping')
  for (const edit of edits) {
    if (edit.path.length === 0) throw new SettingsRefusal('invalid_path')
    if (edit.path.some((segment) => typeof segment === 'string' && FORBIDDEN_SEGMENTS.has(segment))) {
      throw new SettingsRefusal('invalid_path')
    }
    const head = edit.path[0]
    if (typeof head === 'string' && BOOTSTRAP_OWNED.includes(head)) throw new SettingsRefusal('bootstrap_owned')
    try {
      if (edit.op === 'set') setIn(document, edit.path, edit.value)
      else deleteIn(document, edit.path)
    } catch (error) {
      if (error instanceof SettingsRefusal) throw error
      // `yaml` names the key it could not descend into. A code says enough.
      throw new SettingsRefusal('path_conflict')
    }
  }
  return keepUntouchedLines(text, parseDocument(text).toString(STRINGIFY), document.toString(STRINGIFY))
}

/**
 * No folding (`lineWidth: 0`): a long gate command stays on its line rather
 * than being rewrapped into a folded scalar. `[a, b]` rather than `[ a, b ]`,
 * which is how the bootstrap and most people write a flow sequence.
 */
const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const

/** Past this many line pairs the merge is skipped and the re-serialised text written. */
const MAX_MERGE_CELLS = 2_000_000

/**
 * `yaml` re-serialises the whole document, and normalises things nobody
 * edited on the way: the spacing before a trailing comment, a flow
 * sequence's padding. So the edited document is diffed against the unedited
 * one *as `yaml` would print it*, and every line the edit did not change is
 * taken from the file as written instead.
 *
 * That correspondence is only sound when printing kept the file's lines one
 * for one (same count, same order — `yaml` never reorders). When it did not —
 * a multi-line flow collection, say — the re-serialised text is written as is.
 * Either way the result must mean what the edited document means, or it is not
 * used.
 */
function keepUntouchedLines(original: string, printed: string, edited: string): string {
  const written = original.split('\n')
  const before = printed.split('\n')
  const after = edited.split('\n')
  if (written.length !== before.length || before.length * after.length > MAX_MERGE_CELLS) return edited
  const matched = matchLines(before, after)
  const merged = after.map((line, index) => {
    const from = matched[index]
    return from === undefined || from < 0 ? line : (written[from] ?? line)
  })
  const result = merged.join('\n')
  const same = deepEqual(parseDocument(result).toJS(), parseDocument(edited).toJS())
  return same && parseDocument(result).errors.length === 0 ? result : edited
}

/** For each line of `b`, the line of `a` a longest common subsequence pairs it with, or -1. */
function matchLines(a: readonly string[], b: readonly string[]): number[] {
  const n = a.length
  const m = b.length
  const width = m + 1
  const table = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
    }
  }
  const matched = new Array<number>(m).fill(-1)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      matched[j] = i
      i += 1
      j += 1
    } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
      i += 1
    } else {
      j += 1
    }
  }
  return matched
}

function setIn(document: Document, path: SettingsPath, value: unknown): void {
  const existing = document.getIn(path, true)
  if (isScalar(existing) && isPlainScalar(value)) {
    // In place: the node keeps its style (`'quoted'`, `|` blocks) and comments.
    existing.value = value
    return
  }
  const node = document.createNode(value)
  if (isCollection(existing) && isCollection(node)) {
    // A replaced collection keeps the comment written above it.
    if (existing.commentBefore != null) node.commentBefore = existing.commentBefore
    if (existing.comment != null) node.comment = existing.comment
  }
  document.setIn(path, node)
}

function deleteIn(document: Document, path: SettingsPath): void {
  if (!document.hasIn(path)) return
  document.deleteIn(path)
  for (let depth = path.length - 1; depth > 0; depth -= 1) {
    const parent = document.getIn(path.slice(0, depth), true)
    if (!isMap(parent) || parent.items.length > 0) return
    document.deleteIn(path.slice(0, depth))
  }
}

function isPlainScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

// ---------------------------------------------------------------------------
// The bootstrap-owned diff
// ---------------------------------------------------------------------------

/** Which bootstrap-owned top-level fields differ between two parsed files. */
export function bootstrapChanges(before: unknown, after: unknown): string[] {
  const a = asRecord(before)
  const b = asRecord(after)
  return BOOTSTRAP_OWNED.filter((key) => !deepEqual(a[key], b[key]))
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((key) =>
    deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  )
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export type SettingsChange =
  | { readonly kind: 'edits'; readonly edits: readonly SettingsEdit[] }
  | { readonly kind: 'text'; readonly text: string }

export type Candidate =
  | { readonly ok: true; readonly text: string; readonly bootstrapChanged: readonly string[] }
  | {
      readonly ok: false
      readonly issues: readonly SettingsIssue[]
      readonly bootstrapChanged: readonly string[]
    }

/**
 * What the file would be after `change`, checked. Refuses (throws) on a
 * missing file, a stale hash, and form edits to a file that does not parse;
 * returns the issues when the result would be invalid.
 */
export function prepareChange(repoDir: string, hash: string, change: SettingsChange): Candidate {
  const current = readText(repoDir)
  if (current === null) throw new SettingsRefusal('not_bootstrapped')
  if (hashText(current) !== hash) throw new SettingsRefusal('stale')
  const before = checkText(current)
  // A file that does not parse is shown in the YAML tab and never rewritten
  // from the form: `yaml` would have to guess what the broken part meant.
  if (change.kind === 'edits' && !before.parses) throw new SettingsRefusal('unparseable')
  const text = change.kind === 'edits' ? applyEdits(current, change.edits) : change.text
  const after = checkText(text)
  const bootstrapChanged = after.parses ? bootstrapChanges(before.value, after.value) : []
  return after.issues.length === 0
    ? { ok: true, text, bootstrapChanged }
    : { ok: false, issues: after.issues, bootstrapChanged }
}

/**
 * Validates, re-checks the hash, and writes atomically. The second hash check
 * narrows the window in which a write made between the read and this save
 * would be lost to the time a rename takes.
 */
export function saveChange(repoDir: string, hash: string, change: SettingsChange): Candidate {
  const candidate = prepareChange(repoDir, hash, change)
  if (!candidate.ok) return candidate
  const current = readText(repoDir)
  if (current === null) throw new SettingsRefusal('not_bootstrapped')
  if (hashText(current) !== hash) throw new SettingsRefusal('stale')
  writeAtomic(settingsPath(repoDir), candidate.text)
  return candidate
}

/** A temporary file in the same directory, then rename — never a half-written config. */
function writeAtomic(target: string, text: string): void {
  const temporary = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, 'utf8')
    renameSync(temporary, target)
  } catch {
    rmSync(temporary, { force: true })
    throw new SettingsRefusal('write_failed')
  }
}
