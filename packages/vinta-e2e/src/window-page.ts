/**
 * Playwright's locators, for a window of Maestro Desktop: what the desktop run
 * finds controls with, since nothing outside the app can drive a WKWebView.
 *
 * A locator is a chain of steps (a CSS selector, a role and name, a label, a
 * filter, a pick) resolved inside the window by `inWindow`, whose source the
 * e2e driver runs there (`src-tauri/src/e2e.rs`). Matching follows
 * Playwright's: a name or text matches as a case-insensitive substring after
 * whitespace is collapsed, exactly when asked, or by a regular expression. An
 * action retries until its element is there, shown, enabled and still, as
 * Playwright's auto-waiting does, then acts the way a person would: the drawn
 * cursor moves to it and the click goes out as pointer and mouse events,
 * typing key by key through the field's own value setter, so React sees both.
 */
import { installCursor } from './recorder.ts'
import { sleep } from './shell.ts'
import type { ByName, LocatorLike, PageLike, TextMatch } from './surface.ts'

/** A text to match, as it crosses into the window: a regular expression goes as its parts. */
export type Text = string | { source: string; flags: string }

export type Step =
  | { css: string }
  | { role: string; name?: Text; exact?: boolean }
  | { label: Text; exact?: boolean }
  | { text: Text; exact?: boolean }
  | { placeholder: Text; exact?: boolean }
  | { visible: boolean }
  | { hasText: Text }
  | { nth: number }
  | { and: Step[] }

/** What an in-window action answers: done, not yet (and why), or never. */
export type Outcome<T> = { ok: true; value: T } | { wait: string } | { fail: string }

export const toText = (value: TextMatch): Text =>
  typeof value === 'string' ? value : { source: value.source, flags: value.flags }

/** A locator's steps, readably, for error messages. */
export function describeSteps(steps: readonly Step[]): string {
  const text = (value: Text): string =>
    typeof value === 'string' ? JSON.stringify(value) : `/${value.source}/${value.flags}`
  return steps
    .map((step) => {
      if ('css' in step) return step.css
      if ('role' in step)
        return `role=${step.role}${step.name === undefined ? '' : `[name=${text(step.name)}${step.exact === true ? 's' : 'i'}]`}`
      if ('label' in step) return `label=${text(step.label)}`
      if ('text' in step) return `text=${text(step.text)}`
      if ('placeholder' in step) return `placeholder=${text(step.placeholder)}`
      if ('visible' in step) return `visible=${step.visible}`
      if ('hasText' in step) return `has-text=${text(step.hasText)}`
      if ('nth' in step) return `nth=${step.nth}`
      return `and(${describeSteps(step.and)})`
    })
    .join(' >> ')
}

/**
 * Runs in the window: the driver gets its source, so it may use nothing from
 * this module, only its arguments. `cursor` is `installCursor`; `pointMs` is
 * how long the drawn cursor takes to reach what it clicks.
 */
