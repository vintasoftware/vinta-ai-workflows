/**
 * Hosted authoring (§21): the status block and its checks, the write scope,
 * the session host turn by turn, its routes, the two CLI refusals, and a plan
 * session's second life as its plan's reviewer.
 *
 * The host is driven by a fake adapter whose turns are functions: each one may
 * write files the way an agent would, then end with the text the host parses.
 * That is the whole contract under test — maestro reads what the agent left
 * on disk and what it claimed, and never writes either itself.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, describe, expect, it } from 'vitest'

import { readArchitectureFile } from '../src/architecture/index.ts'
import { checkArtifacts, checkRound, parseStatusBlock } from '../src/authoring/claims.ts'
import { AuthoringHost, defaultAdapterFor, MAESTRO_ROLE, plansDirOf } from '../src/authoring/host.ts'
import { workflowsCliFrom } from '../src/authoring/install.ts'
import { AuthoringIndexSchema, InstallResultSchema } from '../src/authoring/wire.ts'
import { AUTHORING_SESSION_ENV, readRecord, readTranscript, writeRecord } from '../src/authoring/record.ts'
import { outOfScope, ownDirsWithin, snapshot as gitSnapshot } from '../src/authoring/scope.ts'
import { interviewCommand } from '../src/cli/interview.ts'
import { FAILED, OK, type Io } from '../src/cli/io.ts'
import { purgeCommand } from '../src/cli/purge.ts'
import { reviewCommand } from '../src/cli/review.ts'
import { registerAuthoringRoutes } from '../src/daemon/authoring.ts'
import { registerPlanRoutes } from '../src/daemon/plans.ts'
import { createWorkflowStore } from '../src/daemon/workflows.ts'
import type { AgentEvent, AgentSession, AgentTask, HarnessAdapter, SpawnOutcome } from '../src/harness/adapter.ts'
import { scopeDenyRules } from '../src/harness/read-access.ts'
import { InterviewRoundSchema, roundPath, serializeInterviewRoundSchema } from '../src/interview/index.ts'
import { approve, ARCHITECTURE_SUBJECT, createReviewStore, postMessage, undelivered } from '../src/review/index.ts'

const temps: string[] = []
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-authoring-'))
  temps.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function round(n: number): unknown {
  return InterviewRoundSchema.parse({
    schema_version: 1,
    round: n,
    interview: { slug: 'order-tags', title: 'Order tags', skill: 'create-spec' },
    intro: 'Round.',
    groups: [
      {
        id: 'A',
        title: 'Problem',
        decisions: [
          {
            id: 'A1',
            title: 'Who is the primary user?',
            input: { type: 'single', options: [{ value: 'ops', label: 'Ops', recommended: true }] },
          },
        ],
      },
    ],
  })
}

const answers = (n: number): Record<string, unknown> => ({
  schema_version: 1,
  round: n,
  answers: [{ decision_id: 'A1', status: 'answered', values: ['ops'] }],
})

/** A project with the skills installed and a plans directory. */
function project(): { readonly repo: string; readonly store: string } {
  const repo = makeTemp()
  for (const skill of ['create-spec', 'plan-feature']) {
    mkdirSync(join(repo, 'ai-tools', 'skills', skill), { recursive: true })
    writeFileSync(join(repo, 'ai-tools', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`)
  }
  mkdirSync(join(repo, 'ai-plans'))
  return { repo, store: join(repo, '.vinta-ai-maestro') }
}

interface TurnPlan {
  /** Runs while the turn is live: write files here, as the agent would. */
  readonly act?: (task: AgentTask) => void
  readonly text?: string
  readonly events?: readonly AgentEvent[]
  /** Blocks until the session is killed. */
  readonly hang?: boolean
  readonly refuse?: 'stale_session' | 'quota' | 'unauthenticated'
}

/** An adapter whose turns are scripted functions. Records every task it was given. */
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
      if (plan.refuse !== undefined) return { ok: false, kind: plan.refuse, message: 'refused' }
      let killed: () => void = () => {}
      const dead = new Promise<void>((resolve) => {
        killed = resolve
      })
      async function* events(): AsyncGenerator<AgentEvent> {
        yield { type: 'session_started', sessionId: 'vendor-1' }
        if (plan.hang === true) {
          await dead
          yield { type: 'session_ended', result: 'interrupted' }
          return
        }
        plan.act?.(task)
        for (const event of plan.events ?? []) yield event
        if (plan.text !== undefined) yield { type: 'assistant_text', text: plan.text }
        yield { type: 'session_ended', result: 'ok' }
      }
      const session: AgentSession = {
        id: 'vendor-1',
        events: events(),
        send: async () => {},
        interrupt: async () => {},
        kill: async () => killed(),
      }
      return { ok: true, session }
    },
  }
  return { adapter, tasks }
}

function host(repo: string, store: string, adapter: HarnessAdapter, snapshot?: () => Promise<Map<string, string> | null>) {
  return new AuthoringHost({
    repoDir: repo,
    storeRoot: store,
    permission: 'auto',
    adapterFor: () => adapter,
    snapshot: snapshot ?? (async () => null),
  })
}

const writeRound = (repo: string, id: string, n: number, body: unknown = round(n)): void => {
  const dir = join(repo, '.vinta-ai-workflows', 'interviews', id)
  mkdirSync(join(dir, 'rounds'), { recursive: true })
  writeFileSync(roundPath(dir, n), JSON.stringify(body))
}

const create = (h: AuthoringHost, prompt = 'Tag orders so ops can filter them.') => {
  const made = h.create({ skill: 'create-spec', harness: 'claude-code', model: 'opus', effort: 'high', prompt })
  if (!made.ok) throw new Error(made.code)
  return made.value
}

describe('parseStatusBlock', () => {
  it('reads each status, fenced or not, and takes the last block', () => {
    expect(parseStatusBlock('Wrote it.\n\nstatus: AWAITING_ANSWERS\nround: 03')).toEqual({
      status: 'AWAITING_ANSWERS',
      round: 3,
    })
    expect(
      parseStatusBlock('The contract says `status: DONE`.\n```\nstatus: DONE\nartifacts:\n  - ai-plans/x.md\n  - `ai-plans/y.md`\n```'),
    ).toEqual({ status: 'DONE', artifacts: ['ai-plans/x.md', 'ai-plans/y.md'] })
    expect(parseStatusBlock('status: BLOCKED\nreason: the spec is gone')).toEqual({
      status: 'BLOCKED',
      reason: 'the spec is gone',
    })
    expect(parseStatusBlock('status: AWAITING_REVIEW')).toEqual({ status: 'AWAITING_REVIEW' })
    expect(parseStatusBlock('status: AWAITING_ANSWERS\nround: 01\n\nlater\nstatus: DONE\nartifacts:\n - a.md')).toEqual({
      status: 'DONE',
      artifacts: ['a.md'],
    })
  })

  it('refuses a block that is missing what its status needs', () => {
    expect(parseStatusBlock('no block here')).toBeNull()
    expect(parseStatusBlock('status: AWAITING_ANSWERS')).toBeNull()
    expect(parseStatusBlock('status: AWAITING_ANSWERS\nround: zero')).toBeNull()
    // A reviewer's DONE after an approval lists nothing; the host decides whether a list was owed.
    expect(parseStatusBlock('status: DONE')).toEqual({ status: 'DONE', artifacts: [] })
    expect(parseStatusBlock('status: DONE\nartifacts:')).toEqual({ status: 'DONE', artifacts: [] })
    expect(parseStatusBlock('status: BLOCKED')).toBeNull()
    expect(parseStatusBlock('status: FINISHED')).toBeNull()
  })
})

describe('claims', () => {
  it('holds a round only when it parses and is unanswered, reporting by location', () => {
    const { repo } = project()
    const dir = join(repo, 'iv')
    const context = { repoDir: repo, interviewDir: dir, plansDir: join(repo, 'ai-plans') }
    expect(checkRound(context, 1)).toEqual({ ok: false, failures: ['round-01.json: missing'] })
    mkdirSync(join(dir, 'rounds'), { recursive: true })
    writeFileSync(roundPath(dir, 1), '{')
    expect(checkRound(context, 1)).toEqual({ ok: false, failures: ['round-01.json: not valid JSON'] })
    writeFileSync(roundPath(dir, 1), JSON.stringify({ schema_version: 1, round: 1 }))
    const invalid = checkRound(context, 1)
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.failures.every((line) => line.startsWith('round-01.json: /'))).toBe(true)
    writeFileSync(roundPath(dir, 1), JSON.stringify(round(1)))
    expect(checkRound(context, 1).ok).toBe(true)
    mkdirSync(join(dir, 'answers'))
    writeFileSync(join(dir, 'answers', 'round-01.json'), JSON.stringify(answers(1)))
    expect(checkRound(context, 1)).toEqual({ ok: false, failures: ['round-01.json: already answered'] })
  })

  it('validates a workflow over the project config, as `validate` does', () => {
    const { repo } = project()
    // A typed gate with no command: valid only once the project supplies one.
    writeFileSync(
      join(repo, 'ai-plans', 'widgets.workflow.json'),
      JSON.stringify({
        schema_version: 1,
        id: 'widgets',
        base_branch: 'main',
        defaults: { model: 'sonnet' },
        resources: { lane: { capacity: 2, kind: 'worktree' } },
        gates: { test: { type: 'test', timeout_s: 900 } },
        nodes: [{ id: 'p1', name: 'One', prompt_ref: 'plan.md#phase-1', gates: ['test'] }],
      }),
    )
    const context = { repoDir: repo, interviewDir: join(repo, 'iv'), plansDir: join(repo, 'ai-plans') }
    const alone = checkArtifacts(context, ['ai-plans/widgets.workflow.json'])
    expect(alone.ok).toBe(false)
    if (!alone.ok) expect(alone.failures[0]).toMatch(/validate: 1 issue \(first at \/gates\/test/)
    expect(
      checkArtifacts({ ...context, config: { commands: { test_unit: 'npm test' } } }, ['ai-plans/widgets.workflow.json']),
    ).toEqual({ ok: true, artifacts: ['ai-plans/widgets.workflow.json'] })
  })

  it('holds artifacts only inside the plans directory, symlinks followed, workflows validated', () => {
    const { repo } = project()
    const context = { repoDir: repo, interviewDir: join(repo, 'iv'), plansDir: join(repo, 'ai-plans') }
    writeFileSync(join(repo, 'ai-plans', 'spec.md'), '# spec')
    writeFileSync(join(repo, 'README.md'), 'readme')
    symlinkSync(join(repo, 'README.md'), join(repo, 'ai-plans', 'escape.md'))
    writeFileSync(join(repo, 'ai-plans', 'bad.workflow.json'), JSON.stringify({ id: 'x' }))

    expect(checkArtifacts(context, ['ai-plans/spec.md'])).toEqual({ ok: true, artifacts: ['ai-plans/spec.md'] })
    expect(checkArtifacts(context, [join(repo, 'ai-plans', 'spec.md')])).toEqual({
      ok: true,
      artifacts: ['ai-plans/spec.md'],
    })
    const checked = checkArtifacts(context, ['ai-plans/missing.md', 'README.md', 'ai-plans/escape.md', 'ai-plans/bad.workflow.json'])
    expect(checked.ok).toBe(false)
    if (!checked.ok) {
      expect(checked.failures[0]).toBe('ai-plans/missing.md: missing')
      expect(checked.failures[1]).toBe('README.md: outside the plans directory')
      expect(checked.failures[2]).toBe('ai-plans/escape.md: outside the plans directory')
      expect(checked.failures[3]).toMatch(/^ai-plans\/bad\.workflow\.json: validate: \d+ issues?/)
      // Locations only: no file's text reaches the agent's correction or a log.
      expect(checked.failures.join('\n')).not.toContain('readme')
    }
  })
})

describe('write scope', () => {
  it('denies every sibling along each corridor and nothing inside a writable directory', () => {
    // Built with `join`, as the host builds them, so the fixture carries the
    // platform's separator (see tests/read-access.test.ts for why).
    const root = join('/r')
    const workflows = join(root, '.vinta-ai-workflows')
    const interviews = join(workflows, 'interviews')
    const tree: Record<string, string[]> = {
      [root]: ['src', 'ai-plans', '.vinta-ai-workflows', 'README.md'],
      [workflows]: ['interviews', 'worktrees'],
      [interviews]: ['spec-1', 'other'],
    }
    const rules = scopeDenyRules(root, [join(root, 'ai-plans'), join(interviews, 'spec-1')], (dir) => tree[dir] ?? [])
    expect(rules).toContain('Edit(//r/src/**)')
    expect(rules).toContain('Write(//r/README.md)')
    expect(rules).toContain('Write(//r/.vinta-ai-workflows/worktrees/**)')
    expect(rules).toContain('Write(//r/.vinta-ai-workflows/interviews/other/**)')
    expect(rules.some((rule) => rule.includes('ai-plans'))).toBe(false)
    expect(rules.some((rule) => rule.includes('spec-1'))).toBe(false)
    expect(rules.some((rule) => /\(\/\/r\/\.vinta-ai-workflows(\/\*\*)?\)$/.test(rule))).toBe(false)
  })

  it('lists paths whose state moved outside the scopes', () => {
    const before = new Map([
      ['src/a.ts', ' M:10:1'],
      ['ai-plans/x.md', '??:1:1'],
    ])
    const after = new Map([
      ['src/a.ts', ' M:12:2'],
      ['ai-plans/x.md', '??:2:2'],
      ['src/b.ts', '??:1:1'],
    ])
    expect(outOfScope(before, after, ['ai-plans', '.vinta-ai-workflows/interviews/s'])).toEqual(['src/a.ts', 'src/b.ts'])
    expect(outOfScope(after, new Map(), ['ai-plans'])).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('never lists what lies in maestro\'s own directories', () => {
    const before = new Map([['src/a.ts', ' M:10:1']])
    const after = new Map([
      ['src/a.ts', ' M:12:2'],
      ['.vinta-ai-maestro/authoring/s/transcript.jsonl', '??:1:1'],
      ['.vinta-ai-maestro/authoring/s/repo.settings.json', '??:1:1'],
      ['.vinta-ai-maestro/', '??:1:1'],
      ['.vinta-ai-maestro-not-the-store/x', '??:1:1'],
    ])
    expect(outOfScope(before, after, ['ai-plans'], ['.vinta-ai-maestro'])).toEqual([
      '.vinta-ai-maestro-not-the-store/x',
      'src/a.ts',
    ])
  })

  it('finds the store inside the repo by where it resolves, and nothing outside it', () => {
    const repo = makeTemp()
    const elsewhere = makeTemp()
    mkdirSync(join(repo, 'state', 'maestro'), { recursive: true })
    expect(ownDirsWithin(repo, join(repo, 'state', 'maestro', '.'))).toEqual(['state/maestro'])
    expect(ownDirsWithin(repo, join(repo, 'not-yet-made'))).toEqual(['not-yet-made'])
    expect(ownDirsWithin(repo, elsewhere)).toEqual([])
    expect(ownDirsWithin(repo, repo)).toEqual([])
    // A link into the repo is the store it points at.
    const link = join(elsewhere, 'store-link')
    symlinkSync(join(repo, 'state', 'maestro'), link)
    expect(ownDirsWithin(repo, link)).toEqual(['state/maestro'])
  })
})

describe('the adapter a hosted session gets', () => {
  /**
   * A hosted turn ends at its status block. Held open for background work, a
   * `find /` the agent left running kept a plan session `working` for six
   * minutes after it wrote round 1.
   */
  it('ends the turn at its result instead of holding it for background work', () => {
    for (const harness of ['claude-code', 'codex'] as const) {
      const adapter = defaultAdapterFor({ harness, permission: 'auto', settingsDir: tmpdir(), writeScope: [] })
      expect(adapter.capabilities.backgroundWork).toBe(false)
    }
  })
})

describe('AuthoringHost', () => {
  it('refuses a project without the skill rather than improvising it', () => {
    const repo = makeTemp()
    const { adapter } = scripted([])
    const made = host(repo, join(repo, '.vinta-ai-maestro'), adapter).create({
      skill: 'create-spec',
      harness: 'claude-code',
      model: 'opus',
      effort: null,
      prompt: 'x',
    })
    expect(made).toEqual({ ok: false, code: 'skill_missing' })
  })

  /**
   * An agent with no copy of the round schema went looking for one with
   * `find /`. The brief names maestro's own copy, the one its rounds are
   * checked with.
   */
  it('names the interview schemas it wrote, so the agent does not search for them', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([{ text: 'status: BLOCKED\nreason: test' }])
    const h = host(repo, store, adapter)
    const id = create(h).id
    await h.idle()

    const prompt = (tasks[0] as AgentTask).prompt
    const dir = `.vinta-ai-maestro/authoring/${id}`
    expect(prompt).toContain(`\`${dir}/interview-round.v1.schema.json\``)
    expect(prompt).toContain(`\`${dir}/interview-answers.v1.schema.json\``)
    expect(prompt).toContain('do not search the disk')
    expect(prompt).toContain('Run every command in the foreground')
    const written = JSON.parse(readFileSync(join(repo, dir, 'interview-round.v1.schema.json'), 'utf8'))
    expect(written).toEqual(JSON.parse(serializeInterviewRoundSchema()))
    expect(written.$id).toContain('interview-round.v1')
  })

  it('runs the interview turn by turn: round, answers, artifact', async () => {
    const { repo, store } = project()
    let id = ''
    const { adapter, tasks } = scripted([
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'Round one is up.\n\nstatus: AWAITING_ANSWERS\nround: 01' },
      {
        act: () => writeFileSync(join(repo, 'ai-plans', 'tags-spec.md'), '# Tags'),
        text: 'status: DONE\nartifacts:\n  - ai-plans/tags-spec.md',
      },
    ])
    const h = host(repo, store, adapter)
    id = create(h).id
    await h.idle()

    let record = readRecord(store, id)
    expect(record?.status).toBe('awaiting_answers')
    expect(record?.round).toBe(1)
    expect(record?.vendor_session).toBe('vendor-1')
    const first = tasks[0] as AgentTask
    expect(first.prompt).toContain('ai-tools/skills/create-spec/SKILL.md')
    expect(first.prompt).toContain(`.vinta-ai-workflows/interviews/${id}`)
    expect(first.prompt).toContain('Tag orders so ops can filter them.')
    expect(first.env?.[AUTHORING_SESSION_ENV]).toBe(id)
    expect(first.cwd).toBe(repo)
    expect(first.effort).toBe('high')
    expect(first.resumeSessionId).toBeUndefined()

    expect(h.answered(id, 1, `.vinta-ai-workflows/interviews/${id}/answers/round-01.json`).ok).toBe(true)
    await h.idle()
    record = readRecord(store, id)
    expect(record?.status).toBe('done')
    expect(record?.artifacts).toEqual(['ai-plans/tags-spec.md'])
    const second = tasks[1] as AgentTask
    expect(second.resumeSessionId).toBe('vendor-1')
    expect(second.prompt).toBe(`Round 01 is answered: \`.vinta-ai-workflows/interviews/${id}/answers/round-01.json\``)

    const transcript = readTranscript(store, id) as { type: string; text?: string; by?: { role: string } }[]
    expect(transcript[0]).toEqual({ type: 'user_message', text: 'Tag orders so ops can filter them.', by: { role: 'operator' } })
    expect(transcript.some((entry) => entry.by?.role === MAESTRO_ROLE)).toBe(true)
    expect(h.message(id, 'more')).toEqual({ ok: false, code: 'session_closed' })
  })

  it('announces each interview round once, and nothing for the turns between', async () => {
    const { repo, store } = project()
    const { adapter } = scripted([
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'status: AWAITING_ANSWERS\nround: 01' },
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 2), text: 'status: AWAITING_ANSWERS\nround: 02' },
    ])
    const delivered: [string, string][] = []
    const h = new AuthoringHost({
      repoDir: repo,
      storeRoot: store,
      permission: 'auto',
      adapterFor: () => adapter,
      snapshot: async () => null,
      attention: { deliver: (item, reason) => void delivered.push([item.key, reason]) },
    })
    const { id } = create(h)
    await h.idle()
    expect(delivered).toEqual([[`authoring|${id}|awaiting_answers|1`, 'interview waiting']])

    expect(h.answered(id, 1, `.vinta-ai-workflows/interviews/${id}/answers/round-01.json`).ok).toBe(true)
    await h.idle()
    expect(delivered).toEqual([
      [`authoring|${id}|awaiting_answers|1`, 'interview waiting'],
      [`authoring|${id}|awaiting_answers|2`, 'interview waiting'],
    ])
  })

  it('sends a round or artifact whose Mermaid does not parse back to its session', async () => {
    const { repo, store } = project()
    const broken = '```mermaid\nstateDiagram-v2\n  Open --> Done: tick "Done: <title>"\n```'
    const withDiagram = (diagram: string): unknown => {
      const body = round(1) as { groups: { decisions: Record<string, unknown>[] }[] }
      ;(body.groups[0]?.decisions[0] as Record<string, unknown>).context = diagram
      return body
    }
    const { adapter, tasks } = scripted([
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1, withDiagram(broken)), text: 'status: AWAITING_ANSWERS\nround: 01' },
      {
        act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1, withDiagram('```mermaid\nstateDiagram-v2\n  Open --> Done: tick\n```')),
        text: 'status: AWAITING_ANSWERS\nround: 01',
      },
      { act: () => writeFileSync(join(repo, 'ai-plans', 'tags-spec.md'), `# Tags\n\n${broken}\n`), text: 'status: DONE\nartifacts:\n  - ai-plans/tags-spec.md' },
    ])
    const h = host(repo, store, adapter)
    const { id } = create(h)
    await h.idle()
    expect(tasks).toHaveLength(2)
    const brief = (tasks[1] as AgentTask).prompt
    expect(brief).toContain('round-01.json: /groups/0/decisions/0/context (line 1): Mermaid: syntax error on diagram line 2')
    expect(brief).toContain('A Mermaid diagram that does not parse')
    expect(readRecord(store, id)?.status).toBe('awaiting_answers')

    expect(h.answered(id, 1, `.vinta-ai-workflows/interviews/${id}/answers/round-01.json`).ok).toBe(true)
    await h.idle()
    expect((tasks[3] as AgentTask | undefined)?.prompt).toContain('ai-plans/tags-spec.md: line 3: Mermaid: syntax error')
    expect(readRecord(store, id)?.status).not.toBe('done')
  })

  it('answers a claim that does not hold once, then stalls on the second', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      { text: 'status: AWAITING_ANSWERS\nround: 01' },
      { text: 'status: AWAITING_ANSWERS\nround: 01' },
    ])
    const h = host(repo, store, adapter)
    const { id } = create(h)
    await h.idle()
    expect(tasks).toHaveLength(2)
    expect((tasks[1] as AgentTask).prompt).toContain('round-01.json: missing')
    const record = readRecord(store, id)
    expect(record?.status).toBe('stalled')
    expect(record?.reason).toBe('round-01.json: missing')

    // Retry starts over the count and resumes where the files stand.
    expect(h.retry(id).ok).toBe(true)
    await h.idle()
    expect((tasks[2] as AgentTask).prompt).toContain('Your last turn was cut off')
  })

  it('holds a turn that ends with no block, or on a question tool, to the contract', async () => {
    const { repo, store } = project()
    let id = ''
    const { adapter, tasks } = scripted([
      { text: 'Which database should I use?' },
      {
        events: [
          { type: 'assistant_text', text: 'Asking.' },
          { type: 'tool_use', name: 'AskUserQuestion', input: {}, id: 't1' },
        ],
      },
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'status: AWAITING_ANSWERS\nround: 1' },
    ])
    const h = host(repo, store, adapter)
    id = create(h).id
    await h.idle()
    expect((tasks[1] as AgentTask).prompt).toContain('without a status block')
    expect(readRecord(store, id)?.status).toBe('stalled')
    expect(readRecord(store, id)?.reason).toBe('question_tool')
  })

  it('takes a BLOCKED reason to the page and stops', async () => {
    const { repo, store } = project()
    const { adapter } = scripted([{ text: 'status: BLOCKED\nreason: the repository has no tests to describe' }])
    const h = host(repo, store, adapter)
    const { id } = create(h)
    await h.idle()
    expect(readRecord(store, id)).toMatchObject({ status: 'stalled', reason: 'the repository has no tests to describe' })
  })

  it('briefs cold when the vendor forgot the session', async () => {
    const { repo, store } = project()
    let id = ''
    const { adapter, tasks } = scripted([
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'status: AWAITING_ANSWERS\nround: 01' },
      { refuse: 'stale_session' },
      { act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 2), text: 'status: AWAITING_ANSWERS\nround: 02' },
    ])
    const h = host(repo, store, adapter)
    id = create(h).id
    await h.idle()
    h.answered(id, 1, 'x/answers/round-01.json')
    await h.idle()
    const cold = tasks[2] as AgentTask
    expect(cold.resumeSessionId).toBeUndefined()
    expect(cold.prompt).toContain('conversation was lost')
    expect(cold.prompt).toContain('Round 01 is answered')
    expect(readRecord(store, id)?.round).toBe(2)
  })

  it('stalls on a spawn refusal, naming its kind', async () => {
    const { repo, store } = project()
    const { adapter } = scripted([{ refuse: 'unauthenticated' }])
    const h = host(repo, store, adapter)
    const { id } = create(h)
    await h.idle()
    expect(readRecord(store, id)).toMatchObject({ status: 'stalled', reason: 'spawn_unauthenticated' })
  })

  it('cuts a running turn on Stop, drops queued turns, and closes on Discard', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([{ hang: true }, { text: 'should never run' }])
    const h = host(repo, store, adapter)
    const { id } = create(h)
    await new Promise((resolve) => setTimeout(resolve, 20))
    h.message(id, 'queued behind the hung turn')
    const stopped = await h.stop(id)
    expect(stopped.ok && stopped.value.status).toBe('interrupted')
    await h.idle()
    expect(tasks).toHaveLength(1)
    const discarded = await h.discard(id)
    expect(discarded.ok && discarded.value.status).toBe('cancelled')
    expect(h.retry(id)).toEqual({ ok: false, code: 'not_waiting' })
  })

  it('marks a session left mid-turn by a gone ui as interrupted', () => {
    const { repo, store } = project()
    const { adapter } = scripted([])
    const h = host(repo, store, adapter)
    const record = { ...readyRecord(), status: 'working' as const }
    writeRecord(store, record)
    h.recover()
    expect(readRecord(store, record.id)).toMatchObject({ status: 'interrupted', reason: 'ui_restarted' })
  })

  it('lists files a turn changed outside its scope, by path', async () => {
    const { repo, store } = project()
    let id = ''
    let call = 0
    const snapshots = [new Map([['src/a.ts', ' M:1:1']]), new Map([['src/a.ts', ' M:2:2']])]
    const { adapter } = scripted([{ act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1), text: 'status: AWAITING_ANSWERS\nround: 1' }])
    const h = host(repo, store, adapter, async () => snapshots[call++] ?? null)
    id = create(h).id
    await h.idle()
    expect(readRecord(store, id)?.out_of_scope).toEqual(['src/a.ts'])
  })

  it('never blames the agent for maestro\'s own store, even when the project does not ignore it', async () => {
    const { repo, store } = project()
    execFileSync('git', ['init', '-q'], { cwd: repo })
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
    const { adapter } = scripted([
      {
        act: (task) => {
          const session = task.env?.[AUTHORING_SESSION_ENV] ?? ''
          writeRound(repo, session, 1)
          // What claude-code's adapter writes at spawn: the session's settings file.
          writeFileSync(join(store, 'authoring', session, 'repo.settings.json'), '{}')
          // And the one change that is the agent's, outside its scope.
          writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2\n')
        },
        text: 'status: AWAITING_ANSWERS\nround: 1',
      },
    ])
    // The real `git status`, not a fake: the point is what git reports.
    const h = new AuthoringHost({ repoDir: repo, storeRoot: store, permission: 'auto', adapterFor: () => adapter })
    const id = create(h).id
    await h.idle()
    const status = [...((await gitSnapshot(repo)) ?? new Map()).keys()]
    expect(status.some((path) => path.startsWith('.vinta-ai-maestro/'))).toBe(true)
    expect(readRecord(store, id)?.out_of_scope).toEqual(['src/a.ts'])
  })

  it('reads the plans directory from project.ai_plans_dir, and refuses one outside the repo', () => {
    const { repo } = project()
    expect(plansDirOf(repo)).toBe('ai-plans')
    writeFileSync(join(repo, '.vinta-ai-workflows.yaml'), 'project:\n  ai_plans_dir: docs/plans\n')
    expect(plansDirOf(repo)).toBe('docs/plans')
    writeFileSync(join(repo, '.vinta-ai-workflows.yaml'), 'project:\n  ai_plans_dir: ../elsewhere\n')
    expect(plansDirOf(repo)).toBe('ai-plans')
  })
})

