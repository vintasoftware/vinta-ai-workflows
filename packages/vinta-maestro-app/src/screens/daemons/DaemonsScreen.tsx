/**
 * The Daemons tab: the paired daemons (the one in front first), the ones announcing themselves
 * nearby and not paired yet, the two other ways to add one, and the app's appearance.
 *
 * Only the daemon in front is connected; the others are probed with `GET /api/hello` (no token)
 * every 30 s while this tab is open, just to show whether they'd answer.
 */
import { useQueries } from '@tanstack/react-query'
import { router, Stack, useIsFocused } from 'expo-router'
import { useState } from 'react'
import { View } from 'react-native'

import { hello, originOf } from '@/api/hello'
import { useMaestro } from '@/api/maestro'
import { useDaemons, type PairedDaemon } from '@/daemons/store'
import { useNearby } from '@/pairing/discovery'
import { useLocalNetwork } from '@/pairing/local-network'
import { useTheme, type Appearance } from '@/theme'
import { Button, Segments, ToneDot } from '@/ui/controls'
import { Group, Row } from '@/ui/lists'
import { EmptyState, Screen, SplitView, useLayout } from '@/ui/layout'
import { rootOptions } from '@/ui/stack'
import { Text } from '@/ui/text'

import { LocalNetworkNotice, NearbyRow } from '../onboarding/WelcomeScreen'
import { DaemonDetail } from './DaemonScreen'

const PROBE_MS = 30_000

export default function DaemonsScreen() {
  const { daemons } = useDaemons()
  const maestro = useMaestro()
  const focused = useIsFocused()
  // Browsing only while the tab is in front: tabs stay mounted, and mDNS costs battery.
  const network = useLocalNetwork()
  const nearby = useNearby(focused && network.status === 'granted')
  const { tablet } = useLayout()
  const { appearance, setAppearance } = useTheme()
  const [selected, setSelected] = useState<string | null>(null)

  const others = daemons.filter((d) => d.id !== maestro.daemon?.id)
  const probes = useQueries({
    queries: others.map((d) => ({
      queryKey: ['probe', d.id],
      refetchInterval: PROBE_MS,
      enabled: focused,
      queryFn: async () => {
        for (const host of d.addresses) if ((await hello(originOf(host, d.port))) !== null) return true
        return false
      },
    })),
  })
  const reachable = new Map(others.map((d, i) => [d.id, probes[i]?.data]))

  const paired = [...daemons].sort((a, b) => Number(b.id === maestro.daemon?.id) - Number(a.id === maestro.daemon?.id))
  const unpaired = nearby.found.filter((n) => !daemons.some((d) => d.project === n.project && d.port === n.port))
  const open = (d: PairedDaemon) => (tablet ? setSelected(d.id) : router.push({ pathname: '/daemons/[id]', params: { id: d.id } }))
  const shown = daemons.find((d) => d.id === selected) ?? null

  const list = (
    <Screen>
      <Stack.Screen options={rootOptions('Daemons')} />
      {paired.length === 0 ? (
        <EmptyState icon="daemons" title="No daemon paired" body="Pair one to see its runs and what needs you." />
      ) : (
        <Group title="Paired" footer="The one at the top is in front: the Inbox, Runs and Features tabs show it.">
          {paired.map((d) => {
            const front = d.id === maestro.daemon?.id
            const up = front ? maestro.status === 'online' : reachable.get(d.id)
            return (
              <Row
                key={d.id}
                selected={tablet && d.id === selected}
                leading={<ToneDot tone={up === undefined ? 'idle' : up ? 'ok' : 'error'} />}
                title={d.project}
                subtitle={`${d.host}${front ? ' · in front' : ''}`}
                trailing={up === false ? <Text variant="footnote" color="destructive">Unreachable</Text> : undefined}
                onPress={() => open(d)}
              />
            )
          })}
        </Group>
      )}

      <LocalNetworkNotice network={network} />

      {unpaired.length > 0 && (
        <Group title="Nearby" footer="Daemons on this network that announce themselves and aren’t paired yet.">
          {unpaired.map((d) => (
            <NearbyRow key={d.key} daemon={d} />
          ))}
        </Group>
      )}

      <View style={{ gap: 8 }}>
        <Button title="Scan a pairing code" variant="outline" icon="qr" onPress={() => router.push('/pair')} testID="daemons-scan" />
        <Button title="Add by address" variant="ghost" icon="wifi" onPress={() => router.push('/add-address')} />
      </View>

      <Group title="Appearance">
        <View style={{ padding: 8 }}>
          <Segments<Appearance>
            value={appearance}
            onChange={setAppearance}
            items={[
              { id: 'system', label: 'System' },
              { id: 'light', label: 'Light' },
              { id: 'dark', label: 'Dark' },
            ]}
          />
        </View>
      </Group>
    </Screen>
  )

  return (
    <SplitView
      list={list}
      detail={shown === null ? undefined : (
        <Screen>
          <DaemonDetail daemon={shown} onForgotten={() => setSelected(null)} />
        </Screen>
      )}
      placeholder={
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <Text variant="body" color="muted" align="center">
            Pick a daemon to see its connection and notifications.
          </Text>
        </View>
      }
    />
  )
}
