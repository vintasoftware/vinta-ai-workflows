/**
 * The prototype conversation's wire (§22.4–22.5): what the Maestro tab in
 * prototype-lab's viewer sends, and what the `ui` answers. Zod only, so the
 * browser bundle and the tab package can mirror it.
 *
 * A message is the person's text plus **references**: what they were looking
 * at, read from prototype-lab's `PrototypeLabApi`. Every field is bounded,
 * because the tab is a second client with its own token, and nothing it sends
 * is trusted to be small.
 */
import { z } from 'zod'

import { MAX_MESSAGE_CHARS } from './wire.ts'

/** The protocol the tab and the daemon speak. A mismatch is refused, naming the package to update. */
export const PROTOTYPE_PROTOCOL = 1

/** The header the tab declares its protocol in. */
export const PROTOCOL_HEADER = 'x-maestro-prototype-protocol'

/** The package the tab ships in, named in a `protocol_mismatch`. */
export const TAB_PACKAGE = 'vinta-ai-maestro-tab'

/** What a project's tabs module imports the tab from; `prototype_tab_missing` looks for it. */
export const TAB_IMPORT = 'vinta-ai-maestro-tab'

/** Where the tab lived until 0.11, a re-export of `vinta-ai-maestro-tab` for one release cycle. Still accepted. */
export const LEGACY_TAB_IMPORT = 'vinta-ai-maestro/prototype-lab'

const MAX_REFERENCES = 20
const MAX_PROBLEMS = 50

const id = z.string().trim().min(1).max(200)
const text = z.string().max(500)

export const ScreenReferenceSchema = z.strictObject({
  type: z.literal('screen'),
  prototype: id,
  screen: id,
  variant: id,
  label: text.nullable().default(null),
  title: text.nullable().default(null),
  /** The screen's source file, as prototype-lab reports it. */
  file: text.nullable().default(null),
  /** The version picked in the header; null is All. */
  version: id.nullable().default(null),
})

export const ComponentReferenceSchema = z.strictObject({
  type: z.literal('component'),
  screen: id,
  variant: id,
  /** The selector the viewer's URL uses for the picked component. */
  selector: z.string().trim().min(1).max(500),
  /** The `anchor()` id, when the selector starts with one. */
  anchor: id.nullable().default(null),
  /** The component's name in the tree: `Button`, `CardTitle`. */
  component: text.nullable().default(null),
  /** `file:line` from the dev server's `data-proto-src` stamp. */
  source: text.nullable().default(null),
  /** Its accessible name. Prototypes hold synthetic data only. */
  name: text.nullable().default(null),
})

export const CommentReferenceSchema = z.strictObject({
  type: z.literal('comment'),
  id,
  kind: z.enum(['spec', 'flow', 'question', 'todo']),
  status: z.enum(['open', 'resolved']).default('open'),
  title: text,
  target: id,
  screen: id.nullable().default(null),
})

export const FrameReferenceSchema = z.strictObject({
  type: z.literal('frame'),
  viewport: z.enum(['mobile', 'tablet', 'desktop']),
  width: z.number().int().positive().max(10_000).nullable().default(null),
  height: z.number().int().positive().max(10_000).nullable().default(null),
  /** `fit`, or a fixed scale. */
  zoom: z.union([z.literal('fit'), z.number().positive().max(10)]).default('fit'),
  canvas: z.boolean().default(false),
})

export const PrototypeReferenceSchema = z.discriminatedUnion('type', [
  ScreenReferenceSchema,
  ComponentReferenceSchema,
  CommentReferenceSchema,
  FrameReferenceSchema,
])
export type PrototypeReference = z.infer<typeof PrototypeReferenceSchema>

export const PrototypeMessageRequestSchema = z.strictObject({
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
  references: z.array(PrototypeReferenceSchema).max(MAX_REFERENCES).default([]),
  /** The viewer's Problems list (`prototype.issues`), which the agent cannot see. */
  problems: z.array(z.string().max(500)).max(MAX_PROBLEMS).default([]),
})
export type PrototypeMessageRequest = z.input<typeof PrototypeMessageRequestSchema>

export const ChatEntrySchema = z.strictObject({
  id: z.string(),
  from: z.enum(['person', 'agent']),
  text: z.string(),
  references: z.array(PrototypeReferenceSchema),
  problems: z.array(z.string()),
  at: z.string(),
})
export type ChatEntry = z.infer<typeof ChatEntrySchema>

export const PrototypeViewSchema = z.strictObject({
  session: z.string(),
  status: z.string(),
  /** The prototype folder, repo-relative, once the build held. */
  prototype: z.string().nullable(),
  /** The folder's slug under the prototypes directory: what `#/p/<slug>` takes. */
  slug: z.string().nullable(),
  approved_at: z.string().nullable(),
  /** Where the viewer runs, while maestro runs it (§22.3). */
  server: z.strictObject({ url: z.string(), entry: z.string() }).nullable(),
  chat: z.array(ChatEntrySchema),
  /** The person's messages no turn has carried yet. */
  queued: z.number().int().nonnegative(),
})
export type PrototypeView = z.infer<typeof PrototypeViewSchema>