function readyRecord() {
  return {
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
  }
}

describe('routes', () => {
  function app(operator = true) {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      {
        act: (task) => writeRound(repo, task.env?.[AUTHORING_SESSION_ENV] ?? '', 1),
        text: 'status: AWAITING_ANSWERS\nround: 01',
      },
      { act: () => writeFileSync(join(repo, 'ai-plans', 's.md'), '# S'), text: 'status: DONE\nartifacts:\n  - ai-plans/s.md' },
    ])
    const h = host(repo, store, adapter)
    const api = new Hono()
    registerAuthoringRoutes(api, { repoDir: repo, host: h, token: 'tok', isOperator: () => operator })
    const call = async (method: string, path: string, body?: unknown) =>
      await api.request(path, {
        method,
        headers: { authorization: 'Bearer tok', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { repo, store, h, tasks, call }
  }

  it('starts a session, serves its interview, and resumes it on answers', async () => {
    const { h, call, store } = app()
    const index = await (await call('GET', '/api/authoring')).json()
    expect(index).toMatchObject({
      sessions: [],
      plansDir: 'ai-plans',
      skills: { 'create-spec': true, 'build-prototype': false },
      permission: 'auto',
      prototyping: { enabled: false, missing: 'prototype_lab_missing', prototypesDir: 'prototypes' },
    })

    expect((await call('POST', '/api/authoring', { skill: 'create-spec' })).status).toBe(400)
    expect(
      (await call('POST', '/api/authoring', { skill: 'create-spec', harness: 'claude-code', model: 'opus', prompt: ' ' })).status,
    ).toBe(400)
    expect(
      (await call('POST', '/api/authoring', { skill: 'plan-feature', harness: 'claude-code', model: 'opus', prompt: '' })).status,
    ).toBe(400)
    // §22.7: only a plan session takes a prototype.
    expect(
      (
        await call('POST', '/api/authoring', {
          skill: 'create-spec',
          harness: 'claude-code',
          model: 'opus',
          prompt: 'Tags.',
          prototype: 'prototypes/order-tags',
        })
      ).status,
    ).toBe(400)
    const created = await call('POST', '/api/authoring', {
      skill: 'create-spec',
      harness: 'claude-code',
      model: 'opus',
      prompt: 'Tags.',
    })
    expect(created.status).toBe(201)
    const { session } = (await created.json()) as { session: { id: string } }
    await h.idle()

    const state = (await (await call('GET', `/api/authoring/${session.id}/interview/state`)).json()) as {
      rounds: { round: number; answered: boolean }[]
    }
    expect(state.rounds).toEqual([expect.objectContaining({ round: 1, answered: false })])

    const posted = await call('POST', `/api/authoring/${session.id}/interview/answers/1`, answers(1))
    expect(posted.status).toBe(200)
    await h.idle()
    expect(readRecord(store, session.id)?.status).toBe('done')

    const detail = (await (await call('GET', `/api/authoring/${session.id}`)).json()) as {
      session: { artifacts: string[] }
      transcript: unknown[]
    }
    expect(detail.session.artifacts).toEqual(['ai-plans/s.md'])
    expect(detail.transcript.length).toBeGreaterThan(0)
    const artifact = await call('GET', `/api/authoring/${session.id}/artifact?path=ai-plans%2Fs.md`)
    expect(await artifact.text()).toBe('# S')
    expect((await call('GET', `/api/authoring/${session.id}/artifact?path=README.md`)).status).toBe(404)
    expect((await call('POST', `/api/authoring/${session.id}/interview/answers/1`, answers(1))).status).toBe(409)
    expect((await call('POST', `/api/authoring/${session.id}/messages`, { text: 'hi' })).status).toBe(409)
  })

  it('keeps the coordinator out, and a wrong token out of the interview', async () => {
    const coordinator = app(false)
    expect((await coordinator.call('GET', '/api/authoring')).status).toBe(403)

    const { h, call } = app()
    const created = await call('POST', '/api/authoring', { skill: 'create-spec', harness: 'codex', model: 'gpt', prompt: 'x' })
    const { session } = (await created.json()) as { session: { id: string } }
    await h.idle()
    const api = new Hono()
    registerAuthoringRoutes(api, { repoDir: '/nowhere', host: h, token: 'tok', isOperator: () => true })
    const refused = await api.request(`/api/authoring/${session.id}/interview/state`, {
      headers: { authorization: 'Bearer wrong' },
    })
    expect(refused.status).toBe(401)
    expect((await call('GET', '/api/authoring/spec-20261129-000000')).status).toBe(404)
  })
})

function recorder(): { readonly io: Io; readonly out: string[]; readonly err: string[] } {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { out: (line) => out.push(line), err: (line) => err.push(line), confirm: async () => true } as Io,
    out,
    err,
  }
}

