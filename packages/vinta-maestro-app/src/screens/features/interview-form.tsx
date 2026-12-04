/**
 * One interview round as a form on a phone: one decision at a time (the default) or the whole
 * round as one scrolled list, options as large selectable rows, free text where the round allows
 * it, questions for the agent, a note per decision and for the round, then a review and submit.
 *
 * The rules are maestro's own `interview-model.ts` (what "answered" means, what blocks a submit,
 * the answers' shape), and the payload is checked against `interview-answers.v1` before it is sent.
 * The draft is kept in memory for this app session only: it is the person's words about the
 * project, so it is never written to storage (unlike the page, which keeps it in the browser).
 */
import { Stack, router } from 'expo-router'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, Switch, View, type ScrollViewInstance } from 'react-native'

import { InterviewAnswersSchema, type Decision, type Explainer, type InterviewAnswers, type InterviewRound, type Option, type Reply } from '../../../../vinta-ai-maestro/src/interview/document.ts'
import {
  answerOf,
  EMPTY_DRAFT,
  firstOpen,
  flatten,
  fromAnswers,
  hasValue,
  isDone,
  missing,
  offersOther,
  pick,
  questionId,
  toAnswers,
  typeOther,
  waive,
  type Draft,
  type DraftAnswer,
  type Placed,
} from '../../../../vinta-ai-maestro/ui/src/interview-model.ts'
import { useMaestro } from '@/api/maestro'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { useTheme, type Tone } from '@/theme'
import { Composer } from '@/ui/chat'
import { Badge, Button, Segments } from '@/ui/controls'
import { Icon } from '@/ui/icon'
import { Pane, Screen, Sheet, SplitView, useLayout, useReadOnly } from '@/ui/layout'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { codeOf, isForbidden, refusalText, sessionHref } from './model'
import { Field } from './parts'

/** Interview refusals the page explains (`ui/src/Interview.tsx`). */
const REFUSALS: Readonly<Record<string, string>> = {
  already_submitted: 'This round was already submitted, from another device or the computer.',
  unknown_round: 'The server no longer has this round.',
  invalid_round: 'The round file is no longer valid. Message the agent to fix it.',
  invalid_answers: 'The server refused the answers. Pull to refresh and try again.',
  round_mismatch: 'The server refused the answers. Pull to refresh and try again.',
  unknown_decision: 'The round changed under this screen. Pull to refresh and answer again.',
}

const TAG_TONE: Readonly<Record<'neutral' | 'warn' | 'ok', Tone>> = { neutral: 'idle', warn: 'wait', ok: 'ok' }
const WAIVE_LABEL = 'Not applicable to this feature — skip this decision'

/** Drafts by daemon, session, interview and round. Memory only; gone when the app is. */
const drafts = new Map<string, Draft>()

type Mode = 'one' | 'all'

