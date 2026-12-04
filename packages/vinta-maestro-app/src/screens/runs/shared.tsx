/**
 * Pieces the run, phase and coordinator screens share: the message box steering and the
 * coordinator type into, and how a failed read or a refused write reads.
 *
 * What the person types stays in this component's state until the daemon has it: a failed send
 * keeps the text so nothing typed is lost, and nothing here logs or copies it (SPEC §11).
 */
import { useState, type ReactNode } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'

import { describeError } from '@/api/query'
import { isNetworkError, statusOf } from '@/api/maestro'
import { useTheme } from '@/theme'
import { IconButton } from '@/ui/controls'
import { ago } from '@/ui/layout'
import { Text } from '@/ui/text'

/** "2026-12-02-bookmark-folders" reads as "bookmark-folders": the date is on the row already. */
export function displayName(workflowId: string): string {
  return workflowId.replace(/^\d{4}-\d{2}-\d{2}-/, '')
}

/** "just now", "4 min ago". */
export function agoText(ms: number): string {
  const short = ago(ms)
  return short === 'now' ? 'just now' : `${short} ago`
}

/** Why a read failed, without anything it read. */
export function readFailure(error: unknown): string {
  const status = statusOf(error)
  if (status === 401) return 'This device was removed on the computer. Pair again.'
  if (status === 403) return 'This device isn’t allowed to read this. Use the computer.'
  if (status !== null) return `The daemon answered ${status}. It may be restarting.`
  if (isNetworkError(error)) return 'Couldn’t reach the daemon.'
  return 'The daemon’s answer didn’t match what this app expects. It may need an update.'
}

export interface Refusal {
  readonly text: string
  /** 403 `device_forbidden`: the device token may not do this. Offer the computer instead. */
  readonly forbidden: boolean
  /** 409: someone else did it first, or the thing is no longer in the state the write needs. */
  readonly conflict: boolean
}

/** A failed write, for the person. `halt` throws sentences of its own for its two 409s. */
export function refusalOf(error: unknown): Refusal {
  const status = statusOf(error)
  if (error instanceof Error && status === null && !isNetworkError(error) && /^(Nothing is running|The run is no longer running|That process)/.test(error.message)) {
    return { text: error.message.replace(/`/g, ''), forbidden: false, conflict: true }
  }
  return { text: describeError(error), forbidden: status === 403, conflict: status === 409 }
}

/**
 * A text box with a send button, for steering and for the coordinator. The text is cleared only
 * when `onSend` says it was delivered.
 */
export function MessageBox({
  placeholder,
  disabled = false,
  sending = false,
  note,
  above,
  onSend,
}: {
  readonly placeholder: string
  readonly disabled?: boolean
  readonly sending?: boolean
  readonly note?: string
  readonly above?: ReactNode
  readonly onSend: (text: string) => Promise<boolean>
}) {
  const { colors, radius } = useTheme()
  const [text, setText] = useState('')
  const empty = text.trim().length === 0
  return (
    <View style={{ gap: 8 }}>
      {above}
      <View style={[styles.box, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: radius + 12 }]}>
        <TextInput
          value={text}
          onChangeText={setText}
          editable={!disabled}
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          multiline
          style={[styles.input, { color: colors.foreground }]}
          accessibilityLabel={placeholder}
        />
        <IconButton
          icon="send"
          label="Send"
          filled
          disabled={disabled || empty || sending}
          onPress={() => {
            const value = text.trim()
            if (value.length === 0) return
            void onSend(value).then((sent) => {
              if (sent) setText('')
            })
          }}
        />
      </View>
      {note !== undefined && (
        <Text variant="caption" color="muted" style={{ paddingHorizontal: 12 }}>
          {note}
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  box: { flexDirection: 'row', alignItems: 'flex-end', borderWidth: 1, paddingLeft: 14, paddingRight: 4, paddingVertical: 4 },
  input: { flex: 1, minHeight: 40, maxHeight: 140, fontSize: 16, paddingTop: 10, paddingBottom: 10 },
})
