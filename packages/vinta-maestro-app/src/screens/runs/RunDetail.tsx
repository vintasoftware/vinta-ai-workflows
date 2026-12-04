/**
 * One run (SPEC §10's run view, for a phone): its status and progress, what needs you, the phases
 * wave by wave, and Pause and Stop while it runs.
 *
 * The page centres a DAG canvas; a thumb can't pan a graph, so here the same nodes are rows grouped
 * by wave, in the order the scheduler runs them, and a dependency shows as "waits on" under the
 * phase that has it. Everything is the live projection `useRunStream` keeps.
 *
 * Pause and Stop are asks: the request returns once the run's job has it, and the run ends when its
 * phases reach a boundary, which the stream reports. Stop is final and asks first; Pause does not.
 * Resuming is the computer's (`run --resume`): the clients carry no resume, so none is offered.
 */
import { router, Stack } from 'expo-router'
import { useState } from 'react'
import { View } from 'react-native'

import type { RunSnapshot } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { Projection } from '../../../../vinta-ai-maestro/ui/src/projection.ts'
import { statusOf } from '@/api/maestro'
import { useDaemonMutation } from '@/api/query'
import { nodeLabel, nodeTone, runLabel, runTone } from '@/api/status'
import { useTheme } from '@/theme'
import { Badge, Button, IconButton, ToneDot } from '@/ui/controls'
import { Icon } from '@/ui/icon'
import { elapsed, EmptyState, ErrorState, Pane, Screen, Sheet, useNow, useReadOnly } from '@/ui/layout'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { Text } from '@/ui/text'
import { Notice, ProgressBar } from '@/ui/feedback'

import { agoText, displayName, readFailure, refusalOf, type Refusal } from './shared'
import { isSettledRun, useRunStream, type RunNode, type RunStatus } from './useRunStream'

type Halt = 'pause' | 'stop'

export function openPhase(runId: string, nodeId: string): void {
  router.push({ pathname: '/runs/[runId]/nodes/[nodeId]', params: { runId, nodeId } })
}

export function openCoordinator(runId: string): void {
  router.push({ pathname: '/runs/[runId]/coordinator', params: { runId } })
}

/**
 * `layout: 'screen'` is a phone's whole screen; `'pane'` is the right side of a tablet split.
 * `titled` sets the navigation title from the run, when this is the route's own screen.
 */
export function RunDetail({ runId, layout, titled }: { readonly runId: string; readonly layout: 'screen' | 'pane'; readonly titled: boolean }) {
  const { query, snapshot, nodes, status, projection, live } = useRunStream(runId)
  const readOnly = useReadOnly()
  const now = useNow(1_000)
  const [requested, setRequested] = useState<Halt | null>(null)
  const [confirmStop, setConfirmStop] = useState(false)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const halt = useDaemonMutation((c, mode: Halt) => c.runs.halt(runId, mode), [['run', runId], ['runs']])

  const send = async (mode: Halt): Promise<void> => {
    setRefusal(null)
    setConfirmStop(false)
    try {
      await halt.mutateAsync(mode)
      setRequested(mode)
    } catch (error) {
      const r = refusalOf(error)
      if (r.forbidden) setForbidden(true)
      setRefusal(r)
    }
  }

  const title = snapshot === undefined ? 'Run' : displayName(snapshot.run.workflowId)
  const header = titled ? (
    <Stack.Screen
      options={{
        title,
        headerRight: () => <IconButton icon="chat" label="Coordinator" onPress={() => openCoordinator(runId)} />,
      }}
    />
  ) : null

  let body
  if (snapshot === undefined) {
    if (query.isError) {
      body =
        statusOf(query.error) === 404 ? (
          <EmptyState icon="runs" title="This run isn’t here" body="The daemon has no run with this id. It may belong to another project." />
        ) : (
          <ErrorState title="Couldn’t load this run" body={readFailure(query.error)} onRetry={() => void query.refetch()} />
        )
    } else body = <SkeletonRows count={6} />
  } else {
    body = (
      <RunBody
        snapshot={snapshot}
        nodes={nodes}
        status={status ?? snapshot.run.status}
        projection={projection}
        live={live}
        now={now}
        requested={status === 'running' ? requested : null}
        refusal={refusal}
      />
    )
  }

  const running = status === 'running'
  const footer =
    !running || requested !== null ? undefined : forbidden ? (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 }}>
        <Icon name="computer" size={18} />
        <Text variant="footnote" color="muted" style={{ flex: 1 }}>
          Pausing or stopping this run isn’t allowed from this device. Use the computer.
        </Text>
      </View>
    ) : (
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button
          title="Pause"
          icon="pause"
          variant="outline"
          flex
          disabled={readOnly}
          loading={halt.isPending && halt.variables === 'pause'}
          accessibilityHint="Starts nothing new; running phases finish their current step, then the run stops. It can be resumed from the computer."
          onPress={() => void send('pause')}
        />
        <Button title="Stop" icon="stop" variant="outline" flex disabled={readOnly || halt.isPending} accessibilityHint="Asks before stopping the run for good" onPress={() => setConfirmStop(true)} />
      </View>
    )

  const working = nodes.filter((n) => n.status === 'running').length
  const sheet = (
    <Sheet
      visible={confirmStop}
      title="Stop this run?"
      onClose={() => setConfirmStop(false)}
      footer={
        <>
          <Button
            title={working > 0 ? `Stop — end ${working} running phase${working === 1 ? '' : 's'}` : 'Stop the run'}
            variant="destructive"
            size="lg"
            disabled={readOnly || halt.isPending}
            loading={halt.isPending && halt.variables === 'stop'}
            onPress={() => void send('stop')}
          />
          <Button title="Pause instead" icon="pause" variant="outline" disabled={readOnly || halt.isPending} onPress={() => void send('pause')} />
        </>
      }
    >
      <Text variant="subhead" color="muted">
        Stop is final: every live agent session and running gate is killed and the run ends stopped. It can’t be resumed. Pause lets running work finish its step, and the run can be resumed from the computer.
      </Text>
    </Sheet>
  )

  const refresh = () => query.refetch()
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
    <Screen onRefresh={refresh} footer={footer}>
      {header}
      {body}
      {sheet}
    </Screen>
  )
}

