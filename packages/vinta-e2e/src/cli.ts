/**
 * `pnpm --filter vinta-e2e e2e <command>` — the e2e's entry point.
 *
 *   run [--scenario <name>] [--workdir <dir>] [--source <dir>] [--headed]
 *       [--permission <auto|full|judged>] [--desktop] [--until <stage>]
 *   resume <workdir> [--headed] [--from <stage>] [--until <stage>]
 *   edit <workdir> [--idle-speed <n>]
 *   scenarios
 *
 * A run spends real agent time (about an hour), so nothing here runs in CI or
 * in `pnpm test`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { demo, demoCheckout, verify } from './app.ts'
import {
  attachMaestro,
  buildDesktop,
  checkScreenCapture,
  Desktop,
  DesktopSurface,
  desktopIntro,
} from './desktop.ts'
import { editVideo, hasFfmpeg } from './edit.ts'
import {
  architectureStage,
  type FlowContext,
  planStage,
  prototypeStage,
  runStage,
  setupStage,
  specStage,
} from './flow.ts'
import { Maestro } from './maestro.ts'
import { Recorder, recordedSegments } from './recorder.ts'
import { writeReport } from './report.ts'
import { loadScenario, type Scenario } from './scenario.ts'
import { bootstrap, checkBootstrap, commitAll, packMaestro, packTab, prepare } from './setup.ts'
import { killAll, Log } from './shell.ts'
import {
  isRecorded,
  loadState,
  nextStage,
  STAGES,
  type StageName,
  type State,
  saveState,
} from './state.ts'

const USAGE = `usage: pnpm --filter vinta-e2e e2e run [--scenario <name>] [--workdir <dir>] [--source <dir>]
                                     [--headed] [--permission <auto|full|judged>] [--desktop]
                                     [--until <stage>]
       pnpm --filter vinta-e2e e2e resume <workdir> [--headed] [--from <stage>] [--until <stage>]
       pnpm --filter vinta-e2e e2e edit <workdir> [--idle-speed <n>]
       pnpm --filter vinta-e2e e2e scenarios

stages: ${STAGES.join(' → ')}`

const PACKAGE = join(import.meta.dirname, '..')
const REPO = join(PACKAGE, '..', '..')
const DEFAULT_SCENARIO = 'todos-lists-tags-due'

/** pnpm runs the script from the package; paths the person typed are relative to where they typed them. */
const fromCaller = (path: string): string => resolve(process.env.INIT_CWD ?? process.cwd(), path)

function isStage(value: string | undefined): value is StageName {
  return value !== undefined && (STAGES as readonly string[]).includes(value)
}

