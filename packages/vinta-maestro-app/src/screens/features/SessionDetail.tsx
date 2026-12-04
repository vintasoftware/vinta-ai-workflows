/**
 * One hosted authoring session (SPEC §21): its status, why it stopped, the screens it leads to
 * (its round, spec, prototype or review), Stop / Retry / Discard, and its conversation with a box
 * to message the agent. The session screen shows it alone on a phone, and beside the features list
 * on a tablet.
 */
import { Stack, router } from 'expo-router'
import { useRef, useState } from 'react'
import { Alert, View, type ScrollViewInstance } from 'react-native'

import { Notice } from '@/ui/feedback'
import { Pane } from '@/ui/layout'
import { useDaemonMutation, useDaemonQuery } from '../../api/query'
import { Transcript, useTranscriptRows } from '../../transcript/Transcript'
import { Composer } from '../../ui/chat'
import { Badge, Button } from '../../ui/controls'
import { EmptyState, ErrorState, ago, useNow, useReadOnly } from '../../ui/layout'
import { Group, Row, SkeletonRows } from '../../ui/lists'
import { Text } from '../../ui/text'
import {
  FINAL,
  LIVE,
  REASONS,
  STATUS,
  codeOf,
  destinationOf,
  isForbidden,
  waitsOnScreen,
  refusalText,
  reviewOf,
  specOf,
  titleOf,
  type AuthoringRecord,
} from './model'

const LIVE_POLL_MS = 2_000
const IDLE_POLL_MS = 5_000

export function useSession(id: string) {
  return useDaemonQuery(['authoring', id], (c) => c.authoring.detail(id), {
    refetchInterval: (data) => (data !== undefined && LIVE.has(data.session.status) ? LIVE_POLL_MS : IDLE_POLL_MS),
  })
}

