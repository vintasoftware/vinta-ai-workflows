/**
 * What the tab and maestro's daemon say to each other (SPEC §22.4–22.5).
 *
 * A mirror of maestro's `src/authoring/prototype-wire.ts`, as plain types: the tab runs
 * in the project's Vite with nothing but React and prototype-lab, so it does
 * not import the daemon's zod schemas. `tests/protocol.test.ts` parses what
 * this side builds with those schemas, so the two cannot drift apart
 * unnoticed. The daemon a tab talks to may still be another maestro release
 * than the project's `vinta-ai-maestro-tab`, which is what the protocol check is for.
 */

/** Bumped with every change maestro must refuse an older tab for. */
export const PROTOTYPE_PROTOCOL = 1

export const PROTOCOL_HEADER = 'x-maestro-prototype-protocol'

/** The package to update on a protocol mismatch. */
export const PACKAGE_NAME = 'vinta-ai-maestro-tab'

/** What a project's tabs module imports this tab from. */
export const TAB_IMPORT = 'vinta-ai-maestro-tab'

export type Viewport = 'mobile' | 'tablet' | 'desktop'

export interface ScreenReference {
  readonly type: 'screen'
  readonly prototype: string
  readonly screen: string
  readonly variant: string
  readonly label: string | null
  readonly title: string | null
  readonly file: string | null
  readonly version: string | null
}

export interface ComponentReference {
  readonly type: 'component'
  readonly screen: string
  readonly variant: string
  readonly selector: string
  readonly anchor: string | null
  readonly component: string | null
  readonly source: string | null
  readonly name: string | null
}

export interface CommentReference {
  readonly type: 'comment'
  readonly id: string
  readonly kind: 'spec' | 'flow' | 'question' | 'todo'
  readonly status: 'open' | 'resolved'
  readonly title: string
  readonly target: string
  readonly screen: string | null
}

export interface FrameReference {
  readonly type: 'frame'
  readonly viewport: Viewport
  readonly width: number | null
  readonly height: number | null
  readonly zoom: 'fit' | number
  readonly canvas: boolean
}

export type PrototypeReference =
  | ScreenReference
  | ComponentReference
  | CommentReference
  | FrameReference

export interface MessageRequest {
  readonly text: string
  readonly references: readonly PrototypeReference[]
  readonly problems: readonly string[]
}

export interface ChatEntry {
  readonly id: string
  readonly from: 'person' | 'agent'
  readonly text: string
  readonly references: readonly PrototypeReference[]
  readonly problems: readonly string[]
  readonly at: string
}

/** Maestro's authoring statuses, as far as the tab tells them apart. */
export type SessionStatus =
  | 'starting'
  | 'working'
  | 'awaiting_answers'
  | 'awaiting_review'
  | 'awaiting_feedback'
  | 'interrupted'
  | 'stalled'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface PrototypeView {
  readonly session: string
  readonly status: SessionStatus
  readonly prototype: string | null
  readonly slug: string | null
  readonly approved_at: string | null
  readonly server: { readonly url: string; readonly entry: string } | null
  readonly chat: readonly ChatEntry[]
  readonly queued: number
}

/** The cap maestro puts on one message, mirrored so the box can say so before sending. */
export const MAX_MESSAGE_CHARS = 8_000

/** The cap on references per message. */
export const MAX_REFERENCES = 20
