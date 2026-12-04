/**
 * Screens, panes and sheets, laid out by width rather than by device:
 *
 * - **Phone** (under 600 pt): one pane at a time; a detail pushes over its list.
 * - **Tablet** (600 pt and up, which includes an iPad in Split View at half width or more): the
 *   list stays on the left and the detail beside it. Nothing is a stretched phone screen.
 * - **Wide** (1000 pt and up, a landscape iPad): the list widens.
 *
 * Safe areas are the system's: native stack headers and tabs inset the content; `Footer` pads the
 * home indicator itself because it sits outside a scroll view.
 */
import { useEffect, useState, type ReactNode, type Ref } from 'react'
import {
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { useMaestro, type ConnectionStatus } from '../api/maestro'
import { useLocalNetwork } from '../pairing/local-network'
import { useTheme } from '../theme'
import { Button } from './controls'
import { Icon, type IconName } from './icon'
import { Text } from './text'

export const TABLET = 600
export const WIDE = 1000

export function useLayout(): { readonly width: number; readonly tablet: boolean; readonly wide: boolean } {
  const { width } = useWindowDimensions()
  return { width, tablet: width >= TABLET, wide: width >= WIDE }
}

export interface ScreenProps {
  readonly children: ReactNode
  /** Pull to refresh. */
  readonly onRefresh?: () => void | Promise<unknown>
  /** Sticky at the bottom, in the thumb zone: the screen's primary action. */
  readonly footer?: ReactNode
  /** Above the scroll content, below the header: a segmented control, a banner. */
  readonly header?: ReactNode
  readonly contentStyle?: StyleProp<ViewStyle>
  /** For a chat: no scroll view, the children manage their own. */
  readonly scroll?: boolean
  readonly testID?: string
}

export function Screen({ children, onRefresh, footer, header, contentStyle, scroll = true, testID }: ScreenProps) {
  const { colors } = useTheme()
  const [refreshing, setRefreshing] = useState(false)
  const body = scroll ? (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.content, contentStyle]}
      refreshControl={
        onRefresh === undefined ? undefined : (
          <RefreshControl
            refreshing={refreshing}
            tintColor={colors.mutedForeground}
            onRefresh={async () => {
              setRefreshing(true)
              try {
                await onRefresh()
              } finally {
                setRefreshing(false)
              }
            }}
          />
        )
      }
    >
      {children}
    </ScrollView>
  ) : (
    <View style={[{ flex: 1 }, contentStyle]}>{children}</View>
  )
  return (
    <KeyboardAvoidingView
      testID={testID}
      style={{ flex: 1, backgroundColor: colors.background }}
      behavior="padding"
      keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
    >
      <ConnectionBanner />
      {header}
      {body}
      {footer !== undefined && <Footer>{footer}</Footer>}
    </KeyboardAvoidingView>
  )
}

/**
 * A scroll view with pull to refresh and an optional footer: one side of a tablet split, or a screen
 * that owns its scrolling. A plain phone screen uses `Screen`.
 */
export function Pane({
  children,
  onRefresh,
  footer,
  scrollRef,
  onContentSizeChange,
}: {
  readonly children: ReactNode
  readonly onRefresh?: () => Promise<unknown>
  readonly footer?: ReactNode
  readonly scrollRef?: Ref<ScrollViewInstance>
  readonly onContentSizeChange?: () => void
}) {
  const { colors } = useTheme()
  const [refreshing, setRefreshing] = useState(false)
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={scrollRef}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.pane}
        onContentSizeChange={onContentSizeChange}
        refreshControl={
          onRefresh === undefined ? undefined : (
            <RefreshControl
              refreshing={refreshing}
              tintColor={colors.mutedForeground}
              onRefresh={async () => {
                setRefreshing(true)
                try {
                  await onRefresh()
                } finally {
                  setRefreshing(false)
                }
              }}
            />
          )
        }
      >
        {children}
      </ScrollView>
      {footer !== undefined && footer !== null && <Footer>{footer}</Footer>}
    </View>
  )
}

