/**
 * What a run has done so far, in `<workdir>/state.json`, so a run that failed
 * an hour in can resume at the stage that failed instead of starting over.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const STAGES = [
  'prepare',
  'bootstrap',
  'spec',
  'prototype',
  'architecture',
  'plan',
  'run',
  'verify',
  'demo',
  'edit',
] as const
export type StageName = (typeof STAGES)[number]

/** Stages that drive the browser, and so need a recorder open. */
export const RECORDED: ReadonlySet<StageName> = new Set([
  'spec',
  'prototype',
  'architecture',
  'plan',
  'run',
  'demo',
])

/** Whether `stage` is recorded in this run: with Maestro Desktop, the setup is too. */
export function isRecorded(stage: StageName, state: State): boolean {
  return RECORDED.has(stage) || (stage === 'bootstrap' && state.desktop !== undefined)
}

export interface StageRecord {
  status: 'done' | 'failed' | 'skipped'
  startedAt: string
  seconds: number
  error?: string
}

export interface WaveRecord {
  wave: number
  phases: string[]
  /** Most phases of this wave seen running at once. */
  maxParallel: number
}

export interface State {
  scenario: string
  /** The vinta-ai-workflows checkout the CLI, skills and maestro come from. */
  source: string
  project: string
  stages: Partial<Record<StageName, StageRecord>>
  maestroTarball?: string
  /** The packed `vinta-ai-maestro-tab`, which the prototype viewer's Maestro tab comes from. */
  tabTarball?: string
  /**
   * Set when the run goes through Maestro Desktop (`run --desktop`): the app
   * adds and opens the project, and the setup runs as maestro's hosted
   * bootstrap on the page instead of a headless agent.
   */
  desktop?: {
    /** The debug build with the e2e driver, from the source checkout. */
    binary: string
    /** The app's id for the project, once it has been added. */
    projectId?: string
  }
  /** The hosted bootstrap session, when Maestro Desktop set the project up. */
  setup?: { session: string; rounds: number }
  spec?: { session: string; rounds: number; path: string }
  prototype?: { session: string; rounds: number; folder: string; feedbackSent: boolean }
  architecture?: {
    session: string
    rounds: number
    /** The approved `.architecture.json`, repo-relative. */
    path: string
    commentSent: boolean
  }
  plan?: { session: string; rounds: number; workflow: string }
  run?: {
    runId: string
    workflowId: string
    state: string
    seconds: number
    branch: string
    waves: WaveRecord[]
  }
  verify?: {
    app: string
    typecheck: boolean
    build: boolean
    testFiles: number | null
    tests: number | null
    testsPassed: boolean
  }
  demo?: { steps: number; passed: number; failure?: string }
  video?: { path: string; seconds: number }
  /**
   * Footage of failed attempts the walkthrough leaves out: from `from`
   * seconds to the end of segment `segment`. Only a stage that re-runs from
   * scratch (the demo) adds one — a session stage resumes, and its earlier
   * footage is the part the resumed attempt skips.
   */
  discarded?: { segment: number; from: number }[]
  /** Answers the policy could not give as asked: a pick that matched no option. */
  notes: string[]
}

export function statePath(workdir: string): string {
  return join(workdir, 'state.json')
}

export function loadState(workdir: string): State | null {
  const path = statePath(workdir)
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as State) : null
}

export function saveState(workdir: string, state: State): void {
  writeFileSync(statePath(workdir), `${JSON.stringify(state, null, 2)}\n`)
}

/** The first stage not yet done, or null when every stage is. */
export function nextStage(state: State): StageName | null {
  return (
    STAGES.find(
      (stage) =>
        state.stages[stage]?.status !== 'done' && state.stages[stage]?.status !== 'skipped',
    ) ?? null
  )
}
