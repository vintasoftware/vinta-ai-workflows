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
