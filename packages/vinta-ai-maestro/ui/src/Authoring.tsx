/**
 * §21's New feature page: start a hosted `create-spec` session, answer its
 * interview here, and read the spec it writes.
 *
 * `#/authoring` holds the feature prompt, the harness, model and effort the
 * session runs on, and every session so far. `#/authoring/<id>` holds one
 * session: its rounds inline (§20's own form, pointed at the session's mount),
 * its transcript with a box to talk to the agent, Stop / Retry / Discard, the
 * files a turn wrote outside its scope, and the spec once it is done.
 *
 * Nothing here writes a spec, a plan or a round. The page carries the person's
 * words to the session and shows what the agent left; maestro checks it
 * (`src/authoring/claims.ts`).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderTitle,
} from 'vinta-design-system/layout'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import { Field, FieldDescription, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { Textarea } from 'vinta-design-system/ui/textarea'
import type {
  AuthoringDetail,
  AuthoringIndex,
  AuthoringRecord,
  AuthoringStatus,
} from '../../src/authoring/wire.ts'
import { EFFORT_LEVELS, HARNESS_IDS, type Effort } from '../../src/types.ts'
import { AuthoringRefused, type AuthoringClient } from './authoring-client.ts'
import { Chip } from './Chip.tsx'
import { HostedInterview } from './Interview.tsx'
import { Prose } from './Markdown.tsx'
import { EmptyNote, ErrorNote, Panel } from './Panel.tsx'
import type { Tone } from './status.ts'
import { Transcript } from './Transcript.tsx'

type Harness = (typeof HARNESS_IDS)[number]

/** The last harness, model and effort, per browser (§21.1). A convenience, never state. */
const CHOICE_KEY = 'vinta-ai-maestro.authoring.choice'

const MODEL_PLACEHOLDER: Readonly<Record<Harness, string>> = {
  'claude-code': 'claude-opus-5-5',
  codex: 'gpt-6.1-terra',
  opencode: 'provider/model',
}

const STATUS: Readonly<Record<AuthoringStatus, { readonly tone: Tone; readonly label: string }>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'Working' },
  awaiting_answers: { tone: 'attention', label: 'Your answers' },
  awaiting_review: { tone: 'attention', label: 'In review' },
  interrupted: { tone: 'wait', label: 'Interrupted' },
  stalled: { tone: 'attention', label: 'Needs you' },
  done: { tone: 'ok', label: 'Done' },
  failed: { tone: 'error', label: 'Failed' },
  cancelled: { tone: 'idle', label: 'Discarded' },
}

const LIVE: ReadonlySet<AuthoringStatus> = new Set(['starting', 'working'])
const FINAL: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

/** What a stall's fixed reasons mean, for a person. Anything else is the agent's own line. */
const REASONS: Readonly<Record<string, string>> = {
  no_status_block: 'The agent ended two turns in a row without a status block.',
  question_tool: 'The agent asked a question in its terminal, which nobody reads, instead of in a round.',
  review_unsupported: 'The agent claimed a review this session does not have.',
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
  skill_missing: 'This project has no create-spec skill under ai-tools/skills/.',
  session_closed: 'This session is closed.',
  not_waiting: 'There is nothing to retry: the session is not stalled or interrupted.',
  invalid_request: 'The daemon refused the request as malformed.',
  coordinator_forbidden: 'Only the operator can start or steer authoring sessions.',
}

const refusalText = (error: unknown): string =>
  error instanceof AuthoringRefused ? (REFUSALS[error.code] ?? `The daemon refused it (${error.code}).`) : 'The daemon could not be reached.'

interface Choice {
  readonly harness: Harness
  readonly model: string
  readonly effort: Effort | null
}

function rememberedChoice(): Choice {
  const fallback: Choice = { harness: 'claude-code', model: '', effort: null }
  try {
    const raw = localStorage.getItem(CHOICE_KEY)
    if (raw === null) return fallback
    const parsed = JSON.parse(raw) as Partial<Choice>
    return {
      harness: (HARNESS_IDS as readonly string[]).includes(parsed.harness ?? '') ? (parsed.harness as Harness) : 'claude-code',
      model: typeof parsed.model === 'string' ? parsed.model : '',
      effort: (EFFORT_LEVELS as readonly string[]).includes(parsed.effort ?? '') ? (parsed.effort as Effort) : null,
    }
  } catch {
    return fallback
  }
}

