/**
 * What the plan and architecture reviews share (SPEC §19.2, §23): the document by section, comments
 * anchored to a section, the conversation with the agent, and one approval.
 *
 * Comments are drafts until "Send to agent" sends every unsent thread in one message, the way a
 * code review is submitted. On a phone the document, the comments and the conversation are three
 * tabs; a section's comment button, or a long press on it, opens a sheet with the composer. On a
 * tablet the document and the conversation sit side by side. Nothing typed is logged, and every
 * write control is off while the connection is not live.
 */
import { useRef, useState, type ReactNode } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, TextInput, View, type ScrollViewInstance } from 'react-native'

import type { PresenceResponse } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { AnyAnchor, Message } from '../../../../vinta-ai-maestro/src/review/document.ts'
import { useTheme, type Tone } from '@/theme'
import { Bubble, Composer } from '@/ui/chat'
import { Badge, Button, Chip, IconButton, Segments, ToneDot } from '@/ui/controls'
import { Icon } from '@/ui/icon'
import { EmptyState, Screen, Sheet, ago, useLayout, useNow, useReadOnly } from '@/ui/layout'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'
import { isUnsent, plainHeading, refusalText, type CommentOn, type ReviewAction } from './model'

export interface DocSection<A extends AnyAnchor> {
  readonly key: string
  /** The heading, as written. */
  readonly title: string
  readonly depth: number
  /** The section's body, without its heading. */
  readonly body: string
  readonly anchor: A
}

export interface ReviewState<A extends AnyAnchor> {
  readonly status: 'open' | 'approved'
  readonly approved_at?: string
  readonly comments: readonly CommentOn<A>[]
  readonly conversation: readonly Message[]
}

export type Noun = 'plan' | 'architecture'

export interface ReviewWorkspaceProps<A extends AnyAnchor> {
  readonly noun: Noun
  /** Above the sections: the document's status, its issues. */
  readonly intro?: ReactNode
  readonly sections: readonly DocSection<A>[]
  /** The anchor that means the whole document. */
  readonly whole: A
  readonly review: ReviewState<A> | null
  readonly presence: PresenceResponse | null
  /** Repo-relative path of the reviewed document, for the command that attaches an agent. */
  readonly documentPath: string
  readonly anchorKey: (anchor: A) => string
  readonly label: (anchor: A) => string
  /** The section a comment's anchor is in, to scroll to it. */
  readonly sectionOf: (anchor: A) => string | null
  readonly run: (action: ReviewAction<A>) => Promise<unknown>
  readonly onRefresh: () => Promise<unknown>
  /** What approving does, for the confirmation sheet. */
  readonly approveBody: string
}

type PhoneTab = 'document' | 'comments' | 'conversation'
type SideTab = 'comments' | 'conversation'
type Filter = 'open' | 'resolved' | 'all'
type SheetState<A> =
  | { readonly kind: 'comment'; readonly anchor: A }
  | { readonly kind: 'reply'; readonly commentId: string; readonly label: string }
  | { readonly kind: 'send' }
  | { readonly kind: 'approve' }
  | null

