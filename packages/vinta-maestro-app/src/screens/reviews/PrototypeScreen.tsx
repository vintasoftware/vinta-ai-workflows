/**
 * Feedback on a prototype (SPEC §22.3–22.5). The prototype is a web page maestro serves on the
 * computer, on loopback only, so the phone cannot open it (§25.4). This screen shows what the
 * session delivered, says where to click through it, carries the same conversation as the viewer's
 * Maestro tab, and approves the prototype.
 *
 * A message sent from here joins the conversation without references, as the page's composer does.
 * The route's `id` is the build-prototype authoring session.
 */
import { Stack, useLocalSearchParams } from 'expo-router'
import { useState, type ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import type { AuthoringRecord, AuthoringStatus } from '../../../../vinta-ai-maestro/src/authoring/wire.ts'
import type { PrototypeReference, PrototypeView } from '../../../../vinta-ai-maestro/src/authoring/prototype-wire.ts'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { useTheme, type Tone } from '@/theme'
import { Bubble, Composer } from '@/ui/chat'
import { Badge, Button } from '@/ui/controls'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { EmptyState, ErrorState, Screen, Sheet, useLayout, useNow, useReadOnly } from '@/ui/layout'
import { Icon } from '@/ui/icon'
import { MONO, Text } from '@/ui/text'
import { isForbidden, isMissing, refusalText } from './model'
import { Refresh, when } from './parts'

const POLL_MS = 5_000
const FINAL: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

type Write = { readonly op: 'message'; readonly text: string } | { readonly op: 'approve' } | { readonly op: 'server' }

const STATUS: Readonly<Partial<Record<AuthoringStatus, { tone: Tone; label: string }>>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'Agent working' },
  awaiting_answers: { tone: 'attention', label: 'Interview waiting' },
  awaiting_feedback: { tone: 'attention', label: 'Your feedback' },
  awaiting_review: { tone: 'attention', label: 'Your feedback' },
  interrupted: { tone: 'wait', label: 'Interrupted' },
  stalled: { tone: 'wait', label: 'Stalled' },
  done: { tone: 'ok', label: 'Done' },
  failed: { tone: 'error', label: 'Failed' },
  cancelled: { tone: 'idle', label: 'Stopped' },
}

