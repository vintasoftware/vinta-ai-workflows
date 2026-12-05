/**
 * A transcript, as the page's Entries view reads it: maestro's own `fold` (ui/src/transcript.ts)
 * turns the daemon's entries into rows, and this renders them natively.
 *
 * - Prose is Markdown. The operator's own words are a bubble on the right.
 * - A tool call is its verb and target on one line, with a disclosure for its arguments and
 *   output. Consecutive reads and searches fold into one "Explored" row, as on the page.
 * - Thinking is collapsed by default.
 * - A band names the author (Implementer, Reviewer, You…) where it changes.
 *
 * Transcript text is repository content (SPEC §11): it is rendered, never logged or stored.
 */
import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import {
  bodyOf,
  fold,
  hasMore,
  headlineOf,
  isExploration,
  settled,
  type Row,
  type ToolKind,
} from '../../../vinta-ai-maestro/ui/src/transcript.ts'
import { useTheme } from '../theme'
import { Bubble } from '../ui/chat'
import { Icon, type IconName } from '../ui/icon'
import { Markdown } from '../ui/markdown'
import { Text } from '../ui/text'

export type { Row } from '../../../vinta-ai-maestro/ui/src/transcript.ts'

const ROLE_NAMES: Readonly<Record<string, string>> = {
  operator: 'You',
  implementer: 'Implementer',
  reviewer: 'Reviewer',
  fixer: 'Fixer',
  chore: 'Chore',
  'conflict-fixer': 'Conflict fixer',
  gate: 'Gate',
  monitor: 'Coordinator',
  maestro: 'Maestro',
}

const TOOL_ICONS: Readonly<Record<ToolKind, IconName>> = {
  read: 'features',
  edit: 'comment',
  write: 'features',
  shell: 'terminal',
  search: 'review',
  glob: 'review',
  list: 'plan',
  fetch: 'wifi',
  web: 'wifi',
  agent: 'sparkles',
  todo: 'check',
  other: 'bolt',
}

/** Rows from raw entries; `offset` is the index of the first entry in the daemon's tail. */
export function useTranscriptRows(entries: readonly unknown[] | undefined, offset: number = 0): readonly Row[] {
  return useMemo(() => (entries === undefined ? [] : fold(entries, offset)), [entries, offset])
}

export function Transcript({ rows, emptyText = 'Nothing yet.' }: { readonly rows: readonly Row[]; readonly emptyText?: string }) {
  if (rows.length === 0) {
    return (
      <Text variant="subhead" color="muted">
        {emptyText}
      </Text>
    )
  }
  return (
    <View style={styles.list}>
      {rows.map((row, i) => {
        const previous = rows[i - 1]
        const turn = row.role !== null && (row.role !== previous?.role || row.chore !== previous?.chore)
        return (
          <View key={row.at} style={{ gap: 6 }}>
            {turn && <AuthorBand role={row.role as string} chore={row.chore} />}
            <Entry row={row} />
          </View>
        )
      })}
    </View>
  )
}

function AuthorBand({ role, chore }: { readonly role: string; readonly chore: string | null }) {
  const { colors } = useTheme()
  return (
    <View style={styles.band} accessibilityRole="header">
      <View style={[styles.bandLine, { flexGrow: 0, width: 12, backgroundColor: colors.border }]} />
      <Text variant="caption" weight="600" color="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>
        {(ROLE_NAMES[role] ?? role) + (chore === null ? '' : ` · ${chore}`)}
      </Text>
      <View style={[styles.bandLine, { backgroundColor: colors.border }]} />
    </View>
  )
}

function Entry({ row }: { readonly row: Row }) {
  const { colors, tones, radius } = useTheme()
  const [open, setOpen] = useState(false)
  const view = row.views[0]
  if (view === undefined) return null

  if (row.shape === 'prose') {
    if (view.author === 'operator') return <Bubble mine markdown={bodyOf(row)} />
    const tone = view.tone === null ? null : tones[view.tone]
    return (
      <View style={tone !== null && { borderLeftWidth: 3, borderLeftColor: tone.strong, paddingLeft: 10 }}>
        <Markdown source={bodyOf(row)} />
      </View>
    )
  }

  const exploring = isExploration(row)
  const tool = view.tool
  const icon: IconName = exploring ? 'review' : tool === null ? (row.shape === 'thinking' ? 'sparkles' : 'bolt') : TOOL_ICONS[tool.kind]
  const label = exploring ? (settled(row) ? 'Explored' : 'Exploring…') : view.label
  const headline = headlineOf(row)
  const expandable = hasMore(row)
  const result = row.results[0] ?? null
  return (
    <View style={[styles.tool, { backgroundColor: colors.muted, borderRadius: radius }]}>
      <Pressable
        disabled={!expandable}
        onPress={() => setOpen((o) => !o)}
        accessibilityRole={expandable ? 'button' : undefined}
        accessibilityState={expandable ? { expanded: open } : undefined}
        style={styles.toolHead}
      >
        <Icon name={icon} size={15} color={colors.mutedForeground} />
        <Text variant="footnote" weight="600" color={row.shape === 'thinking' ? 'muted' : 'foreground'} numberOfLines={open ? undefined : 1} style={styles.toolLabel}>
          {label}
        </Text>
        <Text variant="footnote" color="muted" numberOfLines={open ? undefined : 1} style={{ flex: 1 }}>
          {tool?.target ?? headline}
        </Text>
        {result?.tone === 'error' && <Icon name="error" size={14} color={tones.error.strong} />}
        {expandable && <Icon name={open ? 'chevronLeft' : 'chevronRight'} size={12} color={colors.mutedForeground} />}
      </Pressable>
      {open && (
        <View style={{ gap: 8, paddingTop: 6 }}>
          {exploring ? (
            row.views.map((v, i) => (
              <Text key={i} variant="mono" color="muted" numberOfLines={2}>
                {v.label} {v.tool?.target ?? v.headline}
              </Text>
            ))
          ) : row.shape === 'thinking' ? (
            <Markdown source={bodyOf(row)} variant="footnote" />
          ) : (
            <>
              {tool?.command !== null && tool?.command !== undefined && (
                <Text variant="mono" selectable>
                  $ {tool.command}
                </Text>
              )}
              {tool?.args.map(([k, v]) => (
                <Text key={k} variant="mono" color="muted" numberOfLines={4}>
                  {k}: {v}
                </Text>
              ))}
              {result !== null && result.body.length > 0 && (
                <Text variant="mono" selectable numberOfLines={30}>
                  {result.body}
                </Text>
              )}
            </>
          )}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  list: { gap: 12 },
  band: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 6 },
  bandLine: { height: StyleSheet.hairlineWidth, flexGrow: 1 },
  tool: { paddingHorizontal: 12, paddingVertical: 8 },
  // Leaves the target beside it room when a tool's name is long.
  toolLabel: { flexShrink: 1, maxWidth: '60%' },
  toolHead: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 28 },
})