export function RoundForm({
  sessionId,
  round,
  answered,
  submitted,
  current,
  picker,
  onRefresh,
  onOpenRound,
}: {
  readonly sessionId: string
  readonly round: InterviewRound
  readonly answered: boolean
  readonly submitted: InterviewAnswers | null
  /** The round the server has open, if any. */
  readonly current: number | null
  readonly picker: ReactNode
  readonly onRefresh: () => Promise<unknown>
  readonly onOpenRound: (round: number) => void
}) {
  const { daemon } = useMaestro()
  const { tablet } = useLayout()
  const offline = useReadOnly()
  const { colors } = useTheme()
  const placed = useMemo(() => flatten(round), [round])
  const locked = answered
  const key = `${daemon?.id ?? 'none'}:${sessionId}:${round.interview.slug}:${round.round}`
  const [draft, setDraft] = useState<Draft>(() => (submitted !== null ? fromAnswers(submitted) : (drafts.get(key) ?? EMPTY_DRAFT)))
  const [mode, setMode] = useState<Mode>('one')
  const [index, setIndex] = useState(() => (locked ? 0 : firstOpen(placed, draft)))
  const [reviewing, setReviewing] = useState(false)
  const [showMissing, setShowMissing] = useState(false)
  const [railOpen, setRailOpen] = useState(false)
  const [asking, setAsking] = useState<{ readonly decision: Decision | null } | null>(null)
  const [failure, setFailure] = useState<{ readonly text: string; readonly forbidden: boolean } | null>(null)
  const [sent, setSent] = useState(false)
  const scroll = useRef<ScrollViewInstance>(null)
  const submit = useDaemonMutation((c, args: { readonly n: number; readonly answers: InterviewAnswers }) => c.authoring.interview(sessionId).submit(args.n, args.answers), [['authoring']])

  useEffect(() => {
    if (!locked) drafts.set(key, draft)
  }, [draft, key, locked])

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false })
  }, [index, reviewing, mode])

  const open = missing(placed, draft)
  const missingIds = new Set((showMissing ? open : []).map((p) => p.decision.id))
  const done = placed.filter(({ decision }) => isDone(decision, answerOf(draft, decision))).length
  const decisionIds = new Set(placed.map((p) => p.decision.id))
  const replies = round.replies ?? []
  const generalReplies = replies.filter((r) => r.decision_id === undefined || !decisionIds.has(r.decision_id))

  const update = (decision: Decision, change: (answer: DraftAnswer) => DraftAnswer) => {
    if (locked) return
    setDraft((before) => ({ ...before, answers: { ...before.answers, [decision.id]: change(answerOf(before, decision)) } }))
  }
  const ask = (decisionId: string | null, body: string) => {
    const text = body.trim()
    if (text === '' || locked) return
    setDraft((before) => ({ ...before, questions: [...before.questions, { id: questionId(), decision_id: decisionId, body: text }] }))
  }
  const unask = (id: string) => {
    if (!locked) setDraft((before) => ({ ...before, questions: before.questions.filter((q) => q.id !== id) }))
  }
  const go = (to: number) => {
    setReviewing(false)
    setIndex(Math.max(0, Math.min(placed.length - 1, to)))
  }

  const send = async () => {
    setFailure(null)
    if (open.length > 0) {
      setShowMissing(true)
      setFailure({ text: `Answer or skip ${open.length === 1 ? 'the highlighted decision' : `the ${open.length} highlighted decisions`} first.`, forbidden: false })
      if (mode === 'one') go(open[0]?.index ?? 0)
      return
    }
    const parsed = InterviewAnswersSchema.safeParse(toAnswers(round, placed, draft))
    if (!parsed.success) {
      setFailure({ text: 'These answers don’t fit the interview-answers schema, so nothing was sent. Pull to refresh and try again.', forbidden: false })
      return
    }
    try {
      await submit.mutateAsync({ n: round.round, answers: parsed.data })
      setSent(true)
      drafts.delete(key)
      await onRefresh()
    } catch (error) {
      const code = codeOf(error)
      setFailure({ text: (code === null ? undefined : REFUSALS[code]) ?? refusalText(error), forbidden: isForbidden(error) })
    }
  }

  if (placed.length === 0) {
    return (
      <Screen onRefresh={onRefresh}>
        {picker}
        <Notice tone="wait" icon="info" title="Nothing to decide in this round">
          The agent wrote a round with no decisions. Message it from the session to add some.
        </Notice>
      </Screen>
    )
  }

  const current0 = placed[index] ?? (placed[0] as Placed)
  const decisionView = (p: Placed) => (
    <DecisionView
      key={p.decision.id}
      sessionId={sessionId}
      placed={p}
      total={placed.length}
      answer={answerOf(draft, p.decision)}
      replies={replies.filter((r) => r.decision_id === p.decision.id)}
      questions={draft.questions.filter((q) => q.decision_id === p.decision.id)}
      locked={locked}
      flagged={missingIds.has(p.decision.id)}
      onChange={(change) => update(p.decision, change)}
      onAsk={() => setAsking({ decision: p.decision })}
      onUnask={unask}
    />
  )

  const submittedNotice = locked && (
    <Notice tone="ok" icon="ok" title={`Round ${round.round} was submitted${submitted?.submitted_at === undefined ? '' : ` ${new Date(submitted.submitted_at).toLocaleString()}`}`}>
      {current !== null && current !== round.round
        ? `Round ${current} is open.`
        : 'It is with the agent, which writes the next round or the spec. This screen moves to the next round when it is ready.'}
    </Notice>
  )
  const intro = (
    <>
      {round.intro !== undefined && (
        <Section title="From the agent">
          <Markdown source={round.intro} />
        </Section>
      )}
      {round.kind === 'readback' && round.summary !== undefined && (
        <Section title="Read-back of what was decided">
          <Markdown source={round.summary} />
        </Section>
      )}
    </>
  )

  const review = (
    <View style={{ gap: 16 }}>
      <Text variant="subhead" color="muted">
        Round {round.round} of “{round.interview.title}”. The agent reads these and writes the next round, or the spec.
      </Text>
      {placed.map((p) => (
        <AnswerCard
          key={p.decision.id}
          placed={p}
          answer={answerOf(draft, p.decision)}
          flagged={missingIds.has(p.decision.id)}
          onPress={() => {
            setMode('one')
            go(p.index)
          }}
        />
      ))}
      {generalReplies.length > 0 && (
        <Section title="Agent replies">
          <View style={{ gap: 12 }}>
            {generalReplies.map((reply, at) => (
              <ReplyView key={at} reply={reply} />
            ))}
          </View>
        </Section>
      )}
      <QuestionList
        title="General questions for the agent"
        askLabel="Ask the agent a question"
        questions={draft.questions.filter((q) => q.decision_id === null || q.decision_id === undefined)}
        locked={locked}
        onAsk={() => setAsking({ decision: null })}
        onUnask={unask}
      />
      <View style={{ gap: 6 }}>
        <Text variant="footnote" color="muted">
          A note for the whole round (optional)
        </Text>
        <Field
          label="A note for the whole round"
          placeholder="Context the agent should carry into the spec"
          value={draft.general_note}
          onChangeText={(general_note) => !locked && setDraft((before) => ({ ...before, general_note }))}
          multiline
          editable={!locked}
        />
      </View>
    </View>
  )

  const failureBox =
    failure === null ? null : (
      <Notice tone="error" icon={failure.forbidden ? 'computer' : 'error'} title={failure.forbidden ? 'Use the computer' : 'Not submitted'}>
        {failure.text}
      </Notice>
    )

  const submitBar = locked ? (
    current !== null && current !== round.round ? (
      <Button title={`Open round ${current}`} icon="interview" size="lg" onPress={() => onOpenRound(current)} />
    ) : (
      <Button title="Back to the session" variant="outline" size="lg" onPress={() => router.replace(sessionHref(sessionId))} />
    )
  ) : (
    <>
      {offline && (
        <Text variant="footnote" color="muted" align="center">
          Offline: your answers stay on this screen until you reconnect.
        </Text>
      )}
      <Button
        title={`Submit round ${round.round}`}
        icon="send"
        size="lg"
        disabled={offline || submit.isPending || sent}
        loading={submit.isPending || sent}
        accessibilityHint={open.length > 0 ? `${open.length} decision${open.length === 1 ? '' : 's'} still open` : undefined}
        onPress={() => void send()}
      />
    </>
  )

  const last = index >= placed.length - 1
  const stepBar = (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <Button title="Back" icon="chevronLeft" variant="outline" size="lg" disabled={index === 0} onPress={() => go(index - 1)} />
      <Button title={last ? 'Review answers' : 'Next'} size="lg" flex onPress={() => (last ? setReviewing(true) : go(index + 1))} />
    </View>
  )

  const rail = (
    <Rail
      placed={placed}
      draft={draft}
      index={reviewing ? -1 : index}
      missingIds={missingIds}
      onGo={(to) => {
        setRailOpen(false)
        go(to)
      }}
      onReview={() => {
        setRailOpen(false)
        setReviewing(true)
      }}
    />
  )

  const progress = (
    <Pressable
      onPress={tablet ? undefined : () => setRailOpen(true)}
      disabled={tablet}
      accessibilityRole="button"
      accessibilityLabel={`${done} of ${placed.length} decided. Shows every decision.`}
      style={styles.progress}
    >
      <View style={styles.bars}>
        {placed.map((p) => {
          const a = answerOf(draft, p.decision)
          const color = missingIds.has(p.decision.id) ? colors.destructive : isDone(p.decision, a) ? colors.success : p.index === index && !reviewing ? colors.primary : colors.muted
          return <View key={p.decision.id} style={[styles.bar, { backgroundColor: color }]} />
        })}
      </View>
      <Text variant="footnote" color="muted" numberOfLines={1}>
        {reviewing ? `${done} of ${placed.length} decided · review` : `${index + 1} of ${placed.length} · ${current0.group.title}`}
      </Text>
    </Pressable>
  )

  const header = (
    <View style={[styles.header, { borderBottomColor: colors.border }]}>
      <Segments<Mode>
        value={mode}
        items={[
          { id: 'one', label: 'One at a time' },
          { id: 'all', label: 'All decisions' },
        ]}
        onChange={(m) => {
          setMode(m)
          setReviewing(false)
        }}
      />
      {mode === 'one' && progress}
    </View>
  )

  let body: ReactNode
  let footer: ReactNode
  if (mode === 'all') {
    body = (
      <>
        {picker}
        {submittedNotice}
        {intro}
        {placed.map((p) => (
          <View key={p.decision.id} style={{ gap: 12 }}>
            {p.inGroup === 0 && (
              <Text variant="overline" color="muted" accessibilityRole="header">
                {p.group.title}
              </Text>
            )}
            {decisionView(p)}
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
          </View>
        ))}
        {review}
        {failureBox}
      </>
    )
    footer = submitBar
  } else if (reviewing) {
    body = (
      <>
        {picker}
        {submittedNotice}
        {review}
        {failureBox}
      </>
    )
    footer = submitBar
  } else {
    body = (
      <>
        {picker}
        {submittedNotice}
        {index === 0 && intro}
        {decisionView(current0)}
        {failureBox}
      </>
    )
    footer = stepBar
  }

  const sheets = (
    <>
      <Sheet visible={railOpen} title={`Round ${round.round} · ${placed.length} decision${placed.length === 1 ? '' : 's'}`} onClose={() => setRailOpen(false)}>
        {rail}
      </Sheet>
      {asking !== null && (
        <AskSheet
          decision={asking.decision}
          questions={draft.questions.filter((q) => (asking.decision === null ? q.decision_id === null || q.decision_id === undefined : q.decision_id === asking.decision.id))}
          locked={locked}
          onAsk={(body) => ask(asking.decision?.id ?? null, body)}
          onUnask={unask}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  )

  const title = round.kind === 'readback' ? 'Read-back' : round.interview.title
  const pane = (
    <Pane scrollRef={scroll} onRefresh={onRefresh} footer={footer}>
      {body}
    </Pane>
  )
  return (
    <Screen scroll={false} header={header}>
      <Stack.Screen options={{ title }} />
      {tablet && mode === 'one' ? <SplitView list={<Pane>{rail}</Pane>} detail={pane} /> : pane}
      {sheets}
    </Screen>
  )
}

// ---------------------------------------------------------------------------

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  const { colors, radius } = useTheme()
  return (
    <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: radius + 4 }]}>
      <Text variant="overline" color="muted" accessibilityRole="header">
        {title}
      </Text>
      {children}
    </View>
  )
}

