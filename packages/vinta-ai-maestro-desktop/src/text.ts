/** Words the window shows for the Rust side's states. */
import type { AttentionItem, ProjectKind, ProjectState, ProjectView } from './bridge.ts'

/** The badge tone and words per state, matching the prototype. */
export const STATE: Record<ProjectState, { label: string; tone: 'ok' | 'active' | 'idle' | 'error' | 'wait' }> = {
  ready: { label: 'Open', tone: 'ok' },
  starting: { label: 'Starting', tone: 'active' },
  closed: { label: 'Closed', tone: 'idle' },
  failed: { label: 'Stopped', tone: 'error' },
  served_elsewhere: { label: 'Open in a terminal', tone: 'wait' },
}

/** The badge that says where a project's `ui` runs; none for this machine. */
export const KIND: Record<ProjectKind, string | null> = { local: null, wsl: 'WSL', remote: 'Remote' }

/** The line under a project's name in the sidebar. */
export function projectLine(project: ProjectView): string {
  switch (project.state) {
    case 'ready':
      return project.waiting > 0 ? `${project.waiting} waiting on you` : 'Open'
    case 'starting':
      return 'Starting…'
    case 'closed':
      return project.kind === 'remote' ? 'Not connected' : 'Closed'
    case 'failed':
      return 'Stopped'
    case 'served_elsewhere':
      return 'Open in a terminal'
  }
}

/** What an item is about: `node p3 in run r1`, `session s2`. Ids only. */
export function itemRef(item: AttentionItem): string {
  const { runId, nodeId, authoringId } = item.scope
  if (authoringId !== undefined) return `session ${authoringId}`
  if (nodeId !== undefined && runId !== undefined) return `node ${nodeId} in run ${runId}`
  if (runId !== undefined) return `run ${runId}`
  return ''
}

/** The reason, with its first letter up: the feed's fixed vocabulary. */
export function itemTitle(item: AttentionItem): string {
  return item.reason.charAt(0).toUpperCase() + item.reason.slice(1)
}

export function age(since: number, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - since) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h`
  return `${Math.round(hours / 24)} d`
}

export function lastOpened(at: number | null, now: number = Date.now()): string {
  if (at === null) return 'Never'
  const days = Math.floor((now - at) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return `${days} days ago`
}
