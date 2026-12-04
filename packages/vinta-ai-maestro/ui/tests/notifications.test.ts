/**
 * §9.1's browser channel, fed by `/api/attention`'s feed.
 *
 * These are unit tests on purpose. The properties under test — once per pause,
 * nothing on a reconnect, a reminder that stops when the pause is answered —
 * are properties of what the channel does with the feed's snapshot and
 * changes. So each test runs the real `AttentionFeed` over an in-memory
 * journal and hands the notifier what the stream would; the stream itself is
 * tested beside the daemon.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AttentionFeed } from '../../src/attention/feed.ts'
import type { AuthoringAttentionRecord } from '../../src/attention/attention.ts'
import { notifier } from '../src/notifications.ts'
import { flush, FakeNotification, installNotifications, uninstallNotifications } from './fake-notification.ts'

const RUN = 'run-1'
let id = 0
let journalled: { id: number; ts: number; runId: string; nodeId: string | null; type: string; payload: unknown }[] = []
let sessions: AuthoringAttentionRecord[] = []
let coordinator = false
let feed: AttentionFeed

/** One event as the journal holds it. */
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

function newFeed(): AttentionFeed {
  return new AttentionFeed({
    journal: {
      runs: () => [{ id: RUN, workflow_id: 'w', status: 'running', base_branch: 'main', started_at: 0, ended_at: null }],
      events: (runId: string, since = 0) => journalled.filter((row) => row.runId === runId && row.id > since),
    } as never,
    coordinatorOf: () => coordinator,
    authoring: () => sessions,
    now: () => 1_700_000_000_000 + id,
  })
}

/** Journals `events` and hands the notifier what the stream would send. */
function ingest(...events: ReturnType<typeof event>[]): void {
  journalled.push(...events)
  notifier.apply(feed.refresh())
}

/** A page that (re)connects: a fresh stream opens on a snapshot. */
function reconnect(): void {
  feed.refresh()
  notifier.snapshot(feed.snapshot().items)
}

beforeEach(() => {
  id = 0
  journalled = []
  sessions = []
  coordinator = false
  feed = newFeed()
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
  ingest(question('impl', 'e-ask'))
  await flush()

  expect(FakeNotification.shown).toHaveLength(1)
  expect(FakeNotification.shown[0]?.body).toBe('node impl: waiting for the operator')
  // The most exposed surface in the product carries an id and a reason (§11).
  expect(FakeNotification.shown[0]?.body).not.toContain('invoice')

  // The same change again — two tabs, a stream that overlapped a reconnect.
  // The key is the pause, so there is nothing new to say.
  notifier.apply([{ type: 'opened', item: feed.snapshot().items[0]! }])
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)
})

test('a reload, or a restarted ui, re-fires nothing', async () => {
  ingest(question('impl', 'e-ask'))
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)

  // A fresh page, and a `ui` that restarted and folded the log from the start.
  // What is open arrives as a snapshot, which is state, not news.
  notifier.reset()
  feed = newFeed()
  reconnect()
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)
  expect(notifier.state.inbox.map((entry) => entry.waiting)).toEqual([true])
})

test('what was already waiting when the page opened lands in the inbox quietly', async () => {
  journalled.push(question('impl', 'e-ask'))
  reconnect()
  await flush()

  expect(FakeNotification.shown).toHaveLength(0)
  expect(notifier.state.inbox.map((entry) => [entry.id, entry.waiting, entry.read])).toEqual([['impl', true, false]])
})

test('an authoring session waiting on a person is announced and opens the session', async () => {
  sessions = [{ id: 's-1', status: 'awaiting_answers', updated_at: new Date(1_700_000_000_000).toISOString(), round: 2, delivered: 0 }]
  ingest()
  await flush()

  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['session s-1: interview waiting'])
  location.hash = '#/'
  FakeNotification.shown[0]?.onclick?.()
  expect(location.hash).toBe('#/authoring/s-1')

  // Answered: the session moved on, and the entry says so.
  sessions = [{ ...sessions[0]!, status: 'running' }]
  ingest()
  expect(notifier.state.inbox[0]?.waiting).toBe(false)
})

test('a failed phase and a finished run each announce themselves, and a failed gate does not', async () => {
  ingest(
    event('gate_result', 'impl', { gate: 'unit', exit_code: 0, status: 'passed' }),
    // A failed gate is the fix loop's to deal with, not a person's: the same
    // attention projection as the OS channel leaves it out.
    event('gate_result', 'impl', { gate: 'e2e', exit_code: 1, status: 'failed' }),
    event('node_status', 'impl', { status: 'failed' }),
    event('run_ended', null, { status: 'failed' }),
  )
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
  coordinator = true
  ingest(event('human_question', 'impl', { effect_id: 'e-agent', question: 'Which table?', kind: 'agent' }))
  await flush()
  expect(FakeNotification.shown).toHaveLength(0)

  ingest(event('question_deferred', 'impl', { effect_id: 'e-agent', by: 'coordinator' }))
  await flush()
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['node impl: question waiting'])
})

test('an agent question in a run with no coordinator goes to a person at once', async () => {
  ingest(event('human_question', 'impl', { effect_id: 'e-agent', question: 'Which table?', kind: 'agent' }))
  await flush()
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['node impl: question waiting'])
})