export function inWindow(cursor: () => void, pointMs = 550) {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'])
  const FROM_CONTENT = new Set([
    'button',
    'link',
    'tab',
    'heading',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'checkbox',
    'radio',
    'switch',
    'treeitem',
    'cell',
    'gridcell',
    'columnheader',
    'rowheader',
    'tooltip',
  ])
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const frame = (): Promise<void> =>
    new Promise((resolve) => requestAnimationFrame(() => resolve()))
  const norm = (value: string): string => value.replace(/\s+/g, ' ').trim()
  const matches = (value: string, want: Text, exact = false): boolean => {
    const text = norm(value)
    if (typeof want !== 'string') return new RegExp(want.source, want.flags).test(text)
    const wanted = norm(want)
    return exact ? text === wanted : text.toLowerCase().includes(wanted.toLowerCase())
  }
  const rendered = (element: Element): boolean =>
    typeof element.checkVisibility === 'function' ? element.checkVisibility() : true
  const visible = (element: Element): boolean => {
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== 'hidden'
  }
  const hiddenFromReaders = (element: Element): boolean =>
    element.closest('[aria-hidden="true"],[hidden],[inert]') !== null ||
    !rendered(element) ||
    getComputedStyle(element).visibility === 'hidden'
  const textOf = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has((node as Element).tagName)) return ''
    let text = ''
    for (const child of node.childNodes) text += textOf(child)
    return text
  }
  const inline = (element: Element): boolean =>
    getComputedStyle(element).display.startsWith('inline')
  /** An element's name from its content, as accessible-name computation takes it. */
  const contentName = (node: Node, top: boolean): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const element = node as Element
    if (SKIP.has(element.tagName) || element.getAttribute('aria-hidden') === 'true') return ''
    if (!top) {
      if (!rendered(element)) return ''
      const label = element.getAttribute('aria-label')
      if (label !== null && label.trim() !== '') return ` ${label} `
      if (element.tagName === 'IMG') return ` ${element.getAttribute('alt') ?? ''} `
    }
    let text = ''
    for (const child of element.childNodes) text += contentName(child, false)
    return inline(element) ? text : ` ${text} `
  }
  const roleOf = (element: Element): string | null => {
    const explicit = element.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit !== undefined && explicit !== '') return explicit
    const tag = element.tagName.toLowerCase()
    if (/^h[1-6]$/.test(tag)) return 'heading'
    switch (tag) {
      case 'button':
        return 'button'
      case 'a':
      case 'area':
        return element.hasAttribute('href') ? 'link' : null
      case 'input': {
        const type = (element.getAttribute('type') ?? 'text').toLowerCase()
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
        if (type === 'checkbox') return 'checkbox'
        if (type === 'radio') return 'radio'
        if (type === 'range') return 'slider'
        if (type === 'number') return 'spinbutton'
        if (type === 'search') return element.hasAttribute('list') ? 'combobox' : 'searchbox'
        if (type === 'hidden') return null
        return element.hasAttribute('list') ? 'combobox' : 'textbox'
      }
      case 'textarea':
        return 'textbox'
      case 'select':
        return (element as HTMLSelectElement).multiple || (element as HTMLSelectElement).size > 1
          ? 'listbox'
          : 'combobox'
      case 'option':
        return 'option'
      case 'nav':
        return 'navigation'
      case 'main':
        return 'main'
      case 'dialog':
        return 'dialog'
      case 'ul':
      case 'ol':
        return 'list'
      case 'li':
        return 'listitem'
      case 'table':
        return 'table'
      case 'progress':
        return 'progressbar'
      case 'img':
        return element.getAttribute('alt') === '' ? 'presentation' : 'img'
      default:
        return null
    }
  }
  const labelTexts = (element: Element): string[] => {
    const texts: string[] = []
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy !== null) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter((part): part is HTMLElement => part !== null)
        .map((part) => contentName(part, true))
      if (norm(parts.join(' ')) !== '') texts.push(parts.join(' '))
    }
    const label = element.getAttribute('aria-label')
    if (label !== null && label.trim() !== '') texts.push(label)
    const labels = (element as HTMLInputElement).labels
    if (labels !== undefined && labels !== null)
      for (const each of labels) texts.push(contentName(each, true))
    return texts
  }
  const nameOf = (element: Element, role: string): string => {
    const labelled = labelTexts(element)
    if (labelled.length > 0) return norm(labelled.join(' '))
    const tag = element.tagName
    if (tag === 'INPUT') {
      const type = (element.getAttribute('type') ?? 'text').toLowerCase()
      if (type === 'submit' || type === 'button' || type === 'reset')
        return norm(
          (element as HTMLInputElement).value ||
            (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : ''),
        )
      if (type === 'image') return norm(element.getAttribute('alt') ?? '')
    }
    if (tag === 'IMG') return norm(element.getAttribute('alt') ?? '')
    if (FROM_CONTENT.has(role)) {
      const content = norm(contentName(element, true))
      if (content !== '') return content
    }
    return norm(element.getAttribute('title') ?? element.getAttribute('placeholder') ?? '')
  }
  const order = (elements: Element[]): Element[] =>
    [...new Set(elements)].sort((a, b) =>
      a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    )
  const under = (roots: (Element | Document)[], keep: (element: Element) => boolean): Element[] =>
    order(roots.flatMap((root) => [...root.querySelectorAll('*')].filter(keep)))

  const query = (steps: Step[]): Element[] => {
    let set: (Element | Document)[] = [document]
    for (const step of steps) {
      const elements = set.filter((node): node is Element => node instanceof Element)
      if ('css' in step) set = order(set.flatMap((root) => [...root.querySelectorAll(step.css)]))
      else if ('role' in step)
        set = under(set, (element) => {
          if (roleOf(element) !== step.role || hiddenFromReaders(element)) return false
          return (
            step.name === undefined || matches(nameOf(element, step.role), step.name, step.exact)
          )
        })
      else if ('label' in step)
        set = under(set, (element) =>
          labelTexts(element).some((text) => matches(text, step.label, step.exact)),
        )
      else if ('placeholder' in step)
        set = under(set, (element) =>
          matches(element.getAttribute('placeholder') ?? '\u0000', step.placeholder, step.exact),
        )
      else if ('text' in step)
        set = under(
          set,
          (element) =>
            !SKIP.has(element.tagName) &&
            matches(textOf(element), step.text, step.exact) &&
            ![...element.children].some((child) => matches(textOf(child), step.text, step.exact)),
        )
      else if ('visible' in step)
        set = elements.filter((element) => visible(element) === step.visible)
      else if ('hasText' in step)
        set = elements.filter((element) => matches(textOf(element), step.hasText))
      else if ('nth' in step) {
        const picked = step.nth < 0 ? elements.at(step.nth) : elements[step.nth]
        set = picked === undefined ? [] : [picked]
      } else {
        const also = new Set(query(step.and))
        set = elements.filter((element) => also.has(element))
      }
    }
    return set.filter((node): node is Element => node instanceof Element)
  }

  const describe = (element: Element): string => {
    const action = element.getAttribute('data-action')
    const id = element.id === '' ? '' : `#${element.id}`
    const text = norm(textOf(element)).slice(0, 40)
    return `<${element.tagName.toLowerCase()}${id}${action === null ? '' : ` data-action="${action}"`}>${text}`
  }
  const enabled = (element: Element): boolean =>
    !(element as HTMLButtonElement).disabled &&
    element.getAttribute('aria-disabled') !== 'true' &&
    element.closest('fieldset[disabled]') === null
  const editable = (element: Element): boolean =>
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLInputElement &&
      !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'hidden'].includes(
        element.type,
      )) ||
    (element as HTMLElement).isContentEditable === true
  /** The element an action may act on now, or why not yet. */
  const actionable = (steps: Step[], forTyping: boolean): Element | string => {
    const element = query(steps)[0]
    if (element === undefined) return 'nothing matches yet'
    if (!visible(element)) return `${describe(element)} is not visible`
    if (!enabled(element)) return `${describe(element)} is disabled`
    if (forTyping && (element as HTMLInputElement).readOnly === true)
      return `${describe(element)} is read-only`
    return element
  }
  /** Scrolls `element` into view if it is not, and answers its centre once it holds still. */
  const centre = async (element: Element): Promise<{ x: number; y: number } | string> => {
    const box = element.getBoundingClientRect()
    if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth)
      element.scrollIntoView({ block: 'center', inline: 'center' })
    const before = element.getBoundingClientRect()
    await frame()
    await frame()
    const after = element.getBoundingClientRect()
    if (
      after.x !== before.x ||
      after.y !== before.y ||
      after.width !== before.width ||
      after.height !== before.height
    )
      return `${describe(element)} is still moving`
    return { x: after.left + after.width / 2, y: after.top + after.height / 2 }
  }
  const at = (x: number, y: number): Element | null =>
    typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
  const point = async (x: number, y: number): Promise<void> => {
    if (document.getElementById('__e2e_cursor') === null) cursor()
    const drawn = document.getElementById('__e2e_cursor')
    if (drawn !== null) {
      drawn.style.left = `${x}px`
      drawn.style.top = `${y}px`
    }
    await sleep(pointMs)
  }
  const press = (target: Element, x: number, y: number): void => {
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
    }
    const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent
    const pointer = (type: string, buttons: number): boolean =>
      target.dispatchEvent(
        new Pointer(type, {
          ...base,
          buttons,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        } as PointerEventInit),
      )
    const mouse = (type: string, buttons: number, detail: number): boolean =>
      target.dispatchEvent(new MouseEvent(type, { ...base, buttons, detail }))
    pointer('pointerover', 0)
    mouse('mouseover', 0, 0)
    pointer('pointermove', 0)
    mouse('mousemove', 0, 0)
    // A cancelled pointerdown suppresses the mouse events, as in a browser; the click still comes.
    const down = pointer('pointerdown', 1)
    if (down && mouse('mousedown', 1, 1)) {
      const focusable = target.closest(
        'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"],[contenteditable=""]',
      )
      if (focusable instanceof HTMLElement) focusable.focus()
    }
    const up = pointer('pointerup', 0)
    if (down && up) mouse('mouseup', 0, 1)
    mouse('click', 0, 1)
  }
  const setValue = (element: Element, value: string): void => {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : element instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype
    // The prototype's setter, not the element's: React tracks the value through the element's own.
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value)
  }
  const input = (element: Element, inputType: string, data: string | null): void => {
    element.dispatchEvent(
      new InputEvent('input', { bubbles: true, cancelable: false, inputType, data }),
    )
  }

  return {
    query,
    visible,
    describe,
    probe(steps: Step[], state: string): Outcome<null> {
      const element = query(steps)[0]
      const met =
        state === 'attached'
          ? element !== undefined
          : state === 'detached'
            ? element === undefined
            : state === 'visible'
              ? element !== undefined && visible(element)
              : element === undefined || !visible(element)
      return met ? { ok: true, value: null } : { wait: `it is not ${state} yet` }
    },
    attribute(steps: Step[], name: string): Outcome<string | null> {
      const element = query(steps)[0]
      return element === undefined
        ? { wait: 'nothing matches yet' }
        : { ok: true, value: element.getAttribute(name) }
    },
    async click(steps: Step[]): Promise<Outcome<null>> {
      const element = actionable(steps, false)
      if (typeof element === 'string') return { wait: element }
      const spot = await centre(element)
      if (typeof spot === 'string') return { wait: spot }
      const hit = at(spot.x, spot.y)
      if (hit !== null && hit !== element && !element.contains(hit))
        return { wait: `${describe(element)} is covered by ${describe(hit)}` }
      await point(spot.x, spot.y)
      const box = element.getBoundingClientRect()
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      const target = at(x, y)
      press(target !== null && element.contains(target) ? target : element, x, y)
      return { ok: true, value: null }
    },
    fill(steps: Step[], value: string): Outcome<null> {
      const element = actionable(steps, true)
      if (typeof element === 'string') return { wait: element }
      if (!editable(element)) return { fail: `${describe(element)} is not a text field` }
      ;(element as HTMLElement).focus()
      if ((element as HTMLElement).isContentEditable === true) element.textContent = value
      else setValue(element, value)
      input(
        element,
        value === '' ? 'deleteContentBackward' : 'insertText',
        value === '' ? null : value,
      )
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: null }
    },
    async type(steps: Step[], text: string, delay: number): Promise<Outcome<null>> {
      const element = actionable(steps, true)
      if (typeof element === 'string') return { wait: element }
      if (!editable(element) || (element as HTMLElement).isContentEditable === true)
        return { fail: `${describe(element)} is not a text field` }
      const field = element as HTMLInputElement
      field.focus()
      for (const char of text) {
        const key = char === '\n' ? 'Enter' : char
        const init = { key, bubbles: true, cancelable: true, composed: true }
        if (field.dispatchEvent(new KeyboardEvent('keydown', init))) {
          field.dispatchEvent(new KeyboardEvent('keypress', init))
          if (char !== '\n' || field instanceof HTMLTextAreaElement) {
            const start = field.selectionStart ?? field.value.length
            const end = field.selectionEnd ?? start
            setValue(field, field.value.slice(0, start) + char + field.value.slice(end))
            try {
              field.setSelectionRange(start + 1, start + 1)
            } catch {
              // Some input types have no selection; the value is appended all the same.
            }
            input(
              field,
              char === '\n' ? 'insertLineBreak' : 'insertText',
              char === '\n' ? null : char,
            )
          }
        }
        field.dispatchEvent(new KeyboardEvent('keyup', init))
        await sleep(delay)
      }
      return { ok: true, value: null }
    },
    select(steps: Step[], value: string): Outcome<string[]> {
      const element = actionable(steps, false)
      if (typeof element === 'string') return { wait: element }
      if (!(element instanceof HTMLSelectElement))
        return { fail: `${describe(element)} is not a select` }
      const options = [...element.options]
      const option =
        options.find((each) => each.value === value) ??
        options.find((each) => norm(each.label) === norm(value))
      if (option === undefined) return { wait: `${describe(element)} has no option ${value}` }
      setValue(element, option.value)
      input(element, 'insertReplacementText', null)
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: [option.value] }
    },
    /** A wheel turn where the cursor is: the event, then the scroll a real wheel would make. */
    wheel(deltaX: number, deltaY: number): null {
      const drawn = document.getElementById('__e2e_cursor')
      const x = drawn === null ? innerWidth / 2 : Number.parseFloat(drawn.style.left) || 0
      const y = drawn === null ? innerHeight / 2 : Number.parseFloat(drawn.style.top) || 0
      const target = at(x, y) ?? document.body
      const go = target.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaX,
          deltaY,
          clientX: x,
          clientY: y,
        }),
      )
      if (!go) return null
      const scrolls = (element: Element): boolean => {
        const style = getComputedStyle(element)
        return (
          (deltaY !== 0 &&
            /(auto|scroll|overlay)/.test(style.overflowY) &&
            element.scrollHeight > element.clientHeight) ||
          (deltaX !== 0 &&
            /(auto|scroll|overlay)/.test(style.overflowX) &&
            element.scrollWidth > element.clientWidth)
        )
      }
      let scroller: Element | null = target
      while (scroller !== null && !scrolls(scroller)) scroller = scroller.parentElement
      ;(scroller ?? document.scrollingElement ?? document.documentElement).scrollBy({
        left: deltaX,
        top: deltaY,
        behavior: 'smooth',
      })
      return null
    },
  }
}

