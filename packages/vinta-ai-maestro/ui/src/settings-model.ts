/**
 * How the Settings form reads the schema (§18.6), apart from React.
 *
 * The form is generated: every field on screen is a schema node and a path
 * into the file. `kindOf` decides what a node is drawn as, and is deliberately
 * conservative — a node it is not sure it can draw faithfully (`oneOf`, a
 * `$ref`, a list of objects, a value that does not match its own schema) is
 * drawn as YAML for that subtree, never as a guess that would save something
 * other than what the person meant.
 *
 * Edits are kept as the list the daemon applies (`set` / `delete` by path), in
 * order, so the server can change exactly those nodes and keep the rest of the
 * file — comments, key order, quoting — as written.
 */
import type { SettingsEdit } from '../../src/daemon/schemas.ts'

export type SchemaNode = Readonly<Record<string, unknown>>
export type Path = readonly (string | number)[]

export type FieldKind =
  | 'object'
  | 'enum'
  | 'boolean'
  | 'number'
  | 'string'
  | 'list'
  | 'enum-list'
  | 'yaml'

const SCALAR_TYPES = ['string', 'integer', 'number', 'boolean']
const UNDRAWABLE = ['$ref', 'oneOf', 'anyOf', 'allOf', 'if', 'not', '$dynamicRef']

export function kindOf(schema: SchemaNode, value: unknown): FieldKind {
  if (UNDRAWABLE.some((keyword) => keyword in schema)) return 'yaml'
  const type = schema['type']
  if (Array.isArray(type)) return 'yaml'
  if (Array.isArray(schema['enum'])) {
    return value === undefined || isScalar(value) ? 'enum' : 'yaml'
  }
  if (type === 'object' || 'properties' in schema || 'additionalProperties' in schema) {
    if (value !== undefined && !isRecord(value)) return 'yaml'
    const hasFields = isRecord(schema['properties']) && Object.keys(schema['properties']).length > 0
    const entries = entrySchemaOf(schema) !== null
    return hasFields || entries ? 'object' : 'yaml'
  }
  if (type === 'array') {
    const items = schema['items']
    if (!isRecord(items) || UNDRAWABLE.some((keyword) => keyword in items)) return 'yaml'
    if (!SCALAR_TYPES.includes(String(items['type']))) return 'yaml'
    if (value !== undefined && (!Array.isArray(value) || !value.every(isScalar))) return 'yaml'
    return Array.isArray(items['enum']) ? 'enum-list' : 'list'
  }
  if (value !== undefined && !isScalar(value)) return 'yaml'
  if (type === 'boolean') return value === undefined || typeof value === 'boolean' ? 'boolean' : 'yaml'
  if (type === 'integer' || type === 'number') {
    return value === undefined || typeof value === 'number' ? 'number' : 'yaml'
  }
  if (type === 'string' || 'const' in schema) return 'string'
  // An entry of an open map (`commands`' own keys): nothing says what it is,
  // and a string is what it holds.
  if (type === undefined && typeof value === 'string') return 'string'
  return 'yaml'
}

/**
 * Whether an object has a map's entries beyond its named fields, and what each
 * one is. `patternProperties` is tried first, per key (see `schemaForKey`);
 * this answers whether there are entries at all.
 */
export function entrySchemaOf(schema: SchemaNode): SchemaNode | null {
  const additional = schema['additionalProperties']
  if (isRecord(additional)) return additional
  if (additional === true) return {}
  const patterns = schema['patternProperties']
  if (isRecord(patterns)) {
    const first = Object.values(patterns)[0]
    if (isRecord(first)) return first
  }
  return null
}

/** The schema of one entry of a map, by key. `null` when the key is not allowed. */
export function schemaForKey(schema: SchemaNode, key: string): SchemaNode | null {
  const properties = schema['properties']
  if (isRecord(properties) && isRecord(properties[key])) return properties[key] as SchemaNode
  const patterns = schema['patternProperties']
  if (isRecord(patterns)) {
    for (const [pattern, entry] of Object.entries(patterns)) {
      if (isRecord(entry) && safeTest(pattern, key)) return entry
    }
  }
  const additional = schema['additionalProperties']
  if (isRecord(additional)) return additional
  if (additional === true || additional === undefined) return {}
  return null
}