function RunBody({
  snapshot,
  nodes,
  status,
  projection,
  live,
  now,
  requested,
  refusal,
}: {
  readonly snapshot: RunSnapshot
  readonly nodes: readonly RunNode[]
  readonly status: RunStatus
  readonly projection: Projection
  readonly live: boolean
  readonly now: number
  readonly requested: Halt | null
  readonly refusal: Refusal | null
}) {
  const runId = snapshot.run.runId
  const settled = isSettledRun(status)
  const done = nodes.filter((n) => n.status === 'done').length
  const waves = new Set(nodes.map((n) => n.wave)).size
  const asking = nodes.filter((n) => n.status === 'awaiting_human')
  const failed = status === 'running' ? nodes.filter((n) => n.status === 'failed') : []
  const capacity = nodes.filter((n) => n.status === 'waiting_on_capacity').length
  const tone = runTone(status)
  const summary = [
    `${done} of ${nodes.length} phase${nodes.length === 1 ? '' : 's'} done`,
    `${waves} wave${waves === 1 ? '' : 's'}`,
    asking.length > 0 ? `${asking.length} need${asking.length === 1 ? 's' : ''} you` : null,
    capacity > 0 ? `${capacity} waiting on capacity` : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <>
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Badge tone={tone} label={runLabel(status)} />
          <Text variant="footnote" color="muted">
            {elapsed((snapshot.run.endedAt ?? now) - snapshot.run.startedAt)} · base {snapshot.run.baseBranch}
          </Text>
          {!settled && <LiveTag live={live} />}
        </View>
        <ProgressBar value={nodes.length === 0 ? 0 : done / nodes.length} tone={tone} height={8} label={`${done} of ${nodes.length} phases done`} />
        <Text variant="footnote" color="muted">
          {summary}
        </Text>
        <Text variant="caption" color="muted" selectable>
          {runId}
        </Text>
      </View>

      {requested === 'pause' && <Notice tone="wait" icon="pause" title="Pausing">Nothing new starts. Running phases finish their current step, then the run stops.</Notice>}
      {requested === 'stop' && <Notice tone="wait" icon="stop" title="Stopping…">Live agents and gates are being stopped.</Notice>}
      {refusal !== null && <Notice tone={refusal.conflict ? 'attention' : 'error'} icon={refusal.forbidden ? 'computer' : 'error'} title={refusal.forbidden ? 'Use the computer' : 'Not done'}>{refusal.text}</Notice>}
      {status === 'paused' && <Notice tone="wait" icon="pause" title="Paused">A paused run’s job has exited. Resume it from maestro’s page on your computer, or with run --resume.</Notice>}
      {status === 'interrupted' && <Notice tone="attention" icon="computer" title="Interrupted">This run’s job stopped before it finished. Resume it from the computer, or with run --resume.</Notice>}
      {status === 'failed' && <Notice tone="error" icon="error" title="This run failed">{`Ended ${agoText(now - (snapshot.run.endedAt ?? now))}. The phases that failed are marked below.`}</Notice>}
      {status === 'cancelled' && <Notice tone="idle" icon="stop" title="Stopped">This run was stopped and can’t be resumed.</Notice>}
      {status === 'done' && <Notice tone="ok" icon="ok" title="Done">Every phase finished. Merge the plan’s pull request from the computer or the forge.</Notice>}

      {(asking.length > 0 || failed.length > 0) && (
        <Group title="Needs you">
          {asking.map((node) => (
            <Row
              key={node.nodeId}
              onPress={() => openPhase(runId, node.nodeId)}
              leading={<Icon name="question" size={22} />}
              title={node.name}
              subtitle={projection.held.has(node.nodeId) ? 'Paused on a question · no timer will answer it' : `Asks you${node.step === null ? '' : ` · ${node.step}`}`}
              trailing={<Badge tone="attention" label="Answer" />}
            />
          ))}
          {failed.map((node) => (
            <Row
              key={node.nodeId}
              onPress={() => openPhase(runId, node.nodeId)}
              leading={<Icon name="gate" size={22} />}
              title={node.name}
              subtitle="Failed · retry it, or see why"
              trailing={<Badge tone="error" label="Failed" />}
            />
          ))}
        </Group>
      )}

      <Group>
        <Row onPress={() => openCoordinator(runId)} leading={<Icon name="chat" size={22} />} title="Coordinator" subtitle="Ask about this run: what is blocked, why a phase failed, what it would take to move on." />
      </Group>

      <RunPhases snapshot={snapshot} nodes={nodes} projection={projection} now={now} onOpen={(nodeId) => openPhase(runId, nodeId)} />

      {!settled && <Capacity snapshot={snapshot} nodes={nodes} now={now} />}
    </>
  )
}