export function ReviewWorkspace<A extends AnyAnchor>(props: ReviewWorkspaceProps<A>) {
  const { noun, sections, whole, review, presence, documentPath, anchorKey, label, sectionOf, run, onRefresh, approveBody, intro } = props
  const { tablet, wide } = useLayout()
  const { colors } = useTheme()
  const readOnly = useReadOnly()
  const now = useNow(30_000)
  const [tab, setTab] = useState<PhoneTab>('document')
  const [side, setSide] = useState<SideTab>('conversation')
  const [filter, setFilter] = useState<Filter>('open')
  const [focus, setFocus] = useState<string | null>(null)
  const [sheet, setSheet] = useState<SheetState<A>>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const docScroll = useRef<ScrollViewInstance | null>(null)
  const offsets = useRef(new Map<string, number>())
  const pendingReveal = useRef<string | null>(null)

  const comments = review?.comments ?? []
  const unsent = comments.filter(isUnsent)
  const openCount = comments.filter((c) => c.status === 'open').length
  const approved = review?.status === 'approved'
  const openBy = new Map<string, number>()
  for (const c of comments) if (c.status === 'open') openBy.set(anchorKey(c.anchor), (openBy.get(anchorKey(c.anchor)) ?? 0) + 1)

  async function act(action: ReviewAction<A>): Promise<boolean> {
    if (busy) return false
    setBusy(true)
    try {
      await run(action)
      setError(null)
      return true
    } catch (e) {
      setError(refusalText(e, noun))
      return false
    } finally {
      setBusy(false)
    }
  }

  function open(next: SheetState<A>) {
    setDraft('')
    setError(null)
    setSheet(next)
  }

  function reveal(anchor: A) {
    const key = sectionOf(anchor)
    if (key === null) return
    const y = offsets.current.get(key)
    if (tablet && y !== undefined) {
      docScroll.current?.scrollTo({ y: Math.max(0, y - 8), animated: true })
      return
    }
    pendingReveal.current = key
    setTab('document')
  }

  function showComments(anchor: A) {
    setFocus(anchorKey(anchor))
    setFilter('all')
    if (tablet) setSide('comments')
    else setTab('comments')
  }

  const commentOn = (anchor: A) => open({ kind: 'comment', anchor })

  const document = (
    <ScrollView
      ref={docScroll}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[styles.content, tablet && styles.contentTablet]}
      refreshControl={<Refresh onRefresh={onRefresh} />}
    >
      {!tablet && <PresenceLine presence={presence} noun={noun} documentPath={documentPath} />}
      {intro}
      {sections.map((section) => (
        <SectionBlock
          key={section.key}
          section={section}
          open={openBy.get(anchorKey(section.anchor)) ?? 0}
          readOnly={readOnly || review === null}
          onComment={() => commentOn(section.anchor)}
          onShowComments={() => showComments(section.anchor)}
          onLayout={(y) => {
            offsets.current.set(section.key, y)
            if (pendingReveal.current === section.key) {
              pendingReveal.current = null
              docScroll.current?.scrollTo({ y: Math.max(0, y - 8), animated: true })
            }
          }}
        />
      ))}
      <Button title={`Comment on the whole ${noun}`} variant="outline" icon="comment" disabled={readOnly} onPress={() => commentOn(whole)} />
    </ScrollView>
  )

  const shown = comments
    .filter((c) => filter === 'all' || c.status === filter)
    .filter((c) => focus === null || anchorKey(c.anchor) === focus)
    .slice()
    .reverse()
  const commentList = (
    <ScrollView contentContainerStyle={styles.content} refreshControl={<Refresh onRefresh={onRefresh} />} keyboardShouldPersistTaps="handled">
      <View style={styles.chips}>
        {(['open', 'resolved', 'all'] as const).map((f) => (
          <Chip key={f} label={f === 'open' ? `Open${openCount > 0 ? ` · ${openCount}` : ''}` : f === 'resolved' ? 'Resolved' : 'All'} selected={filter === f} onPress={() => setFilter(f)} />
        ))}
      </View>
      {focus !== null && (
        <View style={styles.focus}>
          <Text variant="footnote" color="muted" style={{ flex: 1 }} numberOfLines={1}>
            On {label(comments.find((c) => anchorKey(c.anchor) === focus)?.anchor ?? whole)}
          </Text>
          <Button title="Show all" variant="ghost" size="sm" onPress={() => setFocus(null)} />
        </View>
      )}
      {shown.length === 0 ? (
        <EmptyState
          icon="comment"
          title={filter === 'open' ? 'No open comments' : 'Nothing here'}
          body={filter === 'open' ? `Use a section’s comment button, or press and hold a section of the ${noun}.` : undefined}
        />
      ) : (
        shown.map((comment) => (
          <Thread
            key={comment.id}
            comment={comment}
            label={label(comment.anchor)}
            now={now}
            readOnly={readOnly}
            busy={busy}
            onReveal={sectionOf(comment.anchor) === null ? undefined : () => reveal(comment.anchor)}
            onReply={() => open({ kind: 'reply', commentId: comment.id, label: label(comment.anchor) })}
            onStatus={(status) => void act({ op: 'status', commentId: comment.id, status })}
            onDiscard={() => void act({ op: 'discard', commentId: comment.id })}
          />
        ))
      )}
      <Button title={`Comment on the whole ${noun}`} variant="outline" icon="comment" disabled={readOnly} onPress={() => commentOn(whole)} />
    </ScrollView>
  )

  const conversation = (
    <Conversation
      review={review}
      presence={presence}
      noun={noun}
      now={now}
      label={label}
      documentPath={documentPath}
      showPresence={tablet || tab === 'conversation'}
      onRefresh={onRefresh}
      onReveal={reveal}
    />
  )

  const errorLine =
    error !== null && sheet === null ? (
      <Text variant="footnote" color="destructive" accessibilityLiveRegion="polite">
        {error}
      </Text>
    ) : null

  const composer = (
    <View style={{ gap: 8 }}>
      {errorLine}
      <Composer
      placeholder="Message the agent"
      disabled={readOnly}
      sending={busy}
      note={readOnly ? 'Read-only until the daemon is reachable.' : undefined}
      onSend={async (body) => {
        await act({ op: 'message', body, send: 'none' })
      }}
      />
    </View>
  )

  const bar = (
    <View style={{ gap: 8 }}>
      {errorLine}
      {approved ? (
        <View style={styles.approved} accessible accessibilityRole="text">
          <Icon name="ok" size={20} color={colors.success} />
          <Text variant="subhead" weight="500" style={{ flex: 1 }}>
            Approved{review?.approved_at === undefined ? '' : ` ${when(review.approved_at, now)}`}. Writing again reopens the review.
          </Text>
        </View>
      ) : (
        <View style={styles.row}>
          <Button
            title={unsent.length > 0 ? `Send ${unsent.length} to agent` : 'Nothing to send'}
            variant="outline"
            size="lg"
            flex
            disabled={readOnly || unsent.length === 0 || review === null}
            onPress={() => open({ kind: 'send' })}
          />
          <Button title="Approve" size="lg" flex icon="check" disabled={readOnly || review === null} onPress={() => open({ kind: 'approve' })} />
        </View>
      )}
    </View>
  )

  const sheets = (
    <ReviewSheets
      sheet={sheet}
      noun={noun}
      draft={draft}
      setDraft={setDraft}
      busy={busy}
      readOnly={readOnly}
      error={error}
      label={label}
      unsent={unsent}
      open={openCount}
      approveBody={approveBody}
      onClose={() => setSheet(null)}
      onSubmit={async () => {
        if (sheet === null) return
        const body = draft.trim()
        const action: ReviewAction<A> | null =
          sheet.kind === 'comment'
            ? body === ''
              ? null
              : { op: 'comment', anchor: sheet.anchor, body }
            : sheet.kind === 'reply'
              ? body === ''
                ? null
                : { op: 'reply', commentId: sheet.commentId, body }
              : sheet.kind === 'send'
                ? { op: 'message', body, send: 'unsent' }
                : { op: 'approve' }
        if (action === null) return
        if (await act(action)) {
          setSheet(null)
          setDraft('')
          if (sheet.kind === 'send' && !tablet) setTab('conversation')
        }
      }}
    />
  )

  if (tablet) {
    return (
      <Screen scroll={false} footer={bar}>
        <View style={styles.split}>
          <View style={[styles.docColumn, { borderRightColor: colors.border }]}>{document}</View>
          <View style={{ width: wide ? 440 : 360 }}>
            <View style={styles.sideHeader}>
              <PresenceLine presence={presence} noun={noun} documentPath={documentPath} />
              <Segments
                value={side}
                onChange={setSide}
                items={[
                  { id: 'conversation', label: 'Conversation' },
                  { id: 'comments', label: 'Comments', count: openCount },
                ]}
              />
            </View>
            <View style={{ flex: 1 }}>{side === 'comments' ? commentList : conversation}</View>
            {side === 'conversation' && <View style={[styles.sideComposer, { borderTopColor: colors.border }]}>{composer}</View>}
          </View>
        </View>
        {sheets}
      </Screen>
    )
  }

  return (
    <Screen
      scroll={false}
      header={
        <View style={styles.tabs}>
          <Segments
            value={tab}
            onChange={setTab}
            items={[
              { id: 'document', label: noun === 'plan' ? 'Plan' : 'Document' },
              { id: 'comments', label: 'Comments', count: openCount },
              { id: 'conversation', label: 'Chat' },
            ]}
          />
        </View>
      }
      footer={tab === 'conversation' ? composer : bar}
    >
      {tab === 'document' ? document : tab === 'comments' ? commentList : conversation}
      {sheets}
    </Screen>
  )
}