/** Runs scripts in the app's windows: the e2e driver's `POST /eval`. */
export interface WindowScripts {
  /** Runs `script`, the body of an async function, in the window `label`. */
  run<T>(label: string, script: string, timeoutMs?: number): Promise<T>
}

/** Every script a `WindowPage` sends starts by defining `$e2e`, the in-window half. */
export const PRELUDE = `const $e2e = (${inWindow.toString()})(${installCursor.toString()});`

class Refused extends Error {}

/** One of the app's windows as a page: whichever `label()` names when it acts. */
export class WindowPage implements PageLike {
  readonly mouse: PageLike['mouse']
  readonly #scripts: WindowScripts
  readonly #label: () => string

  constructor(scripts: WindowScripts, label: () => string) {
    this.#scripts = scripts
    this.#label = label
    this.mouse = {
      wheel: async (deltaX: number, deltaY: number): Promise<void> => {
        await this.script(`return $e2e.wheel(${Number(deltaX)}, ${Number(deltaY)})`)
      },
    }
  }

  /** Runs `body` in the window with `$e2e` in scope. */
  script<T>(body: string, timeoutMs = 15_000): Promise<T> {
    return this.#scripts.run<T>(this.#label(), `${PRELUDE}\n${body}`, timeoutMs)
  }

