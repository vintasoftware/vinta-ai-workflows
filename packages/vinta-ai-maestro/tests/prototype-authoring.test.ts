/**
 * Hosted prototyping (§22): the setup checks, the prototype folder and build
 * checks, the session from interview to approval, the prototype server and its
 * scoped token, and the routes the Maestro tab reaches through the daemon.
 *
 * The agent is a scripted adapter whose turns write files the way an agent
 * would; prototype-lab's build and dev server are fakes, so no test needs the
 * package installed.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { prototypeTurnBrief } from '../src/authoring/brief.ts'
import { AuthoringHost } from '../src/authoring/host.ts'
import {
  atLeast,
  checkPrototypeFolder,
  checkSetup,
  firstLocation,
  prototypesDirOf,
  readChat,
  replyOf,
} from '../src/authoring/prototype.ts'
import { PrototypeServers, type ServeOptions, TAB_ENV } from '../src/authoring/prototype-server.ts'
import { LEGACY_TAB_IMPORT, PROTOCOL_HEADER, TAB_IMPORT, TAB_PACKAGE } from '../src/authoring/prototype-wire.ts'
import { AUTHORING_SESSION_ENV, readRecord } from '../src/authoring/record.ts'
import { startDaemon } from '../src/daemon/index.ts'
import type { AgentEvent, AgentSession, AgentTask, HarnessAdapter, SpawnOutcome } from '../src/harness/adapter.ts'
import { InterviewRoundSchema, roundPath } from '../src/interview/index.ts'
import { openJournal } from '../src/journal/journal.ts'

const temps: string[] = []
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-prototype-'))
  temps.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const write = (path: string, text: string): void => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

interface ProjectOptions {
  readonly lab?: string | null
  readonly skillRoot?: string | null
  /** `false` for no tabs module; a string for the specifier it imports the tab from. */
  readonly tab?: boolean | string
  readonly config?: string
  /** `integrations.prototype-lab` in `.vinta-ai-workflows.yaml`; `enabled` unless set. */
  readonly integration?: 'enabled' | 'disabled' | null
}

/** A project set up for prototyping (§22.6), with a spec to prototype. */
function project(options: ProjectOptions = {}): { readonly repo: string; readonly store: string } {
  const repo = makeTemp()
  const lab = options.lab === undefined ? '0.6.1' : options.lab
  if (lab !== null) {
    write(join(repo, 'node_modules', 'vinta-prototype-lab', 'package.json'), JSON.stringify({ name: 'vinta-prototype-lab', version: lab }))
  }
  write(join(repo, 'package.json'), '{"name":"app"}')
  const integration = options.integration === undefined ? 'enabled' : options.integration
  if (integration !== null) write(join(repo, '.vinta-ai-workflows.yaml'), `integrations:\n  prototype-lab: ${integration}\n`)
  const skillRoot = options.skillRoot === undefined ? '.claude/skills' : options.skillRoot
  if (skillRoot !== null) write(join(repo, ...skillRoot.split('/'), 'build-prototype', 'SKILL.md'), '---\nname: build-prototype\n---\n')
  write(join(repo, 'ai-tools', 'skills', 'interview-ui', 'SKILL.md'), '---\nname: interview-ui\n---\n')
  write(
    join(repo, 'prototype-lab.config.ts'),
    options.config ?? "export default defineConfig({ plugins: [prototypeLab({ tabs: './prototype-lab.tabs.tsx' })] })\n",
  )
  if (options.tab !== false) {
    write(
      join(repo, 'prototype-lab.tabs.tsx'),
      `import { maestroTabs } from '${typeof options.tab === 'string' ? options.tab : TAB_IMPORT}'\nexport default definePanelTabs([...maestroTabs(import.meta.env)])\n`,
    )
  }
  write(join(repo, 'ai-plans', 'order-tags.md'), '# Order tags')
  mkdirSync(join(repo, 'prototypes'), { recursive: true })
  return { repo, store: join(repo, '.vinta-ai-maestro') }
}

