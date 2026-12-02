/**
 * The daemon, driven over a real socket.
 *
 * Everything here goes through the network: `fetch` against a listener bound
 * to `127.0.0.1:0`, and a real `ws` client against the same port. An in-process
 * `app.fetch(...)` would test the router and skip the two things this step
 * exists for — that the bind is loopback, and that an upgrade without a token
 * never becomes a WebSocket.
 *
 * Every port is OS-assigned and every server is closed in `afterEach`, on the
 * failure paths too: a suite that leaks listeners fails the next run for a
 * reason that has nothing to do with the code under test.
 */
import Database from 'better-sqlite3'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { AdmissionControl } from '../src/admission/admission.ts'
import {
  AmendResponseSchema,
  AgentLeaseGrantSchema,
  AgentLeaseWaitingSchema,
  ErrorResponseSchema,
  EventFrameSchema,
  FrameSchema,
  NodeDetailSchema,
  OkResponseSchema,
  OperationResponseSchema,
  RunListResponseSchema,
  RunSnapshotSchema,
  RunUsageResponseSchema,
  HumanQuestionSchema,
  WorkflowListResponseSchema,
  WorkflowResponseSchema,
  EventStream,
  harnessCapabilities,
  startDaemon,
  runControl,
  type Daemon,
  type Frame,
  type RunControl,
} from '../src/daemon/index.ts'
import { ClaudeCodeAdapter } from '../src/harness/claude-code.ts'
import { CodexAdapter } from '../src/harness/codex.ts'
import { OpencodeAdapter } from '../src/harness/opencode.ts'
import {
  EventPageSchema,
  HaltResponseSchema,
  IntegrationHistoryResponseSchema,
  NodeChangesSchema,
  RunAnalyticsResponseSchema,
  StartRunResponseSchema,
} from '../src/daemon/schemas.ts'
import { postMortem, PostMortemSchema, writePostMortem } from '../src/postmortem/postmortem.ts'
import { AgentGateRefusal } from '../src/resources/agent-gates.ts'
import { PtyServerFrameSchema } from '../src/daemon/pty-frames.ts'
import type {
  PermissionJudgePort,
  RunStartOutcome,
  RunStartPort,
  RunStartRequest,
} from '../src/daemon/control.ts'
import type { NewEvent, StoredEvent } from '../src/journal/events.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import { MockAdapter } from '../src/harness/mock.ts'
import { Monitor } from '../src/monitor/monitor.ts'
import type { EffectExecutor } from '../src/pipeline/effects.ts'
import { ResourcePools } from '../src/resources/pools.ts'
import { AgentLeaseBroker } from '../src/resources/agent-leases.ts'
import { createScheduler, type Scheduler } from '../src/scheduler/index.ts'
import { WorkflowSchema, type Workflow } from '../src/types.ts'
import { WINDOWS_TIMING_RETRY } from './support/platform.ts'

const HARNESS = 'claude-code'
const RUN_ID = 'run-1'

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

const SOLO = {
  states: [
    {
      id: 'work',
      name: 'Work',
      position: { x: 0, y: 0 },
      onEnter: [{ id: 'e-work', definitionId: 'spawn_agent', params: { role: 'implementer' } }],
    },
    { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [{ id: 't-done', from: 'work', to: 'done' }],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

/** Asks the operator, then branches on `human.answer` exactly as §9.1 says. */
const GATED = {
  states: [
    {
      id: 'gate',
      name: 'Gate',
      position: { x: 0, y: 0 },
      onEnter: [
        {
          id: 'e-ask',
          definitionId: 'await_human',
          params: {
            question: 'The branch is green. Ship it?',
            kind: 'choice',
            choices: ['ship', 'hold'],
            context: { diffRef: 'phase/a' },
          },
        },
      ],
    },
    {
      id: 'done',
      name: 'Done',
      position: { x: 200, y: 0 },
      // Runs after the answer, so the guard context it sees is the assertion
      // that `human.answer` really reached the pipeline.
      onEnter: [{ id: 'e-track', definitionId: 'write_tracking', params: { scope: 'phase' } }],
      data: { outcome: 'done' },
    },
  ],
  transitions: [{ id: 't-answered', from: 'gate', to: 'done', guard: "human.answer == 'ship'" }],
  initialStateIds: ['gate'],
  finalStateIds: ['done'],
}

function makeWorkflow(pipeline = 'solo'): Workflow {
  return WorkflowSchema.parse({
    schema_version: 1,
    id: 'daemon-flow',
    base_branch: 'main',
    defaults: { harness: HARNESS, model: 'opus', pipeline },
    resources: {
      lane: { capacity: 2, kind: 'worktree' },
      'test-suite': { capacity: 1, kind: 'semaphore' },
    },
    gates: { unit: { cmd: 'true', requires: ['test-suite'] } },
    nodes: [
      { id: 'a', name: 'A', prompt_ref: 'plan.md#a', gates: ['unit'] },
      {
        id: 'b',
        name: 'B',
        prompt_ref: 'plan.md#b',
        depends_on: [{ node: 'a', artifact: "a's model" }],
      },
    ],
    pipelines: { solo: SOLO, gated: GATED },
  })
}

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

interface ControlCall {
  readonly op: string
  readonly nodeId: string
  readonly arg: unknown
}

/** A `RunControl` that records instead of running. Requirement 5's stand-in. */
function recordingControl(): RunControl & { readonly calls: ControlCall[] } {
  const calls: ControlCall[] = []
  const record = (op: string) => (nodeId: string, arg?: unknown) => {
    calls.push({ op, nodeId, arg: arg ?? null })
  }
  return {
    calls,
    statuses: { a: 'running', b: 'pending' },
    answer: record('answer'),
    addContext: record('addContext'),
    redirect: record('redirect'),
    // The second argument of these two is the actor, not a payload.
    pause: (nodeId) => record('pause')(nodeId),
    abortNode: (nodeId) => record('abortNode')(nodeId),
    freshSession: (nodeId) => record('freshSession')(nodeId),
    question: (nodeId) =>
      nodeId === 'a'
        ? { question: 'Ship it?', kind: 'confirm' as const, context: { diffRef: 'phase/a' } }
        : undefined,
  }
}

interface Rig {
  readonly daemon: Daemon
  readonly journal: Journal
  readonly pools: ResourcePools
  readonly agentLeases: AgentLeaseBroker
  readonly control: RunControl & { readonly calls: ControlCall[] }
  readonly dir: string
  readonly warnings: string[]
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function rig(
  options: {
    readonly host?: string
    readonly workflow?: Workflow
    readonly uiDir?: string
    /** Shortened so a test can reach the "still queued" answer in milliseconds. */
    readonly leaseWaitMs?: number
  } = {},
): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-'))
  const journal = openJournal(dir)
  const workflow = options.workflow ?? makeWorkflow()
  journal.createRun(RUN_ID, workflow)

  const pools = new ResourcePools(workflow.resources, { agingMs: 0 })
  const agentLeases = new AgentLeaseBroker(pools, journal, RUN_ID)
  const control = recordingControl()
  const warnings: string[] = []
  const daemon = await startDaemon({
    journal,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.uiDir === undefined ? {} : { uiDir: options.uiDir }),
    pollMs: 5,
    ...(options.leaseWaitMs === undefined ? {} : { leaseWaitMs: options.leaseWaitMs }),
    warn: (message) => warnings.push(message),
    // A monitor over the mock harness: the endpoint's contract is that it
    // answers from the journal, which is testable; what a real model would say
    // is not.
    //
    // The journal is not optional here any more, and it used to be missing.
    // The answer used to come back on the POST, so a monitor that recorded
    // nothing still looked like it worked; now the conversation *is* the
    // answer, and one built without a journal is one whose replies go nowhere.
    monitorFor: () =>
      new Monitor({
        adapter: new MockAdapter({ id: 'claude-code' }),
        model: 'dear',
        cwd: journal.root,
        journal,
      }),
  })
  daemon.register({
    runId: RUN_ID,
    control,
    pools,
    admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
    agentLeases,
  })

  cleanups.push(async () => {
    agentLeases.close()
    await daemon.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { daemon, journal, pools, agentLeases, control, dir, warnings }
}

interface Result {
  readonly status: number
  readonly body: unknown
}

async function call(
  daemon: Daemon,
  path: string,
  options: {
    readonly method?: string
    readonly token?: string | null
    readonly body?: unknown
    readonly raw?: string
  } = {},
): Promise<Result> {
  const token = options.token === undefined ? daemon.token : options.token
  const response = await fetch(`${daemon.url}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
  })
  return { status: response.status, body: await response.json() }
}

type Connection = { readonly socket: WebSocket; readonly frames: Frame[] } | { readonly status: number }

/** Resolves with a live socket, or with the HTTP status the handshake was refused with. */
function connect(daemon: Daemon, query: string): Promise<Connection> {
  return new Promise<Connection>((resolve, reject) => {
    const socket = new WebSocket(`${daemon.url}/ws${query}`)
    const frames: Frame[] = []
    socket.on('message', (data) => frames.push(FrameSchema.parse(JSON.parse(String(data)))))
    socket.once('open', () => {
      cleanups.push(() => {
        socket.close()
      })
      resolve({ socket, frames })
    })
    socket.once('unexpected-response', (request, response) => {
      response.resume()
      request.destroy()
      resolve({ status: response.statusCode ?? 0 })
    })
    socket.once('error', reject)
  })
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls `read` until it returns a value. Nothing here waits on a fixed delay. */
async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = read()
    if (value !== undefined) return value
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ---------------------------------------------------------------------------
// 1: the token
// ---------------------------------------------------------------------------

describe('token auth', () => {
  it('rejects an HTTP request with no token', async () => {
    const r = await rig()
    const result = await call(r.daemon, '/api/runs', { token: null })

    expect(result.status).toBe(401)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('unauthorized')
  })

  it('rejects a WebSocket upgrade with no token, at the handshake', async () => {
    const r = await rig()
    const connection = await connect(r.daemon, `?run=${RUN_ID}`)

    // No socket was ever handed out: the protocol switch did not happen.
    expect(connection).toEqual({ status: 401 })
  })

  it('rejects a wrong token on both transports', async () => {
    const r = await rig()

    expect((await call(r.daemon, '/api/runs', { token: 'not-the-token' })).status).toBe(401)
    expect(await connect(r.daemon, `?run=${RUN_ID}&token=not-the-token`)).toEqual({ status: 401 })
  })

  it('accepts the right token on both transports', async () => {
    const r = await rig()

    expect((await call(r.daemon, '/api/runs')).status).toBe(200)
    const connection = await connect(r.daemon, `?run=${RUN_ID}&token=${r.daemon.token}`)
    expect('socket' in connection).toBe(true)
  })

  it('mints a token from crypto randomness, and never repeats one', async () => {
    const first = await rig()
    const second = await rig()

    expect(first.daemon.token).not.toBe(second.daemon.token)
    // 256 bits, base64url: 43 characters, and no padding or reserved bytes.
    expect(first.daemon.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('requires the token on unknown paths too, so 404s cannot probe the surface', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/nope', { token: null })).status).toBe(401)
    expect((await call(r.daemon, '/api/nope')).status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// 2: the response contract
// ---------------------------------------------------------------------------

describe('snapshots', () => {
  it('lists runs', async () => {
    const r = await rig()
    const result = await call(r.daemon, '/api/runs')

    const listed = RunListResponseSchema.parse(result.body)
    expect(listed.runs).toHaveLength(1)
    expect(listed.runs[0]).toMatchObject({
      runId: RUN_ID,
      workflowId: 'daemon-flow',
      status: 'running',
      baseBranch: 'main',
      endedAt: null,
    })
  })

  it('serves a run snapshot: nodes, pool occupancy, gate queue and harness state', async () => {
    const r = await rig()
    // One node holding a lane and the gate pool, as the scheduler would leave it.
    const lease = await r.pools.acquire(['lane', 'test-suite'])
    r.journal.acquireLease('lane', 'a')
    r.journal.acquireLease('test-suite', 'a')

    const result = await call(r.daemon, `/api/runs/${RUN_ID}`)
    expect(result.status).toBe(200)
    const snapshot = RunSnapshotSchema.parse(result.body)

    expect(snapshot.nodes.map((node) => [node.nodeId, node.status, node.wave])).toEqual([
      ['a', 'pending', 1],
      ['b', 'pending', 2],
    ])

    // §10's graph: display names, waves and the dependency edges with the
    // artifact they are labelled with, all out of the frozen workflow.
    expect(snapshot.nodes.map((node) => [node.nodeId, node.name])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
    ])
    expect(snapshot.edges).toEqual([{ from: 'a', to: 'b', artifact: "a's model" }])
    // The waves are the ones the run was registered with, not a second count.
    expect(snapshot.nodes.map((node) => node.wave)).toEqual(
      r.journal.nodes(RUN_ID).map((node) => node.wave),
    )

    expect(snapshot.resources).toEqual([
      { id: 'lane', kind: 'worktree', capacity: 2, held: 1, holders: ['a'] },
      { id: 'test-suite', kind: 'semaphore', capacity: 1, held: 1, holders: ['a'] },
    ])
    expect(snapshot.gateQueue).toEqual({
      waiting: 0,
      holders: [{ resource: 'test-suite', nodeId: 'a', acquiredAt: expect.any(Number) }],
    })
    expect(snapshot.harnesses).toEqual([
      {
        id: HARNESS,
        ceiling: 4,
        inFlight: 1,
        wakeAt: null,
        capabilities: new ClaudeCodeAdapter().capabilities,
      },
    ])
    lease.release()
  })

  it('serves a node’s changes, and an empty description for a node with no branch', async () => {
    const r = await rig()

    const unassigned = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/changes`)
    expect(unassigned.status).toBe(200)
    expect(NodeChangesSchema.parse(unassigned.body)).toEqual({
      runId: RUN_ID,
      nodeId: 'a',
      branch: null,
      baseBranch: null,
      lane: null,
      source: 'none',
      files: [],
      totals: { files: 0, additions: 0, deletions: 0 },
      patch: null,
      truncated: false,
    })

    // Assigned, but the store sits in a directory that is not a repository
    // and the branch exists nowhere: git has nothing to say, and that is a
    // 200 saying so rather than a 500. The ref still rides along.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'node_assigned',
      payload: { lane: 'run-1-lane-1', branch: 'phase/a', base_branch: 'main' },
    })
    const assigned = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/changes?patch=true`)
    expect(assigned.status).toBe(200)
    expect(NodeChangesSchema.parse(assigned.body)).toMatchObject({
      branch: 'phase/a',
      baseBranch: 'main',
      lane: 'run-1-lane-1',
      source: 'none',
      files: [],
    })

    expect((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/zz/changes`)).status).toBe(404)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/changes?patch=yes`)).status).toBe(400)
  })

  describe('a node’s processes', () => {
    const running = {
      pid: 4321,
      kind: 'agent' as const,
      mode: 'background' as const,
      command: 'make test',
      gateId: null,
      startedAt: 1_700_000_000_000,
      descendants: 3,
    }
    const live = async () => {
      const r = await rig()
      const stops: [string, number][] = []
      r.daemon.register({
        runId: RUN_ID,
        control: runControl({ statuses: {}, answer: () => {} }),
        pools: r.pools,
        admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
        processes: {
          list: async () => [running],
          stop: async (nodeId, pid) => {
            stops.push([nodeId, pid])
            return pid === running.pid ? { stopped: true, process: running } : { stopped: false }
          },
        },
      })
      return { r, stops }
    }

    it('lists them on the node detail while the run is live, and null when it is not', async () => {
      const { r } = await live()
      const detail = NodeDetailSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body)
      expect(detail.processes).toEqual([running])

      const idle = await rig()
      const offline = NodeDetailSchema.parse((await call(idle.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body)
      expect(offline.processes).toBeNull()
    })

    it('stops one of them, journals it without its command, and refuses a pid that is not the node’s', async () => {
      const { r, stops } = await live()
      const stopped = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/processes/4321/stop`, { method: 'POST', body: {} })
      expect(stopped.status).toBe(200)
      expect(stops).toEqual([['a', 4321]])
      const event = r.journal.events(RUN_ID).find((entry) => entry.type === 'process_stopped')
      expect(event?.payload).toEqual({ pid: 4321, kind: 'agent', mode: 'background' })

      const other = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/processes/1/stop`, { method: 'POST', body: {} })
      expect(other.status).toBe(404)
      expect(ErrorResponseSchema.parse(other.body).error).toBe('process_not_found')
    })
  })

  it('serves a node detail: transcript page, gate log and diff ref', async () => {
    const r = await rig()
    for (const index of [1, 2, 3]) {
      r.journal.appendTranscript(RUN_ID, 'a', { type: 'text', index })
    }
    writeFileSync(r.journal.gateLogPath(RUN_ID, 'a', 'unit'), 'FAIL tests/x\n')
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'node_assigned',
      payload: { lane: 'run-1-lane-1', branch: 'phase/a', base_branch: 'main' },
    })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'node_status',
      payload: { status: 'awaiting_human' },
    })

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a?limit=2`)
    const detail = NodeDetailSchema.parse(result.body)

    expect(detail.transcript).toEqual({
      stream: 'transcript',
      entries: [
        { type: 'text', index: 2 },
        { type: 'text', index: 3 },
      ],
    })
    // No journal row for this gate, only a log: the panel still lists it, and
    // says the only honest thing about a gate whose verdict nothing recorded.
    expect(detail.gates).toEqual([
      {
        gateId: 'unit',
        log: 'FAIL tests/x\n',
        status: 'running',
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        cached: false,
        runs: 0,
      },
    ])
    expect(detail.diff).toEqual({ branch: 'phase/a', baseBranch: 'main', lane: 'run-1-lane-1' })
    expect(detail.question).toEqual({
      question: 'Ship it?',
      kind: 'confirm',
      context: { diffRef: 'phase/a' },
    })
  })

  it('folds a gate’s journal rows to its latest attempt, and reads a live one as running', async () => {
    const r = await rig()
    writeFileSync(r.journal.gateLogPath(RUN_ID, 'a', 'unit'), 'FAIL tests/x\n')

    // Two closed attempts and a third still open — the fix-loop shape. The
    // panel must report the third, and count all three.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_started',
      payload: { gate: 'unit' },
    })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_result',
      payload: { gate: 'unit', exit_code: 1, status: 'failed', duration_ms: 4_000, cached: false },
    })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_started',
      payload: { gate: 'unit' },
    })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_result',
      payload: { gate: 'unit', exit_code: 0, status: 'passed', duration_ms: 9_000, cached: true },
    })

    const settled = NodeDetailSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body,
    ).gates[0]
    expect(settled?.status).toBe('passed')
    expect(settled?.durationMs).toBe(9_000)
    expect(settled?.cached).toBe(true)
    expect(settled?.runs).toBe(2)
    expect(settled?.finishedAt).not.toBe(null)

    // A start with nothing after it is the running state, and it drops the
    // settled attempt's duration rather than showing a finished number beside
    // a live clock.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_started',
      payload: { gate: 'unit' },
    })
    const live = NodeDetailSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body,
    ).gates[0]
    expect(live?.status).toBe('running')
    expect(live?.durationMs).toBe(null)
    expect(live?.finishedAt).toBe(null)
    expect(live?.startedAt).not.toBe(null)
    expect(live?.runs).toBe(2)
  })

  it('serves §15’s session decisions for the node, and only for that node', async () => {
    const r = await rig()
    // Typed as the journal's own payload, so a schema change breaks this test
    // rather than letting it keep asserting about a shape nothing writes.
    const decide = (
      nodeId: string,
      payload: Extract<NewEvent, { type: 'node_session' }>['payload'],
    ) => r.journal.append({ runId: RUN_ID, nodeId, type: 'node_session', payload })

    decide('a', { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' })
    decide('a', { slot: 'review', disposition: 'fresh', reason: 'no_prior_session' })
    // Another node's turn, to prove the query is scoped rather than filtered
    // after the fact — every node has a `main` slot and they are unrelated.
    decide('b', { slot: 'main', disposition: 'reused', session_id: 'other-node-session' })
    decide('a', { slot: 'main', disposition: 'reused', session_id: 'claude-code-session-1' })

    const detail = NodeDetailSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body,
    )

    // Oldest first: these rows only mean anything as a sequence.
    expect(detail.sessions.map((turn) => [turn.slot, turn.disposition])).toEqual([
      ['main', 'fresh'],
      ['review', 'fresh'],
      ['main', 'reused'],
    ])
    expect(detail.sessions[0]?.reason).toBe('no_prior_session')
    expect(detail.sessions[2]?.sessionId).toBe('claude-code-session-1')
    // A reused row carries no reason, and a cold one carries no id.
    expect(detail.sessions[2]?.reason).toBeUndefined()
    expect(detail.sessions[0]?.sessionId).toBeUndefined()
    expect(detail.sessions.some((turn) => turn.sessionId === 'other-node-session')).toBe(false)
  })

  it('serves the phase PR, null before one was attempted, and only an https URL as a link', async () => {
    const r = await rig()
    const detailOf = async () =>
      NodeDetailSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body)
    expect((await detailOf()).pullRequest).toBe(null)

    const pr = (payload: { opened: boolean; base: string; head: string; url?: string }) =>
      r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_pr', payload })
    pr({ opened: true, base: 'main', head: 'phase-a', url: 'https://github.com/acme/app/pull/9' })
    expect((await detailOf()).pullRequest).toEqual({
      opened: true,
      url: 'https://github.com/acme/app/pull/9',
      number: 9,
      reason: null,
    })

    // An integration PR journaled after it is not the phase's PR.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'node_pr',
      payload: {
        kind: 'integration',
        opened: true,
        base: 'main',
        head: 'integ-a',
        url: 'https://github.com/acme/app/pull/8',
      },
    })
    expect((await detailOf()).pullRequest?.number).toBe(9)

    // The latest phase row wins, and a URL the browser would act on is refused.
    pr({ opened: true, base: 'main', head: 'phase-a', url: 'javascript:alert(1)' })
    expect((await detailOf()).pullRequest?.url).toBe(null)
  })

  it('serves an empty session list for a node whose agents have not run', async () => {
    const r = await rig()
    const detail = NodeDetailSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body,
    )

    expect(detail.sessions).toEqual([])
  })

  it('rolls the run up: what reuse engaged, and what the prompts cost', async () => {
    const r = await rig()
    const decide = (
      nodeId: string,
      payload: Extract<NewEvent, { type: 'node_session' }>['payload'],
    ) => r.journal.append({ runId: RUN_ID, nodeId, type: 'node_session', payload })

    decide('a', { slot: 'main', disposition: 'fresh', reason: 'no_prior_session' })
    decide('a', { slot: 'main', disposition: 'reused', session_id: 's1' })
    decide('b', { slot: 'main', disposition: 'fresh', reason: 'final_fix_round' })

    // Two sessions' worth of usage, both reporting cache figures.
    r.journal.appendTranscript(RUN_ID, 'a', { type: 'session_started', sessionId: 's1' })
    r.journal.appendTranscript(RUN_ID, 'a', {
      type: 'usage',
      input: 1_000,
      output: 200,
      cacheRead: 9_000,
      cacheWrite: 500,
    })

    const body = RunUsageResponseSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/usage`)).body,
    )

    expect(body.reuse.turns).toBe(3)
    expect(body.reuse.reused).toBe(1)
    expect(body.reuse.fresh).toEqual([
      { reason: 'final_fix_round', count: 1 },
      { reason: 'no_prior_session', count: 1 },
    ])
    expect(body.inputTokens).toBe(1_000)
    expect(body.cache.status).toBe('complete')
    expect(body.cache).toMatchObject({ readTokens: 9_000, writeTokens: 500 })
  })

  it('says a silent harness is unreported rather than free, and rolls it up anyway', async () => {
    // The §15.6 rule, on the wire. A run whose harness reports no cost has an
    // unknown bill, not a zero one, and the browser must not be the layer that
    // decides which — so the status crosses instead of a bare number.
    const r = await rig()
    r.journal.appendTranscript(RUN_ID, 'a', { type: 'session_started', sessionId: 's1' })
    r.journal.appendTranscript(RUN_ID, 'a', { type: 'usage', input: 400, output: 90 })

    const body = RunUsageResponseSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/usage`)).body,
    )

    expect(body.cost.status).toBe('unreported')
    expect(body.cache.status).toBe('unreported')
    expect(body).not.toHaveProperty('cost.usd')
    // The tokens it *did* report are still counted.
    expect([body.inputTokens, body.outputTokens, body.sessions]).toEqual([400, 90, 1])
    // And a run that asked for no reuse reports no turns — not 0 of 0 reused.
    expect(body.reuse).toEqual({ turns: 0, reused: 0, fresh: [] })
  })

  it('404s the rollup for an unknown run', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/runs/nope/usage')).status).toBe(404)
  })

  it('404s an unknown run and an unknown node', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/runs/nope')).status).toBe(404)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/nope`)).status).toBe(404)
  })
})