// ---------------------------------------------------------------------------

export function Refresh({ onRefresh }: { readonly onRefresh: () => Promise<unknown> }) {
  const { colors } = useTheme()
  const [refreshing, setRefreshing] = useState(false)
  return (
    <RefreshControl
      refreshing={refreshing}
      tintColor={colors.mutedForeground}
      onRefresh={async () => {
        setRefreshing(true)
        try {
          await onRefresh()
        } finally {
          setRefreshing(false)
        }
      }}
    />
  )
}

/** "now", "4 min ago". */
export function when(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const short = ago(now - t)
  return short === 'now' ? 'just now' : `${short} ago`
}

function SectionBlock<A extends AnyAnchor>({
  section,
  open,
  readOnly,
  onComment,
  onShowComments,
  onLayout,
}: {
  readonly section: DocSection<A>
  readonly open: number
  readonly readOnly: boolean
  readonly onComment: () => void
  readonly onShowComments: () => void
  readonly onLayout: (y: number) => void
}) {
  const title = plainHeading(section.title)
  return (
    <Pressable
      onLayout={(e) => onLayout(e.nativeEvent.layout.y)}
      onLongPress={readOnly ? undefined : onComment}
      delayLongPress={400}
      accessibilityActions={readOnly ? [] : [{ name: 'comment', label: `Comment on ${title}` }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'comment' && !readOnly) onComment()
      }}
      style={styles.section}
    >
      <View style={styles.sectionHeader}>
        <Text variant={section.depth <= 1 ? 'title' : section.depth === 2 ? 'title3' : 'headline'} accessibilityRole="header" style={{ flex: 1 }}>
          {title}
        </Text>
        {open > 0 && (
          <Pressable onPress={onShowComments} accessibilityRole="button" accessibilityLabel={`${open} open comment${open === 1 ? '' : 's'} on ${title}`} hitSlop={10}>
            <Badge tone="attention" label={`${open}`} />
          </Pressable>
        )}
        <IconButton icon="comment" label={`Comment on ${title}`} disabled={readOnly} onPress={onComment} />
      </View>
      {section.body.trim() !== '' && <Markdown source={section.body} />}
    </Pressable>
  )
}

