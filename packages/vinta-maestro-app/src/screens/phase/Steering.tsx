/**
 * Steering a phase (§9), as the page's `Steering.tsx` does it:
 *
 * - **Messages** — Add context and Redirect — go from the box at the foot of the screen: one Send,
 *   and a toggle that says whether the agent's current turn is stopped first. The sentence under it
 *   is what the scheduler will do with it, computed from the phase's status and its harness's
 *   declared capabilities before anything is pressed. Sending asks nothing: it is the phone's main
 *   action.
 * - **Lifecycle** — Pause and Abort — sit in a sheet behind the header's button. Abort kills the
 *   session and blocks every dependent, so it asks first. Take over needs a terminal, which a
 *   device never gets (SPEC §25.3): the sheet says so instead of offering it.
 */
import { useState } from 'react'
import { View } from 'react-native'

import type { RunSnapshot } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import { useTheme } from '@/theme'
import { Button, Segments } from '@/ui/controls'
import { Icon } from '@/ui/icon'
import { Sheet } from '@/ui/layout'
import { Group, Row } from '@/ui/lists'
import { Text } from '@/ui/text'

import type { RunNode } from '../runs/useRunStream'
import { MessageBox } from '../runs/shared'

export type Capabilities = NonNullable<RunSnapshot['harnesses'][number]['capabilities']>
export type NodeStatus = RunNode['status']
export type Mode = 'context' | 'redirect'

/** What an undeclared harness is assumed to do: nothing it has not claimed (the page's rule). */
const ASSUMED: Capabilities = { inject: false, interrupt: false, resume: true, pty: false, permissionControl: false, autoCompact: false, backgroundWork: false }

export function capabilitiesOf(snapshot: RunSnapshot | undefined, harness: string): Capabilities | null {
  return snapshot?.harnesses.find((h) => h.id === harness)?.capabilities ?? null
}

export function isSettled(status: NodeStatus): boolean {
  return status === 'done' || status === 'failed'
}

/** What Send will do, as the scheduler will do it. The page's `delivery`, word for word. */
export function delivery(mode: Mode, harness: string, status: NodeStatus, capabilities: Capabilities | null): string {
  const declared = capabilities ?? ASSUMED
  if (isSettled(status)) return 'This phase has finished. Messages can no longer reach it.'
  const running = status === 'running'
  if (mode === 'context') {
    if (!running) return 'No agent turn is running, so this is queued and given to the agent at the start of its next turn on this phase.'
    return declared.inject
      ? `Goes straight into the running ${harness} session. The agent reads it without stopping.`
      : `${harness} cannot take messages mid-turn, so this is queued and given to the agent at the start of its next turn on this phase.`
  }
  if (!running) return 'No agent turn is running, so nothing is stopped. The agent’s next turn on this phase starts with this instruction.'
  return declared.interrupt
    ? `Stops the current ${harness} turn now. The agent’s next turn starts with this instruction.`
    : `${harness} cannot be stopped mid-turn, so the current turn finishes first. The next one starts with this instruction.`
}

/** The message box with its mode toggle. Resolves true when the daemon took the message. */
export function SteerBox({
  harness,
  status,
  capabilities,
  disabled,
  sending,
  onSend,
}: {
  readonly harness: string
  readonly status: NodeStatus
  readonly capabilities: Capabilities | null
  readonly disabled: boolean
  readonly sending: boolean
  readonly onSend: (mode: Mode, text: string) => Promise<boolean>
}) {
  const [mode, setMode] = useState<Mode>('context')
  return (
    <MessageBox
      placeholder={mode === 'context' ? 'Tell the agent something' : 'A new instruction for the agent'}
      disabled={disabled}
      sending={sending}
      note={delivery(mode, harness, status, capabilities)}
      above={
        <Segments
          value={mode}
          onChange={setMode}
          items={[
            { id: 'context', label: 'Add context' },
            { id: 'redirect', label: 'Redirect' },
          ]}
        />
      }
      onSend={(text) => onSend(mode, text)}
    />
  )
}