/** What an agent's build turn leaves: a doc and a screen. */
function buildFolder(repo: string, slug = 'order-tags'): void {
  write(join(repo, 'prototypes', slug, 'prototype.md'), '---\ntitle: Order tags\n---\n')
  write(join(repo, 'prototypes', slug, 'screens', '10-list.tsx'), 'export default () => null\n')
}

interface TurnPlan {
  readonly act?: (task: AgentTask) => void
  readonly text?: string
}

function scripted(turns: readonly TurnPlan[]): { readonly adapter: HarnessAdapter; readonly tasks: AgentTask[] } {
  const tasks: AgentTask[] = []
  let index = 0
  const adapter: HarnessAdapter = {
    id: 'claude-code',
    capabilities: {
      inject: false,
      interrupt: true,
      resume: true,
      pty: false,
      permissionControl: true,
      autoCompact: true,
      backgroundWork: false,
    },
    preflight: async () => ({ installed: true, authenticated: true }),
    spawn: async (task): Promise<SpawnOutcome> => {
      tasks.push(task)
      const plan = turns[index] ?? { text: 'nothing scripted' }
      index += 1
      async function* events(): AsyncGenerator<AgentEvent> {
        yield { type: 'session_started', sessionId: 'vendor-1' }
        plan.act?.(task)
        if (plan.text !== undefined) yield { type: 'assistant_text', text: plan.text }
        yield { type: 'session_ended', result: 'ok' }
      }
      const session: AgentSession = {
        id: 'vendor-1',
        events: events(),
        send: async () => {},
        interrupt: async () => {},
        kill: async () => {},
      }
      return { ok: true, session }
    },
  }
  return { adapter, tasks }
}

/** A fake `prototype-lab dev`: records what it was started with and when it stopped. */
function fakeServe(): { readonly serve: (options: ServeOptions) => Promise<{ url: string; stop: () => Promise<void> }>; readonly started: ServeOptions[]; stopped: number } {
  const state = {
    started: [] as ServeOptions[],
    stopped: 0,
    serve: async (options: ServeOptions) => {
      state.started.push(options)
      return {
        url: `http://127.0.0.1:${6100 + state.started.length}`,
        stop: async () => {
          state.stopped += 1
        },
      }
    },
  }
  return state
}

interface Rig {
  readonly host: AuthoringHost
  readonly tasks: AgentTask[]
  readonly scopes: string[][]
  readonly servers: ReturnType<typeof fakeServe>
  readonly builds: { result: { ok: true } | { ok: false; location: string | null }; count: number }
}

function rig(repo: string, store: string, turns: readonly TurnPlan[]): Rig {
  const { adapter, tasks } = scripted(turns)
  const servers = fakeServe()
  const builds: Rig['builds'] = { result: { ok: true }, count: 0 }
  const scopes: string[][] = []
  const host = new AuthoringHost({
    repoDir: repo,
    storeRoot: store,
    permission: 'auto',
    adapterFor: (spec) => {
      scopes.push([...spec.writeScope])
      return adapter
    },
    snapshot: async () => null,
    daemonUrl: 'http://127.0.0.1:4317',
    prototypeServers: new PrototypeServers({ serve: servers.serve }),
    buildPrototype: async () => {
      builds.count += 1
      return builds.result
    },
  })
  return { host, tasks, scopes, servers, builds }
}

function round(n: number): unknown {
  return InterviewRoundSchema.parse({
    schema_version: 1,
    round: n,
    interview: { slug: 'order-tags', title: 'Order tags', skill: 'build-prototype' },
    intro: 'Round.',
    groups: [
      {
        id: 'A',
        title: 'States',
        decisions: [{ id: 'A1', title: 'Which states?', input: { type: 'single', options: [{ value: 'empty', label: 'Empty' }] } }],
      },
    ],
  })
}

