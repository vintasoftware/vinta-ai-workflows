/**
 * The filesystem half of a hosted prototype session (§22): where the project
 * keeps prototype-lab's pieces, whether they are all there, whether a claimed
 * prototype is one, and the conversation's own file.
 *
 * **prototype-lab is the project's, not maestro's.** Nothing here imports it.
 * Its version is read from the project's install, its config is read as text,
 * and its build runs as the project's own `npx prototype-lab`. A config this
 * reading cannot follow (a computed `dir`, a tabs path built at run time) falls
 * back to the documented default rather than guessing further.
 *
 * **What leaves this module is a location.** A failed build reports the file
 * and line of its first error; the compiler's text, which quotes the screen,
 * goes to the session's own `prototype-build.log` and never to the daemon log.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { type ChatEntry, ChatEntrySchema, LEGACY_TAB_IMPORT, TAB_IMPORT } from './prototype-wire.ts'
import { sessionDir } from './record.ts'
import type { PROTOTYPE_SETUP_REFUSALS } from './wire.ts'

export const PROTOTYPE_SKILL = 'build-prototype'

/** Where `prototype-lab install-skill` and bootstrap put the skill, in the order §22.2 looks. */
export const SKILL_ROOTS = ['ai-tools/skills', '.claude/skills', '.agents/skills'] as const

/** The install command a project without the skill runs. */
export const INSTALL_SKILL_COMMAND = 'npx prototype-lab install-skill --target ai-tools/skills'

/** The oldest prototype-lab with custom panel tabs. */
export const MIN_PROTOTYPE_LAB = [0, 6, 1] as const

const CONFIG_FILES = ['prototype-lab.config.ts', 'prototype-lab.config.mts', 'prototype-lab.config.js', 'prototype-lab.config.mjs']

const DEFAULT_PROTOTYPES_DIR = 'prototypes'

export const CHAT_FILE = 'prototype-chat.jsonl'
export const BUILD_LOG = 'prototype-build.log'

const SCREEN_FILE = /\.(tsx|jsx|ts|js)$/

export type SetupRefusal = (typeof PROTOTYPE_SETUP_REFUSALS)[number]

/** The skill file, repo-relative with forward slashes, or null when none of §22.2's places has it. */
export function prototypeSkillFile(repoDir: string): string | null {
  for (const root of SKILL_ROOTS) {
    const rel = `${root}/${PROTOTYPE_SKILL}/SKILL.md`
    if (existsSync(join(repoDir, ...rel.split('/')))) return rel
  }
  return null
}

function configText(repoDir: string): string | null {
  for (const name of CONFIG_FILES) {
    try {
      return readFileSync(join(repoDir, name), 'utf8')
    } catch {
      // The next name.
    }
  }
  return null
}

/** A string literal passed to `prototypeLab({ <key>: '…' })`, when the config has a plain one. */
function configString(text: string, key: string): string | null {
  const match = new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`\\n]+)\\1`).exec(text)
  return match === null ? null : (match[2] as string)
}

/** A repo-relative path with forward slashes, or null when it leaves the repo. */
function insideRepo(repoDir: string, path: string): string | null {
  if (isAbsolute(path)) return null
  const rel = relative(repoDir, resolve(repoDir, path))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/** The prototypes directory, repo-relative: the config's `dir`, or `prototypes`. */
export function prototypesDirOf(repoDir: string): string {
  const text = configText(repoDir)
  const declared = text === null ? null : configString(text, 'dir')
  return (declared === null ? null : insideRepo(repoDir, declared)) ?? DEFAULT_PROTOTYPES_DIR
}

/**
 * The installed prototype-lab's version, or null when the project has none.
 *
 * Looked up in `node_modules` from the project up, the way the project's own
 * `npx prototype-lab` finds it, and never through Node's resolver: that also
 * reads `NODE_PATH`, which `pnpm exec` and `pnpm dlx` point at their own store,
 * and would find a copy that is maestro's rather than the project's.
 */
export function prototypeLabVersion(repoDir: string): string | null {
  let dir = resolve(repoDir)
  while (true) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'node_modules', 'vinta-prototype-lab', 'package.json'), 'utf8')) as {
        version?: unknown
      }
      return typeof manifest.version === 'string' ? manifest.version : null
    } catch {
      // Not here: the folder above, as Node's own lookup would.
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** `0.6.1`, `0.6.1-alpha1` and later pass; the pre-release tag is not compared. */
export function atLeast(version: string, minimum: readonly [number, number, number]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (parts === null) return false
  const have = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] as number) !== minimum[i]) return (have[i] as number) > (minimum[i] as number)
  }
  return true
}

/** Whether the config names a tabs module and that module brings in the Maestro tab (§22.6). */
export function hasMaestroTab(repoDir: string): boolean {
  const text = configText(repoDir)
  const tabs = text === null ? null : configString(text, 'tabs')
  const rel = tabs === null ? null : insideRepo(repoDir, tabs)
  if (rel === null) return false
  try {
    const module = readFileSync(join(repoDir, ...rel.split('/')), 'utf8')
    return module.includes(TAB_IMPORT) || module.includes(LEGACY_TAB_IMPORT)
  } catch {
    return false
  }
}

/** The first missing piece of §22.6's setup, or null when the project has them all. */
export function checkSetup(repoDir: string): SetupRefusal | null {
  const version = prototypeLabVersion(repoDir)
  if (version === null || !atLeast(version, MIN_PROTOTYPE_LAB)) return 'prototype_lab_missing'
  if (prototypeSkillFile(repoDir) === null) return 'skill_missing'
  if (!hasMaestroTab(repoDir)) return 'prototype_tab_missing'
  return null
}