type Mark = 'done' | 'waived' | 'open' | 'missing'

function markOf(decision: Decision, answer: DraftAnswer, flagged: boolean): Mark {
  if (flagged) return 'missing'
  if (answer.status === 'waived') return 'waived'
  return isDone(decision, answer) ? 'done' : 'open'
}

function MarkIcon({ mark }: { readonly mark: Mark }) {
  const { tones, colors } = useTheme()
  if (mark === 'done') return <Icon name="ok" size={18} color={tones.ok.strong} />
  if (mark === 'waived') return <Icon name="close" size={16} color={colors.mutedForeground} />
  if (mark === 'missing') return <Icon name="error" size={18} color={tones.error.strong} />
  return <View style={[styles.hollow, { borderColor: colors.line }]} />
}

const MARK_LABEL: Readonly<Record<Mark, string>> = { done: 'answered', waived: 'not applicable', open: 'open', missing: 'still open' }

function Rail({
  placed,
  draft,
  index,
  missingIds,
  onGo,
  onReview,
}: {
  readonly placed: readonly Placed[]
  readonly draft: Draft
  readonly index: number
  readonly missingIds: ReadonlySet<string>
  readonly onGo: (index: number) => void
  readonly onReview: () => void
}) {
  const { colors, radius } = useTheme()
  return (
    <View style={{ gap: 4 }} accessibilityLabel="Decisions">
      {placed.map((p) => {
        const mark = markOf(p.decision, answerOf(draft, p.decision), missingIds.has(p.decision.id))
        const active = p.index === index
        return (
          <View key={p.decision.id} style={{ gap: 4 }}>
            {p.inGroup === 0 && (
              <Text variant="overline" color="muted" style={{ paddingHorizontal: 12, paddingTop: p.index === 0 ? 0 : 12 }} accessibilityRole="header">
                {p.group.title}
              </Text>
            )}
            <Pressable
              onPress={() => onGo(p.index)}
              accessibilityRole="button"
              accessibilityLabel={`${p.decision.short ?? p.decision.title}, ${MARK_LABEL[mark]}`}
              accessibilityState={{ selected: active }}
              style={({ pressed }) => [styles.railRow, { borderRadius: radius + 4 }, (active || pressed) && { backgroundColor: colors.accent }]}
            >
              <MarkIcon mark={mark} />
              <Text variant="subhead" weight={active ? '600' : undefined} style={{ flex: 1 }} numberOfLines={2}>
                {p.decision.short ?? p.decision.title}
              </Text>
              <Text variant="caption" color="muted">
                {p.decision.id}
              </Text>
            </Pressable>
          </View>
        )
      })}
      <Pressable onPress={onReview} accessibilityRole="button" accessibilityState={{ selected: index === -1 }} style={({ pressed }) => [styles.railRow, { borderRadius: radius + 4 }, (index === -1 || pressed) && { backgroundColor: colors.accent }]}>
        <Icon name="review" size={18} color={colors.primary} />
        <Text variant="subhead" weight="600" color="primary">
          Review and submit
        </Text>
      </Pressable>
    </View>
  )
}

