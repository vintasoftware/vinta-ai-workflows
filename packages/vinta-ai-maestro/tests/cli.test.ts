/**
 * The CLI entrypoint.
 *
 * Every test here invokes a command *function* with an injected `Io`, never a
 * built binary through a shell. That is not only faster: it is what lets the
 * §11 assertions be exact. "The token is never logged" is not checkable against
 * a subprocess's interleaved stdio — it is checkable against the complete,
 * separated list of lines the command emitted, which is what `recorder()`
 * below collects.
 *
 * Nothing in this file consults the machine's PATH or its real repository. The
 * doctor's binaries are fakes written into a temp directory, the workflows are
 * written per test, and every `.vinta-ai-maestro/` store is a temp directory that is
 * removed afterwards — including the ones the purge tests try, and fail, to
 * escape.
 */
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { amendRun, type AmendResult } from '../src/amend/amend.ts'
import { doctorCommand, type DoctorOverrides } from '../src/cli/doctor.ts'
import { FAILED, OK, USAGE, type Io } from '../src/cli/io.ts'
import { main } from '../src/cli/index.ts'
import { purgeCommand } from '../src/cli/purge.ts'
import { pauseCommand, stopCommand } from '../src/cli/halt.ts'
import { logsCommand } from '../src/cli/logs.ts'
import { statusCommand } from '../src/cli/status.ts'
import {
  jobLogPathFor,
  jobPathFor,
  readJob,
  writeJob,
  type LaunchResult,
} from '../src/job/job.ts'
import { runCommand } from '../src/cli/run.ts'
import { claimUi, liveUis, uiRecordPath, warnStaleUis, writeUiRecord } from '../src/cli/ui-record.ts'
import { reviewCommand } from '../src/cli/review.ts'
import { readRecord, writeRecord } from '../src/authoring/record.ts'
import { RUNNING_VERSION } from '../src/version.ts'
import { jobArgs, policyPathFor, readStoredPolicy, toRunPolicy } from '../src/cli/policy.ts'
import { serveCommand, reachableUrl } from '../src/cli/serve.ts'
import { simulateCommand } from '../src/cli/simulate.ts'
import { gateCommand } from '../src/cli/gate.ts'
import { withCommand } from '../src/cli/with.ts'
import type { Daemon, DaemonRun } from '../src/daemon/index.ts'
import type { HarnessAdapter } from '../src/harness/adapter.ts'
import { MockAdapter } from '../src/harness/mock.ts'
import { openJournal } from '../src/journal/journal.ts'
import { LaneAdoptError } from '../src/lanes/pool.ts'
import { clearRedactions, redactValue } from '../src/log/index.ts'
import { refusal } from '../src/run/host.ts'
import { parseWorkflow } from '../src/validate.ts'
import type { EffectExecutor } from '../src/pipeline/effects.ts'
import { isWindows } from '../src/platform/platform.ts'
import {
  MAESTRO_NODE_ENV,
  MAESTRO_TURN_ENV,
  MAESTRO_RUN_ENV,
  MAESTRO_TOKEN_ENV,
  MAESTRO_URL_ENV,
} from '../src/resources/agent-leases.ts'
import { parsePostMortem } from '../src/postmortem/postmortem.ts'
import { fakeCli } from './support/fake-cli.ts'
import { renderGate } from './support/gate-script.ts'

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url))

const temps: string[] = []

const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-cli-'))
  temps.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of temps) {
    // **Best-effort, and it has to be.** A test that interrupts a `serve` with
    // runs still in flight leaves the journal open on purpose: that is the
    // production behaviour under test, because shutting down does not wait for
    // hours-long runs. Windows will not remove a file something still holds, so
    // failing this teardown would turn a correct behaviour into a red build —
    // which is exactly what it did the first time round.
    //
    // It hides no real leak. The failure that mattered — closing the journal
    // *under* a live scheduler — surfaces as an unhandled "the database
    // connection is not open" rejection, which vitest reports either way.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // Left for the OS to reap.
    }
  }
})

interface Recorder {
  readonly io: Io
  readonly out: string[]
  readonly err: string[]
  readonly asked: string[]
  /** Every line the command emitted, on either stream. */
  all(): string[]
}

/** `answer` is what `confirm` returns; a command that never asks is asserted on too. */
const recorder = (answer = false): Recorder => {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  return {
    out,
    err,
    asked,
    all: () => [...out, ...err],
    io: {
      // Commands print multi-line blocks; splitting keeps one array entry per
      // printed line, which is what the token assertion counts.
      out: (line) => out.push(...line.split('\n')),
      err: (line) => err.push(...line.split('\n')),
      confirm: async (question) => {
        asked.push(question)
        return answer
      },
    },
  }
}

const writeJson = (dir: string, name: string, value: unknown): string => {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
  return path
}

/** One agent turn, then done — the cheapest pipeline a projection can run. */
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

const workflowJson = (nodes: readonly Record<string, unknown>[]): Record<string, unknown> => ({
  schema_version: 1,
  id: 'cli-fixture',
  base_branch: 'main',
  defaults: { harness: 'claude-code', model: 'opus', pipeline: 'solo' },
  resources: { lane: { capacity: 2, kind: 'worktree' } },
  nodes,
  pipelines: { solo: SOLO },
})

/** `RunDeps.executor`: a host that owns its own lanes and supplies no facts. */
const NO_EFFECTS: EffectExecutor = { execute: async () => ({}) }

/** A fixture as the journal's `createRun` wants it. */
const parseWorkflowOrThrow = (value: unknown) => {
  const parsed = parseWorkflow(value)
  if (!parsed.ok) throw new Error('fixture workflow does not parse')
  return parsed.workflow
}

const node = (id: string, deps: readonly string[] = []): Record<string, unknown> => ({
  id,
  name: id,
  prompt_ref: `plan.md#${id}`,
  depends_on: deps.map((dep) => ({ node: dep, artifact: `${dep}'s artifact` })),
})

// ---------------------------------------------------------------------------
// Rig: the doctor's environment
// ---------------------------------------------------------------------------

const MISSING = '/nonexistent/vinta-ai-maestro-cli/not-a-binary'

/**
 * A machine where nothing is wrong. Each test breaks exactly one thing.
 *
 * These are `tests/support/fake-cli.ts`'s fakes rather than shell scripts, so
 * the doctor reaches them through `commandInvocation` the same way it reaches
 * a real npm-installed CLI on either platform. Every one of them is a plain
 * spec: nothing here branches on a subcommand, because the only question with
 * an *answer* is `--version` — `git worktree list` and `docker compose` just
 * have to succeed, which is what the spec's default exit already does.
 */
const healthyBins = (dir: string): DoctorOverrides => ({
  repoPath: dir,
  poolRoot: join(dir, 'pool'),
  summaryDir: join(dir, 'summaries'),
  perLaneBytes: 1,
  bins: {
    git: fakeCli(dir, 'git', { version: 'git version 2.45.2' }),
    // Probed only by the workflow below that declares a compose-delivered
    // database. For every other one the compose check is "not required by this
    // project" and this binary has only to exist.
    docker: fakeCli(dir, 'docker', {}),
    harness: { 'claude-code': fakeCli(dir, 'claude', { version: '9.9.9 (Claude Code)' }) },
  },
})

// ---------------------------------------------------------------------------
// 1: doctor
// ---------------------------------------------------------------------------

describe('vinta-ai-maestro doctor', () => {
  it('exits zero on a healthy environment and prints the report', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()

    expect(await doctorCommand([path], io.io, healthyBins(dir))).toBe(OK)
    expect(io.out.some((line) => line.includes('A run can start.'))).toBe(true)
    expect(io.out.some((line) => line.includes('FAIL'))).toBe(false)
  })

  it('knows a compose-delivered database needs docker compose', async () => {
    // `doctor` assembled its options with no `project`, so `needsCompose` was
    // handed `undefined` every time and reported "not required by this project"
    // for a workflow whose database is delivered by compose. A check nothing
    // can reach is worse than an absent one: it reads as a pass.
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', {
      ...workflowJson([node('a')]),
      project: {
        migrate_cmd: 'true',
        databases: {
          dev: {
            engine: 'postgres',
            delivery: 'compose',
            name: 'app',
            server_url: 'postgres://localhost:5432',
            connection_url_var: 'DATABASE_URL',
          },
        },
      },
    })
    const base = healthyBins(dir)
    const io = recorder()

    const code = await doctorCommand([path], io.io, {
      ...base,
      bins: { ...base.bins, docker: MISSING },
    })

    expect(code).toBe(FAILED)
    expect(io.out.some((line) => line.includes('docker compose: unavailable'))).toBe(true)
    expect(io.out.some((line) => line.includes('not required by this project'))).toBe(false)
  })

  /**
   * A project whose Postgres lives in some other checkout's compose stack could
   * pass `doctor` with that stack down and then die on the very first
   * `createdb`, before a single worktree existed. A preflight that cannot see
   * the one hard dependency of every lane is checking the easy half.
   */
  describe('shared servers', () => {
    /** A socket that accepts and says nothing — enough to answer "is it up". */
    const listening = async (): Promise<{ url: string; close: () => void }> => {
      const server = createServer()
      await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no port')
      return {
        url: `postgres://127.0.0.1:${address.port}`,
        close: () => {
          server.close()
        },
      }
    }

    const externalDb = (serverUrl: string): Record<string, unknown> => ({
      migrate_cmd: 'true',
      databases: {
        dev: {
          engine: 'postgres',
          delivery: 'external',
          name: 'app',
          server_url: serverUrl,
          connection_url_var: 'DATABASE_URL',
        },
      },
    })

    it('passes when the shared server answers', async () => {
      const server = await listening()
      try {
        const dir = makeTemp()
        const path = writeJson(dir, 'workflow.json', {
          ...workflowJson([node('a')]),
          // `dropdb` is probed now, and a silent socket is no Postgres: stubbed.
          project: {
            ...externalDb(server.url),
            databases: {
              dev: {
                ...(externalDb(server.url)['databases'] as { dev: object }).dev,
                dropdb_cmd: `"${process.execPath}" -e "process.exit(0)" --`,
              },
            },
          },
        })
        const io = recorder()

        expect(await doctorCommand([path], io.io, healthyBins(dir))).toBe(OK)
        expect(io.out.some((line) => line.includes(`${server.url} answers`))).toBe(true)
      } finally {
        server.close()
      }
    })

    it('fails, naming the address, when nothing is listening', async () => {
      // A port nothing could plausibly be on. The address is in the message
      // because "a server did not answer" is not something anyone can act on.
      const dead = 'postgres://127.0.0.1:1'
      const dir = makeTemp()
      const path = writeJson(dir, 'workflow.json', {
        ...workflowJson([node('a')]),
        project: externalDb(dead),
      })
      const io = recorder()

      expect(await doctorCommand([path], io.io, healthyBins(dir))).toBe(FAILED)
      expect(io.out.some((line) => line.includes(`nothing is listening on ${dead}`))).toBe(true)
    })

    it('does not probe a database the lane boots for itself', async () => {
      // A compose-delivered server is correctly unreachable now: the lane
      // starts it. Probing it would fail every run that uses one.
      const dir = makeTemp()
      const path = writeJson(dir, 'workflow.json', {
        ...workflowJson([node('a')]),
        project: {
          migrate_cmd: 'true',
          databases: {
            dev: {
              engine: 'postgres',
              delivery: 'compose',
              name: 'app',
              server_url: 'postgres://127.0.0.1:1',
              connection_url_var: 'DATABASE_URL',
            },
          },
        },
      })
      const io = recorder()

      expect(await doctorCommand([path], io.io, healthyBins(dir))).toBe(OK)
      expect(io.out.some((line) => line.includes('none declared'))).toBe(true)
    })
  })

  /**
   * The flag that makes the command usable before a resume: checked here rather
   * than for its effect, because the effect needs a real git and a lane
   * worktree — which `tests/doctor.test.ts` builds. What this cannot afford to
   * lose is the argv: an unknown option exits 2 with the usage text, so a
   * dropped `resume` option would turn the documented invocation into an error.
   */
  it('accepts --resume <run-id>', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()

    expect(await doctorCommand([path, '--resume', 'a-run'], io.io, healthyBins(dir))).toBe(OK)
    expect(io.err).toEqual([])
  })

  it('exits non-zero on a broken environment, and still reports every check', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const base = healthyBins(dir)
    const io = recorder()

    const code = await doctorCommand([path], io.io, {
      ...base,
      bins: { ...base.bins, harness: { 'claude-code': MISSING } },
    })

    expect(code).toBe(FAILED)
    expect(io.out.some((line) => line.includes('FAIL') && line.includes('claude-code'))).toBe(true)
    // The whole point of the command: one broken check does not hide the rest.
    expect(io.out.some((line) => line.includes('PASS') && line.includes('git'))).toBe(true)
    expect(io.out.some((line) => line.includes('A run cannot start'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 1b: the sentence a failed provision reaches the operator as
// ---------------------------------------------------------------------------

/**
 * A provision that failed for a reason `refusal` did not enumerate used to
 * reach the operator, and the daemon log, as "could not provision the lane pool
 * under …" and nothing else. A `git config` lock collision on resume said
 * exactly that, three times, with the real sentence — a git stderr line naming
 * a path — discarded on the way out.
 *
 * The §11 rule those cases were written to is about repository *contents*:
 * diffs, file bodies, gate output. `LaneSetupError` already settled that a
 * command's own complaint is not that, after the same shape of failure cost an
 * afternoon. This is the generic case of the same decision, with the same
 * guards: a cap, and the process's redaction set.
 */
describe('a lane pool refusal', () => {
  const fixture = (() => {
    const parsed = parseWorkflow(workflowJson([node('a')]))
    if (!parsed.ok) throw new Error('fixture workflow is invalid')
    return parsed.workflow
  })()

  it('carries an unenumerated error\u2019s kind and message', () => {
    const error = new Error(
      'Command failed: git config extensions.worktreeConfig true\n' +
        'error: could not lock config file /repo/.git/config: File exists',
    )

    const message = refusal(error, fixture, '/lanes')

    expect(message).toContain('/lanes')
    expect(message).toContain('Error')
    expect(message).toContain('could not lock config file')
  })

  it('lets a lane error speak for itself, with no generic line over it', () => {
    const message = refusal(
      new LaneAdoptError('run-1-lane-1', '/lanes/run-1-lane-1', 'not a linked git worktree'),
      fixture,
      '/lanes',
    )

    expect(message).toContain('run-1-lane-1')
    expect(message).toContain('not a linked git worktree')
    expect(message).not.toContain('could not provision the lane pool')
  })

  it('redacts a registered secret rather than repeating it', () => {
    // The daemon token is registered process-wide the moment it exists, and a
    // refusal is printed to a terminal *and* logged. The log's sink would catch
    // it; the sentence handed to the caller has to catch it itself.
    redactValue('token-abcdefghijklmnop')

    const message = refusal(
      new Error('Command failed: curl http://127.0.0.1:1/?t=token-abcdefghijklmnop'),
      fixture,
      '/lanes',
    )

    expect(message).not.toContain('token-abcdefghijklmnop')
    clearRedactions()
  })

  it('stays generic for an error with nothing to say', () => {
    const message = refusal({ nope: true }, fixture, '/lanes')

    expect(message).toBe('vinta-ai-maestro: could not provision the lane pool under /lanes.')
  })

  it('bounds a message that arrives enormous', () => {
    const message = refusal(new Error('x'.repeat(5_000)), fixture, '/lanes')

    expect(message.length).toBeLessThan(1_000)
    expect(message).toContain('…')
  })
})

// ---------------------------------------------------------------------------
// 2 & 3: simulate, and located validation errors
// ---------------------------------------------------------------------------

describe('vinta-ai-maestro simulate', () => {
  it('prints a projection for a valid workflow and exits zero', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a'), node('b', ['a'])]))
    const io = recorder()

    expect(await simulateCommand([path], io.io)).toBe(OK)
    const text = io.out.join('\n')
    expect(text).toContain('Projected wall clock')
    expect(text).toContain('Critical path')
    expect(text).toMatch(/\ba\b/)
    expect(text).toContain('b')
    expect(io.err).toEqual([])
  })

  it('exits non-zero on a cyclic workflow and names the cycle', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'cyclic.json', workflowJson([node('a', ['b']), node('b', ['a'])]))
    const io = recorder()

    expect(await simulateCommand([path], io.io)).toBe(FAILED)
    const text = io.err.join('\n')
    expect(text).toContain('dependency cycle')
    // The cycle itself, not just the word: an operator has to know which nodes.
    expect(text).toMatch(/a → b → a|b → a → b/)
  })

  it('reports located validation errors rather than a stack trace', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'broken.json', workflowJson([node('a'), node('b', ['ghost'])]))
    const io = recorder()

    expect(await simulateCommand([path], io.io)).toBe(FAILED)
    const text = io.err.join('\n')
    expect(text).toContain('nodes[1].depends_on[0].node: unknown node "ghost"')
    // A stack trace would carry frames and absolute module paths; none of that
    // is an operator's business, and some of it is repository content.
    expect(text).not.toMatch(/\n\s+at /)
    expect(text).not.toContain('node_modules')
  })

  it('reports an unreadable or non-JSON file without quoting its contents', async () => {
    const dir = makeTemp()
    const path = join(dir, 'not-json.json')
    writeFileSync(path, '{ "secret-from-the-repo": ', 'utf8')
    const io = recorder()

    expect(await simulateCommand([path], io.io)).toBe(FAILED)
    expect(io.err.join('\n')).toContain('is not valid JSON')
    expect(io.err.join('\n')).not.toContain('secret-from-the-repo')

    const missing = recorder()
    expect(await simulateCommand([join(dir, 'nope.json')], missing.io)).toBe(FAILED)
    expect(missing.err.join('\n')).toContain('cannot read workflow file')
  })
})