function Thread<A extends AnyAnchor>({
  comment,
  label,
  now,
  readOnly,
  busy,
  onReveal,
  onReply,
  onStatus,
  onDiscard,
}: {
  readonly comment: CommentOn<A>
  readonly label: string
  readonly now: number
  readonly readOnly: boolean
  readonly busy: boolean
  readonly onReveal?: () => void
  readonly onReply: () => void
  readonly onStatus: (status: 'open' | 'resolved') => void
  readonly onDiscard: () => void
}) {
  const { colors, radius } = useTheme()
  const draft = comment.author.kind === 'human' && comment.sent_at === undefined
  const resolved = comment.status === 'resolved'
  return (
    <View
      style={[
        styles.thread,
        { borderColor: colors.border, backgroundColor: colors.card, borderRadius: radius + 6 },
        draft && { borderStyle: 'dashed' },
        resolved && { opacity: 0.75 },
      ]}
    >
      <View style={styles.threadHeader}>
        {onReveal === undefined ? (
          <Text variant="footnote" weight="600" style={{ flex: 1 }} numberOfLines={2}>
            {label}
          </Text>
        ) : (
          <Pressable onPress={onReveal} accessibilityRole="link" accessibilityHint="Shows where this comment is" style={styles.reveal}>
            <Text variant="footnote" weight="600" color="primary" numberOfLines={2}>
              {label}
            </Text>
          </Pressable>
        )}
        {draft ? <Badge tone="wait" label="Draft · not sent" /> : resolved ? <Badge tone="ok" label="Resolved" /> : <Badge tone="idle" label="Sent" />}
      </View>
      {comment.quote !== undefined && (
        <View style={[styles.quote, { borderLeftColor: colors.line }]}>
          <Text variant="mono" color="muted" selectable>
            {comment.quote}
          </Text>
        </View>
      )}
      <Said who={comment.author.kind} at={comment.created_at} body={comment.body} now={now} />
      {comment.replies.map((reply) => (
        <View key={reply.id} style={[styles.reply, { borderLeftColor: colors.line }]}>
          <Said who={reply.author.kind} at={reply.created_at} body={reply.body} now={now} />
          {reply.author.kind === 'human' && reply.sent_at === undefined && <Badge tone="wait" label="Not sent" />}
        </View>
      ))}
      <View style={styles.threadActions}>
        <Button title="Reply" variant="ghost" icon="comment" disabled={readOnly || busy} onPress={onReply} />
        <Button title={resolved ? 'Reopen' : 'Resolve'} variant="ghost" icon={resolved ? 'refresh' : 'check'} disabled={readOnly || busy} onPress={() => onStatus(resolved ? 'open' : 'resolved')} />
        <View style={{ flex: 1 }} />
        {draft && comment.replies.length === 0 && <IconButton icon="trash" label="Discard this draft" tint={colors.destructive} disabled={readOnly || busy} onPress={onDiscard} />}
      </View>
    </View>
  )
}