function DecisionView({
  sessionId,
  placed,
  total,
  answer,
  replies,
  questions,
  locked,
  flagged,
  onChange,
  onAsk,
  onUnask,
}: {
  readonly sessionId: string
  readonly placed: Placed
  readonly total: number
  readonly answer: DraftAnswer
  readonly replies: readonly Reply[]
  readonly questions: Draft['questions']
  readonly locked: boolean
  readonly flagged: boolean
  readonly onChange: (change: (answer: DraftAnswer) => DraftAnswer) => void
  readonly onAsk: () => void
  readonly onUnask: (id: string) => void
}) {
  const { colors, tones } = useTheme()
  const { decision, group } = placed
  const waived = answer.status === 'waived'
  const disabled = locked || waived
  const options = decision.input.options ?? []
  const multi = decision.input.type === 'multi'
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6 }}>
        <Text variant="caption" color="muted">
          {group.title} · {placed.index + 1} of {total} · {decision.id}
          {decision.required ? '' : ' · optional'}
        </Text>
        <Text variant="title3" accessibilityRole="header">
          {decision.title}
        </Text>
        {decision.why !== undefined && (
          <Text variant="footnote" color="muted">
            Why it matters: {decision.why}
          </Text>
        )}
        {flagged && (
          <Text variant="footnote" style={{ color: tones.error.foreground }}>
            Answer this, or mark it not applicable, before you submit.
          </Text>
        )}
      </View>

      {decision.context !== undefined && (
        <Section title="What we know so far">
          <Markdown source={decision.context} variant="subhead" />
        </Section>
      )}
      {decision.explainer !== undefined && (
        <Section title={explainerTitle(decision.explainer) ?? 'Explainer'}>
          <ExplainerView sessionId={sessionId} explainer={decision.explainer} />
        </Section>
      )}
      {replies.length > 0 && (
        <View style={{ gap: 12 }}>
          {replies.map((reply, at) => (
            <ReplyView key={at} reply={reply} />
          ))}
        </View>
      )}

      {decision.input.type === 'text' ? (
        <View style={{ gap: 6 }}>
          <Text variant="footnote" weight="600">
            {decision.input.label ?? 'Your answer'}
          </Text>
          <Field
            label={decision.input.label ?? 'Your answer'}
            placeholder={decision.input.placeholder}
            value={answer.text}
            onChangeText={(text) => onChange((before) => ({ ...before, status: 'answered', text }))}
            multiline
            editable={!disabled}
            style={{ minHeight: 120 }}
          />
        </View>
      ) : (
        <View style={{ gap: 10, opacity: waived ? 0.5 : 1 }} accessibilityRole={multi ? undefined : 'radiogroup'} accessibilityLabel={decision.title}>
          {multi && (
            <Text variant="footnote" color="muted">
              Pick any that apply.
            </Text>
          )}
          {options.map((option) => (
            <OptionRow
              key={option.value}
              sessionId={sessionId}
              option={option}
              multi={multi}
              selected={answer.values.includes(option.value)}
              disabled={disabled}
              onPick={() => onChange((before) => pick(decision, before, option.value))}
            />
          ))}
          {offersOther(decision) && (
            <OtherRow
              label={decision.input.other_label ?? 'Something else'}
              placeholder={decision.input.other_placeholder ?? 'Describe it'}
              value={answer.other}
              disabled={disabled}
              onChange={(other) => onChange((before) => typeOther(decision, before, other))}
            />
          )}
        </View>
      )}

      <View style={[styles.divider, { backgroundColor: colors.border }]} />
      {decision.waivable && (
        <View style={styles.switchRow}>
          <Text variant="subhead" style={{ flex: 1 }}>
            {decision.waive_label ?? WAIVE_LABEL}
          </Text>
          <Switch
            value={waived}
            disabled={locked}
            onValueChange={(on) => onChange((before) => waive(decision, before, on))}
            accessibilityLabel={decision.waive_label ?? WAIVE_LABEL}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
      )}
      <Field
        label="Note for the agent about this decision"
        placeholder="A note the agent should quote (optional)"
        value={answer.note}
        onChangeText={(note) => onChange((before) => ({ ...before, note }))}
        multiline
        editable={!locked}
        style={{ minHeight: 44 }}
      />
      <QuestionList title="Your questions about this" askLabel="Ask the agent about this" questions={questions} locked={locked} onAsk={onAsk} onUnask={onUnask} />
    </View>
  )
}