describe('where the time went', () => {
  it('serves every integration step of the run, newest first, against its node', async () => {
    const r = await rig()
    const step = (nodeId: string, payload: Extract<NewEvent, { type: 'integration_step' }>['payload']) =>
      r.journal.append({ runId: RUN_ID, nodeId, type: 'integration_step', payload })
    step('a', { step: 'hold', state: 'started' })
    step('a', { step: 'merge', state: 'started', branch: 'main', incoming: 'a' })
    step('a', { step: 'merge', state: 'finished', outcome: 'ok' })
    step('a', { step: 'hold', state: 'finished', outcome: 'ok' })
    step('b', { step: 'hold', state: 'started' })
    step('b', { step: 'verify', state: 'started', gate: 'unit', log: '/l/unit.log' })

    const body = IntegrationHistoryResponseSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/integration`)).body,
    )
    expect(body.steps.map((row) => [row.nodeId, row.step, row.outcome])).toEqual([
      ['b', 'verify', null],
      ['a', 'merge', 'ok'],
    ])
    expect((await call(r.daemon, '/api/runs/nope/integration')).status).toBe(404)
  })

  it('serves the run’s analytics with the activities tagged by staffing, and says they are partial', async () => {
    const r = await rig()
    r.journal.append({ runId: RUN_ID, type: 'run_started', payload: { workflow_id: 'daemon-flow', base_branch: 'main' } })
    running(r, 'a')
    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_step', payload: { state: 'implement', attempt: 1 } })
    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'gate_started', payload: { gate: 'unit' } })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'gate_result',
      payload: { gate: 'unit', exit_code: 0, status: 'passed', duration_ms: 1_500, cached: false },
    })

    const body = RunAnalyticsResponseSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}/analytics`)).body)
    expect(body.partial).toBe(true)
    expect(body.status).toBe('running')
    expect(body.nodes.map((node) => [node.nodeId, node.harness, node.model, node.status])).toEqual([
      ['a', HARNESS, 'opus', 'running'],
      ['b', HARNESS, 'opus', 'pending'],
    ])
    expect(body.activities.map((row) => [row.node, row.kind, row.id, row.endedAt === null])).toEqual([
      ['a', 'step', 'implement', true],
      ['a', 'gate', 'unit', false],
    ])
    // The scheduling split rides along, from the same window.
    expect(body.nodes[0]?.inFlight).toBe(true)
    expect(body.nodes[0]?.split.spanMs).toBeGreaterThanOrEqual(0)
    expect(body.laneIdleness.capacity).toBe(2)
    expect((await call(r.daemon, '/api/runs/nope/analytics')).status).toBe(404)
  })

  it('serves the post-mortem once the run wrote one, and says when there is none', async () => {
    const r = await rig()
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/postmortem`)).status).toBe(404)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/postmortem`)).body).toMatchObject({ error: 'no_postmortem' })

    r.journal.append({ runId: RUN_ID, type: 'run_started', payload: { workflow_id: 'daemon-flow', base_branch: 'main' } })
    running(r, 'a', 'b')
    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'done' } })
    r.journal.append({ runId: RUN_ID, nodeId: 'b', type: 'node_status', payload: { status: 'done' } })
    r.journal.append({ runId: RUN_ID, type: 'run_ended', payload: { status: 'done' } })
    writePostMortem(r.journal.root, postMortem(r.journal, RUN_ID, { integration: [] }))

    const { status, body } = await call(r.daemon, `/api/runs/${RUN_ID}/postmortem`)
    expect(status).toBe(200)
    expect(PostMortemSchema.parse(body)).toMatchObject({ run_id: RUN_ID, run: { status: 'done', node_count: 2 } })
    expect((await call(r.daemon, '/api/runs/nope/postmortem')).status).toBe(404)
  })
})

/**
 * Marks nodes `running`, as the scheduler does on dispatch. The lease and gate
 * routes serve only a running node: anything else asking is a leftover of a
 * session that has ended.
 */
function running(r: Rig, ...nodes: string[]): void {
  for (const nodeId of nodes) {
    r.journal.append({ runId: RUN_ID, nodeId, type: 'node_status', payload: { status: 'running' } })
  }
}

