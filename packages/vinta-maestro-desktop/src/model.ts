/**
 * The shapes the shell works with, and synthetic data in them.
 *
 * None of these exist in maestro yet. `Project` is one entry of the app's registry plus what the
 * shell knows about its `ui` child; `AttentionItem` is one row of the `/api/attention` feed the
 * evaluation proposes; `Check` is one line of `doctor --json`. Everything here is made up: no real
 * project, path, person or run.
 */

/** Where the project's `ui` runs. */
export type ProjectKind = 'local' | 'wsl' | 'remote'

/**
 * What the shell knows about a project's `ui`.
 *
 * - `ready`: its `ui` child is up and the handshake finished.
 * - `starting`: the child is spawned, no handshake yet.
 * - `closed`: in the registry, no `ui`. Its runs keep going unwatched.
 * - `needs_setup`: no `.vinta-ai-workflows.yaml` or no skills; nothing to start.
 * - `failed`: the child exited before or after the handshake.
 * - `served_elsewhere`: another `ui` holds the project (one `ui` per project).
 */
export type ProjectState = 'ready' | 'starting' | 'closed' | 'needs_setup' | 'failed' | 'served_elsewhere'

export interface Project {
  id: string
  name: string
  kind: ProjectKind
  /** As shown: home-relative for a local folder, the Linux path for WSL, the tunnel for remote. */
  path: string
  /** WSL only. */
  distro?: string
  state: ProjectState
  liveRuns: number
  liveSessions: number
  lastOpened: string
}

export const PROJECTS: readonly Project[] = [
  { id: 'storefront', name: 'storefront', kind: 'local', path: '~/code/storefront', state: 'ready', liveRuns: 1, liveSessions: 1, lastOpened: 'now' },
  { id: 'billing-api', name: 'billing-api', kind: 'local', path: '~/code/billing-api', state: 'ready', liveRuns: 2, liveSessions: 0, lastOpened: 'now' },
  { id: 'docs-site', name: 'docs-site', kind: 'local', path: '~/code/docs-site', state: 'closed', liveRuns: 1, liveSessions: 0, lastOpened: 'yesterday' },
  { id: 'data-pipeline', name: 'data-pipeline', kind: 'wsl', path: '/home/dev/data-pipeline', distro: 'Ubuntu-24.04', state: 'ready', liveRuns: 1, liveSessions: 0, lastOpened: 'now' },
  { id: 'ml-training', name: 'ml-training', kind: 'remote', path: 'devbox, over an SSH tunnel', state: 'ready', liveRuns: 0, liveSessions: 0, lastOpened: 'now' },
]

/** The project the add flow walks through: already set up. Not in the registry until it is added. */
export const NEW_PROJECT: Project = {
  id: 'checkout-service',
  name: 'checkout-service',
  kind: 'local',
  path: '~/code/checkout-service',
  state: 'starting',
  liveRuns: 0,
  liveSessions: 0,
  lastOpened: 'now',
}

/** The project the setup flow walks through: a repository with no config and no skills. */
export const UNPREPARED_PROJECT: Project = {
  id: 'mobile-app',
  name: 'mobile-app',
  kind: 'local',
  path: '~/code/mobile-app',
  state: 'needs_setup',
  liveRuns: 0,
  liveSessions: 0,
  lastOpened: 'now',
}

/**
 * The feed's vocabulary. A notification says one of these plus ids, never text an agent or a
 * person wrote (the evaluation's rule: no project content on the lock screen).
 */
export type AttentionKind =
  | 'question'
  | 'gate_failed'
  | 'interview_round'
  | 'plan_review'
  | 'architecture_review'
  | 'prototype_feedback'
  | 'session_stalled'
  | 'run_failed'

export const ATTENTION_TEXT: Record<AttentionKind, string> = {
  question: 'A question is waiting for you',
  gate_failed: 'A gate failed',
  interview_round: 'An interview round is waiting',
  plan_review: 'A plan is waiting for review',
  architecture_review: 'An architecture is waiting for review',
  prototype_feedback: 'A prototype is waiting for feedback',
  session_stalled: 'A session stalled',
  run_failed: 'A run failed',
}

export interface AttentionItem {
  id: string
  project: string
  kind: AttentionKind
  /** Ids only: a run and node, or a session. */
  ref: string
  /** The route the page opens at. Never carries a token. */
  route: string
  age: string
}

export const ATTENTION: readonly AttentionItem[] = [
  { id: 'a1', project: 'storefront', kind: 'question', ref: 'run r-1203-a1 · node p3', route: '#/runs/r-1203-a1/nodes/p3', age: '4 min' },
  { id: 'a2', project: 'storefront', kind: 'interview_round', ref: 'session spec-1203-7c2e', route: '#/authoring/spec-1203-7c2e', age: '22 min' },
  { id: 'a3', project: 'billing-api', kind: 'gate_failed', ref: 'run r-1203-b7 · node p2', route: '#/runs/r-1203-b7/nodes/p2', age: '9 min' },
  { id: 'a4', project: 'data-pipeline', kind: 'plan_review', ref: 'plan export-jobs', route: '#/plans/export-jobs', age: '1 h' },
]

/** WSL projects exist on Windows only. */
export function projectsOn(platform: 'macos' | 'windows' | 'linux'): Project[] {
  return PROJECTS.filter((project) => project.kind !== 'wsl' || platform === 'windows')
}

export function attentionOn(platform: 'macos' | 'windows' | 'linux'): AttentionItem[] {
  const visible = new Set(projectsOn(platform).map((project) => project.id))
  return ATTENTION.filter((item) => visible.has(item.project))
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'running' | 'pending'

/** One line of the project check (`doctor --json`, plus what only the shell can see). */
export interface Check {
  id: string
  label: string
  status: CheckStatus
  detail?: string
}

/** Runs as maestro's page lists them; only as much as the mocked page draws. */
export interface RunRow {
  id: string
  plan: string
  state: 'running' | 'waiting' | 'done' | 'failed'
  phases: string
  started: string
}

export const RUNS: readonly RunRow[] = [
  { id: 'r-1203-a1', plan: 'saved-carts', state: 'waiting', phases: '2 of 5', started: '09:12' },
  { id: 'r-1202-f4', plan: 'gift-cards', state: 'done', phases: '4 of 4', started: 'yesterday' },
  { id: 'r-1130-c9', plan: 'tax-rounding', state: 'done', phases: '3 of 3', started: '30 Nov' },
]

export const APP_VERSION = '0.12.0'
