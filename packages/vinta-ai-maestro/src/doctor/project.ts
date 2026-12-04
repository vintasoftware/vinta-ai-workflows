/**
 * `doctor --project`: is this folder a project maestro can serve? (§13.5)
 *
 * The run doctor needs a workflow; this one needs only the folder. Maestro
 * Desktop runs it when a project is added and every time one is opened, and
 * shows what it found (`--json`). It reads and never writes: setting a project
 * up is the bootstrap's job, and this only says that it is needed.
 *
 * **The version contract.** A project's skills were rendered by one release of
 * vinta-ai-workflows and are run by whichever maestro is installed — with
 * Maestro Desktop, the app's. Two stamps say what the project speaks: the
 * config's `schema_version`, and the plan-execution unit stamp `vinta-derive-skills`
 * writes into each rendered skill. A stamp maestro does not speak fails; a
 * project rendered before stamps existed warns, with the command that re-renders.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

import { loadProjectConfig, PROJECT_CONFIG_FILE } from '../config/project-config.ts'
import { HARNESS_IDS } from '../types.ts'
import { RUNNING_VERSION } from '../version.ts'
import { checkGit, checkHarness, type CheckResult, type DoctorBins } from './index.ts'

/** Config schema majors this maestro reads. */
export const SUPPORTED_CONFIG_SCHEMAS: readonly number[] = [1]
/** Plan-execution unit versions this maestro runs. */
export const SUPPORTED_PLAN_EXECUTION_UNITS: readonly number[] = [1]

const SKILLS_DIR = join('ai-tools', 'skills')
/** The foundation set every bootstrapped project has (`plan-feature` + `create-spec` + `open-pr-from-context`). */
const FOUNDATION = ['plan-feature', 'create-spec', 'open-pr-from-context'] as const
const STAMPED_SKILL = join(SKILLS_DIR, 'implement-plan', 'SKILL.md')
const UNIT_STAMP = /<!-- vinta-ai-workflows plan-execution-unit: (\d+) -->/

const SET_UP = 'set the project up: npx vinta-ai-workflows install, then run vinta-bootstrap-ai-tools'
const RE_RENDER = 'update the project skills: run vinta-sync-ai-tools'

export interface ProjectDoctorReport {
  /** The report's own shape version, for the app. */
  readonly v: 1
  readonly maestroVersion: string
  readonly checks: readonly CheckResult[]
  /** Nothing failed. */
  readonly ok: boolean
  /** No config or no skills: the project needs the bootstrap, not a fix. */
  readonly needsSetup: boolean
  readonly stamps: {
    readonly configSchema: number | null
    readonly planExecutionUnit: number | null
    readonly skillsVersion: string | null
  }
}

export interface ProjectDoctorOptions {
  readonly repoPath: string
  readonly bins?: DoctorBins
}

const pass = (id: string, label: string): CheckResult => ({ id, label, status: 'pass' })
const flag = (id: string, label: string, status: 'warn' | 'fail', remedy: string): CheckResult => ({ id, label, status, remedy })

