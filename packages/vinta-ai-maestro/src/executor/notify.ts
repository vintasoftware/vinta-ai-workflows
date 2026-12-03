/**
 * OS notifications, with no new dependency (§9.1).
 *
 * §9.1 requires two channels: the browser's, which belongs to the UI, and
 * this one, for when no maestro page is open at all. What it announces is
 * decided by the attention projection (`attention/attention.ts`); this module
 * only puts one line in front of the person, on whichever OS this is.
 *
 * - **macOS**: `osascript`, with the title and body passed as `argv` to a
 *   fixed script, so nothing is ever spliced into AppleScript. Recent macOS
 *   attributes these to **Script Editor**: they stay silent until Script
 *   Editor may notify, Focus rules apply to Script Editor, and a click opens
 *   nothing. `notify --test` says so (§9.1).
 * - **Windows**: Windows PowerShell 5.1 raising a toast under its own
 *   AppUserModelID, the one unpackaged process that already has one. The
 *   script is fixed and reads the title and body from environment variables,
 *   so there is no quoting to get wrong. PowerShell 7 has no WinRT projection,
 *   which is why it is `powershell.exe` and never `pwsh`.
 * - **Linux**: `notify-send`.
 * - **Anywhere else**: a documented no-op.
 *
 * **The body is not free text.** It is a scope, an identifier and a reason
 * drawn from `ATTENTION_REASONS`, and nothing else — never a gate's output, an
 * agent's transcript, a diff or a prompt. `notify`'s `text` param is plan data,
 * so it is *matched* against the vocabulary rather than interpolated: an
 * unrecognised value degrades to the generic reason instead of reaching the
 * notification centre. Identifiers are filtered to `[A-Za-z0-9._-]` besides.
 *
 * **`minimal` detail** drops the identifiers too: the body is the reason and
 * how many things are open, for engagements where a phase id or a session id
 * could name a client or a dataset (§11).
 *
 * Nothing here throws. A missing binary, a headless box with no notification
 * daemon, and an unsupported platform are all the same outcome:
 * `delivered: false`, and whatever asked carries on.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { ATTENTION_REASONS, type AttentionReason } from '../attention/attention.ts'

const exec = promisify(execFile)

/** Every reason a notification body may carry. Anything else becomes `OTHER_REASON`. */
export const NOTIFY_REASONS = ATTENTION_REASONS

export type NotifyReason = AttentionReason | 'attention required'

const OTHER_REASON: NotifyReason = 'attention required'

const KNOWN: ReadonlySet<string> = new Set(NOTIFY_REASONS)

/** Maps an author-supplied `text` param onto the fixed vocabulary. */
export function notifyReason(text: unknown): NotifyReason {
  return typeof text === 'string' && KNOWN.has(text) ? (text as NotifyReason) : OTHER_REASON
}

/** How much a notification says. `kind` is the decided default: the reason plus ids. */
export type NotifyDetail = 'kind' | 'minimal'

export const NOTIFY_DETAIL_ENV = 'VINTA_AI_MAESTRO_NOTIFY_DETAIL'

/** `minimal` only when asked for by name; anything else is the default. */
export function notifyDetailFrom(env: NodeJS.ProcessEnv = process.env): NotifyDetail {
  return env[NOTIFY_DETAIL_ENV] === 'minimal' ? 'minimal' : 'kind'
}

export interface Notification {
  /** What the id names: a phase, a run, or an authoring session. */
  readonly scope: 'node' | 'run' | 'session'
  /** An identifier — never a name or a description. */
  readonly id: string
  readonly reason: NotifyReason
  /** Set for `minimal` detail: how many things are open. The id is then left out. */
  readonly openCount?: number
}

export interface Notifier {
  /** Resolves whether or not anything was shown. `false` means nothing was. */
  notify(notification: Notification): Promise<boolean>
}

/** `node p1: phase failed`, or under `minimal`, `phase failed (2 open)`. The only shapes it takes. */
export function notificationBody(notification: Notification): string {
  if (notification.openCount !== undefined) {
    const count = Math.max(1, Math.floor(notification.openCount))
    return `${notification.reason} (${count} open)`
  }
  return `${notification.scope} ${identifier(notification.id)}: ${notification.reason}`
}

/** Belt and braces over `Id`'s regex: the body can carry no quoting at all. */
function identifier(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '')
}

export const NOTIFY_TITLE = 'vinta-ai-maestro'

/** AppleScript that takes its text as arguments. Fixed: nothing is ever spliced into it. */
export const OSASCRIPT_ARGS = [
  '-e',
  'on run argv',
  '-e',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  '-e',
  'end run',
] as const

/**
 * Windows PowerShell 5.1: a two-line toast under PowerShell's own AUMID. The
 * text arrives in `MAESTRO_NOTIFY_TITLE` / `MAESTRO_NOTIFY_BODY` and is added
 * as text nodes, so it is never parsed as XML or as PowerShell.
 */
export const POWERSHELL_TOAST = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$text = $xml.GetElementsByTagName('text')",
  '$text.Item(0).AppendChild($xml.CreateTextNode($env:MAESTRO_NOTIFY_TITLE)) | Out-Null',
  '$text.Item(1).AppendChild($xml.CreateTextNode($env:MAESTRO_NOTIFY_BODY)) | Out-Null',
  "$aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('; ')

/** What a notifier runs. Injected so tests can see the exact argv without a notification centre. */
export type NotifyExec = (
  file: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly windowsHide?: boolean },
) => Promise<unknown>

const defaultExec: NotifyExec = (file, args, options) => exec(file, [...args], options ?? {})

/** The command a platform's channel goes through, for `notify --test` and `doctor`. */
export function notifyChannel(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'darwin') return 'osascript'
  if (platform === 'win32') return 'powershell.exe'
  if (platform === 'linux') return 'notify-send'
  return null
}

/**
 * The real notifier. `platform` and `run` are injectable so every platform's
 * argv is testable on any machine.
 */
export function createOsNotifier(platform: NodeJS.Platform = process.platform, run: NotifyExec = defaultExec): Notifier {
  return {
    async notify(notification: Notification): Promise<boolean> {
      const body = notificationBody(notification)
      try {
        if (platform === 'darwin') {
          await run('osascript', [...OSASCRIPT_ARGS, NOTIFY_TITLE, body])
          return true
        }
        if (platform === 'win32') {
          await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_TOAST], {
            env: { ...process.env, MAESTRO_NOTIFY_TITLE: NOTIFY_TITLE, MAESTRO_NOTIFY_BODY: body },
            windowsHide: true,
          })
          return true
        }
        if (platform === 'linux') {
          await run('notify-send', [NOTIFY_TITLE, body])
          return true
        }
        // Documented no-op: every other platform.
        return false
      } catch {
        // No binary, no notification daemon, no session bus. Not a failure.
        return false
      }
    },
  }
}