  /**
   * Repeats `body`, which answers an `Outcome`, until it is done or refused or
   * `timeoutMs` has passed. A window that is loading can drop a script; the
   * next try reaches the page it loaded.
   */
  async until<T>(what: string, body: string, timeoutMs: number, scriptMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    let reason = ''
    for (;;) {
      try {
        const outcome = await this.script<Outcome<T>>(body, scriptMs)
        if ('ok' in outcome) return outcome.value
        if ('fail' in outcome) throw new Refused(outcome.fail)
        reason = outcome.wait
      } catch (error) {
        if (error instanceof Refused) throw new Error(`${what}: ${error.message}`)
        reason = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
      }
      if (Date.now() >= deadline)
        throw new Error(
          `timed out after ${Math.round(timeoutMs / 1000)}s waiting ${what}: ${reason}`,
        )
      await sleep(100)
    }
  }

  locator(selector: string): WindowLocator {
    return new WindowLocator(this, [{ css: selector }])
  }

  getByRole(role: string, options: ByName = {}): WindowLocator {
    return new WindowLocator(this, [roleStep(role, options)])
  }

  getByLabel(text: TextMatch, options: { exact?: boolean } = {}): WindowLocator {
    return new WindowLocator(this, [{ label: toText(text), exact: options.exact ?? false }])
  }

