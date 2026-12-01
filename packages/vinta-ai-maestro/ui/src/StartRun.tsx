/**
 * **Start run**, for the plan review page and the editor (§10).
 *
 * The `ui` launches the run as a background job with the flags it was started
 * with (§4), exactly as `vinta-ai-maestro run` would, and answers once the job
 * reports the run under way; the page then moves to that run's monitor. The
 * button asks once before it does, because a run is hours of agents working
 * and one stray click beside Approve or Save should not start one.
 *
 * **The wait is the lanes being built**, and the button says so with the
 * seconds it has waited. The job checks the environment, cuts the plan branch
 * and provisions a worktree per lane before the run exists for the monitor to
 * show, and a refusal there (`environment`, `provision`) is only reported to a
 * request still waiting for it. A bare "Starting the run…" for fifteen seconds
 * read as a page that had stopped.
 */
import { PlayIcon } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { Button } from 'vinta-design-system/ui/button'
import { WorkflowRefused, type WorkflowClient } from './editor-client.ts'

/** `POST /api/runs`'s refusal codes, in the operator's words. */
const REFUSALS: Readonly<Record<string, string>> = {
  runs_unsupported: 'This maestro cannot start runs. Start one with `vinta-ai-maestro run`.',
  unknown_workflow: 'The workflow is no longer in the plans directory.',
  invalid_workflow: 'The workflow does not resolve over this project’s configuration.',
  environment: 'The run did not start. Its job log says why: `vinta-ai-maestro logs`.',
  provision: 'The lanes could not be provisioned. `vinta-ai-maestro doctor` says why.',
}

export function StartRun({
  workflows,
  workflowId,
  disabled = false,
}: {
  readonly workflows: Pick<WorkflowClient, 'start'>
  readonly workflowId: string
  /** Shown but not offered — unsaved edits, say, which the run would not see. */
  readonly disabled?: boolean
}): ReactElement {
  const [confirming, setConfirming] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [waited, setWaited] = useState(0)

  useEffect(() => {
    if (!starting) return
    setWaited(0)
    const began = Date.now()
    const tick = setInterval(() => setWaited(Math.floor((Date.now() - began) / 1000)), 1000)
    return () => clearInterval(tick)
  }, [starting])

  async function start(): Promise<void> {
    setStarting(true)
    setError(null)
    try {
      const runId = await workflows.start(workflowId)
      location.hash = `#/runs/${encodeURIComponent(runId)}`
    } catch (reason: unknown) {
      setError(
        reason instanceof WorkflowRefused
          ? (REFUSALS[reason.code] ?? `The run was refused (${reason.code}).`)
          : 'The daemon could not be reached.',
      )
      setStarting(false)
      setConfirming(false)
    }
  }

  return (
    <span className="flex flex-wrap items-center gap-1.5 text-[13px]" data-start-run>
      {confirming ? (
        <>
          {starting ? (
            <span data-start-run-waiting>
              Starting the run ({waited}s): checking the environment, cutting the plan branch and
              provisioning a worktree per lane. Its monitor opens once the run is under way.
            </span>
          ) : (
            <span>Start a run with the default flags?</span>
          )}
          <Button
            type="button"
            size="sm"
            data-action="start-run-confirm"
            disabled={starting}
            onClick={() => void start()}
          >
            Start
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={starting}
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          data-action="start-run"
          disabled={disabled}
          onClick={() => setConfirming(true)}
        >
          <PlayIcon />
          Start run
        </Button>
      )}
      {error !== null && (
        <span className="basis-full text-tone-error-foreground" role="alert" data-start-run-error>
          {error}
        </span>
      )}
    </span>
  )
}
