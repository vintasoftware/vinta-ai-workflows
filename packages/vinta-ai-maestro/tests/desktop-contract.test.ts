/**
 * What Maestro Desktop needs from maestro (desktop plan, phase 3a §3.5):
 *
 * - `ui --handshake-fd`: the URL and both tokens handed to the parent, and the
 *   token printed nowhere;
 * - `ui --notify off`: no OS notifications from `ui`, since the app raises them;
 * - the notifier record a run job reads to stay quiet while the app has its
 *   project open;
 * - `doctor --project --json`: the project check, with the version contract.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { notifierPresent, notifierRecordPath, NOTIFIER_RECORD_ENV } from '../src/attention/notifier-record.ts'
import { doctorCommand } from '../src/cli/doctor.ts'
import type { Io } from '../src/cli/io.ts'
import { serveCommand, type UiHandshake } from '../src/cli/serve.ts'
import type { ProjectDoctorReport } from '../src/doctor/project.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-desktop-contract-'))
  temps.push(dir)
  return dir
}

function recorder(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: { out: (line) => out.push(...line.split('\n')), err: (line) => err.push(...line.split('\n')), confirm: async () => false },
  }
}

describe('ui --handshake-fd', () => {
  it('hands the URL and both tokens to the parent, and prints no token', async () => {
    const dir = temp()
    const rec = recorder()
    const handed: { fd: number; handshake: UiHandshake }[] = []
    const code = await serveCommand(['--repo', dir, '--port', '0', '--handshake-fd', '3', '--notify', 'off'], rec.io, {
      wait: async () => {},
      notifier: null,
      handshake: (fd, handshake) => {
        handed.push({ fd, handshake })
        return true
      },
    })
    expect(code).toBe(0)
    expect(handed).toHaveLength(1)
    const { fd, handshake } = handed[0]!
    expect(fd).toBe(3)
    expect(handshake).toMatchObject({ v: 1, pid: process.pid })
    expect(handshake.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(handshake.token).toMatch(/.{32,}/)
    expect(handshake.attentionToken).toMatch(/.{32,}/)
    expect(handshake.attentionToken).not.toBe(handshake.token)
    const printed = [...rec.out, ...rec.err].join('\n')
    expect(printed).not.toContain(handshake.token)
    expect(printed).not.toContain(handshake.attentionToken!)
    expect(printed).toContain(handshake.url)
  })

  it('refuses stderr, and stdout when it is a terminal', async () => {
    const rec = recorder()
    expect(await serveCommand(['--repo', temp(), '--handshake-fd', '2'], rec.io, { wait: async () => {}, stdoutIsTty: false })).toBe(2)
    expect(await serveCommand(['--repo', temp(), '--handshake-fd', '1'], rec.io, { wait: async () => {}, stdoutIsTty: true })).toBe(2)
    expect(rec.err.join('\n')).toContain('--handshake-fd')
  })

  it('takes stdout when it is a pipe, which is how Windows and WSL reach the app', async () => {
    const handed: number[] = []
    const rec = recorder()
    const code = await serveCommand(['--repo', temp(), '--port', '0', '--handshake-fd', '1'], rec.io, {
      wait: async () => {},
      notifier: null,
      stdoutIsTty: false,
      handshake: (fd) => {
        handed.push(fd)
        return true
      },
    })
    expect(code).toBe(0)
    expect(handed).toEqual([1])
  })

  it('refuses a --notify it does not know', async () => {
    const rec = recorder()
    expect(await serveCommand(['--repo', temp(), '--notify', 'loud'], rec.io, { wait: async () => {} })).toBe(2)
  })
})

describe('the notifier record', () => {
  it('silences a project the live app has open, and nothing else', () => {
    const dir = temp()
    const project = join(dir, 'project')
    const other = join(dir, 'other')
    mkdirSync(project)
    mkdirSync(other)
    const path = join(dir, 'notifier.json')
    writeFileSync(path, JSON.stringify({ pid: 4242, projects: [project] }))

    expect(notifierPresent(project, { path, alive: () => true })).toBe(true)
    expect(notifierPresent(other, { path, alive: () => true })).toBe(false)
    // An app that crashed never silences a run.
    expect(notifierPresent(project, { path, alive: () => false })).toBe(false)
  })

  it('is no record when it is missing or does not parse', () => {
    const dir = temp()
    expect(notifierPresent(dir, { path: join(dir, 'absent.json'), alive: () => true })).toBe(false)
    writeFileSync(join(dir, 'bad.json'), '{ not json')
    expect(notifierPresent(dir, { path: join(dir, 'bad.json'), alive: () => true })).toBe(false)
  })

  it('lives where the environment says, else in the home directory', () => {
    expect(notifierRecordPath({ [NOTIFIER_RECORD_ENV]: '/x/notifier.json' })).toBe('/x/notifier.json')
    expect(notifierRecordPath({})).toMatch(/notifier\.json$/)
  })
})

describe('doctor --project', () => {
  const bins = { git: 'git', harness: { 'claude-code': '/nonexistent/claude', codex: '/nonexistent/codex', opencode: '/nonexistent/opencode' } }

  const doctor = async (repo: string): Promise<{ code: number; report: ProjectDoctorReport }> => {
    const rec = recorder()
    const code = await doctorCommand(['--project', '--repo', repo, '--json'], rec.io, { bins })
    return { code, report: JSON.parse(rec.out.join('')) as ProjectDoctorReport }
  }

  it('says an unprepared folder needs setup', async () => {
    const dir = temp()
    mkdirSync(join(dir, '.git'))
    const { code, report } = await doctor(dir)
    expect(code).toBe(1)
    expect(report).toMatchObject({ v: 1, ok: false, needsSetup: true })
    expect(report.checks.find((check) => check.id === 'project:config')?.status).toBe('fail')
    // No agent CLI here: the app says the agents cannot start.
    expect(report.checks.find((check) => check.id === 'harness:any')?.status).toBe('fail')
  })

  it('reads the stamps, and fails a plan-execution unit this maestro does not run', async () => {
    const dir = temp()
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.vinta-ai-workflows.yaml'), 'schema_version: 1\nvinta_ai_workflows_version: 0.11.0\n')
    for (const skill of ['plan-feature', 'create-spec', 'open-pr-from-context', 'implement-plan']) {
      mkdirSync(join(dir, 'ai-tools', 'skills', skill), { recursive: true })
      writeFileSync(join(dir, 'ai-tools', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`)
    }
    writeFileSync(
      join(dir, 'ai-tools', 'skills', 'implement-plan', 'SKILL.md'),
      '---\nname: implement-plan\n---\n<!-- vinta-ai-workflows plan-execution-unit: 99 -->\n',
    )
    const { report } = await doctor(dir)
    expect(report.needsSetup).toBe(false)
    expect(report.stamps).toEqual({ configSchema: 1, planExecutionUnit: 99, skillsVersion: '0.11.0' })
    expect(report.checks.find((check) => check.id === 'compat:config-schema')?.status).toBe('pass')
    expect(report.checks.find((check) => check.id === 'compat:plan-execution')).toMatchObject({ status: 'fail', remedy: 'update maestro' })
  })

  it('warns about skills rendered before stamps', async () => {
    const dir = temp()
    mkdirSync(join(dir, 'ai-tools', 'skills', 'implement-plan'), { recursive: true })
    writeFileSync(join(dir, 'ai-tools', 'skills', 'implement-plan', 'SKILL.md'), '---\nname: implement-plan\n---\n')
    const { report } = await doctor(dir)
    expect(report.checks.find((check) => check.id === 'compat:plan-execution')?.status).toBe('warn')
  })
})
