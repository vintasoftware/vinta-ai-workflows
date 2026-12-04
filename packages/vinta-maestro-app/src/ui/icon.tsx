/**
 * Icons by meaning, drawn with the platform's own set: SF Symbols on iOS, Material Symbols on
 * Android (expo-symbols). Screens name what an icon means; this table picks the glyph per platform.
 */
import { SymbolView } from 'expo-symbols'
import type { ComponentProps } from 'react'

import { useTheme } from '../theme'

type Names = ComponentProps<typeof SymbolView>['name']

export const ICONS = {
  inbox: { ios: 'bell', android: 'notifications' },
  runs: { ios: 'play.circle', android: 'play_circle' },
  features: { ios: 'doc.text', android: 'description' },
  daemons: { ios: 'server.rack', android: 'dns' },
  chevronRight: { ios: 'chevron.right', android: 'chevron_right' },
  chevronLeft: { ios: 'chevron.left', android: 'chevron_left' },
  qr: { ios: 'qrcode.viewfinder', android: 'qr_code_scanner' },
  keyboard: { ios: 'keyboard', android: 'keyboard' },
  wifi: { ios: 'wifi', android: 'wifi' },
  wifiOff: { ios: 'wifi.slash', android: 'wifi_off' },
  cloudOff: { ios: 'icloud.slash', android: 'cloud_off' },
  refresh: { ios: 'arrow.clockwise', android: 'refresh' },
  question: { ios: 'questionmark.bubble', android: 'contact_support' },
  gate: { ios: 'exclamationmark.octagon', android: 'report' },
  error: { ios: 'xmark.octagon', android: 'error' },
  ok: { ios: 'checkmark.circle', android: 'check_circle' },
  check: { ios: 'checkmark', android: 'check' },
  pause: { ios: 'pause.fill', android: 'pause' },
  play: { ios: 'play.fill', android: 'play_arrow' },
  stop: { ios: 'stop.fill', android: 'stop' },
  send: { ios: 'arrow.up', android: 'arrow_upward' },
  steer: { ios: 'slider.horizontal.3', android: 'tune' },
  chat: { ios: 'bubble.left.and.bubble.right', android: 'forum' },
  comment: { ios: 'text.bubble', android: 'chat_bubble' },
  review: { ios: 'checklist', android: 'checklist' },
  spec: { ios: 'doc.richtext', android: 'article' },
  prototype: { ios: 'iphone', android: 'smartphone' },
  architecture: { ios: 'square.stack.3d.up', android: 'layers' },
  plan: { ios: 'list.bullet.indent', android: 'format_list_bulleted' },
  interview: { ios: 'person.2.wave.2', android: 'record_voice_over' },
  clock: { ios: 'clock', android: 'schedule' },
  hourglass: { ios: 'hourglass', android: 'hourglass_empty' },
  bolt: { ios: 'bolt', android: 'bolt' },
  computer: { ios: 'desktopcomputer', android: 'computer' },
  trash: { ios: 'trash', android: 'delete' },
  more: { ios: 'ellipsis.circle', android: 'more_horiz' },
  close: { ios: 'xmark', android: 'close' },
  info: { ios: 'info.circle', android: 'info' },
  lock: { ios: 'lock', android: 'lock' },
  lockOpen: { ios: 'lock.open', android: 'lock_open' },
  plus: { ios: 'plus', android: 'add' },
  branch: { ios: 'arrow.triangle.branch', android: 'merge' },
  terminal: { ios: 'terminal', android: 'terminal' },
  sparkles: { ios: 'sparkles', android: 'auto_awesome' },
} as const satisfies Record<string, Names>

export type IconName = keyof typeof ICONS

export function Icon({ name, size = 22, color }: { readonly name: IconName; readonly size?: number; readonly color?: string }) {
  const { colors } = useTheme()
  return <SymbolView name={ICONS[name] as Names} size={size} tintColor={color ?? colors.foreground} />
}
