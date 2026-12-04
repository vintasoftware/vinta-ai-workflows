/**
 * §9.1's attention projection and the OS channel it feeds.
 *
 * The fold is tested on hand-built events, because its properties — once per
 * thing, an agent question waits for the coordinator, a replay announces
 * nothing — are properties of a sequence. The watcher is tested on a real
 * journal across a simulated restart, which is the property that matters most:
 * a daemon coming back up must not announce again what it already announced.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  authoringAttention,
  reasonOf,
  RunAttention,
  runAttention,
  type AttentionEvent,
  type AttentionItem,
  type AttentionReason,
} from '../src/attention/attention.ts'
import { watchRunAttention } from '../src/attention/run-watcher.ts'
import { createOsAttentionSink, notificationFor, opaqueKey, type AttentionSink } from '../src/attention/sink.ts'
import { notifyCommand, TEST_NOTIFICATION } from '../src/cli/notify.ts'
import { portInUse, stablePortFor, uiPortCandidates, UI_PORT_BASE, UI_PORT_ENV, UI_PORT_SPAN } from '../src/cli/ui-port.ts'
import { checkNotifications } from '../src/doctor/index.ts'
import {
  createOsNotifier,
  notificationBody,
  notifyDetailFrom,
  OSASCRIPT_ARGS,
  POWERSHELL_TOAST,
  type Notification,
  type NotifyExec,
} from '../src/executor/notify.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import { WorkflowSchema } from '../src/types.ts'

const RUN = 'run-1'
let nextId = 0

function event(type: string, nodeId: string | null, payload: unknown, ts = 1_000 + nextId): AttentionEvent {
  nextId += 1
  return { id: nextId, ts, runId: RUN, nodeId, type, payload }
}

const ask = (nodeId: string, effectId: string, kind = 'confirm', ts?: number): AttentionEvent =>
  event('human_question', nodeId, { effect_id: effectId, question: 'Ship the invoice serializer?', kind }, ts)

const keys = (items: readonly AttentionItem[]): string[] => items.map((item) => item.key)

describe('the run attention fold', () => {
  it('releases an operator question when it is asked, and closes it at the answer', () => {
    const fold = new RunAttention({ coordinator: true })
    const released = fold.apply(ask('p1', 'e-1'))
    expect(released).toEqual([
      { key: 'run|run-1|p1|e-1', kind: 'question', scope: { runId: RUN, nodeId: 'p1' }, since: released[0]?.since, route: '#/runs/run-1/nodes/p1', open: true },
    ])
    expect(reasonOf(released[0] as AttentionItem, fold.questionKindOf(released[0] as AttentionItem))).toBe('waiting for the operator')
    expect(fold.apply(event('human_answered', 'p1', { effect_id: 'e-1', answer: true }))).toEqual([])
    expect(fold.open()).toEqual([])
  })

  it('holds an agent question for the coordinator, and releases it once deferred', () => {
    const fold = new RunAttention({ coordinator: true })
    expect(fold.apply(ask('p1', 'e-agent', 'agent'))).toEqual([])
    expect(fold.open()).toEqual([])
    const released = fold.apply(event('question_deferred', 'p1', { effect_id: 'e-agent', by: 'coordinator' }))
    expect(keys(released)).toEqual(['run|run-1|p1|e-agent'])
    expect(reasonOf(released[0] as AttentionItem, 'agent')).toBe('question waiting')
    // Whichever path fires first is the only one: a later defer releases nothing.
    expect(fold.apply(event('question_deferred', 'p1', { effect_id: 'e-agent', by: 'coordinator' }))).toEqual([])
  })

  it('releases an agent question when the coordinator turn woken for it ends without an answer', () => {
    const fold = new RunAttention({ coordinator: true })
    fold.apply(ask('p1', 'e-agent', 'agent'))
    fold.apply(ask('p2', 'e-other', 'agent'))
    const released = fold.apply(
      event('coordinator_woke', null, { outcome: 'answered', triggers: [{ kind: 'question_waiting', node: 'p1' }] }),
    )
    expect(keys(released)).toEqual(['run|run-1|p1|e-agent'])
  })

  it('releases nothing when the coordinator answered within its turn', () => {
    const fold = new RunAttention({ coordinator: true })
    fold.apply(ask('p1', 'e-agent', 'agent'))
    fold.apply(event('human_answered', 'p1', { effect_id: 'e-agent', answer: 'x', by: 'coordinator' }))
    expect(fold.apply(event('coordinator_woke', null, { triggers: [{ kind: 'question_waiting', node: 'p1' }] }))).toEqual([])
  })

  it('releases an agent question at once when there is no coordinator', () => {
    const fold = new RunAttention({ coordinator: false })
    expect(keys(fold.apply(ask('p1', 'e-agent', 'agent')))).toEqual(['run|run-1|p1|e-agent'])
  })

  it('releases an agent question the coordinator held for the whole wait', () => {
    const fold = new RunAttention({ coordinator: true, agentQuestionWaitMs: 1_000 })
    fold.apply(ask('p1', 'e-agent', 'agent', 5_000))
    expect(fold.tick(5_999)).toEqual([])
    expect(keys(fold.tick(6_000))).toEqual(['run|run-1|p1|e-agent'])
    expect(fold.tick(9_000)).toEqual([])
  })

  it('announces a failed phase per failure, and closes it when the phase is retried', () => {
    const fold = new RunAttention({ coordinator: true })
    const first = fold.apply(event('node_status', 'p1', { status: 'failed' }))
    expect(first.map((item) => [item.kind, item.scope.nodeId])).toEqual([['failed', 'p1']])
    expect(reasonOf(first[0] as AttentionItem)).toBe('phase failed')
    fold.apply(event('node_status', 'p1', { status: 'running' }))
    expect(fold.open()).toEqual([])
    // A second failure is a second thing to say.
    expect(fold.apply(event('node_status', 'p1', { status: 'failed' }))).toHaveLength(1)
  })

  it('closes a question whose node settled without an answer', () => {
    const fold = new RunAttention({ coordinator: true })
    fold.apply(ask('p1', 'e-1'))
    fold.apply(event('node_status', 'p1', { status: 'blocked' }))
    expect(fold.open()).toEqual([])
  })

  it('announces capacity once per wait window, not once per node that joins it', () => {
    const fold = new RunAttention({ coordinator: true })
    expect(fold.apply(event('node_status', 'p1', { status: 'waiting_on_capacity' }))).toHaveLength(1)
    expect(fold.apply(event('node_status', 'p2', { status: 'waiting_on_capacity' }))).toEqual([])
    fold.apply(event('node_status', 'p1', { status: 'running' }))
    expect(fold.open().map((item) => item.kind)).toEqual(['capacity'])
    fold.apply(event('node_status', 'p2', { status: 'running' }))
    expect(fold.open()).toEqual([])
    // A new window is new news.
    expect(fold.apply(event('node_status', 'p2', { status: 'waiting_on_capacity' }))).toHaveLength(1)
  })

  it('announces a run that finished or failed, and not one the operator ended', () => {
    const done = new RunAttention({ coordinator: true }).apply(event('run_ended', null, { status: 'done' }))
    expect(done.map((item) => reasonOf(item))).toEqual(['run finished'])
    const failed = new RunAttention({ coordinator: true }).apply(event('run_ended', null, { status: 'failed' }))
    expect(failed.map((item) => reasonOf(item))).toEqual(['run failed'])
    expect(new RunAttention({ coordinator: true }).apply(event('run_ended', null, { status: 'paused' }))).toEqual([])
    expect(new RunAttention({ coordinator: true }).apply(event('run_ended', null, { status: 'cancelled' }))).toEqual([])
  })

  it('answers what is open over a whole log', () => {
    const open = runAttention(
      [ask('p1', 'e-1'), ask('p2', 'e-2'), event('human_answered', 'p1', { effect_id: 'e-1', answer: true })],
      { coordinator: true, now: 10_000 },
    )
    expect(keys(open)).toEqual(['run|run-1|p2|e-2'])
  })

  it('carries no question text anywhere in an item', () => {
    const fold = new RunAttention({ coordinator: false })
    fold.apply(ask('p1', 'e-1'))
    expect(JSON.stringify(fold.open())).not.toContain('invoice')
  })
})

describe('authoring attention', () => {
  const record = (status: string, round: number | null = null, delivered = 0) => ({
    id: 'spec-20261203-abc123',
    status,
    updated_at: '2026-12-03T10:00:00.000Z',
    round,
    delivered,
  })

  it('maps the statuses that wait on a person, and nothing else', () => {
    expect(authoringAttention(record('awaiting_answers', 2))?.kind).toBe('interview')
    expect(authoringAttention(record('awaiting_review'))?.kind).toBe('review')
    expect(authoringAttention(record('awaiting_feedback'))?.kind).toBe('review')
    expect(authoringAttention(record('stalled'))?.kind).toBe('stalled')
    expect(authoringAttention(record('failed'))?.kind).toBe('failed')
    for (const status of ['starting', 'working', 'done', 'cancelled', 'interrupted']) {
      expect(authoringAttention(record(status))).toBeNull()
    }
  })

  it('keys by status and turn, so the next round is a new item and a re-save is not', () => {
    const one = authoringAttention(record('awaiting_answers', 1))
    expect(one?.key).toBe('authoring|spec-20261203-abc123|awaiting_answers|1')
    expect(one?.route).toBe('#/authoring/spec-20261203-abc123')
    expect(authoringAttention(record('awaiting_answers', 2))?.key).not.toBe(one?.key)
    expect(authoringAttention(record('awaiting_answers', 1))?.key).toBe(one?.key)
    expect(reasonOf(authoringAttention(record('failed')) as AttentionItem)).toBe('session failed')
  })
})

describe('the OS notifier', () => {
  const recordingExec = () => {
    const calls: { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = []
    const run: NotifyExec = async (file, args, options) => {
      calls.push({ file, args, ...(options?.env === undefined ? {} : { env: options.env }) })
    }
    return { calls, run }
  }

  it('passes the text to osascript as arguments, never inside the script', async () => {
    const { calls, run } = recordingExec()
    expect(await createOsNotifier('darwin', run).notify({ scope: 'node', id: 'p3', reason: 'question waiting' })).toBe(true)
    expect(calls).toEqual([{ file: 'osascript', args: [...OSASCRIPT_ARGS, 'vinta-ai-maestro', 'node p3: question waiting'] }])
    expect(OSASCRIPT_ARGS.join(' ')).not.toContain('p3')
  })

  it('raises a Windows toast from a fixed script, with the text in the environment', async () => {
    const { calls, run } = recordingExec()
    expect(await createOsNotifier('win32', run).notify({ scope: 'session', id: 'spec-1', reason: 'interview waiting' })).toBe(true)
    expect(calls[0]?.file).toBe('powershell.exe')
    expect(calls[0]?.args.at(-1)).toBe(POWERSHELL_TOAST)
    expect(calls[0]?.env?.['MAESTRO_NOTIFY_BODY']).toBe('session spec-1: interview waiting')
    expect(POWERSHELL_TOAST).not.toContain('spec-1')
  })

  it('uses notify-send on Linux, and no-ops elsewhere', async () => {
    const { calls, run } = recordingExec()
    await createOsNotifier('linux', run).notify({ scope: 'run', id: 'r-1', reason: 'run finished' })
    expect(calls).toEqual([{ file: 'notify-send', args: ['vinta-ai-maestro', 'run r-1: run finished'] }])
    expect(await createOsNotifier('aix', run).notify({ scope: 'run', id: 'r-1', reason: 'run finished' })).toBe(false)
  })

  it('reports a missing binary as not delivered, never as an error', async () => {
    const failing: NotifyExec = async () => {
      throw Object.assign(new Error('spawn osascript ENOENT'), { code: 'ENOENT' })
    }
    await expect(createOsNotifier('darwin', failing).notify(TEST_NOTIFICATION)).resolves.toBe(false)
  })

  it('strips everything but identifier characters, and drops ids under minimal detail', () => {
    expect(notificationBody({ scope: 'node', id: 'p1"; rm -rf ~', reason: 'phase failed' })).toBe('node p1rm-rf: phase failed')
    expect(notificationBody({ scope: 'node', id: 'export-patient-labs', reason: 'phase failed', openCount: 2 })).toBe(
      'phase failed (2 open)',
    )
    expect(notifyDetailFrom({ VINTA_AI_MAESTRO_NOTIFY_DETAIL: 'minimal' })).toBe('minimal')
    expect(notifyDetailFrom({ VINTA_AI_MAESTRO_NOTIFY_DETAIL: 'everything' })).toBe('kind')
  })
})

describe('the OS attention sink', () => {
  const item = (key: string, scope: AttentionItem['scope'] = { runId: RUN, nodeId: 'p1' }): AttentionItem => ({
    key,
    kind: 'question',
    scope,
    since: 0,
    route: '#/runs/run-1/nodes/p1',
    open: true,
  })

  const capture = () => {
    const shown: Notification[] = []
    return { shown, notifier: { notify: async (notification: Notification) => (shown.push(notification), true) } }
  }

  it('delivers each key once', async () => {
    const { shown, notifier } = capture()
    const sink = createOsAttentionSink({ notifier, detail: 'kind' })
    sink.deliver(item('a'), 'waiting for the operator')
    sink.deliver(item('a'), 'waiting for the operator')
    sink.deliver(item('b'), 'waiting for the operator')
    await Promise.resolve()
    expect(shown).toHaveLength(2)
  })

  it('stays quiet while another process is the notifier', async () => {
    const { shown, notifier } = capture()
    let quiet = true
    const sink = createOsAttentionSink({ notifier, detail: 'kind', quiet: () => quiet })
    sink.deliver(item('a'), 'waiting for the operator')
    quiet = false
    sink.deliver(item('b'), 'waiting for the operator')
    await Promise.resolve()
    expect(shown.map((notification) => notification.id)).toEqual(['p1'])
  })

  it('scopes the notification to the session, the node, or the run', () => {
    expect(notificationFor(item('a', { authoringId: 'spec-1' }), 'interview waiting', 'kind')).toEqual({
      scope: 'session',
      id: 'spec-1',
      reason: 'interview waiting',
    })
    expect(notificationFor(item('a', { runId: RUN }), 'run finished', 'kind')).toEqual({ scope: 'run', id: RUN, reason: 'run finished' })
    expect(notificationFor(item('a'), 'phase failed', 'minimal', 3).openCount).toBe(3)
  })

  it('logs an opaque key, not the ids', () => {
    expect(opaqueKey('run|run-1|export-patient-labs|e-1')).toMatch(/^[0-9a-f]{12}$/)
  })
})

describe('the run attention watcher', () => {
  let dir = ''
  let journal: Journal | null = null
  afterEach(() => {
    journal?.close()
    journal = null
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
  })

  const recordingSink = () => {
    const delivered: [string, AttentionReason][] = []
    const sink: AttentionSink = { deliver: (attention, reason) => void delivered.push([attention.key, reason]) }
    return { delivered, sink }
  }

  const start = (): Journal => {
    dir = mkdtempSync(join(tmpdir(), 'maestro-attention-'))
    journal = openJournal(dir)
    journal.createRun(
      RUN,
      WorkflowSchema.parse({
        schema_version: 1,
        id: 'attention',
        base_branch: 'main',
        defaults: { harness: 'claude-code', model: 'opus' },
        resources: { lane: { capacity: 1, kind: 'worktree' } },
        nodes: [{ id: 'p1', name: 'One', prompt_ref: 'plan.md#1' }],
      }),
    )
    return journal
  }

  const question = (j: Journal, effectId: string, kind = 'confirm'): void => {
    j.append({ runId: RUN, nodeId: 'p1', type: 'human_question', payload: { effect_id: effectId, question: 'Ship?', kind } as never })
  }

  it('delivers one notification per question, and none again after a restart', () => {
    const j = start()
    const first = recordingSink()
    const watch = watchRunAttention({ journal: j, runId: RUN, sink: first.sink, coordinator: true, tickMs: 60_000 })
    question(j, 'e-1')
    expect(first.delivered).toEqual([['run|run-1|p1|e-1', 'waiting for the operator']])
    watch.stop()

    // The daemon comes back up: the log replays, nothing is appended for the
    // pause it already journalled, so nothing is delivered.
    const second = recordingSink()
    const again = watchRunAttention({ journal: j, runId: RUN, sink: second.sink, coordinator: true, tickMs: 60_000 })
    expect(second.delivered).toEqual([])
    expect(again.open().map((open) => open.key)).toEqual(['run|run-1|p1|e-1'])
    again.stop()
  })

  it('waits for the coordinator on an agent question, then delivers on a defer', () => {
    const j = start()
    const { delivered, sink } = recordingSink()
    const watch = watchRunAttention({ journal: j, runId: RUN, sink, coordinator: true, tickMs: 60_000 })
    question(j, 'e-agent', 'agent')
    expect(delivered).toEqual([])
    j.append({ runId: RUN, nodeId: 'p1', type: 'question_deferred', payload: { effect_id: 'e-agent', by: 'coordinator' } })
    expect(delivered).toEqual([['run|run-1|p1|e-agent', 'question waiting']])
    watch.stop()
  })

  it('delivers an agent question after the wait, once', () => {
    const j = start()
    const { delivered, sink } = recordingSink()
    let now = Date.now()
    const watch = watchRunAttention({ journal: j, runId: RUN, sink, coordinator: true, agentQuestionWaitMs: 1_000, now: () => now, tickMs: 60_000 })
    question(j, 'e-agent', 'agent')
    watch.tick()
    expect(delivered).toEqual([])
    now += 10_000
    watch.tick()
    watch.tick()
    expect(delivered).toEqual([['run|run-1|p1|e-agent', 'question waiting']])
    watch.stop()
  })
})

describe('notify --test', () => {
  const io = () => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { out: (line: string) => void out.push(line), err: (line: string) => void err.push(line), confirm: async () => false } }
  }

  it('sends the test notification and says it shows as Script Editor on macOS', async () => {
    const shown: Notification[] = []
    const rec = io()
    const code = await notifyCommand(['--test'], rec.io as never, {
      platform: 'darwin',
      notifier: { notify: async (notification) => (shown.push(notification), true) },
    })
    expect(code).toBe(0)
    expect(shown).toEqual([TEST_NOTIFICATION])
    expect(rec.out.join('\n')).toContain('Script Editor')
  })

  it('fails, and says why, when nothing could be shown', async () => {
    const rec = io()
    const code = await notifyCommand(['--test'], rec.io as never, { platform: 'linux', notifier: { notify: async () => false } })
    expect(code).not.toBe(0)
    expect(rec.err.join('\n')).toContain('notify-send')
  })

  it('is a usage error without --test', async () => {
    expect(await notifyCommand([], io().io as never)).toBe(2)
  })

  it('doctor describes the channel, and warns on macOS', async () => {
    expect((await checkNotifications('darwin')).status).toBe('warn')
    expect((await checkNotifications('win32')).status).toBe('pass')
    expect((await checkNotifications('aix')).status).toBe('warn')
  })
})

describe('the stable ui port', () => {
  it('is the same for the same path, and inside the range', () => {
    const port = stablePortFor('/tmp/some/project')
    expect(stablePortFor('/tmp/some/project')).toBe(port)
    expect(port).toBeGreaterThanOrEqual(UI_PORT_BASE)
    expect(port).toBeLessThan(UI_PORT_BASE + UI_PORT_SPAN)
  })

  it('tries the stable port, a few neighbours, then an OS-assigned one', () => {
    const candidates = uiPortCandidates('/tmp/some/project', {})
    expect(candidates[0]).toBe(stablePortFor('/tmp/some/project'))
    expect(candidates).toHaveLength(6)
    expect(candidates.at(-1)).toBe(0)
    for (const port of candidates.slice(0, -1)) {
      expect(port).toBeGreaterThanOrEqual(UI_PORT_BASE)
      expect(port).toBeLessThan(UI_PORT_BASE + UI_PORT_SPAN)
    }
  })

  it('takes an override from the environment, and ignores a bad one', () => {
    expect(uiPortCandidates('/x', { [UI_PORT_ENV]: '5123' })).toEqual([5123, 0])
    expect(uiPortCandidates('/x', { [UI_PORT_ENV]: '0' })).toEqual([0])
    expect(uiPortCandidates('/x', { [UI_PORT_ENV]: 'eighty' })[0]).toBe(stablePortFor('/x'))
  })

  it('recognises a taken port', async () => {
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
    const port = (holder.address() as { port: number }).port
    const second = createServer()
    const error = await new Promise<unknown>((resolve) => {
      second.once('error', resolve)
      second.listen(port, '127.0.0.1')
    })
    holder.close()
    expect(portInUse(error)).toBe(true)
    expect(portInUse(new Error('other'))).toBe(false)
  })
})