export default function PrototypeScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const { tablet, wide } = useLayout()
  const { colors } = useTheme()
  const readOnly = useReadOnly()
  const now = useNow(30_000)
  const [approving, setApproving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const detail = useDaemonQuery(['authoring', id, 'detail'], (c) => c.authoring.detail(id), { enabled: id !== '', refetchInterval: POLL_MS })
  const proto = useDaemonQuery(['authoring', id, 'prototype'], (c) => c.authoring.prototype(id), { enabled: id !== '', refetchInterval: POLL_MS })
  const mutation = useDaemonMutation(async (c, write: Write) => {
    if (write.op === 'message') await c.authoring.message(id, write.text)
    else if (write.op === 'approve') await c.authoring.approvePrototype(id)
    else await c.authoring.startPrototypeServer(id)
  }, [['authoring']])

  async function act(write: Write): Promise<boolean> {
    try {
      await mutation.mutateAsync(write)
      setError(null)
      return true
    } catch (e) {
      setError(refusalText(e, 'prototype'))
      return false
    }
  }

  const refresh = () => Promise.all([detail.refetch(), proto.refetch()])
  const header = <Stack.Screen options={{ title: 'Prototype' }} />

  if (detail.data === undefined || proto.data === undefined) {
    const failure = detail.error ?? proto.error
    if (detail.isError || proto.isError) {
      return (
        <Screen>
          {header}
          {isForbidden(failure) ? (
            <EmptyState icon="computer" title="Use the computer" body="This device isn’t allowed to open this prototype session." />
          ) : isMissing(failure) ? (
            <EmptyState icon="prototype" title="This session isn’t there any more" body="It may have been discarded on the computer." />
          ) : (
            <ErrorState title="Couldn’t load the prototype" body={refusalText(failure, 'prototype')} onRetry={() => void refresh()} />
          )}
        </Screen>
      )
    }
    return (
      <Screen>
        {header}
        <SkeletonRows count={5} />
      </Screen>
    )
  }

  const session = detail.data.session
  const view = proto.data
  const closed = FINAL.has(session.status)
  const approved = view.approved_at !== null
  const status = STATUS[session.status] ?? { tone: 'idle' as const, label: session.status }
  const title = firstLine(session.prompt)

  if (view.prototype === null) {
    return (
      <Screen onRefresh={refresh}>
        <Stack.Screen options={{ title }} />
        <EmptyState
          icon="prototype"
          title="No prototype yet"
          body={closed ? 'This session ended before it built a prototype.' : 'The agent is still building it. Its feedback opens here once the build holds.'}
        />
      </Screen>
    )
  }

  const summary = (
    <View style={{ gap: 20 }}>
      <View style={styles.badges}>
        <Badge tone={approved ? 'ok' : status.tone} label={approved ? 'Approved' : status.label} />
        <Badge tone="idle" label={`build-prototype · ${session.harness}`} />
      </View>
      <OnComputer view={view} closed={closed} approved={approved} readOnly={readOnly} busy={mutation.isPending} onStart={() => void act({ op: 'server' })} />
      <Delivered session={session} view={view} />
    </View>
  )

  const chat = <Chat view={view} now={now} />

  const composer = closed ? (
    <Text variant="subhead" color="muted" align="center" style={{ paddingVertical: 12 }}>
      {approved ? `Approved ${when(view.approved_at ?? '', now)}. This session is closed.` : 'This session is closed.'}
    </Text>
  ) : (
    <View style={{ gap: 6 }}>
      {error !== null && !approving && (
        <Text variant="footnote" color="destructive" accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
      <Composer
        placeholder="Tell the agent what to change"
        disabled={readOnly}
        sending={mutation.isPending}
        note={readOnly ? 'Read-only until the daemon is reachable.' : 'Joins the prototype conversation, with no screen attached.'}
        onSend={async (text) => {
          await act({ op: 'message', text })
        }}
      />
      {approved ? (
        <Text variant="footnote" color="muted" align="center">
          Approved. The agent is marking the prototype agreed.
        </Text>
      ) : (
        <Button title="Approve prototype" variant="ghost" icon="check" disabled={readOnly} onPress={() => { setError(null); setApproving(true) }} />
      )}
    </View>
  )

  const approveSheet = (
    <Sheet
      visible={approving}
      title="Approve this prototype?"
      onClose={() => setApproving(false)}
      footer={
        <Button
          title="Approve"
          size="lg"
          icon="check"
          disabled={readOnly}
          loading={mutation.isPending}
          onPress={async () => {
            if (await act({ op: 'approve' })) setApproving(false)
          }}
        />
      }
    >
      <Text variant="subhead" color="muted">
        The agent gets a closing turn: it marks the prototype agreed and ends. The prototype server stops, and the spec’s Generate plan offers this prototype as an input.
      </Text>
      {view.queued > 0 && (
        <Text variant="subhead" color="muted">
          {view.queued} message{view.queued === 1 ? ' is' : 's are'} still waiting for the agent.
        </Text>
      )}
      {error !== null && (
        <Text variant="footnote" color="destructive" accessibilityLiveRegion="polite">
          {error}
        </Text>
      )}
    </Sheet>
  )

  if (tablet) {
    return (
      <Screen scroll={false} footer={composer}>
        <Stack.Screen options={{ title }} />
        <View style={styles.split}>
          <View style={[styles.left, { width: wide ? 440 : 340, borderRightColor: colors.border }]}>
            <Scroll onRefresh={refresh}>{summary}</Scroll>
          </View>
          <View style={{ flex: 1 }}>
            <Scroll onRefresh={refresh}>{chat}</Scroll>
          </View>
        </View>
        {approveSheet}
      </Screen>
    )
  }

  return (
    <Screen onRefresh={refresh} footer={composer}>
      <Stack.Screen options={{ title }} />
      {summary}
      <View style={{ gap: 12 }}>
        <Text variant="overline" color="muted" accessibilityRole="header" style={{ paddingHorizontal: 16 }}>
          Conversation
        </Text>
        {chat}
      </View>
      {approveSheet}
    </Screen>
  )
}

function Scroll({ children, onRefresh }: { readonly children: ReactNode; readonly onRefresh: () => Promise<unknown> }) {
  // A tablet's two columns each scroll on their own, inside the one Screen (one connection banner).
  return (
    <ScrollView contentContainerStyle={styles.column} keyboardShouldPersistTaps="handled" refreshControl={<Refresh onRefresh={onRefresh} />}>
      {children}
    </ScrollView>
  )
}

/** Where the prototype is: on the computer, served by maestro, never on this device. */
function OnComputer({ view, closed, approved, readOnly, busy, onStart }: { readonly view: PrototypeView; readonly closed: boolean; readonly approved: boolean; readonly readOnly: boolean; readonly busy: boolean; readonly onStart: () => void }) {
  const { colors, radius } = useTheme()
  const running = view.server !== null
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: radius + 6 }]}>
      <View style={styles.cardHead}>
        <Icon name="computer" size={22} color={colors.primary} />
        <Text variant="headline" style={{ flex: 1 }}>
          Open it on the computer
        </Text>
      </View>
      <Text variant="subhead" color="muted">
        The prototype is a web page maestro serves on the computer only, so it can’t open on this device. On the computer, open this session on maestro’s page and press Open prototype. Pick a screen or an element in the viewer’s Maestro tab and your message carries it.
      </Text>
      {!closed && !approved && (
        running ? (
          <View style={styles.cardHead}>
            <Icon name="ok" size={18} color={colors.success} />
            <Text variant="footnote" style={{ flex: 1 }}>
              The prototype server is running.
            </Text>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text variant="footnote" color="muted">
              The prototype server isn’t running: maestro restarted since the agent built it. The conversation is unchanged.
            </Text>
            <Button title="Start prototype server" variant="outline" icon="play" disabled={readOnly} loading={busy} onPress={onStart} />
          </View>
        )
      )}
    </View>
  )
}