describe('vinta-ai-maestro with', () => {
  /** The daemon connection a turn started by `run` carries. Restored after. */
  const leaseEnv = async (body: () => Promise<void>): Promise<void> => {
    const prior = {
      [MAESTRO_URL_ENV]: process.env[MAESTRO_URL_ENV],
      [MAESTRO_TOKEN_ENV]: process.env[MAESTRO_TOKEN_ENV],
      [MAESTRO_RUN_ENV]: process.env[MAESTRO_RUN_ENV],
      [MAESTRO_NODE_ENV]: process.env[MAESTRO_NODE_ENV],
      [MAESTRO_TURN_ENV]: process.env[MAESTRO_TURN_ENV],
    }
    Object.assign(process.env, {
      [MAESTRO_URL_ENV]: 'http://127.0.0.1:4321',
      [MAESTRO_TOKEN_ENV]: 'lease-secret',
      [MAESTRO_RUN_ENV]: 'run-1',
      [MAESTRO_NODE_ENV]: 'phase-a',
      [MAESTRO_TURN_ENV]: 'turn-1',
    })
    try {
      await body()
    } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  const grant = () =>
    Response.json({ leaseId: 'lease-1', expiresAt: Date.now() + 30_000, ttlMs: 30_000 }, { status: 201 })

  /**
   * Agents were seen taking a semaphore, being refused, and then running the
   * command anyway — which is the stampede the pool exists to prevent, arrived
   * at by an agent behaving reasonably. The refusal it saw came from a wait that
   * gave up: one held HTTP request, and Node's own fetch stops waiting for a
   * response after about five minutes, which a test suite behind a capacity-1
   * semaphore beats regularly.
   */
  it('waits through "still queued" instead of failing', async () => {
    await leaseEnv(async () => {
      const posts: number[] = []
      let attempts = 0
      const request: typeof fetch = async (_input, init) => {
        if (init?.method !== 'POST') return Response.json({ ok: true })
        attempts += 1
        posts.push(attempts)
        // Queued behind another lane three times over, then granted.
        return attempts < 4 ? Response.json({ waiting: true }, { status: 202 }) : grant()
      }
      const io = recorder()
      const commands: string[] = []

      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        // The loop is the subject; its politeness between attempts is not, and
        // sleeping for real made this the slowest test in the file.
        sleep: async () => {},
        run: async (command) => {
          commands.push(command)
          return 0
        },
      })

      expect(code).toBe(0)
      // The command ran once, after the wait — not once per attempt, and not
      // instead of waiting.
      expect(commands).toEqual(['pnpm test'])
      expect(posts).toHaveLength(4)
      // And the turn says it is waiting, so a transcript shows a wait rather
      // than a silence.
      expect(io.all().join('\n')).toContain('waiting for "test-suite"')
    })
  })

  /**
   * Killing `with`'s command ends `docker compose run`, not its container, which
   * then ran on against the lane's databases after the lease went back. It is
   * stopped before the lease is released.
   */
  it('stops an interrupted command’s containers before releasing the lease', async () => {
    await leaseEnv(async () => {
      const prior = process.env.COMPOSE_PROJECT_NAME
      process.env.COMPOSE_PROJECT_NAME = 'repo_lane-1'
      try {
        const order: string[] = []
        const request: typeof fetch = async (_input, init) => {
          if (init?.method === 'POST') return grant()
          if (init?.method === 'DELETE') order.push('release')
          return Response.json({ ok: true })
        }
        await withCommand(['test-suite', '--', 'pnpm', 'test'], recorder().io, {
          fetch: request,
          sleep: async () => {},
          run: async (_command, _signal, interrupted) => {
            interrupted.value = true
            return 143
          },
          stopContainers: async (project) => {
            order.push(`stop ${project}`)
            return []
          },
        })
        expect(order).toEqual(['stop repo_lane-1', 'release'])
      } finally {
        if (prior === undefined) delete process.env.COMPOSE_PROJECT_NAME
        else process.env.COMPOSE_PROJECT_NAME = prior
      }
    })
  })

  /**
   * The client half of the queue-position fix. Each `202` names the wait, and
   * the next POST has to give that name back — otherwise the daemon cannot tell
   * a returning waiter from a new one, and re-queues it at the tail behind
   * everything that arrived while this loop was sleeping.
   */
  it('hands the daemon back the wait token it was given', async () => {
    await leaseEnv(async () => {
      const sent: (string | undefined)[] = []
      let attempts = 0
      const request: typeof fetch = async (_input, init) => {
        if (init?.method !== 'POST') return Response.json({ ok: true })
        attempts += 1
        const body = JSON.parse(String(init.body)) as { waitToken?: string }
        sent.push(body.waitToken)
        return attempts < 3
          ? Response.json({ waiting: true, waitToken: 'ticket-7' }, { status: 202 })
          : grant()
      }
      const io = recorder()

      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        sleep: async () => {},
        run: async () => 0,
      })

      expect(code).toBe(0)
      // Nothing to send on the first ask; the same ticket on every ask after.
      expect(sent).toEqual([undefined, 'ticket-7', 'ticket-7'])
    })
  })

  /**
   * A daemon from before the token still answers a bare `{ waiting: true }`.
   * That has to keep working — an agent whose CLI is newer than the daemon it
   * is talking to should wait exactly as well as it used to, not fail.
   */
  it('keeps waiting against a daemon that issues no wait token', async () => {
    await leaseEnv(async () => {
      let attempts = 0
      const request: typeof fetch = async (_input, init) => {
        if (init?.method !== 'POST') return Response.json({ ok: true })
        attempts += 1
        return attempts < 3 ? Response.json({ waiting: true }, { status: 202 }) : grant()
      }
      const io = recorder()
      const commands: string[] = []

      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        sleep: async () => {},
        run: async (command) => {
          commands.push(command)
          return 0
        },
      })

      expect(code).toBe(0)
      expect(commands).toEqual(['pnpm test'])
    })
  })

  it('never runs the command when the lease is refused for good', async () => {
    // The refusals waiting cannot fix — a resource this run does not declare is
    // the one an agent is most likely to reach for.
    await leaseEnv(async () => {
      const request: typeof fetch = async (_input, init) =>
        init?.method === 'POST'
          ? Response.json({ error: 'invalid_resource', issues: null }, { status: 400 })
          : Response.json({ ok: true })
      const io = recorder()
      const commands: string[] = []

      const code = await withCommand(['nope', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        run: async (command) => {
          commands.push(command)
          return 0
        },
      })

      expect(code).toBe(FAILED)
      expect(commands).toEqual([])
      // The refusal names what to change, and says what not to do about it —
      // the rule has to travel with the error, not only sit in a prompt the
      // agent read twenty minutes earlier.
      expect(io.err.join('\n')).toContain('declares no semaphore called "nope"')
      expect(io.err.join('\n')).toContain('Do not run the command without the lease')
    })
  })

  /**
   * "Held by another lane" was printed while the asking phase held the lease
   * itself — `with test-suite -- vinta-ai-maestro gate test` — which is the one
   * wait that never ends. The daemon names the holder now, and this says it.
   */
  it('says who holds the resource, and when it is its own phase', async () => {
    await leaseEnv(async () => {
      const bodies: unknown[] = []
      let attempts = 0
      const request: typeof fetch = async (_input, init) => {
        if (init?.method !== 'POST') return Response.json({ ok: true })
        attempts += 1
        bodies.push(JSON.parse(String(init.body)))
        const holders =
          attempts === 1
            ? [{ resource: 'test-suite', node: 'phase-b', lane: 'run-1-lane-2', via: 'with', pid: 99 }]
            : [{ resource: 'test-suite', node: 'phase-a', lane: 'run-1-lane-1', via: 'with', pid: 77 }]
        return attempts < 3
          ? Response.json({ waiting: true, waitToken: 'ticket', holders }, { status: 202 })
          : grant()
      }
      const io = recorder()

      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        sleep: async () => {},
        run: async () => 0,
      })

      expect(code).toBe(0)
      const text = io.err.join('\n')
      expect(text).toContain('"test-suite" is held by phase phase-b (lane run-1-lane-2) through `with` (pid 99)')
      // Said again when the holder changed, and this time it is the asker.
      expect(text).toContain('"test-suite" is held by your own phase through `with` (pid 77)')
      expect(text).not.toContain('another lane')
      // The session and the process go with every ask.
      expect(bodies[0]).toMatchObject({ turn: 'turn-1', pid: process.pid })
    })
  })

  it('tells the agent to end its turn when the run is pausing, and runs nothing', async () => {
    await leaseEnv(async () => {
      let attempts = 0
      const request: typeof fetch = async (_input, init) => {
        if (init?.method !== 'POST') return Response.json({ ok: true })
        attempts += 1
        return attempts === 1
          ? Response.json({ waiting: true, waitToken: 'ticket', holders: [] }, { status: 202 })
          : Response.json({ error: 'run_pausing', issues: null }, { status: 409 })
      }
      const io = recorder()
      const commands: string[] = []

      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        sleep: async () => {},
        run: async (command) => {
          commands.push(command)
          return 0
        },
      })

      expect(code).toBe(FAILED)
      expect(commands).toEqual([])
      const text = io.err.join('\n')
      expect(text).toContain('"test-suite" is free, but others queued for it first.')
      expect(text).toContain('the run is pausing')
      expect(text).toContain('End your turn now')
    })
  })

  it('acquires, runs, and releases while keeping the daemon token off output', async () => {
    const prior = {
      url: process.env[MAESTRO_URL_ENV],
      token: process.env[MAESTRO_TOKEN_ENV],
      run: process.env[MAESTRO_RUN_ENV],
      node: process.env[MAESTRO_NODE_ENV],
    }
    Object.assign(process.env, {
      [MAESTRO_URL_ENV]: 'http://127.0.0.1:4321',
      [MAESTRO_TOKEN_ENV]: 'lease-secret',
      [MAESTRO_RUN_ENV]: 'run-1',
      [MAESTRO_NODE_ENV]: 'phase-a',
    })
    const requests: { url: string; init?: RequestInit }[] = []
    const request: typeof fetch = async (input, init) => {
      const url = String(input)
      requests.push({ url, ...(init === undefined ? {} : { init }) })
      if (init?.method === 'POST') {
        return Response.json({ leaseId: 'lease-1', expiresAt: Date.now() + 30_000, ttlMs: 30_000 })
      }
      return Response.json({ ok: true })
    }
    const io = recorder()
    const commands: string[] = []

    try {
      const code = await withCommand(['test-suite', '--', 'pnpm', 'test'], io.io, {
        fetch: request,
        run: async (command) => {
          commands.push(command)
          return 7
        },
      })

      expect(code).toBe(7)
      expect(commands).toEqual(['pnpm test'])
      expect(requests.map((entry) => entry.init?.method)).toEqual(['POST', 'DELETE'])
      expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
        resources: ['test-suite'],
        holderNode: 'phase-a',
        pid: process.pid,
      })
      expect(io.all().join('\n')).not.toContain('lease-secret')
    } finally {
      for (const [key, value] of [
        [MAESTRO_URL_ENV, prior.url],
        [MAESTRO_TOKEN_ENV, prior.token],
        [MAESTRO_RUN_ENV, prior.run],
        [MAESTRO_NODE_ENV, prior.node],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('refuses outside an agent turn and validates the separator', async () => {
    const prior = process.env[MAESTRO_URL_ENV]
    delete process.env[MAESTRO_URL_ENV]
    const io = recorder()
    try {
      expect(await withCommand(['test-suite', '--', 'pnpm test'], io.io)).toBe(FAILED)
      expect(io.err.join('\n')).toContain('no live run')

      const usage = recorder()
      expect(await withCommand(['test-suite', 'pnpm test'], usage.io)).toBe(USAGE)
      expect(usage.err.join('\n')).toContain('with <resource> -- <cmd>')
    } finally {
      if (prior === undefined) delete process.env[MAESTRO_URL_ENV]
      else process.env[MAESTRO_URL_ENV] = prior
    }
  })
})

/**
 * The verb that took the gate command out of the agent's hands.
 *
 * `with` leaves the command with the agent and only wraps it; this replaces it
 * with an id, because the four gate runs a phase made before the gate node ran
 * a fifth were all outside the cache, and the implementer's were often not the
 * gate at all — it ran `project.commands` and reported the outer gate done.
 */
describe('vinta-ai-maestro gate', () => {
  const gateEnv = async (body: () => Promise<void>): Promise<void> => {
    const prior = {
      [MAESTRO_URL_ENV]: process.env[MAESTRO_URL_ENV],
      [MAESTRO_TOKEN_ENV]: process.env[MAESTRO_TOKEN_ENV],
      [MAESTRO_RUN_ENV]: process.env[MAESTRO_RUN_ENV],
      [MAESTRO_NODE_ENV]: process.env[MAESTRO_NODE_ENV],
    }
    Object.assign(process.env, {
      [MAESTRO_URL_ENV]: 'http://127.0.0.1:4321',
      [MAESTRO_TOKEN_ENV]: 'gate-secret',
      [MAESTRO_RUN_ENV]: 'run-1',
      [MAESTRO_NODE_ENV]: 'phase-a',
    })
    try {
      await body()
    } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  it('says queued, naming the holder, until the gate has its pools, and running after', async () => {
    await gateEnv(async () => {
      const answers = [
        Response.json(
          {
            waiting: true,
            gateId: 'unit',
            state: 'queued',
            holders: [{ resource: 'test-suite', node: 'phase-b', lane: 'run-1-lane-2', via: 'gate_step' }],
          },
          { status: 202 },
        ),
        Response.json({ waiting: true, gateId: 'unit', state: 'running' }, { status: 202 }),
        Response.json({ gateId: 'unit', status: 'passed', exitCode: 0, cached: false, logRef: '/gates/unit.log' }),
      ]
      const bodies: unknown[] = []
      const request: typeof fetch = async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return answers.shift() as Response
      }
      const io = recorder()
      process.env[MAESTRO_TURN_ENV] = 'turn-9'
      try {
        expect(await gateCommand(['unit'], io.io, { fetch: request, sleep: async () => {} })).toBe(0)
      } finally {
        delete process.env[MAESTRO_TURN_ENV]
      }

      const text = io.err.join('\n')
      expect(text).toContain(
        'gate unit is queued, not running yet: "test-suite" is held by phase phase-b (lane run-1-lane-2) at its gate step.',
      )
      expect(text).toContain('gate unit is running. Waiting for it.')
      expect(text.indexOf('queued')).toBeLessThan(text.indexOf('is running'))
      expect(bodies[0]).toEqual({ gate: 'unit', holderNode: 'phase-a', turn: 'turn-9' })
    })
  })

  it('refuses a gate run inside its own phase’s `with`, telling it to run the gate on its own', async () => {
    await gateEnv(async () => {
      const request: typeof fetch = async () =>
        Response.json(
          {
            error: 'holds_required:test-suite',
            issues: null,
            holders: [{ resource: 'test-suite', node: 'phase-a', lane: 'run-1-lane-1', via: 'with', pid: 4242 }],
          },
          { status: 409 },
        )
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request, sleep: async () => {} })).toBe(FAILED)

      const text = io.err.join('\n')
      expect(text).toContain('your phase already holds "test-suite" through `vinta-ai-maestro with` (pid 4242)')
      expect(text).toContain('run `vinta-ai-maestro gate unit` on its own, not inside `with`')
    })
  })

  it('tells the agent to end its turn when the run is pausing', async () => {
    await gateEnv(async () => {
      const request: typeof fetch = async () =>
        Response.json({ error: 'run_pausing', issues: null }, { status: 409 })
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request, sleep: async () => {} })).toBe(FAILED)
      expect(io.err.join('\n')).toContain('the run is pausing, so nothing new is granted. End your turn now')
    })
  })

  it('asks by id and exits with the gate’s own code, saying where the output is', async () => {
    await gateEnv(async () => {
      const requests: { url: string; init?: RequestInit }[] = []
      const request: typeof fetch = async (input, init) => {
        requests.push({ url: String(input), ...(init === undefined ? {} : { init }) })
        return Response.json({
          gateId: 'unit',
          status: 'failed',
          exitCode: 3,
          cached: false,
          logRef: '/runs/run-1/nodes/phase-a/gates/unit.log',
        })
      }
      const io = recorder()

      // A red gate is a non-zero exit, not a CLI failure: the caller asked
      // whether the gate passed and this is the gate's answer.
      expect(await gateCommand(['unit'], io.io, { fetch: request })).toBe(3)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe('http://127.0.0.1:4321/api/runs/run-1/gates')
      // A gate *id* and the turn's own node. There is no field for a command.
      expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
        gate: 'unit',
        holderNode: 'phase-a',
      })
      expect(io.all().join('\n')).toContain('gate unit failed (exit 3)')
      expect(io.all().join('\n')).toContain('/runs/run-1/nodes/phase-a/gates/unit.log')
      // §11, and the same rule `with` is held to.
      expect(io.all().join('\n')).not.toContain('gate-secret')
    })
  })

  it('says when an answer came from the cache, so a green gate is not mistaken for a run', async () => {
    await gateEnv(async () => {
      const request: typeof fetch = async () =>
        Response.json({
          gateId: 'unit',
          status: 'passed',
          exitCode: 0,
          cached: true,
          logRef: '/runs/run-1/nodes/phase-a/gates/unit.log',
        })
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request })).toBe(0)
      expect(io.all().join('\n')).toContain('from cache')
    })
  })

  /**
   * The bug this loop exists for, asserted as the behaviour that would have
   * caught it.
   *
   * One awaited `fetch` is the obvious shape and it is wrong: Node abandons a
   * response whose headers have not arrived in five minutes, and a gate that
   * queues for a capacity-1 semaphore and then runs a suite is regularly
   * slower. In a measured fourteen-hour run this fired thirty-three times,
   * every one of them on the slowest gate and none on any other — and what the
   * agent read was that the daemon could not be reached, about gates that were
   * running fine and cached green results minutes later.
   */
  it('keeps asking while the gate is still running, rather than holding one request open', async () => {
    await gateEnv(async () => {
      let asks = 0
      const request: typeof fetch = async () => {
        asks += 1
        // Two "still running" answers, then the verdict.
        if (asks < 3) return Response.json({ waiting: true, gateId: 'unit' }, { status: 202 })
        return Response.json({
          gateId: 'unit',
          status: 'passed',
          exitCode: 0,
          cached: false,
          logRef: '/runs/run-1/nodes/phase-a/gates/unit.log',
        })
      }
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request, sleep: async () => {} })).toBe(0)
      expect(asks).toBe(3)

      // A waiting turn says it is waiting. A turn that went silent is what
      // made agents start checking whether anything was alive.
      const said = io.all().join('\n')
      expect(said).toContain('gate unit is running')
      // And it says the one thing that makes being killed here harmless —
      // because being killed here is the ordinary ending, and the agent's next
      // move either attaches to this gate or starts a second suite beside it.
      expect(said).toContain('run it again')
      expect(said).toContain('gate unit passed (exit 0)')
    })
  })

  it('does not read a “still running” answer as a verdict of its own', async () => {
    // `202` is the one 2xx that is not an answer. Treated as one, its body
    // does not parse as a result and the command reports a failure of its own
    // — the gate's real verdict never arrives, and a red suite and a broken
    // daemon become the same exit code.
    //
    // The gate's code here is deliberately neither `0` nor `FAILED`: those are
    // the two values this could return by accident and still look right.
    await gateEnv(async () => {
      let asks = 0
      const request: typeof fetch = async () => {
        asks += 1
        if (asks === 1) return Response.json({ waiting: true, gateId: 'unit' }, { status: 202 })
        return Response.json({
          gateId: 'unit',
          status: 'failed',
          exitCode: 4,
          cached: false,
          logRef: '/runs/run-1/nodes/phase-a/gates/unit.log',
        })
      }
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request, sleep: async () => {} })).toBe(4)
      expect(asks).toBe(2)
      expect(io.all().join('\n')).toContain('gate unit failed (exit 4)')
      expect(io.all().join('\n')).not.toContain('unreadable')
    })
  })

  it('waits through a daemon that is restarting, and gives up on one that is gone', async () => {
    await gateEnv(async () => {
      // A transport failure is not a refusal: a daemon between two ticks of a
      // restart is worth waiting through. What must not happen is an unbounded
      // retry against one that will never answer, which would hang the turn.
      let asks = 0
      const flaky: typeof fetch = async () => {
        asks += 1
        if (asks <= 3) throw new Error('ECONNREFUSED')
        return Response.json({
          gateId: 'unit',
          status: 'passed',
          exitCode: 0,
          cached: false,
          logRef: '/runs/run-1/nodes/phase-a/gates/unit.log',
        })
      }
      const io = recorder()
      expect(await gateCommand(['unit'], io.io, { fetch: flaky, sleep: async () => {} })).toBe(0)

      const gone = recorder()
      const dead: typeof fetch = async () => {
        throw new Error('ECONNREFUSED')
      }
      expect(await gateCommand(['unit'], gone.io, { fetch: dead, sleep: async () => {} })).toBe(
        FAILED,
      )
      expect(gone.err.join('\n')).toContain('could not reach the daemon')
      expect(gone.err.join('\n')).toContain('Do not run the gate command yourself')
    })
  })

  it('never suggests running the command by hand, whatever the refusal', async () => {
    // The lesson `with` had to learn the hard way: an error with no alternative
    // in it reads as permission to improvise one, and the improvised gate is
    // not the gate.
    await gateEnv(async () => {
      const request: typeof fetch = async () =>
        Response.json({ error: 'unknown_gate', issues: null }, { status: 400 })
      const io = recorder()

      expect(await gateCommand(['nope'], io.io, { fetch: request })).toBe(FAILED)
      expect(io.err.join('\n')).toContain('declares no gate called "nope"')
      expect(io.err.join('\n')).toContain('Do not run the gate command yourself')
    })
  })

  it('explains the one refusal that is about deadlock rather than a typo', async () => {
    await gateEnv(async () => {
      const request: typeof fetch = async () =>
        Response.json({ error: 'gate_needs_lane', issues: null }, { status: 409 })
      const io = recorder()

      expect(await gateCommand(['unit'], io.io, { fetch: request })).toBe(FAILED)
      expect(io.err.join('\n')).toContain('requires the lane resource your own phase is holding')
    })
  })

  it('refuses outside an agent turn, and rejects a command where an id belongs', async () => {
    const prior = process.env[MAESTRO_URL_ENV]
    delete process.env[MAESTRO_URL_ENV]
    try {
      const io = recorder()
      expect(await gateCommand(['unit'], io.io)).toBe(FAILED)
      expect(io.err.join('\n')).toContain('no live run')

      // `gate unit -- pnpm test` is the `with`-shaped mistake, and it is a
      // usage error rather than something to half-honour.
      const usage = recorder()
      expect(await gateCommand(['unit', '--', 'pnpm', 'test'], usage.io)).toBe(USAGE)
      expect(usage.err.join('\n')).toContain('gate <gate-id>')
    } finally {
      if (prior === undefined) delete process.env[MAESTRO_URL_ENV]
      else process.env[MAESTRO_URL_ENV] = prior
    }
  })
})

