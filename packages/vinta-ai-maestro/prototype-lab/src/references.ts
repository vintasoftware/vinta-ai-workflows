/**
 * References: what the person was looking at, read from the viewer's API
 * (SPEC §22.4). Each one names things by the ids the files use — a screen id
 * and variant, a component's selector and anchor id, a comment's id — so the
 * agent can find them in the prototype folder without guessing.
 *
 * The component reference also carries the element's source `file:line`, read
 * from the `data-proto-src` stamp prototype-lab's dev server puts on every JSX
 * element. That stamp is the one fact the agent cannot work out from the files
 * alone: which of three `Button`s the person picked.
 */
import {
  type ComponentTree,
  FRAME_HEIGHT,
  type PrototypeLabApi,
  VIEWPORT_WIDTH,
} from 'vinta-prototype-lab'

import type {
  CommentReference,
  ComponentReference,
  FrameReference,
  PrototypeReference,
  ScreenReference,
} from './protocol.ts'

/** prototype-lab's own attribute names (`src/lib/source-ref.ts`), which it does not export. */
export const SOURCE_ATTRIBUTE = 'data-proto-src'
const SEPARATOR = '/'
const INDEX = '~'

const MAX_NAME = 120

/**
 * The tree path a selector names, as prototype-lab resolves it
 * (`resolveComponentSelector`, not exported): an anchor id, then component
 * names down from it; or `/` and names down from the screen. `Button~1` is the
 * second `Button` among its siblings.
 */
export function resolveSelector(tree: ComponentTree, selector: string): string | undefined {
  const fromScreen = selector.startsWith(SEPARATOR)
  const [first, ...rest] = (fromScreen ? selector.slice(SEPARATOR.length) : selector).split(
    SEPARATOR,
  )
  if (first === undefined || first === '') return undefined
  const step = (among: readonly ComponentTree['roots'][number][], part: string) => {
    const cut = part.lastIndexOf(INDEX)
    const label = cut === -1 ? part : part.slice(0, cut)
    const position = cut === -1 ? '0' : part.slice(cut + 1)
    if (!/^\d+$/.test(position)) return undefined
    return among.filter((node) => node.label === label)[Number(position)]
  }
  let node = fromScreen
    ? step(tree.roots, first)
    : [...tree.nodeByPath.values()].find((candidate) => candidate.anchorId === first)
  for (const part of rest) {
    if (node === undefined) return undefined
    node = step(node.children, part)
  }
  return node?.path
}

/** Vite names a screen's file from the project root with a leading `/`; the agent wants it repo-relative. */
export function repoPath(source: string): string {
  return source.replace(/^\/+/, '')
}

/** `prototypes/a/screens/10-home.tsx:12:4:Button` → `prototypes/a/screens/10-home.tsx:12`. */
export function sourceLine(stamp: string | null): string | null {
  if (stamp === null) return null
  const match = /^(.+?):(\d+):\d+(?::.*)?$/.exec(stamp)
  return match === null ? null : `${match[1]}:${match[2]}`
}

function accessibleName(element: Element): string | null {
  const label = element.getAttribute('aria-label') ?? element.textContent ?? ''
  const name = label.replace(/\s+/g, ' ').trim()
  return name === '' ? null : name.slice(0, MAX_NAME)
}

export function screenReference(api: PrototypeLabApi): ScreenReference | null {
  const screen = api.screen
  if (screen === undefined) return null
  return {
    type: 'screen',
    prototype: api.prototype.slug,
    screen: screen.id,
    variant: screen.variant,
    label: screen.variantLabel,
    title: screen.title,
    file: repoPath(screen.source),
    version: api.version ?? null,
  }
}

export function componentReference(api: PrototypeLabApi): ComponentReference | null {
  const selector = api.component
  if (selector === undefined || api.screen === undefined) return null
  const path = resolveSelector(api.componentTree, selector)
  const node = path === undefined ? undefined : api.componentTree.nodeByPath.get(path)
  const element = path === undefined ? undefined : api.componentTree.elementByPath.get(path)
  const stamped = element?.closest(`[${SOURCE_ATTRIBUTE}]`)?.getAttribute(SOURCE_ATTRIBUTE) ?? null
  // A selector that does not start at the screen starts at an anchor id: the nearest one above.
  const anchor = selector.startsWith(SEPARATOR) ? null : (selector.split(SEPARATOR)[0] ?? null)
  return {
    type: 'component',
    screen: api.screen.id,
    variant: api.screen.variant,
    selector,
    anchor,
    component: node?.label ?? null,
    source: sourceLine(stamped),
    name: element === undefined ? null : accessibleName(element),
  }
}

export function commentReference(
  api: PrototypeLabApi,
  id = api.selectedNoteId,
): CommentReference | null {
  if (id === undefined) return null
  const note =
    api.notes.find((candidate) => candidate.id === id) ??
    api.prototype.annotations.find((candidate) => candidate.id === id)
  if (note === undefined) return null
  return {
    type: 'comment',
    id: note.id,
    kind: note.kind,
    status: note.status ?? 'open',
    title: note.title,
    target: note.target,
    screen: note.screen ?? null,
  }
}

