/**
 * The run's coordinator (/runs/[runId]/coordinator): its conversation, and a box to ask it about the
 * run — what is blocked, why a phase failed, what it would take to move on. The page's
 * `Monitor.tsx` and `CoordinatorDock.tsx`.
 *
 * The conversation is the journal's and the turn is the daemon's: asking returns as soon as the
 * daemon accepts the question, and the answer arrives in the conversation entry by entry. So it is
 * re-read every second while a turn is running and slowly otherwise, and leaving the screen never
 * cuts an answer short. It works on a run that has ended too, which is when most questions get
 * asked.
 */
import { Stack, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { RefreshControl, ScrollView, View, type ScrollViewInstance } from 'react-native'

import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { useTheme } from '@/theme'
import { Transcript, useTranscriptRows } from '@/transcript/Transcript'
import { EmptyState, ErrorState, Screen, useReadOnly } from '@/ui/layout'
import { SkeletonRows } from '@/ui/lists'
import { Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { MessageBox, readFailure, refusalOf, type Refusal } from './shared'

const THINKING_MS = 1_000
const IDLE_MS = 15_000

export default function CoordinatorScreen() {
  const { runId = '' } = useLocalSearchParams<{ runId: string }>()
  const { colors } = useTheme()
  const readOnly = useReadOnly()
  const [thinking, setThinking] = useState(false)
  const [model, setModel] = useState<string | null>(null)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const conversation = useDaemonQuery(['run', runId, 'coordinator'], (c) => c.runs.conversation(runId), { refetchInterval: thinking ? THINKING_MS : IDLE_MS })
  const ask = useDaemonMutation((c, text: string) => c.runs.ask(runId, text), [['run', runId, 'coordinator']])
  const rows = useTranscriptRows(conversation.data?.entries)

  useEffect(() => {
    if (conversation.data !== undefined) setThinking(conversation.data.pending)
    // Every read, not every change: a re-read that finds nothing new still says whether a turn runs.
  }, [conversation.dataUpdatedAt])

  // Follow the end while new entries arrive, unless the reader scrolled up to read.
  const scroll = useRef<ScrollViewInstance | null>(null)
  const atEnd = useRef(true)

  const send = async (text: string): Promise<boolean> => {
    setRefusal(null)
    try {
      const asked = await ask.mutateAsync(text)
      setModel(asked.model)
      setThinking(true)
      atEnd.current = true
      return true
    } catch (error) {
      const r = refusalOf(error)
      setRefusal(r.conflict ? { ...r, text: 'The coordinator is still answering the last question. Ask again when it has finished.' } : r)
      return false
    }
  }

  const footer = refusal?.forbidden ? (
    <Text variant="footnote" color="muted">
      Asking the coordinator isn’t allowed from this device. Use the computer.
    </Text>
  ) : (
    <MessageBox placeholder="Ask about this run" disabled={readOnly || thinking} sending={ask.isPending} note={thinking ? `The coordinator is answering${model === null ? '' : ` (${model})`}…` : undefined} onSend={send} />
  )

  let body
  if (conversation.data === undefined) {
    body = conversation.isError ? (
      <ErrorState title="Couldn’t load the conversation" body={readFailure(conversation.error)} onRetry={() => void conversation.refetch()} />
    ) : (
      <SkeletonRows count={3} />
    )
  } else if (rows.length === 0 && !thinking) {
    body = <EmptyState icon="chat" title="Ask the coordinator" body="It reads the whole run. Ask what is blocked, why a phase failed, or whether a later phase still makes sense given what an earlier one found." />
  } else {
    body = (
      <>
        <Transcript rows={rows} />
        {thinking && (
          <Text variant="footnote" color="muted">
            Thinking…
          </Text>
        )}
      </>
    )
  }

  return (
    <Screen scroll={false} footer={footer}>
      <Stack.Screen options={{ title: 'Coordinator' }} />
      <ScrollView
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 24 }}
        onScroll={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent
          atEnd.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 80
        }}
        scrollEventThrottle={100}
        onContentSizeChange={() => {
          if (atEnd.current) scroll.current?.scrollToEnd({ animated: false })
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={colors.mutedForeground}
            onRefresh={async () => {
              setRefreshing(true)
              try {
                await conversation.refetch()
              } finally {
                setRefreshing(false)
              }
            }}
          />
        }
      >
        {refusal !== null && !refusal.forbidden && <Notice tone={refusal.conflict ? 'attention' : 'error'} icon="error" title="Not asked">{refusal.text}</Notice>}
        <View style={{ gap: 16 }}>{body}</View>
      </ScrollView>
    </Screen>
  )
}
