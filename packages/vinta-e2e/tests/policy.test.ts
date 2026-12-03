import { describe, expect, it } from 'vitest'

import { answerRound, type Decision, type Round } from '../src/policy.ts'

const decision = (over: Partial<Decision> & Pick<Decision, 'id' | 'input'>): Decision => ({
  title: `Question ${over.id}?`,
  ...over,
})
const round = (...decisions: Decision[]): Round => ({ round: 1, groups: [{ decisions }] })
const options = (...labels: string[]) =>
  labels.map((label, at) => ({
    value: `v${at}`,
    label,
    ...(label.endsWith('*') ? { recommended: true } : {}),
  }))

describe('answerRound', () => {
  it('takes the recommended option when no rule matches', () => {
    const [answer] = answerRound(
      round(decision({ id: 'A1', input: { type: 'single', options: options('One', 'Two*') } })),
      [],
      'x',
    )
    expect(answer).toMatchObject({ kind: 'pick', values: ['v1'] })
  })

  it('takes the first option when none is recommended', () => {
    const [answer] = answerRound(
      round(
        decision({
          id: 'A1',
          input: { type: 'confirm', options: options('Looks good', 'Change') },
        }),
      ),
      [],
      'x',
    )
    expect(answer).toMatchObject({ kind: 'pick', values: ['v0'] })
  })

  it('takes every recommended option of a multi decision', () => {
    const [answer] = answerRound(
      round(decision({ id: 'A1', input: { type: 'multi', options: options('a*', 'b', 'c*') } })),
      [],
      'x',
    )
    expect(answer).toMatchObject({ kind: 'pick', values: ['v0', 'v2'] })
  })

  it('picks by label prefix, case-insensitively, when a rule matches the title', () => {
    const d = decision({
      id: 'D5',
      title: 'How should the tag filter combine tags?',
      input: {
        type: 'single',
        options: options('Todos with any*', 'Todos with all selected tags (AND)'),
      },
    })
    const [answer] = answerRound(round(d), [{ match: 'tag filter', pick: ['todos WITH ALL'] }], 'x')
    expect(answer).toMatchObject({ kind: 'pick', values: ['v1'] })
  })

  it('matches a rule by decision id too', () => {
    const d = decision({ id: 'C2', input: { type: 'single', options: options('Yes*', 'No') } })
    const [answer] = answerRound(round(d), [{ match: 'C2', pick: ['No'] }], 'x')
    expect(answer).toMatchObject({ kind: 'pick', values: ['v1'] })
  })

  it('keeps a single decision to one pick even when the rule names several', () => {
    const d = decision({ id: 'A1', input: { type: 'single', options: options('a', 'b') } })
    const [answer] = answerRound(round(d), [{ match: 'A1', pick: ['a', 'b'] }], 'x')
    expect(answer).toMatchObject({ kind: 'pick', values: ['v0'] })
  })

  it('falls back to the recommendation, with a note, when no option starts with the pick', () => {
    const d = decision({ id: 'A1', input: { type: 'single', options: options('a', 'b*') } })
    const [answer] = answerRound(round(d), [{ match: 'A1', pick: ['zzz'] }], 'x')
    expect(answer).toMatchObject({ kind: 'pick', values: ['v1'] })
    expect(answer?.kind === 'pick' && answer.note).toContain('"zzz"')
  })

  it('answers a text decision from its rule, else with the default text', () => {
    const answers = answerRound(
      round(
        decision({ id: 'B1', title: 'What is the hypothesis?', input: { type: 'text' } }),
        decision({ id: 'B2', input: { type: 'text' } }),
      ),
      [{ match: 'hypothesis', text: 'It works.' }],
      'default',
    )
    expect(answers.map((a) => (a.kind === 'text' ? a.text : null))).toEqual([
      'It works.',
      'default',
    ])
  })

  it('writes into "Something else" when a decision has no options', () => {
    const [answer] = answerRound(
      round(decision({ id: 'A1', input: { type: 'single', options: [] } })),
      [],
      'default',
    )
    expect(answer).toMatchObject({ kind: 'other', text: 'default' })
  })

  it('leaves an optional decision without options open', () => {
    const [answer] = answerRound(
      round(decision({ id: 'A1', required: false, input: { type: 'single' } })),
      [],
      'default',
    )
    expect(answer?.kind).toBe('skip')
  })

  it('uses a rule’s text as "Something else" where the decision allows it', () => {
    const d = decision({
      id: 'A1',
      input: { type: 'single', options: options('a*'), allow_other: true },
    })
    const [answer] = answerRound(round(d), [{ match: 'A1', text: 'mine' }], 'x')
    expect(answer).toMatchObject({ kind: 'other', text: 'mine' })
  })

  it('answers decisions across groups in order', () => {
    const r: Round = {
      round: 2,
      groups: [
        { decisions: [decision({ id: 'A1', input: { type: 'text' } })] },
        {
          decisions: [
            decision({ id: 'B1', input: { type: 'text' } }),
            decision({ id: 'B2', input: { type: 'text' } }),
          ],
        },
      ],
    }
    expect(answerRound(r, [], 'x').map((a) => a.decision.id)).toEqual(['A1', 'B1', 'B2'])
  })
})
