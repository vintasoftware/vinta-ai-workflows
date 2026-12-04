/**
 * Answering an agent's question (`src/questions`), with the page's rules (ui/src/AgentQuestions.tsx)
 * on a touch screen:
 *
 * - Each option is a large target: its label, the consequence the agent wrote under it, and the one
 *   it recommends marked. **One single-choice question answers on the tap** — a Send step there is
 *   a second tap that decides nothing.
 * - **Several questions are a wizard**: one per step, Next in the thumb zone, then a review of every
 *   answer before anything is sent. Picking an option on a single-choice step moves on by itself.
 * - **Other** is always the last choice, holding a text field. On a single-choice question it is
 *   exclusive: typing selects it and clears the option, and picking an option deselects it. A
 *   question with no options is answered in the field alone.
 *
 * The answer goes up as option indices plus the person's own words, never the labels. State lives in
 * `useAgentAnswers` so the screen can put the step's buttons in its footer; it starts over when a
 * different question arrives.
 */
import { useState } from 'react'
import { Pressable, StyleSheet, TextInput, View } from 'react-native'

import { ANSWER_TEXT_LIMIT, type AgentAnswer, type AgentAsk, type AgentQuestion } from '../../../../vinta-ai-maestro/src/questions/shape.ts'
import { useTheme } from '@/theme'
import { Badge, Button } from '@/ui/controls'
import { Group, Row } from '@/ui/lists'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'

const RECOMMENDED = /\s*\(recommended\)\s*/i
const plain = (label: string): string => label.replace(RECOMMENDED, ' ').trim()

interface Choice {
  readonly picked: readonly number[]
  readonly other: boolean
  readonly text: string
}

const EMPTY: Choice = { picked: [], other: false, text: '' }

const otherOn = (question: AgentQuestion, choice: Choice): boolean => question.options.length === 0 || choice.other

function isAnswered(question: AgentQuestion, choice: Choice): boolean {
  return choice.picked.length > 0 || (otherOn(question, choice) && choice.text.trim() !== '')
}

function toAnswer(question: AgentQuestion, choice: Choice): AgentAnswer {
  const text = otherOn(question, choice) ? choice.text.trim() : ''
  // Single choice: Other replaces the option, it never rides beside one.
  const selected = question.multiSelect || text === '' ? [...choice.picked] : []
  return text === '' ? { selected } : { selected, text }
}

/** What will be sent, as a line: the options' labels, then the Other text. */
function summary(question: AgentQuestion, answer: AgentAnswer): string {
  const parts = answer.selected
    .map((i) => question.options[i]?.label)
    .filter((label): label is string => label !== undefined)
    .map(plain)
  if (answer.text !== undefined) parts.push(question.options.length === 0 ? answer.text : `Other: ${answer.text}`)
  return parts.length === 0 ? 'Not answered' : parts.join(', ')
}

export interface AgentAnswers {
  readonly ask: AgentAsk
  readonly count: number
  readonly wizard: boolean
  /** `count` is the review step. */
  readonly step: number
  readonly complete: boolean
  readonly choiceAt: (index: number) => Choice
  readonly answeredAt: (index: number) => boolean
  readonly goTo: (step: number) => void
  readonly next: () => void
  readonly choose: (index: number, option: number) => void
  readonly setOther: (index: number, on: boolean) => void
  readonly type: (index: number, text: string) => void
  readonly submit: () => void
  readonly nextIsReview: boolean
}

