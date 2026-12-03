/**
 * `prototype:` links in the agent's replies (SPEC §22.4), and references in the
 * person's own messages: both move the viewer through its API.
 *
 * `prototype:?screen=review&variant=empty&component=confirm-booking&viewport=mobile`
 * shows a screen state, picks a component and switches the viewport;
 * `prototype:?note=<id>` opens a comment. A link to something the prototype
 * does not have is reported as such and moves nothing.
 */
import type { PrototypeLabApi } from 'vinta-prototype-lab'

import type { PrototypeReference, Viewport } from './protocol.ts'

export interface PrototypeLink {
  readonly screen?: string
  readonly variant?: string
  readonly component?: string
  readonly viewport?: Viewport
  readonly note?: string
}

const VIEWPORTS: ReadonlySet<string> = new Set(['mobile', 'tablet', 'desktop'])

/** The link's target, or null when `href` is not a `prototype:` link or names nothing. */
export function parsePrototypeLink(href: string): PrototypeLink | null {
  if (!href.startsWith('prototype:')) return null
  const query = href.slice('prototype:'.length).replace(/^\/*\??/, '')
  const params = new URLSearchParams(query)
  const link: { -readonly [K in keyof PrototypeLink]: PrototypeLink[K] } = {}
  const read = (name: string): string | undefined => {
    const value = params.get(name)?.trim()
    return value === undefined || value === '' ? undefined : value
  }
  const screen = read('screen')
  const variant = read('variant')
  const component = read('component')
  const viewport = read('viewport')
  const note = read('note')
  if (screen !== undefined) link.screen = screen
  if (variant !== undefined) link.variant = variant
  if (component !== undefined) link.component = component
  if (viewport !== undefined && VIEWPORTS.has(viewport)) link.viewport = viewport as Viewport
  if (note !== undefined) link.note = note
  return Object.keys(link).length === 0 ? null : link
}

/** Why a link cannot be followed, or null when it can. */
export function missingTarget(api: PrototypeLabApi, link: PrototypeLink): string | null {
  const screens = api.versionPrototype.screens
  if (link.screen !== undefined) {
    const states = screens.filter((screen) => screen.id === link.screen)
    if (states.length === 0) return `no screen "${link.screen}"`
    if (link.variant !== undefined && !states.some((screen) => screen.variant === link.variant)) {
      return `no state "${link.variant}" of "${link.screen}"`
    }
  }
  if (link.note !== undefined && !api.prototype.annotations.some((note) => note.id === link.note)) {
    return `no comment "${link.note}"`
  }
  return null
}

/** Moves the viewer to what the link names. False when the prototype does not have it. */
export function followLink(api: PrototypeLabApi, link: PrototypeLink): boolean {
  if (missingTarget(api, link) !== null) return false
  if (link.note !== undefined) {
    const note = api.prototype.annotations.find((candidate) => candidate.id === link.note)
    // A comment's pick holds only while its screen is on stage: show it first, in the same handler.
    if (link.screen === undefined && note?.screen !== undefined && note.screen !== api.screenId)
      api.showScreen(note.screen)
  }
  if (link.screen !== undefined) {
    const variant = link.variant ?? 'default'
    if (link.screen !== api.screenId || variant !== api.variant)
      api.showScreen(link.screen, variant)
  }
  if (link.viewport !== undefined) api.setViewport(link.viewport)
  if (link.component !== undefined) api.pickComponent(link.component)
  if (link.note !== undefined) api.selectNote(link.note)
  if (api.toggles.canvas) api.setToggle('canvas', false)
  return true
}

/** The link a reference in a sent message stands for, so its chip moves the viewer too. */
export function linkFor(reference: PrototypeReference): PrototypeLink {
  switch (reference.type) {
    case 'screen':
      return { screen: reference.screen, variant: reference.variant }
    case 'component':
      return { screen: reference.screen, variant: reference.variant, component: reference.selector }
    case 'comment':
      return reference.screen === null
        ? { note: reference.id }
        : { screen: reference.screen, note: reference.id }
    case 'frame':
      return { viewport: reference.viewport }
  }
}

const LINK = /(\[[^\]]+\]\([^)\s]+\))/
const STRONG = /\*\*([^*]+)\*\*/g
const FENCE = /^\s*(```|~~~)/

/**
 * Splits bold around the links inside it, so the reply renders them.
 *
 * prototype-lab's `Markdown` reads `**…**` as one token and never looks inside,
 * so `**[Delete button](prototype:?component=delete-todo):**` reached the
 * person as raw markdown with nothing to click. Here it becomes
 * `[Delete button](prototype:?component=delete-todo)**:**`: the link loses its
 * weight and keeps working. Fenced code is left as written.
 */
export function unnestLinks(markdown: string): string {
  let fenced = false
  return markdown
    .split('\n')
    .map((line) => {
      if (FENCE.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced) return line
      return line.replace(STRONG, (whole, inner: string) =>
        LINK.test(inner)
          ? inner
              .split(LINK)
              .map((part) => (part === '' || LINK.test(part) ? part : embolden(part)))
              .join('')
          : whole,
      )
    })
    .join('\n')
}

/** `**part**`, with any space at its ends left outside the markers. */
function embolden(part: string): string {
  const text = part.trim()
  if (text === '') return part
  const start = part.indexOf(text)
  return `${part.slice(0, start)}**${text}**${part.slice(start + text.length)}`
}

/** One run of a link's text, with the emphasis its markers asked for. */
export interface LinkTextPart {
  readonly kind: 'text' | 'strong' | 'em' | 'code'
  readonly text: string
}

const LINK_TEXT_TOKEN = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_)/

/**
 * The emphasis inside a link's text, as runs.
 *
 * prototype-lab's `Markdown` puts a link's text in as written, so
 * `[**New list**](prototype:?screen=list)` reached the person reading
 * `**New list**`. Its own inline grammar, applied one level down: bold, italic
 * and code. Text with no markers is one plain run.
 */
export function linkTextParts(text: string): LinkTextPart[] {
  return text
    .split(LINK_TEXT_TOKEN)
    .filter((part) => part !== '')
    .map((part): LinkTextPart => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return { kind: 'code', text: part.slice(1, -1) }
      if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return { kind: 'strong', text: part.slice(2, -2) }
      if (part.length > 2 && ((part.startsWith('*') && part.endsWith('*')) || (part.startsWith('_') && part.endsWith('_')))) {
        return { kind: 'em', text: part.slice(1, -1) }
      }
      return { kind: 'text', text: part }
    })
}