  getByText(text: TextMatch, options: { exact?: boolean } = {}): WindowLocator {
    return new WindowLocator(this, [{ text: toText(text), exact: options.exact ?? false }])
  }

  getByPlaceholder(text: TextMatch, options: { exact?: boolean } = {}): WindowLocator {
    return new WindowLocator(this, [{ placeholder: toText(text), exact: options.exact ?? false }])
  }

  url(): Promise<string> {
    return this.script<string>('return location.href')
  }

  async waitForLoadState(): Promise<void> {
    await this.until(
      'for the window to load',
      `return document.readyState === 'loading' ? { wait: 'it is loading' } : { ok: true, value: null }`,
      30_000,
    )
  }
}

const roleStep = (role: string, options: ByName): Step => ({
  role,
  ...(options.name === undefined ? {} : { name: toText(options.name) }),
  exact: options.exact ?? false,
})

export class WindowLocator implements LocatorLike {
  readonly steps: readonly Step[]
  readonly #page: WindowPage

  constructor(page: WindowPage, steps: readonly Step[]) {
    this.#page = page
    this.steps = steps
  }

  #then(...steps: Step[]): WindowLocator {
    return new WindowLocator(this.#page, [...this.steps, ...steps])
  }

  get #json(): string {
    return JSON.stringify(this.steps)
  }

  toString(): string {
    return describeSteps(this.steps)
  }

  first(): WindowLocator {
    return this.#then({ nth: 0 })
  }

  nth(index: number): WindowLocator {
    return this.#then({ nth: index })
  }

  filter(options: { visible?: boolean; hasText?: TextMatch }): WindowLocator {
    return this.#then(
      ...(options.visible === undefined ? [] : [{ visible: options.visible }]),
      ...(options.hasText === undefined ? [] : [{ hasText: toText(options.hasText) }]),
    )
  }

  and(other: LocatorLike): WindowLocator {
    if (!(other instanceof WindowLocator))
      throw new Error('a window locator combines only with another window locator')
    return this.#then({ and: [...other.steps] })
  }

  getByRole(role: string, options: ByName = {}): WindowLocator {
    return this.#then(roleStep(role, options))
  }

  count(): Promise<number> {
    return this.#page.script<number>(`return $e2e.query(${this.#json}).length`)
  }

  isVisible(): Promise<boolean> {
    return this.#page.script<boolean>(
      `const element = $e2e.query(${this.#json})[0]; return element !== undefined && $e2e.visible(element)`,
    )
  }

  getAttribute(name: string, timeout = 30_000): Promise<string | null> {
    return this.#page.until(
      `for ${this}`,
      `return $e2e.attribute(${this.#json}, ${JSON.stringify(name)})`,
      timeout,
    )
  }

  async waitFor(options: {
    state: 'attached' | 'detached' | 'visible' | 'hidden'
    timeout?: number
  }): Promise<void> {
    await this.#page.until(
      `for ${this} to be ${options.state}`,
      `return $e2e.probe(${this.#json}, ${JSON.stringify(options.state)})`,
      options.timeout ?? 30_000,
    )
  }

  async click(timeout = 15_000): Promise<void> {
    await this.#page.until(`to click ${this}`, `return await $e2e.click(${this.#json})`, timeout)
  }

  async fill(value: string, timeout = 30_000): Promise<void> {
    await this.#page.until(
      `to fill ${this}`,
      `return $e2e.fill(${this.#json}, ${JSON.stringify(value)})`,
      timeout,
    )
  }

  async pressSequentially(text: string, delay = 12, timeout = 30_000): Promise<void> {
    await this.#page.until(
      `to type into ${this}`,
      `return await $e2e.type(${this.#json}, ${JSON.stringify(text)}, ${Number(delay)})`,
      timeout,
      30_000 + [...text].length * (delay + 20),
    )
  }

  selectOption(value: string, timeout = 30_000): Promise<string[]> {
    return this.#page.until(
      `to select ${JSON.stringify(value)} in ${this}`,
      `return $e2e.select(${this.#json}, ${JSON.stringify(value)})`,
      timeout,
    )
  }
}
