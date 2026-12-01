/**
 * The scripted person: decides how to answer one interview round.
 *
 * Pure, so it is tested on its own. The flow turns the answers into clicks on
 * the interview page — answering through the page rather than the API is the
 * point, since the page is part of what the run checks.
 */
import type { AnswerRule } from './scenario.ts'

/** The slice of `interview-round.v1` the policy reads. */
export interface Round {
  round: number
  kind?: 'questions' | 'readback'
  groups: { decisions: Decision[] }[]
}

export interface Decision {
  id: string
  title: string
  required?: boolean
  input: {
    type: 'single' | 'multi' | 'text' | 'confirm'
    options?: { value: string; label: string; recommended?: boolean }[]
    allow_other?: boolean
  }
}

export type Answer =
  | { decision: Decision; kind: 'pick'; values: string[]; note?: string }
  /** A `text` decision's field, or an option list's "Something else" card. */
  | { decision: Decision; kind: 'text' | 'other'; text: string }
  /** An optional decision left open. */
  | { decision: Decision; kind: 'skip' }

export function decisionsOf(round: Round): Decision[] {
  return round.groups.flatMap((group) => group.decisions)
}

function ruleFor(decision: Decision, rules: readonly AnswerRule[]): AnswerRule | undefined {
  return rules.find(
    (rule) => decision.id === rule.match || new RegExp(rule.match, 'i').test(decision.title),
  )
}

function recommended(decision: Decision): string[] {
  const options = decision.input.options ?? []
  const marked = options.filter((option) => option.recommended === true)
  if (decision.input.type === 'multi')
    return (marked.length > 0 ? marked : options.slice(0, 1)).map((option) => option.value)
  const first = marked[0] ?? options[0]
  return first === undefined ? [] : [first.value]
}

export function answerRound(
  round: Round,
  rules: readonly AnswerRule[],
  defaultText: string,
): Answer[] {
  return decisionsOf(round).map((decision): Answer => {
    const rule = ruleFor(decision, rules)
    const options = decision.input.options ?? []

    if (decision.input.type === 'text') {
      return { decision, kind: 'text', text: rule?.text ?? defaultText }
    }
    if (options.length === 0) {
      // No options to pick: the page offers only "Something else".
      if (decision.required === false && rule?.text === undefined) return { decision, kind: 'skip' }
      return { decision, kind: 'other', text: rule?.text ?? defaultText }
    }
    if (rule?.pick !== undefined) {
      const values = rule.pick.flatMap((prefix) => {
        const wanted = prefix.toLowerCase()
        const hit = options.find((option) => option.label.toLowerCase().startsWith(wanted))
        return hit === undefined ? [] : [hit.value]
      })
      const single = decision.input.type !== 'multi'
      if (values.length > 0)
        return { decision, kind: 'pick', values: single ? values.slice(0, 1) : values }
      return {
        decision,
        kind: 'pick',
        values: recommended(decision),
        note: `no option starts with ${rule.pick.map((p) => JSON.stringify(p)).join(' or ')}; took the recommendation`,
      }
    }
    if (rule?.text !== undefined && decision.input.allow_other === true) {
      return { decision, kind: 'other', text: rule.text }
    }
    return { decision, kind: 'pick', values: recommended(decision) }
  })
}
