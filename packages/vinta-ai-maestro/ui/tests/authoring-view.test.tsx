/**
 * The New feature page (§21) on screen.
 *
 * The authoring client is an in-memory double: the wire and the host are
 * covered against real routes in `tests/authoring.test.ts`, and what this file
 * asserts is the page — that starting a session sends the person's words and
 * choices, that a project without the skill is told how to install it instead
 * of being offered a session, and that a session's stall, its out-of-scope
 * writes, its spec and its controls each show as what they are — and that a
 * finished spec offers Generate plan, a plan session hands over to its review,
 * and the review page's chat shows a hosted reviewer and can start one.
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { PrototypeView } from '../../src/authoring/prototype-wire.ts'
import type { ShareView } from '../../src/authoring/share-wire.ts'
import type { AuthoringIndex, AuthoringRecord, CreateSessionRequest, InstallRequest } from '../../src/authoring/wire.ts'
import { InterviewRoundSchema } from '../../src/interview/document.ts'
import type { InterviewState } from '../../src/interview/wire.ts'
import type { PresenceResponse } from '../../src/daemon/schemas.ts'
import type { HostReviewRequest } from '../../src/authoring/wire.ts'
import { AuthoringList, AuthoringView, withViewerLinks, withViewerTheme } from '../src/Authoring.tsx'
import { THEME_STORAGE_KEY, ThemeProvider } from '../src/theme.tsx'
import { ReviewChat } from '../src/ReviewChat.tsx'
import { AuthoringRefused, type AuthoringClient } from '../src/authoring-client.ts'
import type { InterviewClient } from '../src/interview-client.ts'

// Radix's checkbox measures itself with ResizeObserver when it sits in a form,
// and jsdom has none.
globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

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
  review: null,
  prototype: null,
  approved_at: null,
  delivered: 0,
  round: 1,
  reason: null,
  claim_failures: 0,
  out_of_scope: [],
  created_at: '2026-11-29T10:00:00.000Z',
  updated_at: '2026-11-29T10:00:00.000Z',
  ...overrides,
})

const EMPTY_INTERVIEW: InterviewState = { rounds: [], latest: null, current: null }

/** One round waiting for answers, the shape `create-spec` writes. */
const OPEN_ROUND = InterviewRoundSchema.parse({
  schema_version: 1,
  round: 1,
  interview: { slug: 'order-tags', title: 'Order tags — spec interview', skill: 'create-spec' },
  groups: [
    {
      id: 'A',
      title: 'Problem',
      decisions: [
        {
          id: 'A1',
          title: 'Who is the primary user of order tags?',
          short: 'Primary user',
          input: { type: 'single', options: [{ value: 'ops', label: 'Internal ops staff' }] },
        },
      ],
    },
  ],
})

function interviewDouble(open = false): InterviewClient {
  return {
    state: async () =>
      open
        ? {
            rounds: [{ round: 1, title: OPEN_ROUND.interview.title, kind: null, answered: false, error: null }],
            latest: 1,
            current: 1,
          }
        : EMPTY_INTERVIEW,
    round: async () => {
      if (open) return OPEN_ROUND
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
  readonly hosted: HostReviewRequest[]
  readonly sent: string[]
  readonly calls: string[]
  readonly installs: InstallRequest[]
}

/** Once the double has installed, the index finds the bootstrap skill, as the daemon's would. */
function withInstall(installed: boolean, index: AuthoringIndex): AuthoringIndex {
  return installed ? { ...index, setup: { ...index.setup, skill: '.claude/skills/vinta-bootstrap-ai-tools/SKILL.md' } } : index
}

function double(
  options: {
    index?: Partial<AuthoringIndex>
    session?: AuthoringRecord | (() => AuthoringRecord)
    artifact?: string
    roundOpen?: boolean
    prototype?: PrototypeView | (() => PrototypeView)
    /** §24: the stage's share as each request answers it. Absent: the session shares nothing. */
    share?: (request: string, body?: unknown) => ShareView
  } = {},
): Double {
  const current = (): AuthoringRecord | undefined =>
    typeof options.session === 'function' ? options.session() : options.session
  let installed = false
  const self: Double = {
    created: [],
    hosted: [],
    sent: [],
    calls: [],
    installs: [],
    install: async (request) => {
      self.installs.push(request)
      if (request.apply) installed = true
      return { ok: true, applied: request.apply, output: `[${request.tool}] ${request.apply ? 'copied' : 'would copy'} vinta-bootstrap-ai-tools` }
    },
    index: async () => withInstall(installed, {
      sessions: current() === undefined ? [] : [current() as AuthoringRecord],
      plansDir: 'ai-plans',
      skills: { 'create-spec': true, 'plan-architecture': false, 'plan-feature': true, 'build-prototype': false },
      bootstrap: 'npx vinta-ai-workflows install',
      setup: { skill: null, install: 'npx vinta-ai-workflows install', installer: false, scope: ['AGENTS.md', 'ai-tools', 'ai-plans'] },
      permission: 'auto',
      prototyping: { enabled: false, missing: 'prototype_lab_missing', prototypesDir: 'prototypes' },
      ...options.index,
    }),
    create: async (request) => {
      self.created.push(request)
      return record({ status: 'starting', ...(request.skill === 'plan-feature' ? { id: 'plan-20261129-abcdef' } : {}) })
    },
    hostReview: async (request) => {
      self.hosted.push(request)
      return record({ id: 'plan-20261129-abcdef', skill: 'plan-feature', status: 'starting' })
    },
    detail: async () => ({ session: current() ?? record(), transcript: [] }),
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
    interview: () => interviewDouble(options.roundOpen ?? false),
    prototype: async () => {
      const view = typeof options.prototype === 'function' ? options.prototype() : options.prototype
      if (view === undefined) throw new Error('no prototype')
      return view
    },
    approvePrototype: async () => {
      self.calls.push('approve-prototype')
    },
    startPrototypeServer: async () => {
      self.calls.push('start-prototype-server')
      return 'http://127.0.0.1:6007'
    },
    share: async () => shared('view'),
    shareBranch: async (_id, request) => shared('branch', request),
    shareCommit: async (_id, request) => shared('commit', request),
    sharePush: async () => shared('push'),
    sharePullRequest: async (_id, request) => shared('pull-request', request),
  }
  function shared(request: string, body?: unknown): ShareView {
    if (request !== 'view') self.calls.push(`share-${request}:${JSON.stringify(body ?? null)}`)
    if (options.share === undefined) throw new AuthoringRefused('unknown_session')
    return options.share(request, body)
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
  const client = double({ index: { skills: { 'create-spec': false, 'plan-architecture': false, 'plan-feature': false, 'build-prototype': false } } })
  const page = render(<AuthoringList authoring={client} />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="skill-missing"]')).not.toBeNull())
  expect(page.container.textContent).toContain('npx vinta-ai-workflows install')
  fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, { target: { value: 'x' } })
  fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'm' } })
  expect((page.container.querySelector('[data-action="start-session"]') as HTMLButtonElement).disabled).toBe(true)
})

