/**
 * Maestro Desktop in the run (`run --desktop`): its debug build with the e2e
 * driver, the driver's client, a screen recorder, and the surface the flow
 * drives instead of a browser.
 *
 * Nothing outside the app can drive its windows on macOS, so the app is built
 * with its `e2e` feature (`src-tauri/src/e2e.rs`): a loopback driver that runs
 * scripts in any of its windows, places them, and loads pages in them. The
 * driver's port and token are in a file only this user can read, under the
 * work directory, and are never logged. The flow's locators run in the
 * windows through it (`window-page.ts`).
 *
 * The screen is recorded with ffmpeg (avfoundation, so macOS only), cropped to
 * where the run places the app's windows and fitted to the browser's video
 * size, into a segment the edit cuts like any other. That needs the terminal
 * running the e2e to have Screen Recording permission.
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
  type MarkKind,
  nextSegment,
  segmentPaths,
  Timeline,
} from './recorder.ts'
import type { Target } from './scenario.ts'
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
import { isLocator, type LocatorLike, locateIn, type Surface } from './surface.ts'
import { WindowLocator, WindowPage, type WindowScripts } from './window-page.ts'

const BINARY = join('src-tauri', 'target', 'debug', 'vinta-ai-maestro-desktop')
/** The browser recorder's size: every segment is cut to it. */
export const VIDEO = { width: 1440, height: 900 }
const BACKDROP = '0x0b0d12'
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/

export const ADD_PROJECT = '[data-action="add-project"]'
export const OPEN_PROJECT = '[data-action="open-project"]'
export const GO_TO_PROJECT = '[data-action="go-to-project"]'
/** maestro's session page links the running prototype viewer with this. */
export const OPEN_PROTOTYPE = 'a[data-action="open-prototype"]'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Monitor extends Rect {
  scale: number
}

/**
 * The window's outer rectangle, its monitor's and the primary monitor's, in
 * physical pixels, as the driver answers them.
 */
export interface WindowRect extends Monitor {
  monitor: Monitor | null
  /** The main display: the one the screen recording captures. */
  primary?: Monitor | null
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

/** The app's windows, as the driver labels them. */
export const MAIN = 'main'
export const projectWindow = (id: string): string => `project-${id}`
export const prototypeWindow = (id: string): string => `prototype-${id}`

/** A route the app's `show_project` takes as it is (`attention::safe_route`). */
const SAFE_ROUTE = /^#\/[A-Za-z0-9#/._-]*$/

export interface WindowInfo {
  label: string
  title: string
  visible: boolean
  focused: boolean
}

/** The app, started for this run with its own data directory and the driver on. */
export class Desktop implements WindowScripts {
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
    await waitUntil(
      'the app’s window to render',
      async () =>
        (await desktop
          .run<boolean>(
            MAIN,
            `return document.querySelector(${JSON.stringify(ADD_PROJECT)}) !== null`,
          )
          .catch(() => false))
          ? true
          : undefined,
      { timeoutMs: 60_000, intervalMs: 500 },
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

  /** Runs `script`, the body of an async function, in the window `label`. */
  async run<T>(label: string, script: string, timeoutMs = 30_000): Promise<T> {
    const result = await this.#request<{ ok: boolean; value: unknown }>('POST', '/eval', {
      script,
      label,
      timeoutMs,
    })
    if (!result.ok) throw new Error(`the ${label} window threw: ${String(result.value)}`)
    return result.value as T
  }

  /** The folder the app's next folder picker answers: a native panel can't be driven. */
  async answerNextPick(path: string): Promise<void> {
    await this.#request('POST', '/pick', { path })
  }