export function Footer({ children }: { readonly children: ReactNode }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const { tablet } = useLayout()
  return (
    <View
      style={[
        styles.footer,
        { borderTopColor: colors.border, backgroundColor: colors.background, paddingBottom: Math.max(insets.bottom, 12) },
        tablet && { paddingHorizontal: 24 },
      ]}
    >
      {children}
    </View>
  )
}

/**
 * The list beside its detail on a tablet; the list alone on a phone, where the detail is a pushed
 * screen of its own. `detail` is shown only on a tablet; `placeholder` when nothing is selected.
 */
export function SplitView({ list, detail, placeholder }: { readonly list: ReactNode; readonly detail?: ReactNode; readonly placeholder?: ReactNode }) {
  const { colors } = useTheme()
  const { tablet, wide } = useLayout()
  if (!tablet) return <>{list}</>
  return (
    <View style={{ flex: 1, flexDirection: 'row', backgroundColor: colors.background }}>
      <View style={{ width: wide ? 380 : 320, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.border }}>{list}</View>
      <View style={{ flex: 1 }}>
        {detail ?? (
          <View style={styles.placeholder}>
            {placeholder ?? (
              <Text variant="subhead" color="muted" align="center">
                Choose something on the left.
              </Text>
            )}
          </View>
        )}
      </View>
    </View>
  )
}

/**
 * Over the screen: a bottom sheet on a phone (in the thumb's reach), a centred card on a tablet.
 * For a flow with its own navigation use a modal route instead.
 */
export function Sheet({ visible, title, onClose, children, footer }: { readonly visible: boolean; readonly title: string; readonly onClose: () => void; readonly children: ReactNode; readonly footer?: ReactNode }) {
  const { colors, radius } = useTheme()
  const { tablet } = useLayout()
  const insets = useSafeAreaInsets()
  return (
    <Modal visible={visible} transparent animationType={tablet ? 'fade' : 'slide'} onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior="padding" style={[styles.scrim, tablet && styles.scrimCentred]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" accessibilityRole="button" />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            { backgroundColor: colors.background, borderColor: colors.border },
            tablet
              ? { width: 540, maxHeight: '80%', borderRadius: radius + 14 }
              : { borderTopLeftRadius: radius + 14, borderTopRightRadius: radius + 14, paddingBottom: Math.max(insets.bottom, 16), maxHeight: '88%' },
          ]}
        >
          {!tablet && <View style={[styles.grabber, { backgroundColor: colors.line }]} />}
          <View style={styles.sheetHeader}>
            <Text variant="headline" style={{ flex: 1 }} accessibilityRole="header">
              {title}
            </Text>
            <Button title="Cancel" variant="ghost" size="sm" onPress={onClose} />
          </View>
          <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 16, gap: 12 }} keyboardShouldPersistTaps="handled">
            {children}
          </ScrollView>
          {footer !== undefined && <View style={[styles.sheetFooter, { borderTopColor: colors.border }]}>{footer}</View>}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const BANNER: Record<Exclude<ConnectionStatus, 'online' | 'none' | 'connecting'>, { icon: IconName; tone: 'wait' | 'error' | 'idle' | 'attention' }> = {
  unreachable: { icon: 'cloudOff', tone: 'error' },
  offline: { icon: 'wifiOff', tone: 'idle' },
  revoked: { icon: 'lock', tone: 'attention' },
}

/**
 * Offline and unreachable are read-only: the screens keep what they last read, say how old it is,
 * and disable every action. Nothing is queued to send later.
 */
