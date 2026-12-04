/**
 * A scenario: everything that varies between e2e runs — the feature, what the
 * scripted person answers, and the demo that proves the built app works.
 *
 * Scenarios are JSON under `scenarios/` so a maintainer can write one without
 * touching the harness. `parseScenario` checks the shape by hand rather than
 * through a schema library: the package stays at one runtime dependency.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Where on a page. `name`, `text` and `label` match as substrings unless
 * `exact`; written as `/source/flags` they are regular expressions, which is
 * how a demo tolerates the wording an agent picked.
 */
export type Target =
  | { role: string; name?: string; exact?: boolean; nth?: number }
  | { text: string; exact?: boolean; nth?: number }
  | { label: string; exact?: boolean; nth?: number }
  | { placeholder: string; nth?: number }
  | { css: string; nth?: number }

export type DemoStep =
  | { do: 'goto'; path: string }
  | { do: 'click' | 'check' | 'uncheck'; target: Target }
  | { do: 'fill'; target: Target; value: string }
  | { do: 'type'; target: Target; text: string }
  | { do: 'press'; key: string }
  | { do: 'wait'; ms: number }
  | { do: 'caption'; text: string }
  | { do: 'expect'; target: Target; state?: 'visible' | 'hidden' | 'checked' }
  /** Stops the app's server and starts it again: what persists must survive this. */
  | { do: 'restart' }

/**
 * How the scripted person answers a decision whose title (or id) matches
 * `match`, a case-insensitive regular expression. `pick` names options by label
 * prefix; `text` answers a free-text decision or an option list's "Something
 * else". Decisions no rule matches get the agent's recommended options.
 */
export interface AnswerRule {
  match: string
  pick?: string[]
  text?: string
}

export interface Scenario {
  name: string
  title: string
  subtitle: string
  /** A directory under `templates/` overlaid on the scaffold. */
  template: 'react-router'
  /** The model every authoring session and the bootstrap agent run on. */
  model: string
  bootstrap: {
    /** The project's directory name, which bootstrap records as `project.name`. */
    project: string
    /** Interview answers for the headless bootstrap agent, one per line. */
    decisions: string[]
    /**
     * How the scripted person answers the bootstrap's own interview on the
     * page, when Maestro Desktop sets the project up (`--desktop`). Decisions
     * no rule matches get the agent's recommendation, as in `answers`.
     */
    answers: AnswerRule[]
    /** What a free-text bootstrap decision no rule covers gets. */
    defaultText: string
  }
  spec: { prompt: string }
  /** Null skips the prototype: the plan is generated from the spec alone. */
  prototype: { notes: string; feedback: string | null } | null
  /**
   * Null skips the architecture: the plan is generated without one. `comment`
   * is left on the architecture's first decision and sent to the agent before
   * approving; null approves it as written.
   */
  architecture: { notes: string; comment: string | null } | null
  plan: { notes: string }
  answers: AnswerRule[]
  /** What a free-text decision no rule covers gets. */
  defaultText: string
  expect: {
    /** At least one wave must run two or more phases at the same time. */
    parallelWave: boolean
    maxRunMinutes: number
  }
  demo: DemoStep[]
}

const SCENARIOS_DIR = join(import.meta.dirname, '..', 'scenarios')

export function loadScenario(name: string): Scenario {
  const path = join(SCENARIOS_DIR, `${name}.json`)
  return parseScenario(JSON.parse(readFileSync(path, 'utf8')), path)
}

const DEMO_ACTIONS = new Set([
  'goto',
  'click',
  'check',
  'uncheck',
  'fill',
  'type',
  'press',
  'wait',
  'caption',
  'expect',
  'restart',
])