function Said({ who, at, body, now }: { readonly who: 'human' | 'agent'; readonly at: string; readonly body: string; readonly now: number }) {
  return (
    <View style={{ gap: 2 }}>
      <Text variant="caption" color="muted">
        {who === 'agent' ? 'Agent' : 'You'} · {when(at, now)}
      </Text>
      <Markdown source={body} variant="subhead" />
    </View>
  )
}

const HOSTED: Readonly<Partial<Record<string, string>>> = {
  starting: 'is starting.',
  working: 'is working on your last message.',
  awaiting_review: 'is waiting. A message starts its next turn.',
  stalled: 'stopped and needs you on its session.',
  interrupted: 'was interrupted. Retry it from its session.',
}

/** Who is on the other end of the review right now (§19.3, §21.4). */
export function PresenceLine({ presence, noun, documentPath }: { readonly presence: PresenceResponse | null; readonly noun: Noun; readonly documentPath: string }) {
  const { colors, radius } = useTheme()
  const now = useNow(30_000)
  if (presence === null) return null
  let tone: Tone
  let text: string
  switch (presence.state) {
    case 'hosted':
      tone = presence.status === 'working' || presence.status === 'starting' ? 'active' : presence.status === 'stalled' || presence.status === 'interrupted' ? 'attention' : 'ok'
      text = `A maestro-hosted agent answers this review and ${HOSTED[presence.status] ?? 'is attached.'}`
      break
    case 'listening':
      tone = 'ok'
      text = 'The agent is listening. Messages reach it at once.'
      break
    case 'working':
      tone = 'active'
      text = 'The agent picked up your last message and is working on it.'
      break
    case 'away':
      tone = 'idle'
      text = `No agent is listening${presence.lastSeenAt === null ? '' : ` · last seen ${when(presence.lastSeenAt, now)}`}.`
      break
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={styles.presence} accessible accessibilityRole="text">
        <ToneDot tone={tone} pulse={presence.state === 'listening' || tone === 'active'} />
        <Text variant="footnote" style={{ flex: 1 }}>
          {text}
        </Text>
      </View>
      {presence.state === 'away' && (
        <View style={[styles.away, { borderColor: colors.border, borderRadius: radius }]}>
          <Text variant="footnote" color="muted">
            Comments and messages are kept. In the session that wrote the {noun}, say “check the review”, or have any agent run:
          </Text>
          <Text variant="mono" selectable>
            vinta-ai-maestro review wait {documentPath}
          </Text>
          <Text variant="footnote" color="muted">
            To host an agent that answers here, use maestro’s page on the computer.
          </Text>
        </View>
      )}
    </View>
  )
}