describe('agent-held leases', () => {
  it('holds the request until the shared pool grants it, then releases idempotently', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    const firstResult = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    expect(firstResult.status).toBe(201)
    const first = AgentLeaseGrantSchema.parse(firstResult.body)
    expect(r.pools.held('test-suite')).toBe(1)

    const waiting = call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })
    await until(() => (r.pools.waiting === 1 ? true : undefined), 'lease waiter')

    expect(
      (
        await call(r.daemon, `/api/runs/${RUN_ID}/leases/${first.leaseId}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(200)
    const secondResult = await waiting
    expect(secondResult.status).toBe(201)
    const second = AgentLeaseGrantSchema.parse(secondResult.body)
    expect(r.journal.leases()[0]).toMatchObject({
      holder_node: 'b',
      lease_id: second.leaseId,
      expires_at: second.expiresAt,
    })

    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${second.leaseId}`, { method: 'DELETE' })
    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${second.leaseId}`, { method: 'DELETE' })
    expect(r.pools.held('test-suite')).toBe(0)
    expect(r.journal.leases()).toEqual([])
  })

  /**
   * A wait longer than one hop is answered rather than held. The client loops;
   * what matters here is that answering costs `b` nothing. The queue entry
   * stays, and the `waitToken` is how the next POST says "that one is mine"
   * instead of arriving as a stranger at the back of the line.
   */
  it('answers "still queued" and parks the wait rather than dropping it', async () => {
    const r = await rig({ leaseWaitMs: 20 })
    running(r, 'a', 'b')
    const held = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    expect(held.status).toBe(201)

    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })

    expect(queued.status).toBe(202)
    const ticket = AgentLeaseWaitingSchema.parse(queued.body)
    expect(r.pools.waiting).toBe(1)
    expect(r.pools.held('test-suite')).toBe(1)

    // Hopping again on the same token rejoins that one entry: still one waiter,
    // and the same ticket back.
    const again = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b', waitToken: ticket.waitToken },
    })
    expect(again.status).toBe(202)
    expect(AgentLeaseWaitingSchema.parse(again.body).waitToken).toBe(ticket.waitToken)
    expect(r.pools.waiting).toBe(1)
  })

  /**
   * The regression that motivated `waitToken`, end to end over the API.
   *
   * `b` asks first but waits over HTTP, so its wait is served in hops; `c`
   * asks second and waits in-process, the way the scheduler's gate does. When
   * a hop meant leaving the pool queue and re-entering at the tail, `c` took
   * the slot `b` had been queued for — and since a gate run holds a semaphore
   * far longer than one hop, `b` could lose that race again on every hop with
   * nothing bounding it. Aging is off in this rig, so this asserts plain
   * arrival order: the thing that broke was position, not the aging clock.
   */
  it('does not let a later in-process waiter overtake an agent between hops', async () => {
    const r = await rig({ leaseWaitMs: 20 })
    running(r, 'a', 'b')

    const holder = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    expect(holder.status).toBe(201)
    const held = AgentLeaseGrantSchema.parse(holder.body)

    // `b` asks first, over HTTP, and is told to come back.
    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })
    expect(queued.status).toBe(202)
    const ticket = AgentLeaseWaitingSchema.parse(queued.body)

    // `c` asks second, in-process, and stays. `acquire` queues synchronously,
    // so there is nothing to wait for before the slot is released.
    let overtook = false
    const inProcess = r.pools.acquire(['test-suite']).then((lease) => {
      overtook = true
      return lease
    })

    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${held.leaseId}`, { method: 'DELETE' })
    await until(() => (r.pools.held('test-suite') === 1 ? true : undefined), 'the slot to be taken')

    // The slot belongs to whoever asked first, and hopping is not asking again.
    expect(overtook).toBe(false)

    const rejoin = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b', waitToken: ticket.waitToken },
    })
    expect(rejoin.status).toBe(201)
    const grant = AgentLeaseGrantSchema.parse(rejoin.body)

    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${grant.leaseId}`, { method: 'DELETE' })
    ;(await inProcess).release()
  })

  it('renews a live lease and refuses lane self-deadlocks and unknown holders', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    const acquired = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    const lease = AgentLeaseGrantSchema.parse(acquired.body)
    const renewed = await call(r.daemon, `/api/runs/${RUN_ID}/leases/${lease.leaseId}`, {
      method: 'PUT',
    })
    expect(renewed.status).toBe(200)
    expect(AgentLeaseGrantSchema.parse(renewed.body).expiresAt).toBeGreaterThanOrEqual(
      lease.expiresAt,
    )

    const lane = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['lane'], holderNode: 'a' },
    })
    expect(lane.status).toBe(400)
    expect(ErrorResponseSchema.parse(lane.body).error).toBe('invalid_resource')

    const holder = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'ghost' },
    })
    expect(holder.status).toBe(400)
    expect(ErrorResponseSchema.parse(holder.body).error).toBe('invalid_holder')
  })

  /**
   * Both edges reach a watching client, over the socket, without anything else
   * being journalled to carry them.
   *
   * This is the whole point of the event. The `leases` row was always written
   * and the snapshot always reported it correctly — but the browser re-reads
   * the snapshot when a frame arrives, so a holder set that changed with no
   * frame behind it changed where nobody was looking. Asserted end to end
   * because the defect lived in the gap between the two: a unit test on the
   * broker proves a row was appended, not that a connected client was told.
   */
  it('tells a connected client when an agent takes a lease and when it drops it', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    const connection = await connect(r.daemon, `?run=${RUN_ID}&token=${r.daemon.token}`)
    if (!('socket' in connection)) throw new Error('handshake refused')
    await until(() => (connection.frames.length > 0 ? true : undefined), 'the backlog frame')

    const leaseEvents = () =>
      connection.frames
        .flatMap((frame) => EventFrameSchema.parse(frame).events)
        .filter((event) => event.type === 'agent_lease')

    const acquired = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    const lease = AgentLeaseGrantSchema.parse(acquired.body)

    await until(() => (leaseEvents().length === 1 ? true : undefined), 'the acquire frame')
    expect(leaseEvents()[0]).toMatchObject({
      nodeId: 'a',
      type: 'agent_lease',
      payload: { phase: 'acquired', lease_id: lease.leaseId, resources: ['test-suite'] },
    })

    // A renewal is a heartbeat on a lease already announced. It must not put a
    // frame on the wire, or a long command buries the run's log in its own
    // liveness checks and every one of them costs the browser a snapshot read.
    expect(
      (await call(r.daemon, `/api/runs/${RUN_ID}/leases/${lease.leaseId}`, { method: 'PUT' }))
        .status,
    ).toBe(200)

    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${lease.leaseId}`, { method: 'DELETE' })
    await until(() => (leaseEvents().length === 2 ? true : undefined), 'the release frame')
    expect(leaseEvents()[1]).toMatchObject({
      nodeId: 'a',
      payload: { phase: 'released', lease_id: lease.leaseId, resources: ['test-suite'] },
    })

    // Exactly two: the renewal above contributed nothing, and the second
    // DELETE below is idempotent in the record as well as in the pool.
    await call(r.daemon, `/api/runs/${RUN_ID}/leases/${lease.leaseId}`, { method: 'DELETE' })
    expect(leaseEvents()).toHaveLength(2)

    // §11: pool ids and a lease id, beside the node id the event is keyed by.
    // Asserted as the whole key set, so a field added later that carried a
    // command line fails here rather than slipping past a substring check.
    expect(leaseEvents().map((event) => Object.keys(event.payload as object).sort())).toEqual([
      ['lease_id', 'phase', 'resources'],
      ['lease_id', 'phase', 'resources'],
    ])
  })
})

// ---------------------------------------------------------------------------
// 3: request validation
// ---------------------------------------------------------------------------

/**
 * The endpoint behind `vinta-ai-maestro gate`.
 *
 * What is asserted here is the *door*, not the gate: that it takes an id and
 * never a command, that it checks the id and the holder against the frozen
 * workflow and the journal before anything runs, and that a red gate comes back
 * as a result rather than as an error. What happens behind it — the cache, the
 * pools, the lane — is `agent-gates.test.ts`'s.
 */
describe('who a lease or gate is waiting on, and when nobody is', () => {
  it('names each holder of the resource in a queued answer', async () => {
    const r = await rig({ leaseWaitMs: 20 })
    running(r, 'a', 'b')
    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_assigned', payload: { lane: 'run-1-lane-1' } })
    const held = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a', turn: 'turn-a', pid: 4242 },
    })
    expect(held.status).toBe(201)

    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b', pid: 5151 },
    })

    expect(queued.status).toBe(202)
    expect(AgentLeaseWaitingSchema.parse(queued.body).holders).toEqual([
      { resource: 'test-suite', node: 'a', lane: 'run-1-lane-1', via: 'with', pid: 4242 },
    ])
  })

  it('names a phase’s own gate step, which holds the pool through the scheduler', async () => {
    const r = await rig({ leaseWaitMs: 20 })
    running(r, 'a', 'b')
    // What the scheduler does around a `run_gate`: the pool, and the row.
    const lease = await r.pools.acquire(['test-suite'])
    r.journal.acquireLease('test-suite', 'a')

    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })

    expect(AgentLeaseWaitingSchema.parse(queued.body).holders).toEqual([
      { resource: 'test-suite', node: 'a', lane: null, via: 'gate_step' },
    ])
    lease.release()
  })

  /**
   * Agents background `with … &` and end the turn; the process is reparented
   * and keeps asking. A node that is not running has no turn for it to serve.
   */
  it('refuses a node that is not running', async () => {
    const r = await rig()
    running(r, 'a')
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })
    expect(result).toMatchObject({ status: 409, body: { error: 'holder_not_running' } })
    expect(r.pools.waiting).toBe(0)
  })

  it('refuses a session that has ended, and takes back the lease it held', async () => {
    const r = await rig()
    running(r, 'a')
    const held = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a', turn: 'turn-1' },
    })
    const lease = AgentLeaseGrantSchema.parse(held.body)

    r.agentLeases.endTurn('a', 'turn-1')

    expect(r.pools.held('test-suite')).toBe(0)
    const renewed = await call(r.daemon, `/api/runs/${RUN_ID}/leases/${lease.leaseId}`, { method: 'PUT' })
    expect(renewed).toMatchObject({ status: 409, body: { error: 'lease_expired' } })
    const again = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a', turn: 'turn-1' },
    })
    expect(again).toMatchObject({ status: 409, body: { error: 'turn_ended' } })
  })

  it('answers a queued client with the pause, so its turn can end', async () => {
    const r = await rig({ leaseWaitMs: 20 })
    running(r, 'a', 'b')
    await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'a' },
    })
    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b' },
    })
    const ticket = AgentLeaseWaitingSchema.parse(queued.body)

    r.agentLeases.halt('run_pausing')

    expect(r.pools.waiting).toBe(0)
    const answered = await call(r.daemon, `/api/runs/${RUN_ID}/leases`, {
      method: 'POST',
      body: { resources: ['test-suite'], holderNode: 'b', waitToken: ticket.waitToken },
    })
    expect(answered).toMatchObject({ status: 409, body: { error: 'run_pausing' } })
  })

  it('says which of its own leases a refused gate is waiting on', async () => {
    const r = await rig()
    running(r, 'a')
    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_assigned', payload: { lane: 'run-1-lane-1' } })
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      agentGates: {
        hop: async () => {
          throw new AgentGateRefusal('holds_required:test-suite', [
            { leaseId: 'lease-1', holderNode: 'a', resources: ['test-suite'], turn: 'turn-1', pid: 4242 },
          ])
        },
      },
    })

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a', turn: 'turn-1' },
    })

    expect(result.status).toBe(409)
    expect(result.body).toEqual({
      error: 'holds_required:test-suite',
      issues: null,
      holders: [{ resource: 'test-suite', node: 'a', lane: 'run-1-lane-1', via: 'with', pid: 4242 }],
    })
  })

  it('names who holds a queued gate’s pools, and says running once it runs', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    let state: 'queued' | 'running' = 'queued'
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      agentGates: {
        hop: async (gateId) => ({ waiting: true, gateId, state }),
        running: () => [{ holderNode: 'b', gateId: 'unit', requires: ['test-suite'] }],
      },
    })

    const queued = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a' },
    })
    expect(queued.status).toBe(202)
    expect(queued.body).toEqual({
      waiting: true,
      gateId: 'unit',
      state: 'queued',
      holders: [{ resource: 'test-suite', node: 'b', lane: null, via: 'gate', gate: 'unit' }],
    })

    state = 'running'
    const started = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a' },
    })
    expect(started.body).toEqual({ waiting: true, gateId: 'unit', state: 'running' })
  })
})

describe('gates run for an agent', () => {
  /**
   * Records what it was asked for; the broker's own behaviour is tested
   * elsewhere. `waiting` makes it answer "still running" instead, which is the
   * one thing about the door that only the door can be asked.
   */
  const recordingGates = (options: { readonly waiting?: boolean } = {}) => {
    const calls: { gateId: string; holderNode: string }[] = []
    return {
      calls,
      hop: async (gateId: string, holderNode: string) => {
        calls.push({ gateId, holderNode })
        if (options.waiting === true) return { waiting: true as const, gateId, state: 'running' as const }
        return {
          gateId,
          status: 'failed',
          exitCode: 1,
          cached: false,
          logRef: '/runs/run-1/nodes/a/gates/unit.log',
        }
      },
    }
  }

  it('runs the named gate for the asking node and returns its verdict', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    const gates = recordingGates()
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      agentGates: gates,
    })

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a' },
    })

    // A failing gate is a `200` carrying a non-zero exit code. It is an answer,
    // not a transport failure, and a client that conflated the two would treat
    // "the suite is red" as "ask again".
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ gateId: 'unit', exitCode: 1, cached: false })
    expect(gates.calls).toEqual([{ gateId: 'unit', holderNode: 'a' }])
  })

  it('answers 202 rather than holding the request open while the gate runs', async () => {
    // The distinction the whole wait rests on. A gate that is still going is
    // not an error and not a verdict: it is "come back", and it must be
    // spelled so that no client can read it as either. Held open instead, this
    // request outlived Node's own five-minute ceiling on a response header and
    // the CLI reported a daemon it could not reach — about a gate that was
    // running perfectly well.
    const r = await rig()
    running(r, 'a', 'b')
    const gates = recordingGates({ waiting: true })
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      agentGates: gates,
    })

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a' },
    })

    expect(result.status).toBe(202)
    expect(result.body).toEqual({ waiting: true, gateId: 'unit', state: 'running' })
    // No exit code anywhere in it: a waiting answer that carried one would be
    // a verdict on a gate that has not finished.
    expect(result.body).not.toHaveProperty('exitCode')
  })

  it('refuses an undeclared gate, a node that is not the run’s, and a body carrying a command', async () => {
    const r = await rig()
    running(r, 'a', 'b')
    const gates = recordingGates()
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      agentGates: gates,
    })

    const unknown = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'nope', holderNode: 'a' },
    })
    expect(unknown.status).toBe(400)
    expect(unknown.body).toMatchObject({ error: 'unknown_gate' })

    const holder = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'ghost' },
    })
    expect(holder.status).toBe(400)
    expect(holder.body).toMatchObject({ error: 'invalid_holder' })

    // The strict object is what makes "by id, never by command" a property of
    // the wire rather than of the CLI's good manners.
    const smuggled = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a', cmd: 'echo green' },
    })
    expect(smuggled.status).toBe(400)
    expect(smuggled.body).toMatchObject({ error: 'invalid_request' })

    // None of the three reached the runner.
    expect(gates.calls).toEqual([])
  })

  it('says so rather than pretending when the host offers no gates', async () => {
    // The default rig registers no `agentGates` — a read-only or injected host.
    const r = await rig()
    running(r, 'a', 'b')

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/gates`, {
      method: 'POST',
      body: { gate: 'unit', holderNode: 'a' },
    })

    expect(result.status).toBe(501)
    expect(result.body).toMatchObject({ error: 'gates_unavailable' })
  })
})

describe('POST /api/runs/:runId/permission (§17.6)', () => {
  const register = (r: Awaited<ReturnType<typeof rig>>, judge?: PermissionJudgePort): void => {
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      ...(judge === undefined ? {} : { permissionJudge: judge }),
    })
  }

  it('relays the judge for a node of the run', async () => {
    const r = await rig()
    const asked: unknown[] = []
    register(r, {
      judge: async (request) => {
        asked.push(request)
        return { allow: false, reason: 'judged unsafe' }
      },
    })
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/permission`, {
      method: 'POST',
      body: { holderNode: 'a', tool: 'Bash', input: { command: 'rm -rf ~' }, cwd: '/lane' },
    })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ allow: false, reason: 'judged unsafe' })
    expect(asked).toEqual([{ holderNode: 'a', tool: 'Bash', input: { command: 'rm -rf ~' }, cwd: '/lane' }])
  })

  it('refuses a node that is not the run’s, and a run with no judge', async () => {
    const r = await rig()
    register(r, { judge: async () => ({ allow: true, reason: '' }) })
    const ghost = await call(r.daemon, `/api/runs/${RUN_ID}/permission`, {
      method: 'POST',
      body: { holderNode: 'ghost', tool: 'Bash', input: null, cwd: '' },
    })
    expect(ghost.status).toBe(400)

    const bare = await rig()
    register(bare)
    const none = await call(bare.daemon, `/api/runs/${RUN_ID}/permission`, {
      method: 'POST',
      body: { holderNode: 'a', tool: 'Bash', input: null, cwd: '' },
    })
    expect(none.status).toBe(501)
    expect(none.body).toMatchObject({ error: 'judge_unavailable' })
  })
})

