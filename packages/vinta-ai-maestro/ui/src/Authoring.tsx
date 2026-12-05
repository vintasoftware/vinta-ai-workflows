/**
 * §21's New feature page: start a hosted `create-spec` session, answer its
 * interview here, read the spec it writes, and generate the plan from it.
 *
 * `#/authoring` holds the feature prompt, the harness, model and effort the
 * session runs on, and every session so far. `#/authoring/<id>` holds one
 * session: its rounds inline (§20's own form, pointed at the session's mount),
 * its transcript with a box to talk to the agent, Stop / Retry / Discard, the
 * files a turn wrote outside its scope, and the spec once it is done — with
 * **Generate plan**, which starts a `plan-feature` session on it. A plan
 * session hands over to its plan's review page when the plan is written.
 *
 * §23: a project with the plan-architecture skill also gets **Plan
 * architecture** on a finished spec or an approved prototype. That session
 * hands over to the architecture's review page, and once approved its
 * **Generate plan** carries the architecture to the planner.
 *
 * §22: a project set up for prototyping also gets **Build prototype** on a
 * finished spec. A prototype session shows **Open prototype**, which opens
 * prototype-lab's viewer where the person talks to the agent from its Maestro
 * tab, the same conversation here, and **Approve prototype**.
 *
 * Nothing here writes a spec, a plan or a round. The page carries the person's
 * words to the session and shows what the agent left; maestro checks it
 * (`src/authoring/claims.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderTitle,
} from 'vinta-design-system/layout'
import type { ThemePreference } from 'vinta-design-system/lib/theme'
import { cn } from 'vinta-design-system/lib/utils'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { Field, FieldDescription, FieldLabel } from 'vinta-design-system/ui/field'
import { Textarea } from 'vinta-design-system/ui/textarea'
import type { PrototypeReference, PrototypeView } from '../../src/authoring/prototype-wire.ts'
import {
  INSTALL_TOOLS,
  type AuthoringDetail,
  type AuthoringIndex,
  type AuthoringRecord,
  type AuthoringStatus,
  type InstallResult,
  type InstallTool,
} from '../../src/authoring/wire.ts'
import { AgentChoiceFields, type Choice, choiceReady, remember, rememberedChoice } from './agent-choice.tsx'
import { AuthoringRefused, type AuthoringClient } from './authoring-client.ts'
import { Chip } from './Chip.tsx'
import { HostedInterview } from './Interview.tsx'
import { Prose } from './Markdown.tsx'
import { EmptyNote, ErrorNote, Panel } from './Panel.tsx'
import type { Tone } from './status.ts'
import { useThemePreference } from './theme.tsx'
import { SharePanel } from './Share.tsx'
import { useMedia, useStickyFill } from './sticky-fill.ts'
import { Transcript } from './Transcript.tsx'

const STATUS: Readonly<Record<AuthoringStatus, { readonly tone: Tone; readonly label: string }>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'Working' },
  awaiting_answers: { tone: 'attention', label: 'Your answers' },
  awaiting_review: { tone: 'attention', label: 'In review' },
  awaiting_feedback: { tone: 'attention', label: 'Your feedback' },
  interrupted: { tone: 'wait', label: 'Interrupted' },
  stalled: { tone: 'attention', label: 'Needs you' },
  done: { tone: 'ok', label: 'Done' },
  failed: { tone: 'error', label: 'Failed' },
  cancelled: { tone: 'idle', label: 'Discarded' },
}

const LIVE: ReadonlySet<AuthoringStatus> = new Set(['starting', 'working'])
const FINAL: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

/** Tailwind's `xl`, where the session's columns sit side by side. */
const SIDE_BY_SIDE = '(min-width: 80rem)'

/** Room left under the agent's sticky column, as the grid's gap leaves above it. */
const CHAT_GAP = 20

/** What a stall's fixed reasons mean, for a person. Anything else is the agent's own line. */
const REASONS: Readonly<Record<string, string>> = {
  no_status_block: 'The agent ended two turns in a row without a status block.',
  question_tool: 'The agent asked a question in its terminal, which nobody reads, instead of in a round.',
  review_unsupported: 'The agent claimed a review this session does not have.',
  review_taken_over: 'A terminal took the plan’s review over (review wait --take-over), which ended this session.',
  ui_restarted: 'The ui stopped while a turn was running.',
  stopped: 'You stopped the running turn.',
  host_error: 'Maestro hit an error running the turn. The daemon log has the details.',
  spawn_unauthenticated: 'The harness is not logged in. Log in to it in a terminal, then retry.',
  spawn_quota: 'The model is out of quota. Retry later, or start a session on another model.',
  spawn_rate_limit: 'The harness is rate limited. Retry in a moment.',
  spawn_concurrency: 'The harness is at its concurrency limit. Retry in a moment.',
  spawn_transient: 'The harness did not start. Retry.',
  spawn_fatal: 'The harness could not start. Check that it is installed (vinta-ai-maestro doctor).',
  spawn_stale_session: 'The harness forgot the session twice in a row. Retry starts it again.',
}