const writeRound = (repo: string, id: string, n: number): void => {
  const dir = join(repo, '.vinta-ai-workflows', 'interviews', id)
  mkdirSync(join(dir, 'rounds'), { recursive: true })
  writeFileSync(roundPath(dir, n), JSON.stringify(round(n)))
}

const startPrototype = (h: AuthoringHost) => {
  const made = h.create({
    skill: 'build-prototype',
    harness: 'claude-code',
    model: 'opus',
    effort: null,
    prompt: '',
    spec: 'ai-plans/order-tags.md',
  })
  if (!made.ok) throw new Error(made.code)
  return made.value
}

const DONE = 'Built the list and its empty state. Open [the list](prototype:?screen=list) first.\n\nstatus: DONE\nartifacts:\n  - prototypes/order-tags/prototype.md'

describe('prototype setup (§22.6)', () => {
  it('names the first missing piece, in order', () => {
    expect(checkSetup(project().repo)).toBeNull()
    const { repo, store } = project()
    expect(rig(repo, store, []).host.prototypeSetup()).toBeNull()
    expect(checkSetup(project({ lab: null }).repo)).toBe('prototype_lab_missing')
    expect(checkSetup(project({ lab: '0.5.0' }).repo)).toBe('prototype_lab_missing')
    expect(checkSetup(project({ lab: '0.6.0' }).repo)).toBe('prototype_lab_missing')
    expect(checkSetup(project({ lab: '0.6.1-alpha1' }).repo)).toBeNull()
    expect(checkSetup(project({ skillRoot: null }).repo)).toBe('skill_missing')
    expect(checkSetup(project({ skillRoot: 'ai-tools/skills' }).repo)).toBeNull()
    expect(checkSetup(project({ tab: false }).repo)).toBe('prototype_tab_missing')
    // The pre-0.11 export still counts while it re-exports the tab package.
    expect(checkSetup(project({ tab: LEGACY_TAB_IMPORT }).repo)).toBeNull()
    expect(checkSetup(project({ tab: 'some-other-tab' }).repo)).toBe('prototype_tab_missing')
    expect(checkSetup(project({ config: 'export default defineConfig({})\n' }).repo)).toBe('prototype_tab_missing')
  })

  it('reads the prototypes directory from the config, inside the repo only', () => {
    expect(prototypesDirOf(project().repo)).toBe('prototypes')
    expect(prototypesDirOf(project({ config: "prototypeLab({ dir: 'design/prototypes' })" }).repo)).toBe('design/prototypes')
    expect(prototypesDirOf(project({ config: "prototypeLab({ dir: '../elsewhere' })" }).repo)).toBe('prototypes')
  })

  it('compares versions by number, ignoring a pre-release tag', () => {
    expect(atLeast('0.6.0', [0, 6, 0])).toBe(true)
    expect(atLeast('0.10.0', [0, 6, 0])).toBe(true)
    expect(atLeast('1.0.0', [0, 6, 0])).toBe(true)
    expect(atLeast('0.5.9', [0, 6, 0])).toBe(false)
    expect(atLeast('next', [0, 6, 0])).toBe(false)
  })
})