function LiveTag({ live }: { readonly live: boolean }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} accessible accessibilityLabel={live ? 'Live' : 'Updating every few seconds'}>
      <ToneDot tone={live ? 'ok' : 'idle'} pulse={live} size={8} />
      <Text variant="caption" color="muted">
        {live ? 'Live' : 'Updating'}
      </Text>
    </View>
  )
}

/** The phases as waves of rows. Shared with the phase screen's list on a tablet. */
export function RunPhases({
  snapshot,
  nodes,
  projection,
  now,
  selected,
  onOpen,
}: {
  readonly snapshot: RunSnapshot
  readonly nodes: readonly RunNode[]
  readonly projection: Projection
  readonly now: number
  readonly selected?: string
  readonly onOpen: (nodeId: string) => void
}) {
  const waves = [...new Set(nodes.map((n) => n.wave))].sort((a, b) => a - b)
  if (nodes.length === 0) return <EmptyState icon="plan" title="No phases" body="This run’s plan declares no phases." />
  const names = new Map(nodes.map((n) => [n.nodeId, n.name]))
  const statuses = new Map(nodes.map((n) => [n.nodeId, n.status]))
  return (
    <View style={{ gap: 20 }}>
      {waves.map((wave) => {
        const inWave = nodes.filter((n) => n.wave === wave)
        const done = inWave.filter((n) => n.status === 'done').length
        return (
          <Group key={wave} title={`Wave ${wave} · ${done}/${inWave.length} done`}>
            {inWave.map((node) => {
              const tone = nodeTone(node.status)
              const upstream = snapshot.edges
                .filter((e) => e.to === node.nodeId && statuses.get(e.from) !== 'done')
                .map((e) => names.get(e.from) ?? e.from)
              return (
                <Row
                  key={node.nodeId}
                  selected={node.nodeId === selected}
                  onPress={() => onOpen(node.nodeId)}
                  leading={<ToneDot tone={tone} pulse={node.status === 'running'} />}
                  title={node.name}
                  subtitle={phaseLine(node, snapshot, projection, [...new Set(upstream)], now)}
                  trailing={node.status === 'done' ? undefined : <Badge tone={tone} label={node.status === 'awaiting_human' ? 'Needs you' : nodeLabel(node.status)} />}
                  accessibilityLabel={`${node.name}, ${nodeLabel(node.status)}`}
                />
              )
            })}
          </Group>
        )
      })}
    </View>
  )
}

