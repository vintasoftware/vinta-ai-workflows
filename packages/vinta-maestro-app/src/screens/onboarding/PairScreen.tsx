/**
 * Pairing (SPEC §25.2), the phone's half: scan the code the daemon shows (or open the app with the
 * `vinta-maestro://pair` link, or paste it), find an address that answers, claim the window, show
 * the four words, and wait while the operator compares them on the computer and confirms. The
 * token comes back once and goes straight to the keychain.
 *
 * Opened three ways: from the scanner button (nothing known yet), from a nearby daemon (its
 * addresses known, the code still to scan), and by the OS with the full link (everything known).
 */
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera'
import * as Haptics from 'expo-haptics'
import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, Linking, Platform, StyleSheet, TextInput, View } from 'react-native'

import { DEVICE_PROTOCOL } from '@/api/hello'
import { useDaemons, DEFAULT_NOTIFY } from '@/daemons/store'
import { requestNotificationPermission } from '@/inbox/notify'
import { claim, collect, newNonce, parsePairingUri, reach, ticketFromParams, type PairingTicket } from '@/pairing/pair'
import { requestLocalNetwork } from '@/pairing/local-network'
import { useTheme } from '@/theme'
import { Button } from '@/ui/controls'
import { Group, Row } from '@/ui/lists'
import { Screen } from '@/ui/layout'
import { Icon } from '@/ui/icon'
import { Code, Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { Column, OnboardingHeader } from './parts'

type Step =
  | { readonly kind: 'scan' }
  | { readonly kind: 'working'; readonly what: string }
  | { readonly kind: 'confirm'; readonly project: string; readonly host: string; readonly words: readonly string[] }
  | { readonly kind: 'paired'; readonly project: string }
  | { readonly kind: 'failed'; readonly title: string; readonly body: ReactNode }

const POLL_MS = 1_500

export default function PairScreen() {
  const params = useLocalSearchParams<{ v?: string; code?: string; project?: string; port?: string; addr?: string | string[] }>()
  const daemons = useDaemons()
  const [step, setStep] = useState<Step>({ kind: 'scan' })
  const busy = useRef(false)
  const cancelled = useRef(false)
  const hint = { project: params.project ?? null, port: params.port, addr: params.addr }

  useEffect(() => () => void (cancelled.current = true), [])

  const pair = useCallback(
    async (ticket: PairingTicket) => {
      if (busy.current) return
      busy.current = true
      cancelled.current = false
      try {
        setStep({ kind: 'working', what: `Looking for ${ticket.project ?? 'the daemon'}…` })
        await requestLocalNetwork()
        const reached = await reach(ticket.addresses, ticket.port)
        if (reached === null) {
          return setStep({
            kind: 'failed',
            title: 'Nothing answered',
            body: (
              <>
                This device couldn’t reach the daemon at any address in the code. Is it on the same Wi-Fi, and was maestro started with <Code>--announce</Code> or <Code>--host</Code>?
              </>
            ),
          })
        }
        if (reached.hello.protocol !== DEVICE_PROTOCOL) {
          return setStep({ kind: 'failed', title: 'This daemon can’t pair with this app', body: `It runs vinta-ai-maestro ${reached.hello.version}. Update maestro or the app so both speak the same protocol.` })
        }
        const nonce = newNonce()
        setStep({ kind: 'working', what: `Pairing with ${reached.hello.project}…` })
        const claimed = await claim(reached.origin, ticket.code, nonce)
        if (claimed.kind !== 'claimed') return setStep(claimFailure(claimed.kind))
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
        const host = ticket.addresses.find((a) => a.endsWith('.local')) ?? reached.host
        setStep({ kind: 'confirm', project: reached.hello.project, host, words: claimed.words })

        // The operator compares the words on the computer; the phone waits for the answer.
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS))
          if (cancelled.current) return
          const outcome = await collect(reached.origin, ticket.code, nonce)
          if (cancelled.current) return
          if (outcome.kind === 'pending' || outcome.kind === 'unreachable') continue
          if (outcome.kind === 'closed') {
            return setStep({ kind: 'failed', title: 'Pairing was refused or ran out', body: 'The computer refused it, or the five minutes passed. Ask for a new code and scan again.' })
          }
          await daemons.add(
            {
              id: outcome.device.id,
              project: reached.hello.project,
              host,
              addresses: reached.addresses,
              port: ticket.port,
              deviceName: outcome.device.name,
              pairedAt: new Date(outcome.device.pairedAt).toISOString(),
              notify: DEFAULT_NOTIFY,
            },
            outcome.token,
          )
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
          return setStep({ kind: 'paired', project: reached.hello.project })
        }
      } finally {
        busy.current = false
      }
    },
    [daemons],
  )

  // Opened by the OS with the whole link: no scan needed.
  useEffect(() => {
    if (params.code === undefined) return
    const ticket = ticketFromParams(params)
    if (ticket === null) setStep({ kind: 'failed', title: 'That isn’t a pairing link', body: 'Open the link maestro printed under the QR code, or scan the code.' })
    else void pair(ticket)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.code])

  const restart = () => {
    cancelled.current = true
    setStep({ kind: 'scan' })
  }

  const footer =
    step.kind === 'confirm' ? (
      <Button title="Cancel" variant="ghost" onPress={() => { cancelled.current = true; close() }} />
    ) : step.kind === 'failed' ? (
      <Button title="Scan again" size="lg" onPress={restart} />
    ) : step.kind === 'paired' ? (
      <View style={{ gap: 8 }}>
        <Button title="Continue" size="lg" onPress={() => router.replace('/inbox')} testID="pair-done" />
        <Button title="Turn on notifications" variant="ghost" icon="inbox" onPress={() => void requestNotificationPermission()} />
      </View>
    ) : undefined

  return (
    <Screen header={<OnboardingHeader modal title="Pair a daemon" subtitle={hint.project === null ? undefined : `With ${hint.project}`} />} footer={footer}>
      <Column>
        {step.kind === 'scan' && <Scan hint={hint} onTicket={(t) => void pair(t)} />}
        {step.kind === 'working' && (
          <View style={styles.centre} accessibilityLiveRegion="polite">
            <ActivityIndicator size="large" />
            <Text variant="body">{step.what}</Text>
          </View>
        )}
        {step.kind === 'confirm' && <Confirm project={step.project} host={step.host} words={step.words} />}
        {step.kind === 'failed' && (
          <Notice tone="error" icon="error" title={step.title}>
            {step.body}
          </Notice>
        )}
        {step.kind === 'paired' && <Paired project={step.project} />}
      </Column>
    </Screen>
  )
}

