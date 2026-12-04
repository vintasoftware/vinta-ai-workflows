/**
 * Maestro Desktop in the run (`run --desktop`): its debug build with the e2e
 * driver, the driver's client, and a screen recorder for the app's window.
 *
 * Nothing outside the app can drive its window on macOS, so the app is built
 * with its `e2e` feature (`src-tauri/src/e2e.rs`): a loopback driver that runs
 * scripts in the window, answers its rectangle, and hands over the link Open in
 * browser makes. The driver's port and token are in a file only this user can
 * read, under the work directory, and are never logged.
 *
 * The window is recorded from the screen with ffmpeg (avfoundation, so macOS
 * only), cropped to the window and fitted to the browser's video size, into a
 * segment the edit cuts like any other. That needs the terminal running the
 * e2e to have Screen Recording permission.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'

import { Maestro } from './maestro.ts'
import {
  applyOverlay,
  CAPTION,
  CAPTION_STYLE,
  CARD,
  CARD_STYLE,
  cardHtml,
  escapeHtml,
  installCursor,
  type MarkKind,
  nextSegment,
  type Recorder,
  segmentPaths,
  Timeline,
} from './recorder.ts'
import {
  childEnv,
  killGroup,
  type Log,
  run,
  type Server,
  serve,
  sleep,
  track,
  waitUntil,
} from './shell.ts'

const BINARY = join('src-tauri', 'target', 'debug', 'vinta-ai-maestro-desktop')
/** The browser recorder's size: every segment is cut to it. */
export const VIDEO = { width: 1440, height: 900 }
const BACKDROP = '0x0b0d12'
/** maestro's page keeps the operator token here after a one-time link (`ui/src/token.ts`). */
const TOKEN_KEY = 'vinta-ai-maestro.token'

export const ADD_PROJECT = '[data-action="add-project"]'
export const OPEN_PROJECT = '[data-action="open-project"]'
export const OPEN_IN_BROWSER = '[data-action="open-in-browser"]'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Monitor extends Rect {
  scale: number
}

/** The window's outer rectangle and its monitor's, in physical pixels, as the driver answers them. */
export interface WindowRect extends Monitor {
  monitor: Monitor | null
}

export interface DriverAddress {
  port: number
  token: string
  pid: number
}

/** The fields of the app's `ProjectView` the run reads. */
export interface ProjectView {
  id: string
  name: string
  path: string
  state: 'closed' | 'starting' | 'ready' | 'failed' | 'served_elsewhere' | 'unreachable'
}

export function parseDriverAddress(text: string): DriverAddress {
  const value = JSON.parse(text) as Partial<DriverAddress>
  if (
    typeof value.port !== 'number' ||
    typeof value.token !== 'string' ||
    value.token === '' ||
    typeof value.pid !== 'number'
  )
    throw new Error('the driver file is not {port, token, pid}')
  return { port: value.port, token: value.token, pid: value.pid }
}

/** Where the window goes, in logical pixels: centred on its monitor, 16:10 like the video, as large as fits up to 1440×900. */
export function placement(monitor: Monitor): Rect {
  const width = monitor.width / monitor.scale
  const height = monitor.height / monitor.scale
  let w = Math.min(VIDEO.width, width - 80)
  let h = Math.round(w / 1.6)
  if (h > height - 100) {
    h = height - 100
    w = Math.round(h * 1.6)
  }
  return {
    width: Math.round(w),
    height: Math.round(h),
    x: Math.round(monitor.x / monitor.scale + (width - w) / 2),
    y: Math.round(monitor.y / monitor.scale + (height - h) / 2),
  }
}

/**
 * The ffmpeg filter that cuts the window out of a frame of its screen and
 * fits it to the video. `frame` is the captured frame's size, which may be the
 * monitor's physical size or its logical size depending on the machine.
 */
export function captureFilter(
  window: WindowRect,
  frame: { width: number; height: number },
  size = VIDEO,
): string {
  const monitor = window.monitor
  if (monitor === null) throw new Error('the driver did not say which monitor the window is on')
  const ratio = frame.width / monitor.width
  const even = (value: number): number => Math.max(2, Math.floor(value / 2) * 2)
  const x = Math.max(0, even((window.x - monitor.x) * ratio))
  const y = Math.max(0, even((window.y - monitor.y) * ratio))
  const w = Math.min(even(window.width * ratio), even(frame.width - x))
  const h = Math.min(even(window.height * ratio), even(frame.height - y))
  return [
    `crop=${w}:${h}:${x}:${y}`,
    `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease`,
    `pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2:color=${BACKDROP}`,
    'setsar=1',
  ].join(',')
}