describe('prototype checks (§22.2)', () => {
  it('holds a prototype.md inside the prototypes directory whose folder has a screen', () => {
    const { repo } = project()
    const doc = 'prototypes/order-tags/prototype.md'
    expect(checkPrototypeFolder(repo, 'prototypes', [])).toMatchObject({ ok: false })
    expect(checkPrototypeFolder(repo, 'prototypes', [doc])).toEqual({ ok: false, failures: [`${doc}: missing`] })
    write(join(repo, 'prototypes', 'order-tags', 'prototype.md'), '---\n---\n')
    expect(checkPrototypeFolder(repo, 'prototypes', [doc])).toEqual({
      ok: false,
      failures: [`${doc}: its folder has no screen under screens/`],
    })
    buildFolder(repo)
    expect(checkPrototypeFolder(repo, 'prototypes', [doc])).toEqual({ ok: true, folder: 'prototypes/order-tags', slug: 'order-tags' })

    write(join(repo, 'elsewhere', 'prototype.md'), '---\n---\n')
    expect(checkPrototypeFolder(repo, 'prototypes', ['elsewhere/prototype.md'])).toEqual({
      ok: false,
      failures: ['elsewhere/prototype.md: outside prototypes/'],
    })
    symlinkSync(join(repo, 'elsewhere'), join(repo, 'prototypes', 'linked'))
    expect(checkPrototypeFolder(repo, 'prototypes', ['prototypes/linked/prototype.md'])).toEqual({
      ok: false,
      failures: ['prototypes/linked/prototype.md: outside prototypes/'],
    })
  })

  it('keeps a grouped prototype’s whole path as its slug', () => {
    const { repo } = project()
    buildFolder(repo, 'billing/refunds')
    expect(checkPrototypeFolder(repo, 'prototypes', ['prototypes/billing/refunds/prototype.md'])).toMatchObject({
      ok: true,
      slug: 'billing/refunds',
    })
  })

  it('reports a build failure by its first location inside the repo, never node_modules', () => {
    const repo = join('/r')
    const output = [
      'vite v7 building for production...',
      `${join(repo, 'node_modules', 'react', 'index.js')}:1:1: warning`,
      `error during build: ${join(repo, 'prototypes', 'x', 'screens', '10-a.tsx')}:3:14: Expected ")"`,
      'prototypes/x/screens/20-b.tsx:9:2',
    ].join('\n')
    expect(firstLocation(repo, output)).toBe('prototypes/x/screens/10-a.tsx:3')
    expect(firstLocation(repo, 'Error: something else')).toBeNull()
  })

  it('takes the reply as the text before the last status block, without its fence', () => {
    expect(replyOf('Moved it.\n\nstatus: AWAITING_FEEDBACK')).toBe('Moved it.')
    expect(replyOf('Moved it.\n```\nstatus: AWAITING_FEEDBACK\n```')).toBe('Moved it.')
    expect(replyOf('status: AWAITING_FEEDBACK')).toBe('')
    expect(replyOf('Quoting `status: DONE` is fine.\nstatus: AWAITING_FEEDBACK')).toBe('Quoting `status: DONE` is fine.')
  })
})