/** `key` names the question; a different one starts the answers over. */
export function useAgentAnswers(key: string, ask: AgentAsk, onSubmit: (answers: AgentAnswer[]) => void): AgentAnswers {
  const count = ask.questions.length
  const wizard = count > 1
  const fresh = () => ({ key, step: 0, choices: ask.questions.map(() => EMPTY) as readonly Choice[] })
  const [stored, setStored] = useState(fresh)
  const state = stored.key === key ? stored : fresh()

  const choiceAt = (index: number, from: readonly Choice[] = state.choices): Choice => from[index] ?? EMPTY
  const answeredAt = (index: number, from: readonly Choice[] = state.choices): boolean => {
    const question = ask.questions[index]
    return question !== undefined && isAnswered(question, choiceAt(index, from))
  }
  const answers = (from: readonly Choice[]): AgentAnswer[] => ask.questions.map((q, i) => toAnswer(q, choiceAt(i, from)))
  const nextStep = (from: number, choices: readonly Choice[]): number => {
    for (let i = from + 1; i < count; i += 1) if (!answeredAt(i, choices)) return i
    return count
  }
  const update = (index: number, change: (choice: Choice) => Choice, step: number = state.step): readonly Choice[] => {
    const choices = state.choices.map((c, at) => (at === index ? change(c) : c))
    setStored({ key, step, choices })
    return choices
  }

  return {
    ask,
    count,
    wizard,
    step: state.step,
    complete: ask.questions.every((_, i) => answeredAt(i)),
    choiceAt: (i) => choiceAt(i),
    answeredAt: (i) => answeredAt(i),
    goTo: (step) => setStored({ ...state, step }),
    next: () => setStored({ ...state, step: nextStep(state.step, state.choices) }),
    nextIsReview: nextStep(state.step, state.choices) === count,
    choose(index, option) {
      const multi = ask.questions[index]?.multiSelect ?? false
      if (multi) {
        update(index, (c) => ({ ...c, picked: c.picked.includes(option) ? c.picked.filter((v) => v !== option) : [...c.picked, option].sort((a, b) => a - b) }))
        return
      }
      const picked = (c: Choice): Choice => ({ ...c, picked: [option], other: false })
      const choices = state.choices.map((c, at) => (at === index ? picked(c) : c))
      if (!wizard) {
        setStored({ key, step: state.step, choices })
        onSubmit(answers(choices))
      } else update(index, picked, nextStep(index, choices))
    },
    setOther(index, on) {
      const multi = ask.questions[index]?.multiSelect ?? false
      update(index, (c) => ({ ...c, other: on, picked: on && !multi ? [] : c.picked }))
    },
    type(index, text) {
      const multi = ask.questions[index]?.multiSelect ?? false
      update(index, (c) => ({ text, other: true, picked: multi ? c.picked : [] }))
    },
    submit: () => onSubmit(answers(state.choices)),
  }
}

/** The step in view: the question, or the review. */
export function AgentQuestionBody({ state, disabled }: { readonly state: AgentAnswers; readonly disabled: boolean }) {
  const { ask, wizard, step, count } = state
  if (wizard && step === count) {
    return (
      <View style={{ gap: 12 }}>
        <Text variant="subhead" color="muted">
          The agent gets these as one message, in the same session, and picks up where it stopped.
        </Text>
        <Group title="Your answers">
          {ask.questions.map((question, index) => (
            <Row
              key={index}
              title={question.header}
              subtitle={summary(question, toAnswer(question, state.choiceAt(index)))}
              onPress={() => state.goTo(index)}
              accessibilityLabel={`${question.header}: ${summary(question, toAnswer(question, state.choiceAt(index)))}. Change`}
            />
          ))}
        </Group>
      </View>
    )
  }
  const index = wizard ? step : 0
  const question = ask.questions[index]
  if (question === undefined) return null
  return <QuestionStep question={question} index={index} total={count} choice={state.choiceAt(index)} disabled={disabled} state={state} />
}

/** The step's buttons, for the screen's footer. */
export function AgentQuestionFooter({ state, busy, disabled }: { readonly state: AgentAnswers; readonly busy: boolean; readonly disabled: boolean }) {
  const { wizard, step, count } = state
  if (!wizard) {
    return <Button title="Send answer" size="lg" loading={busy} disabled={disabled || !state.complete} onPress={state.submit} />
  }
  if (step === count) {
    return (
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Back" size="lg" variant="outline" disabled={busy} onPress={() => state.goTo(count - 1)} />
        <Button title="Send answers" size="lg" flex loading={busy} disabled={disabled || !state.complete} onPress={state.submit} />
      </View>
    )
  }
  return (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <Button title="Back" size="lg" variant="outline" disabled={busy || step === 0} onPress={() => state.goTo(step - 1)} />
      <Button title={state.nextIsReview ? 'Review answers' : 'Next question'} size="lg" flex disabled={busy || !state.answeredAt(step)} onPress={state.next} />
    </View>
  )
}