describe('request validation', () => {
  const cases = [
    { path: 'context', body: {}, path_: 'text' },
    { path: 'context', body: { text: '' }, path_: 'text' },
    { path: 'redirect', body: { instruction: 42 }, path_: 'instruction' },
    { path: 'answer', body: { answer: { nested: true } }, path_: 'answer' },
    { path: 'pause', body: { unexpected: 1 }, path_: '' },
  ] as const

  for (const testCase of cases) {
    it(`locates a malformed body for ${testCase.path}`, async () => {
      const r = await rig()
      const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/${testCase.path}`, {
        method: 'POST',
        body: testCase.body,
      })

      expect(result.status).toBe(400)
      const error = ErrorResponseSchema.parse(result.body)
      expect(error.error).toBe('invalid_request')
      expect(error.issues?.[0]?.path).toBe(testCase.path_)
      expect(r.control.calls).toEqual([])
    })
  }

  it('rejects a body that is not JSON at all', async () => {
    const r = await rig()
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/context`, {
      method: 'POST',
      raw: '{not json',
    })

    expect(result.status).toBe(400)
    expect(ErrorResponseSchema.parse(result.body).issues?.[0]?.code).toBe('invalid_json')
  })

  it('never echoes the offending value back', async () => {
    const r = await rig()
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/pause`, {
      method: 'POST',
      body: { 'patient-record-42': 'contents' },
    })

    expect(JSON.stringify(result.body)).not.toContain('patient-record-42')
    expect(JSON.stringify(result.body)).not.toContain('contents')
  })

  it('rejects a malformed query on the node detail', async () => {
    const r = await rig()
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a?limit=0`)

    expect(result.status).toBe(400)
    expect(ErrorResponseSchema.parse(result.body).issues?.[0]?.path).toBe('limit')
  })
})

// ---------------------------------------------------------------------------
// 4: the five operations of §9
// ---------------------------------------------------------------------------

describe('§9 operations', () => {
  const operations = [
    { path: 'context', body: { text: 'try the other index' }, op: 'addContext', arg: 'try the other index' },
    { path: 'redirect', body: { instruction: 'use a migration' }, op: 'redirect', arg: 'use a migration' },
    { path: 'pause', body: {}, op: 'pause', arg: null },
    { path: 'abort', body: {}, op: 'abortNode', arg: null },
    { path: 'fresh', body: {}, op: 'freshSession', arg: null },
  ] as const

  for (const operation of operations) {
    it(`${operation.op} reaches the run's control`, async () => {
      const r = await rig()
      const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/${operation.path}`, {
        method: 'POST',
        body: operation.body,
      })

      expect(result.status).toBe(200)
      expect(OkResponseSchema.parse(result.body)).toEqual({ ok: true })
      expect(r.control.calls).toEqual([{ op: operation.op, nodeId: 'a', arg: operation.arg }])
    })
  }

  it('says when an operation did nothing, rather than an ok', async () => {
    // `POST …/pause` on a node that was not running answered `{ok: true}`,
    // and the operator took the unattended retry as stopped.
    const r = await rig()
    r.daemon.register({
      runId: RUN_ID,
      control: runControl({ statuses: {}, answer: () => {}, pause: () => 'ignored' }),
      pools: r.pools,
      admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
    })

    const paused = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/pause`, { method: 'POST', body: {} })
    expect(paused.status).toBe(200)
    expect(OperationResponseSchema.parse(paused.body)).toEqual({ ok: true, delivery: 'ignored' })
  })

  it('forwards an answer as the guard context human.answer (§9.1)', async () => {
    const r = await rig()
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      body: { answer: 'ship' },
    })

    expect(result.status).toBe(200)
    expect(r.control.calls).toEqual([
      { op: 'answer', nodeId: 'a', arg: { human: { answer: 'ship' } } },
    ])
  })

  /**
   * An operator answering a moment after `--retry-after` did got a bare
   * `409 operation_failed`, with no hint the question was already gone.
   */
  it('says who already answered a question an answer came too late for', async () => {
    const r = await rig()
    const control = runControl({
      statuses: {},
      answer: () => {
        throw Object.assign(new Error('node "a" is not awaiting an answer'), { name: 'NotAwaitingAnswer' })
      },
    })
    r.daemon.register({
      runId: RUN_ID,
      control,
      pools: r.pools,
      admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
    })
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'human_answered',
      payload: { effect_id: 'retry:a:3', answer: 'retry', unattended: true },
    })

    const answered = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      body: { answer: 'retry' },
    })
    expect(answered.status).toBe(409)
    const body = ErrorResponseSchema.parse(answered.body)
    expect(body.error).toBe('not_awaiting_answer')
    expect(body.issues?.[0]?.message).toMatch(/already answered "retry" unattended, by the --retry-after timer at /)
  })

  it('reports a refused operation as a code, with no message from below', async () => {
    const r = await rig()
    const control = runControl({
      statuses: {},
      answer: () => {
        throw new Error('node "a" is not awaiting an answer')
      },
    })
    r.daemon.register({
      runId: RUN_ID,
      control,
      pools: r.pools,
      admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
    })

    const answered = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      body: { answer: true },
    })
    expect(answered.status).toBe(409)
    expect(ErrorResponseSchema.parse(answered.body)).toEqual({
      error: 'operation_failed',
      issues: null,
    })

    // A verb the host never wired up refuses rather than reporting success.
    const paused = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/pause`, {
      method: 'POST',
      body: {},
    })
    expect(paused.status).toBe(409)
    // So does an optional one it does not have.
    const fresh = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/fresh`, { method: 'POST', body: {} })
    expect(fresh.status).toBe(409)
  })
})

// ---------------------------------------------------------------------------
// 5: the event stream
// ---------------------------------------------------------------------------

describe('event stream', () => {
  it('delivers the backlog and then live events', async () => {
    const r = await rig()
    const connection = await connect(r.daemon, `?run=${RUN_ID}&token=${r.daemon.token}`)
    if (!('socket' in connection)) throw new Error('handshake refused')

    // The backlog is three events: run_started and one node_registered each.
    const backlog = await until(
      () => (connection.frames.length > 0 ? connection.frames[0] : undefined),
      'the backlog frame',
    )
    const first = EventFrameSchema.parse(backlog)
    expect(first.channel).toBe('events')
    expect(first.events.map((event) => event.type)).toEqual([
      'run_started',
      'node_registered',
      'node_registered',
    ])
    expect(first.cursor).toBe(first.events.at(-1)?.id)

    r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'running' } })
    const live = await until(
      () => connection.frames.find((frame) => frame !== backlog),
      'a live frame',
    )
    expect(EventFrameSchema.parse(live).events.map((event) => event.type)).toEqual(['node_status'])
  })

  it('resumes from an exclusive sinceId with no gap and no duplicate', async () => {
    const r = await rig()
    const first = await connect(r.daemon, `?run=${RUN_ID}&token=${r.daemon.token}`)
    if (!('socket' in first)) throw new Error('handshake refused')

    const opening = EventFrameSchema.parse(
      await until(() => first.frames[0], 'the opening frame'),
    )
    const cursor = opening.cursor
    first.socket.close()
    await until(() => (first.socket.readyState === WebSocket.CLOSED ? true : undefined), 'a close')

    // Two events land while nothing is listening. Neither may be lost.
    const missed = [
      r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'running' } }),
      r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'done' } }),
    ]

    const second = await connect(
      r.daemon,
      `?run=${RUN_ID}&since=${cursor}&token=${r.daemon.token}`,
    )
    if (!('socket' in second)) throw new Error('handshake refused')

    const resumed = EventFrameSchema.parse(await until(() => second.frames[0], 'the resume frame'))
    expect(resumed.events.map((event) => event.id)).toEqual(missed)
    expect(resumed.cursor).toBe(missed[1])

    // And nothing already seen came back: every id is strictly past the cursor.
    const ids = second.frames.flatMap((frame) => EventFrameSchema.parse(frame).events.map((e) => e.id))
    expect(ids).toEqual([...new Set(ids)])
    expect(Math.min(...ids)).toBeGreaterThan(cursor)
  })

  /**
   * The `serve` bug, as a test.
   *
   * `serve` starts no runs, so the registry it holds is *empty* — and the
   * upgrade used to ask the registry whether the run existed. Every run it
   * served was therefore "unknown" to the socket while every HTTP read of that
   * same run answered 200, because those go to the journal. One morning's
   * `serve` logged 472 identical `ws.refused` / `unknown_run` warnings for a
   * run that was on disk and `done`, one per reconnect, for as long as the tab
   * was open.
   *
   * So the run here is deliberately one nothing registered *and* one that has
   * ended: the exact state the operator's was in.
   */
  it('opens a socket for a run the journal has and this process never started', async () => {
    const r = await rig()
    const other = 'run-from-a-previous-process'
    r.journal.createRun(other, makeWorkflow())
    const ended = r.journal.append({
      runId: other,
      type: 'run_ended',
      payload: { status: 'done' },
    })

    const connection = await connect(r.daemon, `?run=${other}&token=${r.daemon.token}`)
    if (!('socket' in connection)) throw new Error(`handshake refused with ${connection.status}`)

    const frame = EventFrameSchema.parse(
      await until(() => connection.frames[0], 'the backlog frame'),
    )
    expect(frame.runId).toBe(other)
    expect(frame.events.map((event) => event.type)).toEqual([
      'run_started',
      'node_registered',
      'node_registered',
      'run_ended',
    ])
    expect(frame.cursor).toBe(ended)

    // And then it goes quiet, which is all a finished run's socket owes
    // anybody: the journal has no more, so the tail has nothing to send. That
    // is the same thing a live run between turns does.
    await sleep(40)
    expect(connection.frames).toHaveLength(1)
  })

  /**
   * The other half of the same fix: a run still `running` on disk that this
   * process is not driving — a daemon restarted under a run, or a second
   * `serve` opened on the same store. The socket is a reader, and the journal
   * keeps being written, so it keeps delivering.
   */
  it('tails a journal-only run that is still being written', async () => {
    const r = await rig()
    const other = 'run-nobody-here-drives'
    r.journal.createRun(other, makeWorkflow())

    const connection = await connect(r.daemon, `?run=${other}&token=${r.daemon.token}`)
    if (!('socket' in connection)) throw new Error(`handshake refused with ${connection.status}`)
    const backlog = await until(() => connection.frames[0], 'the backlog frame')

    const late = r.journal.append({
      runId: other,
      nodeId: 'a',
      type: 'node_status',
      payload: { status: 'running' },
    })
    const live = EventFrameSchema.parse(
      await until(() => connection.frames.find((frame) => frame !== backlog), 'a live frame'),
    )
    expect(live.events.map((event) => event.id)).toEqual([late])
  })

  it('still refuses an upgrade for a run neither the journal nor the registry has', async () => {
    const r = await rig()
    // Widening the lookup is not the same as removing it. This one really is a
    // typo in the fragment, and handing it a socket that could never carry a
    // frame would be a worse answer than a 404.
    expect(await connect(r.daemon, `?run=nope&token=${r.daemon.token}`)).toEqual({ status: 404 })
  })

  /**
   * Degrade, do not pretend. The socket now opens on a run with no scheduler,
   * so the channel that needs one has to say so — and say *which* thing is
   * missing. `unknown_node` would send the operator hunting through a node
   * list; the run is what has nothing to take over, anywhere in it.
   */
  it('refuses a terminal takeover on a run this daemon is not driving', async () => {
    const r = await rig()
    const other = 'run-with-no-scheduler'
    r.journal.createRun(other, makeWorkflow())

    const connection = await connect(r.daemon, `?run=${other}&token=${r.daemon.token}`)
    if (!('socket' in connection)) throw new Error(`handshake refused with ${connection.status}`)

    connection.socket.send(
      JSON.stringify({ channel: 'pty', type: 'attach', nodeId: 'a', cols: 80, rows: 24 }),
    )
    const refusal = await until(
      () =>
        connection.frames.find(
          (frame) => PtyServerFrameSchema.safeParse(frame).data?.type === 'error',
        ),
      'the pty refusal',
    )
    expect(PtyServerFrameSchema.parse(refusal)).toEqual({
      channel: 'pty',
      type: 'error',
      reason: 'unknown_run',
    })

    // The events half of the same socket is untouched by that refusal.
    const events = EventFrameSchema.parse(
      await until(() => connection.frames.find((frame) => frame.channel === 'events'), 'events'),
    )
    expect(events.events.map((event) => event.type)).toContain('run_started')
  })
})

// ---------------------------------------------------------------------------
// 5b: §13.2's replay page — the log, bounded, over HTTP
// ---------------------------------------------------------------------------