function OptionRow({
  sessionId,
  option,
  multi,
  selected,
  disabled,
  onPick,
}: {
  readonly sessionId: string
  readonly option: Option
  readonly multi: boolean
  readonly selected: boolean
  readonly disabled: boolean
  readonly onPick: () => void
}) {
  const { colors, radius } = useTheme()
  const [details, setDetails] = useState(false)
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        onPress={onPick}
        disabled={disabled}
        accessibilityRole={multi ? 'checkbox' : 'radio'}
        accessibilityState={{ checked: selected, disabled }}
        accessibilityLabel={`${option.label}${option.recommended === true ? ', recommended' : ''}`}
        accessibilityHint={option.description}
        style={({ pressed }) => [
          styles.option,
          { borderRadius: radius + 8, borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.accent : colors.card },
          selected && { borderWidth: 2 },
          pressed && { opacity: 0.75 },
        ]}
      >
        <Indicator multi={multi} selected={selected} />
        <View style={{ flex: 1, gap: 4 }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <Text variant="callout" weight="600">
              {option.label}
            </Text>
            {option.recommended === true && <Badge tone="ok" label="Recommended" />}
          </View>
          {option.description !== undefined && (
            <Text variant="footnote" color="muted">
              {option.description}
            </Text>
          )}
          {option.consequences !== undefined && (
            <Text variant="footnote">
              <Text variant="footnote" weight="600">
                If you pick this:{' '}
              </Text>
              {option.consequences}
            </Text>
          )}
          {option.tags !== undefined && option.tags.length > 0 && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 2 }}>
              {option.tags.map((tag, at) => {
                const label = typeof tag === 'string' ? tag : tag.label
                const tone = typeof tag === 'string' ? 'neutral' : (tag.tone ?? 'neutral')
                return <Badge key={at} tone={TAG_TONE[tone]} label={label} />
              })}
            </View>
          )}
        </View>
      </Pressable>
      {option.explainer !== undefined && (
        <>
          <Button title={details ? 'Hide details' : 'Show details'} variant="ghost" size="sm" style={{ alignSelf: 'flex-start' }} onPress={() => setDetails((d) => !d)} />
          {details && (
            <Section title={explainerTitle(option.explainer) ?? option.label}>
              <ExplainerView sessionId={sessionId} explainer={option.explainer} />
            </Section>
          )}
        </>
      )}
    </View>
  )
}