// ---------------------------------------------------------------------------
// 4 & 5: serve — the bind, the warning, and the token
// ---------------------------------------------------------------------------

/** An authoring session's record, as the `ui` that hosts it writes one. */
const authoringRecord = () => ({
  version: 1 as const,
  id: 'spec-20261129-abcdef',
  skill: 'create-spec' as const,
  harness: 'claude-code' as const,
  model: 'opus',
  effort: null,
  permission: 'auto' as const,
  status: 'awaiting_answers' as const,
  vendor_session: 'vendor-1',
  interview_dir: '.vinta-ai-workflows/interviews/spec-20261129-abcdef',
  prompt: 'p',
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
  created_at: '2026-11-29T00:00:00.000Z',
  updated_at: '2026-11-29T00:00:00.000Z',
})

/** Runs `serve`, captures the daemon, and lets it shut down immediately. */
const serve = async (
  argv: readonly string[],
): Promise<{ code: number; io: Recorder; daemon: Daemon }> => {
  const io = recorder()
  let captured: Daemon | null = null
  const code = await serveCommand(argv, io.io, {
    wait: async (daemon) => {
      captured = daemon
    },
  })
  if (captured === null) throw new Error('serve never started a daemon')
  return { code, io, daemon: captured }
}

describe('vinta-ai-maestro serve', () => {
  it('binds loopback by default and prints the URL', async () => {
    const dir = makeTemp()
    const { code, io, daemon } = await serve(['--repo', dir])

    expect(code).toBe(OK)
    expect(daemon.host).toBe('127.0.0.1')
    expect(io.out.some((line) => line.includes(daemon.url))).toBe(true)
    // Loopback is the default, so nothing is warned about.
    expect(io.err).toEqual([])
  })

  it('warns and names the host when --host is given', async () => {
    const dir = makeTemp()
    const { code, io, daemon } = await serve(['--repo', dir, '--host', '0.0.0.0'])

    expect(code).toBe(OK)
    const warning = io.err.join('\n')
    expect(warning).toContain('0.0.0.0')
    expect(warning).toContain('reachable from other machines')
    // The warning is about exposure; leaking the token into it would be the
    // exposure it is warning about.
    expect(warning).not.toContain(daemon.token)
  })

  it('writes the token on exactly one line, and never to a log', async () => {
    const dir = makeTemp()
    const { io, daemon } = await serve(['--repo', dir])

    const carrying = io.all().filter((line) => line.includes(daemon.token))
    expect(carrying).toHaveLength(1)
    // …and that one line is the URL, not prose that happens to quote it.
    expect(carrying[0]?.trim()).toBe(`${daemon.url}/?token=${daemon.token}`)
    // Never on stderr, which is where warnings and anything log-shaped goes.
    expect(io.err.some((line) => line.includes(daemon.token))).toBe(false)
  })

  it('warns on --host without leaking the token there either', async () => {
    const dir = makeTemp()
    const { io, daemon } = await serve(['--repo', dir, '--host', '0.0.0.0'])

    expect(io.all().filter((line) => line.includes(daemon.token))).toHaveLength(1)
  })

  it('records the release it serves while up, and says when the package under it changed', async () => {
    const dir = makeTemp()
    const io = recorder()
    let during: ReturnType<typeof liveUis> = []
    const code = await serveCommand(['--repo', dir], io.io, {
      versionCheckMs: 5,
      installedVersion: () => '99.0.0',
      wait: async () => {
        during = liveUis(dir)
        const deadline = Date.now() + 2_000
        while (!io.err.some((line) => line.includes('99.0.0')) && Date.now() < deadline) {
          await new Promise((resolve_) => setTimeout(resolve_, 5))
        }
      },
    })
    expect(code).toBe(OK)
    expect(during).toEqual([expect.objectContaining({ pid: process.pid, version: RUNNING_VERSION })])
    // Said once, however many checks see it.
    expect(io.err.filter((line) => line.includes(`serving ${RUNNING_VERSION}, but 99.0.0 is now installed`))).toHaveLength(1)
    // Gone with the process, so nothing warns about a ui that is not there.
    expect(liveUis(dir)).toEqual([])
  })

  it('has run and status warn about a live ui serving another release', async () => {
    const dir = makeTemp()
    writeUiRecord(dir, { pid: process.pid, version: '0.0.1-old', startedAt: 0 })
    const io = recorder()
    expect(await statusCommand(['--repo', dir], io.io)).toBe(OK)
    expect(io.err.join('\n')).toContain(`the ui running as pid ${process.pid} is serving 0.0.1-old, but this is ${RUNNING_VERSION}`)

    // A record whose process is gone is no ui at all, and is cleared.
    const quiet = recorder()
    warnStaleUis(dir, quiet.io, RUNNING_VERSION, () => false)
    expect(quiet.err).toEqual([])
    expect(liveUis(dir)).toEqual([])
  })

  it('refuses a second ui on a project, and leaves the first one’s sessions running', async () => {
    const dir = makeTemp()
    // Another live process, standing in for the first `ui`: the test's own pid
    // is this `ui`'s, and a dead pid would not count as serving anything.
    const first = process.ppid
    writeUiRecord(dir, { pid: first, version: RUNNING_VERSION, startedAt: 0 })
    const store = join(dir, '.vinta-ai-maestro')
    writeRecord(store, { ...authoringRecord(), status: 'working' })

    const io = recorder()
    let started = false
    const code = await serveCommand(['--repo', dir], io.io, {
      wait: async () => {
        started = true
      },
    })

    expect(code).toBe(FAILED)
    expect(started).toBe(false)
    expect(io.err.join('\n')).toContain(`a ui is already serving this project (pid ${first}`)
    expect(io.err.join('\n')).toContain(uiRecordPath(dir, first))
    // The first `ui`'s turn is still its own: nothing marked it interrupted.
    expect(readRecord(store, authoringRecord().id)?.status).toBe('working')
    // The refused `ui` left no record, so the first one is still the only one.
    expect(liveUis(dir).map((ui) => ui.pid)).toEqual([first])
  })

  it('starts when the only other ui record is from a process that is gone', async () => {
    const dir = makeTemp()
    writeUiRecord(dir, { pid: 999_999_999, version: '0.0.1-old', startedAt: 0 })
    const { code } = await serve(['--repo', dir])
    expect(code).toBe(OK)
    // The dead record was dropped on the way, and this one's own went with it.
    expect(liveUis(dir)).toEqual([])
  })

  it('has two uis claiming at once both refuse, rather than both serve', () => {
    const dir = makeTemp()
    writeUiRecord(dir, { pid: 1001, version: RUNNING_VERSION, startedAt: 2 })
    const claim = claimUi(dir, { pid: 1002, version: RUNNING_VERSION, startedAt: 1 }, () => true)
    expect(claim).toEqual({ ok: false, holder: expect.objectContaining({ pid: 1001 }) })
    expect(liveUis(dir, () => true).map((ui) => ui.pid)).toEqual([1001])
  })

  it('has review open point at the page a running ui already serves', async () => {
    const dir = makeTemp()
    writeUiRecord(dir, { pid: process.ppid, version: RUNNING_VERSION, startedAt: 0 })
    const workflow = join(dir, 'ai-plans', 'feat', 'feat.workflow.json')
    mkdirSync(dirname(workflow), { recursive: true })
    writeFileSync(workflow, '{}\n')

    const io = recorder()
    let started = false
    const code = await reviewCommand(['open', workflow, '--repo', dir], io.io, {
      serve: {
        wait: async () => {
          started = true
        },
      },
    })

    expect(code).toBe(OK)
    expect(started).toBe(false)
    expect(io.out.join('\n')).toContain(`(pid ${process.ppid}) serves this review`)
    expect(io.out.join('\n')).toContain('#/plans/')
  })

  it('rejects a nonsense --port as a usage error', async () => {
    const io = recorder()
    expect(await serveCommand(['--port', 'eighty'], io.io)).toBe(USAGE)
    expect(io.err.join('\n')).toContain('--port must be an integer')
  })
})

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

