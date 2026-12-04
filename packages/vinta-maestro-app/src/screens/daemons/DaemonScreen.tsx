/**
 * One paired daemon: how the phone reaches it, which notifications it sends, and forgetting it.
 *
 * Forgetting deletes the token from this phone only. A device can't revoke itself (SPEC §25.3:
 * `/api/devices*` is the operator's), so the sheet says where to revoke it: the computer's
 * Settings → Devices.
 */
import * as Notifications from 'expo-notifications'
import { router, Stack, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { Platform, Switch, View } from 'react-native'

import { useMaestro } from '@/api/maestro'
import { useDaemons, type PairedDaemon } from '@/daemons/store'
import { requestNotificationPermission } from '@/inbox/notify'
import { useTheme } from '@/theme'
import { Badge, Button } from '@/ui/controls'
import { Group, Row } from '@/ui/lists'
import { EmptyState, Screen, Sheet } from '@/ui/layout'
import { Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'


export default function DaemonScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const daemon = useDaemons().daemons.find((d) => d.id === id) ?? null
  return (
    <Screen>
      <Stack.Screen options={{ title: daemon?.project ?? 'Daemon', headerLargeTitle: false }} />
      {daemon === null ? <EmptyState icon="daemons" title="Not paired" body="This daemon was forgotten on this device." /> : <DaemonDetail daemon={daemon} titled={false} onForgotten={() => router.back()} />}
    </Screen>
  )
}

/** Also the right-hand pane of the Daemons tab on a tablet. `titled` is off where the header already names it. */
export function DaemonDetail({ daemon, onForgotten, titled = true }: { readonly daemon: PairedDaemon; readonly onForgotten: () => void; readonly titled?: boolean }) {
  const daemons = useDaemons()
  const maestro = useMaestro()
  const { tones } = useTheme()
  const [forgetting, setForgetting] = useState(false)
  const [permission, setPermission] = useState<'granted' | 'ask' | 'denied' | null>(null)
  const inFront = maestro.daemon?.id === daemon.id

  useEffect(() => {
    void Notifications.getPermissionsAsync()
      .then((p) => setPermission(p.granted ? 'granted' : p.canAskAgain ? 'ask' : 'denied'))
      .catch(() => setPermission(null))
  }, [])

  const toggle = (key: keyof PairedDaemon['notify']) => (on: boolean) => daemons.update(daemon.id, { notify: { ...daemon.notify, [key]: on } })

  const state = !inFront ? null : maestro.status
  return (
    <View style={{ gap: 20 }}>
      <View style={{ gap: 4, paddingHorizontal: 4 }}>
        {titled && <Text variant="title">{daemon.project}</Text>}
        <Text variant="subhead" color="muted">
          {daemon.host}
          {inFront && maestro.version !== null ? ` · vinta-ai-maestro ${maestro.version}` : ''}
        </Text>
      </View>

      {state === 'unreachable' && (
        <Notice tone="error" icon="wifiOff" title="Unreachable" action={<Button title="Try again" variant="outline" size="sm" onPress={maestro.retry} style={{ alignSelf: 'flex-start', marginTop: 6 }} />}>
          The machine may be asleep, off this network, or maestro stopped. Its runs aren’t lost: a run is a background job and resumes with run --resume.
        </Notice>
      )}
      {state === 'revoked' && (
        <Notice tone="attention" icon="lock" title="This device was removed" action={<Button title="Pair again" variant="outline" size="sm" onPress={() => router.push('/pair')} style={{ alignSelf: 'flex-start', marginTop: 6 }} />}>
          The daemon no longer accepts this device’s token. Forget it here, then pair again.
        </Notice>
      )}
      {!inFront && <Button title={`Switch to ${daemon.project}`} variant="outline" icon="refresh" onPress={() => daemons.select(daemon.id)} />}

      <Group title="Connection">
        <Row title="Status" chevron={false} trailing={<Badge tone={state === 'online' ? 'ok' : state === null ? 'idle' : state === 'connecting' ? 'wait' : 'error'} label={state === null ? 'Not in front' : STATUS[state]} />} />
        <Row title="Address" chevron={false} trailing={<Text variant="mono" color="muted">{`${daemon.addresses[0] ?? daemon.host}:${daemon.port}`}</Text>} />
        <Row title="This device" subtitle={`Its own token, in the ${Platform.OS === 'ios' ? 'keychain' : 'Android Keystore'}`} chevron={false} trailing={<Text variant="subhead" color="muted">{daemon.deviceName}</Text>} />
        <Row title="Paired" chevron={false} trailing={<Text variant="subhead" color="muted">{new Date(daemon.pairedAt).toLocaleDateString()}</Text>} />
        <Row title="Transport" subtitle="Plain HTTP: use a tunnel that encrypts, like Tailscale, on a network you don’t trust" chevron={false} trailing={<Badge tone="wait" label="Unencrypted" />} />
      </Group>

      <Group
        title="Notify me when"
        footer="Shown while the app is open, once per item. Each says what needs doing, the agent’s question included. Your phone’s notification settings decide whether a locked screen shows that text."
      >
        {permission === 'ask' && <Row title="Allow notifications" subtitle="The system asks once" onPress={() => void requestNotificationPermission().then((ok) => setPermission(ok ? 'granted' : 'denied'))} />}
        {permission === 'denied' && <Row title="Notifications are off for Maestro" subtitle="Turn them on in Settings" chevron={false} />}
        <ToggleRow label="An agent asks a question or a round is ready" on={daemon.notify.questions} onChange={toggle('questions')} tint={tones.ok.strong} />
        <ToggleRow label="Something fails, stalls or waits on capacity" on={daemon.notify.failures} onChange={toggle('failures')} tint={tones.ok.strong} />
        <ToggleRow label="A review or a prototype waits for you" on={daemon.notify.reviews} onChange={toggle('reviews')} tint={tones.ok.strong} />
      </Group>

      <Button title="Forget this daemon" variant="outline" onPress={() => setForgetting(true)} testID="forget-daemon" />

      <Sheet
        visible={forgetting}
        title={`Forget ${daemon.project}?`}
        onClose={() => setForgetting(false)}
        footer={
          <Button
            title="Forget on this device"
            variant="destructive"
            size="lg"
            testID="forget-confirm"
            onPress={() => {
              setForgetting(false)
              void daemons.forget(daemon.id).then(onForgotten)
            }}
          />
        }
      >
        <Text variant="body" color="muted">
          This device deletes its token and stops showing this daemon. Runs keep going. The token still works until you revoke it on the computer: maestro’s Settings → Devices.
        </Text>
      </Sheet>
    </View>
  )
}

const STATUS: Record<'none' | 'connecting' | 'online' | 'unreachable' | 'offline' | 'revoked', string> = {
  none: 'Not paired',
  connecting: 'Connecting',
  online: 'Online',
  unreachable: 'Unreachable',
  offline: 'You’re offline',
  revoked: 'Removed',
}

function ToggleRow({ label, on, onChange, tint }: { readonly label: string; readonly on: boolean; readonly onChange: (on: boolean) => void; readonly tint: string }) {
  return <Row title={label} chevron={false} trailing={<Switch value={on} onValueChange={onChange} trackColor={{ true: tint }} accessibilityLabel={label} />} />
}
