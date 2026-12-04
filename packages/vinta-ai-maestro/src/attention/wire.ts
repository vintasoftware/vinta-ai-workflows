/**
 * `/api/attention`'s wire shapes (§10), for whoever reads them: the page,
 * Maestro Desktop, the tests. Pure — the browser bundles this file.
 */
import { z } from 'zod'
import { ATTENTION_KINDS, ATTENTION_REASONS, type AttentionScope } from './attention.ts'

/** Present keys only, as `exactOptionalPropertyTypes` reads `AttentionScope`. */
const ScopeSchema = z
  .object({
    runId: z.string().optional(),
    nodeId: z.string().optional(),
    authoringId: z.string().optional(),
  })
  .transform(
    ({ runId, nodeId, authoringId }): AttentionScope => ({
      ...(runId === undefined ? {} : { runId }),
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(authoringId === undefined ? {} : { authoringId }),
    }),
  )

export const AttentionEntrySchema = z.object({
  key: z.string(),
  kind: z.enum(ATTENTION_KINDS),
  scope: ScopeSchema,
  since: z.number(),
  route: z.string(),
  open: z.boolean(),
  reason: z.enum(ATTENTION_REASONS),
})

export const AttentionSnapshotSchema = z.object({ items: z.array(AttentionEntrySchema) })

export const AttentionChangeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('opened'), item: AttentionEntrySchema }),
  z.object({ type: z.literal('closed'), key: z.string() }),
])

/** One `change` event on `/api/attention/events`. */
export const AttentionChangesSchema = z.object({ changes: z.array(AttentionChangeSchema) })