export async function runProjectDoctor(options: ProjectDoctorOptions): Promise<ProjectDoctorReport> {
  const { repoPath } = options
  const checks: CheckResult[] = []

  checks.push(await checkGit(options.bins?.git ?? 'git'))
  checks.push(
    existsSync(join(repoPath, '.git'))
      ? pass('project:git', 'a git repository')
      : flag('project:git', 'not a git repository', 'fail', 'open the repository root, or git init'),
  )

  // The config: present, and valid for this maestro.
  const configPath = join(repoPath, PROJECT_CONFIG_FILE)
  let configSchema: number | null = null
  let skillsVersion: string | null = null
  const hasConfig = existsSync(configPath)
  if (!hasConfig) {
    checks.push(flag('project:config', `${PROJECT_CONFIG_FILE}: missing`, 'fail', SET_UP))
  } else {
    const loaded = await loadProjectConfig(repoPath)
    checks.push(
      loaded.ok
        ? pass('project:config', `${PROJECT_CONFIG_FILE}: valid`)
        : flag('project:config', `${PROJECT_CONFIG_FILE}: ${loaded.issues.length} problem(s)`, 'fail', 'fix it in maestro: Settings'),
    )
    const raw = readYaml(configPath)
    configSchema = typeof raw?.['schema_version'] === 'number' ? raw['schema_version'] : null
    skillsVersion = typeof raw?.['vinta_ai_workflows_version'] === 'string' ? raw['vinta_ai_workflows_version'] : null
    if (configSchema !== null && !SUPPORTED_CONFIG_SCHEMAS.includes(configSchema)) {
      checks.push(
        flag(
          'compat:config-schema',
          `config schema v${configSchema}: this maestro reads v${SUPPORTED_CONFIG_SCHEMAS.join(', v')}`,
          'fail',
          configSchema > Math.max(...SUPPORTED_CONFIG_SCHEMAS) ? 'update maestro' : RE_RENDER,
        ),
      )
    } else if (configSchema !== null) {
      checks.push(pass('compat:config-schema', `config schema v${configSchema}`))
    }
  }

  // The skills: the foundation set, and a plan-execution unit this maestro runs.
  const skillsDir = join(repoPath, SKILLS_DIR)
  const hasSkills = isDirectory(skillsDir)
  if (!hasSkills) {
    checks.push(flag('project:skills', `${SKILLS_DIR}/: missing`, 'fail', SET_UP))
  } else {
    const missing = FOUNDATION.filter((skill) => !existsSync(join(skillsDir, skill, 'SKILL.md')))
    checks.push(
      missing.length === 0
        ? pass('project:skills', `${SKILLS_DIR}/: foundation skills present`)
        : flag('project:skills', `${SKILLS_DIR}/: missing ${missing.join(', ')}`, 'fail', RE_RENDER),
    )
  }
  let planExecutionUnit: number | null = null
  const stamped = readText(join(repoPath, STAMPED_SKILL))
  if (stamped !== null) {
    const match = UNIT_STAMP.exec(stamped)
    planExecutionUnit = match === null ? null : Number(match[1])
    if (planExecutionUnit === null) {
      checks.push(flag('compat:plan-execution', 'plan-execution skills: rendered before version stamps', 'warn', RE_RENDER))
    } else if (!SUPPORTED_PLAN_EXECUTION_UNITS.includes(planExecutionUnit)) {
      checks.push(
        flag(
          'compat:plan-execution',
          `plan-execution unit v${planExecutionUnit}: this maestro runs v${SUPPORTED_PLAN_EXECUTION_UNITS.join(', v')}`,
          'fail',
          planExecutionUnit > Math.max(...SUPPORTED_PLAN_EXECUTION_UNITS) ? 'update maestro' : RE_RENDER,
        ),
      )
    } else {
      checks.push(pass('compat:plan-execution', `plan-execution unit v${planExecutionUnit}`))
    }
  }

  // The agents' CLIs. One is enough to start; each missing one is a warning.
  const harnesses = await Promise.all(HARNESS_IDS.map((id) => checkHarness(id, options.bins?.harness?.[id])))
  const usable = harnesses.filter((check) => check.status === 'pass').length
  for (const check of harnesses) checks.push(check.status === 'fail' ? { ...check, status: 'warn' } : check)
  if (usable === 0) {
    checks.push(flag('harness:any', 'no coding agent CLI is installed and logged in', 'fail', 'install and log in to claude, codex or opencode'))
  }

  return {
    v: 1,
    maestroVersion: RUNNING_VERSION,
    checks,
    ok: checks.every((check) => check.status !== 'fail'),
    needsSetup: !hasConfig || !hasSkills,
    stamps: { configSchema, planExecutionUnit, skillsVersion },
  }
}

function readYaml(path: string): Record<string, unknown> | null {
  try {
    const raw: unknown = parse(readFileSync(path, 'utf8'))
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
