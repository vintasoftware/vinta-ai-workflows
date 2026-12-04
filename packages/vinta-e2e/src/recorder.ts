/**
 * The browser the run drives, recording one page to video.
 *
 * Each `Recorder` is one segment: a video file plus a marks file with the
 * offsets of its title cards and of the spans where agents were working.
 * `edit.ts` cuts the segments into the walkthrough with those marks. A resumed
 * run opens a new segment rather than appending to the old one.
 *
 * Pages may reach local servers only: everything this run opens is on
 * loopback, and a request anywhere else is a page doing something nobody
 * asked for.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from 'playwright'

import { type Target, textMatcher } from './scenario.ts'
import { run, sleep } from './shell.ts'

const SIZE = { width: 1440, height: 900 }
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/

export type MarkKind = 'start' | 'card' | 'idle-start' | 'idle-end' | 'note' | 'end'

export interface Mark {
  at: number
  kind: MarkKind
  label: string
  /** A card's on-screen time, which the edit keeps at normal speed. */
  seconds?: number
}

export function segmentPaths(videoDir: string, index: number): { video: string; marks: string } {
  return {
    video: join(videoDir, `segment-${index}.webm`),
    marks: join(videoDir, `segment-${index}.marks.jsonl`),
  }
}

/** The segments recorded so far, in order. */
export function recordedSegments(videoDir: string): number[] {
  if (!existsSync(videoDir)) return []
  return readdirSync(videoDir)
    .map((name) => /^segment-(\d+)\.webm$/.exec(name)?.[1])
    .filter((index): index is string => index !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
}

/**
 * The number for a new segment: past every segment a session started, finished
 * or not. A session the machine died under has a `.raw-<n>` directory and a
 * marks file but no `segment-<n>.webm`. Reusing its number truncated its marks.
 */
export function nextSegment(videoDir: string): number {
  if (!existsSync(videoDir)) return 1
  const used = readdirSync(videoDir).map((name) =>
    /^(?:segment-(\d+)\.(?:webm|marks\.jsonl)|\.raw-(\d+))$/.exec(name)?.slice(1).find(Boolean),
  )
  return Math.max(0, ...used.filter((index) => index !== undefined).map(Number)) + 1
}

/**
 * Turns what a crashed session left behind into a segment the edit can cut.
 * Playwright writes the raw video as it records, so the footage survives a
 * crash, unfinished: remuxing it gives it a length again. Its marks end where
 * the footage does, so a wait it died in is cut as idle. Returns the segments
 * it saved.
 */
export async function salvageSegments(videoDir: string, logFile: string): Promise<number[]> {
  if (!existsSync(videoDir)) return []
  const saved: number[] = []
  for (const name of readdirSync(videoDir)) {
    const index = /^\.raw-(\d+)$/.exec(name)?.[1]
    if (index === undefined) continue
    const { video, marks } = segmentPaths(videoDir, Number(index))
    if (existsSync(video)) continue
    const rawDir = join(videoDir, name)
    const raw = readdirSync(rawDir)
      .filter((file) => file.endsWith('.webm'))
      .map((file) => join(rawDir, file))
      .sort((a, b) => statSync(b).size - statSync(a).size)[0]
    if (raw === undefined) continue
    await run('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-c', 'copy', video], {
      cwd: videoDir,
      logFile,
    })
    const probe = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', video],
      { cwd: videoDir, logFile },
    )
    const length = Number(probe.stdout.trim())
    const kept = existsSync(marks) ? readFileSync(marks, 'utf8').trim() : ''
    const lines =
      kept === '' ? [JSON.stringify({ at: 0, kind: 'start', label: '' })] : kept.split('\n')
    if (!lines.some((line) => (JSON.parse(line) as Mark).kind === 'end')) {
      lines.push(JSON.stringify({ at: length, kind: 'end', label: 'salvaged after a crash' }))
    }
    writeFileSync(marks, `${lines.join('\n')}\n`)
    rmSync(raw)
    saved.push(Number(index))
  }
  return saved.sort((a, b) => a - b)
}

/**
 * One segment's clock and marks file. The browser recorder and the screen
 * recorder (`desktop.ts`) both write their segment's marks through it.
 */
export class Timeline {
  readonly #path: string
  #started = Date.now()
  #idle = false

  constructor(path: string) {
    this.#path = path
    writeFileSync(path, '')
  }