const REFUSALS: Readonly<Record<string, string>> = {
  skill_missing: 'This project is missing the skill under ai-tools/skills/.',
  bootstrap_missing: 'The bootstrap skills are not installed: run npx vinta-ai-workflows install in the project first.',
  spec_missing: 'The spec is no longer in the plans directory.',
  plan_missing: 'The plan is no longer in the plans directory.',
  architecture_missing: 'The architecture is no longer in the plans directory.',
  review_hosted: 'Another maestro session already answers this plan’s review.',
  review_attended: 'An agent is listening on this review from a terminal already.',
  session_closed: 'This session is closed.',
  not_waiting: 'There is nothing to retry: the session is not stalled or interrupted.',
  invalid_request: 'The daemon refused the request as malformed.',
  coordinator_forbidden: 'Only the operator can start or steer authoring sessions.',
  prototype_lab_missing: 'This project has no vinta-prototype-lab 0.6.1 or later installed.',
  prototype_tab_missing: 'The project’s prototype-lab tabs module does not include the Maestro tab.',
  not_prototype: 'This session has no prototype to talk about yet.',
  server_failed: 'The prototype server did not start. Its log is prototype-lab.log in the session’s directory.',
}

/** Where each `install --tool` value puts the skills, as the person picks one. */
const INSTALL_TOOL_LABEL: Record<InstallTool, string> = {
  'claude-code': 'Claude Code (.claude/skills)',
  codex: 'Codex (.agents/skills)',
  cursor: 'Cursor (.cursor/skills)',
  copilot: 'VS Code + Copilot (.github/skills)',
  agents: 'Codex, Cursor and Copilot (.agents/skills)',
}

type InstallStep =
  | { at: 'idle' }
  | { at: 'busy'; apply: boolean }
  | { at: 'planned'; result: InstallResult }
  | { at: 'failed'; result: InstallResult | null; message: string | null }

/**
 * §21.6's install step, for a `ui` Maestro Desktop started: it carries the
 * vinta-ai-workflows CLI, so the bootstrap skills go in from here. What the CLI
 * would write is shown first, and nothing is written until the person
 * confirms it. After it, the index finds the skill and Set up this project
 * takes over.
 */