describe('replay pages', () => {
  it('serves a bounded page with the journal\'s exclusive `since`', async () => {
    const r = await rig()
    // The rig\'s run opens with three events: run_started and two registrations.
    const first = EventPageSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}/events?limit=2`)).body)

    expect(first.runId).toBe(RUN_ID)
    expect(first.events.map((event) => event.type)).toEqual(['run_started', 'node_registered'])
    expect(first.cursor).toBe(first.events.at(-1)?.id)
    expect(first.remaining).toBe(1)

    const second = EventPageSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/events?since=${first.cursor}&limit=2`)).body,
    )
    // Exclusive, exactly as the socket is: no gap and no duplicate.
    expect(second.events.map((event) => event.id)).toEqual([first.cursor + 1])
    expect(second.remaining).toBe(0)
  })

  it('pages a long log exactly once, in order, with no event seen twice', async () => {
    const r = await rig()
    for (let i = 0; i < 250; i += 1) {
      r.journal.append({
        runId: RUN_ID,
        nodeId: 'a',
        type: 'node_status',
        payload: { status: i % 2 === 0 ? 'running' : 'waiting_on_capacity' },
      })
    }

    const seen: number[] = []
    let since = 0
    let reads = 0
    for (;;) {
      const page = EventPageSchema.parse(
        (await call(r.daemon, `/api/runs/${RUN_ID}/events?since=${since}&limit=100`)).body,
      )
      reads += 1
      seen.push(...page.events.map((event) => event.id))
      since = page.cursor
      if (page.remaining === 0) break
    }

    // 253 events, 100 to a page: three reads, and the ids are the whole log in
    // order with nothing repeated — which is what makes a client cache of them
    // safe to fold forward and never re-read.
    expect(reads).toBe(3)
    expect(seen).toHaveLength(253)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(new Set(seen).size).toBe(seen.length)

    // A page's events are the frame's events: one schema, so a client can fold
    // a replayed page with the same code it folds a live frame with.
    const page = EventPageSchema.parse(
      (await call(r.daemon, `/api/runs/${RUN_ID}/events?limit=1`)).body,
    )
    expect(EventFrameSchema.shape.events.safeParse(page.events).success).toBe(true)
  })

  // Windows-flaky: failed on run 35019878260 (windows-latest), passed on the
  // next commit, which changed nothing in the daemon or the journal.
  it('reads a run the daemon is not running — the journal is the only source', WINDOWS_TIMING_RETRY, async () => {
    const r = await rig()
    // A run from before the last restart: on disk, never registered.
    r.journal.createRun('run-history', makeWorkflow())
    r.journal.append({
      runId: 'run-history',
      nodeId: 'a',
      type: 'node_status',
      payload: { status: 'done' },
    })

    // This used to answer 404, deliberately: the snapshot was held to need live
    // scheduler state. It does not. Everything structural — nodes, statuses,
    // edges, leases — is in the journal, and the in-flight counters a finished
    // run cannot report are not unknown but *zero*. The old behaviour meant a
    // daemon started with nothing running listed the operator's history from
    // the journal and then refused to open any of it, under a message saying
    // the daemon was not running.
    const snapshot = await call(r.daemon, '/api/runs/run-history')
    expect(snapshot.status).toBe(200)
    expect((snapshot.body as { nodes: { nodeId: string; status: string }[] }).nodes).toEqual([
      expect.objectContaining({ nodeId: 'a', status: 'done' }),
      expect.objectContaining({ nodeId: 'b' }),
    ])
    // Nothing is held or in flight, because nothing is running.
    const state = snapshot.body as {
      resources: { held: number }[]
      gateQueue: { waiting: number }
    }
    expect(state.resources.every((resource) => resource.held === 0)).toBe(true)
    expect(state.gateQueue.waiting).toBe(0)

    // Steering it is still refused — there is no scheduler to receive the
    // instruction — but with 409, not 404: the run exists, and saying it does
    // not sends the operator hunting for a typo.
    const steered = await call(r.daemon, '/api/runs/run-history/nodes/a/context', {
      method: 'POST',
      body: { text: 'hello' },
    })
    expect(steered.status).toBe(409)

    // The monitor takes a question about it too — a finished run is when "why
    // did this fail" actually gets asked. `202`, and no answer in the body: the
    // turn belongs to the daemon rather than to this request, and what it says
    // arrives in the conversation as it says it.
    const asked = await call(r.daemon, '/api/runs/run-history/monitor', {
      method: 'POST',
      body: { text: 'why did this fail?' },
    })
    expect(asked.status).toBe(202)
    expect(asked.body).toEqual({ asked: true, model: expect.any(String) })

    // `until` here reads synchronously; this one has to await a request, so it
    // polls in the open. The answer lands in the conversation, not in the
    // response above.
    let conversation = { entries: [] as { type: string }[], pending: true }
    for (let i = 0; i < 400 && conversation.pending; i += 1) {
      await sleep(5)
      const history = await call(r.daemon, '/api/runs/run-history/monitor')
      conversation = history.body as { entries: { type: string }[]; pending: boolean }
    }
    expect(conversation.pending).toBe(false)
    // The question, then the answer — which arrives as however many events the
    // harness produced, because the monitor journals as it speaks rather than
    // joining everything at the end. The view folds them back into one reply.
    const kinds = conversation.entries.map((entry) => entry.type)
    expect(kinds[0]).toBe('user_message')
    expect(kinds.slice(1).every((kind) => kind === 'assistant_text')).toBe(true)
    expect(kinds.length).toBeGreaterThan(1)

    // Its history is readable, which is the case replay exists for.
    const page = EventPageSchema.parse((await call(r.daemon, '/api/runs/run-history/events')).body)
    expect(page.events.map((event) => event.type)).toEqual([
      'run_started',
      'node_registered',
      'node_registered',
      'node_status',
    ])
    // And only this run's: the other run's log is interleaved in the table.
    expect(page.events.every((event) => event.runId === 'run-history')).toBe(true)
    expect(page.remaining).toBe(0)
  })

  it('rejects an unauthenticated or wrongly-authenticated read', async () => {
    const r = await rig()

    const anonymous = await call(r.daemon, `/api/runs/${RUN_ID}/events`, { token: null })
    expect(anonymous.status).toBe(401)
    expect(ErrorResponseSchema.parse(anonymous.body).error).toBe('unauthorized')

    const wrong = await call(r.daemon, `/api/runs/${RUN_ID}/events`, { token: 'not-the-token' })
    expect(wrong.status).toBe(401)
    // The refusal happens before the run is resolved, so an unknown run and a
    // known one are indistinguishable without the token.
    expect((await call(r.daemon, '/api/runs/nope/events', { token: null })).status).toBe(401)
  })

  it('refuses an unknown run, and a limit outside the bound', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/runs/nope/events')).status).toBe(404)

    const tooMany = await call(r.daemon, `/api/runs/${RUN_ID}/events?limit=5000`)
    expect(tooMany.status).toBe(400)
    expect(ErrorResponseSchema.parse(tooMany.body).error).toBe('invalid_request')
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/events?since=-1`)).status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// 6: answering a human gate resumes the node, against the real scheduler
// ---------------------------------------------------------------------------

describe('human gates', () => {
  it('resumes a suspended node when the answer arrives over the API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-gate-'))
    const journal = openJournal(dir)
    const workflow = makeWorkflow('gated')
    journal.createRun(RUN_ID, workflow)

    const pools = new ResourcePools(workflow.resources, { agingMs: 0 })
    const admission = new AdmissionControl({ journal, runId: RUN_ID, ceilings: { [HARNESS]: 4 } })
    const seen: { effectId: string; answer: unknown }[] = []
    const executor: EffectExecutor = {
      execute: async (invocation) => {
        seen.push({
          effectId: invocation.effect.id,
          answer: invocation.context.human?.['answer'] ?? null,
        })
        return {}
      },
    }
    const scheduler: Scheduler = createScheduler({
      workflow,
      runId: RUN_ID,
      journal,
      pools,
      admission,
      adapters: { [HARNESS]: new MockAdapter({ id: HARNESS }) },
      executor,
      laneRoot: join(dir, 'lanes'),
    })

    const daemon = await startDaemon({ journal, pollMs: 5 })
    daemon.register({
      runId: RUN_ID,
      control: runControl(scheduler),
      pools,
      admission,
    })
    cleanups.push(async () => {
      await daemon.close()
      admission.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const running = scheduler.run()
    await until(
      () => (scheduler.statuses['a'] === 'awaiting_human' ? true : undefined),
      'node a to park',
    )

    // The question comes off the journal projection, not off live host state:
    // `runControl(scheduler)` supplies no `question` callback at all.
    const parked = await call(daemon, `/api/runs/${RUN_ID}/nodes/a`)
    expect(NodeDetailSchema.parse(parked.body).question).toEqual({
      question: 'The branch is green. Ship it?',
      kind: 'choice',
      choices: ['ship', 'hold'],
      context: { diffRef: 'phase/a' },
    })

    const answered = await call(daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      body: { answer: 'ship' },
    })
    expect(answered.status).toBe(200)

    await until(
      () => (scheduler.statuses['b'] === 'awaiting_human' ? true : undefined),
      'node b to start',
    )
    const answeredB = await call(daemon, `/api/runs/${RUN_ID}/nodes/b/answer`, {
      method: 'POST',
      body: { answer: 'ship' },
    })
    expect(answeredB.status).toBe(200)

    const report = await running
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })

    // §9.1: the answer entered the guard context, which is what a pipeline
    // branches on — the transition out of the gate is guarded on exactly this.
    expect(seen.filter((call_) => call_.effectId === 'e-track')).toEqual([
      { effectId: 'e-track', answer: 'ship' },
      { effectId: 'e-track', answer: 'ship' },
    ])
    // Answered pauses stop being pending, and both nodes gave everything back.
    expect(journal.pendingQuestions(RUN_ID)).toEqual([])
    expect(pools.held('lane')).toBe(0)
    expect(pools.waiting).toBe(0)
    expect(journal.leases()).toEqual([])
  })

  it('serves an agent’s questions from the transcript and resumes it with the answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-agent-question-'))
    const journal = openJournal(dir)
    const workflow = makeWorkflow('solo')
    journal.createRun(RUN_ID, workflow)

    const pools = new ResourcePools(workflow.resources, { agingMs: 0 })
    const admission = new AdmissionControl({ journal, runId: RUN_ID, ceilings: { [HARNESS]: 4 } })
    const adapter = new MockAdapter({
      id: HARNESS,
      scripts: [
        {
          events: [
            {
              type: 'assistant_text',
              text:
                'status: NEEDS_INPUT\nblocked_on: storage\nquestions:\n' +
                '  - header: Storage\n    question: Which table?\n    options:\n' +
                '      - label: Existing (Recommended)\n        description: No migration.\n' +
                '      - label: New\n',
            },
          ],
          result: 'ok',
        },
      ],
    })
    const scheduler: Scheduler = createScheduler({
      workflow,
      runId: RUN_ID,
      journal,
      pools,
      admission,
      adapters: { [HARNESS]: adapter },
      executor: { execute: async () => ({}) },
      laneRoot: join(dir, 'lanes'),
    })
    const daemon = await startDaemon({ journal, pollMs: 5 })
    daemon.register({ runId: RUN_ID, control: runControl(scheduler), pools, admission })
    cleanups.push(async () => {
      await daemon.close()
      admission.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const running = scheduler.run()
    await until(() => (scheduler.statuses['a'] === 'awaiting_human' ? true : undefined), 'node a to ask')

    const parked = await call(daemon, `/api/runs/${RUN_ID}/nodes/a`)
    expect(NodeDetailSchema.parse(parked.body).question).toEqual({
      question: 'The agent stopped to ask for a decision.',
      kind: 'agent',
      ask: {
        source: 'report',
        blockedOn: 'storage',
        questions: [
          {
            header: 'Storage',
            question: 'Which table?',
            multiSelect: false,
            options: [{ label: 'Existing (Recommended)', description: 'No migration.' }, { label: 'New' }],
          },
        ],
      },
    })

    // Exactly one of the two answer shapes.
    const both = await call(daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      body: { answer: 'x', answers: [{ selected: [0] }] },
    })
    expect(both.status).toBe(400)

    const answered = await call(daemon, `/api/runs/${RUN_ID}/nodes/a/answer`, {
      method: 'POST',
      // Typed into Other: the operator's own answer, no option with it.
      body: { answers: [{ selected: [], text: 'a view over both tables' }] },
    })
    expect(answered.status).toBe(200)

    const report = await running
    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    expect(adapter.spawned[1]?.resumeSessionId).toBe(`${HARNESS}-session-1`)
    expect(adapter.spawned[1]?.prompt).toContain('1. Storage — Which table?\n   Answer: a view over both tables')
    expect(journal.pendingQuestions(RUN_ID)).toEqual([])
  })

  it('drives the four §9 operations against a real scheduler over the API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-ops-'))
    const journal = openJournal(dir)
    const workflow = makeWorkflow('gated')
    journal.createRun(RUN_ID, workflow)

    const pools = new ResourcePools(workflow.resources, { agingMs: 0 })
    const admission = new AdmissionControl({ journal, runId: RUN_ID, ceilings: { [HARNESS]: 4 } })
    const scheduler: Scheduler = createScheduler({
      workflow,
      runId: RUN_ID,
      journal,
      pools,
      admission,
      adapters: { [HARNESS]: new MockAdapter({ id: HARNESS }) },
      executor: { execute: async () => ({}) },
      laneRoot: join(dir, 'lanes'),
    })

    const daemon = await startDaemon({ journal, pollMs: 5 })
    daemon.register({ runId: RUN_ID, control: runControl(scheduler), pools, admission })
    cleanups.push(async () => {
      await daemon.close()
      admission.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const running = scheduler.run()
    await until(
      () => (scheduler.statuses['a'] === 'awaiting_human' ? true : undefined),
      'node a to park',
    )

    // None of these answer 200 by pretending: the mechanism behind each one is
    // the scheduler's, and a verb with no mechanism would still be a 409.
    for (const operation of [
      { path: 'context', body: { text: 'watch the unique index' } },
      { path: 'redirect', body: { instruction: 'use a migration' } },
      { path: 'pause', body: {} },
    ]) {
      const result = await call(daemon, `/api/runs/${RUN_ID}/nodes/a/${operation.path}`, {
        method: 'POST',
        body: operation.body,
      })
      expect([operation.path, result.status]).toEqual([operation.path, 200])
    }

    const aborted = await call(daemon, `/api/runs/${RUN_ID}/nodes/b/abort`, {
      method: 'POST',
      body: {},
    })
    expect(aborted.status).toBe(200)

    scheduler.answer('a', { human: { answer: 'ship' } })
    await until(() => (scheduler.statuses['a'] === 'done' ? true : undefined), 'node a to finish')

    // Nothing is left to run but the aborted node, and the run is still up
    // for its retry — which the API reaches like any other operation.
    const retried = await call(daemon, `/api/runs/${RUN_ID}/nodes/b/retry`, { method: 'POST', body: {} })
    expect(retried.status).toBe(200)
    await until(() => (scheduler.statuses['b'] === 'awaiting_human' ? true : undefined), 'node b to park')
    scheduler.answer('b', { human: { answer: 'ship' } })
    const report = await running

    expect(report.statuses).toEqual({ a: 'done', b: 'done' })
    const operations = journal
      .events(RUN_ID)
      .filter((event) => event.type === 'node_operation')
      .map((event) => event.payload as { op: string; delivery: string })
    expect(operations).toEqual([
      // Node `a` is parked, so both steering messages queue; the pause holds
      // it there, so no unattended timer would answer for the operator.
      { op: 'add_context', text: 'watch the unique index', delivery: 'queued' },
      { op: 'redirect', text: 'use a migration', delivery: 'queued' },
      { op: 'pause', delivery: 'held' },
      { op: 'abort', delivery: 'sent' },
      // …and both are delivered into the guard context when `a` resumes.
      { op: 'add_context', text: 'watch the unique index', delivery: 'delivered' },
      { op: 'redirect', text: 'use a migration', delivery: 'delivered' },
    ])
    expect(pools.held('lane')).toBe(0)
    expect(journal.leases()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 7: binding
// ---------------------------------------------------------------------------

const external = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)

describe('binding', () => {
  it('binds loopback by default and warns about nothing', async () => {
    const r = await rig()

    expect(r.daemon.host).toBe('127.0.0.1')
    expect(r.daemon.url).toBe(`http://127.0.0.1:${r.daemon.port}`)
    expect(r.warnings).toEqual([])
  })

  it.skipIf(external === undefined)(
    'is not reachable on a non-loopback address unless --host was given',
    async () => {
      const address = (external as { address: string }).address
      const loopbackOnly = await rig()

      await expect(
        fetch(`http://${address}:${loopbackOnly.daemon.port}/api/runs`),
      ).rejects.toThrow()

      // The same request, against a daemon that was explicitly told to bind wide.
      const wide = await rig({ host: address })
      const response = await fetch(`http://${address}:${wide.daemon.port}/api/runs`, {
        headers: { authorization: `Bearer ${wide.daemon.token}` },
      })
      expect(response.status).toBe(200)
      await response.arrayBuffer()

      expect(wide.warnings).toHaveLength(1)
      expect(wide.warnings[0]).toContain(address)
      expect(wide.warnings[0]).not.toContain(wide.daemon.token)
    },
  )
})