function Conversation<A extends AnyAnchor>({
  review,
  presence,
  noun,
  now,
  label,
  documentPath,
  showPresence,
  onRefresh,
  onReveal,
}: {
  readonly review: ReviewState<A> | null
  readonly presence: PresenceResponse | null
  readonly noun: Noun
  readonly now: number
  readonly label: (anchor: A) => string
  readonly documentPath: string
  readonly showPresence: boolean
  readonly onRefresh: () => Promise<unknown>
  readonly onReveal: (anchor: A) => void
}) {
  const { colors } = useTheme()
  const { tablet } = useLayout()
  const scroll = useRef<ScrollViewInstance | null>(null)
  const conversation = review?.conversation ?? []
  const byId = new Map((review?.comments ?? []).map((c) => [c.id, c]))
  const working = presence?.state === 'working' || (presence?.state === 'hosted' && (presence.status === 'working' || presence.status === 'starting'))

  return (
    <ScrollView
      ref={scroll}
      contentContainerStyle={[styles.content, { gap: 12 }]}
      refreshControl={<Refresh onRefresh={onRefresh} />}
      onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      keyboardShouldPersistTaps="handled"
    >
      {showPresence && !tablet && <PresenceLine presence={presence} noun={noun} documentPath={documentPath} />}
      {conversation.length === 0 ? (
        <EmptyState
          icon="chat"
          title="No messages yet"
          body={
            noun === 'plan'
              ? 'Ask the agent why a phase is shaped the way it is, or tell it what to change. It edits the plan and this screen updates.'
              : 'Ask the agent why a decision went the way it did, or tell it what to change. It edits the architecture and this screen updates.'
          }
        />
      ) : (
        conversation.map((message) => {
          const time = when(message.created_at, now)
          if (message.kind === 'approval') {
            return (
              <View key={message.id} style={styles.approval}>
                <Badge tone="ok" label={`${noun === 'plan' ? 'Plan' : 'Architecture'} approved`} />
                <Text variant="caption" color="muted">
                  {time}
                </Text>
              </View>
            )
          }
          const human = message.author.kind === 'human'
          const sent = (message.comment_ids ?? []).map((id) => ({ id, comment: byId.get(id) }))
          return (
            <View key={message.id} style={{ gap: 6 }}>
              {(message.body !== '' || sent.length === 0) && (
                <Bubble
                  mine={human}
                  author={human ? 'You' : (message.author.name ?? 'Agent')}
                  time={human && message.delivered_at !== undefined ? `${time} · read` : time}
                  markdown={message.body}
                />
              )}
              {sent.length > 0 && (
                <View style={[styles.sent, human && { justifyContent: 'flex-end' }]}>
                  <Icon name="comment" size={14} color={colors.mutedForeground} />
                  <Text variant="caption" color="muted">
                    {message.body === '' ? `${time} · ` : ''}Sent {sent.length} comment{sent.length === 1 ? '' : 's'}
                  </Text>
                  {sent.map(({ id, comment }) =>
                    comment === undefined ? null : (
                      <Pressable
                        key={id}
                        onPress={() => onReveal(comment.anchor)}
                        accessibilityRole="button"
                        accessibilityLabel={`Show ${label(comment.anchor)}`}
                        hitSlop={8}
                        style={[styles.sentChip, { backgroundColor: colors.muted }]}
                      >
                        <Text variant="caption" numberOfLines={1}>
                          {label(comment.anchor)}
                        </Text>
                      </Pressable>
                    ),
                  )}
                </View>
              )}
            </View>
          )
        })
      )}
      {working && (
        <View style={styles.presence}>
          <Icon name="sparkles" size={16} color={colors.mutedForeground} />
          <Text variant="footnote" color="muted">
            The agent is revising the {noun}…
          </Text>
        </View>
      )}
    </ScrollView>
  )
}