describe('CLI', () => {
  it('refuses interview start inside a hosted session', async () => {
    const { io, err } = recorder()
    const code = await interviewCommand(['start', '--dir', makeTemp(), '--no-open'], io, {
      env: { [AUTHORING_SESSION_ENV]: 'spec-20261129-abcdef' },
    })
    expect(code).toBe(FAILED)
    expect(err.join('\n')).toContain('hosted_session')
  })

  it('purges authoring records, keeping one mid-turn unless forced', async () => {
    const { repo, store } = project()
    writeRecord(store, readyRecord())
    writeRecord(store, { ...readyRecord(), id: 'plan-20261129-123456', status: 'working' })

    const dry = recorder()
    expect(await purgeCommand(['--authoring', '--repo', repo, '--dry-run'], dry.io)).toBe(OK)
    expect(dry.err.join('\n')).toContain('keeping plan-20261129-123456')
    expect(readRecord(store, 'spec-20261129-abcdef')).not.toBeNull()

    const run = recorder()
    expect(await purgeCommand(['--authoring', '--repo', repo, '--yes'], run.io)).toBe(OK)
    expect(readRecord(store, 'spec-20261129-abcdef')).toBeNull()
    expect(readRecord(store, 'plan-20261129-123456')).not.toBeNull()

    expect(await purgeCommand(['--authoring', 'plan-20261129-123456', '--repo', repo, '--yes', '--force'], recorder().io)).toBe(OK)
    expect(readRecord(store, 'plan-20261129-123456')).toBeNull()
    expect(await purgeCommand(['--authoring', 'plan-20261129-123456', '--repo', repo], recorder().io)).toBe(FAILED)
  })
})