// ---------------------------------------------------------------------------
// 8: shutdown
// ---------------------------------------------------------------------------

describe('shutdown', () => {
  it('leaves no listening socket behind, and closes the sockets it handed out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-close-'))
    const journal = openJournal(dir)
    journal.createRun(RUN_ID, makeWorkflow())
    const daemon = await startDaemon({ journal, pollMs: 5 })
    daemon.register({
      runId: RUN_ID,
      control: recordingControl(),
      pools: new ResourcePools(makeWorkflow().resources),
      admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
    })

    const { url, port } = daemon
    expect((await call(daemon, '/api/runs')).status).toBe(200)
    const connection = await connect(daemon, `?run=${RUN_ID}&token=${daemon.token}`)
    if (!('socket' in connection)) throw new Error('handshake refused')
    await until(() => connection.frames[0], 'a first frame')

    try {
      await daemon.close()
    } finally {
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    }

    await expect(fetch(`${url}/api/runs`)).rejects.toThrow()

    // Rebinding the same port is the assertion a refused connection is not:
    // it fails with EADDRINUSE if anything is still listening there. Counting
    // process handles would be measuring the test runner's timers as much as
    // the daemon's.
    const rebound = createServer()
    await new Promise<void>((resolve, reject) => {
      rebound.once('error', reject)
      rebound.listen(port, '127.0.0.1', resolve)
    })
    await new Promise<void>((resolve) => rebound.close(() => resolve()))

    // And the socket the client was holding was closed from this side rather
    // than left open until it timed out.
    await until(
      () => (connection.socket.readyState === WebSocket.CLOSED ? true : undefined),
      'the client socket to close',
    )
  })

  it('stops the tail poll when the stream closes', async () => {
    const r = await rig()
    const stream = new EventStream(r.journal, 5)
    const sent: string[] = []
    const socket = {
      readyState: 1,
      send: (data: string) => sent.push(data),
      on: () => undefined,
    } as unknown as WebSocket

    stream.attach(socket, RUN_ID, 0)
    expect(sent).toHaveLength(1)

    stream.close()
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'node_status',
      payload: { status: 'running' },
    })
    // Several poll intervals: a timer still running would have sent by now.
    await sleep(40)
    expect(sent).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 9: the app shell (§10)
// ---------------------------------------------------------------------------

/** A built bundle, plus a file beside it that no request may ever reach. */
function bundle(): { readonly uiDir: string; readonly secret: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-ui-'))
  const uiDir = join(dir, 'ui')
  mkdirSync(join(uiDir, 'assets'), { recursive: true })
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><div id="root"></div>\n')
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'console.log("shell")\n')
  writeFileSync(join(dir, 'outside.txt'), 'not-for-the-browser\n')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return { uiDir, secret: 'not-for-the-browser' }
}

interface Fetched {
  readonly status: number
  readonly type: string
  readonly text: string
}

/** A raw GET: static responses are not JSON, and one of them must not be. */
async function raw(
  daemon: Daemon,
  path: string,
  options: { readonly token?: string | null; readonly method?: string } = {},
): Promise<Fetched> {
  const token = options.token === undefined ? daemon.token : options.token
  const response = await fetch(`${daemon.url}${path}`, {
    method: options.method ?? 'GET',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  })
  return {
    status: response.status,
    type: response.headers.get('content-type') ?? '',
    text: await response.text(),
  }
}

