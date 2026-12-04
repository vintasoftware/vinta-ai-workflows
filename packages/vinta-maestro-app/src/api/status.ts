/**
 * Statuses to tones and labels, the same tables as the page's `ui/src/status.ts`.
 *
 * That module can't be imported here: it reaches the DAG editor's index, which registers a Web
 * Component. The labels come from the editor's `strings.ts`, which imports only types, so a
 * renamed status label still changes in one place.
 */
import type { NodeStatus, RunStatus } from '../../../vinta-ai-maestro/src/journal/events.ts'
import { DEFAULT_STRINGS } from '../../../vinta-dag-editor/src/strings.ts'
import type { Tone } from '../theme'

export type { NodeStatus, RunStatus }

const NODE_TONES: Readonly<Record<NodeStatus, Tone>> = {
  pending: 'idle',
  running: 'active',
  waiting_on_capacity: 'wait',
  awaiting_human: 'attention',
  blocked: 'idle',
  done: 'ok',
  failed: 'error',
}

const RUN_TONES: Readonly<Record<RunStatus, Tone>> = {
  running: 'active',
  done: 'ok',
  failed: 'error',
  paused: 'wait',
  cancelled: 'idle',
  interrupted: 'attention',
}

const RUN_LABELS: Readonly<Record<RunStatus, string>> = {
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  paused: 'Paused',
  cancelled: 'Stopped',
  interrupted: 'Interrupted',
}

export const nodeTone = (status: NodeStatus): Tone => NODE_TONES[status]
export const runTone = (status: RunStatus): Tone => RUN_TONES[status]
export const nodeLabel = (status: NodeStatus): string => DEFAULT_STRINGS.status[status]
export const runLabel = (status: RunStatus): string => RUN_LABELS[status]