function QuestionStep({
  question,
  index,
  total,
  choice,
  disabled,
  state,
}: {
  readonly question: AgentQuestion
  readonly index: number
  readonly total: number
  readonly choice: Choice
  readonly disabled: boolean
  readonly state: AgentAnswers
}) {
  const { colors, radius } = useTheme()
  const multi = question.multiSelect
  const other = otherOn(question, choice)
  const field = (
    <TextInput
      value={choice.text}
      onChangeText={(text) => state.type(index, text)}
      editable={!disabled}
      maxLength={ANSWER_TEXT_LIMIT}
      multiline
      placeholder={question.options.length === 0 ? 'Type your answer' : multi ? 'Add something no option covers' : 'Answer in your own words instead'}
      placeholderTextColor={colors.mutedForeground}
      accessibilityLabel={question.options.length === 0 ? `Your answer to ${question.header}` : `Other answer to ${question.header}`}
      style={[styles.field, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background, borderRadius: radius + 4 }]}
    />
  )
  return (
    <View style={{ gap: 12 }} accessibilityRole={multi ? undefined : 'radiogroup'} accessibilityLabel={question.header}>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Badge tone="attention" label={question.header} />
          <Text variant="footnote" color="muted">
            {total > 1 ? `Question ${index + 1} of ${total} · ` : ''}
            {question.options.length === 0 ? 'answer in words' : multi ? 'pick any' : 'pick one'}
          </Text>
        </View>
        <Markdown source={question.question} variant="headline" />
      </View>
      {question.options.length === 0
        ? field
        : question.options.map((option, at) => {
            const on = choice.picked.includes(at)
            const recommended = RECOMMENDED.test(option.label)
            const label = plain(option.label)
            return (
              <Pressable
                key={at}
                accessibilityRole={multi ? 'checkbox' : 'radio'}
                accessibilityState={{ checked: on, disabled }}
                accessibilityLabel={recommended ? `${label}, recommended` : label}
                accessibilityHint={option.description}
                disabled={disabled}
                onPress={() => state.choose(index, at)}
                style={({ pressed }) => [
                  styles.option,
                  { borderRadius: radius + 8, borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.accent : colors.card },
                  on && { borderWidth: 2 },
                  (pressed || disabled) && { opacity: disabled ? 0.5 : 0.8 },
                ]}
              >
                <Mark multi={multi} on={on} />
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Text variant="callout" weight="600">
                      {label}
                    </Text>
                    {recommended && <Badge tone="ok" label="Recommended" />}
                  </View>
                  {option.description !== undefined && (
                    <Text variant="footnote" color="muted">
                      {option.description}
                    </Text>
                  )}
                </View>
              </Pressable>
            )
          })}
      {question.options.length > 0 && (
        <View style={[styles.option, { flexDirection: 'column', alignItems: 'stretch', borderRadius: radius + 8, borderColor: other ? colors.primary : colors.border, borderStyle: other ? 'solid' : 'dashed', backgroundColor: other ? colors.accent : colors.card }, other && { borderWidth: 2 }]}>
          <Pressable
            accessibilityRole={multi ? 'checkbox' : 'radio'}
            accessibilityState={{ checked: other, disabled }}
            accessibilityLabel="Other"
            disabled={disabled}
            onPress={() => state.setOther(index, multi ? !other : true)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 32 }}
          >
            <Mark multi={multi} on={other} />
            <Text variant="callout" weight="600">
              Other
            </Text>
          </Pressable>
          {field}
        </View>
      )}
    </View>
  )
}

/** The radio dot or checkbox square, so the selection reads without colour. */
function Mark({ multi, on }: { readonly multi: boolean; readonly on: boolean }) {
  const { colors } = useTheme()
  return (
    <View
      style={[
        styles.mark,
        { borderRadius: multi ? 5 : 11, borderColor: on ? colors.primary : colors.line, backgroundColor: on ? colors.primary : 'transparent' },
      ]}
    >
      {on && <View style={{ width: 8, height: 8, borderRadius: multi ? 2 : 4, backgroundColor: colors.primaryForeground }} />}
    </View>
  )
}

const styles = StyleSheet.create({
  option: { minHeight: 56, flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 14, borderWidth: 1 },
  mark: { width: 22, height: 22, borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  field: { minHeight: 44, maxHeight: 160, borderWidth: 1, paddingHorizontal: 12, paddingTop: 11, paddingBottom: 11, fontSize: 16, marginTop: 8 },
})