/** The line under a phase: what it is doing, or what it waits for. */
export function phaseLine(node: RunNode, snapshot: RunSnapshot, projection: Projection, upstream: readonly string[], now: number): string {
  switch (node.status) {
    case 'pending':
    case 'blocked':
      return upstream.length > 0 ? `waits on ${upstream.join(', ')}` : node.status === 'blocked' ? 'blocked' : `not started · ${node.harness}`
    case 'waiting_on_capacity': {
      const wakeAt = snapshot.harnesses.find((h) => h.id === node.harness)?.wakeAt ?? null
      return wakeAt !== null && wakeAt > now ? `${node.harness} is at capacity · retries in ${elapsed(wakeAt - now)}` : `${node.harness} is at capacity · starts on its own`
    }
    case 'running': {
      if (projection.waits.has(node.nodeId)) {
        const holder = projection.waits.get(node.nodeId)
        return `waiting for the integration worktree${holder == null ? '' : ` · held by ${holder}`}`
      }
      const crew = projection.crewWaits.get(node.nodeId)
      if (crew !== undefined) return `waiting for ${crew.member ?? 'a crew member'}${crew.holder === null ? '' : ` · held by ${crew.holder}`}`
      return `${node.step ?? 'starting'} · ${node.harness}`
    }
    case 'awaiting_human':
      return projection.held.has(node.nodeId) ? 'paused on a question · waits for your answer' : `asks you${node.step === null ? '' : ` · at ${node.step}`}`
    case 'failed':
      return node.step === null ? `failed · ${node.harness}` : `failed at ${node.step} · ${node.harness}`
    case 'done':
      return node.harness
  }
}

function Capacity({ snapshot, nodes, now }: { readonly snapshot: RunSnapshot; readonly nodes: readonly RunNode[]; readonly now: number }) {
  const { colors } = useTheme()
  const names = new Map(nodes.map((n) => [n.nodeId, n.name]))
  const integration = snapshot.integration
  const rows = [
    integration.holder !== null && (
      <Row
        key="integration"
        leading={<Icon name="branch" size={18} color={colors.mutedForeground} />}
        title={`Integration · ${integration.step?.step.replace('_', ' ') ?? 'held'}`}
        subtitle={`${names.get(integration.holder) ?? integration.holder}${integration.since === null ? '' : ` · ${agoText(now - integration.since)}`}${integration.queue.length > 0 ? ` · ${integration.queue.length} waiting` : ''}`}
        trailing={<Badge tone="active" label="Running" />}
      />
    ),
    ...snapshot.resources.map((r) => (
      <Row
        key={`pool:${r.id}`}
        title={r.id}
        subtitle={r.holders.length > 0 ? `held by ${r.holders.map((h) => names.get(h) ?? h).join(', ')}` : 'free'}
        trailing={
          <View style={{ width: 72, gap: 4, alignItems: 'flex-end' }}>
            <Text variant="caption" color="muted">
              {r.held}/{r.capacity}
            </Text>
            <View style={{ width: 72 }}>
              <ProgressBar value={r.capacity === 0 ? 0 : r.held / r.capacity} height={4} />
            </View>
          </View>
        }
      />
    )),
    ...snapshot.harnesses.map((h) => (
      <Row
        key={`harness:${h.id}`}
        leading={<Icon name="bolt" size={18} color={colors.mutedForeground} />}
        title={h.id}
        subtitle={h.wakeAt === null ? `${h.inFlight} of ${h.ceiling} turns in flight` : h.wakeAt > now ? `at capacity · retries in ${elapsed(h.wakeAt - now)}` : 'at capacity · retrying'}
        trailing={h.wakeAt === null ? undefined : <Badge tone="wait" label="Waiting" />}
      />
    )),
  ].filter(Boolean)
  if (rows.length === 0) return null
  return (
    <Group title="Capacity" footer="Gates queue behind pools instead of running all at once. A harness at its vendor’s limit waits and resumes on its own.">
      {rows}
    </Group>
  )
}