/** avfoundation's index for the main screen, from `-list_devices` output. */
export function screenDevice(listing: string): string | null {
  return /\[(\d+)\] Capture screen 0\b/.exec(listing)?.[1] ?? null
}

/** A PNG's size, from its header. */
export function pngSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.toString('latin1', 1, 4) !== 'PNG') throw new Error('not a PNG')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** Builds the desktop app, with the driver, from the source checkout. Returns the binary. */
export async function buildDesktop(source: string, log: Log): Promise<string> {
  const dir = join(source, 'packages', 'vinta-ai-maestro-desktop')
  log.info('building Maestro Desktop (a debug build with the e2e driver) from the source checkout')
  await run('pnpm', ['tauri', 'build', '--debug', '--no-bundle', '--features', 'e2e'], {
    cwd: dir,
    logFile: log.file('prepare.log'),
    timeoutMs: 30 * 60_000,
  })
  const binary = join(dir, BINARY)
  if (!existsSync(binary)) throw new Error(`the desktop build left no binary at ${binary}`)
  return binary
}

/**
 * Checks the screen can be recorded: macOS refuses the capture until the
 * terminal has Screen Recording permission. Returns the screen's device index.
 */
export async function checkScreenCapture(dir: string, log: Log): Promise<string> {
  const logFile = log.file('screen.log')
  mkdirSync(dir, { recursive: true })
  const listing = await run(
    'ffmpeg',
    ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
    { cwd: dir, logFile, allowFail: true },
  )
  const device = screenDevice(listing.stderr)
  if (device === null)
    throw new Error(`ffmpeg lists no screen to capture (avfoundation); see ${logFile}`)
  await screenFrame(device, dir, log)
  return device
}

/** Captures one frame of the screen and answers its size, which can be physical or logical pixels. */
async function screenFrame(
  device: string,
  dir: string,
  log: Log,
): Promise<{ width: number; height: number }> {
  const logFile = log.file('screen.log')
  mkdirSync(dir, { recursive: true })
  const probe = join(dir, 'screen-probe.png')
  rmSync(probe, { force: true })
  const captured = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-y',
      '-f',
      'avfoundation',
      '-capture_cursor',
      '0',
      '-framerate',
      '30',
      '-i',
      `${device}:none`,
      '-frames:v',
      '1',
      probe,
    ],
    { cwd: dir, logFile, allowFail: true, timeoutMs: 30_000 },
  )
  if (captured.code !== 0 || !existsSync(probe))
    throw new Error(
      'ffmpeg could not capture the screen. Give the terminal running the e2e Screen Recording ' +
        `permission (System Settings → Privacy & Security → Screen Recording), restart it, and resume. See ${logFile}`,
    )
  const size = pngSize(readFileSync(probe))
  rmSync(probe)
  return size
}

/**
 * Script helpers every driver script starts with: find a shown element, point
 * the drawn cursor at it, and click it.
 */
const HELPERS = `
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (selector) => [...document.querySelectorAll(selector)].find((element) => element.getClientRects().length > 0) ?? null;
const pointAt = async (element) => {
  if (!document.getElementById('__e2e_cursor')) (${installCursor.toString()})();
  element.scrollIntoView({ block: 'nearest' });
  const box = element.getBoundingClientRect();
  const cursor = document.getElementById('__e2e_cursor');
  if (cursor) { cursor.style.left = (box.left + box.width / 2) + 'px'; cursor.style.top = (box.top + box.height / 2) + 'px'; }
  await sleep(550);
};
const click = async (selector) => {
  const element = shown(selector);
  if (element === null) throw new Error('nothing shown matches ' + selector);
  await pointAt(element);
  element.click();
};
`

/** The app, started for this run with its own data directory and the driver on. */
export class Desktop {
  readonly #server: Server
  readonly #address: DriverAddress

  private constructor(server: Server, address: DriverAddress) {
    this.#server = server
    this.#address = address
  }