describe('vinta-ai-maestro run', () => {
  it('brings the daemon up before executing, and freezes the snapshot', async () => {
    // Every test in this block injects `executor`, which is the seam a host —
    // or a test that is not about the host composition — uses to own its own
    // effect bodies and lanes. The composed run is exercised below, against a
    // real git repository.
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a'), node('b', ['a'])]))
    const io = recorder()
    let daemon: Daemon | null = null

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'cli-run',
      onStarted: (started) => {
        daemon = started
      },
    })

    expect(code).toBe(OK)
    expect(daemon).not.toBeNull()
    // The job serves no UI, so it has no URL to hand anyone: `ui` is how a run
    // is watched, and it finds the job through `job.json`, which is gone once
    // the run is.
    expect(io.out.some((line) => line.includes('token='))).toBe(false)
    expect(readJob(dir, 'cli-run')).toBeNull()
    // §5.3: the snapshot the run executes, frozen into its own directory.
    expect(existsSync(join(dir, '.vinta-ai-maestro', 'runs', 'cli-run', 'workflow.json'))).toBe(true)
  })

  it('never writes its token to any stream', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()
    let daemon: Daemon | null = null

    await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'token-run',
      onStarted: (started) => {
        daemon = started
      },
    })

    const token = (daemon as unknown as Daemon).token
    expect(io.all().filter((line) => line.includes(token))).toHaveLength(0)
  })

  /**
   * §13.6's artifact, at the path `plan-feature` reads. A post-mortem is true
   * at exactly one moment — after `run_ended` — and this command is the only
   * place that moment is reachable with the journal still open, so a run that
   * ends without writing one leaves the planner nothing to compound on.
   */
  it('writes a post-mortem that validates against its own schema', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a'), node('b', ['a'])]))
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'pm-run',
    })

    expect(code).toBe(OK)
    const artifact = join(dir, '.vinta-ai-maestro', 'runs', 'pm-run', 'postmortem.json')
    expect(existsSync(artifact)).toBe(true)

    const parsed = parsePostMortem(JSON.parse(readFileSync(artifact, 'utf8')))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.report).toMatchObject({
      schema_version: 1,
      run_id: 'pm-run',
      workflow_id: 'cli-fixture',
      run: { status: 'done', node_count: 2 },
    })
    // Nothing observes dependency use, so the finding stays empty and its gap
    // stays in the file. That is this artifact's whole discipline.
    expect(parsed.report.findings.unused_dependencies).toEqual([])
    expect(parsed.report.gaps.map((gap) => gap.kind)).toContain('dependency_use_unrecorded')
    expect(io.out.some((line) => line.includes('post-mortem written to'))).toBe(true)
  })

  /**
   * Conflicts reach no event — `mergeWave` returns them in process — so the
   * host hands them over or the artifact says "unrecorded". Both readings are
   * pinned here, because an empty `wave_conflicts` means something different
   * under each.
   */
  it('stops a done run’s compose stacks, keeps their volumes, and says how to remove the rest', async () => {
    // Twenty containers were still up a day and a half after a run was done.
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()
    let asked = 0

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'tidy',
      stopStacks: async () => {
        asked += 1
        return [
          { project: 'repo_tidy-lane-1', lane: 'tidy-lane-1', stopped: true },
          { project: 'repo_tidy-integ', lane: 'tidy-integ', stopped: true },
        ]
      },
    })

    expect(code).toBe(OK)
    expect(asked).toBe(1)
    expect(io.out).toContain('vinta-ai-maestro: stopped 2 compose stack(s); their volumes are kept.')
    expect(io.out).toContain('  vinta-ai-maestro purge tidy --lanes')
    expect(io.out).toContain('  docker compose -p repo_tidy-lane-1 down -v')
    const journal = openJournal(dir)
    try {
      expect(journal.events('tidy').find((event) => event.type === 'stacks_stopped')?.payload).toEqual({
        stopped: ['repo_tidy-lane-1', 'repo_tidy-integ'],
        failed: [],
      })
    } finally {
      journal.close()
    }
  })

  it('leaves a failed run’s stacks up: it is resumable, and they are what someone debugs', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    let asked = 0
    await runCommand(['--foreground', path, '--repo', dir, '--on-failure', 'stop'], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: {
        execute: async () => {
          throw new Error('every effect fails')
        },
      },
      runId: 'broken',
      stopStacks: async () => {
        asked += 1
        return []
      },
    })
    expect(asked).toBe(0)
    const journal = openJournal(dir)
    try {
      expect(journal.run('broken')?.status).toBe('failed')
    } finally {
      journal.close()
    }
  })

  it('records conflicts from the integrator’s wave results when the journal has none', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a'), node('b')]))
    const io = recorder()

    await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'conflict-run',
      waveResults: () => [
        { wave: 1, conflicts: [{ nodes: ['a', 'b'], paths: ['src/models.py'], rounds: 2 }] },
      ],
    })

    const withRecord = parsePostMortem(
      JSON.parse(
        readFileSync(join(dir, '.vinta-ai-maestro', 'runs', 'conflict-run', 'postmortem.json'), 'utf8'),
      ),
    )
    expect(withRecord.ok).toBe(true)
    if (!withRecord.ok) return
    expect(withRecord.report.findings.wave_conflicts).toEqual([
      { wave: 1, nodes: ['a', 'b'], paths: ['src/models.py'], fix_rounds: 2 },
    ])
    expect(withRecord.report.gaps.map((gap) => gap.kind)).not.toContain(
      'integration_record_unavailable',
    )

    // The same run without the record: the journal is the record now
    // (`node_conflict`), so no conflicts is a finding, not a gap.
    const bare = makeTemp()
    const barePath = writeJson(bare, 'workflow.json', workflowJson([node('a'), node('b')]))
    await runCommand(['--foreground', barePath, '--repo', bare], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'bare-run',
    })
    const withoutRecord = parsePostMortem(
      JSON.parse(
        readFileSync(join(bare, '.vinta-ai-maestro', 'runs', 'bare-run', 'postmortem.json'), 'utf8'),
      ),
    )
    expect(withoutRecord.ok).toBe(true)
    if (!withoutRecord.ok) return
    expect(withoutRecord.report.findings.wave_conflicts).toEqual([])
    expect(withoutRecord.report.gaps.map((gap) => gap.kind)).not.toContain(
      'integration_record_unavailable',
    )
  })
})

// ---------------------------------------------------------------------------
// run, composed: the lane pool, the integrator and the production executor
// ---------------------------------------------------------------------------

/**
 * The assembled command, against a real repository.
 *
 * Everything here runs in a temp git repository created per test — never the
 * checkout the suite runs in — and the only agent is a `MockAdapter`, so no
 * model turn is spent proving that gates ran in lanes that were provisioned.
 */

/** A repository with one commit on `main`, and an identity to commit with. */
const gitRepo = (): string => {
  const dir = makeTemp()
  const git = (...args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: dir, stdio: 'ignore' })
  }
  git('init', '--initial-branch=main')
  git('config', 'user.email', 'tests@vinta-ai-maestro.invalid')
  git('config', 'user.name', 'vinta-ai-maestro tests')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'README.md'), 'fixture\n', 'utf8')
  git('add', '--all')
  git('commit', '-m', 'initial')
  return dir
}

/** Branch, one agent turn, the node's gates, then tracking and the wave merge. */
const PHASE = {
  states: [
    {
      id: 'implement',
      name: 'Implement',
      position: { x: 0, y: 0 },
      onEnter: [
        { id: 'e-branch', definitionId: 'git_branch' },
        { id: 'e-implement', definitionId: 'spawn_agent', params: { role: 'implementer' } },
      ],
    },
    {
      id: 'gate',
      name: 'Gate',
      position: { x: 200, y: 0 },
      onEnter: [{ id: 'e-gate', definitionId: 'run_gate' }],
    },
    {
      id: 'integrate',
      name: 'Integrate',
      position: { x: 400, y: 0 },
      onEnter: [
        { id: 'e-tracking', definitionId: 'write_tracking', params: { scope: 'phase' } },
        { id: 'e-merge', definitionId: 'git_merge' },
      ],
    },
    { id: 'done', name: 'Done', position: { x: 600, y: 0 }, data: { outcome: 'done' } },
    { id: 'failed', name: 'Failed', position: { x: 400, y: 200 }, data: { outcome: 'failed' } },
  ],
  transitions: [
    { id: 't-implemented', from: 'implement', to: 'gate' },
    { id: 't-gate-pass', from: 'gate', to: 'integrate', guard: 'gate.exit_code == 0' },
    { id: 't-gate-fail', from: 'gate', to: 'failed', guard: 'gate.exit_code != 0' },
    { id: 't-integrated', from: 'integrate', to: 'done' },
  ],
  initialStateIds: ['implement'],
  finalStateIds: ['done', 'failed'],
}

/** The gate leaves a file behind, which is how a test sees it ran, and where. */
const GATE_MARKER = 'gate-ran.txt'

const assemblyWorkflow = (
  nodes: readonly Record<string, unknown>[],
  laneCapacity = 1,
): Record<string, unknown> => ({
  schema_version: 1,
  id: 'assembly',
  base_branch: 'main',
  defaults: { harness: 'claude-code', model: 'opus', pipeline: 'phase' },
  resources: { lane: { capacity: laneCapacity, kind: 'worktree' } },
  // Declared rather than written as `touch`, which `cmd.exe` does not have.
  // The marker's *content* is never read — only that it exists, and where.
  gates: { unit: { cmd: renderGate({ append: { path: GATE_MARKER, line: 'ran' } }) } },
  nodes: nodes.map((entry) => ({ ...entry, gates: ['unit'] })),
  pipelines: { phase: PHASE },
})

/** A `MockAdapter` that records how much had been printed at the first dispatch. */
const dispatchSpy = (
  io: Recorder,
  onFirst: () => void = () => {},
): { adapter: HarnessAdapter; at: () => number } => {
  const mock = new MockAdapter({ id: 'claude-code' })
  let at = -1
  return {
    at: () => at,
    adapter: {
      id: mock.id,
      capabilities: mock.capabilities,
      preflight: () => mock.preflight(),
      spawn: (task) => {
        if (at < 0) {
          at = io.out.length
          onFirst()
        }
        return mock.spawn(task)
      },
    },
  }
}

const laneRoot = (dir: string): string => join(dir, '.vinta-ai-maestro', 'lanes')

/**
 * `tests/fixtures/repo/` — the fixture project with a SQLite database and a
 * migrate command — as a real git repo, plus the two gate scripts this file's
 * database test needs.
 *
 * The dependency tree is symlinked rather than installed, which is what lets
 * the fixture's scripts resolve `better-sqlite3`, and what `LanePool` then
 * mirrors into every lane as the same link rather than copying through it.
 */
