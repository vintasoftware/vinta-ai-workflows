/**
 * `GET /api/attention` (SPEC §9.1, §10): what is waiting on a person across every run and
 * authoring session the `ui` serves. maestro's page reads the same projection over its
 * server-sent stream; React Native has no `EventSource`, so the app reads the snapshot.
 *
 * Errors read as maestro's web clients' do (`<route>: daemon answered <status>`), so `statusOf`
 * tells a revoked device from an unreachable daemon here too.
 */
import type { AttentionItem, AttentionReason } from '../../../vinta-ai-maestro/src/attention/attention.ts'
import { AttentionSnapshotSchema } from '../../../vinta-ai-maestro/src/attention/wire.ts'

/** `feed.ts`'s `AttentionEntry`, restated: that file reads the journal and Node's timers. */
export interface AttentionEntry extends AttentionItem {
  readonly reason: AttentionReason
}

export interface AttentionClient {
  /** Every item the feed holds, open or settled. */
  snapshot(): Promise<readonly AttentionEntry[]>
}

const PATH = '/api/attention'

export function createAttentionClient(origin: string, token: string): AttentionClient {
  return {
    async snapshot() {
      const response = await fetch(`${origin}${PATH}`, { headers: { authorization: `Bearer ${token}` } })
      if (!response.ok) throw new Error(`${PATH}: daemon answered ${response.status}`)
      const parsed = AttentionSnapshotSchema.safeParse(await response.json())
      if (!parsed.success) throw new Error(`${PATH}: response did not match the daemon schema`)
      return parsed.data.items
    },
  }
}