describe('hosted reviewer (§21.3–21.4)', () => {
  const FIXTURES = join(import.meta.dirname, 'fixtures')
  const PLAN_ID = '2026-03-04-bookmark-folders'
  const WORKFLOW = `ai-plans/${PLAN_ID}.workflow.json`
  const PLAN_MD = 'ai-plans/2026-03-04-BOOKMARK_FOLDERS_PLAN.md'
  const DONE_PLAN = `status: DONE\nartifacts:\n  - ${PLAN_MD}\n  - ${WORKFLOW}`
  const HUMAN = { kind: 'human' } as const

  const writePlan = (repo: string): void => {
    cpSync(join(FIXTURES, 'plan-feature-example.workflow.json'), join(repo, WORKFLOW))
    cpSync(join(FIXTURES, 'plan-review', '2026-03-04-BOOKMARK_FOLDERS_PLAN.md'), join(repo, PLAN_MD))
  }
  const reviewOf = (repo: string, store: string) =>
    createReviewStore({ dir: join(repo, 'ai-plans'), stateRoot: store, id: PLAN_ID })
  const agentReplies = (repo: string, store: string) => () =>
    reviewOf(repo, store).update((review) =>
      postMessage(review, { body: 'Plan is up for review.', author: { kind: 'agent' } }, new Date().toISOString()),
    )
  const fromSpec = (h: AuthoringHost, repo: string) => {
    writeFileSync(join(repo, 'ai-plans', 'tags-spec.md'), '# Tags')
    const made = h.create({
      skill: 'plan-feature',
      harness: 'claude-code',
      model: 'opus',
      effort: null,
      prompt: '',
      spec: 'ai-plans/tags-spec.md',
      origin: 'spec-20261129-abcdef',
    })
    if (!made.ok) throw new Error(made.code)
    return made.value
  }

  it('turns a plan session into its plan’s reviewer, carries review messages to it, and ends on approval', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      { act: () => writePlan(repo), text: DONE_PLAN },
      { act: agentReplies(repo, store), text: 'Posted.\nstatus: AWAITING_REVIEW' },
      { text: 'Split phase 2.\nstatus: AWAITING_REVIEW' },
      { text: 'Thanks.\nstatus: DONE' },
    ])
    const h = host(repo, store, adapter)
    const session = fromSpec(h, repo)
    await h.idle()

    expect(tasks[0]?.prompt).toContain('The spec this plan is built from: `ai-plans/tags-spec.md`')
    let record = readRecord(store, session.id)
    expect(record).toMatchObject({ status: 'awaiting_review', review: WORKFLOW })
    expect(tasks[1]?.prompt).toContain('Maestro checked the plan and opened its review')
    expect(tasks[1]?.prompt).toContain(`vinta-ai-maestro review reply ${WORKFLOW} --as claude-code`)
    expect(reviewOf(repo, store).presence()).toEqual({ state: 'hosted', session: session.id, status: 'awaiting_review' })

    // A person's message: the next turn carries what `review wait` would print.
    reviewOf(repo, store).update((review) => postMessage(review, { body: 'Phase 2 is too big.', author: HUMAN }, new Date().toISOString()))
    h.reviewSent(PLAN_ID)
    await h.idle()
    expect(tasks[2]?.prompt).toContain('"kind": "messages"')
    expect(tasks[2]?.prompt).toContain('Phase 2 is too big.')
    const read = reviewOf(repo, store).read()
    expect(read.ok && undelivered(read.review)).toEqual([])
    expect(readRecord(store, session.id)?.status).toBe('awaiting_review')

    reviewOf(repo, store).update((review) => approve(review, HUMAN, new Date().toISOString()))
    h.reviewSent(PLAN_ID)
    await h.idle()
    expect(tasks[3]?.prompt).toContain('"kind": "approved"')
    record = readRecord(store, session.id)
    expect(record?.status).toBe('done')
    expect(reviewOf(repo, store).hosted()).toBeNull()
    expect(tasks).toHaveLength(4)
  })

  it('refuses a reviewer’s DONE before the plan is approved', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      { act: () => writePlan(repo), text: DONE_PLAN },
      { text: 'status: DONE' },
      { text: 'status: AWAITING_REVIEW' },
    ])
    const h = host(repo, store, adapter)
    const session = fromSpec(h, repo)
    await h.idle()
    expect(tasks[2]?.prompt).toContain('the plan is not approved yet')
    expect(readRecord(store, session.id)).toMatchObject({ status: 'awaiting_review', claim_failures: 0 })
  })

  it('wants a plan’s workflow among a plan session’s artifacts, and a list from any authoring DONE', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      { act: () => writePlan(repo), text: `status: DONE\nartifacts:\n  - ${PLAN_MD}` },
      { text: 'status: DONE' },
    ])
    const h = host(repo, store, adapter)
    const session = fromSpec(h, repo)
    await h.idle()
    expect(tasks[1]?.prompt).toContain('a plan lists its .workflow.json too')
    expect(readRecord(store, session.id)).toMatchObject({ status: 'stalled', reason: 'artifacts: none listed', review: null })
  })

  it('a review message waits for Retry on a stalled reviewer, and nothing runs for a plan nobody hosts', async () => {
    const { repo, store } = project()
    const { adapter, tasks } = scripted([
      { act: () => writePlan(repo), text: DONE_PLAN },
      { text: 'status: BLOCKED\nreason: the plan file is locked' },
      { text: 'status: AWAITING_REVIEW' },
      { text: 'Answered.\nstatus: AWAITING_REVIEW' },
    ])
    const h = host(repo, store, adapter)
    const session = fromSpec(h, repo)
    await h.idle()
    expect(readRecord(store, session.id)?.status).toBe('stalled')

    reviewOf(repo, store).update((review) => postMessage(review, { body: 'Hello?', author: HUMAN }, new Date().toISOString()))
    h.reviewSent(PLAN_ID)
    h.reviewSent('some-other-plan')
    await h.idle()
    expect(tasks).toHaveLength(2)

    expect(h.retry(session.id).ok).toBe(true)
    await h.idle()
    expect(tasks[3]?.prompt).toContain('Hello?')
    expect(readRecord(store, session.id)?.status).toBe('awaiting_review')
  })

  it('hosts a reviewer for a plan written elsewhere, and refuses a plan that is missing or already attended', async () => {
    const { repo, store } = project()
    writePlan(repo)
    const { adapter, tasks } = scripted([{ act: agentReplies(repo, store), text: 'status: AWAITING_REVIEW' }])
    const h = host(repo, store, adapter)
    const choice = { harness: 'codex' as const, model: 'gpt', effort: null }

    expect(h.hostReview({ workflow: 'no-such-plan', ...choice })).toEqual({ ok: false, code: 'plan_missing' })
    reviewOf(repo, store).heartbeat(new Date().toISOString())
    expect(h.hostReview({ workflow: PLAN_ID, ...choice })).toEqual({ ok: false, code: 'review_attended' })
    reviewOf(repo, store).leave()

    const made = h.hostReview({ workflow: PLAN_ID, ...choice })
    if (!made.ok) throw new Error(made.code)
    expect(made.value).toMatchObject({ skill: 'plan-feature', review: WORKFLOW, prompt: '' })
    expect(h.hostReview({ workflow: PLAN_ID, ...choice })).toEqual({ ok: false, code: 'review_hosted' })
    await h.idle()
    expect(tasks[0]?.prompt).toContain('Skip the interview')
    expect(tasks[0]?.prompt).toContain('Begin at item 1')
    expect(readRecord(store, made.value.id)?.status).toBe('awaiting_review')

    // Discarding ends the claim: a terminal may listen again.
    await h.discard(made.value.id)
    expect(reviewOf(repo, store).hosted()).toBeNull()
  })

  it('serves Host an agent here over the API', async () => {
    const { repo, store } = project()
    writePlan(repo)
    const { adapter } = scripted([{ text: 'status: AWAITING_REVIEW' }])
    const h = host(repo, store, adapter)
    const api = new Hono()
    registerAuthoringRoutes(api, { repoDir: repo, host: h, token: 'tok', isOperator: () => true })
    const post = async (body: unknown) =>
      await api.request('/api/authoring/reviews', {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ workflow: '../etc', harness: 'codex', model: 'gpt' })).status).toBe(400)
    expect((await post({ workflow: 'nope', harness: 'codex', model: 'gpt' })).status).toBe(404)
    expect((await post({ workflow: PLAN_ID, harness: 'codex', model: 'gpt' })).status).toBe(201)
    expect((await post({ workflow: PLAN_ID, harness: 'codex', model: 'gpt' })).status).toBe(409)
    await h.idle()
  })

  it('the review page tells the host what a person sent, and shows the hosted reviewer', async () => {
    const { repo, store } = project()
    writePlan(repo)
    const { adapter, tasks } = scripted([
      { text: 'status: AWAITING_REVIEW' },
      { text: 'Answered.\nstatus: AWAITING_REVIEW' },
    ])
    const h = host(repo, store, adapter)
    const made = h.hostReview({ workflow: PLAN_ID, harness: 'codex', model: 'gpt', effort: null })
    if (!made.ok) throw new Error(made.code)
    await h.idle()

    const sent: string[] = []
    const api = new Hono()
    registerPlanRoutes(api, {
      repoDir: repo,
      stateRoot: store,
      workflows: createWorkflowStore(join(repo, 'ai-plans')),
      onSent: (id) => {
        sent.push(id)
        h.reviewSent(id)
      },
    })
    const call = async (method: string, path: string, body?: unknown) =>
      await api.request(path, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
    const review = (await (await call('GET', `/api/plans/${PLAN_ID}/review`)).json()) as { presence: unknown }
    expect(review.presence).toEqual({ state: 'hosted', session: made.value.id, status: 'awaiting_review' })

    expect((await call('POST', `/api/plans/${PLAN_ID}/messages`, { body: '' })).status).toBe(409)
    expect(sent).toEqual([])
    expect((await call('POST', `/api/plans/${PLAN_ID}/messages`, { body: 'Why two migrations?' })).status).toBe(200)
    expect(sent).toEqual([PLAN_ID])
    await h.idle()
    expect(tasks[1]?.prompt).toContain('Why two migrations?')
  })

  it('refuses `review wait` while a session hosts the review, and --take-over ends that session', async () => {
    const { repo, store } = project()
    writePlan(repo)
    const { adapter } = scripted([{ text: 'status: AWAITING_REVIEW' }])
    const h = host(repo, store, adapter)
    const made = h.hostReview({ workflow: PLAN_ID, harness: 'codex', model: 'gpt', effort: null })
    if (!made.ok) throw new Error(made.code)
    await h.idle()

    const io = recording()
    const path = join(repo, WORKFLOW)
    expect(await reviewCommand(['wait', path, '--repo', repo, '--timeout', '0'], io)).toBe(FAILED)
    expect(io.errs.join('\n')).toContain(`hosted_listener — maestro session ${made.value.id}`)

    const taking = recording()
    expect(await reviewCommand(['wait', path, '--repo', repo, '--timeout', '0', '--take-over'], taking)).toBe(OK)
    expect(JSON.parse(taking.outs[0] ?? '{}')).toMatchObject({ kind: 'timeout' })
    expect(readRecord(store, made.value.id)).toMatchObject({ status: 'done', reason: 'review_taken_over' })
    expect(reviewOf(repo, store).hosted()).toBeNull()
    // Nothing for the hosted session to pick up any more.
    h.reviewSent(PLAN_ID)
    await h.idle()
  })
})