describe('prototype sessions (§22.1–22.5)', () => {
  it('runs interview, build, feedback with references, and approval', async () => {
    const { repo, store } = project()
    const r = rig(repo, store, [
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'status: AWAITING_ANSWERS\nround: 01' },
      { act: () => buildFolder(repo), text: DONE },
      {
        act: () => write(join(repo, 'prototypes', 'order-tags', 'screens', '10-list.tsx'), 'export default () => <p/>\n'),
        text: 'Moved [the filter](prototype:?screen=list&component=tag-filter&viewport=mobile) above the list.\n\nstatus: AWAITING_FEEDBACK',
      },
      { text: 'Marked it agreed.\n\nstatus: DONE' },
    ])
    const session = startPrototype(r.host)
    expect(session.id).toMatch(/^proto-\d{8}-[0-9a-f]{6}$/)
    await r.host.idle()

    const first = r.tasks[0]?.prompt ?? ''
    expect(first).toContain('`.claude/skills/build-prototype/SKILL.md`')
    expect(first).toContain('`ai-plans/order-tags.md`')
    expect(first).toContain('Write only under `prototypes/`')
    // §22.2: the prototypes directory and the interview directory, not the plans one.
    expect(r.scopes[0]).toEqual([join(repo, 'prototypes'), join(repo, '.vinta-ai-workflows', 'interviews', session.id)])
    expect(readRecord(store, session.id)).toMatchObject({ status: 'awaiting_answers', round: 1 })

    r.host.answered(session.id, 1, `.vinta-ai-workflows/interviews/${session.id}/answers/round-01.json`)
    await r.host.idle()
    expect(readRecord(store, session.id)).toMatchObject({
      status: 'awaiting_feedback',
      prototype: 'prototypes/order-tags',
      artifacts: ['prototypes/order-tags/prototype.md'],
    })
    expect(r.builds.count).toBe(1)

    // §22.3: one server, told where the daemon is and which session it serves.
    expect(r.servers.started).toHaveLength(1)
    const env = r.servers.started[0]?.env ?? {}
    expect(env[TAB_ENV.url]).toBe('http://127.0.0.1:4317')
    expect(env[TAB_ENV.session]).toBe(session.id)
    const token = env[TAB_ENV.token] ?? ''
    expect(token.length).toBeGreaterThan(20)
    expect(r.host.prototypeTokenSession(token)).toBe(session.id)
    expect(r.host.prototypeTokenSession('nope')).toBeNull()
    expect(r.host.prototypeOrigin(session.id)).toBe('http://127.0.0.1:6101')

    const opened = r.host.prototypeView(session.id)
    expect(opened.ok && opened.value).toMatchObject({
      slug: 'order-tags',
      server: { url: 'http://127.0.0.1:6101', entry: 'http://127.0.0.1:6101/#/p/order-tags' },
      chat: [{ from: 'agent', text: 'Built the list and its empty state. Open [the list](prototype:?screen=list) first.' }],
      queued: 0,
    })

    const sent = r.host.prototypeMessage(session.id, {
      text: 'Put the filter above the list on phones.',
      references: [
        { type: 'component', screen: 'list', variant: 'default', selector: 'tag-filter', anchor: 'tag-filter', source: 'prototypes/order-tags/screens/10-list.tsx:12' },
        { type: 'frame', viewport: 'mobile', width: 390, height: 844 },
      ],
      problems: ['A note points at the screen "lst", which does not exist.'],
    })
    expect(sent.ok).toBe(true)
    await r.host.idle()

    const carried = r.tasks[2]?.prompt ?? ''
    expect(carried).toContain('From the designer, on the prototype:')
    expect(carried).toContain('"kind": "prototype_messages"')
    expect(carried).toContain('"selector": "tag-filter"')
    expect(carried).toContain('"source": "prototypes/order-tags/screens/10-list.tsx:12"')
    expect(carried).toContain('"viewport": "mobile"')
    expect(carried).toContain('does not exist')
    expect(r.builds.count).toBe(2)
    expect(readRecord(store, session.id)).toMatchObject({ status: 'awaiting_feedback', delivered: 1 })
    expect(readChat(store, session.id).map((entry) => entry.from)).toEqual(['agent', 'person', 'agent'])

    // A DONE is not taken from a session nobody approved.
    expect(r.host.approvePrototype(session.id).ok).toBe(true)
    expect(r.host.approvePrototype(session.id)).toEqual({ ok: false, code: 'session_closed' })
    await r.host.idle()
    expect(r.tasks[3]?.prompt).toContain('Set `status: Agreed` in the front matter of `prototypes/order-tags/prototype.md`')
    expect(readRecord(store, session.id)).toMatchObject({ status: 'done' })
    expect(r.servers.stopped).toBe(1)
    expect(r.host.prototypeTokenSession(token)).toBeNull()
    expect(r.host.prototypeMessage(session.id, { text: 'late' })).toEqual({ ok: false, code: 'session_closed' })
  })

  it('refuses a DONE in feedback before approval, and AWAITING_FEEDBACK before the build', async () => {
    const { repo, store } = project()
    const r = rig(repo, store, [
      { text: 'status: AWAITING_FEEDBACK' },
      { act: () => buildFolder(repo), text: DONE },
      { text: 'status: DONE' },
    ])
    const session = startPrototype(r.host)
    await r.host.idle()
    expect(r.tasks[1]?.prompt).toContain('AWAITING_FEEDBACK: this session takes no feedback yet')
    expect(readRecord(store, session.id)?.status).toBe('awaiting_feedback')

    r.host.prototypeMessage(session.id, { text: 'Looks done to me?' })
    await r.host.idle()
    expect(r.tasks[3]?.prompt).toContain('DONE: the prototype is not approved yet; end the turn with status: AWAITING_FEEDBACK')
    expect(readRecord(store, session.id)).toMatchObject({ status: 'stalled', approved_at: null })
  })

  it('answers a build that fails by location, then stalls on the second', async () => {
    const { repo, store } = project()
    const r = rig(repo, store, [
      { act: () => buildFolder(repo), text: DONE },
      { text: DONE },
    ])
    r.builds.result = { ok: false, location: 'prototypes/order-tags/screens/10-list.tsx:3' }
    const session = startPrototype(r.host)
    await r.host.idle()
    expect(r.tasks[1]?.prompt).toContain('prototype-lab build: prototypes/order-tags/screens/10-list.tsx:3: error')
    expect(readRecord(store, session.id)).toMatchObject({
      status: 'stalled',
      reason: 'prototype-lab build: prototypes/order-tags/screens/10-list.tsx:3: error',
      prototype: null,
    })
    expect(r.servers.started).toHaveLength(0)
  })

  it('carries messages sent during a turn in the next one, together', async () => {
    const { repo, store } = project()
    let host: AuthoringHost | null = null
    let id = ''
    const r = rig(repo, store, [
      { act: () => buildFolder(repo), text: DONE },
      {
        act: () => {
          host?.prototypeMessage(id, { text: 'and the empty state too' })
          host?.prototypeMessage(id, { text: 'and the error state' })
        },
        text: 'Done the first.\nstatus: AWAITING_FEEDBACK',
      },
      { text: 'Done both.\nstatus: AWAITING_FEEDBACK' },
    ])
    host = r.host
    id = startPrototype(r.host).id
    await r.host.idle()
    r.host.prototypeMessage(id, { text: 'bigger filter' })
    await r.host.idle()
    expect(r.tasks).toHaveLength(3)
    expect(r.tasks[2]?.prompt).toContain('and the empty state too')
    expect(r.tasks[2]?.prompt).toContain('and the error state')
    expect(r.tasks[2]?.prompt).not.toContain('bigger filter')
    expect(readRecord(store, id)).toMatchObject({ delivered: 3, status: 'awaiting_feedback' })
  })

  it('refuses a session in a project that is not set up, and messages before the prototype exists', async () => {
    for (const [options, code] of [
      [{ integration: null }, 'prototyping_disabled'],
      [{ integration: 'disabled' }, 'prototyping_disabled'],
      [{ lab: null }, 'prototype_lab_missing'],
      [{ skillRoot: null }, 'skill_missing'],
      [{ tab: false }, 'prototype_tab_missing'],
    ] as const) {
      const { repo, store } = project(options)
      expect(rig(repo, store, []).host.create({
        skill: 'build-prototype',
        harness: 'claude-code',
        model: 'opus',
        effort: null,
        prompt: '',
        spec: 'ai-plans/order-tags.md',
      })).toEqual({ ok: false, code })
    }
    const { repo, store } = project()
    const r = rig(repo, store, [{ text: 'status: BLOCKED\nreason: vinta-prototype-lab is not installed' }])
    const session = startPrototype(r.host)
    await r.host.idle()
    expect(r.host.prototypeMessage(session.id, { text: 'hi' })).toEqual({ ok: false, code: 'not_prototype' })
    expect(r.host.approvePrototype(session.id)).toEqual({ ok: false, code: 'not_prototype' })
    expect(readRecord(store, session.id)).toMatchObject({ status: 'stalled', reason: 'vinta-prototype-lab is not installed' })
  })

  it('gives a plan session the agreed prototype as its second input (§22.7)', async () => {
    const { repo, store } = project()
    buildFolder(repo)
    write(join(repo, 'ai-tools', 'skills', 'plan-feature', 'SKILL.md'), '---\nname: plan-feature\n---\n')
    mkdirSync(join(repo, 'prototypes', 'no-doc', 'screens'), { recursive: true })
    const r = rig(repo, store, [{ text: 'status: BLOCKED\nreason: scripted' }])
    const plan = (prototype: string) =>
      r.host.create({
        skill: 'plan-feature',
        harness: 'claude-code',
        model: 'opus',
        effort: null,
        prompt: '',
        spec: 'ai-plans/order-tags.md',
        prototype,
        origin: 'proto-20261130-abcdef',
      })

    for (const outside of ['ai-plans', 'prototypes/missing', 'prototypes/no-doc', '../elsewhere']) {
      expect(plan(outside)).toEqual({ ok: false, code: 'prototype_missing' })
    }
    const made = plan('prototypes/order-tags')
    expect(made.ok && made.value.inputs).toEqual({ spec: 'ai-plans/order-tags.md', prototype: 'prototypes/order-tags' })
    expect(made.ok && made.value.origin).toBe('proto-20261130-abcdef')
    await r.host.idle()
    const brief = r.tasks[0]?.prompt ?? ''
    expect(brief).toContain('The spec this plan is built from: `ai-plans/order-tags.md`')
    expect(brief).toContain('**The agreed UI is the prototype in `prototypes/order-tags/`.**')
    expect(brief).toContain('"When a prototype is\ngiven"')
    // The plan's scope is the plans directory; the prototype stays read-only.
    expect(r.scopes[0]?.some((scope) => scope.includes('prototypes'))).toBe(false)
  })

  it('stops the server on Discard, and starts one again on request after a restart', async () => {
    const { repo, store } = project()
    const r = rig(repo, store, [{ act: () => buildFolder(repo), text: DONE }])
    const session = startPrototype(r.host)
    await r.host.idle()
    const firstToken = r.servers.started[0]?.env[TAB_ENV.token]

    // A `ui` restart: a new host, no server, the session still in feedback.
    const again = rig(repo, store, [])
    const view = again.host.prototypeView(session.id)
    expect(view.ok && view.value.server).toBeNull()
    const started = await again.host.startPrototypeServer(session.id)
    expect(started).toEqual({ ok: true, value: { url: 'http://127.0.0.1:6101' } })
    expect(again.host.prototypeTokenSession(firstToken ?? null)).toBeNull()

    await again.host.discard(session.id)
    expect(again.servers.stopped).toBe(1)
    expect(readRecord(store, session.id)?.status).toBe('cancelled')
    expect(await again.host.startPrototypeServer(session.id)).toEqual({ ok: false, code: 'session_closed' })
  })
})