  static async launch(options: {
    binary: string
    workdir: string
    project: string
    source: string
    log: Log
  }): Promise<Desktop> {
    const { binary, workdir, project, source, log } = options
    const dir = join(workdir, 'desktop')
    mkdirSync(join(dir, 'data'), { recursive: true })
    const file = join(dir, 'driver.json')
    rmSync(file, { force: true })
    const server = serve(binary, [], {
      cwd: dir,
      logFile: log.file('desktop.log'),
      env: {
        ...childEnv(),
        VINTA_AI_MAESTRO_DESKTOP_E2E: file,
        // The person's own project list and notifier record stay as they are.
        VINTA_AI_MAESTRO_DESKTOP_DATA_DIR: join(dir, 'data'),
        VINTA_AI_MAESTRO_NOTIFIER_RECORD: join(dir, 'notifier.json'),
        // The project's own maestro, the one its lanes run, on this Node.
        VINTA_AI_MAESTRO_DESKTOP_NODE: process.execPath,
        VINTA_AI_MAESTRO_DESKTOP_CLI: join(
          project,
          'node_modules',
          'vinta-ai-maestro',
          'dist',
          'cli',
          'bin.js',
        ),
        VINTA_AI_WORKFLOWS_CLI: join(source, 'vinta-ai-workflows.mjs'),
      },
    })
    const address = await waitUntil(
      'Maestro Desktop to start its e2e driver',
      () => {
        if (server.child.exitCode !== null)
          throw new Error(
            `Maestro Desktop exited ${server.child.exitCode}; see ${log.file('desktop.log')}`,
          )
        if (!existsSync(file)) return undefined
        const text = readFileSync(file, 'utf8').trim()
        return text === '' ? undefined : parseDriverAddress(text)
      },
      { timeoutMs: 60_000, intervalMs: 300 },
    )
    log.info('Maestro Desktop started')
    const desktop = new Desktop(server, address)
    await desktop.waitFor(
      'the app’s window to render',
      `return shown(${JSON.stringify(ADD_PROJECT)}) !== null`,
    )
    return desktop
  }