  /** Calls one of the app's commands, from its main window: the only one with IPC. */
  invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.run<T>(
      MAIN,
      `return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
      120_000,
    )
  }

  async windows(): Promise<WindowInfo[]> {
    return (await this.#request<{ windows: WindowInfo[] }>('GET', '/windows')).windows
  }

  waitForWindow(label: string, timeoutMs = 60_000): Promise<true> {
    return waitUntil(
      `the app to show its ${label} window`,
      async () =>
        (await this.windows()).some((window) => window.label === label) ? true : undefined,
      { timeoutMs, intervalMs: 300 },
    )
  }

  window(label = MAIN): Promise<WindowRect> {
    return this.#request<WindowRect>('GET', `/window?label=${encodeURIComponent(label)}`)
  }

  /** Moves and sizes a window (logical pixels), brings it to the front and keeps it, alone, on top. */
  place(rect: Rect, label = MAIN): Promise<WindowRect> {
    return this.#request<WindowRect>('POST', '/window', { ...rect, label })
  }

  /** Loads `url` in a window, through the window's own navigation rules. */
  async navigate(label: string, url: string): Promise<void> {
    await this.#request('POST', '/navigate', { label, url })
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

export async function closeProject(desktop: Desktop, id: string): Promise<void> {
  await desktop.invoke('close_project', { id }).catch(() => {})
}

/**
 * Keeps the display and the Mac awake for as long as ffmpeg records. A run
 * leaves the screen idle for many minutes at a time, and a display that goes
 * to sleep gives the capture no new frames, so the rest of the recording would
 * be one repeated frame. caffeinate's `-w` ends it when ffmpeg exits.
 */
function keepDisplayAwake(ffmpeg: ChildProcess, screenLog: NodeJS.WritableStream): void {
  if (ffmpeg.pid === undefined) return
  const args = ['-d', '-i', '-w', String(ffmpeg.pid)]
  screenLog.write(`\n$ caffeinate ${args.join(' ')}\n`)
  const caffeinate = spawn('caffeinate', args, { stdio: 'ignore', detached: true })
  caffeinate.once('error', (error) =>
    screenLog.write(`caffeinate did not start (${error.message}): the display may sleep\n`),
  )
  track(caffeinate)
}

/** One segment of the screen, cropped to where the app's windows are placed. */
export class ScreenRecorder {
  readonly segment: number
  /** Where every window the run shows is placed, in logical pixels. */
  readonly rect: Rect
  readonly #timeline: Timeline
  readonly #child: ChildProcess
  readonly #raw: string
  readonly #video: string

  private constructor(
    segment: number,
    rect: Rect,
    timeline: Timeline,
    child: ChildProcess,
    paths: { raw: string; video: string },
  ) {
    this.segment = segment
    this.rect = rect
    this.#timeline = timeline
    this.#child = child
    this.#raw = paths.raw
    this.#video = paths.video
  }

  /** Places the main window on the main display and starts recording that part of it. */
  static async open(
    videoDir: string,
    desktop: Desktop,
    device: string,
    log: Log,
  ): Promise<ScreenRecorder> {
    const before = await desktop.window(MAIN)
    // The app may open on another display; the recording captures the main one.
    const main = before.primary ?? before.monitor
    if (main === null) throw new Error('the driver did not say which monitor the window is on')
    const rect = placement(main)
    await desktop.place(rect, MAIN)
    await sleep(800)
    const window = await desktop.window(MAIN)
    if (window.monitor === null || window.monitor.x !== 0 || window.monitor.y !== 0)
      throw new Error(
        'the e2e records the main display, and Maestro Desktop’s window did not move there: move it and resume',
      )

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
    keepDisplayAwake(child, screenLog)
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
    return new ScreenRecorder(index, rect, timeline, child, { raw, video })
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
 * The desktop run's surface: Maestro Desktop's windows, recorded from the
 * screen. The run is on one window at a time (the main window, the project's,
 * or its prototype viewer's), and every window it moves to is placed where the
 * recording crops, on top, so the video never shows anything else. Cards and
 * captions are drawn in the window the run is on.
 */
export class DesktopSurface implements Surface {
  readonly page: WindowPage
  readonly #desktop: Desktop
  readonly #screen: ScreenRecorder
  #label = MAIN
  #caption = ''
  #project: { id: string; origin: string } | null = null

  private constructor(desktop: Desktop, screen: ScreenRecorder) {
    this.#desktop = desktop
    this.#screen = screen
    this.page = new WindowPage(desktop, () => this.#label)
  }

  /** Starts recording the screen, on the app's main window. */
  static async open(
    videoDir: string,
    desktop: Desktop,
    device: string,
    log: Log,
  ): Promise<DesktopSurface> {
    return new DesktopSurface(desktop, await ScreenRecorder.open(videoDir, desktop, device, log))
  }

  get segment(): number {
    return this.#screen.segment
  }

  /** The window the run is on. */
  get label(): string {
    return this.#label
  }

  /** The app's id for the project whose window the run uses, once it has moved there. */
  get project(): string | null {
    return this.#project?.id ?? null
  }

  /**
   * Moves to the project's window, which the app shows (or already showed),
   * and answers what its maestro page runs on: its origin and the token the
   * app gave the window. The token is never logged.
   */
  async showProject(id: string): Promise<{ origin: string; token: string }> {
    const label = projectWindow(id)
    await this.#desktop.invoke('show_project', { id })
    await this.#desktop.waitForWindow(label)
    const [origin, token] = await waitUntil(
      'the project window to load maestro’s page',
      async () => {
        const answer = await this.#desktop
          .run<[string, string | null]>(
            label,
            'return [location.origin, window.__VINTA_AI_MAESTRO__?.token ?? null]',
          )
          .catch(() => undefined)
        return answer !== undefined && typeof answer[1] === 'string' && answer[1] !== ''
          ? (answer as [string, string])
          : undefined
      },
      { timeoutMs: 60_000, intervalMs: 500 },
    )
    this.#project = { id, origin }
    await this.#switch(label)
    return { origin, token }
  }

  /**
   * Opens a page of the project's maestro in its window, by route (the URL's
   * token stays out of it: the window has its own), or a prototype viewer in
   * the app's prototype window.
   */
  async goto(url: string): Promise<void> {
    const project = this.#project
    if (project === null) throw new Error('the app shows no project window yet')
    const target = new URL(url)
    if (target.origin === project.origin) {
      const route = target.hash === '' ? '#/' : target.hash
      if (SAFE_ROUTE.test(route))
        await this.#desktop.invoke('show_project', { id: project.id, route })
      else {
        await this.#desktop.invoke('show_project', { id: project.id })
        await this.#desktop.navigate(projectWindow(project.id), `${target.origin}/${route}`)
      }
      if (this.#label !== projectWindow(project.id)) await this.#switch(projectWindow(project.id))
      await this.page.waitForLoadState()
      return
    }
    if (!LOCAL.test(url)) throw new Error('the desktop run opens local pages only')
    await this.#openPrototype(project.id, url)
  }

  /**
   * Opens the prototype viewer at `url` in the app's prototype window: by
   * **Open prototype** on the session page when it is shown, as a person
   * would. WebKit may not let a scripted click open a window, so if none
   * comes, the project window navigates to the viewer, which the app routes
   * to the same prototype window.
   */
  async #openPrototype(id: string, url: string): Promise<void> {
    const label = prototypeWindow(id)
    const shown = async (): Promise<boolean> =>
      (await this.#desktop.windows()).some((window) => window.label === label)
    if (await shown()) await this.#desktop.navigate(label, url)
    else {
      const link = this.page.locator(OPEN_PROTOTYPE).filter({ visible: true }).first()
      if (this.#label === projectWindow(id) && (await link.count()) > 0)
        await link.click(5000).catch(() => {})
      const opened = await waitUntil(
        'Open prototype to show the viewer',
        async () => ((await shown()) ? true : undefined),
        { timeoutMs: 5000, intervalMs: 300 },
      ).catch(() => false)
      if (opened !== true) {
        await this.#desktop.run(projectWindow(id), `location.assign(${JSON.stringify(url)})`)
        await this.#desktop.waitForWindow(label)
      }
    }
    await this.#switch(label)
    await this.page.waitForLoadState()
  }

  async #switch(label: string): Promise<void> {
    if (this.#caption !== '') await this.#overlay(CAPTION, null, {})
    await this.#desktop.place(this.#screen.rect, label)
    this.#label = label
    if (this.#caption !== '') await this.#overlay(CAPTION, escapeHtml(this.#caption), CAPTION_STYLE)
    await sleep(600)
  }

  async #overlay(id: string, html: string | null, style: Record<string, string>): Promise<void> {
    await this.#desktop
      .run(this.#label, `(${applyOverlay.toString()})(${JSON.stringify([id, html, style])})`)
      // A window mid-navigation has no document to draw on; the overlay is decoration.
      .catch(() => {})
  }

  locate(target: Target): LocatorLike {
    return locateIn(this.page, target)
  }

  async click(target: Target | LocatorLike, timeout = 15_000): Promise<void> {
    await this.#windowLocator(target).click(timeout)
  }

  async type(target: Target | LocatorLike, text: string, delay = 12): Promise<void> {
    const locator = this.#windowLocator(target)
    await locator.click()
    await locator.fill('')
    await locator.pressSequentially(text, delay)
  }

  #windowLocator(target: Target | LocatorLike): WindowLocator {
    const locator = isLocator(target) ? target : this.locate(target)
    if (!(locator instanceof WindowLocator))
      throw new Error('the desktop surface acts only on its own windows’ locators')
    return locator
  }

  async card(title: string, subtitle = '', ms = 3500): Promise<void> {
    this.mark('card', title, ms / 1000)
    await this.#overlay(CARD, cardHtml(title, subtitle), CARD_STYLE)
    await sleep(ms)
    await this.#overlay(CARD, null, {})
  }

  async caption(text: string): Promise<void> {
    this.#caption = text
    await this.#overlay(CAPTION, text === '' ? null : escapeHtml(text), CAPTION_STYLE)
  }

  idle<T>(work: () => Promise<T>): Promise<T> {
    return this.#screen.idle(work)
  }

  mark(kind: MarkKind, label = '', seconds?: number): void {
    this.#screen.mark(kind, label, seconds)
  }

  elapsed(): number {
    return this.#screen.elapsed()
  }

  close(): Promise<string | null> {
    return this.#screen.close()
  }
}

/** Shows the project's window and attaches to the maestro behind it. */
export async function connect(
  desktop: Desktop,
  surface: DesktopSurface,
  id: string,
  project: string,
  log: Log,
): Promise<Maestro> {
  const { origin, token } = await surface.showProject(id)
  return Maestro.attach(origin, token, project, log, () => closeProject(desktop, id))
}

/**
 * What a resumed run does: adds and opens the project in the app if it is not
 * open, without showing any of it (the app's part was recorded already), then
 * moves to its window.
 */
export async function attachMaestro(
  desktop: Desktop,
  surface: DesktopSurface,
  project: string,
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
  return { maestro: await connect(desktop, surface, id, project, log), id }
}

/**
 * The app's part of the walkthrough: add the project, watch the check say it
 * is not set up, open it, and go to its window, where maestro's page is.
 * Returns the project's id in the app and the attached maestro.
 */
export async function desktopIntro(
  desktop: Desktop,
  surface: DesktopSurface,
  project: string,
  log: Log,
): Promise<{ id: string; maestro: Maestro }> {
  await surface.card(
    'Maestro Desktop',
    'One window for every project: add it, check it, open it, and hear from it when an agent is waiting',
    4500,
  )
  await surface.caption('Add the project’s folder')
  await desktop.answerNextPick(project)
  await surface.click({ css: ADD_PROJECT })
  const id = await waitUntil(
    'the app to list the project',
    async () => (await desktop.project(project))?.id,
    { timeoutMs: 30_000, intervalMs: 500 },
  )
  await surface.caption('The project check runs on its own: this project is not set up yet')
  await surface.page
    .getByText('not set up yet')
    .first()
    .waitFor({ state: 'visible', timeout: 180_000 })
  await sleep(4000)
  await surface.caption('Open it: the app starts maestro for this project and keeps it running')
  await surface.click({ css: OPEN_PROJECT })
  await surface.page.locator(GO_TO_PROJECT).first().waitFor({ state: 'visible', timeout: 180_000 })
  await sleep(2500)
  await surface.caption('Go to project: maestro’s page, in the project’s own window')
  await sleep(2500)
  await surface.click({ css: GO_TO_PROJECT })
  await surface.caption('')
  return { id, maestro: await connect(desktop, surface, id, project, log) }
}
