/**
 * §9.1's browser channel, as a fold over the journal's events.
 *
 * These are unit tests on purpose. The properties under test — once per pause,
 * nothing on a replay, a reminder that stops when the pause is answered — are
 * properties of what the channel does with a sequence of journalled events,
 * and the socket that carries them is tested next door. Driving them through
 * a real WebSocket would test the same fold with a timing hazard attached.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { notifier } from '../src/notifications.ts'
import { flush, FakeNotification, installNotifications, uninstallNotifications } from './fake-notification.ts'

const RUN = 'run-1'
let id = 0

/** One event as the stream delivers it. */
function event(type: string, nodeId: string | null, payload: unknown) {
  id += 1
  return { id, ts: 1_700_000_000_000 + id, runId: RUN, nodeId, type, payload }
}

function question(nodeId: string, effectId: string) {
  return event('human_question', nodeId, {
    effect_id: effectId,
    // The question text is deliberately quotable: no assertion below may ever
    // find it in a notification body (§11).
    question: 'The invoice serializer changed. Ship it?',
    kind: 'confirm',
  })
}

beforeEach(() => {
  id = 0
  sessionStorage.clear()
  localStorage.clear()
  notifier.reset()
  installNotifications('granted')
})

afterEach(() => {
  vi.useRealTimers()
  uninstallNotifications()
  sessionStorage.clear()
  localStorage.clear()
  notifier.reset()
})

test('a journalled pause fires one notification, and a replay of it fires none', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  expect(FakeNotification.shown).toHaveLength(1)
  expect(FakeNotification.shown[0]?.body).toBe('node impl: waiting for the operator')
  // The most exposed surface in the product carries an id and a reason (§11).
  expect(FakeNotification.shown[0]?.body).not.toContain('invoice')

  // The same frame again — a reconnect that overlapped, a second view of the
  // run. The key is the pause, so there is nothing new to say.
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)
})

test('a reload that replays the whole log re-fires nothing', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)

  // A fresh page against the same tab: the cursor may be gone and the daemon
  // may have restarted, so the log arrives from the beginning. Delivery is
  // remembered by the pause's identity, which the journal already assigns.
  notifier.reset()
  notifier.ingest(RUN, [question('impl', 'e-ask'), event('node_status', 'impl', { status: 'awaiting_human' })])
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)
})

test('a failed phase and a finished run each announce themselves, and a failed gate does not', async () => {
  notifier.ingest(RUN, [
    event('gate_result', 'impl', { gate: 'unit', exit_code: 0, status: 'passed' }),
    // A failed gate is the fix loop's to deal with, not a person's: the same
    // attention projection as the OS channel leaves it out.
    event('gate_result', 'impl', { gate: 'e2e', exit_code: 1, status: 'failed' }),
    event('node_status', 'impl', { status: 'failed' }),
    event('run_ended', null, { status: 'failed' }),
  ])
  await flush()

  // A gate id is not in the body either: the body is an id and a reason (§11).
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual([
    'node impl: phase failed',
    'run run-1: run failed',
  ])

  // …and a failure is not a pause, so it does not become a reminder.
  notifier.setReminderMs(60_000)
  expect(FakeNotification.shown).toHaveLength(2)
})

test('an agent question waits for the coordinator, and notifies once it is left to a person', async () => {
  notifier.ingest(RUN, [event('human_question', 'impl', { effect_id: 'e-agent', question: 'Which table?', kind: 'agent' })])
  await flush()
  expect(FakeNotification.shown).toHaveLength(0)

  notifier.ingest(RUN, [event('question_deferred', 'impl', { effect_id: 'e-agent', by: 'coordinator' })])
  await flush()
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['node impl: question waiting'])
})

test('clicking a notification opens the node that is waiting', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  location.hash = '#/'
  FakeNotification.shown[0]?.onclick?.()

  expect(location.hash).toBe('#/runs/run-1/nodes/impl')
  expect(FakeNotification.shown[0]?.closed).toBe(true)
})

test('permission is asked for on first use, and never before there is one', async () => {
  installNotifications('default', 'granted')

  // Nothing has happened yet: the page has not asked, which is §10's rule.
  expect(FakeNotification.requests).toBe(0)

  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  expect(FakeNotification.requests).toBe(1)
  expect(FakeNotification.shown).toHaveLength(1)
})

test('a refused permission degrades to the in-page inbox, and throws nothing', async () => {
  installNotifications('default', 'denied')

  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  expect(FakeNotification.shown).toHaveLength(0)
  expect(notifier.state.inbox.map((entry) => entry.nodeId)).toEqual(['impl'])
  expect(notifier.state.channel).toBe('denied')

  // A browser with no Notification API at all takes the same path.
  uninstallNotifications()
  notifier.ingest(RUN, [question('other', 'e-ask')])
  await flush()
  expect(notifier.state.inbox.map((entry) => entry.nodeId)).toEqual(['other', 'impl'])
})

