/**
 * The two stages before the browser opens: `prepare` copies the sample
 * project from its template and installs this checkout's maestro and skills
 * into it, and
 * `bootstrap` has a headless agent run the bootstrap skills there, answering
 * their interviews from the scenario. With Maestro Desktop (`--desktop`) the
 * page installs the skills and maestro hosts the bootstrap instead
 * (`flow.ts`'s `setupStage`), and only the checks here are shared.
 */

import { spawn } from 'node:child_process'
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'

import type { Scenario } from './scenario.ts'
import { childEnv, killGroup, type Log, run, track } from './shell.ts'

/**
 * Committed scaffolds, lockfile included, so every run starts from the same
 * app. `react-router` is `create-react-router@8.5.3`'s default template plus
 * Vitest and one passing test — the generator is not run per e2e.
 */
const TEMPLATES = join(import.meta.dirname, '..', 'templates')
const TEMPLATE_NAME = 'sample-app'
const PROTOTYPE_LAB = 'vinta-prototype-lab@^0.6.1'
/** Native or install-script dependencies npm 11 holds back until approved. */
const INSTALL_SCRIPTS = ['better-sqlite3', 'node-pty', 'vinta-ai-maestro']

/** The sample project's own commits are authored by the harness, never by whoever runs it. */
export async function git(project: string, args: readonly string[], log: Log): Promise<string> {
  const result = await run('git', args, { cwd: project, logFile: log.file('git.log') })
  return result.stdout.trim()
}

export async function commitAll(
  project: string,
  message: string,
  log: Log,
  paths: readonly string[] = ['-A'],
): Promise<boolean> {
  await git(project, ['add', ...paths], log)
  const staged = await run('git', ['diff', '--cached', '--quiet'], {
    cwd: project,
    logFile: log.file('git.log'),
    allowFail: true,
  })
  if (staged.code === 0) return false
  await git(project, ['commit', '-q', '-m', message], log)
  return true
}

/**
 * Builds and packs one of the source checkout's packages into the work
 * directory's `vendor/`. `prepack` runs the build, so a pack is never of
 * stale output.
 */
async function packPackage(
  source: string,
  workdir: string,
  name: 'vinta-ai-maestro' | 'vinta-ai-maestro-tab',
  log: Log,
): Promise<string> {
  const vendor = join(workdir, 'vendor')
  mkdirSync(vendor, { recursive: true })
  log.info(`building and packing ${name} from the source checkout`)
  await run('pnpm', ['pack', '--pack-destination', vendor], {
    cwd: join(source, 'packages', name),
    logFile: log.file('prepare.log'),
    timeoutMs: 15 * 60_000,
  })
  // `vinta-ai-maestro-` alone would also match the tab's tarball.
  const pattern = new RegExp(`^${name}-\\d.*\\.tgz$`)
  const tarball = readdirSync(vendor).find((file) => pattern.test(file))
  if (tarball === undefined) throw new Error(`pnpm pack left no ${name} tarball in ${vendor}`)
  return join(vendor, tarball)
}

export function packMaestro(source: string, workdir: string, log: Log): Promise<string> {
  return packPackage(source, workdir, 'vinta-ai-maestro', log)
}

/** The prototype viewer's Maestro tab, published beside maestro and never on npm before a release. */
export function packTab(source: string, workdir: string, log: Log): Promise<string> {
  return packPackage(source, workdir, 'vinta-ai-maestro-tab', log)
}