function close() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

function claimFailure(kind: 'invalid' | 'rate_limited' | 'unreachable'): Step {
  switch (kind) {
    case 'invalid':
      return { kind: 'failed', title: 'That code doesn’t work any more', body: 'A pairing code works once, for five minutes. Ask the daemon for a new one and scan again.' }
    case 'rate_limited':
      return { kind: 'failed', title: 'Too many tries', body: 'The daemon is refusing pairing attempts for a moment. Wait a minute and scan again.' }
    case 'unreachable':
      return { kind: 'failed', title: 'Lost the daemon', body: 'It stopped answering while pairing. Check the network and scan again.' }
  }
}

function Scan({ hint, onTicket }: { readonly hint: { project: string | null; port?: string; addr?: string | string[] }; readonly onTicket: (ticket: PairingTicket) => void }) {
  const [permission, requestPermission] = useCameraPermissions()
  const { colors, radius } = useTheme()
  const [pasted, setPasted] = useState('')
  const [pasteError, setPasteError] = useState<string | null>(null)
  const seen = useRef(false)

  useEffect(() => {
    if (permission !== null && !permission.granted && permission.canAskAgain) void requestPermission()
  }, [permission, requestPermission])

  const take = (text: string): boolean => {
    const fromUri = parsePairingUri(text)
    if (fromUri !== null) {
      onTicket(fromUri)
      return true
    }
    // A bare code, when a nearby daemon already told us where it is.
    const code = text.trim()
    if (/^[A-Za-z0-9_-]{16,512}$/.test(code) && hint.port !== undefined && hint.addr !== undefined) {
      const ticket = ticketFromParams({ code, port: hint.port, addr: hint.addr, ...(hint.project === null ? {} : { project: hint.project }) })
      if (ticket !== null) {
        onTicket(ticket)
        return true
      }
    }
    return false
  }

  const onScanned = ({ data }: BarcodeScanningResult) => {
    if (seen.current) return
    if (take(data)) seen.current = true
  }

  const denied = permission !== null && !permission.granted && !permission.canAskAgain
  return (
    <>
      {permission?.granted ? (
        <View style={[styles.viewfinder, { borderRadius: radius + 16 }]} accessibilityLabel="Camera viewfinder for the pairing code">
          <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={onScanned} />
          <View style={styles.frame} pointerEvents="none" />
        </View>
      ) : denied ? (
        <Notice
          tone="attention"
          icon="lock"
          title="The camera is off for Maestro"
          action={<Button title="Open Settings" variant="outline" size="sm" onPress={() => void Linking.openSettings()} style={{ alignSelf: 'flex-start', marginTop: 6 }} />}
        >
          Turn it on in Settings, or paste the pairing link maestro printed under the code.
        </Notice>
      ) : (
        <View style={[styles.viewfinder, { borderRadius: radius + 16, alignItems: 'center', justifyContent: 'center' }]}>
          <Icon name="qr" size={56} color="#ffffffaa" />
        </View>
      )}
      <Text variant="subhead" color="muted" align="center">
        On the computer, open maestro’s Settings → Devices → Pair a device, or start it with <Code>ui --pair</Code>, and point the camera at the code.
      </Text>
      <Group title="Or paste the link">
        <View style={{ padding: 12, gap: 8 }}>
          <TextInput
            value={pasted}
            onChangeText={(t) => {
              setPasted(t)
              setPasteError(null)
            }}
            placeholder="vinta-maestro://pair?…"
            placeholderTextColor={colors.mutedForeground}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={false}
            style={[styles.input, { color: colors.foreground, borderColor: pasteError === null ? colors.input : colors.destructive, borderRadius: radius }]}
            accessibilityLabel="Pairing link"
            testID="pairing-link"
          />
          {pasteError !== null && (
            <Text variant="footnote" color="destructive">
              {pasteError}
            </Text>
          )}
          <Button
            title="Pair with this link"
            variant="outline"
            disabled={pasted.trim().length === 0}
            onPress={() => {
              if (!take(pasted)) setPasteError('That isn’t a pairing link. It starts with vinta-maestro://pair.')
            }}
          />
        </View>
      </Group>
    </>
  )
}