function OtherRow({ label, placeholder, value, disabled, onChange }: { readonly label: string; readonly placeholder: string; readonly value: string; readonly disabled: boolean; readonly onChange: (value: string) => void }) {
  const { colors, radius } = useTheme()
  const selected = value.trim() !== ''
  return (
    <View
      style={[
        styles.option,
        { flexDirection: 'column', alignItems: 'stretch', borderRadius: radius + 8, borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.accent : colors.card },
        selected ? { borderWidth: 2 } : { borderStyle: 'dashed' },
      ]}
    >
      <Text variant="callout" weight="600">
        {label}
      </Text>
      <Field label={label} placeholder={placeholder} value={value} onChangeText={onChange} editable={!disabled} />
    </View>
  )
}

function Indicator({ multi, selected }: { readonly multi: boolean; readonly selected: boolean }) {
  const { colors } = useTheme()
  return (
    <View
      style={[
        styles.indicator,
        { borderRadius: multi ? 6 : 12, borderColor: selected ? colors.primary : colors.line, backgroundColor: selected ? colors.primary : 'transparent' },
      ]}
    >
      {selected && <Icon name="check" size={14} color={colors.primaryForeground} />}
    </View>
  )
}

function ReplyView({ reply }: { readonly reply: Reply }) {
  const { tones, radius } = useTheme()
  return (
    <View style={[styles.reply, { borderLeftColor: tones.attention.strong, backgroundColor: tones.attention.soft, borderRadius: radius }]}>
      <Text variant="footnote" weight="600" style={{ color: tones.attention.foreground }}>
        You asked: “{reply.question}”
      </Text>
      <Markdown source={reply.answer} variant="subhead" />
    </View>
  )
}