export async function prepare(
  scenario: Scenario,
  source: string,
  project: string,
  tarballs: { maestro: string; tab: string },
  log: Log,
  { installSkills }: { installSkills: boolean },
): Promise<void> {
  const logFile = log.file('prepare.log')
  const npm = (args: readonly string[], timeoutMs = 10 * 60_000) =>
    run('npm', args, { cwd: project, logFile, timeoutMs })

  if (existsSync(project))
    throw new Error(`${project} already exists; prepare starts from an empty directory`)
  log.info(`copying the ${scenario.template} template to ${project}`)
  const template = join(TEMPLATES, scenario.template)
  cpSync(template, project, {
    recursive: true,
    // A template someone ran locally has these; they never belong in the copy.
    filter: (path) =>
      !/[\\/](node_modules|build|\.react-router)([\\/]|$)/.test(path.slice(template.length)),
  })
  renamePackage(project, scenario.bootstrap.project)
  await npm(['ci'])
  for (const script of ['typecheck', 'test', 'build']) await npm(['run', script])

  await git(project, ['init', '-q', '-b', 'main'], log)
  await git(project, ['config', 'user.name', 'vinta-e2e'], log)
  await git(project, ['config', 'user.email', 'e2e@example.invalid'], log)
  await git(project, ['config', 'commit.gpgsign', 'false'], log)
  await commitAll(project, 'chore: React Router template with Vitest', log)

  log.info('installing the packed maestro, its prototype-lab tab, and prototype-lab')
  const vendored = join(project, '.vendor')
  mkdirSync(vendored, { recursive: true })
  const local = [tarballs.maestro, tarballs.tab].map((tarball) => {
    const name = basename(tarball)
    cpSync(tarball, join(vendored, name))
    return `./.vendor/${name}`
  })
  await npm(['install', '--save-dev', ...local, PROTOTYPE_LAB])
  const npmMajor = Number((await npm(['--version'])).stdout.trim().split('.')[0])
  if (npmMajor >= 11) await npm(['install-scripts', 'approve', ...INSTALL_SCRIPTS])
  await npm(['rebuild', ...INSTALL_SCRIPTS])
  await commitAll(
    project,
    'chore: add vinta-ai-maestro, vinta-ai-maestro-tab and vinta-prototype-lab dev dependencies',
    log,
  )

  // With Maestro Desktop, installing them is a step on the project's page.
  if (!installSkills) return
  log.info('installing the bootstrap skills with this checkout’s CLI')
  await run(
    'node',
    [
      join(source, 'vinta-ai-workflows.mjs'),
      'install',
      '--tool',
      'claude-code',
      '--target',
      project,
      // Copied, not linked: a symlink into the source checkout points outside
      // the project, where the bootstrap agent's Read tool will not follow it.
      '--copy',
    ],
    {
      cwd: project,
      logFile,
    },
  )
}