/** A multiline field for a sheet. Its text stays until the write succeeds. */
export function Field({ value, onChange, placeholder, autoFocus = true }: { readonly value: string; readonly onChange: (text: string) => void; readonly placeholder: string; readonly autoFocus?: boolean }) {
  const { colors, radius } = useTheme()
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={colors.mutedForeground}
      accessibilityLabel={placeholder}
      multiline
      autoFocus={autoFocus}
      textAlignVertical="top"
      style={[styles.field, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.card, borderRadius: radius + 4 }]}
    />
  )
}

function ReviewSheets<A extends AnyAnchor>({
  sheet,
  noun,
  draft,
  setDraft,
  busy,
  readOnly,
  error,
  label,
  unsent,
  open,
  approveBody,
  onClose,
  onSubmit,
}: {
  readonly sheet: SheetState<A>
  readonly noun: Noun
  readonly draft: string
  readonly setDraft: (text: string) => void
  readonly busy: boolean
  readonly readOnly: boolean
  readonly error: string | null
  readonly label: (anchor: A) => string
  readonly unsent: readonly CommentOn<A>[]
  readonly open: number
  readonly approveBody: string
  readonly onClose: () => void
  readonly onSubmit: () => Promise<void>
}) {
  const { tones } = useTheme()
  const empty = draft.trim() === ''
  const errorLine = error === null ? null : (
    <Text variant="footnote" color="destructive" accessibilityLiveRegion="polite">
      {error}
    </Text>
  )
  const submit = (title: string, disabled: boolean) => (
    <Button title={title} size="lg" disabled={disabled || readOnly} loading={busy} onPress={() => void onSubmit()} />
  )
  return (
    <>
      <Sheet visible={sheet?.kind === 'comment'} title="Comment" onClose={onClose} footer={submit('Save draft', empty)}>
        {sheet?.kind === 'comment' && (
          <Text variant="footnote" color="muted">
            On {label(sheet.anchor)}
          </Text>
        )}
        <Field value={draft} onChange={setDraft} placeholder="What should change, or what is unclear?" />
        <Text variant="footnote" color="muted">
          Saved as a draft. It goes to the agent when you press Send.
        </Text>
        {errorLine}
      </Sheet>
      <Sheet visible={sheet?.kind === 'reply'} title="Reply" onClose={onClose} footer={submit('Reply', empty)}>
        {sheet?.kind === 'reply' && (
          <Text variant="footnote" color="muted">
            On {sheet.label}
          </Text>
        )}
        <Field value={draft} onChange={setDraft} placeholder="Your reply" />
        <Text variant="footnote" color="muted">
          It goes to the agent with the next Send.
        </Text>
        {errorLine}
      </Sheet>
      <Sheet visible={sheet?.kind === 'send'} title={`Send ${unsent.length} to the agent`} onClose={onClose} footer={submit('Send', unsent.length === 0)}>
        <Text variant="subhead" color="muted">
          One message carries every unsent thread, like submitting a code review. The agent answers each one.
        </Text>
        <View style={{ gap: 8 }}>
          {unsent.map((comment) => (
            <View key={comment.id} style={styles.unsent}>
              <Icon name="comment" size={16} color={tones.wait.foreground} />
              <Text variant="subhead" style={{ flex: 1 }} numberOfLines={2}>
                {label(comment.anchor)}: {firstLine(comment.body)}
              </Text>
            </View>
          ))}
        </View>
        <Field value={draft} onChange={setDraft} placeholder="Add a message (optional)" autoFocus={false} />
        {errorLine}
      </Sheet>
      <Sheet visible={sheet?.kind === 'approve'} title={`Approve this ${noun}?`} onClose={onClose} footer={submit('Approve', false)}>
        <Text variant="subhead" color="muted">
          {approveBody}
        </Text>
        {(open > 0 || unsent.length > 0) && (
          <Text variant="subhead" style={{ color: tones.wait.foreground }}>
            {[open > 0 ? `${open} comment${open === 1 ? ' is' : 's are'} still open` : null, unsent.length > 0 ? `${unsent.length} draft${unsent.length === 1 ? '' : 's'} won’t be sent` : null]
              .filter(Boolean)
              .join(', and ')}
            .
          </Text>
        )}
        {errorLine}
      </Sheet>
    </>
  )
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? ''
  return line.length > 90 ? `${line.slice(0, 89)}…` : line
}

