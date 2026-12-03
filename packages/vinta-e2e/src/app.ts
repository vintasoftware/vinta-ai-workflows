/**
 * The built app: `verify` checks out the run's final branch and runs its own
 * gates; `demo` serves it and walks the scenario's steps on camera, restart
 * included, so what the app keeps is shown to survive one.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Recorder } from './recorder.ts'
import type { DemoStep } from './scenario.ts'
import { git } from './setup.ts'
import { childEnv, freePort, type Log, run, type Server, serve, sleep, waitUntil } from './shell.ts'
import type { State } from './state.ts'

/** Vitest's summary lines: `Test Files  38 passed (38)` and `Tests  306 passed (306)`. */
export function vitestCounts(output: string): { files: number | null; tests: number | null } {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  const plain = output.replace(/\u001b\[[0-9;]*m/g, '')
  const count = (label: string): number | null => {
    const match = new RegExp(`^\\s*${label}\\s+(?:.*?\\b)?(\\d+) passed`, 'm').exec(plain)
    return match === null ? null : Number(match[1])
  }
  return { files: count('Test Files'), tests: count('Tests') }
}

export async function verify(
  project: string,
  workdir: string,
  branch: string,
  log: Log,
): Promise<NonNullable<State['verify']>> {
  const app = join(workdir, 'app')
  const logFile = log.file('verify.log')
  if (!existsSync(app)) await git(project, ['worktree', 'add', '--detach', app, branch], log)
  await run('npm', ['ci'], { cwd: app, logFile, timeoutMs: 10 * 60_000 })
  const step = async (script: string) =>
    await run('npm', ['run', script], {
      cwd: app,
      logFile,
      allowFail: true,
      timeoutMs: 15 * 60_000,
    })
  const typecheck = (await step('typecheck')).code === 0
  const tests = await step('test')
  const build = (await step('build')).code === 0
  const counts = vitestCounts(tests.stdout + tests.stderr)
  return {
    app,
    typecheck,
    build,
    testFiles: counts.files,
    tests: counts.tests,
    testsPassed: tests.code === 0,
  }
}

/**
 * A fresh checkout of the finished code for one demo attempt. Whatever the app
 * stores lives in its working tree (ignored files: a SQLite file, uploads), so
 * a demo re-run in the same checkout would meet the first attempt's data. A new
 * worktree each time is the one reset that needs nothing from the app.
 */
export async function demoCheckout(
  project: string,
  workdir: string,
  branch: string,
  log: Log,
): Promise<string> {
  const app = join(workdir, 'demo-app')
  const logFile = log.file('demo.log')
  if (existsSync(app)) await git(project, ['worktree', 'remove', '--force', app], log)
  await git(project, ['worktree', 'add', '--detach', app, branch], log)
  await run('npm', ['ci'], { cwd: app, logFile, timeoutMs: 10 * 60_000 })
  await run('npm', ['run', 'build'], { cwd: app, logFile, timeoutMs: 15 * 60_000 })
  return app
}

async function startApp(app: string, port: number, log: Log): Promise<Server> {
  const server = serve('npm', ['start'], {
    cwd: app,
    logFile: log.file('app.log'),
    env: { ...childEnv(), PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production' },
  })
  await waitUntil(
    'the app to answer',
    async () => {
      if (server.child.exitCode !== null)
        throw new Error(`the app exited ${server.child.exitCode}; see ${log.file('app.log')}`)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' })
        return response.status < 500 ? true : undefined
      } catch {
        return undefined
      }
    },
    { timeoutMs: 60_000, intervalMs: 500 },
  )
  return server
}

export async function demo(
  steps: readonly DemoStep[],
  app: string,
  recorder: Recorder,
  log: Log,
): Promise<NonNullable<State['demo']>> {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  let server = await startApp(app, port, log)
  let passed = 0
  try {
    await recorder.card('5 · The result', 'The app the agents built, used the way the spec says')
    await recorder.goto(`${base}/`)
    await sleep(2500)
    for (const [at, step] of steps.entries()) {
      try {
        await perform(step)
        passed++
      } catch (error) {
        const failure = `step ${at + 1} (${JSON.stringify(step)}): ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
        await recorder.shot(log.file(`demo-failure-${at + 1}.png`)).catch(() => {})
        log.info(`demo failed at ${failure}`)
        return { steps: steps.length, passed, failure }
      }
    }
    await recorder.caption('')
    return { steps: steps.length, passed }
  } finally {
    await server.stop()
  }

  async function perform(step: DemoStep): Promise<void> {
    switch (step.do) {
      case 'goto':
        await recorder.goto(`${base}${step.path.startsWith('/') ? '' : '/'}${step.path}`)
        await sleep(2000)
        return
      case 'click':
        await recorder.click(step.target)
        await sleep(1200)
        return
      case 'check':
      case 'uncheck': {
        // A click, then a wait for the state: in a server-rendered app the box
        // flips when the action's response arrives, not when it is clicked, and
        // Playwright's own `check()` fails on any box that is not optimistic.
        const box = recorder.locate(step.target)
        const want = step.do === 'check'
        await box.scrollIntoViewIfNeeded()
        if ((await box.isChecked()) !== want) await box.click()
        await waitUntil(
          `the box to be ${want ? 'checked' : 'unchecked'}`,
          async () => ((await box.isChecked().catch(() => !want)) === want ? true : undefined),
          { timeoutMs: 10_000, intervalMs: 250 },
        )
        await sleep(1200)
        return
      }
      case 'fill':
        await recorder.locate(step.target).fill(step.value)
        await sleep(400)
        return
      case 'type':
        await recorder.type(step.target, step.text, 30)
        return
      case 'press':
        await recorder.page.keyboard.press(step.key)
        await sleep(1200)
        return
      case 'wait':
        await sleep(step.ms)
        return
      case 'caption':
        await recorder.caption(step.text)
        await sleep(step.text === '' ? 200 : 1500)
        return
      case 'expect': {
        const target = recorder.locate(step.target)
        if (step.state === 'checked') {
          await target.waitFor({ state: 'visible', timeout: 10_000 })
          if (!(await target.isChecked())) throw new Error('expected it checked')
        } else {
          await target.waitFor({ state: step.state ?? 'visible', timeout: 10_000 })
        }
        return
      }
      case 'restart': {
        await recorder.caption('Restarting the server…')
        await server.stop()
        server = await startApp(app, port, log)
        await recorder.page.reload({ waitUntil: 'domcontentloaded' })
        await sleep(2500)
        await recorder.caption('')
        return
      }
    }
  }
}
