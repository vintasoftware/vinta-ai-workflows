/**
 * §9.1's project-wide attention feed, and the two routes `ui` serves it on.
 *
 * The feed is `ui`'s fold over a journal another process writes, so it is
 * tested against a real journal: what opened and closed between refreshes,
 * what a snapshot leaves out, and what the run's coordinator changes. The
 * routes are driven over a real socket, with the operator's token, the
 * read-only attention token, and nothing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { AuthoringAttentionRecord } from '../src/attention/attention.ts'
import { AttentionFeed } from '../src/attention/feed.ts'
import { AttentionChangesSchema, AttentionSnapshotSchema } from '../src/attention/wire.ts'
import { attentionTokenMayReach } from '../src/daemon/attention.ts'
import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import { WorkflowSchema } from '../src/types.ts'

const RUN = 'run-1'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function journalWithRun(runId = RUN): Journal {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-attention-api-'))
  const journal = openJournal(dir)
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  cleanups.push(() => journal.close())
  journal.createRun(
    runId,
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

const question = (journal: Journal, effectId: string, kind = 'confirm', runId = RUN): void => {
  journal.append({ runId, nodeId: 'p1', type: 'human_question', payload: { effect_id: effectId, question: 'Ship the invoices?', kind } as never })
}

describe('AttentionFeed', () => {
  it('reports what opened and what closed since the last refresh, and the snapshot holds what is open', () => {
    const journal = journalWithRun()
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false })
    expect(feed.refresh()).toEqual([])

    question(journal, 'e-1')
    const opened = feed.refresh()
    expect(opened).toMatchObject([{ type: 'opened', item: { key: 'run|run-1|p1|e-1', kind: 'question', reason: 'waiting for the operator', route: '#/runs/run-1/nodes/p1' } }])
    // Content-free: the question's text is nowhere in what the feed serves (§11).
    expect(JSON.stringify(opened)).not.toContain('invoices')
    expect(feed.refresh()).toEqual([])
    expect(feed.snapshot().items.map((item) => item.key)).toEqual(['run|run-1|p1|e-1'])

    journal.append({ runId: RUN, nodeId: 'p1', type: 'human_answered', payload: { effect_id: 'e-1', answer: true } as never })
    expect(feed.refresh()).toEqual([{ type: 'closed', key: 'run|run-1|p1|e-1' }])
    expect(feed.snapshot().items).toEqual([])
  })

  it('announces a finished run once and never lists it', () => {
    const journal = journalWithRun()
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false })
    feed.refresh()
    journal.append({ runId: RUN, type: 'run_ended', payload: { status: 'done' } as never })
    expect(feed.refresh()).toMatchObject([{ type: 'opened', item: { kind: 'finished', reason: 'run finished' } }])
    expect(feed.snapshot().items).toEqual([])
    expect(feed.refresh()).toEqual([])
  })

  it('holds an agent question for a live coordinator, and releases it when the job goes away', () => {
    const journal = journalWithRun()
    let coordinator = true
    const feed = new AttentionFeed({ journal, coordinatorOf: () => coordinator })
    feed.refresh()
    question(journal, 'e-agent', 'agent')
    expect(feed.refresh()).toEqual([])

    coordinator = false
    expect(feed.refresh()).toMatchObject([{ type: 'opened', item: { key: 'run|run-1|p1|e-agent', reason: 'question waiting' } }])
  })

  it('releases a held agent question after the wait', () => {
    const journal = journalWithRun()
    let now = Date.now()
    const feed = new AttentionFeed({ journal, coordinatorOf: () => true, now: () => now, agentQuestionWaitMs: 1_000 })
    question(journal, 'e-agent', 'agent')
    expect(feed.refresh()).toEqual([])
    now += 2_000
    expect(feed.refresh()).toHaveLength(1)
  })

  it('lists authoring sessions waiting on a person, and drops them when they move on', () => {
    const journal = journalWithRun()
    let records: AuthoringAttentionRecord[] = [
      { id: 's-1', status: 'awaiting_review', updated_at: '2026-12-03T10:00:00.000Z', round: null, delivered: 3 },
      { id: 's-2', status: 'running', updated_at: '2026-12-03T10:00:00.000Z', round: null, delivered: 1 },
    ]
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false, authoring: () => records })
    expect(feed.refresh()).toMatchObject([{ type: 'opened', item: { key: 'authoring|s-1|awaiting_review|3', reason: 'review waiting', route: '#/authoring/s-1' } }])
    records = [{ ...records[0]!, status: 'running' }]
    expect(feed.refresh()).toEqual([{ type: 'closed', key: 'authoring|s-1|awaiting_review|3' }])
  })

  it('does not read a run that ended longer ago than the window', () => {
    const journal = journalWithRun()
    question(journal, 'e-1')
    journal.append({ runId: RUN, type: 'run_ended', payload: { status: 'failed' } as never })
    const later = Date.now() + 30 * 24 * 60 * 60 * 1000
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false, now: () => later })
    feed.refresh()
    expect(feed.snapshot().items).toEqual([])
  })

  it('tells subscribers what changed, and nothing when nothing did', () => {
    const journal = journalWithRun()
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false })
    const heard: unknown[] = []
    feed.subscribe((changes) => heard.push(changes))
    feed.refresh()
    question(journal, 'e-1')
    feed.refresh()
    expect(heard).toHaveLength(1)
  })
})

describe('/api/attention', () => {
  async function serve(options: { readonly attention?: boolean } = {}): Promise<{ daemon: Daemon; journal: Journal; feed: AttentionFeed }> {
    const journal = journalWithRun()
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false })
    const daemon = await startDaemon({ journal, serveUi: false, ...(options.attention === false ? {} : { attention: feed }) })
    cleanups.push(() => daemon.close())
    cleanups.push(() => feed.stop())
    return { daemon, journal, feed }
  }

  it('serves the snapshot to the operator and to the attention token', async () => {
    const { daemon, journal, feed } = await serve()
    question(journal, 'e-1')
    feed.refresh()
    for (const token of [daemon.token, daemon.attentionToken]) {
      const response = await fetch(`${daemon.url}/api/attention`, { headers: { authorization: `Bearer ${token}` } })
      expect(response.status).toBe(200)
      const body = AttentionSnapshotSchema.parse(await response.json())
      expect(body.items.map((item) => item.key)).toEqual(['run|run-1|p1|e-1'])
    }
    expect((await fetch(`${daemon.url}/api/attention`)).status).toBe(401)
  })

  it('holds the attention token to the two reads', async () => {
    const { daemon } = await serve()
    const headers = { authorization: `Bearer ${daemon.attentionToken}` }
    for (const path of ['/api/runs', `/api/runs/${RUN}`, '/api/authoring']) {
      const response = await fetch(`${daemon.url}${path}`, { headers })
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: 'attention_forbidden' })
    }
    const post = await fetch(`${daemon.url}/api/runs/${RUN}/pause`, { method: 'POST', headers, body: '{}' })
    expect(post.status).toBe(403)
    expect(attentionTokenMayReach('POST', '/api/attention')).toBe(false)
  })

  it('mints no attention token, and has no route, on a daemon without a feed', async () => {
    const { daemon } = await serve({ attention: false })
    expect(daemon.attentionToken).toBeNull()
    const response = await fetch(`${daemon.url}/api/attention`, { headers: { authorization: `Bearer ${daemon.token}` } })
    expect(response.status).toBe(404)
  })

  it('streams a snapshot, then each change', async () => {
    const { daemon, journal, feed } = await serve()
    const controller = new AbortController()
    cleanups.push(() => controller.abort())
    const response = await fetch(`${daemon.url}/api/attention/events?token=${daemon.attentionToken}`, { signal: controller.signal })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const next = async (): Promise<{ event: string; data: string }> => {
      for (;;) {
        const end = buffer.indexOf('\n\n')
        if (end !== -1) {
          const frame = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (frame.startsWith(':')) continue
          const event = /^event: (.*)$/m.exec(frame)?.[1] ?? ''
          const data = /^data: (.*)$/m.exec(frame)?.[1] ?? ''
          return { event, data }
        }
        const { value, done } = await reader.read()
        if (done) throw new Error('stream ended')
        buffer += decoder.decode(value, { stream: true })
      }
    }

    const first = await next()
    expect(first.event).toBe('snapshot')
    expect(AttentionSnapshotSchema.parse(JSON.parse(first.data)).items).toEqual([])

    question(journal, 'e-1')
    feed.refresh()
    const second = await next()
    expect(second.event).toBe('change')
    expect(AttentionChangesSchema.parse(JSON.parse(second.data)).changes).toMatchObject([
      { type: 'opened', item: { key: 'run|run-1|p1|e-1' } },
    ])
  })
})