  async #request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${this.#address.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#address.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok)
      throw new Error(`desktop driver ${method} ${path} → ${response.status} ${text.slice(0, 300)}`)
    return JSON.parse(text) as T
  }

  /** Runs `script` (an async function body, with `HELPERS` in scope) in the app's window. */
  async run<T>(script: string, timeoutMs = 30_000): Promise<T> {
    const result = await this.#request<{ ok: boolean; value: unknown }>('POST', '/eval', {
      script: `${HELPERS}\n${script}`,
      timeoutMs,
    })
    if (!result.ok) throw new Error(`the desktop window threw: ${String(result.value)}`)
    return result.value as T
  }

  waitFor(what: string, script: string, timeoutMs = 60_000): Promise<true> {
    return waitUntil(what, async () => ((await this.run<boolean>(script)) ? true : undefined), {
      timeoutMs,
      intervalMs: 500,
    })
  }

  click(selector: string): Promise<void> {
    return this.run(`await click(${JSON.stringify(selector)})`)
  }

  /** The folder dialog the next Add project opens answers with `path` instead of showing. */
  /** The folder the app's next folder picker answers: a native panel can't be driven. */
  async answerNextPick(path: string): Promise<void> {
    await this.#request('POST', '/pick', { path })
  }

  invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.run<T>(
      `return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
      120_000,
    )
  }

  overlay(id: string, html: string | null, style: Record<string, string>): Promise<void> {
    return this.run(`(${applyOverlay.toString()})(${JSON.stringify([id, html, style])})`)
  }

  window(): Promise<WindowRect> {
    return this.#request<WindowRect>('GET', '/window')
  }

  /** Moves and sizes the window (logical pixels) and keeps it on top. */
  place(rect: Rect): Promise<WindowRect> {
    return this.#request<WindowRect>('POST', '/window', rect)
  }

  /** The link Open in browser made, once it has. */
  async opened(timeoutMs = 60_000): Promise<string> {
    return waitUntil(
      'Open in browser to hand over its link',
      async () => (await this.#request<{ links: string[] }>('GET', '/opened')).links.at(-1),
      { timeoutMs, intervalMs: 300 },
    )
  }

  /** The app's view of `project`, if it lists it. */
  async project(project: string): Promise<ProjectView | undefined> {
    const real = realpathSync(project)
    const views = await this.invoke<ProjectView[]>('list_projects')
    return views.find((view) => existsSync(view.path) && realpathSync(view.path) === real)
  }

  /** Quits the app, which stops the `ui` it supervises. The runs go on. */
  async quit(): Promise<void> {
    if (this.#server.child.exitCode !== null) return
    await this.#request('POST', '/quit').catch(() => {})
    const exited = await waitUntil(
      'Maestro Desktop to quit',
      () => (this.#server.child.exitCode !== null ? true : undefined),
      { timeoutMs: 20_000, intervalMs: 300 },
    ).catch(() => false)
    if (exited !== true) await this.#server.stop()
  }
}

/**
 * Turns Open in browser's one-time link into an attached maestro: the
 * recorder's page redeems it, and the token the page keeps in its own
 * `sessionStorage` is what the run's API calls use.
 */
export async function redeem(
  link: string,
  recorder: Recorder,
  project: string,
  log: Log,
  close: () => Promise<void>,
): Promise<Maestro> {
  await recorder.goto(link)
  await recorder.page.waitForURL((url) => !url.pathname.startsWith('/open/'), { timeout: 30_000 })
  const token = await recorder.page.evaluate((key) => sessionStorage.getItem(key), TOKEN_KEY)
  if (token === null || token === '')
    throw new Error('the one-time link did not leave a token in the page')
  return Maestro.attach(new URL(link).origin, token, project, log, close)
}

/**
 * Opens the project in the app and attaches to its maestro without recording
 * any of it: what a resumed run does, the app's part having been shown already.
 */
export async function attachMaestro(
  desktop: Desktop,
  project: string,
  recorder: Recorder,
  log: Log,
): Promise<{ maestro: Maestro; id: string }> {
  let view = await desktop.project(project)
  const id = view?.id ?? (await desktop.invoke<string>('add_project', { path: project }))
  if (view?.state !== 'ready') {
    if (view === undefined || view.state === 'closed' || view.state === 'failed')
      await desktop.invoke('open_project', { id })
    view = await waitUntil(
      'the app to open the project',
      async () => {
        const current = await desktop.project(project)
        if (current?.state === 'failed')
          throw new Error('Maestro Desktop could not open the project; see logs/desktop.log')
        return current?.state === 'ready' ? current : undefined
      },
      { timeoutMs: 180_000, intervalMs: 1000 },
    )
  }
  await desktop.invoke('open_in_browser', { id })
  const maestro = await redeem(await desktop.opened(), recorder, project, log, () =>
    closeProject(desktop, id),
  )
  return { maestro, id }
}

export async function closeProject(desktop: Desktop, id: string): Promise<void> {
  await desktop.invoke('close_project', { id }).catch(() => {})
}

/** One segment of the app's window, recorded from the screen. */
export class ScreenRecorder {
  readonly segment: number
  readonly #timeline: Timeline
  readonly #child: ChildProcess
  readonly #raw: string
  readonly #video: string
  readonly #desktop: Desktop

  private constructor(
    segment: number,
    timeline: Timeline,
    child: ChildProcess,
    paths: { raw: string; video: string },
    desktop: Desktop,
  ) {
    this.segment = segment
    this.#timeline = timeline
    this.#child = child
    this.#raw = paths.raw
    this.#video = paths.video
    this.#desktop = desktop
  }

  /** Places the window on its screen and starts recording it. */
  static async open(
    videoDir: string,
    desktop: Desktop,
    device: string,
    log: Log,
  ): Promise<ScreenRecorder> {
    const before = await desktop.window()
    if (before.monitor === null)
      throw new Error('the driver did not say which monitor the window is on')
    if (before.monitor.x !== 0 || before.monitor.y !== 0)
      throw new Error(
        'the e2e records the main display: move Maestro Desktop’s window there and resume',
      )
    const window = await desktop.place(placement(before.monitor))
    await sleep(800)

    const index = nextSegment(videoDir)
    const { video, marks } = segmentPaths(videoDir, index)
    const rawDir = join(videoDir, `.raw-${index}`)
    mkdirSync(rawDir, { recursive: true })
    const timeline = new Timeline(marks)
    const frame = await screenFrame(device, rawDir, log)

    const raw = join(rawDir, 'screen.webm')
    const screenLog = createWriteStream(log.file('screen.log'), { flags: 'a' })
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-f',
        'avfoundation',
        '-capture_cursor',
        '0',
        '-framerate',
        '30',
        '-i',
        `${device}:none`,
        '-vf',
        captureFilter(window, frame),
        '-r',
        '25',
        '-c:v',
        'libvpx',
        '-deadline',
        'realtime',
        '-cpu-used',
        '8',
        '-b:v',
        '6M',
        '-an',
        '-y',
        raw,
      ],
      { cwd: rawDir, stdio: ['pipe', 'ignore', 'pipe'], detached: true },
    )
    track(child)
    let output = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk
      screenLog.write(chunk)
    })
    child.once('close', () => screenLog.end())
    // ffmpeg prints this as it starts reading frames: the video's first second starts here.
    await waitUntil(
      'ffmpeg to start recording the screen',
      () => {
        if (child.exitCode !== null)
          throw new Error(`ffmpeg stopped recording the screen; see ${log.file('screen.log')}`)
        return output.includes('Press [q]') ? true : undefined
      },
      { timeoutMs: 30_000, intervalMs: 100 },
    )
    timeline.restart()
    timeline.mark('start')
    return new ScreenRecorder(index, timeline, child, { raw, video }, desktop)
  }

  elapsed(): number {
    return this.#timeline.elapsed()
  }

  mark(kind: MarkKind, label = '', seconds?: number): void {
    this.#timeline.mark(kind, label, seconds)
  }

  idle<T>(work: () => Promise<T>): Promise<T> {
    return this.#timeline.idle(work)
  }

  async card(title: string, subtitle = '', ms = 3500): Promise<void> {
    this.mark('card', title, ms / 1000)
    await this.#desktop.overlay(CARD, cardHtml(title, subtitle), CARD_STYLE)
    await sleep(ms)
    await this.#desktop.overlay(CARD, null, {})
  }

  /** A caption along the bottom of the window; an empty text removes it. */
  async caption(text: string): Promise<void> {
    await this.#desktop.overlay(CAPTION, text === '' ? null : escapeHtml(text), CAPTION_STYLE)
  }

  /** Stops ffmpeg, which finishes the file, and moves it to its segment path. */
  async close(): Promise<string | null> {
    this.mark('end')
    const closed = new Promise<void>((resolve) => this.#child.once('close', () => resolve()))
    if (this.#child.exitCode === null) {
      this.#child.stdin?.end('q')
      const late = await Promise.race([closed.then(() => false), sleep(15_000).then(() => true)])
      if (late) {
        killGroup(this.#child, 'SIGINT')
        await Promise.race([closed, sleep(5000)])
      }
    }
    if (!existsSync(this.#raw)) return null
    renameSync(this.#raw, this.#video)
    return this.#video
  }
}

/**
 * The app's part of the walkthrough: add the project, watch the check say it
 * is not set up, open it, and hand it to the browser. Returns the project's id
 * in the app and Open in browser's one-time link.
 */
export async function desktopIntro(
  desktop: Desktop,
  screen: ScreenRecorder,
  project: string,
): Promise<{ id: string; link: string }> {
  await screen.card(
    'Maestro Desktop',
    'One window for every project: add it, check it, open it, and hear from it when an agent is waiting',
    4500,
  )
  await screen.caption('Add the project’s folder')
  await desktop.answerNextPick(project)
  await desktop.click(ADD_PROJECT)
  const id = await waitUntil(
    'the app to list the project',
    async () => (await desktop.project(project))?.id,
    { timeoutMs: 30_000, intervalMs: 500 },
  )
  await screen.caption('The project check runs on its own: this project is not set up yet')
  await desktop.waitFor(
    'the project check to finish',
    `return document.body.innerText.includes('not set up yet')`,
    180_000,
  )
  await sleep(4000)
  await screen.caption('Open it: the app starts maestro for this project and keeps it running')
  await desktop.click(OPEN_PROJECT)
  await desktop.waitFor(
    'the project to open',
    `return shown(${JSON.stringify(OPEN_IN_BROWSER)}) !== null`,
    180_000,
  )
  await sleep(2500)
  await screen.caption(
    'Open in browser hands over a one-time link, so no address carries the token',
  )
  await sleep(2500)
  await desktop.click(OPEN_IN_BROWSER)
  const link = await desktop.opened()
  await screen.caption('')
  await sleep(800)
  return { id, link }
}
