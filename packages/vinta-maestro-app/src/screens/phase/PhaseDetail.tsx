/**
 * One phase (SPEC §10's node view, for a phone): what it is doing, what it asks, its gates, what it
 * changed and its transcript, with the one action the moment calls for in the thumb zone:
 *
 * - **A question** (§9.1) puts its answer there: Yes/No, the pipeline's choices, a text box, or the
 *   agent's own questions (`AgentQuestions`). If someone answers first — another device, the
 *   computer, the coordinator — the daemon says 409, or the question simply goes away, and the
 *   screen says it was answered elsewhere rather than failing.
 * - **A live phase** gets the steering box (`Steering`), Pause and Abort behind the header button.
 * - **A failed phase** in a run still going gets Retry.
 *
 * Nothing is optimistic: a write posts, then the phase is re-read, and the daemon's `delivery`
 * decides what the screen says happened. A write the device token may not make (403) is replaced by
 * "use the computer". Offline, every write is disabled; nothing is queued.
 */
import { Stack } from 'expo-router'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { View } from 'react-native'

import type { AgentAsk } from '../../../../vinta-ai-maestro/src/questions/shape.ts'
import type { NodeDetail } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { OperationBody } from '../../../../vinta-ai-maestro/ui/src/client.ts'
import { statusOf, type Clients } from '@/api/maestro'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { nodeLabel, nodeTone } from '@/api/status'
import { useTheme, type Tone } from '@/theme'
import { Transcript, useTranscriptRows } from '@/transcript/Transcript'
import { Badge, Button, IconButton } from '@/ui/controls'
import { Icon, type IconName } from '@/ui/icon'
import { elapsed, EmptyState, ErrorState, Pane, Screen, useNow, useReadOnly } from '@/ui/layout'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { openCoordinator } from '../runs/RunDetail'
import { MessageBox, readFailure, refusalOf } from '../runs/shared'
import type { RunStream } from '../runs/useRunStream'
import { AgentQuestionBody, AgentQuestionFooter, useAgentAnswers } from './AgentQuestions'
import { Gates } from './Gates'
import { capabilitiesOf, ControlsSheet, isSettled, SteerBox, type Mode } from './Steering'

type Question = NonNullable<NodeDetail['question']>

type NodeAction =
  | { readonly op: 'answer'; readonly body: OperationBody<'answer'> }
  | { readonly op: 'context'; readonly text: string }
  | { readonly op: 'redirect'; readonly instruction: string }
  | { readonly op: 'pause' | 'abort' | 'retry' }

interface NoticeState {
  readonly tone: Tone
  readonly icon: IconName
  readonly title: string
  readonly body?: string
}

const LIVE_MS = 4_000
const SETTLED_MS = 30_000
const CHANGES_MS = 20_000
/** Transcript rows drawn at first; earlier ones on request. A phone has no use for 500 at once. */
const TRANSCRIPT_PAGE = 40
/** The longest answer, in characters, that still reads on a button half a phone wide. */
const SHORT_CHOICE = 14
const NO_ASK: AgentAsk = { source: 'report', questions: [] }

const ANSWERED_ELSEWHERE: NoticeState = {
  tone: 'attention',
  icon: 'info',
  title: 'Answered from another device',
  body: 'Someone answered this from another device, the computer or the coordinator first. The phase has moved on; what it does now is below.',
}

function perform(c: Clients, runId: string, nodeId: string, action: NodeAction) {
  switch (action.op) {
    case 'answer':
      return c.runs.operate(runId, nodeId, 'answer', action.body)
    case 'context':
      return c.runs.operate(runId, nodeId, 'context', { text: action.text })
    case 'redirect':
      return c.runs.operate(runId, nodeId, 'redirect', { instruction: action.instruction })
    default:
      return c.runs.operate(runId, nodeId, action.op, {})
  }
}

/** Which question is up, to tell a new one from the last and to start its answers over. */
function questionKey(question: Question): string {
  return [question.kind, question.question, ...(question.choices ?? []), ...(question.ask?.questions.map((q) => q.question) ?? [])].join('\u0000')
}