describe('the built UI', () => {
  it('serves the shell and its assets', async () => {
    const built = bundle()
    const r = await rig({ uiDir: built.uiDir })

    const index = await raw(r.daemon, '/')
    expect(index.status).toBe(200)
    expect(index.type).toContain('text/html')
    expect(index.text).toContain('<div id="root">')

    const asset = await raw(r.daemon, '/assets/app.js')
    expect(asset.status).toBe(200)
    expect(asset.type).toContain('text/javascript')
    expect(asset.text).toContain('shell')
  })

  it('falls back to index.html on a deep link, and 404s a missing asset', async () => {
    const built = bundle()
    const r = await rig({ uiDir: built.uiDir })

    // A client route, not a file: the app owns everything past the origin.
    const deep = await raw(r.daemon, `/runs/${RUN_ID}/nodes/a`)
    expect(deep.status).toBe(200)
    expect(deep.type).toContain('text/html')
    expect(deep.text).toContain('<div id="root">')

    // A request that named a file and missed it is not a document. Serving
    // HTML there turns a missing bundle chunk into a parse error elsewhere.
    expect((await raw(r.daemon, '/assets/missing.js')).status).toBe(404)
  })

  it('refuses a path that resolves outside the UI directory', async () => {
    const built = bundle()
    const r = await rig({ uiDir: built.uiDir })

    // Percent-encoded, because `new URL` collapses a literal `../` before any
    // handler sees it — the encoded form is the one that actually arrives.
    for (const path of [
      '/%2e%2e%2foutside.txt',
      '/assets/%2e%2e%2f%2e%2e%2foutside.txt',
      '/..%2f..%2fpackage.json',
    ]) {
      const refused = await raw(r.daemon, path)
      expect([path, refused.status]).toEqual([path, 403])
      expect(refused.text).not.toContain(built.secret)
    }
  })

  it('says how to build the bundle rather than 404ing, when it is absent', async () => {
    const r = await rig({ uiDir: join(tmpdir(), 'vinta-ai-maestro-ui-that-was-never-built') })

    const index = await raw(r.daemon, '/')
    expect(index.status).toBe(503)
    expect(index.type).toContain('text/plain')
    expect(index.text).toContain('ui:build')
    expect(index.text).toContain('dist/ui')
  })

  it('is reachable without a token, and is not a way into the API', async () => {
    const built = bundle()
    const r = await rig({ uiDir: built.uiDir })

    // The decision (see daemon/static.ts): the shell carries no run data and a
    // browser cannot present a token for a subresource, so these bytes are
    // open…
    expect((await raw(r.daemon, '/', { token: null })).status).toBe(200)
    expect((await raw(r.daemon, '/assets/app.js', { token: null })).status).toBe(200)

    // …and nothing else moved. Every API path, and the upgrade, still refuse.
    for (const path of ['/api/runs', `/api/runs/${RUN_ID}`, `/api/runs/${RUN_ID}/nodes/a`, '/api']) {
      const refused = await raw(r.daemon, path, { token: null })
      expect([path, refused.status]).toEqual([path, 401])
      expect(refused.type).toContain('application/json')
      expect(refused.text).not.toContain('<div id="root">')
    }
    expect(await connect(r.daemon, `?run=${RUN_ID}`)).toEqual({ status: 401 })

    // An encoded path that dodges the `/api` prefix reaches the file server
    // rather than the router — and the file server answers only out of the UI
    // directory, so what comes back is the shell and never a snapshot.
    const smuggled = await raw(r.daemon, '/api%2f..%2fruns', { token: null })
    expect(smuggled.text).not.toContain(RUN_ID)
    expect(smuggled.text).not.toContain('workflowId')
    // And the token still buys the API, so none of this weakened it.
    expect((await raw(r.daemon, '/api/runs')).status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// 10: the snapshot's cursor, and the run list after a restart
// ---------------------------------------------------------------------------

describe('cold start', () => {
  it("streams from the snapshot's cursor with no gap and no duplicate", async () => {
    const r = await rig()
    // Events before the snapshot: the backlog a cold client must not replay.
    const before = [
      r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'running' } }),
      r.journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'done' } }),
    ]

    const snapshot = RunSnapshotSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}`)).body)
    expect(snapshot.cursor).toBe(before[1])
    // The projection the snapshot shows is at least as new as its cursor.
    expect(snapshot.nodes.find((node) => node.nodeId === 'a')?.status).toBe('done')

    // …and events after it: the ones the client must receive.
    const after = [
      r.journal.append({ runId: RUN_ID, nodeId: 'b', type: 'node_status', payload: { status: 'running' } }),
      r.journal.append({ runId: RUN_ID, nodeId: 'b', type: 'node_status', payload: { status: 'done' } }),
    ]

    const connection = await connect(
      r.daemon,
      `?run=${RUN_ID}&since=${snapshot.cursor}&token=${r.daemon.token}`,
    )
    if (!('socket' in connection)) throw new Error('handshake refused')
    const frame = EventFrameSchema.parse(await until(() => connection.frames[0], 'the first frame'))

    // No gap: both events past the cursor arrived. No duplicate: nothing the
    // snapshot already accounted for came with them.
    expect(frame.events.map((event) => event.id)).toEqual(after)
    expect(frame.events.every((event) => !before.includes(event.id))).toBe(true)
    expect(frame.cursor).toBe(after[1])
  })

  it('lists runs the journal knows about, not runs this process started', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-restart-'))
    const first = openJournal(dir)
    first.createRun('run-old', makeWorkflow())
    first.append({ runId: 'run-old', type: 'run_ended', payload: { status: 'done' } })
    first.close()

    // A brand new process, holding a registry with nothing in it.
    const journal = openJournal(dir)
    const daemon = await startDaemon({ journal, pollMs: 5 })
    cleanups.push(async () => {
      await daemon.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const listed = RunListResponseSchema.parse((await call(daemon, '/api/runs')).body)
    expect(listed.runs).toHaveLength(1)
    expect(listed.runs[0]).toMatchObject({
      runId: 'run-old',
      workflowId: 'daemon-flow',
      status: 'done',
    })
    expect(listed.runs[0]?.endedAt).toEqual(expect.any(Number))
  })
})

// ---------------------------------------------------------------------------
// 10: §7's capabilities on the wire
// ---------------------------------------------------------------------------

describe('harness capabilities', () => {
  it('serves each adapter’s own declaration, so a UI copy cannot drift from it', async () => {
    const workflow = makeWorkflow()
    // Two harnesses in one run, so the snapshot has to key them apart.
    const mixed = WorkflowSchema.parse({
      ...workflow,
      nodes: [
        { id: 'a', name: 'A', prompt_ref: 'plan.md#a' },
        { id: 'b', name: 'B', prompt_ref: 'plan.md#b', harness: 'codex' },
      ],
    })
    const r = await rig({ workflow: mixed })

    const snapshot = RunSnapshotSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}`)).body)
    const served = new Map(snapshot.harnesses.map((state) => [state.id, state.capabilities]))

    // The assertion that makes drift a test failure rather than a lie told to
    // an operator: what the wire says is what the adapter object says.
    for (const adapter of [new ClaudeCodeAdapter(), new CodexAdapter(), new OpencodeAdapter()]) {
      expect(harnessCapabilities(adapter.id)).toEqual(adapter.capabilities)
    }
    expect(served.get('claude-code')).toEqual(new ClaudeCodeAdapter().capabilities)
    expect(served.get('codex')).toEqual(new CodexAdapter().capabilities)
    // Spelled out because it is what the node view greys a control on: codex
    // steers over its app server now, so neither control is greyed.
    expect(served.get('claude-code')?.inject).toBe(true)
    expect(served.get('codex')?.inject).toBe(true)
  })

  it('declares nothing for a harness it does not ship, rather than guessing', async () => {
    const r = await rig()
    // A node registered under an out-of-tree id — a test double, an adapter
    // this daemon has never heard of.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'z',
      type: 'node_registered',
      payload: { wave: 1, harness: 'some-other-harness' },
    })

    const snapshot = RunSnapshotSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}`)).body)
    const unknown = snapshot.harnesses.find((state) => state.id === 'some-other-harness')

    expect(unknown).toBeDefined()
    // Null is "undeclared", which the UI degrades on. It is not a block of
    // falses masquerading as a declaration, and it is not an omitted key.
    expect(unknown?.capabilities).toBeNull()
    expect(harnessCapabilities('some-other-harness')).toBeNull()
  })

  it('leaves out a harness this run loaded no adapter for, instead of failing the snapshot', async () => {
    const r = await rig()
    // A node still projected under a harness the live run never configured —
    // amended away from before this daemon came up. Admission throws on it.
    r.journal.append({
      runId: RUN_ID,
      nodeId: 'z',
      type: 'node_registered',
      payload: { wave: 1, harness: 'codex' },
    })
    const known = (id: string): number => {
      if (id !== 'claude-code') throw new Error(`unknown harness "${id}"`)
      return 1
    }
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: {
        ceiling: known,
        inFlight: known,
        wakeAt: (id) => (known(id), undefined),
        has: (id) => id === 'claude-code',
      },
      agentLeases: r.agentLeases,
    })

    const response = await call(r.daemon, `/api/runs/${RUN_ID}`)
    expect(response.status).toBe(200)
    const snapshot = RunSnapshotSchema.parse(response.body)
    expect(snapshot.harnesses.map((state) => state.id)).toEqual(['claude-code'])
    // The node keeps its row; only the capacity block skips the harness.
    expect(snapshot.nodes.find((node) => node.nodeId === 'z')?.harness).toBe('codex')
  })
})

// ---------------------------------------------------------------------------
// 11: §9.1 — delivery survives a restart without re-firing
// ---------------------------------------------------------------------------

describe('notification delivery across a restart', () => {
  it('re-serves the journalled question after a restart without journalling a second one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-refire-'))
    const first = openJournal(dir)
    first.createRun(RUN_ID, makeWorkflow())

    // The pause, exactly as the scheduler writes it: the question is journalled
    // *before* the effect that raises the notification runs, which is what
    // makes delivery once-per-pause a structural property rather than a flag.
    first.append({
      runId: RUN_ID,
      nodeId: 'a',
      type: 'human_question',
      payload: {
        effect_id: 'e-ask',
        question: 'The branch is green. Ship it?',
        kind: 'confirm',
        context: { gateLogRef: 'unit' },
      },
    })
    first.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'awaiting_human' } })
    const before = first.events(RUN_ID, 0)
    first.close()

    // A new process over the same journal: the restart.
    const journal = openJournal(dir)
    const daemon = await startDaemon({ journal, pollMs: 5 })
    daemon.register({
      runId: RUN_ID,
      // No `question` callback and no in-memory pause: whatever the restarted
      // daemon serves came out of the log.
      control: runControl({ statuses: {}, answer: () => {} }),
      pools: new ResourcePools(makeWorkflow().resources, { agingMs: 0 }),
      admission: { ceiling: () => 4, inFlight: () => 0, wakeAt: () => undefined },
    })
    cleanups.push(async () => {
      await daemon.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const detail = NodeDetailSchema.parse(
      (await call(daemon, `/api/runs/${RUN_ID}/nodes/a`)).body,
    )
    expect(detail.question).toEqual({
      question: 'The branch is green. Ship it?',
      kind: 'confirm',
      context: { gateLogRef: 'unit' },
    })

    // The whole of "does not re-fire": coming back up appended nothing. There
    // is one pause in the log, so there is one notification to raise, and the
    // effect that would have raised a second one never ran.
    const after = journal.events(RUN_ID, 0)
    const shape = (events: readonly StoredEvent[]) =>
      events.map((event) => [event.type, 'nodeId' in event ? event.nodeId : null])
    expect(shape(after)).toEqual(shape(before))
    expect(after.filter((event) => event.type === 'human_question')).toHaveLength(1)
    expect(journal.pendingQuestions(RUN_ID).map((pending) => pending.effectId)).toEqual(['e-ask'])

    // …and it does so with no `notified` state anywhere: not a column, not a
    // field on the wire, not a key in the payload. Delivery is derivable from
    // `events`, which is the only reason it can survive a restart at all.
    // A second connection rather than a peek at `Journal`'s private handle:
    // the claim is about what is *stored*, and only the file can answer that.
    const schema = new Database(join(dir, 'flow.db'))
    const sql = (
      schema.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').all() as {
        sql: string
      }[]
    )
      .map((row) => row.sql)
      .join('\n')
    schema.close()
    expect(sql).not.toMatch(/notif/i)
    expect(Object.keys(HumanQuestionSchema.shape)).toEqual([
      'question',
      'kind',
      // An agent's questions, read from the transcript at serve time — not a
      // delivery flag, and not stored on the question row.
      'ask',
      'choices',
      'context',
    ])
    const question = after.find((event) => event.type === 'human_question')
    expect(Object.keys(question?.payload as object).sort()).toEqual([
      'context',
      'effect_id',
      'kind',
      'question',
    ])
  })
})

// ---------------------------------------------------------------------------
// Workflow editing — §10's Editor row
// ---------------------------------------------------------------------------

/** A document the editor can open: a different id from the rig's running run. */
const EDITABLE = {
  schema_version: 1,
  id: 'editable',
  base_branch: 'main',
  defaults: { harness: HARNESS, model: 'opus', pipeline: 'standard-phase' },
  resources: { lane: { capacity: 2, kind: 'worktree' } },
  gates: {},
  nodes: [
    { id: 'p1', name: 'Model', prompt_ref: 'plan.md#p1' },
    {
      id: 'p2',
      name: 'API',
      prompt_ref: 'plan.md#p2',
      depends_on: [{ node: 'p1', artifact: 'the model' }],
    },
  ],
} as const

/**
 * Where `plan-feature` writes, which is the whole point: the editor's store is
 * the project's committed `ai-plans/`, not the gitignored run store.
 */
function workflowsDir(repo: string): string {
  return join(repo, 'ai-plans')
}

/**
 * `plan-feature`'s path, spelled out rather than derived, on purpose: every
 * feature has its own folder, named for the id, and the workflow is in it.
 */
function workflowFile(repo: string, id: string): string {
  return join(workflowsDir(repo), id, `${id}.workflow.json`)
}

function seedWorkflow(repo: string, id: string, body: unknown): string {
  return seedFile(repo, join(id, `${id}.workflow.json`), body)
}

function seedFile(repo: string, name: string, body: unknown): string {
  const path = join(workflowsDir(repo), name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return path
}

describe('workflow editing', () => {
  it('lists a workflow written exactly where plan-feature writes it', async () => {
    const r = await rig()
    // Not `seedWorkflow`: the path and the name are the assertion. This is the
    // file `plan-feature`'s "Emit the executable workflow" section describes,
    // in the feature folder it describes, in a rig that was told nothing but
    // its project directory.
    mkdirSync(join(r.dir, 'ai-plans', 'editable'), { recursive: true })
    writeFileSync(
      join(r.dir, 'ai-plans', 'editable', 'editable.workflow.json'),
      JSON.stringify(EDITABLE),
      'utf8',
    )

    const list = await call(r.daemon, '/api/workflows')
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])
    expect((await call(r.daemon, '/api/workflows/editable')).status).toBe(200)
  })

  it('still finds a workflow written flat in ai-plans/, from before feature folders, and saves it in place', async () => {
    const r = await rig()
    const flat = join(r.dir, 'ai-plans', 'editable.workflow.json')
    mkdirSync(dirname(flat), { recursive: true })
    writeFileSync(flat, JSON.stringify(EDITABLE), 'utf8')

    const list = await call(r.daemon, '/api/workflows')
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])
    const edited = { ...EDITABLE, base_branch: 'develop' }
    expect((await call(r.daemon, '/api/workflows/editable', { method: 'PUT', body: edited })).status).toBe(200)
    expect(JSON.parse(readFileSync(flat, 'utf8')).base_branch).toBe('develop')
    expect(existsSync(workflowFile(r.dir, 'editable'))).toBe(false)
  })

  it('lists a workflow whose folder is named for the feature, not the id', async () => {
    const r = await rig()
    seedFile(r.dir, join('2026-12-01-tags', 'editable.workflow.json'), EDITABLE)

    const list = await call(r.daemon, '/api/workflows')
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])
    expect((await call(r.daemon, '/api/workflows/editable')).status).toBe(200)
  })

  it('offers only .workflow.json, so a plan’s other JSON siblings are not workflows', async () => {
    const r = await rig()
    seedWorkflow(r.dir, 'editable', EDITABLE)
    // Both of these live in `ai-plans/` beside a plan. Neither is a workflow.
    seedFile(r.dir, join('editable', 'editable.postmortem.json'), { runs: [] })
    seedFile(r.dir, join('editable', 'notes.json'), EDITABLE)

    const list = await call(r.daemon, '/api/workflows')
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])
    expect((await call(r.daemon, '/api/workflows/notes')).status).toBe(404)
  })

  it('refuses a document whose id disagrees with its filename, either way round', async () => {
    const r = await rig()
    // A file named for one workflow carrying another's id: the editor could
    // open it and never save it back, so it is refused where it is opened.
    seedWorkflow(r.dir, 'editable', { ...EDITABLE, id: 'something-else' })

    const list = await call(r.daemon, '/api/workflows')
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])

    const served = await call(r.daemon, '/api/workflows/editable')
    expect(served.status).toBe(409)
    const body = ErrorResponseSchema.parse(served.body)
    expect(body.error).toBe('invalid_workflow')
    expect(body.issues?.map((issue) => issue.path)).toEqual(['id'])
    expect(body.issues?.[0]?.code).toBe('id_mismatch')

    // And the file is not reachable under the id it claims, either.
    expect((await call(r.daemon, '/api/workflows/something-else')).status).toBe(404)
  })

  it('serves the editable documents, and one of them in full', async () => {
    const r = await rig()
    seedWorkflow(r.dir, 'editable', EDITABLE)

    const list = await call(r.daemon, '/api/workflows')
    expect(list.status).toBe(200)
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([{ id: 'editable' }])

    const one = await call(r.daemon, '/api/workflows/editable')
    expect(one.status).toBe(200)
    const served = WorkflowResponseSchema.parse(one.body)
    expect(served.id).toBe('editable')
    // The dependency artifact is the edge label the editor renders (§5.1).
    expect(served.workflow.nodes[1]?.depends_on).toEqual([{ node: 'p1', artifact: 'the model' }])
    // `pipelines` omitted means the shipped one runs, and stays omitted.
    expect(served.workflow.pipelines).toEqual({})
  })

  it('answers with an empty list when nothing has been edited yet', async () => {
    const r = await rig()
    const list = await call(r.daemon, '/api/workflows')
    expect(list.status).toBe(200)
    expect(WorkflowListResponseSchema.parse(list.body).workflows).toEqual([])
    expect((await call(r.daemon, '/api/workflows/editable')).status).toBe(404)
  })

  it('refuses to serve a document it cannot vouch for, naming the path', async () => {
    const r = await rig()
    seedWorkflow(r.dir, 'editable', {
      ...EDITABLE,
      nodes: [{ id: 'p1', name: 'Model', prompt_ref: 'plan.md#p1', depends_on: [{ node: 'p9', artifact: 'x' }] }],
    })

    const result = await call(r.daemon, '/api/workflows/editable')
    expect(result.status).toBe(409)
    const body = ErrorResponseSchema.parse(result.body)
    expect(body.error).toBe('invalid_workflow')
    expect(body.issues?.map((issue) => issue.path)).toContain('nodes[0].depends_on[0].node')

    seedWorkflow(r.dir, 'editable', 'not json at all')
    expect((await call(r.daemon, '/api/workflows/editable')).status).toBe(409)
  })

  it('rewrites the committed file in place, leaving no temporary behind', async () => {
    const r = await rig()
    // The reviewed, committed document — the state a save actually finds.
    const path = seedWorkflow(r.dir, 'editable', EDITABLE)
    const before = readdirSync(dirname(path))

    const edited = { ...EDITABLE, base_branch: 'develop' }
    expect(
      (await call(r.daemon, '/api/workflows/editable', { method: 'PUT', body: edited })).status,
    ).toBe(200)

    // Same file, not a new one beside it, and nothing else in the directory.
    expect(readdirSync(dirname(path))).toEqual(before)
    expect(JSON.parse(readFileSync(path, 'utf8')).base_branch).toBe('develop')
    // A subsequent read returns the edit, over the wire.
    const served = await call(r.daemon, '/api/workflows/editable')
    expect(WorkflowResponseSchema.parse(served.body).workflow.base_branch).toBe('develop')
  })

  it('saves a valid workflow to disk, and serves back what it stored', async () => {
    const r = await rig()
    const edited = {
      ...EDITABLE,
      nodes: [
        EDITABLE.nodes[0],
        { ...EDITABLE.nodes[1], depends_on: [{ node: 'p1', artifact: 'the folder model' }] },
      ],
    }

    const result = await call(r.daemon, '/api/workflows/editable', { method: 'PUT', body: edited })
    expect(result.status).toBe(200)
    expect(OkResponseSchema.parse(result.body)).toEqual({ ok: true })

    const onDisk = JSON.parse(readFileSync(workflowFile(r.dir, 'editable'), 'utf8'))
    expect(onDisk.nodes[1].depends_on).toEqual([{ node: 'p1', artifact: 'the folder model' }])

    const served = await call(r.daemon, '/api/workflows/editable')
    expect(WorkflowResponseSchema.parse(served.body).workflow.nodes[1]?.depends_on).toEqual([
      { node: 'p1', artifact: 'the folder model' },
    ])
  })

  it('refuses an invalid workflow and names the offending path', async () => {
    const r = await rig()
    const broken = {
      ...EDITABLE,
      nodes: [EDITABLE.nodes[0], { ...EDITABLE.nodes[1], depends_on: [{ node: 'p1', artifact: '' }] }],
    }

    const result = await call(r.daemon, '/api/workflows/editable', { method: 'PUT', body: broken })
    expect(result.status).toBe(400)
    const body = ErrorResponseSchema.parse(result.body)
    expect(body.error).toBe('invalid_workflow')
    expect(body.issues?.map((issue) => issue.path)).toContain('nodes[1].depends_on[0].artifact')
    // Refused means nothing was written.
    expect(existsSync(workflowFile(r.dir, 'editable'))).toBe(false)
  })

  it('refuses a cycle, a body that is not JSON, and an id that is not the path', async () => {
    const r = await rig()
    const cyclic = {
      ...EDITABLE,
      nodes: [
        { ...EDITABLE.nodes[0], depends_on: [{ node: 'p2', artifact: 'the endpoints' }] },
        EDITABLE.nodes[1],
      ],
    }
    const cycle = await call(r.daemon, '/api/workflows/editable', { method: 'PUT', body: cyclic })
    expect(cycle.status).toBe(400)
    expect(ErrorResponseSchema.parse(cycle.body).issues?.map((issue) => issue.path)).toContain('nodes')

    const junk = await call(r.daemon, '/api/workflows/editable', { method: 'PUT', raw: '{' })
    expect(junk.status).toBe(400)

    const mismatch = await call(r.daemon, '/api/workflows/other', { method: 'PUT', body: EDITABLE })
    expect(mismatch.status).toBe(400)
    expect(ErrorResponseSchema.parse(mismatch.body).issues?.map((issue) => issue.path)).toEqual(['id'])
  })

  it('routes a save that reaches a live run through §9’s amend, and refuses while a node is in flight', async () => {
    const r = await rig()
    // The rig's own run is `daemon-flow`, registered and still running, with
    // node `a` running and node `b` pending. Replacing its nodes wholesale
    // removes `a`, which is in flight.
    const running = { ...EDITABLE, id: 'daemon-flow' }
    const result = await call(r.daemon, '/api/workflows/daemon-flow', { method: 'PUT', body: running })

    expect(result.status).toBe(409)
    const body = ErrorResponseSchema.parse(result.body)
    expect(body.error).toBe('nodes_in_flight')
    // Named, and located — the operator is told which node and why.
    expect(body.issues?.map((issue) => issue.path)).toEqual(['nodes[0]'])
    expect(body.issues?.[0]?.message).toContain('node "a" is running')
    // A refused amendment writes nothing, to the store or to the run.
    expect(existsSync(workflowFile(r.dir, 'daemon-flow'))).toBe(false)
    expect(r.journal.readWorkflow(RUN_ID).nodes.map((node) => node.id)).toEqual(['a', 'b'])
  })

  it('amends a node the live run has not started, and reports what moved', async () => {
    const r = await rig()
    const base = r.journal.readWorkflow(RUN_ID)
    // `b` is pending and depends on `a`; renaming it touches nothing in flight.
    const amended = {
      ...base,
      nodes: [base.nodes[0], { ...base.nodes[1], name: 'B, amended', prompt_ref: 'plan.md#b2' }],
    }

    const result = await call(r.daemon, '/api/workflows/daemon-flow', {
      method: 'PUT',
      body: amended,
    })
    expect(result.status).toBe(200)
    const amendment = AmendResponseSchema.parse(result.body)
    expect(amendment).toMatchObject({
      ok: true,
      amendment: 1,
      runId: RUN_ID,
      changes: [{ node: 'b', kind: 'body_changed' }],
      affected: ['b'],
      applied: ['b'],
      rebased: [],
    })

    // The run's frozen snapshot moved, and so did the source document.
    expect(r.journal.readWorkflow(RUN_ID).nodes[1]?.prompt_ref).toBe('plan.md#b2')
    expect(
      JSON.parse(readFileSync(workflowFile(r.dir, 'daemon-flow'), 'utf8')).nodes[1]
        .prompt_ref,
    ).toBe('plan.md#b2')
    // The snapshot the API caches per run was invalidated with it, so the run
    // view stops showing a name the run no longer has.
    const snapshot = await call(r.daemon, `/api/runs/${RUN_ID}`)
    expect(
      RunSnapshotSchema.parse(snapshot.body).nodes.find((node) => node.nodeId === 'b')?.name,
    ).toBe('B, amended')
  })

  it('takes an effort change on a running node, and the run view reports the new level', async () => {
    const r = await rig()
    const base = r.journal.readWorkflow(RUN_ID)
    // `a` is running. Effort is live-safe, so the run's phase page can change
    // it mid-flight; anything else about `a` would be refused as in flight.
    const amended = { ...base, nodes: [{ ...base.nodes[0], effort: 'high' }, base.nodes[1]] }

    const result = await call(r.daemon, '/api/workflows/daemon-flow', { method: 'PUT', body: amended })
    expect(result.status).toBe(200)
    expect(AmendResponseSchema.parse(result.body)).toMatchObject({
      changes: [{ node: 'a', kind: 'effort_changed' }],
      rebased: [],
    })

    const snapshot = RunSnapshotSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}`)).body)
    expect(snapshot.nodes.map((node) => [node.nodeId, node.effort])).toEqual([
      ['a', 'high'],
      ['b', null],
    ])
    const detail = NodeDetailSchema.parse((await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a`)).body)
    expect(detail.node.effort).toBe('high')
  })

  /**
   * `ui` and a run's job are two processes. The editor's save is answered by
   * `ui`, which hosts no run, so it used to amend the frozen snapshot with no
   * runner at all: nothing adopted the change, and the job ran on with the old
   * definition until a resume. Here the rig's daemon plays the job, with an
   * amend runner registered, and a second daemon on the same store plays `ui`.
   */
  async function uiForJob(upstream: () => { url: string; token: string } | null) {
    const r = await rig()
    const adopted: Workflow[] = []
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      agentLeases: r.agentLeases,
      amend: { adopt: (workflow) => adopted.push(workflow) },
    })
    const ui = await startDaemon({ journal: r.journal, pollMs: 5, warn: () => {}, upstream })
    cleanups.push(async () => await ui.close())
    return { r, ui, adopted }
  }

  it('sends a save from `ui` to the job hosting the run, which adopts it', async () => {
    let job: { url: string; token: string } | null = null
    const { r, ui, adopted } = await uiForJob(() => job)
    job = { url: r.daemon.url, token: r.daemon.token }
    const base = r.journal.readWorkflow(RUN_ID)
    const amended = { ...base, nodes: [base.nodes[0], { ...base.nodes[1], name: 'B, from ui' }] }

    const result = await call(ui, '/api/workflows/daemon-flow', { method: 'PUT', body: amended })
    expect(result.status).toBe(200)
    expect(AmendResponseSchema.parse(result.body)).toMatchObject({ runId: RUN_ID, applied: ['b'] })
    // The job's runner took it — the part that was missing.
    expect(adopted.map((workflow) => workflow.nodes[1]?.name)).toEqual(['B, from ui'])
    // And `ui` wrote the source document once the run had accepted it.
    expect(
      JSON.parse(readFileSync(workflowFile(r.dir, 'daemon-flow'), 'utf8')).nodes[1].name,
    ).toBe('B, from ui')
  })

  it('passes the job’s refusal back as it came, and writes nothing', async () => {
    let job: { url: string; token: string } | null = null
    const { r, ui, adopted } = await uiForJob(() => job)
    job = { url: r.daemon.url, token: r.daemon.token }
    // Removing `a`, which is running.
    const result = await call(ui, '/api/workflows/daemon-flow', {
      method: 'PUT',
      body: { ...EDITABLE, id: 'daemon-flow' },
    })
    expect(result.status).toBe(409)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('nodes_in_flight')
    expect(adopted).toEqual([])
    expect(existsSync(workflowFile(r.dir, 'daemon-flow'))).toBe(false)
  })

  it('refuses a save it cannot deliver rather than amending a snapshot nobody adopts', async () => {
    // A job that is alive by its pid file and answers nothing.
    const { r, ui, adopted } = await uiForJob(() => ({ url: 'http://127.0.0.1:9', token: 'nope' }))
    const base = r.journal.readWorkflow(RUN_ID)
    const result = await call(ui, '/api/workflows/daemon-flow', {
      method: 'PUT',
      body: { ...base, nodes: [base.nodes[0], { ...base.nodes[1], name: 'lost' }] },
    })
    expect(result.status).toBe(502)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('run_host_unreachable')
    expect(adopted).toEqual([])
    expect(r.journal.readWorkflow(RUN_ID).nodes[1]?.name).not.toBe('lost')
    expect(existsSync(workflowFile(r.dir, 'daemon-flow'))).toBe(false)
  })

  it('answers the amend route only where the run is hosted', async () => {
    const r = await rig()
    const elsewhere = await startDaemon({ journal: r.journal, pollMs: 5, warn: () => {} })
    cleanups.push(async () => await elsewhere.close())
    const result = await call(elsewhere, `/api/runs/${RUN_ID}/amend`, {
      method: 'POST',
      body: r.journal.readWorkflow(RUN_ID),
    })
    expect(result.status).toBe(409)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('run_not_live')
  })

  it('refuses an amendment that is not a valid workflow, with paths, before touching the run', async () => {
    const r = await rig()
    const base = r.journal.readWorkflow(RUN_ID)
    const broken = {
      ...base,
      nodes: [base.nodes[0], { ...base.nodes[1], depends_on: [{ node: 'p9', artifact: 'nothing' }] }],
    }

    const result = await call(r.daemon, '/api/workflows/daemon-flow', { method: 'PUT', body: broken })
    expect(result.status).toBe(400)
    const body = ErrorResponseSchema.parse(result.body)
    expect(body.error).toBe('invalid_workflow')
    expect(body.issues?.map((issue) => issue.path)).toContain('nodes[1].depends_on[0].node')
    expect(r.journal.readWorkflow(RUN_ID).nodes[1]?.depends_on).toEqual([
      { node: 'a', artifact: "a's model" },
    ])
  })

  it('requires the token to amend a live run, and an unauthenticated attempt changes nothing', async () => {
    const r = await rig()
    const base = r.journal.readWorkflow(RUN_ID)
    const amended = { ...base, nodes: [base.nodes[0], { ...base.nodes[1], prompt_ref: 'plan.md#x' }] }

    const result = await call(r.daemon, '/api/workflows/daemon-flow', {
      method: 'PUT',
      token: null,
      body: amended,
    })
    expect(result.status).toBe(401)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('unauthorized')
    expect(r.journal.readWorkflow(RUN_ID).nodes[1]?.prompt_ref).toBe('plan.md#b')
    expect(
      r.journal.events(RUN_ID).filter((event) => event.type === 'workflow_amended'),
    ).toEqual([])
  })

  it('refuses an id that is not an id, so no request can name a path', async () => {
    const r = await rig()
    const escape = await call(r.daemon, '/api/workflows/..%2F..%2Fpwned', {
      method: 'PUT',
      body: { ...EDITABLE, id: 'pwned' },
    })
    expect(escape.status).toBe(400)
    expect(ErrorResponseSchema.parse(escape.body).error).toBe('invalid_workflow_id')
    expect(existsSync(join(r.dir, '..', 'pwned.json'))).toBe(false)
    expect((await call(r.daemon, '/api/workflows/..%2Fescape')).status).toBe(404)
  })

  it('requires the token on both workflow endpoints', async () => {
    const r = await rig()
    seedWorkflow(r.dir, 'editable', EDITABLE)

    expect((await call(r.daemon, '/api/workflows', { token: null })).status).toBe(401)
    expect((await call(r.daemon, '/api/workflows/editable', { token: null })).status).toBe(401)
    const put = await call(r.daemon, '/api/workflows/editable', {
      method: 'PUT',
      token: null,
      body: EDITABLE,
    })
    expect(put.status).toBe(401)
    expect(ErrorResponseSchema.parse(put.body).error).toBe('unauthorized')
    // The unauthenticated save changed nothing.
    expect(JSON.parse(readFileSync(workflowFile(r.dir, 'editable'), 'utf8'))).toEqual(
      EDITABLE,
    )
  })
})

// ---------------------------------------------------------------------------
// Submitting a run to a daemon that is already listening
// ---------------------------------------------------------------------------

/**
 * `POST /api/runs` — the endpoint that decouples a run's lifetime from the
 * terminal that asked for it.
 *
 * The port is faked here on purpose. What this endpoint owns is resolution and
 * refusal — is there a starter, is the body one of the two shapes, is this run
 * already being driven — and each of those is a decision about a call. Whether
 * a real composition then provisions lanes is `cli.test.ts`'s question, and
 * asserting it here would mean asserting about a model's mood.
 */
describe('starting a run through the API', () => {
  /** Records what the daemon asked it to start, and answers however the test says. */
  const starter = (
    answer: RunStartOutcome = { ok: true, runId: 'new-run' },
  ): RunStartPort & { readonly calls: RunStartRequest[] } => {
    const calls: RunStartRequest[] = []
    return {
      calls,
      start: async (request) => {
        calls.push(request)
        return answer
      },
    }
  }

  it('refuses on a host that serves history and drives nothing', async () => {
    const r = await rig()
    // No `acceptRuns`, which is every read-only host. `501` rather than a
    // cheerful `201`: a caller left waiting for a run nobody is driving has no
    // way to find that out.
    const result = await call(r.daemon, '/api/runs', {
      method: 'POST',
      body: { workflow: 'w' },
    })

    expect(result.status).toBe(501)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('runs_unsupported')
  })

  it('answers with the run id as soon as the run is registered', async () => {
    const r = await rig()
    const port = starter()
    r.daemon.acceptRuns(port)

    const result = await call(r.daemon, '/api/runs', {
      method: 'POST',
      body: { workflow: 'checkout-rewrite' },
    })

    expect(result.status).toBe(201)
    expect(StartRunResponseSchema.parse(result.body).runId).toBe('new-run')
    expect(port.calls).toEqual([{ kind: 'workflow', workflowId: 'checkout-rewrite' }])
  })

  it('passes a resume through as a resume, not as a fresh workflow', async () => {
    const r = await rig()
    const port = starter({ ok: true, runId: 'old-run' })
    r.daemon.acceptRuns(port)

    const result = await call(r.daemon, '/api/runs', {
      method: 'POST',
      body: { resume: 'old-run' },
    })

    expect(result.status).toBe(201)
    expect(port.calls).toEqual([{ kind: 'resume', runId: 'old-run' }])
  })

  it('refuses to resume a run this daemon is already driving', async () => {
    const r = await rig()
    const port = starter()
    r.daemon.acceptRuns(port)

    // `RUN_ID` is registered by the rig, so it has a live scheduler behind it.
    // Two schedulers on one journal would fight over every node, and the
    // registry is the only place that can see the collision.
    const result = await call(r.daemon, '/api/runs', {
      method: 'POST',
      body: { resume: RUN_ID },
    })

    expect(result.status).toBe(409)
    expect(ErrorResponseSchema.parse(result.body).error).toBe('run_active')
    expect(port.calls).toEqual([])
  })

  const refusals = [
    { code: 'unknown_workflow', status: 404 },
    { code: 'unknown_run', status: 404 },
    { code: 'invalid_workflow', status: 409 },
    { code: 'run_finished', status: 409 },
    { code: 'environment', status: 409 },
    { code: 'provision', status: 409 },
  ] as const

  for (const refusal of refusals) {
    it(`answers ${refusal.status} for ${refusal.code}`, async () => {
      const r = await rig()
      r.daemon.acceptRuns(starter({ ok: false, code: refusal.code, message: 'no' }))

      const result = await call(r.daemon, '/api/runs', {
        method: 'POST',
        body: { workflow: 'w' },
      })

      expect(result.status).toBe(refusal.status)
      expect(ErrorResponseSchema.parse(result.body).error).toBe(refusal.code)
    })
  }

  const malformed = [
    { label: 'neither field', body: {} },
    { label: 'both fields', body: { workflow: 'w', resume: 'r' } },
    { label: 'an unknown field', body: { workflow: 'w', force: true } },
    { label: 'an empty id', body: { workflow: '' } },
  ] as const

  for (const testCase of malformed) {
    it(`rejects ${testCase.label} without reaching the starter`, async () => {
      const r = await rig()
      const port = starter()
      r.daemon.acceptRuns(port)

      const result = await call(r.daemon, '/api/runs', { method: 'POST', body: testCase.body })

      expect(result.status).toBe(400)
      expect(ErrorResponseSchema.parse(result.body).error).toBe('invalid_request')
      expect(port.calls).toEqual([])
    })
  }

  it('still requires the token', async () => {
    const r = await rig()
    r.daemon.acceptRuns(starter())

    const result = await call(r.daemon, '/api/runs', {
      method: 'POST',
      body: { workflow: 'w' },
      token: 'wrong',
    })

    expect(result.status).toBe(401)
  })
})

describe('halting a run (pause / stop)', () => {
  it('hands a live run’s pause and stop to its host, and answers 202', async () => {
    const r = await rig()
    const modes: string[] = []
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      halt: async (mode) => {
        modes.push(mode)
      },
    })

    expect((await call(r.daemon, `/api/runs/${RUN_ID}/pause`, { method: 'POST', body: {} })).status).toBe(202)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/stop`, { method: 'POST', body: {} })).status).toBe(202)
    expect(modes).toEqual(['paused', 'cancelled'])
  })

  it('answers with what the drain is still waiting on, when the host says', async () => {
    const r = await rig()
    r.daemon.register({
      runId: RUN_ID,
      control: r.control,
      pools: r.pools,
      admission: { ceiling: () => 4, inFlight: () => 1, wakeAt: () => undefined },
      halt: async () => [{ node: 'a', doing: 'agent_turn' as const, harness: 'claude-code' }],
    })

    const result = await call(r.daemon, `/api/runs/${RUN_ID}/pause`, { method: 'POST', body: {} })

    expect(result.status).toBe(202)
    expect(HaltResponseSchema.parse(result.body)).toEqual({
      ok: true,
      waitingOn: [{ node: 'a', doing: 'agent_turn', harness: 'claude-code' }],
    })
  })

  it('refuses for a host that cannot halt', async () => {
    const r = await rig()
    const result = await call(r.daemon, `/api/runs/${RUN_ID}/pause`, { method: 'POST', body: {} })
    expect(result).toMatchObject({ status: 501, body: { error: 'halt_unsupported' } })
  })

  it('cancels a run nobody is hosting, and will not pause one', async () => {
    const r = await rig()
    r.journal.createRun('orphan', makeWorkflow())

    const paused = await call(r.daemon, '/api/runs/orphan/pause', { method: 'POST', body: {} })
    expect(paused).toMatchObject({ status: 409, body: { error: 'run_not_live' } })

    const stopped = await call(r.daemon, '/api/runs/orphan/stop', { method: 'POST', body: {} })
    expect(stopped.status).toBe(200)
    expect(r.journal.run('orphan')?.status).toBe('cancelled')

    const again = await call(r.daemon, '/api/runs/orphan/stop', { method: 'POST', body: {} })
    expect(again).toMatchObject({ status: 409, body: { error: 'run_not_running' } })
  })
})

describe('a run’s own job', () => {
  it('serves no app shell: every path needs the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-daemon-'))
    const journal = openJournal(dir)
    const built = bundle()
    const daemon = await startDaemon({ journal, uiDir: built.uiDir, serveUi: false })
    cleanups.push(async () => {
      await daemon.close()
      journal.close()
      rmSync(dir, { recursive: true, force: true })
    })

    expect((await raw(daemon, '/', { token: null })).status).toBe(401)
    // With the token it is still not a page: there is none to serve here.
    expect((await raw(daemon, '/')).status).toBe(404)
  })
})