export function ConnectionBanner() {
  const { status, daemon, lastSync, retry } = useMaestro()
  const network = useLocalNetwork()
  const { tones } = useTheme()
  const now = useNow(30_000)
  if (status === 'online' || status === 'none' || status === 'connecting' || daemon === null) return null
  const { icon, tone } = BANNER[status]
  const age = lastSync === null ? null : agoLong(now - lastSync)
  // Android 17: with Nearby devices off, no LAN address answers, so say that rather than "can't reach".
  const denied = status === 'unreachable' && (network.status === 'ask' || network.status === 'blocked')
  const onPress = denied
    ? () => void (network.status === 'ask' ? network.request().then(retry) : Linking.openSettings())
    : status === 'unreachable'
      ? retry
      : undefined
  const text = denied
    ? `Nearby devices is off for Maestro, so it can’t reach ${daemon.host}. ${network.status === 'ask' ? 'Tap to allow it.' : 'Turn it on in Settings.'}`
    : status === 'revoked'
      ? `This device was removed from ${daemon.project}. Pair again to reconnect.`
      : status === 'offline'
        ? `You’re offline${age === null ? '' : ` · showing what was synced ${age}`}`
        : `Can’t reach ${daemon.host}${age === null ? '' : ` · showing what was synced ${age}`}`
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={onPress === undefined ? 'text' : 'button'}
      accessibilityHint={denied ? (network.status === 'ask' ? 'Asks for the Nearby devices permission' : 'Opens Settings') : status === 'unreachable' ? 'Tries to reach the daemon again' : undefined}
      style={[styles.banner, { backgroundColor: tones[tone].soft }]}
    >
      <Icon name={icon} size={16} color={tones[tone].foreground} />
      <Text variant="footnote" weight="500" style={{ flex: 1, color: tones[tone].foreground }}>
        {text}
      </Text>
      {status === 'unreachable' && !denied && <Icon name="refresh" size={16} color={tones[tone].foreground} />}
    </Pressable>
  )
}

/** True when the screen must not offer an action: anything but a live connection. */
export function useReadOnly(): boolean {
  return useMaestro().status !== 'online'
}

export function EmptyState({ icon, title, body, action }: { readonly icon: IconName; readonly title: string; readonly body?: ReactNode; readonly action?: ReactNode }) {
  const { colors } = useTheme()
  return (
    <View style={styles.state}>
      <View style={[styles.stateIcon, { backgroundColor: colors.muted }]}>
        <Icon name={icon} size={28} color={colors.mutedForeground} />
      </View>
      <Text variant="headline" align="center">
        {title}
      </Text>
      {body !== undefined && (
        <Text variant="subhead" color="muted" align="center" style={{ maxWidth: 360 }}>
          {body}
        </Text>
      )}
      {action}
    </View>
  )
}

export function ErrorState({ title = 'Couldn’t load this', body, onRetry }: { readonly title?: string; readonly body?: string; readonly onRetry?: () => void }) {
  const { tones } = useTheme()
  return (
    <View style={styles.state} accessibilityRole="alert">
      <Icon name="cloudOff" size={36} color={tones.error.strong} />
      <Text variant="headline" align="center">
        {title}
      </Text>
      {body !== undefined && (
        <Text variant="subhead" color="muted" align="center" style={{ maxWidth: 360 }}>
          {body}
        </Text>
      )}
      {onRetry !== undefined && <Button title="Try again" variant="outline" onPress={onRetry} />}
    </View>
  )
}

/** A clock for relative times, ticking at `everyMs`. */
export function useNow(everyMs: number = 60_000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(timer)
  }, [everyMs])
  return now
}

/** "now", "4 min", "2 h", "3 d". */
export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h`
  return `${Math.floor(h / 24)} d`
}

function agoLong(ms: number): string {
  const short = ago(ms)
  return short === 'now' ? 'just now' : `${short} ago`
}

/** "4m 10s", "1h 12m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s % 60}s`
  return `${s}s`
}

const styles = StyleSheet.create({
  pane: { padding: 16, gap: 20, paddingBottom: 32 },
  content: { padding: 16, gap: 20, paddingBottom: 32 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  scrim: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  scrimCentred: { justifyContent: 'center', alignItems: 'center' },
  sheet: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  grabber: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, marginTop: 8 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingLeft: 20, paddingRight: 8 },
  sheetFooter: { borderTopWidth: StyleSheet.hairlineWidth, padding: 16, gap: 8 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, paddingHorizontal: 16, paddingVertical: 8 },
  state: { alignItems: 'center', gap: 12, paddingHorizontal: 24, paddingVertical: 48 },
  stateIcon: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
})