/** Pause and Abort, and what this harness can and can't take. */
export function ControlsSheet({
  visible,
  name,
  harness,
  status,
  capabilities,
  disabled,
  busy,
  forbidden,
  onClose,
  onPause,
  onAbort,
  onCoordinator,
}: {
  readonly visible: boolean
  readonly name: string
  readonly harness: string
  readonly status: NodeStatus
  readonly capabilities: Capabilities | null
  readonly disabled: boolean
  readonly busy: boolean
  /** Operations the device was refused (403): offered as "use the computer" instead. */
  readonly forbidden: ReadonlySet<string>
  readonly onClose: () => void
  readonly onPause: () => void
  readonly onAbort: () => void
  readonly onCoordinator: () => void
}) {
  const { colors, tones } = useTheme()
  const [confirming, setConfirming] = useState(false)
  const settled = isSettled(status)
  const declared = capabilities ?? ASSUMED
  const close = () => {
    setConfirming(false)
    onClose()
  }

  if (confirming) {
    return (
      <Sheet
        visible={visible}
        title="Abort this phase?"
        onClose={close}
        footer={
          <Button
            title={`Abort ${name}`}
            variant="destructive"
            size="lg"
            loading={busy}
            disabled={disabled}
            onPress={() => {
              setConfirming(false)
              onAbort()
            }}
          />
        }
      >
        <Text variant="subhead" color="muted">
          The agent’s session is killed now and the phase is marked failed. Every phase that waits on it stays blocked; the rest of the run keeps going. While the run is in progress you can retry it, and a retry starts its pipeline from the top.
        </Text>
      </Sheet>
    )
  }

  const pausable = status === 'running' || status === 'awaiting_human'
  return (
    <Sheet visible={visible} title={`Steer ${name}`} onClose={close}>
      {!settled && (
        <Group>
          {forbidden.has('pause') ? (
            <Row leading={<Icon name="computer" size={20} />} title="Pause" subtitle="This device isn’t allowed to pause a phase. Use the computer." />
          ) : (
            <Row
              leading={<Icon name="pause" size={20} color={pausable && !disabled ? colors.foreground : colors.mutedForeground} />}
              title="Pause"
              subtitle={
                status === 'running'
                  ? 'Finish the current turn, then wait for you. Nothing is killed.'
                  : status === 'awaiting_human'
                    ? 'Keep it parked: no unattended timer answers its question until you do.'
                    : 'Only a phase in an agent turn, or parked on a question, can be paused.'
              }
              onPress={pausable && !disabled && !busy ? onPause : undefined}
              chevron={false}
            />
          )}
          {forbidden.has('abort') ? (
            <Row leading={<Icon name="computer" size={20} />} title="Abort" subtitle="This device isn’t allowed to abort a phase. Use the computer." />
          ) : (
            <Row
              leading={<Icon name="error" size={20} color={disabled ? colors.mutedForeground : tones.error.strong} />}
              title={
                <Text variant="subhead" weight="600" style={{ color: disabled ? colors.mutedForeground : tones.error.foreground }}>
                  Abort
                </Text>
              }
              subtitle="Kill the session and mark the phase failed. Its dependents are blocked. Asks first."
              onPress={disabled || busy ? undefined : () => setConfirming(true)}
              chevron={false}
              accessibilityLabel="Abort. Kills the session and marks the phase failed. Asks first."
            />
          )}
        </Group>
      )}
      <Group title={`What ${harness} supports`}>
        <Row leading={<Icon name={declared.inject ? 'check' : 'close'} size={18} color={colors.mutedForeground} />} title="Messages during a running turn" accessibilityLabel={`Messages during a running turn: ${declared.inject ? 'supported' : 'not supported'}`} />
        <Row leading={<Icon name={declared.interrupt ? 'check' : 'close'} size={18} color={colors.mutedForeground} />} title="Being stopped mid-turn" accessibilityLabel={`Being stopped mid-turn: ${declared.interrupt ? 'supported' : 'not supported'}`} />
      </Group>
      {capabilities === null && (
        <Text variant="footnote" color="muted">
          This harness declared no capabilities, so each one is assumed absent.
        </Text>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Icon name="terminal" size={16} color={colors.mutedForeground} />
        <Text variant="footnote" color="muted" style={{ flex: 1 }}>
          Taking over a session needs a terminal: use maestro’s page on the computer.
        </Text>
      </View>
      <Button title="Ask the coordinator" icon="chat" variant="outline" onPress={onCoordinator} />
    </Sheet>
  )
}