/** The template's package is `sample-app`; the copy is named after the project, lockfile included. */
function renamePackage(project: string, name: string): void {
  for (const file of ['package.json', 'package-lock.json']) {
    const path = join(project, file)
    const json = JSON.parse(readFileSync(path, 'utf8')) as {
      name?: string
      packages?: Record<string, { name?: string }>
    }
    if (json.name !== TEMPLATE_NAME)
      throw new Error(`${file} in the template is not named ${TEMPLATE_NAME}`)
    json.name = name
    const root = json.packages?.['']
    if (root !== undefined) root.name = name
    writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`)
  }
}

export function bootstrapPrompt(scenario: Scenario, project: string): string {
  const skills = requiredSkills(scenario)
    .map((skill) => `\`${skill}\``)
    .join(', ')
  return `Bootstrap this project with vinta-ai-workflows, playing both the agent and the human, so it is ready for maestro's hosted spec → prototype → architecture → plan → implementation flow.

## The project
\`${project}\`: a fresh React Router 8 framework-mode app (SSR, loaders/actions, Tailwind 4, Vite 8) from \`create-react-router\`'s default template, plus Vitest (\`npm test\`). Scripts: \`npm run typecheck\`, \`npm test\`, \`npm run build\`, \`npm run dev\`. Git repo on \`main\`, **no remote**. Already installed devDependencies: \`vinta-ai-maestro\` (a local tarball under \`.vendor/\` — keep it committed, lanes need it for \`npm ci\`) and \`vinta-prototype-lab\`. \`package.json\`'s \`allowScripts\` approves the native dependencies — keep it. The bootstrap skills were just installed by the vinta-ai-workflows CLI.

## What to do
Follow \`.claude/skills/vinta-bootstrap-ai-tools/SKILL.md\` from start to finish, including every sub-skill it calls, exactly as an agent would. Read each SKILL.md before acting on it. **You answer every interview question yourself** with the decisions below — never stop to ask anyone, never call \`AskUserQuestion\`. Where a choice is not listed, pick the recommended or simplest option for a small solo app and note it. Do not run \`claude\`, \`codex\` or any agent CLI, and touch nothing outside the project directory. Do not hand-patch a skill's output to work around a bug unless the project cannot work otherwise — report it instead. Never leave a command running in the background when your turn ends.

Decisions:
${scenario.bootstrap.decisions.map((line) => `- ${line}`).join('\n')}

## prototype-lab, past what the install step prints
You are also the human, so **write** what the install step prints: \`prototype-lab.tabs.tsx\` (\`definePanelTabs([...maestroTabs(import.meta.env)])\` from \`vinta-ai-maestro-tab\`) and \`prototype-lab.config.ts\` with \`prototypeLab({ tabs: './prototype-lab.tabs.tsx', … })\` plus what screens need to render with the project's Tailwind and \`~/\` alias (read \`node_modules/vinta-prototype-lab/README.md\`). Prove it with a throwaway one-screen prototype under \`prototypes/smoke/\` that imports from \`app/\` and uses Tailwind classes: \`npx prototype-lab build --out-dir <a temp dir>\` exits 0; then delete both. \`npx prototype-lab install-skill --target ai-tools/skills\` must have put \`build-prototype\` in \`ai-tools/skills/\`.

## Done when
\`.vinta-ai-workflows.yaml\` validates against the schema the skills point at, with \`integrations.prototype-lab: enabled\`; \`ai-tools/skills/\` has ${skills}, reachable through \`.claude/skills\`; AGENTS.md exists; \`npm run typecheck\`, \`npm test\` and \`npm run build\` pass; the bootstrap's own cleanup is done; and everything is committed on \`main\`.

End with a short report: decisions you made beyond the list, and every bug you met in the skills (file and line).`
}

export interface BootstrapResult {
  report: string
  costUsd: number | null
  seconds: number
}

/**
 * Runs the bootstrap agent headless under the same policy maestro's `auto`
 * gives its lanes: edits accepted and the shell allowed, nothing broader.
 *
 * The turn ends at the `result` event, not when the process exits: a command
 * the agent left in the background can keep `claude -p` alive long after its
 * answer is in.
 */
export function bootstrap(
  scenario: Scenario,
  project: string,
  log: Log,
  timeoutMs = 75 * 60_000,
): Promise<BootstrapResult> {
  const transcript = createWriteStream(log.file('bootstrap.jsonl'))
  const started = Date.now()
  const args = [
    '-p',
    bootstrapPrompt(scenario, project),
    '--model',
    scenario.model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'Bash',
  ]
  return new Promise((resolve, reject) => {
    // Run from inside a Claude Code session, the nested CLI would take itself for a child of it.
    const env = Object.fromEntries(
      Object.entries(childEnv()).filter(
        ([key]) => key !== 'CLAUDECODE' && key !== 'CLAUDE_CODE_ENTRYPOINT',
      ),
    )
    const child = spawn('claude', args, {
      cwd: project,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    track(child)
    let buffer = ''
    let result: BootstrapResult | null = null
    const timer = setTimeout(() => {
      transcript.write(`${JSON.stringify({ type: 'e2e', event: 'timeout' })}\n`)
      killGroup(child)
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      transcript.write(chunk)
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        let event: {
          type?: string
          subtype?: string
          result?: string
          total_cost_usd?: number
          is_error?: boolean
        }
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (event.type !== 'result') continue
        if (event.is_error === true) {
          clearTimeout(timer)
          killGroup(child)
          reject(
            new Error(
              `the bootstrap agent ended with an error (${event.subtype ?? 'unknown'}); see ${log.file('bootstrap.jsonl')}`,
            ),
          )
          return
        }
        result = {
          report: event.result ?? '',
          costUsd: event.total_cost_usd ?? null,
          seconds: Math.round((Date.now() - started) / 1000),
        }
        // Give the process a moment to exit on its own, then end whatever it left running.
        setTimeout(() => killGroup(child), 5000)
      }
    })
    child.stderr.on('data', (chunk: Buffer) =>
      transcript.write(`${JSON.stringify({ type: 'e2e', stderr: String(chunk) })}\n`),
    )
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', () => {
      clearTimeout(timer)
      transcript.end()
      if (result === null)
        reject(
          new Error(
            `the bootstrap agent stopped without a result; see ${log.file('bootstrap.jsonl')}`,
          ),
        )
      else resolve(result)
    })
  })
}