test('everything raised is kept, newest first, whichever channel carried it', async () => {
  notifier.ingest(RUN, [
    question('a', 'e-1'),
    event('node_status', 'b', { status: 'failed' }),
    event('run_ended', null, { status: 'done' }),
  ])
  await flush()

  const { inbox, unread } = notifier.state
  expect(inbox.map((entry) => entry.reason)).toEqual([
    'run finished',
    'phase failed',
    'waiting for the operator',
  ])
  expect(unread).toBe(3)
  // The journal's clock, not the tab's.
  expect(inbox[2]?.at).toBe(1_700_000_000_001)
  // Persisted as ids and reasons only (§11).
  expect(localStorage.getItem('vinta-ai-maestro:inbox')).not.toContain('invoice')
})

test('the inbox survives a reload, and so does what was read', async () => {
  notifier.ingest(RUN, [question('a', 'e-1'), question('b', 'e-2')])
  notifier.markRead(`run|${RUN}|a|e-1`)

  notifier.reset()

  expect(notifier.state.inbox.map((entry) => [entry.nodeId, entry.read])).toEqual([
    ['b', false],
    ['a', true],
  ])
  expect(notifier.state.unread).toBe(1)

  notifier.markAllRead()
  expect(notifier.state.unread).toBe(0)
})

test('an answered pause stays listed, and says it was answered', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  expect(notifier.state.inbox[0]?.waiting).toBe(true)

  notifier.ingest(RUN, [event('human_answered', 'impl', { effect_id: 'e-ask', answer: true })])
  expect(notifier.state.inbox).toHaveLength(1)
  expect(notifier.state.inbox[0]?.waiting).toBe(false)
})

test('a pause raised before a reload still settles after it', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  notifier.reset()

  notifier.ingest(RUN, [event('node_status', 'impl', { status: 'done' })])
  expect(notifier.state.inbox[0]?.waiting).toBe(false)
})

test('a dismissed or cleared entry does not come back on a replay', async () => {
  notifier.ingest(RUN, [question('a', 'e-1'), question('b', 'e-2')])
  notifier.dismiss(`run|${RUN}|a|e-1`)
  expect(notifier.state.inbox.map((entry) => entry.nodeId)).toEqual(['b'])

  notifier.clear()
  notifier.ingest(RUN, [question('a', 'e-1'), question('b', 'e-2')])
  expect(notifier.state.inbox).toEqual([])
})

test('the operator can turn the browser channel on from a click', async () => {
  installNotifications('default', 'granted')
  expect(notifier.refreshChannel()).toBe('default')

  await expect(notifier.enableBrowser()).resolves.toBe('granted')

  expect(FakeNotification.requests).toBe(1)
  expect(notifier.state.channel).toBe('granted')
  // One confirmation, so the operator sees it work before a run needs it.
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['Browser notifications are on.'])
})

test('a refusal from the click is reported, not thrown', async () => {
  installNotifications('default', 'denied')
  await expect(notifier.enableBrowser()).resolves.toBe('denied')
  expect(FakeNotification.shown).toHaveLength(0)
})

test('clicking a notification marks its entry read', async () => {
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  FakeNotification.shown[0]?.onclick?.()
  expect(notifier.state.inbox[0]?.read).toBe(true)
})

test('reminders are off by default', async () => {
  vi.useFakeTimers()
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  vi.advanceTimersByTime(60 * 60_000)
  await flush()

  expect(notifier.state.reminderMs).toBe(0)
  expect(FakeNotification.shown).toHaveLength(1)
})

test('an opted-in interval repeats an unanswered pause, and stops at the answer', async () => {
  vi.useFakeTimers()
  notifier.setReminderMs(60_000)
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)

  vi.advanceTimersByTime(3 * 60_000)
  await flush()
  expect(FakeNotification.shown).toHaveLength(4)
  expect(FakeNotification.shown.at(-1)?.body).toBe('node impl: waiting for the operator')

  // §9.1: the answer is journalled, and the reminder is a fold over that too.
  notifier.ingest(RUN, [event('human_answered', 'impl', { effect_id: 'e-ask', answer: true })])
  vi.advanceTimersByTime(10 * 60_000)
  await flush()
  expect(FakeNotification.shown).toHaveLength(4)
})

test('a pause that settles some other way stops reminding too', async () => {
  vi.useFakeTimers()
  notifier.setReminderMs(60_000)
  notifier.ingest(RUN, [question('impl', 'e-ask')])
  await flush()

  // Aborted, not answered: there is no `human_answered`, and nobody is waiting
  // on a question about a node that has settled. The failure itself is
  // announced once; the question stops repeating.
  notifier.ingest(RUN, [event('node_status', 'impl', { status: 'failed' })])
  vi.advanceTimersByTime(10 * 60_000)
  await flush()

  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual([
    'node impl: waiting for the operator',
    'node impl: phase failed',
  ])
})
