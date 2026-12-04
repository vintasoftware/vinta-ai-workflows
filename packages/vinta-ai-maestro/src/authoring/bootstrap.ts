/**
 * The bootstrap session kind (§21.6): `vinta-bootstrap-ai-tools`, hosted like
 * `create-spec`, for a project that has none of the foundation skills yet.
 *
 * Three things set it apart from the other kinds:
 *
 * - **Where its skill is.** The bootstrap skills are not under `ai-tools/skills/`
 *   (that is what they write). `npx vinta-ai-workflows install` puts them in a
 *   vendor's skills directory, so the host looks in each.
 * - **Its write corridor.** It writes the project's AI tooling, not a plan:
 *   `AGENTS.md`, the config, `ai-tools/`, the vendor directories and their
 *   links. The corridor lists exactly those paths, and the page shows the list
 *   before the session starts. Anything else a turn changes is listed on the
 *   page, as for every hosted session.
 * - **Its `DONE`.** It holds when the config parses and `ai-tools/skills/`
 *   exists, and every listed artifact exists inside the corridor.
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const BOOTSTRAP_SKILL = 'vinta-bootstrap-ai-tools'

/** Where `npx vinta-ai-workflows install` puts the bootstrap skills, by vendor. */
export const BOOTSTRAP_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.cursor/skills', '.github/skills'] as const

/**
 * The bootstrap session's write corridor, repo-relative, besides the plans
 * directory and the interview directory: what `vinta-bootstrap-ai-tools` and
 * its sub-skills write (their Outputs section).
 */
export const BOOTSTRAP_SCOPE = [
  'AGENTS.md',
  'REVIEW.md',
  'CLAUDE.md',
  'DESIGN.md',
  '.gitignore',
  // The install step's `setup:ai-tools` script alias, and the generated worktree scripts' default home.
  'package.json',
  'scripts/worktree',
  '.vinta-ai-workflows.yaml',
  '.vinta-ai-workflows',
  'ai-tools',
  '.claude',
  '.agents',
  '.cursor',
  '.codex',
  '.opencode',
  'opencode.json',
  '.github/skills',
  '.github/agents',
  '.github/copilot-instructions.md',
] as const

/** The bootstrap skill's file, repo-relative, or null when no vendor directory has it. */
export function bootstrapSkillFile(repoDir: string): string | null {
  for (const dir of BOOTSTRAP_SKILL_DIRS) {
    const file = `${dir}/${BOOTSTRAP_SKILL}/SKILL.md`
    if (existsSync(join(repoDir, ...file.split('/')))) return file
  }
  return null
}

/** The corridor with the plans directory, as the session is given it. */
export function bootstrapScope(plansDir: string): readonly string[] {
  return [...BOOTSTRAP_SCOPE, plansDir]
}

/**
 * Why a bootstrap `DONE` does not hold, by location; empty when it does.
 * `config` is the project config as the host read it: null when it is missing or does not parse.
 */
export function checkBootstrapDone(repoDir: string, plansDir: string, artifacts: readonly string[], config: unknown): string[] {
  const failures: string[] = []
  if (artifacts.length === 0) failures.push('artifacts: none listed')
  const scope = bootstrapScope(plansDir)
  for (const artifact of artifacts) {
    const rel = relative(repoDir, resolve(repoDir, artifact))
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      failures.push(`${artifact}: outside the project`)
      continue
    }
    const path = rel.split(sep).join('/')
    if (!scope.some((entry) => path === entry || path.startsWith(`${entry}/`))) {
      failures.push(`${artifact}: outside the bootstrap's write scope`)
    } else if (!existsSync(join(repoDir, rel))) {
      failures.push(`${artifact}: does not exist`)
    }
  }
  if (config === null) failures.push('.vinta-ai-workflows.yaml: missing, or it does not parse')
  if (!isDir(join(repoDir, 'ai-tools', 'skills'))) failures.push('ai-tools/skills/: missing')
  return failures
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
