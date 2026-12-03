/**
 * The port a project's `ui` listens on when nobody named one (§10).
 *
 * It used to be 0, an OS-assigned port, so every start was a new origin — and
 * everything a browser keys by origin reset with it: notification permission,
 * the inbox and its delivered keys in `localStorage`, an installed PWA. Now it
 * is derived from the project's path, so the same project comes back on the
 * same origin, and two projects almost never collide.
 *
 * - **Deterministic.** A hash of the project's real path, into a fixed range
 *   well above the common development ports.
 * - **Never fatal.** When that port is taken — by another project that hashed
 *   near it, or by anything else — the next few in the range are tried, then an
 *   OS-assigned one. A `ui` that could not get its usual port still starts.
 * - **Overridable.** `--port <n>` (and `--port 0` for the old behaviour), or
 *   `VINTA_AI_MAESTRO_UI_PORT` for a person who wants one number everywhere.
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

export const UI_PORT_ENV = 'VINTA_AI_MAESTRO_UI_PORT'

/** The range stable ports are drawn from: above the usual dev servers, below the ephemeral range. */
export const UI_PORT_BASE = 47_100
export const UI_PORT_SPAN = 800

/** How many neighbours of the stable port are tried before falling back to an OS-assigned one. */
const NEIGHBOURS = 4

/** The project's stable port. The same path gives the same port on every start. */
export function stablePortFor(repoPath: string): number {
  let real = repoPath
  try {
    real = realpathSync(repoPath)
  } catch {
    // A path that does not resolve still hashes; `ui` refuses it elsewhere.
  }
  const digest = createHash('sha256').update(real).digest()
  return UI_PORT_BASE + (digest.readUInt32BE(0) % UI_PORT_SPAN)
}

/**
 * The ports to try, in order, ending with 0. A valid `VINTA_AI_MAESTRO_UI_PORT`
 * replaces the stable port (and its neighbours); an invalid one is ignored.
 */
export function uiPortCandidates(repoPath: string, env: NodeJS.ProcessEnv = process.env): number[] {
  const fromEnv = Number(env[UI_PORT_ENV])
  if (env[UI_PORT_ENV] !== undefined && Number.isInteger(fromEnv) && fromEnv >= 0 && fromEnv <= 65_535) {
    return fromEnv === 0 ? [0] : [fromEnv, 0]
  }
  const stable = stablePortFor(repoPath)
  const ports = [stable]
  for (let step = 1; step <= NEIGHBOURS; step += 1) {
    ports.push(UI_PORT_BASE + ((stable - UI_PORT_BASE + step) % UI_PORT_SPAN))
  }
  ports.push(0)
  return ports
}

/** Whether a listen failed because the port is taken, which is the one failure worth retrying elsewhere. */
export function portInUse(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EADDRINUSE' || code === 'EACCES'
}