function QuestionList({ title, askLabel, questions, locked, onAsk, onUnask }: { readonly title: string; readonly askLabel: string; readonly questions: Draft['questions']; readonly locked: boolean; readonly onAsk: () => void; readonly onUnask: (id: string) => void }) {
  const { colors, radius } = useTheme()
  if (locked && questions.length === 0) return null
  return (
    <View style={{ gap: 8 }}>
      {questions.length > 0 && (
        <Text variant="footnote" color="muted">
          {title}
        </Text>
      )}
      {questions.map((q) => (
        <View key={q.id} style={[styles.question, { borderColor: colors.border, borderRadius: radius + 2, backgroundColor: colors.card }]}>
          <Text variant="subhead" style={{ flex: 1 }}>
            {q.body}
          </Text>
          {!locked && (
            <Pressable onPress={() => onUnask(q.id)} accessibilityRole="button" accessibilityLabel="Remove this question" hitSlop={8} style={styles.remove}>
              <Icon name="close" size={16} color={colors.mutedForeground} />
            </Pressable>
          )}
        </View>
      ))}
      {!locked && <Button title={askLabel} icon="question" variant="ghost" style={{ alignSelf: 'flex-start' }} onPress={onAsk} />}
    </View>
  )
}

function AskSheet({
  decision,
  questions,
  locked,
  onAsk,
  onUnask,
  onClose,
}: {
  readonly decision: Decision | null
  readonly questions: Draft['questions']
  readonly locked: boolean
  readonly onAsk: (body: string) => void
  readonly onUnask: (id: string) => void
  readonly onClose: () => void
}) {
  const { colors, radius } = useTheme()
  return (
    <Sheet visible title={decision === null ? 'Ask the agent' : `Ask about ${decision.short ?? decision.id}`} onClose={onClose}>
      <Text variant="subhead" color="muted">
        Your question goes with this round’s answers. The agent replies in the next round{decision === null ? '' : ', next to this decision, and re-asks it if the answer could change it'}.
      </Text>
      {questions.map((q) => (
        <View key={q.id} style={[styles.question, { borderColor: colors.border, borderRadius: radius + 2, backgroundColor: colors.card }]}>
          <Text variant="subhead" style={{ flex: 1 }}>
            {q.body}
          </Text>
          <Pressable onPress={() => onUnask(q.id)} accessibilityRole="button" accessibilityLabel="Remove this question" hitSlop={8} style={styles.remove}>
            <Icon name="close" size={16} color={colors.mutedForeground} />
          </Pressable>
        </View>
      ))}
      <Composer placeholder="What do you want to know?" disabled={locked} onSend={onAsk} note="Added to this round. Nothing is sent until you submit it." />
    </Sheet>
  )
}