/**
 * What the install step prints for the person to add, and leaves unwritten:
 * the prototype viewer's config with its Maestro tab. The scripted person
 * adds them from `templates/prototype-lab/<template>/`, plus the build
 * output's ignore line. Files already there are kept. Returns what it wrote.
 */
/**
 * Runs the prototype-lab command the hosted setup prints for the person: its
 * CLI installs `build-prototype` and `build-guided-tour`, and the setup never
 * runs a tool's CLI itself.
 */
export async function installPrototypeLabSkills(project: string, log: Log): Promise<void> {
  await run('npx', ['prototype-lab', 'install-skill', '--target', 'ai-tools/skills'], {
    cwd: project,
    logFile: log.file('prototype-lab.log'),
  })
}

export function addPrototypeLabTab(scenario: Scenario, project: string): string[] {
  const from = join(TEMPLATES, 'prototype-lab', scenario.template)
  const written: string[] = []
  for (const file of readdirSync(from)) {
    if (existsSync(join(project, file))) continue
    cpSync(join(from, file), join(project, file))
    written.push(file)
  }
  const ignore = join(project, '.gitignore')
  const lines = existsSync(ignore) ? readFileSync(ignore, 'utf8') : ''
  if (!/^\/?prototype-lab-dist\/?$/m.test(lines)) {
    writeFileSync(
      ignore,
      `${lines}${lines === '' || lines.endsWith('\n') ? '' : '\n'}prototype-lab-dist/\n`,
    )
    written.push('.gitignore')
  }
  return written
}

/** The skills a scenario's stages call, which the bootstrap must have installed. */
function requiredSkills(scenario: Scenario): string[] {
  return [
    'create-spec',
    'plan-feature',
    'interview-ui',
    'implement-plan',
    ...(scenario.prototype === null ? [] : ['build-prototype']),
    ...(scenario.architecture === null ? [] : ['plan-architecture']),
  ]
}

/** What the rest of the flow needs from the bootstrap. A missing piece fails the stage. */
export function checkBootstrap(scenario: Scenario, project: string): string[] {
  const problems: string[] = []
  const config = join(project, '.vinta-ai-workflows.yaml')
  if (!existsSync(config)) problems.push('.vinta-ai-workflows.yaml is missing')
  else if (!/^\s*prototype-lab:\s*enabled\s*$/m.test(readFileSync(config, 'utf8')))
    problems.push('integrations.prototype-lab is not enabled')
  for (const skill of requiredSkills(scenario)) {
    const path = join(project, '.claude', 'skills', skill, 'SKILL.md')
    if (!existsSync(path)) problems.push(`.claude/skills/${skill}/SKILL.md is missing`)
    else if (!realpathSync(path).startsWith(realpathSync(join(project, 'ai-tools', 'skills')))) {
      problems.push(`.claude/skills/${skill} does not resolve into ai-tools/skills`)
    }
  }
  if (!existsSync(join(project, 'AGENTS.md'))) problems.push('AGENTS.md is missing')
  return problems
}