  /** Restarts the clock: for a recorder whose first frame comes after it was created. */
  restart(): void {
    this.#started = Date.now()
  }

  /** Seconds into this segment's video. */
  elapsed(): number {
    return (Date.now() - this.#started) / 1000
  }

  mark(kind: MarkKind, label = '', seconds?: number): void {
    const mark: Mark = {
      at: this.elapsed(),
      kind,
      label,
      ...(seconds === undefined ? {} : { seconds }),
    }
    appendFileSync(this.#path, `${JSON.stringify(mark)}\n`)
  }

  /** Brackets a wait on agents, which the edit fast-forwards. */
  async idle<T>(work: () => Promise<T>): Promise<T> {
    if (this.#idle) return work()
    this.#idle = true
    this.mark('idle-start')
    try {
      return await work()
    } finally {
      this.mark('idle-end')
      this.#idle = false
    }
  }
}

export class Recorder {
  readonly page: Page
  readonly #browser: Browser
  readonly #context: BrowserContext
  readonly #timeline: Timeline
  readonly #video: string
  readonly #rawDir: string
  /** This recorder's segment number, as `segmentPaths` names it. */
  readonly segment: number

  private constructor(
    browser: Browser,
    context: BrowserContext,
    page: Page,
    paths: { marks: string; video: string; rawDir: string },
    segment: number,
  ) {
    this.segment = segment
    this.#browser = browser
    this.#context = context
    this.page = page
    this.#timeline = new Timeline(paths.marks)
    this.#video = paths.video
    this.#rawDir = paths.rawDir
  }

  static async open(videoDir: string, { headed }: { headed: boolean }): Promise<Recorder> {
    const index = nextSegment(videoDir)
    const { video, marks } = segmentPaths(videoDir, index)
    const rawDir = join(videoDir, `.raw-${index}`)
    mkdirSync(rawDir, { recursive: true })
    const browser = await chromium.launch({ headless: !headed })
    const context = await browser.newContext({
      viewport: SIZE,
      deviceScaleFactor: 1,
      recordVideo: { dir: rawDir, size: SIZE },
    })
    await context.route('**/*', (route) => {
      const url = route.request().url()
      return LOCAL.test(url) || url.startsWith('data:') || url.startsWith('blob:')
        ? route.continue()
        : route.abort()
    })
    await context.addInitScript(installCursor)
    const page = await context.newPage()
    const recorder = new Recorder(browser, context, page, { marks, video, rawDir }, index)
    recorder.mark('start')
    return recorder
  }

  /** Seconds into this segment's video. */
  elapsed(): number {
    return this.#timeline.elapsed()
  }

  mark(kind: MarkKind, label = '', seconds?: number): void {
    this.#timeline.mark(kind, label, seconds)
  }

  /** Brackets a wait on agents, which the edit fast-forwards. */
  idle<T>(work: () => Promise<T>): Promise<T> {
    return this.#timeline.idle(work)
  }

  async goto(url: string): Promise<void> {
    if (!LOCAL.test(url)) throw new Error('the recorder opens local pages only')
    await this.page.goto(url, { waitUntil: 'domcontentloaded' })
  }

  locate(target: Target): Locator {
    let locator: Locator
    if ('role' in target) {
      locator = this.page.getByRole(target.role as Parameters<Page['getByRole']>[0], {
        ...(target.name === undefined ? {} : { name: textMatcher(target.name) }),
        exact: target.exact ?? false,
      })
    } else if ('text' in target)
      locator = this.page.getByText(textMatcher(target.text), { exact: target.exact ?? false })
    else if ('label' in target)
      locator = this.page.getByLabel(textMatcher(target.label), { exact: target.exact ?? false })
    else if ('placeholder' in target)
      locator = this.page.getByPlaceholder(textMatcher(target.placeholder))
    else locator = this.page.locator(target.css)
    return target.nth === undefined ? locator.first() : locator.nth(target.nth)
  }

  async click(target: Target | Locator, timeout = 15_000): Promise<void> {
    const locator = isLocator(target) ? target : this.locate(target)
    await locator.scrollIntoViewIfNeeded({ timeout })
    await locator.click({ timeout })
  }

  /** Types visibly, key by key, after clearing the field. */
  async type(target: Target | Locator, text: string, delay = 12): Promise<void> {
    const locator = isLocator(target) ? target : this.locate(target)
    await locator.scrollIntoViewIfNeeded()
    await locator.click()
    await locator.fill('')
    await locator.pressSequentially(text, { delay })
  }

  async card(title: string, subtitle = '', ms = 3500): Promise<void> {
    this.mark('card', title, ms / 1000)
    await this.#overlay(CARD, cardHtml(title, subtitle), CARD_STYLE)
    await sleep(ms)
    await this.#overlay(CARD, null, {})
  }

  /** A caption along the bottom; an empty text removes it. */
  async caption(text: string): Promise<void> {
    await this.#overlay(CAPTION, text === '' ? null : escapeHtml(text), CAPTION_STYLE)
  }

  async shot(path: string): Promise<void> {
    await this.page.screenshot({ path })
  }

  /** Closes the browser and moves the video to its segment path. */
  async close(): Promise<string | null> {
    this.mark('end')
    const video = this.page.video()
    await this.#context.close()
    await this.#browser.close()
    const raw = await video?.path()
    if (raw === undefined || !existsSync(raw)) return null
    renameSync(raw, this.#video)
    return this.#video
  }

  get rawDir(): string {
    return this.#rawDir
  }

  async #overlay(id: string, html: string | null, style: Record<string, string>): Promise<void> {
    await this.page
      .evaluate(applyOverlay, [id, html, style] as const)
      // A page mid-navigation has no document to draw on; the overlay is decoration.
      .catch(() => {})
  }
}

export const CARD = '__e2e_card'
export const CAPTION = '__e2e_caption'

export const CARD_STYLE: Record<string, string> = {
  position: 'fixed',
  inset: '0',
  zIndex: '2147483646',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  background: '#0b0d12',
  color: '#f4f5f7',
}

export const CAPTION_STYLE: Record<string, string> = {
  position: 'fixed',
  left: '50%',
  bottom: '22px',
  transform: 'translateX(-50%)',
  zIndex: '2147483645',
  pointerEvents: 'none',
  background: 'rgba(11,13,18,.88)',
  color: '#fff',
  font: '500 18px -apple-system,system-ui,sans-serif',
  padding: '10px 18px',
  borderRadius: '10px',
  maxWidth: '1100px',
  textAlign: 'center',
}

export function cardHtml(title: string, subtitle: string): string {
  return `<div style="font:600 46px -apple-system,system-ui,sans-serif;letter-spacing:-0.02em">${escapeHtml(title)}</div><div style="font:400 22px -apple-system,system-ui,sans-serif;opacity:.75;margin-top:14px;max-width:900px;text-align:center;line-height:1.4">${escapeHtml(subtitle)}</div>`
}

/**
 * Draws (or, with null, removes) a full-page overlay. Runs in the page: the
 * browser recorder passes it to Playwright, and the screen recorder sends its
 * source to the desktop window, so it may use nothing from this module.
 */
export function applyOverlay([id, html, style]: readonly [
  string,
  string | null,
  Record<string, string>,
]): void {
  document.getElementById(id)?.remove()
  if (html === null) return
  const element = document.createElement('div')
  element.id = id
  element.innerHTML = html
  Object.assign(element.style, style)
  document.documentElement.appendChild(element)
}

const isLocator = (value: Target | Locator): value is Locator =>
  typeof (value as Locator).click === 'function'

export const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c,
  )

/**
 * Runs in every page: a drawn cursor, since recorded video shows none of its
 * own. The desktop window gets its source too, so it may use nothing from this
 * module.
 */
export function installCursor(): void {
  const install = (): void => {
    if (document.getElementById('__e2e_cursor')) return
    const cursor = document.createElement('div')
    cursor.id = '__e2e_cursor'
    Object.assign(cursor.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '18px',
      height: '18px',
      marginLeft: '-3px',
      marginTop: '-2px',
      zIndex: '2147483647',
      pointerEvents: 'none',
      transition: 'left 0.35s ease, top 0.35s ease',
      background:
        "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='18' height='18' viewBox='0 0 18 18'><path d='M2 1 L2 15 L6 11 L9 17 L11 16 L8 10 L14 10 Z' fill='black' stroke='white' stroke-width='1.2'/></svg>\") no-repeat",
    })
    document.documentElement.appendChild(cursor)
    addEventListener(
      'mousemove',
      (event) => {
        cursor.style.left = `${event.clientX}px`
        cursor.style.top = `${event.clientY}px`
      },
      true,
    )
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install)
  else install()
}