export function parseScenario(value: unknown, where = 'scenario'): Scenario {
  const fail = (path: string, problem: string): never => {
    throw new Error(`${where}: ${path} ${problem}`)
  }
  const object = (v: unknown, path: string): Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : fail(path, 'must be an object')
  const string = (v: unknown, path: string): string =>
    typeof v === 'string' && v.trim() !== '' ? v : fail(path, 'must be a non-empty string')
  const strings = (v: unknown, path: string): string[] =>
    Array.isArray(v)
      ? v.map((item, at) => string(item, `${path}[${at}]`))
      : fail(path, 'must be an array of strings')

  const root = object(value, '$')
  const bootstrap = object(root.bootstrap, 'bootstrap')
  const spec = object(root.spec, 'spec')
  const plan = object(root.plan, 'plan')
  const expect = object(root.expect, 'expect')
  if (root.template !== 'react-router') fail('template', 'must be "react-router"')

  let prototype: Scenario['prototype'] = null
  if (root.prototype !== null) {
    const raw = object(root.prototype, 'prototype')
    prototype = {
      notes: string(raw.notes, 'prototype.notes'),
      feedback: raw.feedback === null ? null : string(raw.feedback, 'prototype.feedback'),
    }
  }

  let architecture: Scenario['architecture'] = null
  if (root.architecture !== undefined && root.architecture !== null) {
    const raw = object(root.architecture, 'architecture')
    architecture = {
      notes: string(raw.notes, 'architecture.notes'),
      comment: raw.comment === null ? null : string(raw.comment, 'architecture.comment'),
    }
  }

  const parseRules = (raw: unknown, path: string): AnswerRule[] =>
    (Array.isArray(raw) ? raw : fail(path, 'must be an array')).map((item, at): AnswerRule => {
      const rule = object(item, `${path}[${at}]`)
      const match = string(rule.match, `${path}[${at}].match`)
      try {
        new RegExp(match, 'i')
      } catch {
        fail(`${path}[${at}].match`, 'is not a valid regular expression')
      }
      if (rule.pick === undefined && rule.text === undefined)
        fail(`${path}[${at}]`, 'needs pick or text')
      return {
        match,
        ...(rule.pick === undefined ? {} : { pick: strings(rule.pick, `${path}[${at}].pick`) }),
        ...(rule.text === undefined ? {} : { text: string(rule.text, `${path}[${at}].text`) }),
      }
    })
  const rules = parseRules(root.answers, 'answers')

  const demo = Array.isArray(root.demo) ? root.demo : fail('demo', 'must be an array')
  for (const [at, raw] of demo.entries()) {
    const step = object(raw, `demo[${at}]`)
    if (typeof step.do !== 'string' || !DEMO_ACTIONS.has(step.do))
      fail(`demo[${at}].do`, `must be one of ${[...DEMO_ACTIONS].join(', ')}`)
    if ('target' in step) object(step.target, `demo[${at}].target`)
  }

  const minutes = expect.maxRunMinutes
  if (typeof minutes !== 'number' || !(minutes > 0))
    fail('expect.maxRunMinutes', 'must be a positive number')

  return {
    name: string(root.name, 'name'),
    title: string(root.title, 'title'),
    subtitle: string(root.subtitle, 'subtitle'),
    template: 'react-router',
    model: string(root.model, 'model'),
    bootstrap: {
      project: string(bootstrap.project, 'bootstrap.project'),
      decisions: strings(bootstrap.decisions, 'bootstrap.decisions'),
      answers:
        bootstrap.answers === undefined ? [] : parseRules(bootstrap.answers, 'bootstrap.answers'),
      defaultText:
        bootstrap.defaultText === undefined
          ? string(root.defaultText, 'defaultText')
          : string(bootstrap.defaultText, 'bootstrap.defaultText'),
    },
    spec: { prompt: string(spec.prompt, 'spec.prompt') },
    prototype,
    architecture,
    plan: { notes: string(plan.notes, 'plan.notes') },
    answers: rules,
    defaultText: string(root.defaultText, 'defaultText'),
    expect: { parallelWave: expect.parallelWave === true, maxRunMinutes: minutes as number },
    demo: demo as DemoStep[],
  }
}

/** `/source/flags` → a RegExp; anything else stays a string. */
export function textMatcher(value: string): string | RegExp {
  const literal = /^\/(.+)\/([dgimsuy]*)$/.exec(value)
  return literal === null ? value : new RegExp(literal[1] ?? '', literal[2])
}