function Confirm({ project, host, words }: { readonly project: string; readonly host: string; readonly words: readonly string[] }) {
  const { colors } = useTheme()
  return (
    <>
      <Group>
        <Row title={project} subtitle={host} leading={<Icon name="computer" size={22} color={colors.mutedForeground} />} chevron={false} />
      </Group>
      <View style={styles.words} accessibilityLabel={`Matching words: ${words.join(', ')}`} testID="pair-words">
        {words.map((w) => (
          <Text key={w} variant="title" weight="700">
            {w}
          </Text>
        ))}
      </View>
      <View style={[styles.centre, { paddingVertical: 8 }]} accessibilityLiveRegion="polite">
        <ActivityIndicator />
        <Text variant="subhead" color="muted" align="center">
          Check that the computer shows these four words, then confirm there. This device waits for it.
        </Text>
      </View>
      <Text variant="footnote" color="muted">
        This device gets its own token. It can answer agents, review, steer and stop runs, but can’t open a terminal or pair other devices. Revoke it on the computer under Settings → Devices.
      </Text>
    </>
  )
}

function Paired({ project }: { readonly project: string }) {
  const { tones } = useTheme()
  return (
    <View style={[styles.centre, { paddingVertical: 32 }]} testID="paired">
      <Icon name="ok" size={56} color={tones.ok.strong} />
      <Text variant="title" align="center">
        Paired with {project}
      </Text>
      <Text variant="subhead" color="muted" align="center">
        You’ll be notified while the app is open when one of its runs or features needs you. Change which notifications you get in Daemons.
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  centre: { alignItems: 'center', gap: 12, paddingVertical: 48 },
  viewfinder: { aspectRatio: 1, width: '100%', maxWidth: 340, alignSelf: 'center', overflow: 'hidden', backgroundColor: '#0f172a' },
  frame: { position: 'absolute', top: 40, left: 40, right: 40, bottom: 40, borderWidth: 4, borderColor: '#ffffffcc', borderRadius: 18 },
  words: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: 18, rowGap: 6, paddingVertical: 12 },
  input: { minHeight: 44, borderWidth: 1, paddingHorizontal: 12, fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 15 },
})
