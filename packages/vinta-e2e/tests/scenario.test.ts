import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { vitestCounts } from '../src/app.ts'
import { loadScenario, parseScenario, textMatcher } from '../src/scenario.ts'

const SCENARIOS = readdirSync(join(import.meta.dirname, '..', 'scenarios')).filter((name) =>
  name.endsWith('.json'),
)

describe('scenarios', () => {
  it.each(SCENARIOS)('%s parses', (file) => {
    const scenario = loadScenario(file.replace(/\.json$/, ''))
    expect(scenario.name).toBe(file.replace(/\.json$/, ''))
    expect(scenario.demo.length).toBeGreaterThan(0)
  })

  it('refuses a rule that is not a regular expression', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(() => parseScenario({ ...scenario, answers: [{ match: '(', text: 'x' }] })).toThrow(
      /answers\[0\]\.match/,
    )
  })

  it('reads the bootstrap interview’s rules, and defaults them when absent', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(scenario.bootstrap.answers.some((rule) => rule.pick?.includes('Claude Code'))).toBe(true)
    const { answers: _, defaultText: __, ...plain } = scenario.bootstrap
    const parsed = parseScenario({ ...scenario, bootstrap: plain })
    expect(parsed.bootstrap.answers).toEqual([])
    expect(parsed.bootstrap.defaultText).toBe(scenario.defaultText)
    expect(() =>
      parseScenario({
        ...scenario,
        bootstrap: { ...plain, answers: [{ match: '(', pick: ['x'] }] },
      }),
    ).toThrow(/bootstrap\.answers\[0\]\.match/)
  })

  it('refuses a rule with neither pick nor text', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(() => parseScenario({ ...scenario, answers: [{ match: 'x' }] })).toThrow(
      /needs pick or text/,
    )
  })

  it('reads the architecture, and leaves it out when null or missing', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(scenario.architecture?.comment).toMatch(/storage module/)
    expect(parseScenario({ ...scenario, architecture: null }).architecture).toBeNull()
    const { architecture: _, ...without } = scenario
    expect(parseScenario(without).architecture).toBeNull()
    expect(
      parseScenario({ ...scenario, architecture: { notes: 'n', comment: null } }).architecture,
    ).toEqual({ notes: 'n', comment: null })
  })

  it('refuses an architecture without notes', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(() => parseScenario({ ...scenario, architecture: { comment: null } })).toThrow(
      /architecture\.notes/,
    )
  })

  it('refuses an unknown demo action', () => {
    const scenario = loadScenario('todos-lists-tags-due')
    expect(() => parseScenario({ ...scenario, demo: [{ do: 'eval' }] })).toThrow(/demo\[0\]\.do/)
  })
})

describe('textMatcher', () => {
  it('reads /source/flags as a regular expression', () => {
    expect(textMatcher('/new list/i')).toEqual(/new list/i)
  })

  it('leaves anything else a string', () => {
    expect(textMatcher('New list')).toBe('New list')
    expect(textMatcher('a/b')).toBe('a/b')
  })
})

describe('vitestCounts', () => {
  it('reads the summary through colour codes', () => {
    const output =
      '\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m38 passed\u001b[39m\u001b[22m (38)\n\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m306 passed\u001b[39m\u001b[22m (306)\n'
    expect(vitestCounts(output)).toEqual({ files: 38, tests: 306 })
  })

  it('reads a summary with failures', () => {
    expect(
      vitestCounts(
        ' Test Files  1 failed | 37 passed (38)\n      Tests  2 failed | 304 passed (306)\n',
      ),
    ).toEqual({ files: 37, tests: 304 })
  })

  it('has nothing to read in output without a summary', () => {
    expect(vitestCounts('error')).toEqual({ files: null, tests: null })
  })
})
