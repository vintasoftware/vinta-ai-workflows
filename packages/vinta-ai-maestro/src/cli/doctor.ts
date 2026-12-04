/**
 * `vinta-ai-maestro doctor <workflow.json>` — §13.5.
 *
 * The command is thin on purpose: `runDoctor` already runs every check and
 * already decides the verdict, and the exit code it computes exists precisely
 * so that something can exit with it. This is that something. A doctor whose
 * result had to be read by a human would not be usable in `&&` before a run.
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { formatDoctorReport, runDoctor, type DoctorOptions } from '../doctor/index.ts'
import { runProjectDoctor } from '../doctor/project.ts'
import { AGENT_PERMISSIONS, DEFAULT_PERMISSION, isAgentPermission } from '../harness/permissions.ts'
import { loadSystemOne, SystemOneConfigError, type SystemOne } from '../system-one/config.ts'
import { laneRootFor } from './paths.ts'
import { projectSpec } from './project.ts'
import { FAILED, OK, USAGE, loadWorkflow, type Io } from './io.ts'

export const DOCTOR_USAGE = `usage: vinta-ai-maestro doctor <workflow.json> [--repo <dir>] [--resume <run-id>]
                                [--permission <mode>] [--system-one <config.json>]
                                [--codegen]
       vinta-ai-maestro doctor --project [--repo <dir>] [--json]

  --project        Check the project rather than a run: a git repository, a
                   valid .vinta-ai-workflows.yaml, the foundation skills, skills
                   rendered for a plan-execution unit this maestro runs, and at
                   least one coding agent's CLI installed and logged in. Reads,
                   never writes. Maestro Desktop runs it when a project is
                   added and opened.
  --json           Print the report as one JSON object.

  --repo <dir>     The project checkout the lanes will be worktrees of.
                   Defaults to the current directory.
  --resume <id>    Check the environment for \`run --resume <id>\` rather than
                   for a fresh run: that run's own lanes are holding its phase
                   branches on purpose, and are not leftovers to clear.
  --permission     The mode the run will use. Only judged changes the answer:
                   it needs a permission judge and a harness that can host it.
  --system-one     The classifier config the run will use. Checked offline —
                   no question is sent.
  --codegen        Run each codegen step twice in the checkout to flag output
                   that is not deterministic or already stale at HEAD, then
                   put the generated files back. Refused while they have
                   uncommitted changes.`

/**
 * Overrides merged into the assembled options — the injected binaries and disk
 * estimate `runDoctor` already takes. Present so a test can describe a broken
 * machine rather than break the one it is running on; there is no flag for it,
 * because a doctor that reads its answers from the command line is not one.
 */
export type DoctorOverrides = Partial<Omit<DoctorOptions, 'workflow'>>

export async function doctorCommand(
  argv: readonly string[],
  io: Io,
  overrides: DoctorOverrides = {},
): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string' },
        resume: { type: 'string' },
        permission: { type: 'string' },
        'system-one': { type: 'string' },
        codegen: { type: 'boolean' },
        project: { type: 'boolean' },
        json: { type: 'boolean' },
      },
      allowPositionals: true,
    })
  } catch {
    io.err(DOCTOR_USAGE)
    return USAGE
  }

  if (parsed.values.project === true) {
    if (parsed.positionals.length > 0) {
      io.err(DOCTOR_USAGE)
      return USAGE
    }
    const report = await runProjectDoctor({
      repoPath: resolve(parsed.values.repo ?? process.cwd()),
      ...(overrides.bins === undefined ? {} : { bins: overrides.bins }),
    })
    if (parsed.values.json === true) io.out(JSON.stringify(report))
    else io.out(formatDoctorReport({ checks: report.checks, ok: report.ok, exitCode: report.ok ? 0 : 1 }))
    return report.ok ? OK : FAILED
  }
  if (parsed.values.json === true) {
    io.err('vinta-ai-maestro: --json is for doctor --project')
    return USAGE
  }

  const path = parsed.positionals[0]
  if (path === undefined || parsed.positionals.length > 1) {
    io.err(DOCTOR_USAGE)
    return USAGE
  }

  const requested = parsed.values['permission']
  if (requested !== undefined && !isAgentPermission(requested)) {
    io.err(`vinta-ai-maestro: --permission must be one of ${AGENT_PERMISSIONS.join(', ')}`)
    return USAGE
  }
  const permission = requested ?? DEFAULT_PERMISSION
  // Not `toSystemOne`: that refuses `judged` without a judge at the command
  // line, and answering that question in the report is this command's job.
  let systemOne: SystemOne | undefined
  const configPath = parsed.values['system-one']
  if (configPath !== undefined) {
    try {
      systemOne = loadSystemOne(configPath)
    } catch (error) {
      io.err(`vinta-ai-maestro: --system-one: ${error instanceof SystemOneConfigError ? error.message : 'could not be loaded'}`)
      return USAGE
    }
  }

  const repoPath = resolve(parsed.values.repo ?? process.cwd())
  const workflow = await loadWorkflow(path, io, repoPath)
  if (workflow === null) return FAILED

  const resumeRunId = parsed.values['resume']
  const report = await runDoctor({
    workflow,
    repoPath,
    poolRoot: laneRootFor(repoPath),
    // The workflow's own project block, which this command never passed — so
    // `needsCompose` saw `undefined` every time and the compose check reported
    // "not required by this project" for a project whose database is delivered
    // by compose. A check nothing can reach is worse than an absent one: it
    // reads as a pass.
    project: projectSpec(workflow.project),
    ...(resumeRunId === undefined ? {} : { resumeRunId }),
    permission,
    ...(systemOne === undefined ? {} : { systemOne }),
    ...(parsed.values.codegen === true ? { codegen: true } : {}),
    notifications: true,
    ...overrides,
  })

  io.out(formatDoctorReport(report))
  return report.exitCode === 0 ? OK : FAILED
}