function recording(): Io & { readonly outs: string[]; readonly errs: string[] } {
  const outs: string[] = []
  const errs: string[] = []
  return { outs, errs, out: (line) => outs.push(line), err: (line) => errs.push(line), confirm: async () => false }
}

describe('hosted architecture (§23.3–23.4)', () => {
  const EXAMPLE = join(import.meta.dirname, '..', '..', '..', 'tests', 'schema-fixtures', 'architecture.v1', 'valid', 'order-tags.json')
  const ID = '2026-12-01-order-tags'
  const DIR = `ai-plans/${ID}`
  const SPEC = `${DIR}/2026-12-01-ORDER_TAGS_SPEC.md`
  const ARCH = `${DIR}/${ID}.architecture.json`
  const ARCH_MD = `${DIR}/2026-12-01-ORDER_TAGS_ARCHITECTURE.md`
  const DONE_ARCH = `status: DONE\nartifacts:\n  - ${ARCH}\n  - ${ARCH_MD}`
  const HUMAN = { kind: 'human' } as const

  function setup() {
    const { repo, store } = project()
    mkdirSync(join(repo, 'ai-tools', 'skills', 'plan-architecture'), { recursive: true })
    writeFileSync(join(repo, 'ai-tools', 'skills', 'plan-architecture', 'SKILL.md'), '---\nname: plan-architecture\n---\n')
    mkdirSync(join(repo, DIR), { recursive: true })
    mkdirSync(join(repo, 'prototypes', 'order-tags'), { recursive: true })
    writeFileSync(join(repo, 'prototypes', 'order-tags', 'prototype.md'), '# Order tags prototype\n')
    writeFileSync(join(repo, SPEC), '# Order tags\n')
    return { repo, store }
  }
  /** What the agent does: write the JSON, maybe edit it, and render the Markdown. */
  const writeArchitecture = (repo: string, change: (doc: Record<string, any>) => void = () => {}, render = true): void => {
    const doc = JSON.parse(readFileSync(EXAMPLE, 'utf8'))
    change(doc)
    writeFileSync(join(repo, ARCH), JSON.stringify(doc, null, 2))
    const file = readArchitectureFile(join(repo, ARCH))
    if (render && file.ok) writeFileSync(file.markdownPath, file.rendered)
  }
  const reviewOf = (repo: string, store: string) =>
    createReviewStore({ dir: join(repo, DIR), stateRoot: store, id: ID, subject: ARCHITECTURE_SUBJECT })
  const start = (h: AuthoringHost) => {
    const made = h.create({
      skill: 'plan-architecture',
      harness: 'claude-code',
      model: 'opus',
      effort: null,
      prompt: '',
      spec: SPEC,
      prototype: 'prototypes/order-tags',
      origin: 'spec-20261201-abcdef',
    })
    if (!made.ok) throw new Error(made.code)
    return made.value
  }

  it('turns an architecture session into its reviewer, and ends once it is approved, agreed and rendered', async () => {
    const { repo, store } = setup()
    const { adapter, tasks } = scripted([
      { act: () => writeArchitecture(repo), text: DONE_ARCH },
      { text: 'Posted.\nstatus: AWAITING_REVIEW' },
      { text: 'status: DONE' },
      { act: () => writeArchitecture(repo, (doc) => void (doc.status = 'agreed')), text: 'status: DONE' },
    ])
    const h = host(repo, store, adapter)
    const session = start(h)
    expect(session.id).toMatch(/^arch-\d{8}-[0-9a-f]{6}$/)
    await h.idle()

    expect(tasks[0]?.prompt).toContain(SPEC)
    expect(tasks[0]?.prompt).toContain('architecture.v1.schema.json')
    expect(readRecord(store, session.id)).toMatchObject({ status: 'awaiting_review', review: ARCH })
    expect(tasks[1]?.prompt).toContain(`vinta-ai-maestro review reply ${ARCH} --as claude-code`)
    expect(reviewOf(repo, store).presence()).toMatchObject({ state: 'hosted', session: session.id })

    reviewOf(repo, store).update((review) => approve(review, HUMAN, new Date().toISOString()))
    h.reviewSent(ID, 'architecture')
    await h.idle()
    expect(tasks[2]?.prompt).toContain('"kind": "approved"')
    expect(tasks[2]?.prompt).toContain(`"architecture_id": "${ID}"`)
    // Approved, but the document still says draft: answered once.
    expect(tasks[3]?.prompt).toContain(`${ARCH}: /status: set it to "agreed"`)
    await h.idle()
    expect(readRecord(store, session.id)?.status).toBe('done')
    expect(reviewOf(repo, store).hosted()).toBeNull()
  })

  it('holds an architecture DONE to the schema, its inputs and a fresh Markdown', async () => {
    const { repo, store } = setup()
    const { adapter, tasks } = scripted([
      {
        act: () =>
          writeArchitecture(
            repo,
            (doc) => {
              doc.build_order[0].component = 'missing'
              doc.inputs.prototype = 'prototypes/gone'
            },
            false,
          ),
        text: DONE_ARCH,
      },
      { text: `status: DONE\nartifacts:\n  - ${SPEC}` },
    ])
    const h = host(repo, store, adapter)
    const session = start(h)
    await h.idle()
    const brief = tasks[1]?.prompt ?? ''
    expect(brief).toContain(`${ARCH}: validate: /build_order/0/component: no component "missing"`)
    expect(brief).toContain(`${ARCH}: /inputs/prototype: prototypes/gone does not exist`)
    expect(brief).toContain(`${ARCH_MD}: not what \`vinta-ai-maestro architecture render\` writes`)
    expect(readRecord(store, session.id)).toMatchObject({ status: 'stalled', reason: 'artifacts: an architecture lists its .architecture.json' })
  })

  it('a plan from an architecture must name every component it builds', async () => {
    const { repo, store } = setup()
    writeArchitecture(repo, (doc) => void (doc.status = 'agreed'))
    const PLAN_MD = `${DIR}/2026-12-01-ORDER_TAGS_PLAN.md`
    const WORKFLOW = `${DIR}/${ID}.workflow.json`
    const writePlan = (lines: string) => () => {
      writeFileSync(join(repo, PLAN_MD), `# Plan\n\n### Phase 1\n\n${lines}\n`)
      const workflow = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'plan-feature-example.workflow.json'), 'utf8'))
      writeFileSync(join(repo, WORKFLOW), JSON.stringify({ ...workflow, id: ID }))
    }
    const done = `status: DONE\nartifacts:\n  - ${PLAN_MD}\n  - ${WORKFLOW}`
    const { adapter, tasks } = scripted([
      { act: writePlan('**Architecture**: `tag-model`, `nope`'), text: done },
      { act: writePlan('**Architecture**: `tag-model`, `orders-api`, `order-page`, `AD1`'), text: done },
      { text: 'status: AWAITING_REVIEW' },
    ])
    const h = host(repo, store, adapter)
    expect(
      h.create({ skill: 'plan-feature', harness: 'claude-code', model: 'opus', effort: null, prompt: '', spec: SPEC, architecture: `${DIR}/missing.architecture.json` }),
    ).toEqual({ ok: false, code: 'architecture_missing' })
    const made = h.create({ skill: 'plan-feature', harness: 'claude-code', model: 'opus', effort: null, prompt: '', spec: SPEC, architecture: ARCH })
    if (!made.ok) throw new Error(made.code)
    await h.idle()
    expect(tasks[0]?.prompt).toContain(ARCH)
    expect(tasks[1]?.prompt).toContain("no phase's **Architecture** line names `orders-api`, `order-page`")
    expect(tasks[1]?.prompt).toContain('names `nope`, which the architecture does not have')
    expect(readRecord(store, made.value.id)).toMatchObject({ status: 'awaiting_review', review: WORKFLOW, inputs: { architecture: ARCH } })
  })
})

