/**
 * `vinta-ai-maestro notify --test` — send one notification through §9.1's OS
 * channel and say what it should look like.
 *
 * The channel fails quietly by design (a missing notification must never fail
 * a run), which also means a person can go weeks without learning theirs never
 * worked. On macOS the usual reason is that the notification is attributed to
 * Script Editor, which has no permission until it is given one. This command
 * is the one place that says so, with a notification in hand to look for.
 */
import { parseArgs } from 'node:util'

import { createOsNotifier, notificationBody, notifyChannel, type Notification, type Notifier } from '../executor/notify.ts'
import { FAILED, OK, USAGE, type Io } from './io.ts'

export const NOTIFY_USAGE = `usage: vinta-ai-maestro notify --test

  Sends one test notification through the OS channel maestro uses when a run
  or an authoring session needs you, and says what it should look like.

  macOS shows it as "Script Editor". If nothing appears, allow Script Editor
  in System Settings → Notifications; Focus rules for Script Editor apply.
  Windows shows it as Windows PowerShell. Linux uses notify-send.`

export interface NotifyDeps {
  readonly notifier?: Notifier
  readonly platform?: NodeJS.Platform
}

/** The test notification: a fixed id and a reason from the vocabulary, like every other. */
export const TEST_NOTIFICATION: Notification = { scope: 'run', id: 'notify-test', reason: 'waiting for the operator' }

export async function notifyCommand(argv: readonly string[], io: Io, deps: NotifyDeps = {}): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: [...argv], options: { test: { type: 'boolean' } }, allowPositionals: false })
  } catch {
    io.err(NOTIFY_USAGE)
    return USAGE
  }
  if (parsed.values.test !== true) {
    io.err(NOTIFY_USAGE)
    return USAGE
  }

  const platform = deps.platform ?? process.platform
  const channel = notifyChannel(platform)
  if (channel === null) {
    io.err(`vinta-ai-maestro: there is no OS notification channel on ${platform}; keep a maestro page open instead.`)
    return FAILED
  }
  const notifier = deps.notifier ?? createOsNotifier(platform)
  const shown = await notifier.notify(TEST_NOTIFICATION)
  if (!shown) {
    io.err(`vinta-ai-maestro: ${channel} could not show a notification.`)
    if (platform === 'linux') io.err('Install libnotify (notify-send) and run this from a desktop session.')
    return FAILED
  }
  io.out(`vinta-ai-maestro: sent "${notificationBody(TEST_NOTIFICATION)}" through ${channel}.`)
  if (platform === 'darwin') {
    io.out('It appears as "Script Editor". If you saw nothing, open System Settings → Notifications,')
    io.out('allow Script Editor, and run this again. Focus rules for Script Editor apply to maestro.')
  } else if (platform === 'win32') {
    io.out('It appears as "Windows PowerShell". If you saw nothing, check Settings → System → Notifications.')
  }
  return OK
}
