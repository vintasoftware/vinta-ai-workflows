/**
 * One project: its state, the actions that go with it, and the project check
 * (`doctor --project --json`). The check runs when the details open and on
 * Check again; it reads and never writes. A remote project has no check here
 * (it runs on its own machine) and connects from a pasted address instead of
 * opening.
 */
import { Check, CircleAlert, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'

import { Page } from '../App.tsx'
import type { Bridge, CheckStatus, ProjectReport, ProjectView } from '../bridge.ts'
import { KIND, STATE } from '../text.ts'
import { AddressForm } from './RemoteForm.tsx'

type CheckState = { at: 'running' } | { at: 'done'; report: ProjectReport } | { at: 'failed'; message: string }

export function ProjectDetails({
  project,
  bridge,
  onOpen,
  onConnect,
  onShow,
  onBrowser,
  onClose,
  onRemove,
}: {
  project: ProjectView
  bridge: Bridge
  onOpen: () => void
  onConnect: (address: string) => Promise<void>
  onShow: () => void
  onBrowser: () => void
  onClose: () => void
  onRemove: () => void
}) {
  const [check, setCheck] = useState<CheckState>({ at: 'running' })
  const [confirmRemove, setConfirmRemove] = useState(false)
  /** Set while the person reads why closing may stop runs (a WSL project's, desktop plan §3.7). */
  const [closeWarning, setCloseWarning] = useState<string | null>(null)

  const askToClose = () => {
    bridge.closeWarning(project.id).then(
      (warning) => (warning === null ? onClose() : setCloseWarning(warning)),
      // The warning is advice; failing to work it out never keeps a project open.
      () => onClose(),
    )
  }

  const remote = project.kind === 'remote'
  const runCheck = useCallback(() => {
    if (remote) return
    setCheck({ at: 'running' })
    bridge.checkProject(project.id).then(
      (report) => setCheck({ at: 'done', report }),
      (thrown: unknown) => setCheck({ at: 'failed', message: typeof thrown === 'string' ? thrown : 'The check did not run' }),
    )
  }, [bridge, project.id, remote])
  useEffect(runCheck, [runCheck])

  const report = check.at === 'done' ? check.report : null
  // A project that only needs setup opens, so its page can run the hosted bootstrap (maestro SPEC §21.6).
  const blocked = report !== null && !report.ok && !report.needsSetup

  return (
    <Page
      title={project.name}
      lead={<span className="font-mono text-xs">{project.path}</span>}
      actions={
        <>
          {KIND[project.kind] !== null && <Badge variant="outline">{KIND[project.kind]}</Badge>}
          <Badge variant={STATE[project.state].tone}>{STATE[project.state].label}</Badge>
          {project.state === 'ready' && (
            <Button data-action="go-to-project" onClick={onShow}>
              Go to project
            </Button>
          )}
          {project.state === 'ready' && (
            <Button variant="outline" data-action="open-in-browser" onClick={onBrowser}>
              Open in browser
            </Button>
          )}
          {!remote && (project.state === 'closed' || project.state === 'failed') && (
            <Button data-action="open-project" onClick={onOpen} disabled={blocked}>
              {project.state === 'failed' ? 'Restart' : 'Open'}
            </Button>
          )}
          {(project.state === 'ready' || project.state === 'starting') && (
            <Button variant="outline" data-action="close-project" onClick={askToClose}>
              Close project
            </Button>
          )}
        </>
      }
    >
      {closeWarning !== null && project.state === 'ready' && (
        <Alert data-warning="wsl-idle">
          <TriangleAlert />
          <AlertTitle>Runs are still going</AlertTitle>
          <AlertDescription>
            <p>{closeWarning}</p>
            <div className="mt-2 flex gap-2">
              <Button
                variant="outline"
                size="sm"
                data-action="close-anyway"
                onClick={() => {
                  setCloseWarning(null)
                  onClose()
                }}
              >
                Close anyway
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setCloseWarning(null)}>
                Keep it open
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      {remote && project.state !== 'ready' && (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">Connect</h2>
          <Card className="gap-3 px-4 py-3 shadow-none">
            <p className="text-sm text-muted-foreground">
              Maestro keeps a remote project's token only while it runs. With the SSH tunnel up, paste the address its ui printed.
            </p>
            <AddressForm submit="Connect" onSubmit={onConnect} />
          </Card>
        </section>
      )}
      {project.state === 'failed' && project.message !== null && (
        <Alert variant="destructive">
          <AlertTitle>maestro stopped</AlertTitle>
          <AlertDescription>
            <pre className="font-mono text-xs whitespace-pre-wrap">{project.message}</pre>
            <p>Its runs keep going and notify on their own until it is back.</p>
          </AlertDescription>
        </Alert>
      )}
      {project.state === 'served_elsewhere' && (
        <Alert>
          <TriangleAlert />
          <AlertTitle>This project is open in a terminal</AlertTitle>
          <AlertDescription>
            <p>A project has one maestro at a time, and another one is serving it. Stop that one, then open the project here.</p>
            {project.message !== null && <pre className="font-mono text-xs whitespace-pre-wrap">{project.message}</pre>}
          </AlertDescription>
        </Alert>
      )}

      {!remote && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Project check</h2>
            <Button variant="ghost" size="sm" onClick={runCheck} disabled={check.at === 'running'}>
              Check again
            </Button>
          </div>
          {check.at === 'running' && (
            <Card className="flex-row items-center gap-3 px-4 py-3 shadow-none" aria-busy="true">
              <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
              <span className="text-sm text-muted-foreground">Checking the project…</span>
            </Card>
          )}
          {check.at === 'failed' && (
            <Alert variant="destructive">
              <AlertTitle>The check did not run</AlertTitle>
              <AlertDescription>{check.message}</AlertDescription>
            </Alert>
          )}
          {report !== null && (
            <>
              {report.needsSetup && (
                <Alert>
                  <AlertTitle>This project is not set up yet</AlertTitle>
                  <AlertDescription>
                    It needs its config and skills before maestro can run plans. Open it and choose Set up this project on its
                    New feature page. The page shows the bootstrap skills it would copy into the project and installs them once
                    you confirm, then an agent interviews you there and writes the rest.
                  </AlertDescription>
                </Alert>
              )}
              <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" aria-label="Project check">
                {report.checks.map((line) => (
                  <div key={line.id} className="flex items-start gap-3 px-4 py-2.5">
                    <span className="mt-0.5">
                      <StatusIcon status={line.status} />
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm">{line.label}</span>
                      {line.remedy !== undefined && <code className="font-mono text-xs text-muted-foreground select-text">{line.remedy}</code>}
                    </div>
                  </div>
                ))}
              </Card>
              <p className="text-xs text-muted-foreground">Checked by maestro {report.maestroVersion}.</p>
            </>
          )}
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Remove from Maestro</h2>
        <Card className="gap-3 px-4 py-3 shadow-none">
          <p className="text-sm text-muted-foreground">
            {remote
              ? 'Takes the project off this list and disconnects. The ui on the other machine keeps running.'
              : 'Takes the project off this list and closes it. Nothing in its folder changes, and its runs keep going.'}
          </p>
          {confirmRemove ? (
            <div className="flex gap-2">
              <Button variant="destructive" size="sm" onClick={onRemove}>
                Remove {project.name}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button variant="outline" size="sm" className="w-fit" onClick={() => setConfirmRemove(true)}>
              Remove project
            </Button>
          )}
        </Card>
      </section>
    </Page>
  )
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === 'pass') return <Check className="size-4 shrink-0 text-tone-ok-foreground" aria-label="Passed" />
  if (status === 'warn') return <TriangleAlert className="size-4 shrink-0 text-tone-attention-foreground" aria-label="Needs a look" />
  return <CircleAlert className="size-4 shrink-0 text-tone-error-foreground" aria-label="Failed" />
}