describe('the install step from the page (§21.6)', () => {
  /** The repo's own CLI, as Maestro Desktop's runtime carries it. */
  const CLI = join(import.meta.dirname, '..', '..', '..', 'vinta-ai-workflows.mjs')

  function app(workflowsCli: string | null) {
    const repo = makeTemp()
    const { adapter } = scripted([])
    const h = new AuthoringHost({ repoDir: repo, storeRoot: join(repo, '.vinta-ai-maestro'), permission: 'auto', adapterFor: () => adapter, snapshot: async () => null, workflowsCli })
    const api = new Hono()
    registerAuthoringRoutes(api, { repoDir: repo, host: h, token: 'tok', isOperator: () => true })
    const call = async (method: string, path: string, body?: unknown) =>
      await api.request(path, {
        method,
        headers: { authorization: 'Bearer tok', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { repo, call }
  }

  it('shows the dry run, writes nothing until confirmed, then copies the skills and refuses a second install', async () => {
    const { repo, call } = app(CLI)
    expect(AuthoringIndexSchema.parse(await (await call('GET', '/api/authoring')).json()).setup).toMatchObject({ skill: null, installer: true })

    const planned = InstallResultSchema.parse(await (await call('POST', '/api/authoring/setup/install', { tool: 'claude-code', apply: false })).json())
    expect(planned).toMatchObject({ ok: true, applied: false })
    expect(planned.output).toContain('vinta-bootstrap-ai-tools')
    expect(existsSync(join(repo, '.claude'))).toBe(false)

    const applied = InstallResultSchema.parse(await (await call('POST', '/api/authoring/setup/install', { tool: 'claude-code', apply: true })).json())
    expect(applied).toMatchObject({ ok: true, applied: true })
    const skill = join(repo, '.claude', 'skills', 'vinta-bootstrap-ai-tools')
    // Copied, never linked into the app's bundle.
    expect(lstatSync(skill).isSymbolicLink()).toBe(false)
    expect(existsSync(join(skill, 'SKILL.md'))).toBe(true)
    expect(AuthoringIndexSchema.parse(await (await call('GET', '/api/authoring')).json()).setup.skill).toBe('.claude/skills/vinta-bootstrap-ai-tools/SKILL.md')

    const again = await call('POST', '/api/authoring/setup/install', { tool: 'claude-code', apply: true })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ error: 'bootstrap_installed' })
  })

  it('has no install step without the CLI, and takes only the tools the CLI knows', async () => {
    const bare = app(null)
    expect(AuthoringIndexSchema.parse(await (await bare.call('GET', '/api/authoring')).json()).setup.installer).toBe(false)
    const refused = await bare.call('POST', '/api/authoring/setup/install', { tool: 'claude-code', apply: false })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'installer_missing' })

    const { call } = app(CLI)
    expect((await call('POST', '/api/authoring/setup/install', { tool: 'all', apply: true })).status).toBe(400)
    expect((await call('POST', '/api/authoring/setup/install', { tool: 'codex --target elsewhere', apply: true })).status).toBe(400)
  })

  it('reads the CLI only from an absolute path that exists', () => {
    expect(workflowsCliFrom({ VINTA_AI_WORKFLOWS_CLI: CLI })).toBe(CLI)
    expect(workflowsCliFrom({ VINTA_AI_WORKFLOWS_CLI: 'vinta-ai-workflows.mjs' })).toBeNull()
    expect(workflowsCliFrom({ VINTA_AI_WORKFLOWS_CLI: join(makeTemp(), 'missing.mjs') })).toBeNull()
    expect(workflowsCliFrom({})).toBeNull()
  })
})