const sqliteRepo = (): string => {
  const dir = makeTemp()
  cpSync(join(HERE, 'fixtures', 'repo'), dir, { recursive: true })
  // A *junction* on Windows, exactly as `LanePool.#copyDeps` mirrors it: a plain
  // directory symlink there needs SeCreateSymbolicLinkPrivilege, so an
  // unelevated run would fail to build the fixture rather than to test it.
  symlinkSync(
    join(HERE, '..', 'node_modules'),
    join(dir, 'node_modules'),
    isWindows() ? 'junction' : undefined,
  )

  const script = (name: string, body: string): void =>
    writeFileSync(join(dir, 'scripts', name), `${body}\n`, 'utf8')

  // The phase that dirties the lane. It fails if its own insert did not take,
  // so the check below cannot pass vacuously.
  script(
    'seed.mjs',
    [
      `import Database from 'better-sqlite3'`,
      `import { writeFileSync } from 'node:fs'`,
      `const db = new Database(process.env.DATABASE_URL)`,
      `db.prepare('INSERT INTO widgets (label) VALUES (?)').run('phase-a')`,
      `const rows = db.prepare('SELECT count(*) FROM widgets').pluck().get()`,
      `db.close()`,
      // Untracked, so only a clean of the worktree removes it.
      `writeFileSync('left-behind.txt', 'phase a')`,
      `if (rows !== 1) process.exit(1)`,
    ].join('\n'),
  )
  // The phase that inherits the lane. The table must exist — the template was
  // migrated — and be empty — the lane was recycled between the two.
  script(
    'check.mjs',
    [
      `import Database from 'better-sqlite3'`,
      `import { existsSync } from 'node:fs'`,
      `const db = new Database(process.env.DATABASE_URL, { readonly: true })`,
      `const rows = db.prepare('SELECT count(*) FROM widgets').pluck().get()`,
      `db.close()`,
      `if (rows !== 0 || existsSync('left-behind.txt')) process.exit(1)`,
    ].join('\n'),
  )

  const git = (...args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: dir, stdio: 'ignore' })
  }
  git('init', '--initial-branch=main')
  git('config', 'user.email', 'tests@vinta-ai-maestro.invalid')
  git('config', 'user.name', 'vinta-ai-maestro tests')
  git('config', 'commit.gpgsign', 'false')
  git('add', '--all')
  git('commit', '-m', 'initial')
  return dir
}

/**
 * Why each failed node failed, read back out of the run's own journal.
 *
 * Only ever used to *explain* an assertion that is already failing, so it
 * swallows its own errors: a diagnostic that throws replaces the failure it was
 * meant to describe.
 */
function whyNodesFailed(repo: string, runId: string): string {
  try {
    const journal = openJournal(repo)
    try {
      const reasons = journal
        .events(runId)
        .filter((event) => event.type === 'node_status')
        .map((event) => `${'nodeId' in event ? event.nodeId : '?'}: ${JSON.stringify(event.payload)}`)
      return `node statuses:\n${reasons.join('\n')}`
    } finally {
      journal.close()
    }
  } catch (error) {
    return `could not read the journal: ${String(error)}`
  }
}

/**
 * Every test below drives a *whole run*: a bound daemon, real git worktrees,
 * real gate processes, a scheduler going from start to `run_ended`. Idle they
 * take about a second; inside a full parallel suite on a busy machine they have
 * been measured at three and a half, against Vitest's 5s default. That margin
 * is not a margin, and two of them failed on it intermittently — always with
 * `Test timed out`, never with an assertion, never reproducibly on their own.
 *
 * So the headroom is here rather than in `vitest.config.ts`, whose per-platform
 * choice is deliberate and worth keeping: on macOS and Linux a *unit* test that
 * sits for five seconds is a deadlock and should be reported as one quickly.
 * These are not unit tests. The cost of the wider budget is bounded to the
 * suite that genuinely spawns processes, and it is the same reasoning the
 * config already applies to Windows — a slow machine is an environment, not a
 * bug.
 */