/** The rule a new key must meet, as a pattern, for the add row to check before asking. */
export function keyPatternOf(schema: SchemaNode): string | null {
  const names = schema['propertyNames']
  if (isRecord(names) && typeof names['pattern'] === 'string') return names['pattern']
  const patterns = schema['patternProperties']
  if (isRecord(patterns)) return Object.keys(patterns)[0] ?? null
  return null
}

export function keyAllowed(schema: SchemaNode, key: string): boolean {
  if (key === '' || ['__proto__', 'constructor', 'prototype'].includes(key)) return false
  if (schemaForKey(schema, key) === null) return false
  const names = schema['propertyNames']
  if (isRecord(names) && typeof names['pattern'] === 'string' && !safeTest(names['pattern'], key)) {
    return false
  }
  return true
}

/** The named fields of an object, in the schema's order. */
export function propertiesOf(schema: SchemaNode): [string, SchemaNode][] {
  const properties = schema['properties']
  if (!isRecord(properties)) return []
  return Object.entries(properties).filter((entry): entry is [string, SchemaNode] => isRecord(entry[1]))
}

export function requiredOf(schema: SchemaNode): readonly string[] {
  const required = schema['required']
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

/** What a newly added entry starts as: the smallest value of its type. */
export function emptyValueOf(schema: SchemaNode): unknown {
  if ('default' in schema) return schema['default']
  if (Array.isArray(schema['enum'])) return schema['enum'][0]
  switch (schema['type']) {
    case 'object':
      return {}
    case 'array':
      return []
    case 'boolean':
      return false
    case 'integer':
    case 'number':
      return 0
    default:
      return ''
  }
}

// ---------------------------------------------------------------------------
// Values and edits
// ---------------------------------------------------------------------------

export function getIn(value: unknown, path: Path): unknown {
  let current = value
  for (const segment of path) {
    if (Array.isArray(current) && typeof segment === 'number') current = current[segment]
    else if (isRecord(current) && typeof segment === 'string') current = current[segment]
    else return undefined
  }
  return current
}

/** A copy of `value` with `path` set, creating maps on the way. */
export function setIn(value: unknown, path: Path, next: unknown): unknown {
  if (path.length === 0) return next
  const [head, ...rest] = path
  if (Array.isArray(value) && typeof head === 'number') {
    const copy = [...value]
    copy[head] = setIn(copy[head], rest, next)
    return copy
  }
  const record = isRecord(value) ? value : {}
  return { ...record, [String(head)]: setIn(record[String(head)], rest, next) }
}

/** A copy of `value` without `path`, dropping maps the removal left empty (as the daemon does). */
export function deleteIn(value: unknown, path: Path): unknown {
  if (path.length === 0 || !isRecord(value)) return value
  const [head, ...rest] = path
  const key = String(head)
  if (!(key in value)) return value
  const { [key]: child, ...others } = value
  if (rest.length === 0) return others
  const updated = deleteIn(child, rest)
  return isRecord(updated) && Object.keys(updated).length === 0 ? others : { ...others, [key]: updated }
}

/**
 * The edit list with `edit` appended. An earlier edit at the same path or
 * under it is dropped, because this one overwrites it; one above it stays,
 * because it is applied first and this one lands inside it.
 */
export function pushEdit(edits: readonly SettingsEdit[], edit: SettingsEdit): SettingsEdit[] {
  return [...edits.filter((earlier) => !startsWith(earlier.path, edit.path)), edit]
}

export function applyEdit(value: unknown, edit: SettingsEdit): unknown {
  return edit.op === 'set' ? setIn(value, edit.path, edit.value) : deleteIn(value, edit.path)
}

function startsWith(path: Path, prefix: Path): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment)
}

/** The daemon's path format (`maestro.gates.test.cmd`, `ci_only[0]`), for matching issues. */
export function formatPath(path: Path): string {
  return path.reduce<string>(
    (acc, segment) =>
      typeof segment === 'number' ? `${acc}[${segment}]` : acc === '' ? segment : `${acc}.${segment}`,
    '',
  )
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

function safeTest(pattern: string, key: string): boolean {
  try {
    return new RegExp(pattern, 'u').test(key)
  } catch {
    return false
  }
}