function InstallBootstrap({ authoring, onInstalled }: { authoring: AuthoringClient; onInstalled: () => void }) {
  const [tool, setTool] = useState<InstallTool>('claude-code')
  const [step, setStep] = useState<InstallStep>({ at: 'idle' })

  const run = async (apply: boolean): Promise<void> => {
    setStep({ at: 'busy', apply })
    try {
      const result = await authoring.install({ tool, apply })
      if (!result.ok) setStep({ at: 'failed', result, message: null })
      else if (apply) onInstalled()
      else setStep({ at: 'planned', result })
    } catch (error) {
      setStep({ at: 'failed', result: null, message: refusalText(error) })
    }
  }

  const output = step.at === 'planned' || step.at === 'failed' ? step.result?.output : undefined
  return (
    <Panel title="Set up this project" data-authoring="install">
      <div className="flex flex-col gap-3">
        <p className="text-sm">
          This project has no create-spec skill yet. First the bootstrap skills go into the project, copied from the
          vinta-ai-workflows this app carries. Then an agent runs them here and interviews you.
        </p>
        <Field>
          <FieldLabel htmlFor="install-tool">Install them for</FieldLabel>
          <NativeSelect
            id="install-tool"
            data-field="install-tool"
            value={tool}
            disabled={step.at === 'busy'}
            onChange={(event) => {
              setTool(event.target.value as InstallTool)
              setStep({ at: 'idle' })
            }}
          >
            {INSTALL_TOOLS.map((id) => (
              <NativeSelectOption key={id} value={id}>
                {INSTALL_TOOL_LABEL[id]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>Pick the agent you will run the setup on. The skills are removed again once setup is done.</FieldDescription>
        </Field>
        {output !== undefined && output !== '' && (
          <pre className="max-h-64 overflow-auto rounded bg-muted p-3 font-mono text-xs whitespace-pre-wrap" data-authoring="install-plan">
            {output}
          </pre>
        )}
        {step.at === 'failed' && (
          <Alert variant="destructive">
            <AlertTitle>The install did not finish</AlertTitle>
            <AlertDescription>{step.message ?? 'vinta-ai-workflows stopped; its output is above.'}</AlertDescription>
          </Alert>
        )}
        <div className="flex gap-2">
          {step.at === 'planned' ? (
            <>
              <Button type="button" data-action="confirm-install" onClick={() => void run(true)}>
                Install these files
              </Button>
              <Button type="button" variant="ghost" onClick={() => setStep({ at: 'idle' })}>
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" data-action="plan-install" disabled={step.at === 'busy'} onClick={() => void run(false)}>
              {step.at === 'busy' ? (step.apply ? 'Installing…' : 'Checking…') : 'Show what it writes'}
            </Button>
          )}
        </div>
      </div>
    </Panel>
  )
}

/** How to finish §22.6's setup, for a project that has prototype-lab but not all of it. */
const PROTOTYPE_SETUP: Readonly<Record<string, ReactNode>> = {
  skill_missing: (
    <>
      Install prototype-lab’s skill: <code className="font-mono">npx prototype-lab install-skill --target ai-tools/skills</code>.
    </>
  ),
  prototype_tab_missing: (
    <>
      Add <code className="font-mono">vinta-ai-maestro-tab</code> to the project’s devDependencies, and add{' '}
      <code className="font-mono">maestroTabs(import.meta.env)</code> from <code className="font-mono">vinta-ai-maestro-tab</code>{' '}
      to the tabs module that <code className="font-mono">prototype-lab.config.ts</code> names with{' '}
      <code className="font-mono">tabs</code>.
    </>
  ),
}

const refusalText = (error: unknown): string =>
  error instanceof AuthoringRefused ? (REFUSALS[error.code] ?? `The daemon refused it (${error.code}).`) : 'The daemon could not be reached.'

function StatusChip({ status }: { readonly status: AuthoringStatus }) {
  const { tone, label } = STATUS[status]
  return (
    <span data-session-status={status}>
      <Chip tone={tone}>{label}</Chip>
    </span>
  )
}

const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** What a session reviews, if anything: a plan (§21.3) or an architecture (§23.3), and its page. */
interface Reviewing {
  readonly id: string
  readonly noun: 'plan' | 'architecture'
  readonly href: string
}

const reviewOf = (session: AuthoringRecord): Reviewing | null => {
  if (session.review === null) return null
  const name = fileName(session.review)
  if (name.endsWith('.architecture.json')) {
    const id = name.slice(0, -'.architecture.json'.length)
    return { id, noun: 'architecture', href: `#/architectures/${encodeURIComponent(id)}` }
  }
  const id = name.replace(/\.workflow\.json$/, '')
  return { id, noun: 'plan', href: `#/plans/${encodeURIComponent(id)}` }
}

const titleOf = (session: AuthoringRecord): string => {
  const line = session.prompt.split('\n').find((text) => text.trim() !== '')?.trim()
  if (line === undefined) {
    if (session.skill === 'build-prototype' && session.inputs.spec !== undefined) {
      return `Prototype of ${fileName(session.inputs.spec)}`
    }
    if (session.skill === 'plan-architecture' && session.inputs.spec !== undefined) {
      return `Architecture for ${fileName(session.inputs.spec)}`
    }
    if (session.inputs.spec !== undefined) return `Plan for ${fileName(session.inputs.spec)}`
    const reviewing = reviewOf(session)
    if (reviewing !== null) return `Review of ${reviewing.id}`
    if (session.skill === 'vinta-bootstrap-ai-tools') return 'Project setup'
    return session.skill === 'create-spec'
      ? 'Spec session'
      : session.skill === 'plan-architecture'
        ? 'Architecture session'
        : 'Plan session'
  }
  return line.length > 90 ? `${line.slice(0, 87)}…` : line
}

const when = (iso: string): string => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

// ---------------------------------------------------------------------------
// #/authoring
// ---------------------------------------------------------------------------

export function AuthoringList({ authoring }: { readonly authoring: AuthoringClient }) {
  const [index, setIndex] = useState<AuthoringIndex | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [prompt, setPrompt] = useState('')
  const [choice, setChoice] = useState<Choice>(rememberedChoice)
  const [starting, setStarting] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setIndex(await authoring.index())
      setFailed(null)
    } catch (error) {
      setFailed(refusalText(error))
    }
  }, [authoring])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 5_000)
    return () => clearInterval(timer)
  }, [load])

  const start = async (): Promise<void> => {
    setStarting(true)
    setRefused(null)
    try {
      remember(choice)
      const session = await authoring.create({
        skill: 'create-spec',
        harness: choice.harness,
        model: choice.model.trim(),
        effort: choice.effort,
        prompt,
      })
      location.hash = `#/authoring/${encodeURIComponent(session.id)}`
    } catch (error) {
      setRefused(refusalText(error))
      setStarting(false)
    }
  }

  const setUp = async (): Promise<void> => {
    setStarting(true)
    setRefused(null)
    try {
      remember(choice)
      const session = await authoring.create({
        skill: 'vinta-bootstrap-ai-tools',
        harness: choice.harness,
        model: choice.model.trim(),
        effort: choice.effort,
        prompt: '',
      })
      location.hash = `#/authoring/${encodeURIComponent(session.id)}`
    } catch (error) {
      setRefused(refusalText(error))
      setStarting(false)
    }
  }

  const missing = index !== null && !index.skills['create-spec']
  const ready = prompt.trim() !== '' && choiceReady(choice) && !starting && !missing

  return (
    <section className="authoring-view flex flex-col gap-5" data-view="authoring">
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>New feature</PageHeaderTitle>
          <PageHeaderMeta>
            Describe the feature. An agent runs <code className="font-mono">create-spec</code>, interviews you on this
            page, and writes the spec under <code className="font-mono">{index?.plansDir ?? 'ai-plans'}/</code>.
          </PageHeaderMeta>
        </PageHeaderHeading>
      </PageHeader>

      {failed !== null && (
        <Alert variant="destructive">
          <AlertTitle>Could not list authoring sessions</AlertTitle>
          <AlertDescription>{failed}</AlertDescription>
        </Alert>
      )}

      {missing && index.setup.skill === null && index.setup.installer && (
        <InstallBootstrap authoring={authoring} onInstalled={() => void load()} />
      )}

      {missing && index.setup.skill === null && !index.setup.installer && (
        <Alert data-authoring="skill-missing">
          <AlertTitle>This project has no create-spec skill</AlertTitle>
          <AlertDescription>
            Maestro runs the project’s own skill rather than improvising one. Put the bootstrap skills in place with{' '}
            <code className="font-mono">{index.setup.install}</code> in the project’s folder, then set it up from this page,
            or run <code className="font-mono">{index.bootstrap}</code> in a terminal.
          </AlertDescription>
        </Alert>
      )}

      {missing && index.setup.skill !== null && (
        <Panel title="Set up this project" data-authoring="setup">
          <div className="flex flex-col gap-3">
            <p className="text-sm">
              This project has no create-spec skill yet. An agent runs{' '}
              <code className="font-mono">vinta-bootstrap-ai-tools</code> here: it interviews you on this page and writes
              the project’s AI tooling. It writes only these paths and its interview directory; anything else a turn
              changes is listed on the session’s page.
            </p>
            <ul className="flex flex-wrap gap-1.5" data-authoring="setup-scope">
              {index.setup.scope.map((path) => (
                <li key={path}>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{path}</code>
                </li>
              ))}
            </ul>
            <p className="text-sm text-muted-foreground">It runs on the agent chosen below.</p>
            <div>
              <Button type="button" data-action="start-setup" disabled={!choiceReady(choice) || starting} onClick={() => void setUp()}>
                {starting ? 'Starting…' : 'Set up this project'}
              </Button>
            </div>
          </div>
        </Panel>
      )}

      <Panel title="Feature" data-authoring-form>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready) void start()
          }}
        >
          <Field>
            <FieldLabel htmlFor="authoring-prompt">What should it do?</FieldLabel>
            <Textarea
              id="authoring-prompt"
              data-field="prompt"
              className="min-h-36"
              placeholder="Let ops tag orders and filter the order list by tag."
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
            <FieldDescription>
              Your words go to the agent verbatim and are kept in this project’s .vinta-ai-maestro/ store, nowhere
              else.
            </FieldDescription>
          </Field>
          <AgentChoiceFields choice={choice} onChange={setChoice} idPrefix="authoring" />
          {index !== null && (
            <p className="text-sm text-muted-foreground" data-authoring-permission>
              Runs in this checkout under the ui’s <code className="font-mono">--permission {index.permission}</code>
              {index.permission === 'judged' ? ' (as auto: the judge hook is a run’s)' : ''}, writing only under{' '}
              <code className="font-mono">{index.plansDir}/</code> and its interview directory.
            </p>
          )}
          {refused !== null && <ErrorNote>{refused}</ErrorNote>}
          <div>
            <Button type="submit" data-action="start-session" disabled={!ready}>
              {starting ? 'Starting…' : 'Start spec interview'}
            </Button>
          </div>
        </form>
      </Panel>

      <Panel title="Sessions" data-authoring-sessions>
        {index === null ? (
          <EmptyNote>Loading…</EmptyNote>
        ) : index.sessions.length === 0 ? (
          <EmptyNote>No sessions yet.</EmptyNote>
        ) : (
          <ul className="flex flex-col divide-y">
            {index.sessions.map((session) => (
              <li key={session.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-session={session.id}>
                <a className="min-w-0 flex-1 truncate font-medium hover:underline" href={`#/authoring/${encodeURIComponent(session.id)}`}>
                  {titleOf(session)}
                </a>
                <span className="text-xs text-muted-foreground">
                  {session.skill} · {session.harness} · {when(session.created_at)}
                </span>
                <StatusChip status={session.status} />
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </section>
  )
}

// ---------------------------------------------------------------------------
// #/authoring/<id>
// ---------------------------------------------------------------------------

export function AuthoringView({ authoring, sessionId }: { readonly authoring: AuthoringClient; readonly sessionId: string }) {
  const [detail, setDetail] = useState<AuthoringDetail | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [prototype, setPrototype] = useState<PrototypeView | null>(null)
  const [index, setIndex] = useState<AuthoringIndex | null>(null)
  const [roundOpen, setRoundOpen] = useState(false)
  const interview = useMemo(() => authoring.interview(sessionId), [authoring, sessionId])
  // Beside the interview, the agent's conversation stays in view however far
  // down a long round the page is scrolled (`sticky-fill.ts`).
  const stickyChat = useMedia(SIDE_BY_SIDE) && !roundOpen
  const chatRef = useStickyFill<HTMLDivElement>(stickyChat, CHAT_GAP)

  const load = useCallback(async () => {
    try {
      const next = await authoring.detail(sessionId)
      setDetail(next)
      if (next.session.skill === 'build-prototype') setPrototype(await authoring.prototype(sessionId))
      setFailed(null)
    } catch (error) {
      setFailed(error instanceof AuthoringRefused && error.code === 'unknown_session' ? 'unknown' : refusalText(error))
    }
  }, [authoring, sessionId])

  // §22.6–22.7: whether Build prototype can start here, and the prototypes a
  // finished spec already has. Read once a visit; neither moves under a page.
  useEffect(() => {
    let cancelled = false
    authoring.index().then(
      (next) => !cancelled && setIndex(next),
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [authoring])

  const status = detail?.session.status
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), status !== undefined && LIVE.has(status) ? 1_500 : 4_000)
    return () => clearInterval(timer)
  }, [load, status])

  // §21.3, §23.3: the page hands over to the review when the plan or the
  // architecture is written — on the change this page saw, not on every later
  // visit to a session in review.
  const seen = useRef<AuthoringStatus | undefined>(undefined)
  const reviewing = detail === null ? null : reviewOf(detail.session)
  const reviewHref = reviewing?.href ?? null
  useEffect(() => {
    const before = seen.current
    seen.current = status
    if (before !== undefined && before !== 'awaiting_review' && status === 'awaiting_review' && reviewHref !== null) {
      location.hash = reviewHref
    }
  }, [status, reviewHref])

  const act = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      await work()
      await load()
    } catch (error) {
      setNotice(refusalText(error))
    } finally {
      setBusy(false)
    }
  }

  if (failed === 'unknown') {
    return (
      <Alert data-authoring="unknown">
        <AlertTitle>No such session</AlertTitle>
        <AlertDescription>
          It may have been purged. <a href="#/authoring">Back to New feature</a>.
        </AlertDescription>
      </Alert>
    )
  }
  if (detail === null) {
    return failed === null ? <EmptyNote>Loading…</EmptyNote> : <ErrorNote>{failed}</ErrorNote>
  }

  const { session, transcript } = detail
  const live = LIVE.has(session.status)
  const closed = FINAL.has(session.status)
  const spec =
    session.skill === 'create-spec' && session.status === 'done' ? session.artifacts.find((path) => path.endsWith('.md')) : undefined
  // §22.7: the spec's latest approved prototype, ticked by default on Generate plan.
  const specPrototype =
    spec === undefined
      ? null
      : (index?.sessions
          .filter((other) => other.skill === 'build-prototype' && other.origin === session.id)
          .filter((other) => other.approved_at !== null && other.prototype !== null)
          .sort((a, b) => (b.approved_at ?? '').localeCompare(a.approved_at ?? ''))[0] ?? null)
  const approvedPrototype =
    session.skill === 'build-prototype' && session.approved_at !== null && session.prototype !== null
      ? session.inputs.spec
      : undefined
  // §23.4: an approved architecture leads to Generate plan, carrying it.
  const approvedArchitecture =
    session.skill === 'plan-architecture' && session.status === 'done' && session.review !== null && session.reason === null
      ? session.review
      : undefined
  // §23.1: the architecture this spec already has, ticked by default on Generate plan.
  const specArchitecture =
    spec === undefined
      ? null
      : (index?.sessions
          .filter((other) => other.skill === 'plan-architecture' && other.origin === session.id && other.status === 'done')
          .filter((other) => other.review !== null && other.reason === null)
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.review ?? null)
  const canArchitect = index?.skills['plan-architecture'] === true
  // A reviewer started on a written plan has no interview to show.
  const interviewed = !(session.review !== null && session.inputs.spec === undefined)

  return (
    <section className="authoring-session flex flex-col gap-5" data-view="authoring-session" data-session={session.id}>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>{titleOf(session)}</PageHeaderTitle>
          <PageHeaderMeta>
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusChip status={session.status} />
              <span>
                {session.skill} · {session.harness} · {session.model}
                {session.effort === null ? '' : ` · ${session.effort}`}
              </span>
              <span aria-hidden="true">·</span>
              <a className="text-muted-foreground hover:underline" href="#/authoring">
                All sessions
              </a>
            </span>
          </PageHeaderMeta>
        </PageHeaderHeading>
        <PageHeaderActions>
          {live && (
            <Button variant="outline" size="sm" data-action="stop" disabled={busy} onClick={() => void act(() => authoring.stop(session.id))}>
              Stop
            </Button>
          )}
          {(session.status === 'stalled' || session.status === 'interrupted') && (
            <Button size="sm" data-action="retry" disabled={busy} onClick={() => void act(() => authoring.retry(session.id))}>
              Retry
            </Button>
          )}
          {!closed && (
            <Button
              variant="outline"
              size="sm"
              data-action="discard"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Discard this session? The agent stops; the record stays until purged.')) {
                  void act(() => authoring.discard(session.id))
                }
              }}
            >
              Discard
            </Button>
          )}
        </PageHeaderActions>
      </PageHeader>

      {notice !== null && <ErrorNote>{notice}</ErrorNote>}

      {(session.status === 'stalled' || session.status === 'interrupted' || session.status === 'failed') &&
        session.reason !== null && (
          <Alert variant={session.status === 'failed' ? 'destructive' : 'default'} data-authoring="reason">
            <AlertTitle>{session.status === 'interrupted' ? 'The session was interrupted' : 'The session stopped'}</AlertTitle>
            <AlertDescription>
              {REASONS[session.reason] ?? session.reason} Message the agent below, or press Retry to pick up where the
              files stand.
            </AlertDescription>
          </Alert>
        )}

      {reviewing !== null && !closed && (
        <Alert data-authoring="reviewing">
          <AlertTitle>This session answers the {reviewing.noun}’s review</AlertTitle>
          <AlertDescription>
            Comment on the {reviewing.noun} and send it to the agent on the{' '}
            <a className="underline" href={reviewing.href} data-action="open-review">
              review page
            </a>
            . Approving it there ends this session.
          </AlertDescription>
        </Alert>
      )}
      {reviewing !== null && session.status === 'done' && (
        <p className="text-sm text-muted-foreground" data-authoring="reviewed">
          The review of{' '}
          <a className="underline" href={reviewing.href}>
            {reviewing.id}
          </a>{' '}
          {session.reason === 'review_taken_over' ? 'was taken over by a terminal.' : 'is approved.'}
        </p>
      )}

      {session.out_of_scope.length > 0 && (
        <Alert data-authoring="out-of-scope">
          <AlertTitle>The last turn changed files outside its scope</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc pl-5 font-mono text-xs">
              {session.out_of_scope.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {/* Side by side, except while a round is open: the interview's own rail,
          decision and question columns need the page's width, and beside the
          transcript its option cards wrapped a word to a line. */}
      <div
        className={cn('grid gap-5', !roundOpen && 'xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]')}
        data-authoring-layout={roundOpen ? 'stacked' : 'split'}
      >
        <div className="flex min-w-0 flex-col gap-5">
          {spec !== undefined && <SpecPanel authoring={authoring} sessionId={session.id} path={spec} />}
          {spec !== undefined && (
            <NextFromSpec
              authoring={authoring}
              session={session}
              spec={spec}
              prototype={specPrototype?.prototype ?? null}
              architecture={specArchitecture}
              canArchitect={canArchitect}
              prototyping={index?.prototyping ?? null}
            />
          )}
          {approvedPrototype !== undefined && (
            <NextFromSpec
              authoring={authoring}
              session={session}
              spec={approvedPrototype}
              prototype={session.prototype}
              architecture={null}
              canArchitect={canArchitect}
              prototyping={null}
            />
          )}
          {approvedArchitecture !== undefined && session.inputs.spec !== undefined && (
            <NextFromSpec
              authoring={authoring}
              session={session}
              spec={session.inputs.spec}
              prototype={session.inputs.prototype ?? null}
              architecture={approvedArchitecture}
              canArchitect={false}
              prototyping={null}
            />
          )}
          {prototype !== null && prototype.prototype !== null && (
            <PrototypePanel
              authoring={authoring}
              session={session}
              view={prototype}
              busy={busy}
              act={act}
            />
          )}
          {session.skill !== 'vinta-bootstrap-ai-tools' && (
            <SharePanel authoring={authoring} sessionId={session.id} refreshKey={`${session.status}:${session.updated_at}`} />
          )}
          {interviewed && (
            // No padding at the sides or the bottom: the round's action bar
            // spans the panel, edge to edge, and closes it.
            <Panel title="Interview" className="pb-0" contentClassName="px-0" data-authoring-interview>
              <HostedInterview client={interview} onRoundOpen={setRoundOpen} working={live} />
            </Panel>
          )}
        </div>
        {/* Sticks under the top bar, at the grid's gap, and grows to the
            window's height as the page scrolls; its rows scroll inside it. */}
        <div
          ref={chatRef}
          className={cn('min-w-0', stickyChat && 'sticky top-[calc(3rem+1.25rem)] self-start')}
          data-authoring-chat={stickyChat ? 'sticky' : 'flow'}
        >
          <Transcript
            entries={transcript}
            title="Agent"
            className="min-w-0"
            fill={stickyChat}
            data-authoring-transcript
            empty={live ? null : 'Nothing said yet.'}
            composer={
              <Composer
                disabled={closed}
                onSend={(text) => act(() => authoring.message(session.id, text))}
                working={live}
                {...(session.prototype === null ? {} : { placeholder: 'Joins the prototype conversation, with no references.' })}
              />
            }
          />
        </div>
      </div>
    </section>
  )
}

function Composer({
  disabled,
  working,
  onSend,
  placeholder,
}: {
  readonly disabled: boolean
  readonly working: boolean
  readonly onSend: (text: string) => Promise<void>
  readonly placeholder?: string
}) {
  const [text, setText] = useState('')
  const send = async (): Promise<void> => {
    if (text.trim() === '' || disabled) return
    const sent = text
    setText('')
    await onSend(sent)
  }
  return (
    <>
      {working && (
        <p className="text-sm text-muted-foreground" data-working>
          Working…
        </p>
      )}
      <form
        className="flex items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <textarea
          className="min-h-16 flex-1 resize-y rounded-md border bg-background px-2.5 py-2 text-sm"
          data-field="message"
          aria-label="Message the agent"
          placeholder={disabled ? 'This session is closed.' : (placeholder ?? 'Tell the agent something — it arrives as from you.')}
          disabled={disabled}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <Button type="submit" size="sm" data-action="send" disabled={disabled || text.trim() === ''}>
          Send
        </Button>
      </form>
    </>
  )
}

function SpecPanel({
  authoring,
  sessionId,
  path,
}: {
  readonly authoring: AuthoringClient
  readonly sessionId: string
  readonly path: string
}) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    authoring.artifact(sessionId, path).then(
      (body) => !cancelled && setText(body),
      (error: unknown) => !cancelled && setFailed(refusalText(error)),
    )
    return () => {
      cancelled = true
    }
  }, [authoring, sessionId, path])
  const body: ReactNode =
    failed !== null ? <ErrorNote>{failed}</ErrorNote> : text === null ? <EmptyNote>Loading…</EmptyNote> : <Prose text={text} />
  return (
    <Panel title="Spec" description={<code className="font-mono text-xs">{path}</code>} expandable data-authoring-spec>
      {body}
    </Panel>
  )
}

