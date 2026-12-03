/**
 * The architecture review page (§23.2) on screen.
 *
 * As in `plan-review.test.tsx`, the client is an in-memory double mutated with
 * the daemon's own document functions; the wire is covered against a real
 * daemon in `tests/architecture.test.ts`. What this file asserts is the page:
 * every diagram, section and item takes a comment with the right anchor, a
 * thread's location opens the tab that shows it, and sending and approving do
 * what the buttons say.
 */
import { cleanup, fireEvent, render, waitFor, type RenderResult } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { readArchitecture } from '../../src/architecture/document.ts'
import type { ArchitectureReviewResponse, ArchitectureViewResponse, PresenceResponse } from '../../src/daemon/schemas.ts'
import {
  addComment,
  addReply,
  approve,
  deleteDraft,
  emptyArchitectureReview,
  postMessage,
  setCommentStatus,
  type ArchitectureReview,
} from '../../src/review/document.ts'
import { App } from '../src/App.tsx'
import type { ArchitecturesClient, NewArchitectureComment } from '../src/architectures-client.ts'
import { createClient } from '../src/client.ts'
import type { PlansClient } from '../src/plans-client.ts'
import { startStubDaemon, type StubDaemon } from './stub-daemon.ts'

const ID = '2026-12-01-order-tags'
const PATH = `ai-plans/${ID}/${ID}.architecture.json`
const EXAMPLE = join(import.meta.dirname, '..', '..', '..', '..', 'tests', 'schema-fixtures', 'architecture.v1', 'valid', 'order-tags.json')
const read = readArchitecture(JSON.parse(readFileSync(EXAMPLE, 'utf8')))
if (!read.ok) throw new Error('the committed example does not parse')
const ARCHITECTURE = read.architecture