describe('vinta-ai-maestro run, composed', () => {
  it('carries the live lease connection and phase identity into each agent turn', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', assemblyWorkflow([node('a')]))
    const adapter = new MockAdapter({ id: 'claude-code' })

    expect(
      await runCommand(['--foreground', path, '--repo', dir], recorder().io, {
        adapters: { 'claude-code': adapter },
        runId: 'lease-env',
        doctor: healthyBins(dir),
        perLaneBytes: 1,
      }),
    ).toBe(OK)

    const env = adapter.spawned[0]?.env
    expect(env?.[MAESTRO_URL_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:/)
    expect(env?.[MAESTRO_TOKEN_ENV]).toBeTruthy()
    expect(env?.[MAESTRO_RUN_ENV]).toBe('lease-env')
    expect(env?.[MAESTRO_NODE_ENV]).toBe('a')
  })

  it('provisions lanes, runs gates in them, and reaches done', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', assemblyWorkflow([node('a'), node('b', ['a'])], 2))
    const io = recorder()
    let recordAtDispatch: ReturnType<typeof readJob> = null
    const spy = dispatchSpy(io, () => {
      recordAtDispatch = readJob(dir, 'e2e')
    })
    let registered: DaemonRun | null = null

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': spy.adapter },
      runId: 'e2e',
      doctor: healthyBins(dir),
      perLaneBytes: 1,
      onStarted: (_daemon, run) => {
        registered = run
      },
    })

    expect(io.err).toEqual([])
    expect(code).toBe(OK)

    // The pool: one worktree per lane slot, plus the integration worktree (§8).
    expect(existsSync(join(laneRoot(dir), 'e2e-lane-1'))).toBe(true)
    expect(existsSync(join(laneRoot(dir), 'e2e-lane-2'))).toBe(true)
    expect(existsSync(join(laneRoot(dir), 'e2e-integ'))).toBe(true)

    // The gate ran, and it ran in a lane — never in the checkout the operator
    // is sitting in. Which lane is the scheduler's business, not this test's.
    const marked = ['e2e-lane-1', 'e2e-lane-2'].filter((lane) =>
      existsSync(join(laneRoot(dir), lane, GATE_MARKER)),
    )
    expect(marked.length).toBeGreaterThan(0)
    expect(existsSync(join(dir, GATE_MARKER))).toBe(false)

    // Every node settled `done`, which takes the whole pipeline: a branch cut
    // in the lane, a green gate, a tracking commit and a wave merge.
    const report = parsePostMortem(
      JSON.parse(readFileSync(join(dir, '.vinta-ai-maestro', 'runs', 'e2e', 'postmortem.json'), 'utf8')),
    )
    expect(report.ok).toBe(true)
    if (!report.ok) return
    expect(report.report.run).toMatchObject({ status: 'done', node_count: 2 })

    // §13.6: the wave results came off the integrator this command built, so
    // an empty `wave_conflicts` means clean rather than unrecorded.
    expect(report.report.gaps.map((gap) => gap.kind)).not.toContain(
      'integration_record_unavailable',
    )
    expect(report.report.findings.wave_conflicts).toEqual([])

    // §9's amend path is reachable: the rebaser is registered on the run.
    expect(typeof (registered as unknown as DaemonRun).amend?.rebase).toBe('function')

    // Findable before the first agent runs — which is when `ui`, `pause` and
    // `stop` start being able to reach it. An operator who could only reach
    // the run afterwards could not steer anything.
    expect(recordAtDispatch).toMatchObject({ runId: 'e2e', pid: process.pid })
    expect(spy.at()).toBeGreaterThanOrEqual(0)

    // Teardown is never automatic (§8): the lanes outlive the run they served.
    expect(existsSync(join(laneRoot(dir), 'e2e-lane-1'))).toBe(true)
    expect(existsSync(join(dir, '.vinta-ai-workflows', 'worktrees', 'e2e-lane-1.yaml'))).toBe(true)
  })

  it('refuses on a failing doctor check, before anything is created', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', assemblyWorkflow([node('a')]))
    const bins = healthyBins(dir)
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      runId: 'sick',
      doctor: { ...bins, bins: { ...bins.bins, harness: { 'claude-code': MISSING } } },
      perLaneBytes: 1,
    })

    expect(code).toBe(FAILED)
    // The whole report, so the operator fixes every minute-zero failure at once.
    expect(io.out.some((line) => line.includes('FAIL') && line.includes('claude-code'))).toBe(true)
    expect(io.err.some((line) => line.includes('refusing to start'))).toBe(true)
    // Nothing was created: no lane, no store, not even a journal.
    expect(existsSync(laneRoot(dir))).toBe(false)
    expect(existsSync(join(dir, '.vinta-ai-maestro'))).toBe(false)
  })

  it('refuses on the pool’s disk probe, before a worktree exists', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', assemblyWorkflow([node('a')]))
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      runId: 'full',
      // The doctor's probe passes and the pool's does not, which is the case
      // that matters: §8's refusal is the pool's own, not a preflight opinion.
      doctor: healthyBins(dir),
      perLaneBytes: Number.MAX_SAFE_INTEGER,
    })

    expect(code).toBe(FAILED)
    expect(io.err.some((line) => line.includes('refusing to provision'))).toBe(true)
    expect(existsSync(laneRoot(dir))).toBe(false)
  })

  /**
   * §9's amend, against the live run rather than after it: the lanes run one
   * at a time, so while `c` is in flight `a` and `b` are already `done`, and
   * giving `b` a dependency on `a` moves a `done` node's base. That is exactly
   * the amendment `src/amend/` refuses as `rebase_unavailable` when the host
   * registered no integration worktree to rebase in.
   */
  it('rebases a done node’s branch when the live run is amended', async () => {
    const dir = gitRepo()
    const path = writeJson(
      dir,
      'workflow.json',
      assemblyWorkflow([node('a'), node('b'), node('c')]),
    )
    const amended = assemblyWorkflow([node('a'), node('b', ['a']), node('c')])
    const io = recorder()

    const mock = new MockAdapter({ id: 'claude-code' })
    let registered: DaemonRun | null = null
    let result: AmendResult | null = null

    const adapter: HarnessAdapter = {
      id: mock.id,
      capabilities: mock.capabilities,
      preflight: () => mock.preflight(),
      spawn: async (task) => {
        if (task.nodeId === 'c' && result === null) {
          const run = registered as unknown as DaemonRun
          const journal = openJournal(dir)
          try {
            result = await amendRun({
              journal,
              runId: 'amend',
              proposed: amended,
              // Exactly what the daemon builds from a registered run.
              runner: { statuses: () => run.control.statuses, ...run.amend },
            })
          } finally {
            journal.close()
          }
        }
        return await mock.spawn(task)
      },
    }

    expect(
      await runCommand(['--foreground', path, '--repo', dir], io.io, {
        adapters: { 'claude-code': adapter },
        runId: 'amend',
        doctor: healthyBins(dir),
        perLaneBytes: 1,
        onStarted: (_daemon, run) => {
          registered = run
        },
      }),
    ).toBe(OK)

    expect(typeof (registered as unknown as DaemonRun).amend?.rebase).toBe('function')
    const outcome = result as unknown as AmendResult
    expect(outcome).not.toBeNull()
    expect(outcome.ok ? undefined : outcome.code).not.toBe('rebase_unavailable')
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.rebased).toEqual(['b'])
  })

  /**
   * §8 end to end, through the one path that can switch it on: a workflow's
   * `project` block.
   *
   * Two phases, one lane, one forked SQLite database. `a` writes a row; `b`'s
   * gate refuses unless it finds a table (so the template was migrated) with
   * nothing in it (so the lane was recycled between the phases rather than
   * handed on with the previous phase's data).
   */
  it('forks a database per lane and hands the next phase a clean one', async () => {
    const dir = sqliteRepo()
    const path = writeJson(dir, 'workflow.json', {
      ...assemblyWorkflow([node('a'), node('b', ['a'])]),
      // These two gates are a probe of the lane's database, not a suite: `seed`
      // leaves the row `check` refuses. Run back to back on the merged tree,
      // as `wave_gates: final` would, the probe fails by design.
      defaults: { harness: 'claude-code', model: 'opus', pipeline: 'phase', wave_gates: 'off' },
      project: {
        migrate_cmd: 'node scripts/migrate.mjs',
        databases: {
          dev: { engine: 'sqlite', path: 'db.sqlite3', connection_url_var: 'DATABASE_URL' },
        },
      },
      gates: {
        seed: { cmd: 'node scripts/seed.mjs' },
        check: { cmd: 'node scripts/check.mjs' },
      },
      nodes: [
        { ...node('a'), gates: ['seed'] },
        { ...node('b', ['a']), gates: ['check'] },
      ],
    })
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      runId: 'db',
      doctor: healthyBins(dir),
      perLaneBytes: 1,
    })

    expect(io.err).toEqual([])
    expect(code).toBe(OK)

    // One lane, so `b` ran where `a` had: the gate that passed is the
    // assertion that it arrived migrated and empty.
    const lane = join(laneRoot(dir), 'db-lane-1')
    expect(existsSync(join(lane, 'db.sqlite3'))).toBe(true)
    // The fork is the lane's own file, never the main checkout's.
    expect(existsSync(join(dir, 'db.sqlite3'))).toBe(false)

    // Both gates passed, which is the whole assertion: `seed` refuses unless
    // its insert took, and `check` refuses unless the row is gone again.
    const gates = openJournal(dir)
    try {
      const results = gates
        .events('db')
        .filter((event) => event.type === 'gate_result')
        .map((event) => event.payload)
      expect(results).toMatchObject([
        { gate: 'seed', exit_code: 0, status: 'passed' },
        { gate: 'check', exit_code: 0, status: 'passed' },
      ])
    } finally {
      gates.close()
    }
  })

  /**
   * §8's other half: a compose-delivered database has no template to clone
   * from and therefore no reset, so its lane is single-use. The run must still
   * finish — the pool re-provisions the slot rather than resetting it.
   */
  it('re-provisions a lane whose databases cannot be reset, and still completes', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', {
      ...assemblyWorkflow([node('a'), node('b', ['a'])]),
      project: {
        migrate_cmd: 'true',
        databases: {
          dev: {
            engine: 'postgres',
            delivery: 'compose',
            name: 'app',
            server_url: 'postgres://localhost:5432',
            connection_url_var: 'DATABASE_URL',
          },
        },
      },
    })
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      runId: 'single',
      doctor: healthyBins(dir),
      perLaneBytes: 1,
    })

    // The reason, not just the fact. `failed nodes: b` is all stderr carries —
    // the *why* is a `node_status` payload in the journal, and without it a
    // failure here is a CI round spent learning nothing.
    expect(io.err, whyNodesFailed(dir, 'single')).toEqual([])
    expect(code).toBe(OK)

    // The slot was torn down and rebuilt between the phases, and what it left
    // is a lane like any other: one worktree, its summary rewritten.
    const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
    expect(worktrees).toHaveLength(3)
    expect(existsSync(join(laneRoot(dir), 'single-lane-1'))).toBe(true)
    expect(existsSync(join(dir, '.vinta-ai-workflows', 'worktrees', 'single-lane-1.yaml'))).toBe(
      true,
    )
  })

  it('provisions no database at all for a workflow with no project block', async () => {
    const dir = sqliteRepo()
    const path = writeJson(dir, 'workflow.json', assemblyWorkflow([node('a')]))
    const io = recorder()

    const code = await runCommand(['--foreground', path, '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      runId: 'plain',
      doctor: healthyBins(dir),
      perLaneBytes: 1,
    })

    expect(code).toBe(OK)
    // A lane is a worktree and nothing else: no template was built, no fork
    // was cloned, and no connection variable was invented.
    expect(readdirSync(join(laneRoot(dir), '.templates'))).toEqual([])
    expect(existsSync(join(laneRoot(dir), 'plain-lane-1', 'db.sqlite3'))).toBe(false)
  })

  /**
   * The two halves of the product, on one file.
   *
   * `plan-feature` writes `ai-plans/<id>/<id>.workflow.json`, a person opens the
   * editor and approves it, and the orchestrator starts from it. That flow is
   * only real if `serve` lists the very file `run` executes — no copy, no
   * relocation, and no flag on either command saying where to look.
   */
  it('lists in the editor exactly the file run executes, unmoved', async () => {
    const dir = makeTemp()
    mkdirSync(join(dir, 'ai-plans'), { recursive: true })
    const path = writeJson(
      dir,
      join('ai-plans', 'cli-fixture.workflow.json'),
      workflowJson([node('a')]),
    )

    // The editor's half: `serve --repo <dir>`, told nothing else, lists it.
    let listed: unknown
    let opened: unknown
    await serveCommand(['--repo', dir], recorder().io, {
      wait: async (daemon) => {
        const headers = { authorization: `Bearer ${daemon.token}` }
        listed = await (await fetch(`${daemon.url}/api/workflows`, { headers })).json()
        opened = await (
          await fetch(`${daemon.url}/api/workflows/cli-fixture`, { headers })
        ).json()
      },
    })
    expect(listed).toEqual({ workflows: [{ id: 'cli-fixture' }] })
    expect((opened as { id: string }).id).toBe('cli-fixture')

    // `run`'s half: the same path, executed without moving anything.
    const code = await runCommand(['--foreground', path, '--repo', dir], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'agreed-run',
    })
    expect(code).toBe(OK)
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(dir, '.vinta-ai-maestro', 'runs', 'agreed-run', 'workflow.json'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 6: purge
// ---------------------------------------------------------------------------

/** A store with two run directories, each holding a transcript. */
const storeWithRuns = (...runIds: readonly string[]): string => {
  const dir = makeTemp()
  for (const runId of runIds) {
    const nodeDir = join(dir, '.vinta-ai-maestro', 'runs', runId, 'nodes', 'p1')
    mkdirSync(nodeDir, { recursive: true })
    writeFileSync(join(nodeDir, 'transcript.jsonl'), '{"type":"session_started"}\n', 'utf8')
  }
  return dir
}

const runDir = (repo: string, runId: string): string =>
  join(repo, '.vinta-ai-maestro', 'runs', runId)

/** A run's store directory as `purge` prints it: relative, native separators. */
const runPath = (runId: string): string => join('.vinta-ai-maestro', 'runs', runId)

describe('vinta-ai-maestro purge', () => {
  it('--dry-run lists every target and deletes nothing', async () => {
    const dir = storeWithRuns('run-a', 'run-b')
    const io = recorder()

    expect(await purgeCommand(['--repo', dir, '--dry-run'], io.io)).toBe(OK)
    const text = io.out.join('\n')
    // Built with the platform's own separator, because the line this checks is
    // one a human reads on their own machine before confirming a deletion.
    // `purge` prints `relative()` output deliberately — a Windows operator
    // shown a posix path might not recognise it, and could paste it somewhere
    // that does not resolve. Unlike a git path (see `tracking.ts`) there is no
    // second consumer here with an opinion about separators.
    expect(text).toContain(runPath('run-a'))
    expect(text).toContain(runPath('run-b'))
    expect(text).toContain('nothing was deleted')
    // Not asked, because nothing was going to happen.
    expect(io.asked).toEqual([])
    expect(existsSync(runDir(dir, 'run-a'))).toBe(true)
    expect(existsSync(runDir(dir, 'run-b'))).toBe(true)
  })

  it('--yes deletes without asking', async () => {
    const dir = storeWithRuns('run-a', 'run-b')
    const io = recorder()

    expect(await purgeCommand(['--repo', dir, '--yes'], io.io)).toBe(OK)
    expect(io.asked).toEqual([])
    expect(existsSync(runDir(dir, 'run-a'))).toBe(false)
    expect(existsSync(runDir(dir, 'run-b'))).toBe(false)
  })

  it('deletes only the named run', async () => {
    const dir = storeWithRuns('run-a', 'run-b')
    const io = recorder()

    expect(await purgeCommand(['run-a', '--repo', dir, '--yes'], io.io)).toBe(OK)
    expect(existsSync(runDir(dir, 'run-a'))).toBe(false)
    expect(existsSync(runDir(dir, 'run-b'))).toBe(true)
  })

  it('forgets the purged run in the journal too, so the UI stops listing it', async () => {
    const dir = storeWithRuns('run-a', 'run-b')
    const fixture = parseWorkflow(workflowJson([node('a')]))
    if (!fixture.ok) throw new Error('fixture workflow is invalid')
    const seeded = openJournal(dir)
    seeded.createRun('run-a', fixture.workflow)
    seeded.createRun('run-b', fixture.workflow)
    seeded.append({ runId: 'run-a', nodeId: 'a', type: 'node_status', payload: { status: 'done' } })
    seeded.close()

    expect(await purgeCommand(['run-a', '--repo', dir, '--yes'], recorder().io)).toBe(OK)

    const journal = openJournal(dir)
    try {
      expect(journal.runs().map((row) => row.id)).toEqual(['run-b'])
      expect(journal.events('run-a')).toEqual([])
      expect(journal.nodes('run-a')).toEqual([])
      expect(journal.nodes('run-b')).toHaveLength(1)
    } finally {
      journal.close()
    }
  })

  it('asks before deleting, and a refusal deletes nothing', async () => {
    const dir = storeWithRuns('run-a')
    const refused = recorder(false)

    expect(await purgeCommand(['--repo', dir], refused.io)).toBe(FAILED)
    expect(refused.asked).toHaveLength(1)
    expect(refused.out.join('\n')).toContain(runPath('run-a'))
    expect(existsSync(runDir(dir, 'run-a'))).toBe(true)

    const accepted = recorder(true)
    expect(await purgeCommand(['--repo', dir], accepted.io)).toBe(OK)
    expect(accepted.asked).toHaveLength(1)
    expect(existsSync(runDir(dir, 'run-a'))).toBe(false)
  })

  it.each([
    '../../something',
    '..',
    '../runs',
    'a/../../b',
    '/etc',
    'nested/run',
  ])('refuses a run id that escapes .vinta-ai-maestro/ (%s)', async (escape) => {
    const dir = storeWithRuns('run-a')
    // A sibling of the store, which a successful traversal would reach.
    const outside = join(dir, 'keep-me')
    mkdirSync(outside, { recursive: true })
    const io = recorder(true)

    expect(await purgeCommand([escape, '--repo', dir, '--yes'], io.io)).toBe(FAILED)
    expect(io.err.join('\n')).toContain('refusing')
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(runDir(dir, 'run-a'))).toBe(true)
    expect(existsSync(join(dir, '.vinta-ai-maestro'))).toBe(true)
  })

  it('says so, and succeeds, when there is nothing to purge', async () => {
    const io = recorder()
    expect(await purgeCommand(['--repo', makeTemp(), '--yes'], io.io)).toBe(OK)
    expect(io.out.join('\n')).toContain('no run state to purge')

    const named = recorder()
    expect(await purgeCommand(['ghost', '--repo', makeTemp(), '--yes'], named.io)).toBe(OK)
    expect(named.out.join('\n')).toContain('no run state for "ghost"')
  })
})

// ---------------------------------------------------------------------------
// 7: dispatch
// ---------------------------------------------------------------------------

describe('vinta-ai-maestro dispatch', () => {
  it('prints help and exits zero for --help', async () => {
    for (const flag of ['--help', '-h', 'help']) {
      const io = recorder()
      expect(await main([flag], io.io)).toBe(OK)
      expect(io.out.join('\n')).toContain('usage: vinta-ai-maestro <command>')
      expect(io.err).toEqual([])
    }
  })

  it('answers a subcommand --help with that subcommand’s options, and exits zero', async () => {
    const io = recorder()
    expect(await main(['purge', '--help'], io.io)).toBe(OK)
    expect(io.out.join('\n')).toContain('usage: vinta-ai-maestro purge')
    expect(io.out.join('\n')).toContain('--dry-run')
  })

  it('exits 2 on an unknown subcommand, naming it, with help on stderr', async () => {
    const io = recorder()
    expect(await main(['simluate', 'x.json'], io.io)).toBe(USAGE)
    expect(io.err.join('\n')).toContain('unknown command "simluate"')
    expect(io.err.join('\n')).toContain('usage: vinta-ai-maestro <command>')
    expect(io.out).toEqual([])
  })

  it('exits 2 when no command is given', async () => {
    const io = recorder()
    expect(await main([], io.io)).toBe(USAGE)
    expect(io.out).toEqual([])
  })

  it('exits 2 when a command that needs a workflow is given none', async () => {
    for (const command of ['doctor', 'simulate', 'run']) {
      const io = recorder()
      expect(await main([command], io.io)).toBe(USAGE)
      expect(io.err.join('\n')).toContain(`usage: vinta-ai-maestro ${command}`)
    }
  })

  it('exits 2 on an unknown flag rather than ignoring it', async () => {
    const io = recorder()
    expect(await main(['simulate', 'x.json', '--fast'], io.io)).toBe(USAGE)
    expect(io.err.join('\n')).toContain('usage: vinta-ai-maestro simulate')
  })
})

describe('the URL the operator is handed', () => {
  /**
   * `--host 0.0.0.0` binds every interface, and the address the server reports
   * back is the wildcard — so the line printed to be opened, and shared, was
   * `http://0.0.0.0:<port>`, which resolves for nobody. The flag worked and the
   * URL did not.
   */
  it('names this machine on the network when the bind was a wildcard', () => {
    const found = {
      en0: [
        { family: 'IPv4', internal: false, address: '192.168.1.42' },
      ] as unknown as NodeJS.Dict<unknown>[string],
    }
    expect(reachableUrl('http://0.0.0.0:7777', found as never)).toBe('http://192.168.1.42:7777')
  })

  it('leaves a loopback bind exactly as it is', () => {
    expect(reachableUrl('http://127.0.0.1:7777', {} as never)).toBe('http://127.0.0.1:7777')
  })

  /** Better the address the operator can see is wrong than one that is invented. */
  it('keeps the wildcard when this machine has no network address', () => {
    const loopbackOnly = {
      lo0: [
        { family: 'IPv4', internal: true, address: '127.0.0.1' },
      ] as unknown as NodeJS.Dict<unknown>[string],
    }
    expect(reachableUrl('http://0.0.0.0:7777', loopbackOnly as never)).toBe('http://0.0.0.0:7777')
  })
})

/**
 * Picking a run back up — the half of durability the journal already made
 * possible and nothing could reach.
 *
 * Every test here builds the state a killed process leaves behind rather than
 * killing one: `createRun` freezes the snapshot and registers the nodes exactly
 * as a first attempt would, a `node_status` marks what finished, and the run
 * row is left `running` because nothing ever wrote `run_ended`. That is
 * precisely the shape a closed terminal used to produce, and it is the shape
 * `--resume` has to understand.
 */
describe('vinta-ai-maestro run --resume', () => {
  /** An interrupted run: `a` finished, `b` never started, the row still `running`. */
  const interrupt = (dir: string, runId: string): void => {
    const journal = openJournal(dir)
    try {
      const plan = parseWorkflow(workflowJson([node('a'), node('b', ['a'])]))
      if (!plan.ok) throw new Error('fixture workflow is invalid')
      journal.createRun(runId, plan.workflow)
      journal.append({ runId, nodeId: 'a', type: 'node_status', payload: { status: 'running' } })
      journal.append({ runId, nodeId: 'a', type: 'node_status', payload: { status: 'done' } })
      expect(journal.runs().find((row) => row.id === runId)?.status).toBe('running')
    } finally {
      journal.close()
    }
  }

  const statuses = (dir: string, runId: string, nodeId: string): string[] => {
    const journal = openJournal(dir)
    try {
      return journal
        .events(runId)
        .filter((event) => event.type === 'node_status' && event.nodeId === nodeId)
        .map((event) => (event.payload as { status: string }).status)
    } finally {
      journal.close()
    }
  }

  it('finishes the run without running the phase that was already done', async () => {
    const dir = makeTemp()
    interrupt(dir, 'resume-run')
    const io = recorder()

    const code = await runCommand(['--foreground', '--resume', 'resume-run', '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
    })

    expect(code).toBe(OK)
    expect(io.out).toContain('vinta-ai-maestro: run resume-run resumed (2 nodes).')
    // `a` carries the two transitions the dead process wrote and nothing more:
    // no second `running`, so it was never dispatched again. Re-running a
    // finished phase is the failure this whole path exists to avoid — it would
    // throw away its commits and its review.
    expect(statuses(dir, 'resume-run', 'a')).toEqual(['running', 'done'])
    // `b` is the work that was actually left.
    expect(statuses(dir, 'resume-run', 'b')).toEqual(['running', 'done'])
  })

  it('puts the run back to running, keeping when it originally started', async () => {
    const dir = makeTemp()
    interrupt(dir, 'attempt-run')
    const before = openJournal(dir)
    const startedAt = before.runs().find((row) => row.id === 'attempt-run')?.started_at
    before.close()

    await runCommand(['--foreground', '--resume', 'attempt-run', '--repo', dir], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
    })

    const journal = openJournal(dir)
    try {
      // The whole reason `run_resumed` is not a second `run_started`: that one
      // is an INSERT OR REPLACE carrying `started_at`, so replaying it would
      // move the run's beginning to whenever it was last picked up, and every
      // duration derived from the row would be short by the outage.
      expect(journal.runs().find((row) => row.id === 'attempt-run')?.started_at).toBe(startedAt)
      const resumed = journal.events('attempt-run').filter((e) => e.type === 'run_resumed')
      expect(resumed).toHaveLength(1)
      expect((resumed[0]?.payload as { attempt: number }).attempt).toBe(2)
    } finally {
      journal.close()
    }
  })

  it('refuses a run that already finished, rather than writing over its history', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    await runCommand(['--foreground', path, '--repo', dir], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'finished-run',
    })

    const io = recorder()
    const code = await runCommand(['--foreground', '--resume', 'finished-run', '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
    })

    expect(code).toBe(FAILED)
    expect(io.err.join('\n')).toContain('already finished')
  })

  it('refuses a run this store has never heard of', async () => {
    const dir = makeTemp()
    const io = recorder()

    const code = await runCommand(['--foreground', '--resume', 'ghost-run', '--repo', dir], io.io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
    })

    expect(code).toBe(FAILED)
    expect(io.err.join('\n')).toContain('no run "ghost-run"')
  })

  it('remembers the policy it ran under, and a later resume reuses it under any flag given', async () => {
    const dir = makeTemp()
    interrupt(dir, 'policy-run')
    const code = await runCommand(
      [
        '--foreground', '--resume', 'policy-run', '--repo', dir,
        '--on-failure', 'stop', '--retries', '2', '--retry-after', '15m', '--no-coordinator',
      ],
      recorder().io,
      { adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) }, executor: NO_EFFECTS },
    )
    expect(code).toBe(OK)
    expect(readStoredPolicy(dir, 'policy-run')).toEqual({
      permission: 'auto',
      'on-failure': 'stop',
      retries: '2',
      'retry-after': '15m',
      'no-coordinator': true,
    })

    // A second run, interrupted, with a stored policy from its first attempt.
    interrupt(dir, 'again-run')
    writeFileSync(
      policyPathFor(dir, 'again-run'),
      JSON.stringify({ permission: 'full', 'on-failure': 'stop', retries: '2', host: '127.0.0.2' }),
    )
    const seen: (readonly string[])[] = []
    const io = recorder()
    await runCommand(['--resume', 'again-run', '--repo', dir, '--retries', '4'], io.io, {
      launch: async (args) => {
        seen.push(args)
        return { ok: false, output: '' }
      },
    })
    const args = seen[0] ?? []
    const flag = (name: string): string | undefined => args[args.indexOf(name) + 1]
    expect(flag('--permission')).toBe('full')
    expect(flag('--on-failure')).toBe('stop')
    expect(flag('--host')).toBe('127.0.0.2')
    // Given on the command line, so it wins over the stored `2`.
    expect(flag('--retries')).toBe('4')
    expect(io.out.join('\n')).toContain("resuming with this run's stored --permission, --on-failure, --host")
  })

  it('leaves --permission to the job when nobody chose one, so the stored one can stand', () => {
    const io = recorder()
    const policy = toRunPolicy({}, io.io)
    if (policy === null) throw new Error('refused')
    expect(jobArgs({ kind: 'resume', runId: 'r' }, { repoPath: '/repo' }, policy, {})).not.toContain('--permission')
    const chosen = toRunPolicy({ permission: 'full' }, io.io)
    if (chosen === null) throw new Error('refused')
    expect(jobArgs({ kind: 'resume', runId: 'r' }, { repoPath: '/repo' }, chosen, {})).toEqual(
      expect.arrayContaining(['--permission', 'full']),
    )
  })

  it('refuses a workflow path and a --resume id together', async () => {
    const dir = makeTemp()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()

    // They name the run in incompatible ways — a document whose snapshot is not
    // frozen yet, and a run whose snapshot was frozen hours ago. Any precedence
    // rule here is a way to silently run a plan nobody asked for.
    const code = await runCommand(['--foreground', path, '--resume', 'x', '--repo', dir], io.io, {
      executor: NO_EFFECTS,
    })

    expect(code).toBe(USAGE)
  })
})

