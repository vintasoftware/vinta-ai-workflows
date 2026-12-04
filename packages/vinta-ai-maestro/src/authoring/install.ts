/**
 * §21.6's install step: putting the bootstrap skills into the project, from
 * the page, when the `ui` was started with a `vinta-ai-workflows` CLI it may run.
 *
 * Maestro Desktop carries that CLI inside its runtime (it has no dependencies)
 * and points `VINTA_AI_WORKFLOWS_CLI` at it when it starts a `ui`. A `ui`
 * started any other way has none, and the page prints the `npx` command
 * instead, as it always has.
 *
 * - **Shown before it writes.** The page asks for the dry run first and shows
 *   what the CLI would write. Only a second request, which the person makes
 *   by confirming, runs it for real.
 * - **`--copy`, always.** A symlink would point into the app's bundle, or
 *   into the copy of it inside a WSL distro, and break on the next update.
 * - **Every value is an argument.** `execFile` on the Node that runs maestro,
 *   no shell; the tool is one of {@link INSTALL_TOOLS} and the target is the
 *   project this `ui` serves.
 * - The CLI's own output is what the page shows. It names paths inside the
 *   project and nothing else; it is not logged.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import type { InstallTool } from './wire.ts'

/** The environment variable Maestro Desktop sets on the `ui`s it starts. */
export const WORKFLOWS_CLI_ENV = 'VINTA_AI_WORKFLOWS_CLI'

/** Long enough to copy every bootstrap skill on a slow disk; short enough that a hang reads as one. */
const INSTALL_TIMEOUT_MS = 120_000

/** The CLI this `ui` may run, from its environment: an absolute path to a file that exists, or null. */
export function workflowsCliFrom(env: NodeJS.ProcessEnv): string | null {
  const path = env[WORKFLOWS_CLI_ENV]
  if (path === undefined || path === '' || !isAbsolute(path) || !existsSync(path)) return null
  return path
}

export interface InstallResult {
  /** Whether the CLI exited cleanly. */
  readonly ok: boolean
  /** Its stdout, then its stderr: what it did or would do, and why it stopped. */
  readonly output: string
}

export type RunFile = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number },
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>

const runFile: RunFile = (file, args, options) =>
  new Promise((resolve) => {
    execFile(file, args, { ...options, windowsHide: true }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })

/** `install --tool <tool> --target <repo> --copy`, as a dry run unless `apply`. */
export async function runInstall(options: {
  readonly cli: string
  readonly repoDir: string
  readonly tool: InstallTool
  readonly apply: boolean
  readonly run?: RunFile
}): Promise<InstallResult> {
  const args = [options.cli, 'install', '--tool', options.tool, '--target', options.repoDir, '--copy', ...(options.apply ? [] : ['--dry-run'])]
  const done = await (options.run ?? runFile)(process.execPath, args, { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
  const output = [done.stdout.trim(), done.stderr.trim()].filter((part) => part !== '').join('\n')
  return { ok: done.code === 0, output }
}