test('a project with the bootstrap skills is offered a hosted setup, which shows its write scope first (§21.6)', async () => {
  const none = { 'create-spec': false, 'plan-architecture': false, 'plan-feature': false, 'build-prototype': false }
  const setup = {
    skill: '.claude/skills/vinta-bootstrap-ai-tools/SKILL.md',
    install: 'npx vinta-ai-workflows install',
    installer: false,
    scope: ['AGENTS.md', '.vinta-ai-workflows.yaml', 'ai-tools'],
  }
  const client = double({ index: { skills: none, setup } })
  const page = render(<AuthoringList authoring={client} />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="setup"]')).not.toBeNull())
  expect(page.container.querySelector('[data-authoring="skill-missing"]')).toBeNull()
  const scope = [...page.container.querySelectorAll('[data-authoring="setup-scope"] li')].map((item) => item.textContent)
  expect(scope).toEqual(setup.scope)

  fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
  fireEvent.click(page.container.querySelector('[data-action="start-setup"]') as Element)
  await waitFor(() => expect(client.created).toHaveLength(1))
  expect(client.created[0]).toMatchObject({ skill: 'vinta-bootstrap-ai-tools', model: 'opus', prompt: '' })
})

test('a ui that carries the CLI installs the bootstrap skills from the page, showing what it writes first (§21.6)', async () => {
  const none = { 'create-spec': false, 'plan-architecture': false, 'plan-feature': false, 'build-prototype': false }
  const setup = { skill: null, install: 'npx vinta-ai-workflows install', installer: true, scope: ['AGENTS.md', 'ai-tools'] }
  const client = double({ index: { skills: none, setup } })
  const page = render(<AuthoringList authoring={client} />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="install"]')).not.toBeNull())
  expect(page.container.querySelector('[data-authoring="skill-missing"]')).toBeNull()
  expect(page.container.querySelector('[data-action="confirm-install"]')).toBeNull()

  fireEvent.change(page.container.querySelector('[data-field="install-tool"]') as Element, { target: { value: 'codex' } })
  fireEvent.click(page.container.querySelector('[data-action="plan-install"]') as Element)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="install-plan"]')?.textContent).toContain('would copy'))
  expect(client.installs).toEqual([{ tool: 'codex', apply: false }])

  fireEvent.click(page.container.querySelector('[data-action="confirm-install"]') as Element)
  await waitFor(() => expect(page.container.querySelector('[data-authoring="setup"]')).not.toBeNull())
  expect(client.installs).toEqual([{ tool: 'codex', apply: false }, { tool: 'codex', apply: true }])
  expect(page.container.querySelector('[data-authoring="install"]')).toBeNull()
})

test('lists sessions with their status', async () => {
  const page = render(<AuthoringList authoring={double({ session: record({ status: 'stalled' }) })} />)
  await waitFor(() => expect(page.container.querySelector('[data-session="spec-20261129-abcdef"]')).not.toBeNull())
  expect(page.container.querySelector('[data-session-status="stalled"]')).not.toBeNull()
  expect(page.container.textContent).toContain('Tag orders so ops can filter them.')
})