export function PhaseDetail({ runId, nodeId, stream, layout }: { readonly runId: string; readonly nodeId: string; readonly stream: RunStream; readonly layout: 'screen' | 'pane' }) {
  const { colors } = useTheme()
  const readOnly = useReadOnly()
  const now = useNow(5_000)
  const fromRun = stream.nodes.find((n) => n.nodeId === nodeId)
  const detail = useDaemonQuery(['run', runId, 'node', nodeId], (c) => c.runs.node(runId, nodeId), {
    refetchInterval: fromRun !== undefined && isSettled(fromRun.status) ? SETTLED_MS : LIVE_MS,
  })
  const changes = useDaemonQuery(['run', runId, 'node', nodeId, 'changes'], (c) => c.runs.changes(runId, nodeId, { patch: false }), {
    refetchInterval: CHANGES_MS,
    enabled: detail.data !== undefined,
  })
  const operate = useDaemonMutation((c, action: NodeAction) => perform(c, runId, nodeId, action), [['run', runId]])

  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [forbidden, setForbidden] = useState<ReadonlySet<string>>(() => new Set())
  const [controls, setControls] = useState(false)
  const [gateLog, setGateLog] = useState<string | null>(null)
  const [shown, setShown] = useState(TRANSCRIPT_PAGE)
  const answeredHere = useRef(false)
  const lastQuestion = useRef<string | null>(null)

  const data = detail.data
  const question = data?.question ?? null
  const key = question === null ? null : questionKey(question)

  // A question that goes away without this screen answering it was answered somewhere else.
  useEffect(() => {
    const previous = lastQuestion.current
    lastQuestion.current = key
    if (previous !== null && key !== previous) {
      if (!answeredHere.current) setNotice(ANSWERED_ELSEWHERE)
      answeredHere.current = false
    }
  }, [key])

  const act = async (action: NodeAction, done: string): Promise<boolean> => {
    setNotice(null)
    if (action.op === 'answer') answeredHere.current = true
    try {
      const delivered = await operate.mutateAsync(action)
      setNotice(delivered === 'ignored' ? { tone: 'idle', icon: 'info', title: 'Nothing to do', body: 'The phase has nothing for that to act on right now.' } : { tone: 'ok', icon: 'check', title: done })
      return true
    } catch (error) {
      if (action.op === 'answer') answeredHere.current = false
      const refusal = refusalOf(error)
      if (refusal.forbidden) setForbidden((s) => new Set(s).add(action.op))
      if (action.op === 'answer' && refusal.conflict) {
        setNotice(ANSWERED_ELSEWHERE)
        void detail.refetch()
      } else {
        setNotice({
          tone: refusal.forbidden || refusal.conflict ? 'attention' : 'error',
          icon: refusal.forbidden ? 'computer' : 'error',
          title: refusal.forbidden ? 'Use the computer' : refusal.conflict ? 'Not now' : 'Not sent',
          body: refusal.conflict ? 'The phase isn’t in a state that takes this any more. Pull to refresh to see where it is.' : refusal.text,
        })
      }
      return false
    }
  }

  const agentAsk = question?.kind === 'agent' && question.ask !== undefined ? question.ask : null
  const answers = useAgentAnswers(key ?? '', agentAsk ?? NO_ASK, (picked) => void act({ op: 'answer', body: { answers: picked } }, 'Answered. The agent picks up where it stopped.'))
  const rows = useTranscriptRows(data?.transcript.entries)

  const node = data?.node ?? fromRun
  const status = fromRun?.status ?? data?.node.status
  const runRunning = stream.status === 'running'
  const busy = operate.isPending
  const sent = busy && operate.variables?.op === 'answer' ? operate.variables.body : null
  const answering = sent !== null
  const capabilities = node === undefined ? null : capabilitiesOf(stream.snapshot, node.harness)

  const refresh = () => Promise.all([detail.refetch(), stream.query.refetch(), changes.refetch()])

  let body: ReactNode
  let footer: ReactNode
  if (data === undefined || node === undefined || status === undefined) {
    if (detail.isError) {
      body =
        statusOf(detail.error) === 404 ? (
          <EmptyState icon="plan" title="This phase isn’t in this run" body="The run has no phase with this id." />
        ) : (
          <ErrorState title="Couldn’t load this phase" body={readFailure(detail.error)} onRetry={() => void detail.refetch()} />
        )
    } else body = <SkeletonRows count={5} />
  } else {
    const failingGate = question?.context?.gateLogRef ?? null
    const dependents = stream.snapshot?.edges.filter((e) => e.from === nodeId).map((e) => stream.nodes.find((n) => n.nodeId === e.to)?.name ?? e.to) ?? []
    const wakeAt = stream.snapshot?.harnesses.find((h) => h.id === node.harness)?.wakeAt ?? null
    const held = stream.projection.held.has(nodeId)
    const integrationHolder = stream.projection.waits.get(nodeId)
    const crew = stream.projection.crewWaits.get(nodeId)
    const visible = rows.slice(-shown)

    body = (
      <>
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Badge tone={nodeTone(status)} label={status === 'awaiting_human' ? 'Needs you' : nodeLabel(status)} />
            <Text variant="footnote" color="muted">
              wave {node.wave} · {node.harness}
              {node.effort === null ? '' : ` · effort ${node.effort}`}
            </Text>
          </View>
          {node.step !== null && !isSettled(status) && (
            <Text variant="footnote" color="muted">
              At step <Text variant="mono">{node.step}</Text>
            </Text>
          )}
          {node.branch !== null && (
            <Text variant="caption" color="muted" selectable numberOfLines={1}>
              {node.branch}
            </Text>
          )}
        </View>

        {notice !== null && <Notice {...notice} />}
        {status === 'running' && stream.projection.waits.has(nodeId) && (
          <Notice tone="idle" icon="hourglass" title="Waiting for the integration worktree">{`${integrationHolder == null ? '' : `Held by ${integrationHolder}. `}Nothing runs for this phase until it is free.`}</Notice>
        )}
        {status === 'running' && crew !== undefined && (
          <Notice tone="idle" icon="hourglass" title={`Waiting for ${crew.member ?? 'a crew member'}`}>{`${crew.holder === null ? '' : `Held by ${crew.holder}. `}Nothing runs for this phase until a member is free.`}</Notice>
        )}
        {status === 'waiting_on_capacity' && (
          <Notice
            tone="wait"
            icon="hourglass"
            title={`${node.harness} is at capacity`}
          >
            {`The vendor said “not right now”. This phase keeps its lane and starts on its own${wakeAt !== null && wakeAt > now ? ` in about ${elapsed(wakeAt - now)}` : ''}. Nothing is wrong.`}
          </Notice>
        )}
        {held && status === 'awaiting_human' && <Notice tone="wait" icon="pause" title="Paused on this question">No unattended timer answers it; your answer releases the phase.</Notice>}

        {question !== null && (
          <Pending question={question} agent={agentAsk !== null} onOpenGate={failingGate !== null && data.gates.some((g) => g.gateId === failingGate) ? () => setGateLog(failingGate) : null}>
            {agentAsk !== null && !forbidden.has('answer') && <AgentQuestionBody state={answers} disabled={readOnly || busy} />}
          </Pending>
        )}

        {status === 'failed' && (
          <Notice
            tone="error"
            icon="error"
            title="This phase failed"
          >
            {runRunning
              ? `${dependents.length > 0 ? `${dependents.join(', ')} ${dependents.length === 1 ? 'is' : 'are'} blocked until it’s done. ` : ''}Retry runs it again from the top with a fresh session.`
              : 'The run has ended, so the phase can’t be retried. Start the run again from the computer.'}
          </Notice>
        )}

        <Gates gates={data.gates} failing={failingGate} open={gateLog} onOpen={setGateLog} />

        {(changes.data !== undefined && changes.data.totals.files > 0) || data.pullRequest !== null ? (
          <Group title="Changes">
            {changes.data !== undefined && changes.data.totals.files > 0 && (
              <Row
                leading={<Icon name="branch" size={18} color={colors.mutedForeground} />}
                title={`${changes.data.totals.files} file${changes.data.totals.files === 1 ? '' : 's'}`}
                subtitle={changes.data.branch ?? undefined}
                trailing={
                  <Text variant="mono" color="muted">
                    +{changes.data.totals.additions} −{changes.data.totals.deletions}
                  </Text>
                }
              />
            )}
            {data.pullRequest !== null && (
              <Row
                leading={<Icon name="review" size={18} color={colors.mutedForeground} />}
                title={data.pullRequest.opened ? `Pull request${data.pullRequest.number === null ? '' : ` #${data.pullRequest.number}`}` : 'No pull request'}
                subtitle={data.pullRequest.opened ? 'Opened for review' : data.pullRequest.reason === 'unavailable' ? 'gh isn’t installed on the computer' : 'Opening it failed'}
              />
            )}
          </Group>
        ) : null}

        <View style={{ gap: 10 }}>
          <Text variant="overline" color="muted" accessibilityRole="header" style={{ paddingHorizontal: 16 }}>
            Transcript
          </Text>
          {rows.length > visible.length && <Button title={`Show earlier (${rows.length - visible.length})`} variant="ghost" size="sm" onPress={() => setShown((n) => n + TRANSCRIPT_PAGE)} />}
          <Transcript rows={visible} emptyText={status === 'pending' || status === 'blocked' ? 'This phase hasn’t started.' : 'Nothing yet.'} />
          {status === 'running' && (
            <Text variant="footnote" color="muted">
              The agent is working…
            </Text>
          )}
        </View>
      </>
    )

    if (question !== null) {
      if (forbidden.has('answer')) footer = <ComputerLine text="Answering isn’t allowed from this device. Use the computer." />
      else if (agentAsk !== null) footer = <AgentQuestionFooter state={answers} busy={answering} disabled={readOnly || busy} />
      else if (question.kind === 'confirm') {
        footer = (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button title="Yes" size="lg" flex loading={sent?.answer === true} disabled={readOnly || busy} onPress={() => void act({ op: 'answer', body: { answer: true } }, 'Answered yes. The phase resumes.')} />
            <Button title="No" size="lg" flex variant="outline" loading={sent?.answer === false} disabled={readOnly || busy} onPress={() => void act({ op: 'answer', body: { answer: false } }, 'Answered no. The phase resumes.')} />
          </View>
        )
      } else if (question.kind === 'choice' && (question.choices ?? []).length > 0) {
        const choices = question.choices ?? []
        // Side by side only when both fit on one line of half a phone; otherwise one per row, wrapping.
        const beside = choices.length === 2 && choices.every((choice) => choice.length <= SHORT_CHOICE)
        footer = (
          <View style={{ flexDirection: beside ? 'row' : 'column', gap: 8 }}>
            {choices.map((choice, i) => (
              <Button key={choice} title={choice} size="lg" flex={beside} wrap={!beside} variant={i === 0 ? 'primary' : 'outline'} disabled={readOnly || busy} onPress={() => void act({ op: 'answer', body: { answer: choice } }, `Answered “${choice}”. The phase resumes.`)} />
            ))}
          </View>
        )
      } else {
        footer = (
          <MessageBox
            placeholder="Your answer"
            disabled={readOnly}
            sending={busy}
            onSend={(text) => act(question.kind === 'agent' ? { op: 'answer', body: { answers: [{ selected: [], text }] } } : { op: 'answer', body: { answer: text } }, 'Answered. The phase resumes.')}
          />
        )
      }
    } else if (status === 'failed') {
      if (runRunning) {
        footer = forbidden.has('retry') ? (
          <ComputerLine text="Retrying isn’t allowed from this device. Use the computer." />
        ) : (
          <Button title="Retry phase" icon="refresh" size="lg" loading={busy} disabled={readOnly} accessibilityHint="Runs this phase again from the top with a fresh agent session, and unblocks what it held up" onPress={() => void act({ op: 'retry' }, 'Retrying this phase, and unblocking what it held up.')} />
        )
      }
    } else if (status !== 'done') {
      footer =
        forbidden.has('context') || forbidden.has('redirect') ? (
          <ComputerLine text="Steering isn’t allowed from this device. Use the computer." />
        ) : (
          <SteerBox
            harness={node.harness}
            status={status}
            capabilities={capabilities}
            disabled={readOnly}
            sending={busy}
            onSend={(mode: Mode, text) =>
              act(mode === 'context' ? { op: 'context', text } : { op: 'redirect', instruction: text }, mode === 'context' ? 'Context sent.' : 'Redirect sent.')
            }
          />
        )
    }
  }

  const steerable = status !== undefined && status !== 'done' && node !== undefined
  const header = (
    <Stack.Screen
      options={{
        title: node?.name ?? 'Phase',
        headerRight: steerable ? () => <IconButton icon="steer" label="Pause or abort this phase" onPress={() => setControls(true)} /> : undefined,
      }}
    />
  )
  const sheet =
    node !== undefined && status !== undefined ? (
      <ControlsSheet
        visible={controls}
        name={node.name}
        harness={node.harness}
        status={status}
        capabilities={capabilities}
        disabled={readOnly}
        busy={busy}
        forbidden={forbidden}
        onClose={() => setControls(false)}
        onPause={() => {
          setControls(false)
          void act({ op: 'pause' }, status === 'awaiting_human' ? 'Paused. No timer will answer this question; your answer releases it.' : 'Pause requested. The phase stops after its current turn.')
        }}
        onAbort={() => {
          setControls(false)
          void act({ op: 'abort' }, 'Abort requested. The phase fails and its dependents are blocked.')
        }}
        onCoordinator={() => {
          setControls(false)
          openCoordinator(runId)
        }}
      />
    ) : null

  if (layout === 'pane') {
    return (
      <>
        {header}
        <Pane onRefresh={refresh} footer={footer}>
          {body}
        </Pane>
        {sheet}
      </>
    )
  }
  return (
    <Screen onRefresh={refresh} footer={footer ?? undefined}>
      {header}
      {body}
      {sheet}
    </Screen>
  )
}

/** The question card: why the phase stopped, and what it points at. Its answer is in the footer. */
function Pending({ question, agent, onOpenGate, children }: { readonly question: Question; readonly agent: boolean; readonly onOpenGate: (() => void) | null; readonly children?: ReactNode }) {
  const { tones, radius } = useTheme()
  const ask = question.ask
  const context = question.context
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6, padding: 16, borderRadius: radius + 8, backgroundColor: tones.attention.soft }} accessibilityRole="summary">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Icon name="question" size={18} color={tones.attention.foreground} />
          <Text variant="footnote" weight="600" style={{ color: tones.attention.foreground }}>
            {agent ? 'The agent stopped to ask' : 'Waiting for you'}
          </Text>
        </View>
        <Text variant="callout" style={{ color: tones.attention.foreground }}>
          {agent && ask?.blockedOn !== undefined ? ask.blockedOn : question.question}
        </Text>
        {agent && ask?.doneSoFar !== undefined && (
          <Text variant="footnote" style={{ color: tones.attention.foreground, opacity: 0.85 }}>
            Done so far: {ask.doneSoFar}
          </Text>
        )}
        {context?.diffRef !== undefined && (
          <Text variant="caption" style={{ color: tones.attention.foreground }}>
            Diff {context.diffRef}
          </Text>
        )}
        {context?.gateLogRef !== undefined &&
          (onOpenGate === null ? (
            <Text variant="caption" style={{ color: tones.attention.foreground }}>
              Gate log {context.gateLogRef}
            </Text>
          ) : (
            <Button title={`Read the ${context.gateLogRef} gate log`} icon="gate" variant="outline" size="sm" style={{ alignSelf: 'flex-start', marginTop: 4 }} onPress={onOpenGate} />
          ))}
      </View>
      {children}
    </View>
  )
}

function ComputerLine({ text }: { readonly text: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 }}>
      <Icon name="computer" size={18} />
      <Text variant="footnote" color="muted" style={{ flex: 1 }}>
        {text}
      </Text>
    </View>
  )
}