function AnswerCard({ placed, answer, flagged, onPress }: { readonly placed: Placed; readonly answer: DraftAnswer; readonly flagged: boolean; readonly onPress: () => void }) {
  const { colors, tones, radius } = useTheme()
  const { decision } = placed
  const summary = summaryOf(decision, answer)
  const color = flagged ? tones.error.foreground : summary.tone === 'wait' ? tones.wait.foreground : undefined
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint="Opens this decision"
      style={({ pressed }) => [styles.answer, { borderColor: flagged ? tones.error.strong : colors.border, borderRadius: radius + 8, backgroundColor: colors.card }, pressed && { opacity: 0.75 }]}
    >
      <Text variant="caption" color="muted">
        {decision.id} · {decision.short ?? decision.title}
      </Text>
      <Text variant="subhead" weight="600" style={color === undefined ? undefined : { color }} numberOfLines={3}>
        {flagged ? 'Still open — answer or mark it not applicable' : summary.text}
      </Text>
      {answer.note.trim() !== '' && (
        <Text variant="footnote" color="muted" numberOfLines={2}>
          Note: {answer.note.trim()}
        </Text>
      )}
    </Pressable>
  )
}

function summaryOf(decision: Decision, answer: DraftAnswer): { readonly text: string; readonly tone: 'ok' | 'wait' } {
  if (answer.status === 'waived') return { text: 'Not applicable', tone: 'wait' }
  if (!hasValue(decision, answer)) return { text: decision.required ? 'Not answered yet' : 'Skipped — optional', tone: 'wait' }
  if (decision.input.type === 'text') return { text: answer.text.trim(), tone: 'ok' }
  const labels = answer.values.map((v) => decision.input.options?.find((o) => o.value === v)?.label ?? v)
  if (answer.other.trim() !== '') labels.push(`“${answer.other.trim()}”`)
  return { text: labels.join(' · '), tone: 'ok' }
}

// ---------------------------------------------------------------------------
// Explainers

function explainerTitle(explainer: Explainer): string | undefined {
  return typeof explainer === 'string' ? undefined : explainer.title
}

function ExplainerView({ sessionId, explainer }: { readonly sessionId: string; readonly explainer: Explainer }) {
  if (typeof explainer === 'string') return <Markdown source={explainer} variant="subhead" />
  if ('markdown' in explainer) return <Markdown source={explainer.markdown} variant="subhead" />
  if (/\.html?$/i.test(explainer.path)) {
    return (
      <Text variant="footnote" color="muted">
        This explainer is a page of its own ({explainer.path}). Open the interview on the computer to see it.
      </Text>
    )
  }
  return <DocumentView sessionId={sessionId} path={explainer.path} />
}

function DocumentView({ sessionId, path }: { readonly sessionId: string; readonly path: string }) {
  const doc = useDaemonQuery(['authoring', sessionId, 'interview', 'doc', path], (c) => c.authoring.interview(sessionId).doc(path))
  if (doc.isPending) {
    return (
      <Text variant="footnote" color="muted">
        Loading…
      </Text>
    )
  }
  if (doc.data === undefined) {
    const code = codeOf(doc.error)
    return (
      <Text variant="footnote" color="destructive">
        {code === 'unknown_doc'
          ? 'The document this refers to is missing. Ask the agent to write it.'
          : code === 'forbidden'
            ? 'The document this refers to is outside the interview; the server refused it.'
            : 'The document could not be loaded.'}
      </Text>
    )
  }
  return <Markdown source={doc.data} variant="subhead" />
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, gap: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  progress: { minHeight: 44, justifyContent: 'center', gap: 6 },
  bars: { flexDirection: 'row', gap: 4 },
  bar: { flex: 1, height: 6, borderRadius: 3 },
  section: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 8 },
  divider: { height: StyleSheet.hairlineWidth },
  railRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12 },
  hollow: { width: 16, height: 16, borderRadius: 8, borderWidth: 1.5 },
  option: { minHeight: 56, flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 16, borderWidth: 1 },
  indicator: { width: 24, height: 24, borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  switchRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 },
  reply: { borderLeftWidth: 4, padding: 12, gap: 6 },
  question: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, paddingLeft: 12, minHeight: 44 },
  remove: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  answer: { borderWidth: 1, padding: 14, gap: 4, minHeight: 56 },
})