describe('hosted bootstrap (§21.6)', () => {
  /** A project with nothing but the bootstrap skills, where `npx vinta-ai-workflows install` puts them. */
  function unprepared(): { readonly repo: string; readonly store: string } {
    const repo = makeTemp()
    const skill = join(repo, '.claude', 'skills', 'vinta-bootstrap-ai-tools')
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: vinta-bootstrap-ai-tools\n---\n')
    return { repo, store: join(repo, '.vinta-ai-maestro') }
  }
  const boot = (h: AuthoringHost) =>
    h.create({ skill: 'vinta-bootstrap-ai-tools', harness: 'claude-code', model: 'opus', effort: null, prompt: '' })

  it('runs where create-spec is missing, and refuses only when the bootstrap skills are not installed', () => {
    const bare = makeTemp()
    const { adapter } = scripted([])
    expect(boot(host(bare, join(bare, '.vinta-ai-maestro'), adapter))).toEqual({ ok: false, code: 'bootstrap_missing' })

    const { repo, store } = unprepared()
    const made = boot(host(repo, store, adapter))
    expect(made.ok && made.value.id).toMatch(/^boot-\d{8}-[0-9a-f]{6}$/)
  })

  it('briefs the agent on its corridor and hands the adapter exactly that write scope', async () => {
    const { repo, store } = unprepared()
    const { adapter, tasks } = scripted([{ text: 'status: BLOCKED\nreason: test' }])
    const scopes: string[][] = []
    const h = new AuthoringHost({
      repoDir: repo,
      storeRoot: store,
      permission: 'auto',
      snapshot: async () => null,
      adapterFor: (spec) => {
        scopes.push([...spec.writeScope])
        return adapter
      },
    })
    const made = boot(h)
    if (!made.ok) throw new Error(made.code)
    await h.idle()

    const prompt = (tasks[0] as AgentTask).prompt
    expect(prompt).toContain('.claude/skills/vinta-bootstrap-ai-tools/SKILL.md')
    expect(prompt).toContain('.claude/skills/vinta-derive-skills/resources/foundation-skills/interview-ui/SKILL.md')
    expect(prompt).toContain('`AGENTS.md`')
    expect(prompt).toContain('`.vinta-ai-workflows.yaml`')
    expect(prompt).not.toContain('Write only under `ai-plans/`')
    const scope = (scopes[0] ?? []).map((path) => path.slice(repo.length + 1).split('\\').join('/'))
    expect(scope).toEqual(expect.arrayContaining(['AGENTS.md', 'ai-tools', '.claude', '.github/skills', 'package.json', 'ai-plans']))
    expect(scope).toContain(made.value.interview_dir)
    expect(scope).not.toContain('src')
  })

  it('holds DONE only once the config parses and ai-tools/skills exists, with every artifact in the corridor', async () => {
    const { repo, store } = unprepared()
    const { adapter, tasks } = scripted([
      { act: () => writeFileSync(join(repo, 'AGENTS.md'), '# Shop'), text: 'status: DONE\nartifacts:\n  - AGENTS.md\n  - src/app.ts' },
      {
        act: () => {
          writeFileSync(join(repo, '.vinta-ai-workflows.yaml'), 'project:\n  ai_plans_dir: ai-plans\n')
          mkdirSync(join(repo, 'ai-tools', 'skills', 'create-spec'), { recursive: true })
        },
        text: 'status: DONE\nartifacts:\n  - AGENTS.md\n  - .vinta-ai-workflows.yaml',
      },
    ])
    const h = host(repo, store, adapter)
    const made = boot(h)
    if (!made.ok) throw new Error(made.code)
    await h.idle()

    const retry = (tasks[1] as AgentTask).prompt
    expect(retry).toContain("src/app.ts: outside the bootstrap's write scope")
    expect(retry).toContain('.vinta-ai-workflows.yaml: missing')
    expect(retry).toContain('ai-tools/skills/: missing')
    expect(readRecord(store, made.value.id)).toMatchObject({ status: 'done', artifacts: ['AGENTS.md', '.vinta-ai-workflows.yaml'] })
  })
})