function stamp(): string {
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      scenario: { type: 'string' },
      workdir: { type: 'string' },
      source: { type: 'string' },
      headed: { type: 'boolean' },
      permission: { type: 'string' },
      desktop: { type: 'boolean' },
      from: { type: 'string' },
      until: { type: 'string' },
      'idle-speed': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help === true || command === undefined) {
    console.log(USAGE)
    return command === undefined ? 2 : 0
  }
  for (const flag of ['from', 'until'] as const) {
    if (values[flag] !== undefined && !isStage(values[flag])) {
      console.error(`--${flag} must be one of: ${STAGES.join(', ')}`)
      return 2
    }
  }
  const permission = values.permission ?? 'auto'
  if (!['auto', 'full', 'judged'].includes(permission)) {
    console.error('--permission must be auto, full or judged: a run has nobody to answer `ask`')
    return 2
  }

  switch (command) {
    case 'scenarios':
      for (const name of readdirSync(join(PACKAGE, 'scenarios')).filter((n) => n.endsWith('.json')))
        console.log(name.replace(/\.json$/, ''))
      return 0
    case 'run': {
      if (values.desktop === true && process.platform !== 'darwin') {
        console.error('--desktop records the screen with avfoundation, so it runs on macOS only')
        return 2
      }
      if (values.desktop === true && permission !== 'auto') {
        console.error('--desktop runs maestro the way the app does, at --permission auto')
        return 2
      }
      const scenarioName = values.scenario ?? DEFAULT_SCENARIO
      const scenario = loadScenario(scenarioName)
      const workdir =
        values.workdir === undefined
          ? join(homedir(), '.vinta-e2e', `${scenarioName}-${stamp()}`)
          : fromCaller(values.workdir)
      if (existsSync(workdir) && readdirSync(workdir).length > 0) {
        console.error(
          `${workdir} is not empty; resume it with \`resume ${workdir}\` or pick another --workdir`,
        )
        return 2
      }
      mkdirSync(workdir, { recursive: true })
      const state: State = {
        scenario: scenarioName,
        source: values.source === undefined ? REPO : fromCaller(values.source),
        project: join(workdir, scenario.bootstrap.project),
        stages: {},
        notes: [],
        ...(values.desktop === true ? { desktop: { binary: '' } } : {}),
      }
      saveState(workdir, state)
      return execute({
        scenario,
        state,
        workdir,
        headed: values.headed === true,
        permission,
        until: values.until,
      })
    }
    case 'resume': {
      const workdir = positionals[0] === undefined ? undefined : fromCaller(positionals[0])
      const state = workdir === undefined ? null : loadState(workdir)
      if (workdir === undefined || state === null) {
        console.error('resume needs the work directory of an earlier run')
        return 2
      }
      if (isStage(values.from)) {
        // Going back to a stage re-runs it and everything after it.
        for (const stage of STAGES.slice(STAGES.indexOf(values.from))) delete state.stages[stage]
      }
      return execute({
        scenario: loadScenario(state.scenario),
        state,
        workdir,
        headed: values.headed === true,
        permission,
        until: values.until,
      })
    }
    case 'edit': {
      const workdir = positionals[0] === undefined ? undefined : fromCaller(positionals[0])
      const state = workdir === undefined ? null : loadState(workdir)
      if (workdir === undefined || state === null) {
        console.error('edit needs the work directory of an earlier run')
        return 2
      }
      const log = new Log(workdir)
      const path = join(workdir, 'walkthrough.mp4')
      const seconds = await editVideo(
        join(workdir, 'video'),
        path,
        log,
        Number(values['idle-speed'] ?? 24),
        state.discarded ?? [],
      )
      state.video = { path, seconds }
      saveState(workdir, state)
      writeReport(workdir, state)
      log.info(`wrote ${path} (${seconds}s)`)
      return 0
    }
    default:
      console.error(USAGE)
      return 2
  }
}

interface Execution {
  scenario: Scenario
  state: State
  workdir: string
  headed: boolean
  permission: string
  until: string | undefined
}

async function execute({
  scenario,
  state,
  workdir,
  headed,
  permission,
  until,
}: Execution): Promise<number> {
  const holder = lockWorkdir(workdir)
  if (holder !== null) {
    console.error(`another e2e (pid ${holder}) is using ${workdir}; wait for it or stop it first`)
    return 2
  }
  try {
    return await executeLocked({ scenario, state, workdir, headed, permission, until })
  } finally {
    rmSync(lockPath(workdir), { force: true })
  }
}

const lockPath = (workdir: string): string => join(workdir, '.e2e.lock')

/**
 * Two runs on one work directory would interleave their state saves and
 * their video segments. Returns the pid holding the lock, or null once this
 * process holds it. A lock whose process is gone is taken over.
 */
function lockWorkdir(workdir: string): number | null {
  const path = lockPath(workdir)
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim())
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0)
        return pid
      } catch {
        // Gone: a crashed run's lock.
      }
    }
  }
  writeFileSync(path, String(process.pid))
  return null
}