type NextKind = 'plan' | 'architecture' | 'prototype'

const NEXT: Readonly<
  Record<
    NextKind,
    {
      readonly skill: 'plan-feature' | 'plan-architecture' | 'build-prototype'
      readonly title: string
      readonly start: string
      readonly notes: string
      readonly placeholder: string
      readonly about: ReactNode
    }
  >
> = {
  plan: {
    skill: 'plan-feature',
    title: 'Generate plan',
    start: 'Start plan interview',
    notes: 'Notes for the planner (optional)',
    placeholder: 'Ship behind a flag; keep the migration separate.',
    about: (
      <>
        An agent runs <code className="font-mono">plan-feature</code> on this spec, interviews you on the decisions a plan
        adds, and then answers the plan’s review.
      </>
    ),
  },
  architecture: {
    skill: 'plan-architecture',
    title: 'Plan architecture',
    start: 'Start architecture interview',
    notes: 'Notes for the architect (optional)',
    placeholder: 'Keep it inside the orders app if we can; search may lag.',
    about: (
      <>
        An agent runs <code className="font-mono">plan-architecture</code> on this spec, interviews you on the structural
        decisions — boundaries, data, flows, the options worth weighing — and draws them as diagrams. You then review the
        architecture on its own page, and the plan follows it.
      </>
    ),
  },
  prototype: {
    skill: 'build-prototype',
    title: 'Build prototype',
    start: 'Start prototype interview',
    notes: 'Notes for the prototype (optional)',
    placeholder: 'Phone first; show the empty and error states.',
    about: (
      <>
        An agent runs vinta-prototype-lab’s <code className="font-mono">build-prototype</code> on this spec, asks what the
        spec leaves open, and builds clickable screens. You then click through them in prototype-lab’s viewer and tell
        the agent what to change from its Maestro tab.
      </>
    ),
  },
}

