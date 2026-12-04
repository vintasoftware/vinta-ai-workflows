/**
 * §24: share a stage's files through git for teammates to review.
 *
 * Four steps, each its own click and each with its state on the page: create
 * the branch, commit the stage's files to it, push it, open the pull request.
 * The daemon does the git work without touching the person's checkout, and
 * never pushes or opens a PR on its own.
 *
 * The same panel sits on the session page and on the plan's and the
 * architecture's review pages, which is where those stages are read.
 */
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { Field, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import type { ShareView } from '../../src/authoring/share-wire.ts'
import { AuthoringRefused, type AuthoringClient } from './authoring-client.ts'
import { Chip, TONE_DOT } from './Chip.tsx'
import { ErrorNote, Hint, Panel } from './Panel.tsx'
import type { Tone } from './status.ts'

const REFUSALS: Readonly<Record<string, string>> = {
  nothing_to_share: 'This stage has no files to share yet.',
  not_a_repo: 'The project is not a git repository.',
  already_branched: 'This stage already has its branch.',
  invalid_branch: 'That is not a valid branch name.',
  branch_exists: 'A branch with that name already exists. Pick another name.',
  base_missing: 'The base branch was not found, locally or on the remote.',
  branch_failed: 'Git could not create the branch.',
  no_branch: 'Create the branch first.',
  branch_missing: 'The branch was deleted outside maestro.',
  nothing_to_commit: 'The branch already holds the stage’s files as they are on disk.',
  paths_ignored: 'Some of the stage’s files are ignored by .gitignore, so they cannot be committed.',
  git_identity_missing: 'Git does not know who you are. Set user.name and user.email (git config --global), then commit again.',
  branch_moved: 'The branch moved while committing. Refresh and commit again.',
  commit_failed: 'Git could not make the commit.',
  no_remote: 'The repository has no remote to push to.',
  push_rejected: 'The remote refused the push because its branch has commits this one does not. Maestro never force-pushes.',
  push_failed: 'The push failed.',
  not_pushed: 'Push the branch first.',
  base_not_pushed: 'Push the branch this one is stacked on first.',
  gh_missing: 'The GitHub CLI (gh) is not installed or not on PATH.',
  pr_failed: 'gh could not open the pull request.',
}

const refusalText = (code: string): string => REFUSALS[code] ?? `The daemon refused it (${code}).`

const STAGE_NOUN: Readonly<Record<ShareView['stage'], string>> = {
  spec: 'spec',
  prototype: 'prototype',
  architecture: 'architecture',
  plan: 'plan',
}

function progress(view: ShareView): { readonly tone: Tone; readonly label: string } {
  const share = view.share
  if (share === null) return { tone: 'idle', label: 'Not shared' }
  if (share.pr !== null) return { tone: 'ok', label: share.pr.draft ? 'Draft PR open' : 'PR open' }
  if (share.pushed) return { tone: 'active', label: 'Pushed' }
  if (share.commits > 0) return { tone: 'active', label: 'Committed' }
  return { tone: 'wait', label: 'Branch created' }
}

type StepState = 'done' | 'current' | 'todo'

function Step({
  name,
  state,
  title,
  children,
}: {
  readonly name: string
  readonly state: StepState
  readonly title: string
  readonly children: ReactNode
}) {
  return (
    <li className="flex gap-3" data-share-step={name} data-state={state}>
      <span
        aria-hidden="true"
        className={
          state === 'done'
            ? `mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] text-white ${TONE_DOT.ok}`
            : state === 'current'
              ? 'mt-0.5 size-5 shrink-0 rounded-full border-2 border-primary'
              : 'mt-0.5 size-5 shrink-0 rounded-full border border-border'
        }
      >
        {state === 'done' ? '✓' : ''}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="text-sm font-medium">{title}</span>
        {children}
      </div>
    </li>
  )
}

export function SharePanel({
  authoring,
  sessionId,
  refreshKey,
}: {
  readonly authoring: AuthoringClient
  readonly sessionId: string
  /** Changes when the stage's files may have moved, e.g. the session's `updated_at`. */
  readonly refreshKey?: string
}) {
  const [view, setView] = useState<ShareView | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [branch, setBranch] = useState<string | null>(null)
  const [base, setBase] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [title, setTitle] = useState<string | null>(null)
  const [draft, setDraft] = useState(true)

  const load = useCallback(async () => {
    try {
      setView(await authoring.share(sessionId))
    } catch {
      setView(null)
    }
  }, [authoring, sessionId])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  if (view === null || view.paths.length === 0) return null

  const act = async (work: () => Promise<ShareView>): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      setView(await work())
    } catch (error) {
      setNotice(error instanceof AuthoringRefused ? refusalText(error.code) : 'The daemon could not be reached.')
      await load()
    } finally {
      setBusy(false)
    }
  }

  const share = view.share
  const noun = STAGE_NOUN[view.stage]
  const shown = progress(view)
  const branchValue = branch ?? view.suggested.branch
  const baseValue = base ?? view.suggested.base
  const messageValue = message ?? view.suggested.message
  const titleValue = title ?? view.suggested.title
  const committed = share !== null && share.commits > 0
  const stacked = view.parent !== null && baseValue === view.parent.branch

  const stepState = (done: boolean, ready: boolean): StepState => (done ? 'done' : ready ? 'current' : 'todo')

  return (
    <Panel
      title={
        <span className="inline-flex items-center gap-2">
          Share for review <Chip tone={shown.tone}>{shown.label}</Chip>
        </span>
      }
      description={`Commit this ${noun} to a branch of its own and open a pull request, so teammates can review it before anything is built. Your checkout, its branch and any uncommitted work stay as they are.`}
      action={
        <Button variant="ghost" size="sm" data-action="share-refresh" disabled={busy} onClick={() => void load()}>
          Refresh
        </Button>
      }
      data-share={view.stage}
    >
      <div className="@container flex flex-col gap-4">
        <details className="text-sm" data-share="files">
          <summary className="cursor-pointer text-muted-foreground">
            {view.paths.length} {view.paths.length === 1 ? 'path' : 'paths'} in the commit
          </summary>
          <ul className="mt-1 list-disc pl-5 font-mono text-xs">
            {view.paths.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </details>

        {!view.repo && <ErrorNote>{refusalText('not_a_repo')}</ErrorNote>}
        {notice !== null && <ErrorNote data-share="notice">{notice}</ErrorNote>}
        {view.last_error !== null && view.last_error.detail !== '' && (
          <Alert variant="destructive" data-share="last-error">
            <AlertTitle>{refusalText(view.last_error.code)}</AlertTitle>
            <AlertDescription>
              <pre className="mt-1 whitespace-pre-wrap font-mono text-xs">{view.last_error.detail}</pre>
            </AlertDescription>
          </Alert>
        )}

        <ol className="flex flex-col gap-4">
          <Step name="branch" state={stepState(share !== null, view.repo)} title="1. Create the branch">
            {share === null ? (
              <>
                <div className="grid gap-2 @md:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor={`share-branch-${sessionId}`}>Branch</FieldLabel>
                    <Input
                      id={`share-branch-${sessionId}`}
                      data-field="share-branch"
                      value={branchValue}
                      onChange={(event) => setBranch(event.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`share-base-${sessionId}`}>Based on</FieldLabel>
                    <Input
                      id={`share-base-${sessionId}`}
                      data-field="share-base"
                      value={baseValue}
                      onChange={(event) => setBase(event.target.value)}
                    />
                  </Field>
                </div>
                <Hint data-share="stack">
                  {stacked && view.parent !== null
                    ? `Stacked on the ${STAGE_NOUN[view.parent.stage]}’s branch, so its pull request shows only this ${noun}.`
                    : view.stage === 'spec'
                      ? 'The first stage starts from the base branch. Later stages stack on it.'
                      : 'No earlier stage of this feature is shared, so this branch starts from the base branch.'}
                </Hint>
                <div>
                  <Button
                    size="sm"
                    data-action="share-create-branch"
                    disabled={busy || !view.repo || branchValue.trim() === '' || baseValue.trim() === ''}
                    onClick={() => void act(() => authoring.shareBranch(sessionId, { branch: branchValue.trim(), base: baseValue.trim() }))}
                  >
                    Create branch
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground" data-field="share-branch-status">
                <code className="font-mono">{share.branch}</code> from <code className="font-mono">{share.base}</code>
                {share.tip === null ? ' · deleted outside maestro' : ` · ${share.tip.slice(0, 8)}`}
              </p>
            )}
          </Step>

          <Step name="commit" state={stepState(committed && !(share?.pending ?? false), share !== null)} title="2. Commit the files">
            {share !== null && (share.pending || share.commits === 0) && (
              <Field>
                <FieldLabel htmlFor={`share-message-${sessionId}`}>Commit message</FieldLabel>
                <Input
                  id={`share-message-${sessionId}`}
                  data-field="share-message"
                  value={messageValue}
                  onChange={(event) => setMessage(event.target.value)}
                />
              </Field>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {share !== null && (share.pending || share.commits === 0) && (
                <Button
                  size="sm"
                  data-action="share-commit"
                  disabled={busy || messageValue.trim() === '' || share.tip === null}
                  onClick={() => void act(() => authoring.shareCommit(sessionId, { message: messageValue.trim() }))}
                >
                  Commit
                </Button>
              )}
              {share !== null && (
                <span className="text-sm text-muted-foreground" data-field="share-commit-status">
                  {share.commits === 0
                    ? 'Nothing committed yet.'
                    : `${share.commits} ${share.commits === 1 ? 'commit' : 'commits'}${share.pending ? ' · the files changed since the last one' : ' · up to date'}`}
                </span>
              )}
            </div>
          </Step>

          <Step name="push" state={stepState(share?.pushed ?? false, committed)} title="3. Push">
            {share !== null && view.remote === null ? (
              <Hint data-share="no-remote">
                The repository has no remote. Add one (<code className="font-mono">git remote add origin &lt;url&gt;</code>), then
                push.
              </Hint>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                {share !== null && committed && !share.pushed && (
                  <Button size="sm" data-action="share-push" disabled={busy} onClick={() => void act(() => authoring.sharePush(sessionId))}>
                    Push to {view.remote}
                  </Button>
                )}
                {share !== null && committed && (
                  <span className="text-sm text-muted-foreground" data-field="share-push-status">
                    {share.pushed ? `Pushed to ${view.remote ?? 'the remote'}.` : 'Not pushed yet.'}
                  </span>
                )}
              </div>
            )}
          </Step>

          <Step name="pull-request" state={stepState(share?.pr != null, share?.pushed ?? false)} title="4. Open the pull request">
            {share?.pr != null ? (
              <p className="text-sm">
                <a className="underline" href={share.pr.url} target="_blank" rel="noreferrer" data-field="share-pr-url">
                  {share.pr.number === null ? share.pr.url : `Pull request #${share.pr.number}`}
                </a>
                {share.pr.draft ? ' (draft)' : ''} into <code className="font-mono">{share.base}</code>
              </p>
            ) : (
              share !== null &&
              share.pushed && (
                <>
                  {!view.gh && (
                    <Alert data-share="gh-missing">
                      <AlertTitle>{refusalText('gh_missing')}</AlertTitle>
                      <AlertDescription>
                        <p>{view.install}</p>
                        {share.compare !== null && (
                          <p className="mt-1">
                            Or open it by hand:{' '}
                            <a className="underline" href={share.compare} target="_blank" rel="noreferrer" data-action="share-compare">
                              compare {share.branch}
                            </a>
                            .
                          </p>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}
                  <Field>
                    <FieldLabel htmlFor={`share-title-${sessionId}`}>Title</FieldLabel>
                    <Input
                      id={`share-title-${sessionId}`}
                      data-field="share-title"
                      value={titleValue}
                      onChange={(event) => setTitle(event.target.value)}
                    />
                  </Field>
                  <Field orientation="horizontal">
                    <Checkbox
                      id={`share-draft-${sessionId}`}
                      data-field="share-draft"
                      checked={draft}
                      onCheckedChange={(next) => setDraft(next === true)}
                    />
                    <FieldLabel htmlFor={`share-draft-${sessionId}`} className="font-normal">
                      Open as a draft
                    </FieldLabel>
                  </Field>
                  <div>
                    <Button
                      size="sm"
                      data-action="share-open-pr"
                      disabled={busy || titleValue.trim() === ''}
                      onClick={() => void act(() => authoring.sharePullRequest(sessionId, { title: titleValue.trim(), draft }))}
                    >
                      Open pull request
                    </Button>
                  </div>
                </>
              )
            )}
          </Step>
        </ol>
      </div>
    </Panel>
  )
}

/**
 * The panel on a plan's or an architecture's review page, for the authoring
 * session that wrote it. A document written in a terminal has no session, and
 * no panel: its files are committed the way the person commits anything else.
 */
export function ReviewSharePanel({
  authoring,
  kind,
  id,
}: {
  readonly authoring?: AuthoringClient
  readonly kind: 'plan' | 'architecture'
  readonly id: string
}) {
  const [session, setSession] = useState<string | null>(null)
  useEffect(() => {
    if (authoring === undefined) return
    let cancelled = false
    const name = kind === 'plan' ? `${id}.workflow.json` : `${id}.architecture.json`
    authoring.index().then(
      (index) => {
        const found = index.sessions
          .filter((other) => other.review !== null && (other.review === name || other.review.endsWith(`/${name}`)))
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]
        if (!cancelled) setSession(found?.id ?? null)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [authoring, kind, id])
  if (authoring === undefined || session === null) return null
  return <SharePanel authoring={authoring} sessionId={session} />
}
