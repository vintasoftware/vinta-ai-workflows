/**
 * §24's half of the wire: what the page reads about a stage's share and the
 * four requests that move it. Zod only, so the `ui` can import it.
 */
import { z } from 'zod'

export const SHARE_STAGES = ['spec', 'prototype', 'architecture', 'plan'] as const
export type ShareStage = (typeof SHARE_STAGES)[number]

/** Printed when `gh` is not on PATH. Maestro never installs it. */
export const GH_INSTALL =
  'Install the GitHub CLI from https://cli.github.com (on macOS: brew install gh), run gh auth login, then press Open pull request again.'

export const SHARE_ACTIONS = ['branch', 'commit', 'push', 'pull_request'] as const

export const ShareViewSchema = z.strictObject({
  stage: z.enum(SHARE_STAGES),
  /** Repo-relative paths the commit takes, as they stand on disk now. Empty: nothing to share yet. */
  paths: z.array(z.string()),
  /** False when the project is not a git repository. */
  repo: z.boolean(),
  remote: z.string().nullable(),
  gh: z.boolean(),
  install: z.string(),
  /** The share of the stage this one builds on, when it has a branch. */
  parent: z.strictObject({ session: z.string(), stage: z.enum(SHARE_STAGES), branch: z.string() }).nullable(),
  suggested: z.strictObject({ branch: z.string(), base: z.string(), message: z.string(), title: z.string() }),
  share: z
    .strictObject({
      branch: z.string(),
      base: z.string(),
      /** The branch's tip, or null when it was deleted outside maestro. */
      tip: z.string().nullable(),
      commits: z.number().int().nonnegative(),
      /** The stage's files differ from what the branch holds. */
      pending: z.boolean(),
      pushed: z.boolean(),
      pr: z.strictObject({ url: z.string(), number: z.number().int().nullable(), draft: z.boolean() }).nullable(),
      /** The host's compare page, for opening the PR by hand. GitHub remotes only. */
      compare: z.string().nullable(),
    })
    .nullable(),
  /** The last refused action, with git's or gh's words, redacted. Held in memory only. */
  last_error: z.strictObject({ action: z.enum(SHARE_ACTIONS), code: z.string(), detail: z.string() }).nullable(),
})
export type ShareView = z.infer<typeof ShareViewSchema>

export const ShareBranchRequestSchema = z.strictObject({
  branch: z.string().trim().min(1).max(200),
  base: z.string().trim().min(1).max(200),
})
export const ShareCommitRequestSchema = z.strictObject({ message: z.string().trim().min(1).max(2000) })
export const SharePullRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(256),
  draft: z.boolean().default(true),
})
export type ShareBranchRequest = z.infer<typeof ShareBranchRequestSchema>
export type ShareCommitRequest = z.infer<typeof ShareCommitRequestSchema>
export type SharePullRequest = z.input<typeof SharePullRequestSchema>