/**
 * What a finished spec leads to: **Generate plan** (§21.3), **Plan
 * architecture** where the project has the skill (§23.1), and, in a project
 * that opted in and is set up for it, **Build prototype** (§22.1). An approved
 * prototype session leads to **Generate plan** and **Plan architecture**, with
 * its prototype as their second input (§22.7). An approved architecture leads
 * to **Generate plan** alone, carrying it (§23.4). Harness and model start
 * from `session`'s, which is also the next session's origin.
 */
function NextFromSpec({
  authoring,
  session,
  spec,
  prototype,
  architecture,
  canArchitect,
  prototyping,
}: {
  readonly authoring: AuthoringClient
  readonly session: AuthoringRecord
  readonly spec: string
  /** The approved prototype folder the plan can take, repo-relative. */
  readonly prototype: string | null
  /** The approved `.architecture.json` the plan can take, repo-relative. */
  readonly architecture: string | null
  /** Whether Plan architecture is on offer. */
  readonly canArchitect: boolean
  /** Null where Build prototype is not on offer. */
  readonly prototyping: AuthoringIndex['prototyping'] | null
}) {
  const [open, setOpen] = useState<NextKind | null>(null)
  const [choice, setChoice] = useState<Choice>({ harness: session.harness, model: session.model, effort: session.effort })
  const [notes, setNotes] = useState('')
  const [withPrototype, setWithPrototype] = useState(true)
  const [withArchitecture, setWithArchitecture] = useState(true)
  const [starting, setStarting] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const enabled = prototyping?.enabled === true
  const canPrototype = enabled && prototyping?.missing === null
  const missing = enabled ? (prototyping?.missing ?? null) : null
  const setupHint = missing === null ? undefined : PROTOTYPE_SETUP[missing]
  const planPrototype = withPrototype ? prototype : null
  const planArchitecture = withArchitecture ? architecture : null

  const start = async (kind: NextKind): Promise<void> => {
    setStarting(true)
    setRefused(null)
    try {
      const next = await authoring.create({
        skill: NEXT[kind].skill,
        harness: choice.harness,
        model: choice.model.trim(),
        effort: choice.effort,
        prompt: notes,
        spec,
        ...(kind !== 'prototype' && planPrototype !== null ? { prototype: planPrototype } : {}),
        ...(kind === 'plan' && planArchitecture !== null ? { architecture: planArchitecture } : {}),
        origin: session.id,
      })
      location.hash = `#/authoring/${encodeURIComponent(next.id)}`
    } catch (error) {
      setRefused(refusalText(error))
      setStarting(false)
    }
  }

  if (open === null) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button data-action="generate-plan" onClick={() => setOpen('plan')}>
            Generate plan
          </Button>
          {canArchitect && (
            <Button variant="outline" data-action="plan-architecture" onClick={() => setOpen('architecture')}>
              Plan architecture
            </Button>
          )}
          {canPrototype && (
            <Button variant="outline" data-action="build-prototype" onClick={() => setOpen('prototype')}>
              Build prototype
            </Button>
          )}
        </div>
        {setupHint !== undefined && (
          <p className="text-sm text-muted-foreground" data-authoring="prototype-setup">
            To prototype this spec before planning it: {setupHint}
          </p>
        )}
      </div>
    )
  }
  const next = NEXT[open]
  return (
    <Panel title={next.title} data-authoring-generate={open}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (choiceReady(choice) && !starting) void start(open)
        }}
      >
        <p className="text-sm text-muted-foreground">{next.about}</p>
        {open === 'plan' && architecture !== null && (
          <Field orientation="horizontal">
            <Checkbox
              id="next-plan-architecture"
              data-field="architecture"
              checked={withArchitecture}
              onCheckedChange={(next) => setWithArchitecture(next === true)}
            />
            <FieldLabel htmlFor="next-plan-architecture" className="font-normal">
              Follow the approved architecture: <code className="font-mono">{architecture}</code>
            </FieldLabel>
          </Field>
        )}
        {open !== 'prototype' && prototype !== null && (
          <Field orientation="horizontal">
            <Checkbox
              id="next-plan-prototype"
              data-field="prototype"
              checked={withPrototype}
              onCheckedChange={(next) => setWithPrototype(next === true)}
            />
            <FieldLabel htmlFor="next-plan-prototype" className="font-normal">
              {open === 'plan' ? 'Build the UI the approved prototype shows' : 'Design for the approved prototype'}:{' '}
              <code className="font-mono">{prototype}</code>
            </FieldLabel>
          </Field>
        )}
        <AgentChoiceFields choice={choice} onChange={setChoice} idPrefix={`next-${open}`} />
        <Field>
          <FieldLabel htmlFor={`next-${open}-notes`}>{next.notes}</FieldLabel>
          <Textarea
            id={`next-${open}-notes`}
            data-field="notes"
            className="min-h-20"
            placeholder={next.placeholder}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </Field>
        {refused !== null && <ErrorNote>{refused}</ErrorNote>}
        <div className="flex gap-2">
          <Button
            type="submit"
            data-action={open === 'plan' ? 'start-plan' : open === 'architecture' ? 'start-architecture' : 'start-prototype'}
            disabled={!choiceReady(choice) || starting}
          >
            {starting ? 'Starting…' : next.start}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setOpen(null)}>
            Cancel
          </Button>
        </div>
      </form>
    </Panel>
  )
}