function remember(choice: Choice): void {
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify(choice))
  } catch {
    // Private windows and blocked storage: the form simply starts blank next time.
  }
}

function StatusChip({ status }: { readonly status: AuthoringStatus }) {
  const { tone, label } = STATUS[status]
  return (
    <span data-session-status={status}>
      <Chip tone={tone}>{label}</Chip>
    </span>
  )
}

const titleOf = (session: AuthoringRecord): string => {
  const line = session.prompt.split('\n').find((text) => text.trim() !== '')?.trim()
  if (line === undefined) return session.skill === 'create-spec' ? 'Spec session' : 'Plan session'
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

  const missing = index !== null && !index.skills['create-spec']
  const ready = prompt.trim() !== '' && choice.model.trim() !== '' && !starting && !missing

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

      {missing && (
        <Alert data-authoring="skill-missing">
          <AlertTitle>This project has no create-spec skill</AlertTitle>
          <AlertDescription>
            Maestro runs the project’s own skill rather than improvising one. Install it first:{' '}
            <code className="font-mono">{index.bootstrap}</code>.
          </AlertDescription>
        </Alert>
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
          <div className="grid gap-4 sm:grid-cols-3">
            <Field>
              <FieldLabel htmlFor="authoring-harness">Harness</FieldLabel>
              <NativeSelect
                id="authoring-harness"
                data-field="harness"
                value={choice.harness}
                onChange={(event) => setChoice({ ...choice, harness: event.target.value as Harness })}
              >
                {HARNESS_IDS.map((id) => (
                  <NativeSelectOption key={id} value={id}>
                    {id}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor="authoring-model">Model</FieldLabel>
              <Input
                id="authoring-model"
                data-field="model"
                placeholder={MODEL_PLACEHOLDER[choice.harness]}
                value={choice.model}
                onChange={(event) => setChoice({ ...choice, model: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="authoring-effort">Effort</FieldLabel>
              <NativeSelect
                id="authoring-effort"
                data-field="effort"
                value={choice.effort ?? ''}
                onChange={(event) =>
                  setChoice({ ...choice, effort: event.target.value === '' ? null : (event.target.value as Effort) })
                }
              >
                <NativeSelectOption value="">Harness default</NativeSelectOption>
                {EFFORT_LEVELS.map((level) => (
                  <NativeSelectOption key={level} value={level}>
                    {level}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
          </div>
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
  const interview = useMemo(() => authoring.interview(sessionId), [authoring, sessionId])

  const load = useCallback(async () => {
    try {
      setDetail(await authoring.detail(sessionId))
      setFailed(null)
    } catch (error) {
      setFailed(error instanceof AuthoringRefused && error.code === 'unknown_session' ? 'unknown' : refusalText(error))
    }
  }, [authoring, sessionId])

  const status = detail?.session.status
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), status !== undefined && LIVE.has(status) ? 1_500 : 4_000)
    return () => clearInterval(timer)
  }, [load, status])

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
  const spec = session.status === 'done' ? session.artifacts.find((path) => path.endsWith('.md')) : undefined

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

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
        <div className="flex min-w-0 flex-col gap-5">
          {spec !== undefined && <SpecPanel authoring={authoring} sessionId={session.id} path={spec} />}
          <Panel title="Interview" data-authoring-interview>
            <HostedInterview client={interview} />
          </Panel>
        </div>
        <Transcript
          entries={transcript}
          title="Agent"
          className="min-w-0"
          data-authoring-transcript
          empty={live ? null : 'Nothing said yet.'}
          composer={<Composer disabled={closed} onSend={(text) => act(() => authoring.message(session.id, text))} working={live} />}
        />
      </div>
    </section>
  )
}

function Composer({
  disabled,
  working,
  onSend,
}: {
  readonly disabled: boolean
  readonly working: boolean
  readonly onSend: (text: string) => Promise<void>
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
          placeholder={disabled ? 'This session is closed.' : 'Tell the agent something — it arrives as from you.'}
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