// ---------------------------------------------------------------------------
// Runs as background jobs
// ---------------------------------------------------------------------------

/**
 * Holds every session open after `session_started` until `release`, so a run
 * stays live long enough to be reached from outside — which is what every test
 * below is about.
 */
const holding = (): { adapter: HarnessAdapter; release(): void; live(): boolean } => {
  const inner = new MockAdapter({ id: 'claude-code' })
  let open!: () => void
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let parked = 0
  return {
    release: () => open(),
    live: () => parked > 0,
    adapter: {
      id: inner.id,
      capabilities: inner.capabilities,
      preflight: () => inner.preflight(),
      async spawn(task) {
        const outcome = await inner.spawn(task)
        if (!outcome.ok) return outcome
        const session = outcome.session
        return {
          ok: true,
          session: {
            id: session.id,
            events: {
              async *[Symbol.asyncIterator]() {
                let first = true
                for await (const event of session.events) {
                  yield event
                  if (first) {
                    first = false
                    parked += 1
                    await gate
                    parked -= 1
                  }
                }
              },
            },
            send: (text: string) => session.send(text),
            interrupt: () => session.interrupt(),
            kill: () => session.kill(),
          },
        }
      },
    },
  }
}

/** Polls until `read` holds, on real time: these tests cross real sockets. */
const eventually = async (read: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 400; i += 1) {
    if (read()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/**
 * `launch`, hosted in this process: the job is `run --foreground` with the
 * test's own deps, rather than a detached child that could not be handed an
 * executor. Everything else — the arguments, `job.json`, the token, the API —
 * is the real thing.
 */
const inProcessLaunch = (deps: Parameters<typeof runCommand>[2] = {}) => {
  const jobs: Promise<number>[] = []
  const argvs: (readonly string[])[] = []
  const ios: Recorder[] = []
  const launch = (args: readonly string[], runId: string): Promise<LaunchResult> => {
    argvs.push(args)
    const repo = args[args.indexOf('--repo') + 1] as string
    const io = recorder()
    ios.push(io)
    return new Promise((resolve) => {
      const job = runCommand(args.slice(1), io.io, {
        ...deps,
        onStarted: () => {
          const record = readJob(repo, runId)
          resolve(record === null ? { ok: false, output: 'no job.json' } : { ok: true, record })
        },
      })
      jobs.push(job)
      void job.then(() => resolve({ ok: false, output: io.all().join('\n') }))
    })
  }
  return { launch, jobs, argvs, ios }
}

const authed = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
})

describe('vinta-ai-maestro run, in the background', () => {
  it('hands the run to a job and returns, saying how to reach it', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const seen: (readonly string[])[] = []
    const io = recorder()

    const code = await runCommand([path, '--repo', dir, '--retries', '2'], io.io, {
      runId: 'bg-run',
      launch: async (args) => {
        seen.push(args)
        return {
          ok: true,
          record: { runId: 'bg-run', pid: 4242, url: 'http://127.0.0.1:1', token: 'secret-token', state: 'running', startedAt: 0 },
        }
      },
    })

    expect(code).toBe(OK)
    // The job is `run --foreground`, with every setting spelled out and the
    // id the launcher chose, so the two cannot disagree about which run it is.
    expect(seen[0]).toEqual(
      expect.arrayContaining(['run', '--foreground', '--run-id', 'bg-run', '--repo', dir, '--retries', '2', '--log-stderr']),
    )
    expect(seen[0]?.[1]).toBe(path)
    const printed = io.all().join('\n')
    expect(printed).toContain('run bg-run started (job pid 4242)')
    expect(printed).toContain('vinta-ai-maestro status bg-run')
    expect(printed).toContain('vinta-ai-maestro stop bg-run')
    // Where the run's state is, because a `ui` started in another checkout of
    // the same repository — the main one, while this run is in a worktree —
    // will not list it.
    expect(printed).toContain(`${dir}/.vinta-ai-maestro`)
    expect(printed).toContain(`--repo ${dir}`)
    // The job's token is in `job.json` and nowhere else.
    expect(printed).not.toContain('secret-token')
  })

  it('says what the job said when it refuses to start', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const io = recorder()

    const code = await runCommand([path, '--repo', dir], io.io, {
      runId: 'bg-refused',
      launch: async () => ({ ok: false, output: 'vinta-ai-maestro: refusing to start — reasons\n' }),
    })

    expect(code).toBe(FAILED)
    expect(io.err).toContain('vinta-ai-maestro: refusing to start — reasons')
    expect(io.err).toContain('vinta-ai-maestro: run bg-refused did not start.')
  })

  it('writes job.json for this user only while the job runs, and removes it after', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    const hold = holding()
    const { launch, jobs } = inProcessLaunch({ adapters: { 'claude-code': hold.adapter }, executor: NO_EFFECTS })
    const io = recorder()

    expect(await runCommand([path, '--repo', dir], io.io, { runId: 'job-file', launch })).toBe(OK)

    const record = readJob(dir, 'job-file')
    expect(record).toMatchObject({ runId: 'job-file', pid: process.pid, state: 'running' })
    if (!isWindows()) expect(statSync(jobPathFor(dir, 'job-file')).mode & 0o777).toBe(0o600)
    expect(io.all().join('\n')).not.toContain(record?.token as string)

    hold.release()
    expect(await jobs[0]).toBe(OK)
    expect(readJob(dir, 'job-file')).toBeNull()
  })

  it('refuses to resume a run that was stopped', async () => {
    const dir = gitRepo()
    const journal = openJournal(dir)
    journal.createRun('stopped-run', parseWorkflowOrThrow(workflowJson([node('a')])))
    journal.append({ runId: 'stopped-run', type: 'run_ended', payload: { status: 'cancelled' } })
    journal.close()
    const io = recorder()

    const code = await runCommand(['--resume', 'stopped-run', '--repo', dir], io.io, {
      launch: async () => {
        throw new Error('must not launch')
      },
    })

    expect(code).toBe(FAILED)
    expect(io.err.join('\n')).toContain('was stopped and cannot be resumed')
  })
})