/**
 * §22.3–22.5: a prototype session in feedback. The viewer is where the person
 * talks to the agent; this panel opens it, shows the same conversation, and
 * approves the prototype.
 */
function PrototypePanel({
  authoring,
  session,
  view,
  busy,
  act,
}: {
  readonly authoring: AuthoringClient
  readonly session: AuthoringRecord
  readonly view: PrototypeView
  readonly busy: boolean
  readonly act: (work: () => Promise<unknown>) => Promise<void>
}) {
  const theme = useThemePreference()
  const closed = FINAL.has(session.status)
  const approved = view.approved_at !== null
  const note = closed
    ? approved
      ? `Approved ${when(view.approved_at ?? '')}.`
      : 'This session is closed.'
    : approved
      ? 'Approved. The agent is marking the prototype agreed.'
      : view.server === null
        ? 'The prototype server is not running. Start it to open the prototype.'
        : 'Click through the prototype and talk to the agent from its Maestro tab: pick a screen, an element or a comment, and the message carries it. A message sent here joins the same conversation.'
  return (
    <Panel title="Prototype" description={<code className="font-mono text-xs">{view.prototype}</code>} data-authoring-prototype>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          {view.server !== null ? (
            <Button asChild>
              <a href={withViewerTheme(view.server.entry, theme)} target="_blank" rel="noreferrer" data-action="open-prototype">
                Open prototype
              </a>
            </Button>
          ) : (
            !closed && (
              <Button
                data-action="start-prototype-server"
                disabled={busy}
                onClick={() => void act(() => authoring.startPrototypeServer(session.id))}
              >
                Start prototype server
              </Button>
            )
          )}
          {!closed && !approved && (
            <Button
              variant="outline"
              data-action="approve-prototype"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Approve this prototype? The agent marks it agreed and the session ends.')) {
                  void act(() => authoring.approvePrototype(session.id))
                }
              }}
            >
              Approve prototype
            </Button>
          )}
          {view.queued > 0 && (
            <span className="text-sm text-muted-foreground" data-field="queued">
              {view.queued} message{view.queued === 1 ? '' : 's'} waiting for the agent
            </span>
          )}
        </div>
        <p className="text-sm text-muted-foreground">{note}</p>
        <PrototypeChat view={view} />
      </div>
    </Panel>
  )
}

