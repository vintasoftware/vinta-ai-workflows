import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { artifactDiagramFailures } from '../src/authoring/claims.ts'
import { interviewCommand } from '../src/cli/interview.ts'
import { FAILED, type Io } from '../src/cli/io.ts'
import { roundDiagramIssues } from '../src/interview/diagrams.ts'
import { InterviewRoundSchema, roundPath } from '../src/interview/index.ts'
import { diagramError, jsonDiagramIssues, markdownDiagramIssues, mermaidFences } from '../src/mermaid/check.ts'

/** Take 7's spec round: a transition text with a second `:` in it. */
const BROKEN = 'stateDiagram-v2\n  [*] --> Open: add todo\n  Open --> Done: tick "Done: <title>"\n  Done --> Open: untick'
const FINE = 'flowchart LR\n  A["Done: <title>"] --> B'

const temps: string[] = []
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-mermaid-'))
  temps.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const fenced = (source: string): string => `Before.\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nAfter.`

function round(context: string, explainer?: { path: string }): unknown {
  return InterviewRoundSchema.parse({
    schema_version: 1,
    round: 1,
    interview: { slug: 'todos', title: 'Todos', skill: 'create-spec' },
    intro: 'Round.',
    groups: [
      {
        id: 'A',
        title: 'State',
        decisions: [
          {
            id: 'A1',
            title: 'Where does a done todo go?',
            context,
            ...(explainer === undefined ? {} : { explainer }),
            input: { type: 'single', options: [{ value: 'stay', label: 'Stays', recommended: true }] },
          },
        ],
      },
    ],
  })
}

describe('the Mermaid check', () => {
  // The UI bundles the Mermaid that built it, and the check parses with the one
  // the consuming project installs. A range let them differ: e2e take 12 drew
  // BROKEN with 11.12.2 after an 11.17.2 check had passed it.
  it('parses with the same Mermaid the page draws with: one exact version', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const pinned: string = manifest.dependencies.mermaid
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/)
    const installed = createRequire(import.meta.url)('mermaid/package.json').version
    expect(installed).toBe(pinned)
  })

  it('passes a diagram that parses and names the token one that does not stopped at', async () => {
    expect(await diagramError(FINE)).toBeNull()
    expect(await diagramError('sequenceDiagram\n  A->>B: hi')).toBeNull()
    expect(await diagramError('erDiagram\n  LIST ||--o{ TODO : holds')).toBeNull()
    expect(await diagramError(BROKEN)).toMatch(/^syntax error on diagram line 3: unexpected DESCR, expecting /)
    expect(await diagramError('flowchart LR\n  A --> B{open')).toMatch(/unexpected end of diagram/)
    expect(await diagramError('not a diagram')).toMatch(/^no diagram type detected/)
  })

  it('never repeats the diagram text in what it reports', async () => {
    const message = await diagramError(BROKEN)
    expect(message).not.toContain('tick')
    expect(message).not.toContain('<title>')
  })

  it('finds fences with the line they open on, backticks or tildes', () => {
    expect(mermaidFences(`# Spec\n\n${fenced(FINE)}\n\n~~~mermaid\n${BROKEN}\n~~~\n\n\`\`\`ts\nconst a = 1\n\`\`\``)).toEqual([
      { source: FINE, line: 5 },
      { source: BROKEN, line: 12 },
    ])
  })

  it('locates failures in Markdown by line and in JSON by path', async () => {
    expect(await markdownDiagramIssues(`# Spec\n${fenced(FINE)}\n${fenced(BROKEN)}`)).toEqual([
      expect.objectContaining({ where: 'line 12' }),
    ])
    const issues = await jsonDiagramIssues({
      diagrams: [{ id: 'flow', mermaid: BROKEN }, { id: 'ok', mermaid: FINE }],
      decisions: [{ context: fenced(BROKEN) }],
    })
    expect(issues.map((issue) => issue.where)).toEqual(['/diagrams/0/mermaid', '/decisions/0/context (line 3)'])
  })
})

describe('a round and its artifacts', () => {
  it('reports a round’s fences and the Markdown explainers it points at', async () => {
    const dir = makeTemp()
    mkdirSync(join(dir, 'rounds'), { recursive: true })
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs', 'states.md'), `# States\n${fenced(BROKEN)}`)
    writeFileSync(roundPath(dir, 1), JSON.stringify(round(fenced(BROKEN), { path: 'docs/states.md' })))
    const failures = await roundDiagramIssues(dir, 1)
    expect(failures).toHaveLength(2)
    expect(failures[0]).toMatch(/^round-01\.json: \/groups\/0\/decisions\/0\/context \(line 3\): Mermaid: syntax error/)
    expect(failures[1]).toMatch(/^docs\/states\.md: line 4: Mermaid: syntax error/)

    writeFileSync(roundPath(dir, 1), JSON.stringify(round(fenced(FINE))))
    expect(await roundDiagramIssues(dir, 1)).toEqual([])
  })

  it('reports a diagram once when the rendered Markdown repeats it from the JSON', async () => {
    const repo = makeTemp()
    mkdirSync(join(repo, 'ai-plans'))
    writeFileSync(join(repo, 'ai-plans', 'a.architecture.json'), JSON.stringify({ diagrams: [{ mermaid: BROKEN }] }))
    writeFileSync(join(repo, 'ai-plans', 'A_ARCHITECTURE.md'), `# A\n${fenced(BROKEN)}`)
    writeFileSync(join(repo, 'ai-plans', 'A_SPEC.md'), `# A\n${fenced(FINE)}`)
    const context = { repoDir: repo, interviewDir: join(repo, 'iv'), plansDir: join(repo, 'ai-plans') }
    expect(
      await artifactDiagramFailures(context, ['ai-plans/a.architecture.json', 'ai-plans/A_ARCHITECTURE.md', 'ai-plans/A_SPEC.md']),
    ).toEqual([expect.stringMatching(/^ai-plans\/a\.architecture\.json: \/diagrams\/0\/mermaid: Mermaid: /)])
  })

  it('`interview wait` refuses a round whose diagram does not parse', async () => {
    const dir = makeTemp()
    mkdirSync(join(dir, 'rounds'), { recursive: true })
    writeFileSync(roundPath(dir, 1), JSON.stringify(round(fenced(BROKEN))))
    const err: string[] = []
    const io: Io = { out: () => {}, err: (line) => void err.push(line), confirm: async () => false }
    expect(await interviewCommand(['wait', '--dir', dir, '--round', '1', '--timeout', '0'], io)).toBe(FAILED)
    expect(err.join('\n')).toContain('round-01.json: /groups/0/decisions/0/context (line 3): Mermaid: syntax error')
    expect(err.join('\n')).toContain('fix them and run wait again')
  })
})