export function frameReference(api: PrototypeLabApi): FrameReference {
  return {
    type: 'frame',
    viewport: api.viewport,
    // With no size picked in the device toolbar, the frame is the viewport's default.
    width: api.deviceFrame?.width ?? VIEWPORT_WIDTH[api.viewport],
    height: api.deviceFrame?.height ?? FRAME_HEIGHT[api.viewport],
    zoom: api.zoom,
    canvas: api.toggles.canvas,
  }
}

/** What is on stage now: the screen, the picked component and comment, and the frame. */
export function stageReferences(api: PrototypeLabApi): PrototypeReference[] {
  return [
    screenReference(api),
    componentReference(api),
    commentReference(api),
    frameReference(api),
  ].filter((reference): reference is PrototypeReference => reference !== null)
}

/** One key per thing referred to, so the same screen picked twice is one reference. */
export function referenceKey(reference: PrototypeReference): string {
  switch (reference.type) {
    case 'screen':
      return `screen:${reference.screen}/${reference.variant}`
    case 'component':
      return `component:${reference.screen}/${reference.variant}/${reference.selector}`
    case 'comment':
      return `comment:${reference.id}`
    case 'frame':
      return `frame:${reference.viewport}/${reference.width ?? ''}x${reference.height ?? ''}`
  }
}

export function mergeReferences(
  ...lists: readonly (readonly PrototypeReference[])[]
): PrototypeReference[] {
  const seen = new Map<string, PrototypeReference>()
  for (const list of lists)
    for (const reference of list) seen.set(referenceKey(reference), reference)
  return [...seen.values()]
}

/** A chip's text. */
export function describeReference(reference: PrototypeReference): string {
  switch (reference.type) {
    case 'screen':
      return reference.variant === 'default'
        ? (reference.title ?? reference.screen)
        : `${reference.title ?? reference.screen} · ${reference.label ?? reference.variant}`
    case 'component':
      return reference.anchor !== null && reference.anchor === reference.selector
        ? `#${reference.anchor}`
        : `${reference.component ?? 'Component'} ${reference.selector}`
    case 'comment':
      return `Comment: ${reference.title}`
    case 'frame': {
      const size =
        reference.width === null || reference.height === null
          ? ''
          : ` ${reference.width}×${reference.height}`
      return `${reference.viewport}${size}${reference.canvas ? ' · canvas' : ''}`
    }
  }
}

export interface Mention {
  readonly kind: 'screen' | 'component' | 'comment'
  /** What the box gets after `@`. */
  readonly token: string
  readonly label: string
  readonly reference: PrototypeReference
}

/** What `@` offers: the prototype's screens, the anchors on this screen, and its comments. */
export function mentionCandidates(api: PrototypeLabApi): Mention[] {
  const mentions: Mention[] = []
  for (const screen of api.versionPrototype.screens) {
    mentions.push({
      kind: 'screen',
      token: screen.variant === 'default' ? screen.id : `${screen.id}.${screen.variant}`,
      label:
        screen.variant === 'default' ? screen.title : `${screen.title} · ${screen.variantLabel}`,
      reference: {
        type: 'screen',
        prototype: api.prototype.slug,
        screen: screen.id,
        variant: screen.variant,
        label: screen.variantLabel,
        title: screen.title,
        file: repoPath(screen.source),
        version: api.version ?? null,
      },
    })
  }
  if (api.screen !== undefined) {
    for (const node of preOrder(api.componentTree.roots)) {
      if (node.anchorId === undefined) continue
      const element = api.componentTree.elementByPath.get(node.path)
      const stamped =
        element?.closest(`[${SOURCE_ATTRIBUTE}]`)?.getAttribute(SOURCE_ATTRIBUTE) ?? null
      mentions.push({
        kind: 'component',
        token: node.anchorId,
        label: `${node.label} #${node.anchorId}`,
        reference: {
          type: 'component',
          screen: api.screen.id,
          variant: api.screen.variant,
          selector: node.anchorId,
          anchor: node.anchorId,
          component: node.label,
          source: sourceLine(stamped),
          name: element === undefined ? null : accessibleName(element),
        },
      })
    }
  }
  for (const note of api.notes) {
    const reference = commentReference(api, note.id)
    if (reference !== null)
      mentions.push({ kind: 'comment', token: note.id, label: note.title, reference })
  }
  return mentions
}

/** The tree top-down, the order the rail lists it in. */
function* preOrder(
  nodes: readonly ComponentTree['roots'][number][],
): Generator<ComponentTree['roots'][number]> {
  for (const node of nodes) {
    yield node
    yield* preOrder(node.children)
  }
}

/** The candidates matching what follows `@`, best first. */
export function matchMentions(candidates: readonly Mention[], query: string, limit = 8): Mention[] {
  const q = query.toLowerCase()
  const scored = candidates
    .map((mention) => {
      const token = mention.token.toLowerCase()
      const label = mention.label.toLowerCase()
      const score = token.startsWith(q) ? 0 : token.includes(q) ? 1 : label.includes(q) ? 2 : -1
      return { mention, score }
    })
    .filter((entry) => entry.score >= 0)
  scored.sort((a, b) => a.score - b.score)
  return scored.slice(0, limit).map((entry) => entry.mention)
}
