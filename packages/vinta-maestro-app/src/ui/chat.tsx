/**
 * A conversation with an agent: bubbles, and a composer with a 44 pt send button.
 *
 * What the person typed is never logged and never copied into an error (SPEC §11).
 */
import { useState, type ReactNode } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'

import { useTheme } from '../theme'
import { IconButton } from './controls'
import { Markdown } from './markdown'
import { Text } from './text'

export function Bubble({ mine, author, time, children, markdown }: { readonly mine: boolean; readonly author?: string; readonly time?: string; readonly children?: ReactNode; readonly markdown?: string }) {
  const { colors, radius } = useTheme()
  return (
    <View style={[styles.bubbleRow, mine && { justifyContent: 'flex-end' }]}>
      <View
        style={[
          styles.bubble,
          { borderRadius: radius + 8 },
          mine ? { backgroundColor: colors.primary, borderBottomRightRadius: 6 } : { backgroundColor: colors.muted, borderBottomLeftRadius: 6 },
        ]}
      >
        {(author !== undefined || time !== undefined) && (
          <Text variant="caption" color={mine ? 'onPrimary' : 'muted'} style={{ marginBottom: 2, opacity: mine ? 0.85 : 1 }}>
            {[author, time].filter(Boolean).join(' · ')}
          </Text>
        )}
        {markdown !== undefined ? (mine ? <Text variant="callout" color="onPrimary">{markdown}</Text> : <Markdown source={markdown} />) : children}
      </View>
    </View>
  )
}

/** `false` when the send failed and the text should stay in the box. */
export type SendResult = void | boolean

export function Composer({ placeholder, onSend, disabled = false, note, sending = false }: { readonly placeholder: string; readonly onSend: (text: string) => SendResult | Promise<SendResult>; readonly disabled?: boolean; readonly note?: string; readonly sending?: boolean }) {
  const { colors, radius } = useTheme()
  const [text, setText] = useState('')
  const empty = text.trim().length === 0
  return (
    <View style={{ gap: 6 }}>
      <View style={[styles.composer, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: radius + 12 }]}>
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
          onPress={async () => {
            const value = text.trim()
            if (value.length === 0) return
            // A failed send keeps the words: return false, or throw.
            const sent = await Promise.resolve(onSend(value)).catch(() => false as const)
            if (sent !== false) setText('')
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
  bubbleRow: { flexDirection: 'row' },
  bubble: { maxWidth: '88%', paddingHorizontal: 14, paddingVertical: 10 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', borderWidth: 1, paddingLeft: 14, paddingRight: 4, paddingVertical: 4 },
  input: { flex: 1, minHeight: 40, maxHeight: 140, fontSize: 16, paddingTop: 10, paddingBottom: 10 },
})
