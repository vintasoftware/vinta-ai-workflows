/**
 * Whether the Mermaid an agent wrote will draw.
 *
 * The page draws every `mermaid` fence in a round, a spec or a plan, and every
 * diagram in an architecture, with the same library. A diagram it cannot parse
 * reaches the person as a warning instead of the picture, so maestro parses
 * them when a session claims the file is ready and sends the failures back to
 * the session that wrote them.
 *
 * Parsing is all this does: nothing is rendered, so the library's sanitiser,
 * which needs a DOM that Node does not have, is replaced by a pass-through
 * before Mermaid loads. Failures carry a location and Mermaid's account of the
 * token it stopped at, never the diagram's text.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface DiagramIssue {
  /** Where the diagram is, e.g. `/decisions/0/context` or `line 41`. */
  readonly where: string
  readonly message: string
  /** The diagram's source, to tell one diagram repeated in two files apart from two diagrams. Never printed. */
  readonly source: string
}

interface Parser {
  parse(text: string): Promise<unknown>
}

let parser: Promise<Parser> | null = null
/** One parse at a time: Mermaid keeps the diagram it is parsing in module state. */
let queue: Promise<unknown> = Promise.resolve()

/** Mermaid's message for a diagram it cannot parse, shortened; null when it parses. */
export async function diagramError(source: string): Promise<string | null> {
  const mermaid = await loadParser()
  const next = queue.then(async () => {
    try {
      await mermaid.parse(source)
      return null
    } catch (error) {
      return describe(error)
    }
  })
  queue = next.catch(() => undefined)
  return next
}

/** The `mermaid` fences in a Markdown text, with the line each one opens on (1-based). */
export function mermaidFences(markdown: string): { readonly source: string; readonly line: number }[] {
  const fences: { source: string; line: number }[] = []
  const lines = markdown.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^\s{0,3}(`{3,}|~{3,})\s*mermaid\s*$/.exec(lines[i] as string)
    if (open === null) continue
    const mark = open[1] as string
    const body: string[] = []
    let j = i + 1
    while (j < lines.length && !new RegExp(`^\\s{0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`).test(lines[j] as string)) {
      body.push(lines[j] as string)
      j += 1
    }
    fences.push({ source: body.join('\n'), line: i + 1 })
    i = j
  }
  return fences
}

/** Every fence in a Markdown text that does not parse. `where` is the fence's line. */
export async function markdownDiagramIssues(markdown: string): Promise<DiagramIssue[]> {
  const issues: DiagramIssue[] = []
  for (const fence of mermaidFences(markdown)) {
    const message = await diagramError(fence.source)
    if (message !== null) issues.push({ where: `line ${fence.line}`, message, source: fence.source })
  }
  return issues
}

/**
 * Every diagram in a JSON document that does not parse: a string under a
 * `mermaid` key is a diagram's source (an architecture's `diagrams[]`), and
 * any other string is Markdown that may hold fences (a round's context,
 * explainers and replies). `where` is the JSON path, plus the fence's line
 * inside the string when it is Markdown.
 */
export async function jsonDiagramIssues(value: unknown): Promise<DiagramIssue[]> {
  const issues: DiagramIssue[] = []
  const walk = async (node: unknown, path: string, key: string | null): Promise<void> => {
    if (typeof node === 'string') {
      if (key === 'mermaid') {
        const message = await diagramError(node)
        if (message !== null) issues.push({ where: path, message, source: node })
        return
      }
      for (const issue of await markdownDiagramIssues(node)) {
        issues.push({ ...issue, where: `${path} (${issue.where})` })
      }
      return
    }
    if (Array.isArray(node)) {
      for (const [i, item] of node.entries()) await walk(item, `${path}/${i}`, null)
      return
    }
    if (node !== null && typeof node === 'object') {
      for (const [name, item] of Object.entries(node)) await walk(item, `${path}/${name}`, name)
    }
  }
  await walk(value, '', null)
  return issues
}

/** `<file>: <where>: Mermaid: <message>`, the first ten, as a claim's failures and `interview wait` print them. */
export const locateIssues = (file: string, issues: readonly DiagramIssue[]): string[] =>
  issues.slice(0, 10).map((issue) => `${file}: ${issue.where}: Mermaid: ${issue.message}`)

/**
 * Mermaid's error, cut to what locates the problem. A parse error's first
 * line is the line number and its last the token it stopped at; the lines
 * between quote the diagram, and are left out.
 */
function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  const first = lines[0] ?? 'does not parse'
  const parse = /^Parse error on line (\d+):?$/.exec(first)
  if (parse !== null) {
    const expecting = lines.find((line) => /^Expecting /.test(line))
    const got = expecting === undefined ? null : /got '([^']*)'\s*$/.exec(expecting)
    const wanted = expecting?.replace(/^Expecting /, '').replace(/,?\s*got '[^']*'\s*$/, '')
    // The parser names the end of input by its token number.
    const token = got === null ? null : got[1] === '1' || got[1] === 'EOF' ? 'end of diagram' : got[1]
    const tail = token === null ? '' : `: unexpected ${token}${wanted === undefined ? '' : `, expecting ${clip(wanted, 120)}`}`
    return `syntax error on diagram line ${parse[1]}${tail}`
  }
  if (/^Lexical error on line (\d+)/.test(first)) return clip(first.replace(/\.\s.*$/, '.'), 200)
  if (/No diagram type detected/i.test(first)) return 'no diagram type detected: the first line must name one (flowchart, sequenceDiagram, erDiagram, …)'
  return clip(first.replace(/ for text:.*$/, ''), 200)
}

const clip = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

function loadParser(): Promise<Parser> {
  parser ??= (async () => {
    const require = createRequire(import.meta.url)
    const entry = require.resolve('mermaid')
    const purify = (await import(pathToFileURL(esmEntry(createRequire(entry).resolve('dompurify'), 'dompurify')).href)) as {
      default: Record<string, unknown>
    }
    Object.assign(purify.default, {
      sanitize: (dirty: unknown) => String(dirty),
      addHook: () => {},
      removeHook: () => {},
      removeHooks: () => {},
      removeAllHooks: () => {},
    })
    const loaded = (await import(pathToFileURL(entry).href)) as {
      default: Parser & { initialize(config: Record<string, unknown>): void }
    }
    loaded.default.initialize({ startOnLoad: false, securityLevel: 'strict' })
    return loaded.default
  })()
  return parser
}

/**
 * The file `import` loads for a package that `require` resolved to `cjs`. Mermaid
 * imports DOMPurify's ESM build, a different module instance from the CommonJS
 * one, and it is that instance the pass-through has to replace.
 */
function esmEntry(cjs: string, name: string): string {
  for (let dir = dirname(cjs); dir !== dirname(dir); dir = dirname(dir)) {
    let manifest: { name?: string; exports?: Record<string, unknown>; module?: string }
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    if (manifest.name !== name) continue
    const root = manifest.exports?.['.'] as { import?: string | { default?: string } } | undefined
    const target = typeof root?.import === 'string' ? root.import : (root?.import?.default ?? manifest.module)
    return target === undefined ? cjs : join(dir, target)
  }
  return cjs
}