function view(overrides: Partial<ArchitectureViewResponse> = {}): ArchitectureViewResponse {
  return {
    id: ID,
    stamp: 'stamp-1',
    path: PATH,
    architecture: ARCHITECTURE,
    valid: true,
    issues: [],
    markdownPath: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_ARCHITECTURE.md`,
    fresh: true,
    ...overrides,
  }
}

interface Double extends ArchitecturesClient {
  review_: ArchitectureReview
  presence: PresenceResponse
  readonly comments: NewArchitectureComment[]
  readonly messages: { body: string; send: string }[]
}

function double(architectureView: ArchitectureViewResponse = view()): Double {
  const now = '2026-12-01T10:00:00.000Z'
  const human = { kind: 'human' } as const
  const state: Double = {
    review_: emptyArchitectureReview(ID),
    presence: { state: 'away', lastSeenAt: null },
    comments: [],
    messages: [],
    list: async () => [
      {
        id: ID,
        title: ARCHITECTURE.title,
        path: PATH,
        documentStatus: ARCHITECTURE.status,
        valid: true,
        status: state.review_.status,
        openComments: 0,
        unsentComments: 0,
      },
    ],
    view: async () => architectureView,
    review: async () => response(),
    comment: async (_id, input) => {
      state.comments.push(input)
      return change((review) => addComment(review, { anchor: input.anchor, body: input.body, author: human }, now))
    },
    reply: async (_id, commentId, body) => change((review) => addReply(review, commentId, { body, author: human }, now)),
    setStatus: async (_id, commentId, status) => change((review) => setCommentStatus(review, commentId, status, now)),
    discard: async (_id, commentId) => change((review) => deleteDraft(review, commentId)),
    message: async (_id, body, send) => {
      state.messages.push({ body, send })
      return change((review) => postMessage(review, { body, author: human, send }, now))
    },
    approve: async () => change((review) => approve(review, human, now)),
  }
  return state

  function change(mutate: (review: ArchitectureReview) => ArchitectureReview): ArchitectureReviewResponse {
    state.review_ = mutate(state.review_)
    return response()
  }

  function response(): ArchitectureReviewResponse {
    return {
      id: ID,
      stamp: architectureView.stamp,
      path: `ai-plans/${ID}/${ID}.architecture-review.json`,
      review: state.review_,
      presence: state.presence,
    }
  }
}

const noPlans = { list: async () => [] } as unknown as PlansClient

let daemon: StubDaemon | null = null

afterEach(async () => {
  cleanup()
  window.location.hash = ''
  await daemon?.close()
  daemon = null
})

async function open(architectures: Double, hash = `#/architectures/${ID}`): Promise<RenderResult> {
  daemon = await startStubDaemon({ runs: [], snapshots: {} })
  window.location.hash = hash
  return render(<App client={createClient(daemon.origin, daemon.token)} plans={noPlans} architectures={architectures} />)
}

async function openReview(architectures: Double): Promise<RenderResult> {
  const page = await open(architectures)
  await waitFor(() => expect(page.container.querySelector('[data-architecture-review]')).not.toBe(null))
  return page
}

function click(container: HTMLElement, selector: string): void {
  const element = container.querySelector(selector)
  if (!(element instanceof HTMLElement)) throw new Error(`nothing matches ${selector}`)
  fireEvent.click(element)
}

async function saveComment(container: HTMLElement, text: string): Promise<void> {
  const box = container.querySelector('[data-field="comment"]')
  if (!(box instanceof HTMLTextAreaElement)) throw new Error('no composer')
  fireEvent.change(box, { target: { value: text } })
  click(container, '[data-action="save-comment"]')
}

test('the plans page lists the architecture and links to its review', async () => {
  const { container } = await open(double(), '#/plans')
  await waitFor(() => expect(container.querySelector(`[data-architecture-row="${ID}"]`)).not.toBe(null))
  expect(container.querySelector(`[data-architecture-row="${ID}"] a`)?.getAttribute('href')).toBe(`#/architectures/${ID}`)
})

test('opens on the overview: title, checks, the context diagram and the summary', async () => {
  const { container } = await openReview(double())
  expect(container.querySelector('h1')?.textContent).toBe('Order tags — architecture')
  expect(container.querySelector('[data-markdown]')?.getAttribute('data-markdown')).toBe('fresh')
  expect(container.querySelector('[data-diagram="ctx"]')).not.toBe(null)
  expect(container.querySelector('[data-section="summary"]')?.textContent).toContain('outbox')
  expect(container.querySelector('[data-item="ops"]')?.textContent).toContain('Operations staff')
})

test('a comment on a diagram is anchored to it, and is sent as a batch', async () => {
  const architectures = double()
  const { container } = await openReview(architectures)
  click(container, '[data-diagram="ctx"] [data-action="comment"]')
  expect(container.querySelector('[data-target]')?.textContent).toBe('Diagram · Who touches order tags')
  await saveComment(container, 'Show the search cluster as external.')
  await waitFor(() => expect(container.querySelector('[data-comment="c1"]')).not.toBe(null))
  expect(architectures.comments[0]?.anchor).toEqual({ kind: 'diagram', id: 'ctx' })

  click(container, '[data-action="send-comments"]')
  await waitFor(() => expect(architectures.messages).toEqual([{ body: '', send: 'unsent' }]))
  await waitFor(() => expect(container.querySelector('[data-sent-comments]')?.textContent).toContain('c1'))
})

test('the decisions tab shows every option weighed, and comments on a decision by id', async () => {
  const architectures = double()
  const { container } = await openReview(architectures)
  click(container, '[data-tab="decisions"]')
  await waitFor(() => expect(container.querySelector('[data-item="AD1"]')).not.toBe(null))
  expect(container.querySelector('[data-item="AD1"] [data-option="in-orders"]')?.getAttribute('data-chosen')).toBe('true')
  expect(container.querySelector('[data-item="AD1"] [data-option="tag-service"]')?.textContent).toContain('A new tagging service')
  click(container, '[data-item="AD1"] [data-action="comment"]')
  expect(container.querySelector('[data-target]')?.textContent).toBe('Decisions · AD1 · Where tags live')
  await saveComment(container, 'Why not reuse the labels service?')
  await waitFor(() => expect(architectures.comments[0]?.anchor).toEqual({ kind: 'item', section: 'decisions', id: 'AD1' }))
  // The count of open comments shows on the item.
  await waitFor(() => expect(container.querySelector('[data-item="AD1"] [data-action="comment"]')?.textContent).toBe('1'))
})

test('a thread’s location opens the tab that shows it', async () => {
  const architectures = double()
  architectures.review_ = addComment(
    emptyArchitectureReview(ID),
    { anchor: { kind: 'item', section: 'risks', id: 'R1' }, body: 'Trim whitespace too', author: { kind: 'human' } },
    '2026-12-01T10:00:00.000Z',
  )
  const { container } = await openReview(architectures)
  await waitFor(() => expect(container.querySelector('[data-comment="c1"]')).not.toBe(null))
  expect(container.querySelector('[data-comment="c1"] [data-action="reveal"]')?.textContent).toBe('Risks · R1')
  click(container, '[data-comment="c1"] [data-action="reveal"]')
  await waitFor(() => expect(container.querySelector('[data-item="R1"]')).not.toBe(null))
  expect(container.querySelector('[data-section="open_questions"]')?.textContent).toContain('Can staff rename a tag?')
})

test('the chat says how to attach an agent to the architecture', async () => {
  const { container } = await openReview(double())
  click(container, '[data-tab="chat"]')
  expect(container.querySelector('[data-presence="away"]')?.textContent).toContain(`vinta-ai-maestro review wait ${PATH}`)
})

test('approving with open comments asks first', async () => {
  const architectures = double()
  architectures.review_ = addComment(
    emptyArchitectureReview(ID),
    { anchor: { kind: 'architecture' }, body: 'one thing', author: { kind: 'human' } },
    '2026-12-01T10:00:00.000Z',
  )
  const { container } = await openReview(architectures)
  click(container, '[data-action="approve"]')
  expect(container.querySelector('[data-confirm-approve]')?.textContent).toContain('1 open, 1 unsent — approve anyway?')
  click(container, '[data-action="approve-confirm"]')
  await waitFor(() => expect(container.querySelector('[data-approved]')).not.toBe(null))
  expect(architectures.review_.status).toBe('approved')
})

test('an architecture with issues lists them by path, and says when its Markdown is stale', async () => {
  const issues = [{ path: '/build_order/0/component', message: 'no component "missing"' }]
  const { container } = await openReview(double(view({ valid: false, issues, fresh: false })))
  expect(container.querySelector('[data-markdown]')?.getAttribute('data-markdown')).toBe('stale')
  click(container, '[data-tab="issues"]')
  await waitFor(() => expect(container.querySelector('[data-issues]')?.textContent).toContain('/build_order/0/component'))
})