export type FolderCheck =
  | { readonly ok: true; readonly folder: string; readonly slug: string }
  | { readonly ok: false; readonly failures: readonly string[] }

/**
 * `DONE`'s file half (§22.2): one artifact, a `prototype.md` inside the
 * prototypes directory after symlinks, whose folder has a screen. Answers the
 * folder repo-relative and its slug under the prototypes directory.
 */
export function checkPrototypeFolder(repoDir: string, prototypesDir: string, artifacts: readonly string[]): FolderCheck {
  const doc = artifacts.find((artifact) => artifact.replace(/\\/g, '/').endsWith('/prototype.md'))
  if (doc === undefined) return { ok: false, failures: ['artifacts: list the prototype folder’s prototype.md'] }
  const shown = insideRepo(repoDir, doc) ?? doc
  let rootReal: string
  try {
    rootReal = realpathSync(join(repoDir, ...prototypesDir.split('/')))
  } catch {
    return { ok: false, failures: [`${prototypesDir}: the prototypes directory does not exist`] }
  }
  let real: string
  try {
    real = realpathSync(resolve(repoDir, doc))
  } catch {
    return { ok: false, failures: [`${shown}: missing`] }
  }
  if (!real.startsWith(rootReal + sep)) return { ok: false, failures: [`${shown}: outside ${prototypesDir}/`] }
  const folderReal = dirname(real)
  const screens = join(folderReal, 'screens')
  let hasScreen = false
  try {
    hasScreen = statSync(screens).isDirectory() && readdirSync(screens).some((name) => SCREEN_FILE.test(name))
  } catch {
    hasScreen = false
  }
  if (!hasScreen) return { ok: false, failures: [`${shown}: its folder has no screen under screens/`] }
  const folder = insideRepo(repoDir, dirname(shown)) ?? dirname(shown)
  return { ok: true, folder, slug: relative(rootReal, folderReal).split(sep).join('/') }
}

export type BuildResult = { readonly ok: true } | { readonly ok: false; readonly location: string | null }

/** Runs `prototype-lab build`. Tests pass a fake. */
export type PrototypeBuilder = (repoDir: string, outDir: string, logFile: string) => Promise<BuildResult>

const BUILD_TIMEOUT_MS = 5 * 60_000
const LOCATION = /((?:[A-Za-z]:)?[\w@./\\-]+\.(?:tsx|ts|jsx|js|mts|mjs|md|json|css)):(\d+)(?::\d+)?/

/** The repo-relative `file:line` of the first error in a build's output, if it names one inside the repo. */
export function firstLocation(repoDir: string, output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = LOCATION.exec(line)
    if (match === null) continue
    const rel = insideRepo(repoDir, isAbsolute(match[1] as string) ? relative(repoDir, match[1] as string) : (match[1] as string))
    if (rel !== null && !rel.startsWith('node_modules/')) return `${rel}:${match[2]}`
  }
  return null
}

/** The project's own `npx prototype-lab build`, its output kept in the session's log file. */
export const runBuild: PrototypeBuilder = (repoDir, outDir, logFile) =>
  new Promise((done) => {
    mkdirSync(dirname(logFile), { recursive: true })
    writeFileSync(logFile, '', { mode: 0o600 })
    let output = ''
    const child = spawn('npx', ['--no', 'prototype-lab', 'build', '--out-dir', outDir], {
      cwd: repoDir,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    })
    const take = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      appendFileSync(logFile, text)
      if (output.length < 200_000) output += text
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const timer = setTimeout(() => child.kill('SIGTERM'), BUILD_TIMEOUT_MS)
    child.on('error', () => {
      clearTimeout(timer)
      done({ ok: false, location: null })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done(code === 0 ? { ok: true } : { ok: false, location: firstLocation(repoDir, output) })
    })
  })

/**
 * The reply to the person in a turn's final message (§22.5): everything before
 * the last status block, with a fence the block opened dropped.
 */
export function replyOf(text: string): string {
  const lines = text.split(/\r?\n/)
  let at = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*status:\s*[A-Z_]+\s*$/.test(lines[i] as string)) {
      at = i
      break
    }
  }
  const before = at === -1 ? lines : lines.slice(0, at)
  while (before.length > 0 && /^\s*(```\w*)?\s*$/.test(before[before.length - 1] as string)) before.pop()
  return before.join('\n').trim()
}

// ---------------------------------------------------------------------------
// The conversation: one JSON entry per line, beside the session record.

export const chatFile = (storeRoot: string, id: string): string => join(sessionDir(storeRoot, id), CHAT_FILE)

export function newEntryId(now: Date): string {
  return `m-${now.getTime().toString(36)}-${randomBytes(3).toString('hex')}`
}

/** O_APPEND, so a concurrent read never sees half a line. */
export function appendChat(storeRoot: string, id: string, entry: ChatEntry): void {
  mkdirSync(sessionDir(storeRoot, id), { recursive: true })
  appendFileSync(chatFile(storeRoot, id), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

/** Every entry, oldest first. A line that does not parse is dropped, not guessed at. */
export function readChat(storeRoot: string, id: string): ChatEntry[] {
  let text: string
  try {
    text = readFileSync(chatFile(storeRoot, id), 'utf8')
  } catch {
    return []
  }
  const entries: ChatEntry[] = []
  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const parsed = ChatEntrySchema.safeParse(JSON.parse(line))
      if (parsed.success) entries.push(parsed.data)
    } catch {
      // A torn final line: skipped.
    }
  }
  return entries
}

/** The person's messages after the first `delivered` of them. */
export function undeliveredMessages(chat: readonly ChatEntry[], delivered: number): ChatEntry[] {
  return chat.filter((entry) => entry.from === 'person').slice(delivered)
}