/** What the session delivered: its prototype folder, the files its last checked DONE listed, and the screens the conversation is about. */
function Delivered({ session, view }: { readonly session: AuthoringRecord; readonly view: PrototypeView }) {
  const screens = screensOf(view)
  return (
    <>
      <Group title="Prototype">
        <Row title={<Text variant="mono" selectable>{view.prototype ?? ''}</Text>} subtitle={view.slug === null ? undefined : `Viewer route #/p/${view.slug}`} />
      </Group>
      <Group
        title="Screens and states"
        footer={screens.length === 0 ? 'None named yet. The viewer on the computer lists every screen; the ones a message is about show here.' : 'Named in the conversation. The viewer on the computer lists every screen.'}
      >
        {screens.length === 0
          ? <Row title="None named yet" chevron={false} />
          : screens.map((s) => <Row key={`${s.screen}:${s.variant}`} title={s.title ?? s.screen} subtitle={s.variant === 'default' ? s.screen : `${s.screen} · ${s.variant}`} />)}
      </Group>
      {session.artifacts.length > 0 && (
        <Group title="Files">
          {session.artifacts.map((path) => (
            <Row key={path} title={<Text variant="mono" selectable numberOfLines={2}>{path}</Text>} />
          ))}
        </Group>
      )}
    </>
  )
}

function screensOf(view: PrototypeView): { screen: string; variant: string; title: string | null }[] {
  const seen = new Map<string, { screen: string; variant: string; title: string | null }>()
  for (const entry of view.chat) {
    for (const ref of entry.references) {
      if (ref.type !== 'screen' && ref.type !== 'component') continue
      const key = `${ref.screen}:${ref.variant}`
      const title = ref.type === 'screen' ? (ref.title ?? ref.label) : null
      const known = seen.get(key)
      if (known === undefined) seen.set(key, { screen: ref.screen, variant: ref.variant, title })
      else if (known.title === null && title !== null) known.title = title
    }
  }
  return [...seen.values()]
}

function Chat({ view, now }: { readonly view: PrototypeView; readonly now: number }) {
  const { colors } = useTheme()
  if (view.chat.length === 0) {
    return <EmptyState icon="chat" title="No messages yet" body="Messages from the viewer’s Maestro tab and from here show in one conversation." />
  }
  return (
    <View style={{ gap: 14 }}>
      {view.chat.map((entry) => {
        const mine = entry.from === 'person'
        return (
          <View key={entry.id} style={{ gap: 6, alignItems: mine ? 'flex-end' : 'flex-start' }}>
            {entry.references.length > 0 && (
              <View style={[styles.refs, mine && { justifyContent: 'flex-end' }]}>
                {entry.references.map((ref, i) => (
                  <View key={i} style={[styles.ref, { borderColor: colors.border }]}>
                    <Text variant="caption" color="muted" style={{ fontFamily: MONO }} numberOfLines={1}>
                      {describeReference(ref)}
                    </Text>
                  </View>
                ))}
              </View>
            )}
            <View style={{ alignSelf: 'stretch' }}>
              <Bubble mine={mine} author={mine ? 'You' : 'Agent'} time={when(entry.at, now)} markdown={mine ? entry.text : withoutViewerLinks(entry.text)} />
            </View>
          </View>
        )
      })}
      {view.queued > 0 && (
        <Text variant="footnote" color="muted" align="center">
          {view.queued} message{view.queued === 1 ? '' : 's'} waiting for the agent
        </Text>
      )}
    </View>
  )
}

/** The page's `describeReference`, for a reference chip. */
function describeReference(reference: PrototypeReference): string {
  switch (reference.type) {
    case 'screen':
      return reference.variant === 'default' ? reference.screen : `${reference.screen} · ${reference.variant}`
    case 'component':
      return reference.anchor === reference.selector ? `#${reference.selector}` : reference.selector
    case 'comment':
      return `comment ${reference.id}`
    case 'frame':
      return reference.width === null || reference.height === null ? reference.viewport : `${reference.viewport} ${reference.width}×${reference.height}`
  }
}

/** An agent's `prototype:` links drive the viewer on the computer; here they are emphasis, as the page shows them with no server. */
function withoutViewerLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\(prototype:[^)\s]*\)/g, '**$1**')
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? 'Prototype'
  return line.length > 40 ? `${line.slice(0, 39)}…` : line
}

const styles = StyleSheet.create({
  column: { padding: 24, gap: 20, paddingBottom: 32 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  card: { borderWidth: 1, padding: 16, gap: 10 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  split: { flex: 1, flexDirection: 'row' },
  left: { borderRightWidth: StyleSheet.hairlineWidth },
  refs: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, maxWidth: '88%' },
  ref: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 2, maxWidth: 260 },
})
