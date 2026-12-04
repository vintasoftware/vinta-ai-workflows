/**
 * Processes: one-shot commands, long-lived servers, and the run's log.
 *
 * Every command's output goes to a file under `<workdir>/logs/`, never to the
 * terminal, so a failing step can be read in full afterwards while the
 * console stays a list of steps.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { appendFileSync, createWriteStream, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

export class Log {
  readonly dir: string
  readonly #started = Date.now()

  constructor(workdir: string) {
    this.dir = join(workdir, 'logs')
    mkdirSync(this.dir, { recursive: true })
  }

  info(message: string): void {
    const seconds = Math.round((Date.now() - this.#started) / 1000)
    const stamp = `${String(Math.floor(seconds / 60)).padStart(3, ' ')}m${String(seconds % 60).padStart(2, '0')}s`
    const line = `${stamp}  ${message}`
    console.log(line)
    appendFileSync(join(this.dir, 'e2e.log'), `${line}\n`)
  }

  file(name: string): string {
    return join(this.dir, name)
  }
}

export interface RunOptions {
  cwd: string
  /** Appended to, under the log directory. */
  logFile: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Return a failing exit code instead of throwing. */
  allowFail?: boolean
  input?: string
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * The environment child commands get: this process's, less what a package
 * manager running the harness adds. `pnpm --filter vinta-e2e e2e` exports its
 * own settings as `npm_config_*` (and `npm_package_*`, `npm_lifecycle_*`), and
 * the sample project's `npm ci` reads them as its own: one of them is an
 * allow-scripts list, which npm refuses in a project-scoped install.
 */
export function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^npm_(config|package|lifecycle)_/i.test(key)),
  )
}

export function run(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const log = createWriteStream(options.logFile, { flags: 'a' })
    log.write(`\n$ ${command} ${args.join(' ')}\n  (in ${options.cwd})\n`)
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? childEnv(),
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
    })
    track(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk
      log.write(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk
      log.write(chunk)
    })
    if (options.input !== undefined) child.stdin?.end(options.input)
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            log.write(`\n[timed out after ${options.timeoutMs} ms]\n`)
            killGroup(child)
          }, options.timeoutMs)
    // A child that never started emits 'error' and then 'close', so either may end the log.
    const endLog = (text: string) => {
      if (!log.writableEnded) log.end(text)
    }
    child.on('error', (error) => {
      clearTimeout(timer)
      endLog(`[${error.message}]\n`)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const exit = code ?? (signal === null ? 1 : 128)
      endLog(`[exit ${exit}]\n`)
      if (exit !== 0 && options.allowFail !== true) {
        reject(
          new Error(
            `${command} ${args.slice(0, 3).join(' ')} exited ${exit}; see ${options.logFile}`,
          ),
        )
        return
      }
      resolve({ code: exit, stdout, stderr })
    })
  })
}

/** A long-lived child in its own process group, so stopping it stops what it started. */
export interface Server {
  child: ChildProcess
  /** Everything it has printed so far. */
  output(): string
  stop(): Promise<void>
}

export function serve(
  command: string,
  args: readonly string[],
  options: Omit<RunOptions, 'allowFail' | 'timeoutMs'> & {
    /** Replaced by `…` in the log file (not in `output()`): a secret the server prints. */
    redact?: RegExp
  },
): Server {
  const log = createWriteStream(options.logFile, { flags: 'a' })
  log.write(`\n$ ${command} ${args.join(' ')}\n  (in ${options.cwd})\n`)
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? childEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  track(child)
  let output = ''
  const take = (chunk: Buffer): void => {
    output += chunk
    log.write(options.redact === undefined ? chunk : String(chunk).replace(options.redact, '…'))
  }
  child.stdout?.on('data', take)
  child.stderr?.on('data', take)
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()))
  return {
    child,
    output: () => output,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      killGroup(child, 'SIGTERM')
      const timeout = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), 10_000))
      if ((await Promise.race([closed, timeout])) === 'late') killGroup(child, 'SIGKILL')
      log.end()
    },
  }
}

/**
 * Every child is spawned `detached`, in a process group of its own, so that
 * stopping one stops what it started — and so an interrupted e2e would leave
 * them all running. `killAll` is what the interrupt handler calls instead.
 */
const LIVE = new Set<ChildProcess>()

export function track(child: ChildProcess): void {
  LIVE.add(child)
  child.once('close', () => LIVE.delete(child))
}

export function killAll(): void {
  for (const child of LIVE) killGroup(child, 'SIGTERM')
}

export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Polls `check` until it returns something other than undefined. */
export async function waitUntil<T>(
  what: string,
  check: () => Promise<T | undefined> | T | undefined,
  { timeoutMs, intervalMs = 2000 }: { timeoutMs: number; intervalMs?: number },
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`)
    await sleep(intervalMs)
  }
}
