/**
 * Adding a daemon discovery can't see: one on another network, reached over Tailscale or a VPN.
 * The address is checked with `GET /api/hello` (no token) before the scanner opens; the address
 * alone gets nothing, since pairing still takes the code the daemon shows.
 */
import { router } from 'expo-router'
import { useState } from 'react'
import { Platform, StyleSheet, TextInput, View } from 'react-native'

import { DEVICE_PROTOCOL, hello, originOf } from '@/api/hello'
import { requestLocalNetwork } from '@/pairing/local-network'
import { useTheme } from '@/theme'
import { Button } from '@/ui/controls'
import { Screen } from '@/ui/layout'
import { Code, Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { Column, OnboardingHeader } from './parts'

type Check = { readonly kind: 'idle' } | { readonly kind: 'checking' } | { readonly kind: 'invalid' } | { readonly kind: 'unreachable' } | { readonly kind: 'mismatch'; readonly version: string }

/** `host:port`, `[v6]:port` or `http://host:port`; null when there's no usable port. */
export function parseAddress(text: string): { host: string; port: number } | null {
  const bare = text.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(bare)
  if (match === null) return null
  const port = Number(match[2])
  if (port <= 0 || port > 65535) return null
  return { host: (match[1] ?? '').replace(/^\[|\]$/g, ''), port }
}

export default function AddAddressScreen() {
  const { colors, radius } = useTheme()
  const [text, setText] = useState('')
  const [check, setCheck] = useState<Check>({ kind: 'idle' })

  const connect = async () => {
    const address = parseAddress(text)
    if (address === null) return setCheck({ kind: 'invalid' })
    setCheck({ kind: 'checking' })
    // Android 17 needs Nearby devices for a LAN address; the prompt says why, and a refusal just fails the check.
    await requestLocalNetwork()
    const answer = await hello(originOf(address.host, address.port), 5_000)
    if (answer === null) return setCheck({ kind: 'unreachable' })
    if (answer.protocol !== DEVICE_PROTOCOL) return setCheck({ kind: 'mismatch', version: answer.version })
    setCheck({ kind: 'idle' })
    router.replace({ pathname: '/pair', params: { project: answer.project, port: String(address.port), addr: address.host } })
  }

  const wrong = check.kind === 'invalid' || check.kind === 'unreachable'
  return (
    <Screen
      header={<OnboardingHeader modal title="Add by address" subtitle="For a daemon discovery can’t see: one on another network you reach with Tailscale or a VPN." />}
      footer={<Button title={check.kind === 'checking' ? 'Checking…' : 'Connect'} size="lg" loading={check.kind === 'checking'} disabled={text.trim().length === 0 || check.kind === 'checking'} onPress={() => void connect()} testID="add-address-connect" />}
    >
      <Column>
        <View style={{ gap: 6 }}>
          <Text variant="footnote" weight="600">
            Address
          </Text>
          <TextInput
            value={text}
            onChangeText={(t) => {
              setText(t)
              if (check.kind !== 'checking') setCheck({ kind: 'idle' })
            }}
            placeholder="build-box.tailnet.ts.net:4317"
            placeholderTextColor={colors.mutedForeground}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={() => void connect()}
            style={[styles.input, { color: colors.foreground, borderColor: wrong ? colors.destructive : colors.input, borderRadius: radius }]}
            accessibilityLabel="Address and port"
            testID="address-field"
          />
          {check.kind === 'invalid' && (
            <Text variant="footnote" color="destructive">
              Include the port maestro printed, like host:4317.
            </Text>
          )}
        </View>
        {check.kind === 'unreachable' && (
          <Notice tone="error" icon="wifiOff" title="Nothing answered at that address">
            maestro listens on 127.0.0.1 unless it was started with <Code>--host</Code> or <Code>--announce</Code>. Check the port, and that the machine is on your tailnet.
          </Notice>
        )}
        {check.kind === 'mismatch' && (
          <Notice tone="attention" icon="info" title="This daemon can’t pair with this app">
            {`It runs vinta-ai-maestro ${check.version}, which speaks another device protocol. Update it on that machine and try again.`}
          </Notice>
        )}
        <Text variant="footnote" color="muted">
          You’ll still scan or paste a pairing code next. The address alone gets you nothing: every request carries this device’s token.
        </Text>
      </Column>
    </Screen>
  )
}

const styles = StyleSheet.create({
  input: { minHeight: 48, borderWidth: 1, paddingHorizontal: 12, fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 16 },
})