async function executeLocked({
  scenario,
  state,
  workdir,
  headed,
  permission,
  until,
}: Execution): Promise<number> {
  const log = new Log(workdir)
  const videoDir = join(workdir, 'video')
  const save = (): void => {
    saveState(workdir, state)
    writeReport(workdir, state)
  }
  log.info(`work directory ${workdir}`)

  let maestro: Maestro | null = null
  let recorder: Recorder | null = null
  let desktop: Desktop | null = null
  let surface: DesktopSurface | null = null
  const closeRecorder = async (): Promise<void> => {
    const open = recorder ?? surface
    recorder = null
    surface = null
    if (open === null) return
    await open
      .close()
      .catch((error: unknown) => log.info(`closing the recorder failed: ${String(error)}`))
  }
  const shutdown = async (): Promise<void> => {
    await closeRecorder()
    if (maestro !== null) await maestro.stop().catch(() => {})
    maestro = null
    if (desktop !== null) await desktop.quit().catch(() => {})
    desktop = null
  }
  const openDesktop = async (): Promise<Desktop> => {
    const binary = state.desktop?.binary
    if (binary === undefined || binary === '')
      throw new Error('Maestro Desktop is not built yet: resume from prepare')
    desktop ??= await Desktop.launch({
      binary,
      workdir,
      project: state.project,
      source: state.source,
      log,
    })
    return desktop
  }
  const onSignal = (): void => {
    log.info('interrupted; saving the video and stopping servers (resume picks up from here)')
    void shutdown().finally(() => {
      killAll()
      process.exit(130)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  /** The desktop run's surface: the app's windows, recorded from the screen. */
  const openSurface = async (): Promise<DesktopSurface> => {
    if (surface === null) {
      const app = await openDesktop()
      const device = await checkScreenCapture(join(workdir, 'desktop'), log)
      surface = await DesktopSurface.open(videoDir, app, device, log)
    }
    return surface
  }

  const context = async (): Promise<FlowContext> => {
    if (state.desktop !== undefined) {
      const app = await openDesktop()
      const view = await openSurface()
      if (maestro === null) {
        const attached = await attachMaestro(app, view, state.project, log)
        state.desktop.projectId = attached.id
        maestro = attached.maestro
      } else if (view.project === null && state.desktop.projectId !== undefined) {
        // A new segment starts on the main window; the run goes on in the project's.
        await view.showProject(state.desktop.projectId)
      }
      return { scenario, state, project: state.project, log, maestro, recorder: view, save }
    }
    recorder ??= await Recorder.open(videoDir, { headed })
    maestro ??= await Maestro.start(state.project, log, permission)
    return { scenario, state, project: state.project, log, maestro, recorder, save }
  }

  /**
   * The setup through Maestro Desktop, all of it in the app: the app adds,
   * checks and opens the project, then the setup runs on maestro's page in the
   * project's window. A resumed setup whose app part was done goes straight
   * to the page.
   */
  const desktopSetup = async (): Promise<void> => {
    const desktopState = state.desktop
    if (desktopState === undefined) throw new Error('not a desktop run')
    if (desktopState.projectId === undefined) {
      const intro = await desktopIntro(await openDesktop(), await openSurface(), state.project, log)
      desktopState.projectId = intro.id
      maestro = intro.maestro
      save()
    }
    await setupStage(await context())
  }

  const stages: Record<StageName, () => Promise<void>> = {
    async prepare() {
      if (state.desktop !== undefined) {
        // Before an hour of setup: the screen recording is the one step that needs the person.
        await checkScreenCapture(join(workdir, 'desktop'), log)
        if (state.desktop.binary === '')
          state.desktop.binary = await buildDesktop(state.source, log)
      }
      state.maestroTarball ??= await packMaestro(state.source, workdir, log)
      state.tabTarball ??= await packTab(state.source, workdir, log)
      save()
      await prepare(
        scenario,
        state.source,
        state.project,
        { maestro: state.maestroTarball, tab: state.tabTarball },
        log,
        { installSkills: state.desktop === undefined },
      )
    },
    async bootstrap() {
      if (state.desktop !== undefined) {
        await desktopSetup()
        return
      }
      log.info(
        `bootstrap agent running (${scenario.model}); transcript in ${log.file('bootstrap.jsonl')}`,
      )
      const result = await bootstrap(scenario, state.project, log)
      writeFileSync(log.file('bootstrap-report.md'), `${result.report}\n`)
      log.info(
        `bootstrap agent done in ${result.seconds}s${result.costUsd === null ? '' : `, $${result.costUsd.toFixed(2)}`}`,
      )
      state.notes.push(`Bootstrap agent's report: ${log.file('bootstrap-report.md')}`)
      if (await commitAll(state.project, 'chore: files the bootstrap left uncommitted', log)) {
        state.notes.push(
          'The bootstrap left files uncommitted; the e2e committed them so lanes see them.',
        )
      }
      const problems = checkBootstrap(scenario, state.project)
      if (problems.length > 0) throw new Error(problems.join('; '))
    },
    spec: async () => specStage(await context()),
    prototype: async () => prototypeStage(await context()),
    architecture: async () => architectureStage(await context()),
    plan: async () => planStage(await context()),
    async run() {
      const ctx = await context()
      await runStage(ctx)
      if (state.desktop !== undefined)
        await ctx.recorder.card(
          [
            'Desktop setup',
            'spec',
            ...(scenario.prototype === null ? [] : ['prototype']),
            ...(scenario.architecture === null ? [] : ['architecture']),
            'plan',
            'built',
          ].join(' → '),
          'Every artefact came from an agent; every decision from the scripted person, in Maestro Desktop',
          4500,
        )
    },
    async verify() {
      const branch = state.run?.branch
      if (branch === undefined || branch === '') throw new Error('verify needs a finished run')
      state.verify = await verify(state.project, workdir, branch, log)
      save()
      const v = state.verify
      if (!v.typecheck || !v.testsPassed || !v.build)
        throw new Error('the built app fails its own gates (see logs/verify.log)')
    },
    async demo() {
      const branch = state.run?.branch
      if (state.verify === undefined || branch === undefined)
        throw new Error('demo needs a verified app')
      const app = await demoCheckout(state.project, workdir, branch, log)
      if (maestro !== null) {
        await maestro.stop()
        maestro = null
      }
      recorder ??= await Recorder.open(videoDir, { headed })
      // A demo re-runs from scratch, so a failed attempt's footage is left out of the walkthrough.
      const attempt = { segment: recorder.segment, from: recorder.elapsed() }
      try {
        state.demo = await demo(scenario.demo, app, recorder, log)
        if (state.demo.failure !== undefined)
          throw new Error(`demo failed at ${state.demo.failure}`)
      } catch (error) {
        state.discarded = [...(state.discarded ?? []), attempt]
        throw error
      } finally {
        save()
      }
      await recorder.card(
        [
          'Spec',
          ...(scenario.prototype === null ? [] : ['prototype']),
          ...(scenario.architecture === null ? [] : ['architecture']),
          'plan',
          'shipped',
        ].join(' → '),
        'Every artefact came from an agent; every decision from the scripted person, on the page',
        4500,
      )
    },
    async edit() {
      await shutdown()
      if (!(await hasFfmpeg(log)))
        throw new Error('ffmpeg is not installed; the raw segments are in video/')
      const path = join(workdir, 'walkthrough.mp4')
      const seconds = await editVideo(videoDir, path, log, 24, state.discarded ?? [])
      state.video = { path, seconds }
    },
  }

  let failed = false
  try {
    for (;;) {
      const stage = nextStage(state)
      if (stage === null) break
      if (
        (stage === 'prototype' && scenario.prototype === null) ||
        (stage === 'architecture' && scenario.architecture === null) ||
        // The desktop run never opens a browser, and the built app is a web app.
        (stage === 'demo' && state.desktop !== undefined)
      ) {
        state.stages[stage] = {
          status: 'skipped',
          startedAt: new Date().toISOString(),
          seconds: 0,
        }
        save()
        continue
      }
      if (!isRecorded(stage, state) && stage !== 'edit') await closeRecorder()
      log.info(`── ${stage}`)
      const started = Date.now()
      try {
        await stages[stage]()
        state.stages[stage] = {
          status: 'done',
          startedAt: new Date(started).toISOString(),
          seconds: Math.round((Date.now() - started) / 1000),
        }
        save()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        state.stages[stage] = {
          status: 'failed',
          startedAt: new Date(started).toISOString(),
          seconds: Math.round((Date.now() - started) / 1000),
          error: message,
        }
        save()
        log.info(`${stage} failed: ${message}`)
        failed = true
        break
      }
      if (stage === until) break
    }
  } finally {
    await shutdown()
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }

  // A failed run still gets its video: it is the fastest way to see what went wrong.
  if (failed && recordedSegments(videoDir).length > 0 && (await hasFfmpeg(log))) {
    const path = join(workdir, 'walkthrough-failed.mp4')
    try {
      // Everything, failed attempts included: this one is for seeing what went wrong.
      const seconds = await editVideo(videoDir, path, log)
      const note = 'Video of the failed run: '
      state.notes = [
        ...state.notes.filter((n) => !n.startsWith(note)),
        `${note}${path} (${seconds}s)`,
      ]
      save()
    } catch (error) {
      log.info(`editing the failed run's video failed: ${String(error)}`)
    }
  }
  writeReport(workdir, state)
  log.info(
    `${failed ? 'FAILED' : nextStage(state) === null ? 'PASSED' : 'STOPPED'}; report in ${join(workdir, 'report.md')}`,
  )
  return failed ? 1 : 0
}

process.exitCode = await main(process.argv.slice(2))
