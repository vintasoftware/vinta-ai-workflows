/**
 * First launch: find a daemon. Daemons that announce themselves on this network are listed as
 * they're found; tapping one opens the scanner, because the announcement only says where a daemon
 * is, and pairing still needs the code it shows (SPEC §25.2). A QR code or an address are the
 * other two ways in, for a daemon discovery can't see.
 */
import { router } from 'expo-router'
import { ActivityIndicator, Linking, Platform, View } from 'react-native'

import { DEVICE_PROTOCOL } from '@/api/hello'
import { useNearby, type Announced } from '@/pairing/discovery'
import { useLocalNetwork, type LocalNetworkState } from '@/pairing/local-network'
import { useTheme } from '@/theme'
import { Badge, Button, ToneDot } from '@/ui/controls'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { EmptyState, Screen } from '@/ui/layout'
import { Code, Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { Column, OnboardingHeader } from './parts'

export default function WelcomeScreen() {
  const network = useLocalNetwork()
  const nearby = useNearby(network.status === 'granted')
  const { colors } = useTheme()
  const nothing = nearby.found.length === 0

  return (
    <Screen
      header={<OnboardingHeader brand title="Find maestro" subtitle="Daemons on this network that announce themselves show up here." />}
      footer={
        <View style={{ gap: 8 }}>
          <Button title="Scan a pairing code" icon="qr" size="lg" onPress={() => router.push('/pair')} testID="scan-qr" />
          <Button title="Enter an address instead" variant="ghost" onPress={() => router.push('/add-address')} testID="add-by-address" />
        </View>
      }
    >
      <Column>
        {network.status === 'ask' || network.status === 'blocked' ? (
          <LocalNetworkNotice network={network} />
        ) : network.status === 'checking' ? null : nearby.failed ? (
          <Notice
            tone="attention"
            icon="lock"
            title="Can’t look on this network"
            action={<Button title="Open Settings" variant="outline" size="sm" onPress={() => void Linking.openSettings()} style={{ alignSelf: 'flex-start', marginTop: 6 }} />}
          >
            {Platform.OS === 'ios'
              ? 'Without Local Network access the app can’t see daemons on your Wi-Fi. Turn it on for Maestro in Settings, or pair with a code or an address.'
              : 'The system refused to search the network. Pair with a code or an address instead.'}
          </Notice>
        ) : (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }} accessibilityRole="text" accessibilityLiveRegion="polite">
            {nearby.settled && nothing ? null : <ActivityIndicator size="small" color={colors.mutedForeground} />}
            <Text variant="footnote" color="muted">
              {nearby.settled && nothing ? 'Looked for 30 seconds' : 'Looking on this network…'}
            </Text>
          </View>
        )}

        {network.status === 'granted' && !nearby.failed && nothing && !nearby.settled && <SkeletonRows count={2} />}

        {!nothing && (
          <Group title="Nearby" footer="Tap one to pair. You’ll scan a code the daemon shows, so only someone at that machine can let you in.">
            {nearby.found.map((d) => (
              <NearbyRow key={d.key} daemon={d} />
            ))}
          </Group>
        )}

        {network.status === 'granted' && !nearby.failed && nothing && nearby.settled && (
          <EmptyState
            icon="wifi"
            title="No daemons found"
            body={
              <>
                {'Is this device on the same Wi-Fi as the machine running maestro?\nWas it started with '}
                <Code>vinta-ai-maestro ui --announce</Code>
                {'? Without it, it doesn’t announce.\nReaching it over Tailscale or a VPN? Enter its address.'}
              </>
            }
          />
        )}
      </Column>
    </Screen>
  )
}

/** Android 17's Nearby devices permission, asked for in context: before it, mDNS and LAN fetches fail. */
export function LocalNetworkNotice({ network }: { readonly network: LocalNetworkState }) {
  if (network.status !== 'ask' && network.status !== 'blocked') return null
  return (
    <Notice
      tone="wait"
      icon="wifi"
      title="Look for maestro on this network?"
      action={
        network.status === 'ask' ? (
          <Button title="Continue" variant="outline" size="sm" onPress={() => void network.request()} style={{ alignSelf: 'flex-start', marginTop: 6 }} testID="allow-local-network" />
        ) : (
          <Button title="Open Settings" variant="outline" size="sm" onPress={() => void Linking.openSettings()} style={{ alignSelf: 'flex-start', marginTop: 6 }} />
        )
      }
    >
      {network.status === 'ask'
        ? 'Android asks before an app reaches devices on your Wi-Fi. Maestro only looks for vinta-ai-maestro daemons, and only talks to the one you pair with.'
        : 'Nearby devices is off for Maestro, so it can’t see or reach a daemon on your Wi-Fi. Turn it on in Settings.'}
    </Notice>
  )
}

export function NearbyRow({ daemon }: { readonly daemon: Announced }) {
  const outdated = daemon.protocol !== null && daemon.protocol !== DEVICE_PROTOCOL
  return (
    <Row
      leading={<ToneDot tone={outdated ? 'wait' : 'ok'} />}
      title={daemon.project}
      subtitle={`${daemon.host}${daemon.version === null ? '' : ` · maestro ${daemon.version}`}`}
      trailing={
        outdated ? (
          <Badge tone="wait" label="Can’t pair" />
        ) : (
          <Text variant="subhead" color="primary" weight="600">
            {daemon.runs === null || daemon.runs === 0 ? 'Pair' : `${daemon.runs} ${daemon.runs === 1 ? 'run' : 'runs'} · Pair`}
          </Text>
        )
      }
      onPress={
        outdated
          ? undefined
          : () =>
              router.push({
                pathname: '/pair',
                params: { project: daemon.project, port: String(daemon.port), addr: daemon.addresses.join(',') },
              })
      }
      accessibilityLabel={outdated ? `${daemon.project}: this daemon speaks another protocol and can’t pair` : `Pair with ${daemon.project} on ${daemon.host}`}
    />
  )
}