const describeReference = (reference: PrototypeReference): string => {
  switch (reference.type) {
    case 'screen':
      return reference.variant === 'default' ? reference.screen : `${reference.screen} · ${reference.variant}`
    case 'component':
      return reference.anchor === reference.selector ? `#${reference.selector}` : reference.selector
    case 'comment':
      return `comment ${reference.id}`
    case 'frame':
      return reference.width === null || reference.height === null
        ? reference.viewport
        : `${reference.viewport} ${reference.width}×${reference.height}`
  }
}

/**
 * A viewer address with the operator's theme in its query string (§22.3). The
 * viewer runs on its own origin and cannot read this page's stored theme, so
 * it is told: prototype-lab 0.6.2 draws its chrome by `?theme=`, and an older
 * viewer ignores it. The `#/p/…` route stays as it was.
 */
export function withViewerTheme(href: string, theme: ThemePreference): string {
  const url = new URL(href)
  url.searchParams.set('theme', theme)
  return url.href
}

/**
 * The agent's `prototype:` links (§22.4) drive the viewer from its Maestro tab.
 * Here they become links into the running viewer, at the screen and component
 * they name, or plain emphasis when no server runs or they name a comment.
 */
export function withViewerLinks(
  text: string,
  view: Pick<PrototypeView, 'server' | 'slug'>,
  theme?: ThemePreference,
): string {
  return text.replace(/\[([^\]]+)\]\(prototype:([^)\s]*)\)/g, (_match, label: string, target: string) => {
    const params = new URLSearchParams(target.replace(/^\/*\??/, ''))
    const screen = params.get('screen')
    if (view.server === null || view.slug === null || screen === null || screen === '') return `**${label}**`
    const variant = params.get('variant')
    const component = params.get('component')
    // A grouped prototype's slug is a path, and its slashes stay slashes in the viewer's route.
    const path = [...view.slug.split('/'), screen, ...(variant === null || variant === '' || variant === 'default' ? [] : [variant])]
      .map(encodeURIComponent)
      .join('/')
    const query = component === null || component === '' ? '' : `?component=${encodeURIComponent(component)}`
    const base = theme === undefined ? `${view.server.url}/` : withViewerTheme(`${view.server.url}/`, theme)
    return `[${label}](${base}#/p/${path}${query})`
  })
}

function PrototypeChat({ view }: { readonly view: PrototypeView }) {
  const theme = useThemePreference()
  const { chat } = view
  if (chat.length === 0) return <EmptyNote>No messages yet.</EmptyNote>
  return (
    <ol className="flex flex-col gap-3" data-field="prototype-chat">
      {chat.map((entry) => (
        <li
          key={entry.id}
          data-from={entry.from}
          className={entry.from === 'agent' ? 'rounded-md border p-3' : 'rounded-md bg-muted p-3'}
        >
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {entry.from === 'agent' ? 'Agent' : 'You'} · {when(entry.at)}
          </div>
          {entry.from === 'agent' ? (
            <Prose text={withViewerLinks(entry.text, view, theme)} />
          ) : (
            <p className="whitespace-pre-wrap text-sm">{entry.text}</p>
          )}
          {entry.references.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {entry.references.map((reference) => (
                <span
                  key={`${reference.type}:${describeReference(reference)}`}
                  className="rounded-full border px-2 py-0.5 font-mono text-xs"
                  data-reference={reference.type}
                >
                  {describeReference(reference)}
                </span>
              ))}
            </div>
          )}
        </li>
      ))}
    </ol>
  )
}