describe('the Maestro tab’s routes (§22.4)', () => {
  async function daemon() {
    const { repo, store } = project()
    const r = rig(repo, store, [
      { act: () => buildFolder(repo), text: DONE },
      { text: 'Moved it.\nstatus: AWAITING_FEEDBACK' },
    ])
    const session = startPrototype(r.host)
    await r.host.idle()
    const journal = openJournal(makeTemp())
    const started = await startDaemon({ journal, pollMs: 5, warn: () => {}, authoring: r.host })
    const token = r.servers.started[0]?.env[TAB_ENV.token] ?? ''
    const call = async (method: string, path: string, init: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
      await fetch(`${started.url}${path}`, {
        method,
        headers: {
          ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      })
    return { r, store, session, token, operator: started.token, call, close: async () => {
      await started.close()
      journal.close()
    } }
  }

  it('lets a scoped token reach its own session’s tab routes and nothing else', async () => {
    const d = await daemon()
    try {
      const base = `/api/authoring/${d.session.id}/prototype`
      const tab = { [PROTOCOL_HEADER]: '1' }
      const view = await d.call('GET', base, { token: d.token, headers: tab })
      expect(view.status).toBe(200)
      expect(await view.json()).toMatchObject({ session: d.session.id, slug: 'order-tags' })

      const sent = await d.call('POST', `${base}/messages`, {
        token: d.token,
        headers: tab,
        body: { text: 'Move it', references: [{ type: 'screen', prototype: 'order-tags', screen: 'list', variant: 'default' }] },
      })
      expect(sent.status).toBe(201)
      await d.r.host.idle()
      expect(readChat(d.store, d.session.id).at(-1)).toMatchObject({ from: 'agent', text: 'Moved it.' })

      // Everything else is refused, the run API and the session's own operator routes included.
      expect((await d.call('GET', '/api/runs', { token: d.token })).status).toBe(403)
      expect((await d.call('GET', `/api/authoring/${d.session.id}`, { token: d.token })).status).toBe(403)
      expect((await d.call('POST', `${base}/server`, { token: d.token, headers: tab })).status).toBe(403)
      expect((await d.call('GET', '/api/authoring/proto-20261130-000000/prototype', { token: d.token, headers: tab })).status).toBe(403)
      expect((await d.call('GET', base, { token: 'wrong' })).status).toBe(401)

      // The tab says which protocol it speaks; the operator's page need not.
      const old = await d.call('GET', base, { token: d.token, headers: { [PROTOCOL_HEADER]: '0' } })
      expect(old.status).toBe(409)
      expect(await old.json()).toMatchObject({ error: 'protocol_mismatch', package: TAB_PACKAGE })
      expect((await d.call('GET', base, { token: d.operator })).status).toBe(200)

      expect((await d.call('POST', `${base}/approve`, { token: d.token, headers: tab })).status).toBe(200)
    } finally {
      await d.close()
    }
  })

  it('answers CORS for the session’s own prototype server and no other origin', async () => {
    const d = await daemon()
    try {
      const base = `/api/authoring/${d.session.id}/prototype`
      const preflight = await d.call('OPTIONS', `${base}/messages`, {
        headers: { origin: 'http://127.0.0.1:6101', 'access-control-request-method': 'POST' },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:6101')
      expect(preflight.headers.get('access-control-allow-headers')).toContain(PROTOCOL_HEADER)

      const read = await d.call('GET', base, { token: d.token, headers: { origin: 'http://127.0.0.1:6101', [PROTOCOL_HEADER]: '1' } })
      expect(read.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:6101')

      const stranger = await d.call('OPTIONS', `${base}/messages`, { headers: { origin: 'http://evil.test' } })
      expect(stranger.headers.get('access-control-allow-origin')).toBeNull()
      const elsewhere = await d.call('OPTIONS', '/api/runs', { headers: { origin: 'http://127.0.0.1:6101' } })
      expect(elsewhere.headers.get('access-control-allow-origin')).toBeNull()
    } finally {
      await d.close()
    }
  })

  it('streams the conversation as it changes', async () => {
    const d = await daemon()
    try {
      const response = await d.call('GET', `/api/authoring/${d.session.id}/prototype/events?protocol=1`, { token: d.token })
      expect(response.status).toBe(200)
      const reader = response.body?.getReader()
      const first = new TextDecoder().decode((await reader?.read())?.value)
      expect(first).toContain('event: state')
      expect(first).toContain('"slug":"order-tags"')
      await reader?.cancel()
    } finally {
      await d.close()
    }
  })
})

describe('the prototype briefs', () => {
  it('tell the agent never to bold a prototype: link, which the tab cannot render', () => {
    const brief = prototypeTurnBrief('prototypes/order-tags', 'prototypes', [])
    expect(brief).toContain('Never put a link inside bold')
    expect(brief).toContain('`**[the button](prototype:…)**`')
  })
})