test('an open round gets the page’s width, and the transcript moves under it', async () => {
  const client = double({ session: record({ status: 'awaiting_answers', round: 1 }), roundOpen: true })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-decision="A1"]')).not.toBeNull())
  const layout = page.container.querySelector('[data-authoring-layout]')
  expect(layout?.getAttribute('data-authoring-layout')).toBe('stacked')
  expect(layout?.className).not.toContain('grid-cols')
})

test('with no round open, the interview and the transcript sit side by side', async () => {
  const client = double({ session: record({ status: 'working', round: null }) })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring-layout]')).not.toBeNull())
  expect(page.container.querySelector('[data-authoring-layout]')?.getAttribute('data-authoring-layout')).toBe('split')
})

/** A window as wide as `xl`, where the session's columns sit side by side. jsdom has no `matchMedia`. */
function wideWindow(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 80rem)',
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

test('side by side, the agent’s column sticks and fills what the window leaves below it, growing as the page scrolls', async () => {
  wideWindow()
  try {
    const client = double({ session: record({ status: 'working', round: null }) })
    const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
    await waitFor(() => expect(page.container.querySelector('[data-authoring-chat]')).not.toBeNull())
    const chat = page.container.querySelector<HTMLElement>('[data-authoring-chat]')
    if (chat === null) throw new Error('no chat column')
    expect(chat.getAttribute('data-authoring-chat')).toBe('sticky')
    expect(chat.className).toContain('sticky')
    expect(chat.className).toContain('self-start')
    // The transcript fills the column, so its rows scroll inside it with the composer seated under them.
    expect(chat.querySelector('[data-authoring-transcript] [data-bounded]')).not.toBeNull()

    // Under the session header, the column is shorter: it ends 20px above the window's bottom.
    let top = 300
    chat.getBoundingClientRect = () => ({ top }) as DOMRect
    window.dispatchEvent(new Event('resize'))
    expect(chat.style.height).toBe(`${window.innerHeight - 300 - 20}px`)
    // Scrolled down, its top edge rises and it grows with it.
    top = 120
    window.dispatchEvent(new Event('scroll'))
    expect(chat.style.height).toBe(`${window.innerHeight - 120 - 20}px`)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('with a round open the agent’s column is back in the flow, at its own height', async () => {
  wideWindow()
  try {
    const client = double({ session: record({ status: 'awaiting_answers', round: 1 }), roundOpen: true })
    const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
    await waitFor(() => expect(page.container.querySelector('[data-decision="A1"]')).not.toBeNull())
    const chat = page.container.querySelector<HTMLElement>('[data-authoring-chat]')
    expect(chat?.getAttribute('data-authoring-chat')).toBe('flow')
    expect(chat?.style.height).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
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

test('a done spec offers Generate plan, started from the spec session’s harness and model', async () => {
  const client = double({
    session: record({ status: 'done', round: null, effort: 'high', artifacts: ['ai-plans/tags-spec.md'] }),
    artifact: '# Order tags',
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  fireEvent.click(page.container.querySelector('[data-action="generate-plan"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate]') as HTMLElement
  expect((form.querySelector('[data-field="model"]') as HTMLInputElement).value).toBe('claude-opus-5-5')
  fireEvent.change(form.querySelector('[data-field="notes"]') as Element, { target: { value: 'Behind a flag.' } })
  fireEvent.click(form.querySelector('[data-action="start-plan"]') as Element)
  await waitFor(() => expect(location.hash).toBe('#/authoring/plan-20261129-abcdef'))
  expect(client.created).toEqual([
    {
      skill: 'plan-feature',
      harness: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'high',
      prompt: 'Behind a flag.',
      spec: 'ai-plans/tags-spec.md',
      origin: 'spec-20261129-abcdef',
    },
  ])
})

test('a plan session hands over to its review page when the plan is written, and only then', async () => {
  let status: AuthoringRecord['status'] = 'working'
  const plan = (): AuthoringRecord =>
    record({
      id: 'plan-20261129-abcdef',
      skill: 'plan-feature',
      prompt: '',
      inputs: { spec: 'ai-plans/tags-spec.md' },
      status,
      round: null,
      review: status === 'awaiting_review' ? 'ai-plans/2026-11-29-tags.workflow.json' : null,
    })
  const client = double({ session: plan })
  const page = render(<AuthoringView authoring={client} sessionId="plan-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="stop"]')).not.toBeNull())
  expect(page.container.textContent).toContain('Plan for tags-spec.md')

  status = 'awaiting_review'
  fireEvent.click(page.container.querySelector('[data-action="stop"]') as Element)
  await waitFor(() => expect(location.hash).toBe('#/plans/2026-11-29-tags'))
  cleanup()

  // Coming back to a session already in review shows the link and stays put.
  location.hash = '#/authoring/plan-20261129-abcdef'
  const again = render(<AuthoringView authoring={client} sessionId="plan-20261129-abcdef" />)
  await waitFor(() => expect(again.container.querySelector('[data-action="open-review"]')).not.toBeNull())
  expect(location.hash).toBe('#/authoring/plan-20261129-abcdef')
})

function chat(presence: PresenceResponse, onHost?: (choice: unknown) => Promise<string | null>) {
  return render(
    <ReviewChat
      review={null}
      presence={presence}
      documentPath="ai-plans/2026-11-29-tags.workflow.json"
      onSend={async () => true}
      onReveal={() => {}}
      {...(onHost === undefined ? {} : { onHost })}
      error={null}
    />,
  )
}

test('the review chat names a hosted reviewer and links its session', () => {
  const page = chat({ state: 'hosted', session: 'plan-20261129-abcdef', status: 'working' })
  const note = page.container.querySelector('[data-presence="hosted"]') as HTMLElement
  expect(note.querySelector('a')?.getAttribute('href')).toBe('#/authoring/plan-20261129-abcdef')
  expect(note.textContent).toContain('is working on your last message')
})

test('an unattended review offers Host an agent here beside the command', async () => {
  const hosted: unknown[] = []
  const page = chat({ state: 'away', lastSeenAt: null }, async (choice) => {
    hosted.push(choice)
    return hosted.length === 1 ? 'A maestro session already answers this review.' : null
  })
  expect(page.container.textContent).toContain('vinta-ai-maestro review wait ai-plans/2026-11-29-tags.workflow.json')
  fireEvent.click(page.container.querySelector('[data-action="host-agent"]') as Element)
  const form = page.container.querySelector('[data-host-agent]') as HTMLElement
  const start = form.querySelector('[data-action="start-host"]') as HTMLButtonElement
  expect(start.disabled).toBe(true)
  fireEvent.change(form.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
  fireEvent.click(start)
  await waitFor(() => expect(form.textContent).toContain('already answers this review'))
  fireEvent.click(start)
  await waitFor(() => expect(page.container.querySelector('[data-host-agent]')).toBeNull())
  expect(hosted).toEqual([
    { harness: 'claude-code', model: 'opus', effort: null },
    { harness: 'claude-code', model: 'opus', effort: null },
  ])
})

// §22: Build prototype, and a prototype session's panel.

const doneSpec = () => record({ status: 'done', round: null, artifacts: ['ai-plans/tags-spec.md'] })

test('a done spec offers Build prototype only in a project set up for it, and says what is missing', async () => {
  const ready = double({
    session: doneSpec(),
    artifact: '# Order tags',
    index: { prototyping: { enabled: true, missing: null, prototypesDir: 'prototypes' } },
  })
  const page = render(<AuthoringView authoring={ready} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="build-prototype"]')).not.toBeNull())
  fireEvent.click(page.container.querySelector('[data-action="build-prototype"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate="prototype"]') as HTMLElement
  fireEvent.change(form.querySelector('[data-field="notes"]') as Element, { target: { value: 'Phone first.' } })
  fireEvent.click(form.querySelector('[data-action="start-prototype"]') as Element)
  await waitFor(() => expect(ready.created).toHaveLength(1))
  expect(ready.created[0]).toMatchObject({
    skill: 'build-prototype',
    prompt: 'Phone first.',
    spec: 'ai-plans/tags-spec.md',
    origin: 'spec-20261129-abcdef',
  })
  cleanup()

  const halfway = double({
    session: doneSpec(),
    artifact: '# Order tags',
    index: { prototyping: { enabled: true, missing: 'prototype_tab_missing', prototypesDir: 'prototypes' } },
  })
  const second = render(<AuthoringView authoring={halfway} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(second.container.querySelector('[data-authoring="prototype-setup"]')).not.toBeNull())
  expect(second.container.querySelector('[data-authoring="prototype-setup"]')?.textContent).toContain('vinta-ai-maestro-tab')
  expect(second.container.querySelector('[data-action="build-prototype"]')).toBeNull()
  cleanup()

  // A project that did not opt in hears nothing of it, set up or not.
  for (const missing of ['prototype_lab_missing', null] as const) {
    const off = double({
      session: doneSpec(),
      artifact: '# Order tags',
      index: { prototyping: { enabled: false, missing, prototypesDir: 'prototypes' } },
    })
    const none = render(<AuthoringView authoring={off} sessionId="spec-20261129-abcdef" />)
    await waitFor(() => expect(none.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
    expect(none.container.querySelector('[data-authoring="prototype-setup"]')).toBeNull()
    expect(none.container.querySelector('[data-action="build-prototype"]')).toBeNull()
    cleanup()
  }
})

// §22.7: an approved prototype is the plan's second input.

const approvedPrototype = () =>
  record({
    id: 'proto-20261130-abcdef',
    skill: 'build-prototype',
    status: 'done',
    prompt: '',
    round: null,
    origin: 'spec-20261129-abcdef',
    inputs: { spec: 'ai-plans/tags-spec.md' },
    prototype: 'prototypes/order-tags',
    approved_at: '2026-11-30T01:00:00.000Z',
    artifacts: ['prototypes/order-tags/prototype.md'],
  })

test('Generate plan on a spec with an approved prototype takes it, ticked by default', async () => {
  const ticked = double({
    session: doneSpec(),
    artifact: '# Order tags',
    index: { sessions: [doneSpec(), approvedPrototype()] },
  })
  const page = render(<AuthoringView authoring={ticked} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  fireEvent.click(page.container.querySelector('[data-action="generate-plan"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate="plan"]') as HTMLElement
  await waitFor(() => expect(form.querySelector('[data-field="prototype"]')).not.toBeNull())
  expect(form.textContent).toContain('prototypes/order-tags')
  fireEvent.change(form.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
  fireEvent.click(form.querySelector('[data-action="start-plan"]') as Element)
  await waitFor(() => expect(ticked.created).toHaveLength(1))
  expect(ticked.created[0]).toMatchObject({
    skill: 'plan-feature',
    spec: 'ai-plans/tags-spec.md',
    prototype: 'prototypes/order-tags',
    origin: 'spec-20261129-abcdef',
  })
  cleanup()

  const unticked = double({
    session: doneSpec(),
    artifact: '# Order tags',
    index: { sessions: [doneSpec(), approvedPrototype()] },
  })
  const second = render(<AuthoringView authoring={unticked} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(second.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  fireEvent.click(second.container.querySelector('[data-action="generate-plan"]') as Element)
  const plain = second.container.querySelector('[data-authoring-generate="plan"]') as HTMLElement
  await waitFor(() => expect(plain.querySelector('[data-field="prototype"]')).not.toBeNull())
  fireEvent.click(plain.querySelector('[data-field="prototype"]') as Element)
  fireEvent.change(plain.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
  fireEvent.click(plain.querySelector('[data-action="start-plan"]') as Element)
  await waitFor(() => expect(unticked.created).toHaveLength(1))
  expect(unticked.created[0]).not.toHaveProperty('prototype')
  cleanup()

  // A prototype not yet approved is not offered.
  const pending = double({
    session: doneSpec(),
    artifact: '# Order tags',
    index: { sessions: [doneSpec(), { ...approvedPrototype(), status: 'awaiting_feedback', approved_at: null }] },
  })
  const third = render(<AuthoringView authoring={pending} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(third.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  fireEvent.click(third.container.querySelector('[data-action="generate-plan"]') as Element)
  expect(third.container.querySelector('[data-field="prototype"]')).toBeNull()
})

test('an approved prototype session offers Generate plan from itself', async () => {
  const done = double({ session: approvedPrototype(), prototype: { ...feedback(), status: 'done', approved_at: '2026-11-30T01:00:00.000Z', server: null } })
  const page = render(<AuthoringView authoring={done} sessionId="proto-20261130-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  expect(page.container.querySelector('[data-action="build-prototype"]')).toBeNull()
  fireEvent.click(page.container.querySelector('[data-action="generate-plan"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate="plan"]') as HTMLElement
  fireEvent.change(form.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
  fireEvent.click(form.querySelector('[data-action="start-plan"]') as Element)
  await waitFor(() => expect(done.created).toHaveLength(1))
  expect(done.created[0]).toMatchObject({
    skill: 'plan-feature',
    spec: 'ai-plans/tags-spec.md',
    prototype: 'prototypes/order-tags',
    origin: 'proto-20261130-abcdef',
  })
})

const prototypeSession = (overrides: Partial<AuthoringRecord> = {}) =>
  record({
    id: 'proto-20261130-abcdef',
    skill: 'build-prototype',
    status: 'awaiting_feedback',
    prompt: '',
    round: null,
    inputs: { spec: 'ai-plans/tags-spec.md' },
    prototype: 'prototypes/order-tags',
    artifacts: ['prototypes/order-tags/prototype.md'],
    ...overrides,
  })

const feedback = (overrides: Partial<PrototypeView> = {}): PrototypeView => ({
  session: 'proto-20261130-abcdef',
  status: 'awaiting_feedback',
  prototype: 'prototypes/order-tags',
  slug: 'order-tags',
  approved_at: null,
  server: { url: 'http://127.0.0.1:6007', entry: 'http://127.0.0.1:6007/#/p/order-tags' },
  chat: [
    { id: 'm-1', from: 'agent', text: 'Built the **list**.', references: [], problems: [], at: '2026-11-30T00:00:00.000Z' },
    {
      id: 'm-2',
      from: 'person',
      text: 'Move the filter up',
      references: [
        { type: 'component', screen: 'list', variant: 'default', selector: 'tag-filter', anchor: 'tag-filter', component: 'Button', source: null, name: null },
        { type: 'frame', viewport: 'mobile', width: 390, height: 844, zoom: 'fit', canvas: false },
      ],
      problems: [],
      at: '2026-11-30T00:00:01.000Z',
    },
  ],
  queued: 1,
  ...overrides,
})

test('a prototype session opens the prototype, shows the conversation and approves', async () => {
  const client = double({ session: prototypeSession(), prototype: feedback() })
  const page = render(<AuthoringView authoring={client} sessionId="proto-20261130-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-authoring-prototype]')).not.toBeNull())
  expect(page.container.querySelector('h1, [data-view="authoring-session"]')?.textContent).toContain('Prototype of tags-spec.md')
  const open = page.container.querySelector('[data-action="open-prototype"]') as HTMLAnchorElement
  // No theme chosen: the viewer is told to follow the system, as this page does.
  expect(open.href).toBe('http://127.0.0.1:6007/?theme=system#/p/order-tags')
  expect(open.target).toBe('_blank')
  const entries = [...page.container.querySelectorAll('[data-field="prototype-chat"] > li')]
  expect(entries.map((entry) => entry.getAttribute('data-from'))).toEqual(['agent', 'person'])
  expect(entries[0]?.querySelector('strong')?.textContent).toBe('list')
  expect([...(entries[1]?.querySelectorAll('[data-reference]') ?? [])].map((chip) => chip.textContent)).toEqual([
    '#tag-filter',
    'mobile 390×844',
  ])
  expect(page.container.querySelector('[data-field="queued"]')?.textContent).toContain('1 message waiting')

  const confirm = window.confirm
  window.confirm = () => true
  try {
    fireEvent.click(page.container.querySelector('[data-action="approve-prototype"]') as Element)
    await waitFor(() => expect(client.calls).toContain('approve-prototype'))
  } finally {
    window.confirm = confirm
  }
})

test('a prototype session without its server offers to start it', async () => {
  const client = double({ session: prototypeSession(), prototype: feedback({ server: null }) })
  const page = render(<AuthoringView authoring={client} sessionId="proto-20261130-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="start-prototype-server"]')).not.toBeNull())
  expect(page.container.querySelector('[data-action="open-prototype"]')).toBeNull()
  fireEvent.click(page.container.querySelector('[data-action="start-prototype-server"]') as Element)
  await waitFor(() => expect(client.calls).toContain('start-prototype-server'))
})

test('the viewer is opened in the operator’s theme', async () => {
  localStorage.setItem(THEME_STORAGE_KEY, 'dark')
  try {
    const client = double({ session: prototypeSession(), prototype: feedback() })
    const page = render(
      <ThemeProvider>
        <AuthoringView authoring={client} sessionId="proto-20261130-abcdef" />
      </ThemeProvider>,
    )
    await waitFor(() => expect(page.container.querySelector('[data-action="open-prototype"]')).not.toBeNull())
    const open = page.container.querySelector('[data-action="open-prototype"]') as HTMLAnchorElement
    expect(open.href).toBe('http://127.0.0.1:6007/?theme=dark#/p/order-tags')
  } finally {
    localStorage.removeItem(THEME_STORAGE_KEY)
  }
})

test('a viewer address takes the theme in its query and keeps its route', () => {
  expect(withViewerTheme('http://localhost:6007/#/p/billing/refunds/list?component=a%2Fb', 'light')).toBe(
    'http://localhost:6007/?theme=light#/p/billing/refunds/list?component=a%2Fb',
  )
  expect(withViewerTheme('http://localhost:6007/?theme=light#/p/x', 'dark')).toBe('http://localhost:6007/?theme=dark#/p/x')
})

test('the agent’s prototype: links open the running viewer at what they name', () => {
  const server = { url: 'http://localhost:6007', entry: 'http://localhost:6007/#/p/order-tags' }
  const text = 'See [the filter](prototype:?screen=list&component=order-card/Button~1&viewport=mobile), [empty](prototype:?screen=list&variant=empty) and [the question](prototype:?note=q1).'
  expect(withViewerLinks(text, { server, slug: 'billing/refunds' })).toBe(
    'See [the filter](http://localhost:6007/#/p/billing/refunds/list?component=order-card%2FButton~1), [empty](http://localhost:6007/#/p/billing/refunds/list/empty) and **the question**.',
  )
  expect(withViewerLinks(text, { server: null, slug: 'order-tags' })).toBe('See **the filter**, **empty** and **the question**.')
  expect(withViewerLinks('[empty](prototype:?screen=list&variant=empty)', { server, slug: 'order-tags' }, 'dark')).toBe(
    '[empty](http://localhost:6007/?theme=dark#/p/order-tags/list/empty)',
  )
})

const ARCH = 'ai-plans/2026-11-29-tags/2026-11-29-tags.architecture.json'
const withArchitectureSkill = {
  skills: { 'create-spec': true, 'plan-architecture': true, 'plan-feature': true, 'build-prototype': false },
}

test('a done spec offers Plan architecture where the project has the skill', async () => {
  const without = double({ session: record({ status: 'done', round: null, artifacts: ['ai-plans/tags-spec.md'] }) })
  const plain = render(<AuthoringView authoring={without} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(plain.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  expect(plain.container.querySelector('[data-action="plan-architecture"]')).toBeNull()
  cleanup()

  const client = double({
    session: record({ status: 'done', round: null, artifacts: ['ai-plans/tags-spec.md'] }),
    index: withArchitectureSkill,
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="plan-architecture"]')).not.toBeNull())
  fireEvent.click(page.container.querySelector('[data-action="plan-architecture"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate="architecture"]') as HTMLElement
  fireEvent.click(form.querySelector('[data-action="start-architecture"]') as Element)
  await waitFor(() => expect(client.created).toHaveLength(1))
  expect(client.created[0]).toMatchObject({ skill: 'plan-architecture', spec: 'ai-plans/tags-spec.md', origin: 'spec-20261129-abcdef' })
})

test('an architecture session hands over to the architecture’s review page', async () => {
  let status: AuthoringRecord['status'] = 'working'
  const architecture = (): AuthoringRecord =>
    record({
      id: 'arch-20261129-abcdef',
      skill: 'plan-architecture',
      prompt: '',
      inputs: { spec: 'ai-plans/tags-spec.md' },
      status,
      round: null,
      review: status === 'awaiting_review' ? ARCH : null,
    })
  const client = double({ session: architecture })
  const page = render(<AuthoringView authoring={client} sessionId="arch-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="stop"]')).not.toBeNull())
  expect(page.container.textContent).toContain('Architecture for tags-spec.md')
  status = 'awaiting_review'
  fireEvent.click(page.container.querySelector('[data-action="stop"]') as Element)
  await waitFor(() => expect(location.hash).toBe('#/architectures/2026-11-29-tags'))
})

test('an approved architecture offers Generate plan, carrying the architecture and the prototype', async () => {
  const client = double({
    session: record({
      id: 'arch-20261129-abcdef',
      skill: 'plan-architecture',
      prompt: '',
      status: 'done',
      round: null,
      inputs: { spec: 'ai-plans/tags-spec.md', prototype: 'prototypes/order-tags' },
      review: ARCH,
      artifacts: [ARCH],
    }),
    index: withArchitectureSkill,
  })
  const page = render(<AuthoringView authoring={client} sessionId="arch-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="generate-plan"]')).not.toBeNull())
  expect(page.container.querySelector('[data-action="plan-architecture"]')).toBeNull()
  fireEvent.click(page.container.querySelector('[data-action="generate-plan"]') as Element)
  const form = page.container.querySelector('[data-authoring-generate="plan"]') as HTMLElement
  expect((form.querySelector('[data-field="architecture"]') as HTMLElement).getAttribute('data-state')).toBe('checked')
  fireEvent.click(form.querySelector('[data-action="start-plan"]') as Element)
  await waitFor(() => expect(client.created).toHaveLength(1))
  expect(client.created[0]).toMatchObject({
    skill: 'plan-feature',
    spec: 'ai-plans/tags-spec.md',
    prototype: 'prototypes/order-tags',
    architecture: ARCH,
    origin: 'arch-20261129-abcdef',
  })
})

// ---------------------------------------------------------------------------
// §24: share a stage through git
// ---------------------------------------------------------------------------

const SPEC_PATH = 'ai-plans/2026-11-29-order-tags/2026-11-29-ORDER_TAGS_SPEC.md'

const shareView = (overrides: Partial<ShareView> = {}): ShareView => ({
  stage: 'spec',
  paths: [SPEC_PATH],
  repo: true,
  remote: 'origin',
  gh: true,
  install: 'Install the GitHub CLI from https://cli.github.com',
  parent: null,
  suggested: {
    branch: 'spec/2026-11-29-order-tags',
    base: 'main',
    message: 'chore(ai-plans): spec for order-tags',
    title: 'Spec for order-tags',
  },
  share: null,
  last_error: null,
  ...overrides,
})

const sharedAs = (state: Partial<NonNullable<ShareView['share']>>): NonNullable<ShareView['share']> => ({
  branch: 'spec/2026-11-29-order-tags',
  base: 'main',
  tip: '0123456789abcdef',
  commits: 0,
  pending: true,
  pushed: false,
  pr: null,
  compare: null,
  ...state,
})

const sharedSpec = () =>
  record({ status: 'done', round: null, artifacts: [SPEC_PATH] })

test('a session with nothing to share shows no share panel', async () => {
  const page = render(<AuthoringView authoring={double({ session: sharedSpec() })} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-view="authoring-session"]')).not.toBeNull())
  expect(page.container.querySelector('[data-share]')).toBeNull()
})

test('a finished spec walks branch, commit, push and pull request, one click each', async () => {
  let current = shareView()
  const client = double({
    session: sharedSpec(),
    share: (request) => {
      if (request === 'branch') current = shareView({ share: sharedAs({}) })
      if (request === 'commit') current = shareView({ share: sharedAs({ commits: 1, pending: false }) })
      if (request === 'push') current = shareView({ share: sharedAs({ commits: 1, pending: false, pushed: true }) })
      if (request === 'pull-request') {
        current = shareView({
          share: sharedAs({
            commits: 1,
            pending: false,
            pushed: true,
            pr: { url: 'https://example.invalid/pull/7', number: 7, draft: true },
          }),
        })
      }
      return current
    },
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  const q = (selector: string) => page.container.querySelector(selector)
  await waitFor(() => expect(q('[data-share="spec"]')).not.toBeNull())
  expect(q('[data-share="files"]')?.textContent).toContain(SPEC_PATH)
  // Nothing moves until a click: no push, no PR, no commit offered yet.
  expect(q('[data-action="share-commit"]')).toBeNull()
  expect(q('[data-action="share-push"]')).toBeNull()
  expect(q('[data-action="share-open-pr"]')).toBeNull()
  expect((q('[data-field="share-branch"]') as HTMLInputElement).value).toBe('spec/2026-11-29-order-tags')

  fireEvent.change(q('[data-field="share-branch"]') as Element, { target: { value: 'spec/order-tags' } })
  fireEvent.click(q('[data-action="share-create-branch"]') as Element)
  await waitFor(() => expect(q('[data-share-step="branch"]')?.getAttribute('data-state')).toBe('done'))
  expect(client.calls).toContain('share-branch:{"branch":"spec/order-tags","base":"main"}')

  fireEvent.click(q('[data-action="share-commit"]') as Element)
  await waitFor(() => expect(q('[data-share-step="commit"]')?.getAttribute('data-state')).toBe('done'))
  expect(client.calls).toContain('share-commit:{"message":"chore(ai-plans): spec for order-tags"}')
  expect(q('[data-field="share-push-status"]')?.textContent).toBe('Not pushed yet.')

  fireEvent.click(q('[data-action="share-push"]') as Element)
  await waitFor(() => expect(q('[data-field="share-push-status"]')?.textContent).toBe('Pushed to origin.'))

  fireEvent.click(q('[data-action="share-open-pr"]') as Element)
  await waitFor(() => expect(q('[data-field="share-pr-url"]')).not.toBeNull())
  expect(client.calls).toContain('share-pull-request:{"title":"Spec for order-tags","draft":true}')
  expect(q('[data-field="share-pr-url"]')?.getAttribute('href')).toBe('https://example.invalid/pull/7')
  expect(q('[data-share="spec"]')?.textContent).toContain('Draft PR open')
})

test('without gh, the PR step prints the install command and a compare link, and installs nothing', async () => {
  const client = double({
    session: sharedSpec(),
    share: () =>
      shareView({
        gh: false,
        share: sharedAs({
          commits: 1,
          pending: false,
          pushed: true,
          compare: 'https://github.com/acme/shop/compare/main...spec/order-tags?expand=1',
        }),
      }),
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-share="gh-missing"]')).not.toBeNull())
  expect(page.container.querySelector('[data-share="gh-missing"]')?.textContent).toContain('https://cli.github.com')
  expect(page.container.querySelector('[data-action="share-compare"]')?.getAttribute('href')).toContain('/compare/main...')
})

test('a refused push says why, with git’s words', async () => {
  const client = double({
    session: sharedSpec(),
    share: (request) => {
      if (request === 'push') throw new AuthoringRefused('push_rejected')
      return shareView({
        share: sharedAs({ commits: 1, pending: false }),
        last_error: { action: 'push', code: 'push_rejected', detail: '! [rejected] (fetch first)' },
      })
    },
  })
  const page = render(<AuthoringView authoring={client} sessionId="spec-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-action="share-push"]')).not.toBeNull())
  fireEvent.click(page.container.querySelector('[data-action="share-push"]') as Element)
  await waitFor(() => expect(page.container.querySelector('[data-share="notice"]')).not.toBeNull())
  expect(page.container.querySelector('[data-share="notice"]')?.textContent).toContain('never force-pushes')
  expect(page.container.querySelector('[data-share="last-error"]')?.textContent).toContain('[rejected]')
})

test('a later stage says it is stacked on the earlier stage’s branch', async () => {
  const client = double({
    session: record({
      id: 'plan-20261129-abcdef',
      skill: 'plan-feature',
      status: 'awaiting_review',
      review: 'ai-plans/2026-11-29-order-tags/2026-11-29-order-tags.workflow.json',
      inputs: { spec: SPEC_PATH },
    }),
    share: () =>
      shareView({
        stage: 'plan',
        parent: { session: 'spec-20261129-abcdef', stage: 'spec', branch: 'spec/2026-11-29-order-tags' },
        suggested: {
          branch: 'plan/2026-11-29-order-tags',
          base: 'spec/2026-11-29-order-tags',
          message: 'chore(ai-plans): plan for order-tags',
          title: 'Plan for order-tags',
        },
      }),
  })
  const page = render(<AuthoringView authoring={client} sessionId="plan-20261129-abcdef" />)
  await waitFor(() => expect(page.container.querySelector('[data-share="plan"]')).not.toBeNull())
  expect((page.container.querySelector('[data-field="share-base"]') as HTMLInputElement).value).toBe('spec/2026-11-29-order-tags')
  expect(page.container.querySelector('[data-share="stack"]')?.textContent).toContain('Stacked on the spec’s branch')
})