export function SessionDetail({ id, titled = false }: { readonly id: string; readonly titled?: boolean }) {
  const detail = useSession(id)
  const readOnly = useReadOnly()
  const now = useNow(30_000)
  const scroll = useRef<ScrollViewInstance>(null)
  const landed = useRef(false)
  const [notice, setNotice] = useState<{ readonly text: string; readonly forbidden: boolean } | null>(null)
  const rows = useTranscriptRows(detail.data?.transcript)
  const session = detail.data?.session
  const interview = useDaemonQuery(['authoring', id, 'interview', 'state'], (c) => c.authoring.interview(id).state(), {
    refetchInterval: 15_000,
    enabled: session !== undefined && !(session.review !== null && session.inputs.spec === undefined),
  })

  const invalidate = [['authoring']] as const
  const message = useDaemonMutation((c, text: string) => c.authoring.message(id, text), invalidate)
  const stop = useDaemonMutation((c) => c.authoring.stop(id), invalidate)
  const retry = useDaemonMutation((c) => c.authoring.retry(id), invalidate)
  const discard = useDaemonMutation((c) => c.authoring.discard(id), invalidate)
  const busy = stop.isPending || retry.isPending || discard.isPending

  const act = async (run: () => Promise<unknown>): Promise<void> => {
    setNotice(null)
    try {
      await run()
    } catch (error) {
      setNotice({ text: refusalText(error), forbidden: isForbidden(error) })
    }
  }

  // The conversation opens at its latest turn, as a chat does; later polls leave the scroll alone.
  const toEnd = () => {
    if (landed.current || rows.length === 0) return
    landed.current = true
    scroll.current?.scrollToEnd({ animated: false })
  }

  const title = session === undefined ? 'Session' : titleOf(session)
  const header = titled ? <Stack.Screen options={{ title }} /> : null

  if (detail.isPending) {
    return (
      <Pane>
        {header}
        <SkeletonRows count={4} />
      </Pane>
    )
  }
  if (session === undefined) {
    const unknown = codeOf(detail.error) === 'unknown_session'
    return (
      <Pane onRefresh={detail.refetch}>
        {header}
        {unknown ? (
          <EmptyState icon="features" title="No such session" body="It may have been purged on the computer." />
        ) : (
          <ErrorState title="Couldn’t load the conversation" body={refusalText(detail.error)} onRetry={() => void detail.refetch()} />
        )}
      </Pane>
    )
  }

  const live = LIVE.has(session.status)
  const closed = FINAL.has(session.status)
  const status = STATUS[session.status]
  const destination = destinationOf(session)
  const reviewing = reviewOf(session)
  const spec = specOf(session)
  const rounds = interview.data?.rounds.length ?? 0
  const links = linksOf(session, rounds)
  const primary = waitsOnScreen(session) && destination !== null ? destination : null

  return (
    <Pane
      scrollRef={scroll}
      onContentSizeChange={toEnd}
      onRefresh={() => Promise.all([detail.refetch(), interview.refetch()])}
      footer={
        <>
          {primary !== null && <Button title={primary.action} icon={primary.icon} size="lg" onPress={() => router.push(primary.href)} />}
          <Composer
            placeholder={closed ? 'This session has ended.' : session.prototype === null ? 'Tell the agent something — it arrives as from you.' : 'Joins the prototype conversation, with no references.'}
            disabled={closed || readOnly}
            sending={message.isPending}
            note={readOnly ? 'Offline: reconnect to message the agent.' : live ? 'A message sent now waits for the running turn, then goes as the next one.' : undefined}
            onSend={(text) => act(() => message.mutateAsync(text))}
          />
        </>
      }
    >
      {header}
      <View style={{ gap: 8 }}>
        <Text variant="title3" accessibilityRole="header">
          {title}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Badge tone={status.tone} label={status.label} />
          <Text variant="footnote" color="muted" style={{ flexShrink: 1 }}>
            {session.skill} · {session.harness} · {session.model}
            {session.effort === null ? '' : ` · ${session.effort}`} · {ago(now - Date.parse(session.updated_at))}
          </Text>
        </View>
      </View>

      {notice !== null && (
        <Notice tone="error" icon={notice.forbidden ? 'computer' : 'error'} title={notice.forbidden ? 'Use the computer' : 'Not done'}>
          {notice.text}
        </Notice>
      )}

      {(session.status === 'stalled' || session.status === 'interrupted' || session.status === 'failed') && (
        <Notice
          tone={session.status === 'failed' ? 'error' : 'wait'}
          icon="hourglass"
          title={session.status === 'interrupted' ? 'The session was interrupted' : 'The session stopped'}
          action={
            session.status === 'failed' ? undefined : (
              <Button title="Retry" icon="refresh" disabled={readOnly || busy} loading={retry.isPending} onPress={() => void act(() => retry.mutateAsync(undefined))} style={{ alignSelf: 'flex-start' }} />
            )
          }
        >
          {session.status === 'failed'
            ? (session.reason === null ? 'The session failed.' : (REASONS[session.reason] ?? session.reason))
            : `${session.reason === null ? '' : `${REASONS[session.reason] ?? session.reason} `}Message the agent below, or retry to pick up where the files stand.`}
        </Notice>
      )}

      {reviewing !== null && !closed && (
        <Notice tone="active" icon="review" title={`This session answers the ${reviewing.noun}’s review`}>
          {`Comment on the ${reviewing.noun} and send it to the agent from its review. Approving it there ends this session.`}
        </Notice>
      )}
      {reviewing !== null && session.status === 'done' && (
        <Text variant="footnote" color="muted">
          The review of {reviewing.id} {session.reason === 'review_taken_over' ? 'was taken over by a terminal.' : 'is approved.'}
        </Text>
      )}

      {session.out_of_scope.length > 0 && (
        <Notice tone="wait" icon="info" title="The last turn changed files outside its scope">
          <View style={{ gap: 2 }}>
            {session.out_of_scope.map((path) => (
              <Text key={path} variant="mono" numberOfLines={1}>
                {path}
              </Text>
            ))}
          </View>
        </Notice>
      )}

      {links.length > 0 && (
        <Group title="Open">
          {links.map((link) => (
            <Row key={link.key} title={link.title} subtitle={link.subtitle} onPress={() => router.push(link.href)} />
          ))}
        </Group>
      )}

      {spec === undefined && session.skill === 'create-spec' && session.status === 'done' && (
        <Text variant="footnote" color="muted">
          The session ended without naming a spec file.
        </Text>
      )}

      {!closed && (
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          {live && <Button title="Stop the turn" icon="stop" variant="outline" disabled={readOnly || busy} loading={stop.isPending} onPress={() => void act(() => stop.mutateAsync(undefined))} />}
          <Button
            title="Discard"
            icon="trash"
            variant="outline"
            disabled={readOnly || busy}
            loading={discard.isPending}
            onPress={() =>
              Alert.alert('Discard this session?', 'The agent stops. The record stays until it is purged on the computer.', [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Discard', style: 'destructive', onPress: () => void act(() => discard.mutateAsync(undefined)) },
              ])
            }
          />
        </View>
      )}

      <View style={{ gap: 12 }}>
        <Text variant="overline" color="muted" accessibilityRole="header">
          Agent
        </Text>
        <Transcript rows={rows} emptyText={live ? 'The agent is starting…' : 'Nothing said yet.'} />
        {live && (
          <Text variant="footnote" color="muted" accessibilityLiveRegion="polite">
            Working…
          </Text>
        )}
      </View>
    </Pane>
  )
}

interface Link {
  readonly key: string
  readonly title: string
  readonly subtitle: string
  readonly href: Parameters<typeof router.push>[0]
}

/** Every screen this session leads to, besides the one its footer offers. */
function linksOf(session: AuthoringRecord, rounds: number): readonly Link[] {
  const id = session.id
  const links: Link[] = []
  if (rounds > 0 && session.status !== 'awaiting_answers') {
    links.push({ key: 'interview', title: 'Interview', subtitle: `${rounds} round${rounds === 1 ? '' : 's'} · what you answered`, href: { pathname: '/features/interview/[id]', params: { id } } })
  }
  const spec = specOf(session)
  if (spec !== undefined) links.push({ key: 'spec', title: 'Spec', subtitle: spec, href: { pathname: '/features/spec/[id]', params: { id } } })
  if (session.skill === 'build-prototype' && session.prototype !== null && session.status !== 'awaiting_feedback') {
    links.push({ key: 'prototype', title: 'Prototype', subtitle: session.approved_at === null ? session.prototype : `Approved · ${session.prototype}`, href: { pathname: '/features/prototype/[id]', params: { id } } })
  }
  const reviewing = reviewOf(session)
  if (reviewing !== null && session.status !== 'awaiting_review') {
    links.push({ key: 'review', title: reviewing.noun === 'plan' ? 'Plan' : 'Architecture', subtitle: reviewing.id, href: reviewing.href })
  }
  return links
}
