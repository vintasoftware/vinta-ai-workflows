/**
 * The New feature page (§21) on screen.
 *
 * The authoring client is an in-memory double: the wire and the host are
 * covered against real routes in `tests/authoring.test.ts`, and what this file
 * asserts is the page — that starting a session sends the person's words and
 * choices, that a project without the skill is told how to install it instead
 * of being offered a session, and that a session's stall, its out-of-scope
 * writes, its spec and its controls each show as what they are.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import type { AuthoringIndex, AuthoringRecord, CreateSessionRequest } from '../../src/authoring/wire.ts'
import type { InterviewState } from '../../src/interview/wire.ts'
import { AuthoringList, AuthoringView } from '../src/Authoring.tsx'
import { AuthoringRefused, type AuthoringClient } from '../src/authoring-client.ts'
import type { InterviewClient } from '../src/interview-client.ts'

afterEach(() => {
  cleanup()
  location.hash = ''
  localStorage.clear()
})

const record = (overrides: Partial<AuthoringRecord> = {}): AuthoringRecord => ({
  version: 1,
  id: 'spec-20261129-abcdef',
  skill: 'create-spec',
  harness: 'claude-code',
  model: 'claude-opus-5-5',
  effort: null,
  permission: 'auto',
  status: 'awaiting_answers',
  vendor_session: 'v1',
  interview_dir: '.vinta-ai-workflows/interviews/spec-20261129-abcdef',
  prompt: 'Tag orders so ops can filter them.',
  inputs: {},
  artifacts: [],
  origin: null,
  round: 1,
  reason: null,
  claim_failures: 0,
  out_of_scope: [],
  created_at: '2026-11-29T10:00:00.000Z',
  updated_at: '2026-11-29T10:00:00.000Z',
  ...overrides,
})

const EMPTY_INTERVIEW: InterviewState = { rounds: [], latest: null, current: null }

function interviewDouble(): InterviewClient {
  return {
    state: async () => EMPTY_INTERVIEW,
    round: async () => {
      throw new Error('no rounds')
    },
    answers: async () => {
      throw new Error('no answers')
    },
    submit: async () => '',
    doc: async () => '',
    docUrl: () => '',
  }
}

interface Double extends AuthoringClient {
  readonly created: CreateSessionRequest[]
  readonly sent: string[]
  readonly calls: string[]
}

function double(options: { index?: Partial<AuthoringIndex>; session?: AuthoringRecord; artifact?: string } = {}): Double {
  const self: Double = {
    created: [],
    sent: [],
    calls: [],
    index: async () => ({
      sessions: options.session === undefined ? [] : [options.session],
      plansDir: 'ai-plans',
      skills: { 'create-spec': true, 'plan-feature': true },
      bootstrap: 'npx vinta-ai-workflows install',
      permission: 'auto',
      ...options.index,
    }),
    create: async (request) => {
      self.created.push(request)
      return record({ status: 'starting' })
    },
    detail: async () => ({ session: options.session ?? record(), transcript: [] }),
    artifact: async () => options.artifact ?? '',
    message: async (_id, text) => {
      self.sent.push(text)
    },
    stop: async () => {
      self.calls.push('stop')
      return record({ status: 'interrupted' })
    },
    discard: async () => {
      self.calls.push('discard')
      return record({ status: 'cancelled' })
    },
    retry: async () => {
      self.calls.push('retry')
    },
    interview: () => interviewDouble(),
  }
  return self
}

test('starts a spec session with the prompt and the chosen harness, model and effort', async () => {
  const client = double()
  const page = render(<AuthoringList authoring={client} />)
  const start = page.container.querySelector('[data-action="start-session"]') as HTMLButtonElement
  expect(start.disabled).toBe(true)

  fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, {
    target: { value: 'Tag orders so ops can filter them.' },
  })
  fireEvent.change(page.container.querySelector('[data-field="harness"]') as Element, { target: { value: 'codex' } })
  fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'gpt-6.1-terra' } })
  fireEvent.change(page.container.querySelector('[data-field="effort"]') as Element, { target: { value: 'high' } })
  await waitFor(() => expect(start.disabled).toBe(false))
  fireEvent.click(start)

  await waitFor(() => expect(location.hash).toBe('#/authoring/spec-20261129-abcdef'))
  expect(client.created).toEqual([
    {
      skill: 'create-spec',
      harness: 'codex',
      model: 'gpt-6.1-terra',
      effort: 'high',
      prompt: 'Tag orders so ops can filter them.',
    },
  ])
  expect(JSON.parse(localStorage.getItem('vinta-ai-maestro.authoring.choice') ?? '{}')).toEqual({
    harness: 'codex',
    model: 'gpt-6.1-terra',
    effort: 'high',
  })
})

test('a project without the skill is told how to install it, and cannot start', async () => {
  const client = double({ index: { skills: { 'create-spec': false, 'plan-feature': false } } })
  const page = render(<AuthoringList authoring={client} />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="skill-missing"]')).not.toBeNull())
  expect(page.container.textContent).toContain('npx vinta-ai-workflows install')
  fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, { target: { value: 'x' } })
  fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'm' } })
  expect((page.container.querySelector('[data-action="start-session"]') as HTMLButtonElement).disabled).toBe(true)
})

test('lists sessions with their status', async () => {
  const page = render(<AuthoringList authoring={double({ session: record({ status: 'stalled' }) })} />)
  await waitFor(() => expect(page.container.querySelector('[data-session="spec-20261129-abcdef"]')).not.toBeNull())
  expect(page.container.querySelector('[data-session-status="stalled"]')).not.toBeNull()
  expect(page.container.textContent).toContain('Tag orders so ops can filter them.')
})

test('a stalled session says why, lists out-of-scope writes, and offers Retry', async () => {
  const client = double({
    session: record({ status: 'stalled', reason: 'question_tool', out_of_scope: ['src/orders.py'] }),
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="reason"]')).not.toBeNull())
  expect(page.container.textContent).toContain('asked a question in its terminal')
  expect(page.container.querySelector('[data-authoring="out-of-scope"]')?.textContent).toContain('src/orders.py')
  expect(page.container.querySelector('[data-action="stop"]')).toBeNull()
  fireEvent.click(page.container.querySelector('[data-action="retry"]') as Element)
  await waitFor(() => expect(client.calls).toEqual(['retry']))
})

test('a working session can be stopped and messaged', async () => {
  const client = double({ session: record({ status: 'working', round: null }) })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="stop"]')).not.toBeNull())
  fireEvent.change(page.container.querySelector('[data-field="message"]') as Element, {
    target: { value: 'Ops also need bulk tagging.' },
  })
  fireEvent.click(page.container.querySelector('[data-action="send"]') as Element)
  await waitFor(() => expect(client.sent).toEqual(['Ops also need bulk tagging.']))
  fireEvent.click(page.container.querySelector('[data-action="stop"]') as Element)
  await waitFor(() => expect(client.calls).toEqual(['stop']))
})

test('a done session renders its spec and closes the message box', async () => {
  const client = double({
    session: record({ status: 'done', round: null, artifacts: ['ai-plans/tags-spec.md'] }),
    artifact: '# Order tags\n\nOps tag orders.',
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring-spec] h1')?.textContent).toBe('Order tags'))
  expect((page.container.querySelector('[data-field="message"]') as HTMLTextAreaElement).disabled).toBe(true)
  expect(page.container.querySelector('[data-action="discard"]')).toBeNull()
})

test('an unknown session says so', async () => {
  const client = double()
  const missing: AuthoringClient = {
    ...client,
    detail: async () => {
      throw new AuthoringRefused('unknown_session')
    },
  }
  const page = render(<AuthoringView authoring={missing} sessionId="spec-20261129-000000" />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="unknown"]')).not.toBeNull())
})
