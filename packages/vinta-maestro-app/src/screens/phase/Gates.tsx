/**
 * A phase's gates (ui/src/Gates.tsx): one headline row each, the worst news first in the summary,
 * and the last lines of whichever one is opened in a sheet over the screen — where a test runner
 * prints its failures. The log is repository output: it is shown, never logged or copied anywhere
 * else.
 */
import { ScrollView, View } from 'react-native'

import type { NodeDetail } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { Tone } from '@/theme'
import { useTheme } from '@/theme'
import { Badge } from '@/ui/controls'
import { Sheet, elapsed, useNow } from '@/ui/layout'
import { Group, Row } from '@/ui/lists'
import { Text } from '@/ui/text'

type Gate = NodeDetail['gates'][number]

/** A phone sheet holds this much of a log comfortably; the computer has the rest. */
const LOG_LINES = 200

const LABELS: Readonly<Record<Gate['status'], string>> = { running: 'Running', passed: 'Passed', failed: 'Failed', timed_out: 'Timed out' }
const ORDER: readonly Gate['status'][] = ['failed', 'timed_out', 'running', 'passed']

/** A gate the runner had to kill is a result, not patience: `error`, like the page. */
function gateTone(status: Gate['status']): Tone {
  if (status === 'running') return 'active'
  return status === 'passed' ? 'ok' : 'error'
}

export function Gates({ gates, failing, open, onOpen }: { readonly gates: NodeDetail['gates']; readonly failing: string | null; readonly open: string | null; readonly onOpen: (gateId: string | null) => void }) {
  const now = useNow(gates.some((g) => g.status === 'running') ? 1_000 : 60_000)
  if (gates.length === 0) return null
  const summary = ORDER.flatMap((status) => {
    const count = gates.filter((g) => g.status === status).length
    return count === 0 ? [] : [`${count} ${LABELS[status].toLowerCase()}`]
  }).join(' · ')
  const current = open === null ? undefined : gates.find((g) => g.gateId === open)
  return (
    <>
      <Group title={`Gates · ${summary}`}>
        {gates.map((gate) => (
          <Row
            key={gate.gateId}
            onPress={() => onOpen(gate.gateId)}
            title={
              <Text variant="mono" weight="600" numberOfLines={1}>
                {gate.gateId}
              </Text>
            }
            subtitle={timing(gate, now) + (gate.gateId === failing ? ' · the question is about this one' : '')}
            trailing={<Badge tone={gate.gateId === failing && gate.status !== 'running' ? 'attention' : gateTone(gate.status)} label={LABELS[gate.status]} />}
            accessibilityLabel={`${gate.gateId} gate, ${LABELS[gate.status]}. Opens its log`}
          />
        ))}
      </Group>
      <GateLog gate={current} now={now} onClose={() => onOpen(null)} />
    </>
  )
}

function timing(gate: Gate, now: number): string {
  const parts: string[] = []
  if (gate.status === 'running') parts.push(gate.startedAt === null ? 'running' : `running for ${elapsed(now - gate.startedAt)}`)
  else if (gate.durationMs !== null) parts.push(gate.cached ? `took ${elapsed(gate.durationMs)} when it last ran` : `took ${elapsed(gate.durationMs)}`)
  if (gate.cached) parts.push('cached')
  if (gate.runs > 1) parts.push(`${gate.runs} runs`)
  return parts.length === 0 ? 'no timing on record' : parts.join(' · ')
}

function GateLog({ gate, now, onClose }: { readonly gate: Gate | undefined; readonly now: number; readonly onClose: () => void }) {
  const { colors, radius } = useTheme()
  const lines = gate === undefined || gate.log === '' ? [] : gate.log.replace(/\n$/, '').split('\n')
  const shown = lines.slice(-LOG_LINES)
  return (
    <Sheet visible={gate !== undefined} title={gate === undefined ? 'Gate log' : `${gate.gateId} · ${LABELS[gate.status].toLowerCase()}`} onClose={onClose}>
      {gate !== undefined && (
        <View style={{ gap: 8 }}>
          <Text variant="footnote" color="muted">
            {timing(gate, now)}
            {lines.length > shown.length ? ` · last ${shown.length} of ${lines.length} lines` : ''}
          </Text>
          {shown.length === 0 ? (
            <Text variant="subhead" color="muted">
              {gate.status === 'running' ? 'This gate has written nothing yet. Pull to refresh the phase to see its output.' : 'This gate wrote nothing.'}
            </Text>
          ) : (
            <ScrollView horizontal style={{ backgroundColor: colors.muted, borderRadius: radius }} contentContainerStyle={{ padding: 12 }}>
              <Text variant="mono" selectable style={{ fontSize: 12, lineHeight: 17 }}>
                {shown.join('\n')}
              </Text>
            </ScrollView>
          )}
        </View>
      )}
    </Sheet>
  )
}