describe('vinta-ai-maestro ui, with runs as jobs', () => {
  const plan = (dir: string): void => {
    mkdirSync(join(dir, 'ai-plans'), { recursive: true })
    writeFileSync(
      join(dir, 'ai-plans', 'cli-fixture.workflow.json'),
      JSON.stringify(workflowJson([node('a'), node('b', ['a'])])),
      'utf8',
    )
  }

  /** `POST /api/runs`, as a client with nothing but the URL and the token. */
  const submit = async (daemon: Daemon, body: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${daemon.url}/api/runs`, {
      method: 'POST',
      headers: authed(daemon.token),
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }

  it('launches a plan submitted over HTTP as a job, with the settings it was given', async () => {
    const dir = gitRepo()
    plan(dir)
    const { launch, jobs, argvs } = inProcessLaunch({
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
    })
    const seen: { status: number; body: any }[] = []

    await serveCommand(['--repo', dir, '--on-failure', 'stop'], recorder().io, {
      launch,
      wait: async (daemon) => {
        seen.push(await submit(daemon, { workflow: 'cli-fixture' }))
      },
    })

    expect(seen[0]?.status).toBe(201)
    const runId = seen[0]?.body.runId as string
    expect(runId.startsWith('cli-fixture-')).toBe(true)
    expect(argvs[0]).toEqual(expect.arrayContaining(['--foreground', '--run-id', runId, '--on-failure', 'stop']))
    expect(argvs[0]?.[1]).toBe(join(dir, 'ai-plans', 'cli-fixture.workflow.json'))

    expect(await jobs[0]).toBe(OK)
    const journal = openJournal(dir)
    try {
      expect(journal.run(runId)?.status).toBe('done')
    } finally {
      journal.close()
    }
  })

  it('answers 404 for a plan that is not in ai-plans/, and for one that would escape it', async () => {
    const dir = gitRepo()
    const seen: { status: number; body: any }[] = []

    await serveCommand(['--repo', dir], recorder().io, {
      launch: async () => {
        throw new Error('must not launch')
      },
      wait: async (daemon) => {
        seen.push(await submit(daemon, { workflow: 'nothing-here' }))
        seen.push(await submit(daemon, { workflow: '../../etc/passwd' }))
      },
    })

    expect(seen.map((entry) => [entry.status, entry.body.error])).toEqual([
      [404, 'unknown_workflow'],
      [404, 'unknown_workflow'],
    ])
  })

  it('refuses to resume a run that already finished', async () => {
    const dir = gitRepo()
    const path = writeJson(dir, 'workflow.json', workflowJson([node('a')]))
    await runCommand(['--foreground', path, '--repo', dir], recorder().io, {
      adapters: { 'claude-code': new MockAdapter({ id: 'claude-code' }) },
      executor: NO_EFFECTS,
      runId: 'served-done',
    })
    const seen: { status: number; body: any }[] = []

    await serveCommand(['--repo', dir], recorder().io, {
      wait: async (daemon) => {
        seen.push(await submit(daemon, { resume: 'served-done' }))
      },
    })

    expect(seen[0]?.status).toBe(409)
    expect(seen[0]?.body.error).toBe('run_finished')
  })

  it('forwards a live run’s reads, its socket and a pause to the job hosting it', async () => {
    const dir = gitRepo()
    plan(dir)
    const hold = holding()
    const { launch, jobs } = inProcessLaunch({
      adapters: { 'claude-code': hold.adapter },
      executor: NO_EFFECTS,
    })
    let runId = ''
    let jobToken = ''

    await serveCommand(['--repo', dir], recorder().io, {
      launch,
      wait: async (daemon) => {
        runId = (await submit(daemon, { workflow: 'cli-fixture' })).body.runId
        jobToken = readJob(dir, runId)?.token as string
        await eventually(() => hold.live(), 'the first turn to open')

        // A read the job answers: the live statuses only its scheduler holds.
        const snapshot = await fetch(`${daemon.url}/api/runs/${runId}`, { headers: authed(daemon.token) })
        expect(snapshot.status).toBe(200)
        expect(((await snapshot.json()) as any).nodes.find((n: any) => n.nodeId === 'a').status).toBe('running')

        // `ui`'s token is the browser's; the job's is never accepted here.
        const wrong = await fetch(`${daemon.url}/api/runs/${runId}`, { headers: authed(jobToken) })
        expect(wrong.status).toBe(401)

        // The run's socket, relayed: the backlog arrives as a frame.
        const ws = new WebSocket(`${daemon.url.replace('http', 'ws')}/ws?run=${runId}&since=0&token=${daemon.token}`)
        const frame = await new Promise<any>((resolve, reject) => {
          ws.once('message', (data) => resolve(JSON.parse(String(data))))
          ws.once('error', reject)
        })
        ws.close()
        expect(frame.channel).toBe('events')

        const paused = await fetch(`${daemon.url}/api/runs/${runId}/pause`, {
          method: 'POST',
          headers: authed(daemon.token),
          body: '{}',
        })
        expect(paused.status).toBe(202)
        hold.release()
        expect(await jobs[0]).toBe(FAILED)
      },
    })

    const journal = openJournal(dir)
    try {
      expect(journal.run(runId)?.status).toBe('paused')
      // `a`'s turn finished it; `b` never started.
      expect(Object.fromEntries(journal.nodes(runId).map((row) => [row.node_id, row.status]))).toEqual({
        a: 'done',
        b: 'pending',
      })
    } finally {
      journal.close()
    }
  })

  it('leaves its runs running when it exits', async () => {
    const dir = gitRepo()
    plan(dir)
    const hold = holding()
    const { launch, jobs, ios } = inProcessLaunch({
      adapters: { 'claude-code': hold.adapter },
      executor: NO_EFFECTS,
    })
    const io = recorder()
    let runId = ''

    // Returns the instant the POST does — an operator closing the UI mid-run.
    await serveCommand(['--repo', dir], io.io, {
      launch,
      wait: async (daemon) => {
        runId = (await submit(daemon, { workflow: 'cli-fixture' })).body.runId
      },
    })

    expect(readJob(dir, runId)).not.toBeNull()
    expect(io.all().join('\n')).not.toContain('interrupted')
    hold.release()
    expect(await jobs[0]).toBe(OK)
    expect(ios[0]?.all().join('\n')).toContain(`run ${runId} completed.`)
  })
})

describe('vinta-ai-maestro status, pause, stop, logs', () => {
  /** A run the journal says is `running`, with whatever job record a test wants. */
  const orphan = (dir: string, runId: string): void => {
    const journal = openJournal(dir)
    journal.createRun(runId, parseWorkflowOrThrow(workflowJson([node('a'), node('b', ['a'])])))
    journal.close()
  }

  it('lists runs, calling a running row with no job behind it interrupted', async () => {
    const dir = gitRepo()
    orphan(dir, 'orphaned')
    const io = recorder()

    expect(await statusCommand(['--repo', dir], io.io)).toBe(OK)
    const row = io.out.find((line) => line.startsWith('orphaned'))
    expect(row).toMatch(/interrupted\s+0\/2/)

    const one = recorder()
    expect(await statusCommand(['orphaned', '--repo', dir, '--json'], one.io)).toBe(OK)
    expect(JSON.parse(one.out.join(''))).toMatchObject({ runId: 'orphaned', state: 'interrupted', pid: null })
  })

  it('lists what the run decided without the operator', async () => {
    const dir = gitRepo()
    orphan(dir, 'decided')
    const journal = openJournal(dir)
    journal.append({
      runId: 'decided',
      nodeId: 'a',
      type: 'human_question',
      payload: { effect_id: 'agent-question:a:1', question: 'The agent stopped to ask for a decision.', kind: 'agent' },
    })
    journal.appendDecision('decided', 'a', {
      kind: 'answer',
      by: 'unattended',
      text: 'Schema — Add a column?\nAnswer: Add published_at (Recommended)',
      effect: 'agent-question:a:1',
    })
    journal.append({
      runId: 'decided',
      nodeId: 'a',
      type: 'human_answered',
      payload: { effect_id: 'agent-question:a:1', answer: '[{"selected":[0]}]', unattended: true },
    })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['decided', '--repo', dir], io.io)).toBe(OK)
    const out = io.out.join('\n')
    expect(out).toContain('Decided without you (1):')
    expect(out).toMatch(/a · unattended after \d+s · agent question → Schema: Add published_at \(Recommended\)/)
    const json = recorder()
    expect(await statusCommand(['decided', '--repo', dir, '--json'], json.io)).toBe(OK)
    expect(JSON.parse(json.out.join('')).unattended).toEqual([
      expect.objectContaining({ type: 'answer', node: 'a', category: 'agent_question', by: 'unattended' }),
    ])
  })

  it('lists the chores that failed, though their phases are done', async () => {
    const dir = gitRepo()
    orphan(dir, 'chores')
    const journal = openJournal(dir)
    journal.append({
      runId: 'chores',
      nodeId: 'b',
      type: 'chore_result',
      payload: { chore: 'review-canvas', status: 'failed', duration_ms: 1000 },
    })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['chores', '--repo', dir], io.io)).toBe(OK)
    const out = io.out.join('\n')
    expect(out).toContain('Chores that failed (1):')
    expect(out).toMatch(/b: review-canvas/)
    const json = recorder()
    expect(await statusCommand(['chores', '--repo', dir, '--json'], json.io)).toBe(OK)
    expect(JSON.parse(json.out.join('')).failedChores).toEqual([
      { node: 'b', chore: 'review-canvas', at: expect.any(Number) },
    ])
  })

  it('shows a phase staffed above its plan, and on whom', async () => {
    // 73 substitutions in one run, 24 of them a tier or two dearer than
    // planned, and `status` showed every one of those phases as just `running`.
    const dir = gitRepo()
    orphan(dir, 'staffed')
    const journal = openJournal(dir)
    journal.append({
      runId: 'staffed',
      nodeId: 'a',
      type: 'node_crew',
      payload: { member: 'tier4', tier: 4, substitute: true, instead_of: 'tier3-1', planned_tier: 3, reason: 'warm_session' },
    })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['staffed', '--repo', dir], io.io)).toBe(OK)
    expect(io.out.join('\n')).toContain('on tier4 instead of tier3-1, tier 3 → 4 (warm_session)')
    const json = recorder()
    expect(await statusCommand(['staffed', '--repo', dir, '--json'], json.io)).toBe(OK)
    expect(JSON.parse(json.out.join('')).nodes[0]).toMatchObject({
      nodeId: 'a',
      substitution: { member: 'tier4', tier: 4, insteadOf: 'tier3-1', plannedTier: 3, reason: 'warm_session' },
    })
  })

  /**
   * A phase in `integrate` runs no agent, and `running` said nothing about
   * which step of its pipeline it was in or who had the integration worktree.
   */
  it('shows each running phase’s step, and who holds the integration worktree', async () => {
    const dir = gitRepo()
    orphan(dir, 'merging')
    writeJob(dir, { runId: 'merging', pid: process.pid, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    const journal = openJournal(dir)
    const append = (nodeId: string, type: 'node_step' | 'integration_step' | 'node_wait' | 'node_status', payload: object) =>
      journal.append({ runId: 'merging', nodeId, type, payload } as Parameters<typeof journal.append>[0])
    append('a', 'node_status', { status: 'running' })
    append('b', 'node_status', { status: 'running' })
    append('a', 'node_step', { state: 'integrate', attempt: 1 })
    append('a', 'integration_step', { step: 'hold', state: 'started' })
    append('a', 'integration_step', { step: 'wave_gate', state: 'started', wave: 1, gate: 'unit' })
    append('b', 'node_wait', { on: 'integration_worktree', state: 'queued', holder: 'a' })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['merging', '--repo', dir], io.io)).toBe(OK)
    const text = io.out.join('\n')
    expect(text).toContain('running · integrate')
    expect(text).toMatch(/integration {2}a · wave 1 gate unit · \S+ · 1 queued \(b\)/)

    const json = recorder()
    expect(await statusCommand(['merging', '--repo', dir, '--json'], json.io)).toBe(OK)
    const parsed = JSON.parse(json.out.join('')) as { nodes: { nodeId: string; step: string | null }[] }
    expect(parsed.nodes.find((row) => row.nodeId === 'a')?.step).toBe('integrate')
    expect(parsed).toMatchObject({ integration: { holder: 'a', queue: ['b'], step: { step: 'wave_gate', gate: 'unit' } } })
  })

  /**
   * A staffed phase is `running` before it has anybody to run it. One waited
   * thirteen hours for a member a parked phase held, and `status` showed a
   * running phase with nothing to say about it.
   */
  it('says which crew member a running phase waits for, and that its holder is parked', async () => {
    const dir = gitRepo()
    orphan(dir, 'staffing')
    writeJob(dir, { runId: 'staffing', pid: process.pid, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    const journal = openJournal(dir)
    const append = (nodeId: string, type: 'node_wait' | 'node_status', payload: object) =>
      journal.append({ runId: 'staffing', nodeId, type, payload } as Parameters<typeof journal.append>[0])
    append('a', 'node_status', { status: 'awaiting_human' })
    append('b', 'node_status', { status: 'running' })
    append('b', 'node_wait', { on: 'crew', state: 'queued', member: 'tier4', holder: 'a' })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['staffing', '--repo', dir], io.io)).toBe(OK)
    const text = io.out.join('\n')
    expect(text).toMatch(/waiting \S+ for crew member tier4 \(held by a, which is parked on a question\)/)
    // Not read as a wait for the integration worktree.
    expect(text).not.toContain('waiting for the integration worktree')

    const json = recorder()
    expect(await statusCommand(['staffing', '--repo', dir, '--json'], json.io)).toBe(OK)
    const parsed = JSON.parse(json.out.join('')) as { nodes: { nodeId: string }[] }
    expect(parsed.nodes.find((row) => row.nodeId === 'b')).toMatchObject({ waitingOn: 'crew', heldBy: 'a', crewMember: 'tier4' })
  })

  /**
   * `status --json` said `asking: true` and nothing else: the question, its
   * choices and the effect it parked on had to be read out of `flow.db`.
   */
  it('shows the question a phase is asking, with its choices and effect', async () => {
    const dir = gitRepo()
    orphan(dir, 'asked')
    const journal = openJournal(dir)
    journal.append({
      runId: 'asked',
      nodeId: 'a',
      type: 'human_question',
      payload: {
        effect_id: 'e-unapproved',
        question: 'The reviewer has not approved this phase.',
        kind: 'choice',
        choices: ['continue', 'accept', 'stop'],
      },
    })
    journal.close()

    const io = recorder()
    expect(await statusCommand(['asked', '--repo', dir], io.io)).toBe(OK)
    expect(io.out.join('\n')).toContain('a asks: The reviewer has not approved this phase. [continue | accept | stop]')
    const json = recorder()
    expect(await statusCommand(['asked', '--repo', dir, '--json'], json.io)).toBe(OK)
    expect(JSON.parse(json.out.join('')).nodes[0]).toMatchObject({
      nodeId: 'a',
      asking: true,
      question: {
        effectId: 'e-unapproved',
        question: 'The reviewer has not approved this phase.',
        kind: 'choice',
        choices: ['continue', 'accept', 'stop'],
      },
    })
  })

  it('lists what a finished run left running or on disk, with the command for each', async () => {
    const dir = gitRepo()
    orphan(dir, 'over')
    const journal = openJournal(dir)
    journal.append({ runId: 'over', type: 'run_ended', payload: { status: 'done' } })
    journal.close()
    mkdirSync(join(dir, '.vinta-ai-maestro', 'lanes', 'over-lane-1'), { recursive: true })
    const project = `${basename(dir).toLowerCase()}_over-lane-1`

    const io = recorder()
    expect(
      await statusCommand(['--repo', dir], io.io, { listStacks: async () => [project, 'someone-else_x'] }),
    ).toBe(OK)
    const text = io.out.join('\n')
    expect(text).toContain('Left behind by finished runs:')
    expect(text).toContain(`over: compose stack still running ${project} — docker compose -p ${project} down`)
    expect(text).toContain('over: lane worktree still on disk')
    expect(text).toContain('vinta-ai-maestro purge over --lanes')
    expect(text).not.toContain('someone-else')
  })

  it('says there are no runs without creating a store', async () => {
    const dir = makeTemp()
    const io = recorder()
    expect(await statusCommand(['--repo', dir], io.io)).toBe(OK)
    expect(existsSync(join(dir, '.vinta-ai-maestro'))).toBe(false)
  })

  it('will not pause a run nothing is hosting, and says it is already resumable', async () => {
    const dir = gitRepo()
    orphan(dir, 'orphaned')
    const io = recorder()

    expect(await pauseCommand(['orphaned', '--repo', dir], io.io)).toBe(FAILED)
    expect(io.err.join('\n')).toContain('run --resume orphaned')
  })

  it('stops a run nothing is hosting by making it final', async () => {
    const dir = gitRepo()
    orphan(dir, 'orphaned')
    const io = recorder()

    expect(await stopCommand(['orphaned', '--repo', dir], io.io)).toBe(OK)
    const journal = openJournal(dir)
    try {
      expect(journal.run('orphaned')?.status).toBe('cancelled')
    } finally {
      journal.close()
    }
    // And a second stop has nothing left to do.
    expect(await stopCommand(['orphaned', '--repo', dir], recorder().io)).toBe(FAILED)
  })

  it('asks a live job over its API, with its token, and never prints the token', async () => {
    const dir = gitRepo()
    orphan(dir, 'hosted')
    writeJob(dir, { runId: 'hosted', pid: 999_999, url: 'http://127.0.0.1:9', token: 'job-secret', state: 'running', startedAt: 0 })
    const requests: { url: string; auth: string | null }[] = []
    const io = recorder()

    const code = await stopCommand(['hosted', '--repo', dir], io.io, {
      alive: () => true,
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, auth: new Headers(init.headers).get('authorization') })
        return new Response('{"ok":true}', { status: 202 })
      }) as unknown as typeof fetch,
    })

    expect(code).toBe(OK)
    expect(requests).toEqual([{ url: 'http://127.0.0.1:9/api/runs/hosted/stop', auth: 'Bearer job-secret' }])
    expect(io.all().join('\n')).not.toContain('job-secret')
  })

  it('says what a pause is still waiting on, as the job reports it', async () => {
    const dir = gitRepo()
    orphan(dir, 'draining')
    writeJob(dir, { runId: 'draining', pid: 999_996, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    const io = recorder()

    const code = await pauseCommand(['draining', '--repo', dir], io.io, {
      alive: () => true,
      fetch: (async () =>
        Response.json(
          {
            ok: true,
            waitingOn: [
              { node: 'a', doing: 'agent_turn', harness: 'claude-code' },
              { node: 'b', doing: 'gate' },
            ],
          },
          { status: 202 },
        )) as unknown as typeof fetch,
    })

    expect(code).toBe(OK)
    const text = io.out.join('\n')
    expect(text).toContain('waiting on 2 phase(s):')
    expect(text).toContain('a  an agent turn (claude-code)')
    expect(text).toContain('b  a gate, holding its resources')
  })

  it('ends a job that will not answer by force, and cancels the run', async () => {
    const dir = gitRepo()
    orphan(dir, 'stuck')
    writeJob(dir, { runId: 'stuck', pid: 999_998, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    const signals: NodeJS.Signals[] = []
    let alive = true

    const code = await stopCommand(['stuck', '--repo', dir], recorder().io, {
      alive: () => alive,
      sleep: async () => {},
      kill: (_pid, signal) => {
        signals.push(signal)
        alive = false
      },
      fetch: (async () => {
        throw new Error('ECONNREFUSED')
      }) as unknown as typeof fetch,
    })

    expect(code).toBe(OK)
    expect(signals).toEqual(['SIGTERM'])
    const journal = openJournal(dir)
    try {
      expect(journal.run('stuck')?.status).toBe('cancelled')
    } finally {
      journal.close()
    }
  })

  it('prints the job log, its tail, and follows it until the job is gone', async () => {
    const dir = gitRepo()
    mkdirSync(join(dir, '.vinta-ai-maestro', 'runs', 'logged'), { recursive: true })
    writeFileSync(jobLogPathFor(dir, 'logged'), 'one\ntwo\nthree\n', 'utf8')

    const all = recorder()
    expect(await logsCommand(['logged', '--repo', dir], all.io)).toBe(OK)
    expect(all.out).toEqual(['one', 'two', 'three'])

    const tail = recorder()
    expect(await logsCommand(['logged', '--repo', dir, '-n', '2'], tail.io)).toBe(OK)
    expect(tail.out).toEqual(['two', 'three'])

    writeJob(dir, { runId: 'logged', pid: 999_997, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    let polls = 0
    const follow = recorder()
    const code = await logsCommand(['logged', '--repo', dir, '-n', '0', '-f'], follow.io, {
      alive: () => polls < 2,
      sleep: async () => {
        polls += 1
        if (polls === 1) writeFileSync(jobLogPathFor(dir, 'logged'), 'one\ntwo\nthree\nfour\n', 'utf8')
      },
    })
    expect(code).toBe(OK)
    expect(follow.out).toEqual(['four'])
  })

  it('prints the first failure of a gate log with --failures, and needs no run id for it', async () => {
    const dir = gitRepo()
    const log = join(dir, 'base-p5-unit.log')
    writeFileSync(log, 'collected 3 items\nFAILED api/tests/test_x.py::test_y - KeyError\nE   KeyError: workshop_id\n', 'utf8')
    const r = recorder()
    expect(await logsCommand(['--failures', log], r.io)).toBe(OK)
    expect(r.out).toEqual(['2: FAILED api/tests/test_x.py::test_y - KeyError', '3: E   KeyError: workshop_id'])
  })

  it('keeps a live run out of a purge', async () => {
    const dir = gitRepo()
    orphan(dir, 'live-run')
    writeJob(dir, { runId: 'live-run', pid: process.pid, url: 'http://127.0.0.1:9', token: 't', state: 'running', startedAt: 0 })
    const io = recorder()

    await purgeCommand(['live-run', '--repo', dir, '--yes'], io.io)

    expect(existsSync(join(dir, '.vinta-ai-maestro', 'runs', 'live-run'))).toBe(true)
    expect(io.err.join('\n')).toContain('keeping live-run')
  })
})