test('a run whose job went away releases what its coordinator was holding', async () => {
  coordinator = true
  ingest(event('human_question', 'impl', { effect_id: 'e-agent', question: 'Which table?', kind: 'agent' }))
  await flush()
  expect(FakeNotification.shown).toHaveLength(0)

  coordinator = false
  ingest()
  await flush()
  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual(['node impl: question waiting'])
})

test('clicking a notification opens the node that is waiting', async () => {
  ingest(question('impl', 'e-ask'))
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

  ingest(question('impl', 'e-ask'))
  await flush()

  expect(FakeNotification.requests).toBe(1)
  expect(FakeNotification.shown).toHaveLength(1)
})

test('a refused permission degrades to the in-page inbox, and throws nothing', async () => {
  installNotifications('default', 'denied')

  ingest(question('impl', 'e-ask'))
  await flush()

  expect(FakeNotification.shown).toHaveLength(0)
  expect(notifier.state.inbox.map((entry) => entry.id)).toEqual(['impl'])
  expect(notifier.state.channel).toBe('denied')

  // A browser with no Notification API at all takes the same path.
  uninstallNotifications()
  ingest(question('other', 'e-ask'))
  await flush()
  expect(notifier.state.inbox.map((entry) => entry.id)).toEqual(['other', 'impl'])
})

test('everything raised is kept, newest first, whichever channel carried it', async () => {
  // One refresh each: the feed reports state, so a question asked and settled
  // between two reads of the journal is not news by the time anyone looks.
  ingest(question('a', 'e-1'))
  ingest(event('node_status', 'b', { status: 'failed' }))
  ingest(event('run_ended', null, { status: 'done' }))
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
  expect(localStorage.getItem('vinta-ai-maestro:inbox:v2')).not.toContain('invoice')
})

test('the inbox survives a reload, and so does what was read', async () => {
  ingest(question('a', 'e-1'), question('b', 'e-2'))
  notifier.markRead(`run|${RUN}|a|e-1`)

  notifier.reset()

  expect(notifier.state.inbox.map((entry) => [entry.id, entry.read])).toEqual([
    ['b', false],
    ['a', true],
  ])
  expect(notifier.state.unread).toBe(1)

  notifier.markAllRead()
  expect(notifier.state.unread).toBe(0)
})

test('an answered pause stays listed, and says it was answered', async () => {
  ingest(question('impl', 'e-ask'))
  expect(notifier.state.inbox[0]?.waiting).toBe(true)

  ingest(event('human_answered', 'impl', { effect_id: 'e-ask', answer: true }))
  expect(notifier.state.inbox).toHaveLength(1)
  expect(notifier.state.inbox[0]?.waiting).toBe(false)
})

test('a pause raised before a reload still settles after it', async () => {
  ingest(question('impl', 'e-ask'))
  notifier.reset()

  // Answered while the page was away: the next snapshot no longer holds it.
  journalled.push(event('node_status', 'impl', { status: 'done' }))
  reconnect()
  expect(notifier.state.inbox[0]?.waiting).toBe(false)
})

test('a dismissed or cleared entry does not come back on a replay', async () => {
  ingest(question('a', 'e-1'), question('b', 'e-2'))
  notifier.dismiss(`run|${RUN}|a|e-1`)
  expect(notifier.state.inbox.map((entry) => entry.id)).toEqual(['b'])

  notifier.clear()
  ingest(question('a', 'e-1'), question('b', 'e-2'))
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
  ingest(question('impl', 'e-ask'))
  await flush()

  FakeNotification.shown[0]?.onclick?.()
  expect(notifier.state.inbox[0]?.read).toBe(true)
})

test('reminders are off by default', async () => {
  vi.useFakeTimers()
  ingest(question('impl', 'e-ask'))
  await flush()

  vi.advanceTimersByTime(60 * 60_000)
  await flush()

  expect(notifier.state.reminderMs).toBe(0)
  expect(FakeNotification.shown).toHaveLength(1)
})

test('an opted-in interval repeats an unanswered pause, and stops at the answer', async () => {
  vi.useFakeTimers()
  notifier.setReminderMs(60_000)
  ingest(question('impl', 'e-ask'))
  await flush()
  expect(FakeNotification.shown).toHaveLength(1)

  vi.advanceTimersByTime(3 * 60_000)
  await flush()
  expect(FakeNotification.shown).toHaveLength(4)
  expect(FakeNotification.shown.at(-1)?.body).toBe('node impl: waiting for the operator')

  // §9.1: the answer is journalled, and the reminder is a fold over that too.
  ingest(event('human_answered', 'impl', { effect_id: 'e-ask', answer: true }))
  vi.advanceTimersByTime(10 * 60_000)
  await flush()
  expect(FakeNotification.shown).toHaveLength(4)
})

test('a pause that settles some other way stops reminding too', async () => {
  vi.useFakeTimers()
  notifier.setReminderMs(60_000)
  ingest(question('impl', 'e-ask'))
  await flush()

  // Aborted, not answered: there is no `human_answered`, and nobody is waiting
  // on a question about a node that has settled. The failure itself is
  // announced once; the question stops repeating.
  ingest(event('node_status', 'impl', { status: 'failed' }))
  vi.advanceTimersByTime(10 * 60_000)
  await flush()

  expect(FakeNotification.shown.map((shown) => shown.body)).toEqual([
    'node impl: waiting for the operator',
    'node impl: phase failed',
  ])
})
