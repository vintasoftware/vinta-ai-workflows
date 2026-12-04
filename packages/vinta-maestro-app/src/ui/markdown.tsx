/**
 * Markdown as native views: `marked`'s lexer, rendered block by block. Specs, plans, agent replies
 * and questions are Markdown on the page, and here.
 *
 * Links open in the browser only when they are http(s). Raw HTML is shown as text, never
 * interpreted. A Mermaid block is shown as its source with a label: drawing diagrams on the phone
 * is not done here (SPEC §25.4 lists what the app leaves to the computer).
 */
import { marked, type Token, type Tokens } from 'marked'
import { Fragment, type ReactNode } from 'react'
import { Linking, ScrollView, StyleSheet, View } from 'react-native'

import { useTheme } from '../theme'
import { Text, type TextVariant } from './text'

export function Markdown({ source, variant = 'callout' }: { readonly source: string; readonly variant?: TextVariant }) {
  const tokens = marked.lexer(source)
  return <View style={styles.blocks}>{tokens.map((token, i) => <Block key={i} token={token} variant={variant} />)}</View>
}

function Block({ token, variant }: { readonly token: Token; readonly variant: TextVariant }): ReactNode {
  const { colors, radius } = useTheme()
  switch (token.type) {
    case 'space':
      return null
    case 'heading': {
      const t = token as Tokens.Heading
      const level: TextVariant = t.depth <= 1 ? 'title' : t.depth === 2 ? 'title3' : 'headline'
      return (
        <Text variant={level} accessibilityRole="header">
          <Inline tokens={t.tokens} />
        </Text>
      )
    }
    case 'paragraph':
      return (
        <Text variant={variant}>
          <Inline tokens={(token as Tokens.Paragraph).tokens} />
        </Text>
      )
    case 'list': {
      const t = token as Tokens.List
      return (
        <View style={styles.list}>
          {t.items.map((item, i) => (
            <View key={i} style={styles.item}>
              <Text variant={variant} color="muted" style={styles.bullet}>
                {item.task ? (item.checked ? '☑' : '☐') : t.ordered ? `${Number(t.start || 1) + i}.` : '•'}
              </Text>
              <View style={{ flex: 1, gap: 4 }}>
                {item.tokens.map((child, j) =>
                  child.type === 'text' ? (
                    <Text key={j} variant={variant}>
                      <Inline tokens={(child as Tokens.Text).tokens ?? [child]} />
                    </Text>
                  ) : (
                    <Block key={j} token={child} variant={variant} />
                  ),
                )}
              </View>
            </View>
          ))}
        </View>
      )
    }
    case 'code': {
      const t = token as Tokens.Code
      return (
        <View style={[styles.code, { backgroundColor: colors.muted, borderRadius: radius }]}>
          {t.lang === 'mermaid' && (
            <Text variant="caption" color="muted" style={{ marginBottom: 6 }}>
              Diagram (opens drawn on your computer)
            </Text>
          )}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text variant="mono" selectable>
              {t.text}
            </Text>
          </ScrollView>
        </View>
      )
    }
    case 'blockquote':
      return (
        <View style={[styles.quote, { borderLeftColor: colors.line }]}>
          {(token as Tokens.Blockquote).tokens.map((child, i) => (
            <Block key={i} token={child} variant={variant} />
          ))}
        </View>
      )
    case 'hr':
      return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.border }} />
    case 'table': {
      const t = token as Tokens.Table
      return (
        <ScrollView horizontal>
          <View style={[styles.table, { borderColor: colors.border }]}>
            {[t.header, ...t.rows].map((row, r) => (
              <View key={r} style={[styles.tr, r > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }]}>
                {row.map((cell, c) => (
                  <View key={c} style={styles.td}>
                    <Text variant="footnote" weight={r === 0 ? '600' : undefined}>
                      <Inline tokens={cell.tokens} />
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )
    }
    default:
      return <Text variant={variant}>{'raw' in token ? String(token.raw).trim() : ''}</Text>
  }
}

function Inline({ tokens }: { readonly tokens: readonly Token[] | undefined }): ReactNode {
  const { colors } = useTheme()
  if (tokens === undefined) return null
  return tokens.map((token, i) => {
    switch (token.type) {
      case 'strong':
        return (
          <Text key={i} style={{ fontWeight: '700' }}>
            <Inline tokens={(token as Tokens.Strong).tokens} />
          </Text>
        )
      case 'em':
        return (
          <Text key={i} style={{ fontStyle: 'italic' }}>
            <Inline tokens={(token as Tokens.Em).tokens} />
          </Text>
        )
      case 'del':
        return (
          <Text key={i} style={{ textDecorationLine: 'line-through' }}>
            <Inline tokens={(token as Tokens.Del).tokens} />
          </Text>
        )
      case 'codespan':
        return (
          <Text key={i} variant="mono" style={{ backgroundColor: colors.muted }}>
            {decode((token as Tokens.Codespan).text)}
          </Text>
        )
      case 'link': {
        const t = token as Tokens.Link
        const safe = /^https?:\/\//i.test(t.href)
        return (
          <Text key={i} color="primary" onPress={safe ? () => void Linking.openURL(t.href) : undefined} accessibilityRole={safe ? 'link' : undefined}>
            <Inline tokens={t.tokens} />
          </Text>
        )
      }
      case 'br':
        return <Fragment key={i}>{'\n'}</Fragment>
      case 'text':
        return 'tokens' in token && token.tokens !== undefined ? (
          <Inline key={i} tokens={token.tokens} />
        ) : (
          <Fragment key={i}>{decode((token as Tokens.Text).text)}</Fragment>
        )
      default:
        return <Fragment key={i}>{'raw' in token ? decode(String(token.raw)) : ''}</Fragment>
    }
  })
}

/** marked escapes entities in text; native text shows them literally. */
function decode(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const styles = StyleSheet.create({
  blocks: { gap: 10 },
  list: { gap: 4 },
  item: { flexDirection: 'row', gap: 8 },
  bullet: { minWidth: 16 },
  code: { padding: 12 },
  quote: { borderLeftWidth: 3, paddingLeft: 12, gap: 8 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8 },
  tr: { flexDirection: 'row' },
  td: { width: 160, padding: 8 },
})