/** A card of problems by location: a plan's validation issues, an architecture's check. */
export function IssueList({ tone, title, issues }: { readonly tone: Tone; readonly title: string; readonly issues: readonly { readonly path: string; readonly message: string }[] }) {
  const { tones, radius } = useTheme()
  if (issues.length === 0) return null
  return (
    <View style={[styles.issues, { backgroundColor: tones[tone].soft, borderRadius: radius + 4 }]} accessibilityRole="alert">
      <Text variant="headline" style={{ color: tones[tone].foreground }}>
        {title}
      </Text>
      {issues.map((issue, i) => (
        <View key={i} style={{ gap: 2 }}>
          {issue.path !== '' && (
            <Text variant="mono" style={{ color: tones[tone].foreground }}>
              {issue.path}
            </Text>
          )}
          <Text variant="footnote" style={{ color: tones[tone].foreground }}>
            {issue.message}
          </Text>
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 20, paddingBottom: 32 },
  contentTablet: { paddingHorizontal: 28 },
  tabs: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8 },
  split: { flex: 1, flexDirection: 'row' },
  docColumn: { flex: 1, borderRightWidth: StyleSheet.hairlineWidth },
  sideHeader: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8, gap: 10 },
  sideComposer: { borderTopWidth: StyleSheet.hairlineWidth, padding: 12 },
  section: { gap: 8 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  focus: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: -8 },
  thread: { borderWidth: 1, padding: 14, gap: 10 },
  threadHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  reveal: { flex: 1, minHeight: 24 },
  quote: { borderLeftWidth: 3, paddingLeft: 10 },
  reply: { borderLeftWidth: 2, paddingLeft: 12, marginLeft: 4, gap: 4 },
  threadActions: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: -12, marginBottom: -6 },
  approved: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 50 },
  row: { flexDirection: 'row', gap: 10 },
  presence: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  away: { borderWidth: 1, borderStyle: 'dashed', padding: 12, gap: 8 },
  approval: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  sent: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  sentChip: { minHeight: 28, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 14, maxWidth: 240 },
  field: { minHeight: 110, maxHeight: 220, borderWidth: 1, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 12, fontSize: 16 },
  unsent: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  issues: { padding: 14, gap: 8 },
})
