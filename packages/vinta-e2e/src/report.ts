/** `report.md` and `report.json` in the work directory, rewritten after every stage. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { STAGES, type State } from './state.ts'

const minutes = (seconds: number): string =>
  `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`

export function renderReport(state: State): string {
  const lines: string[] = [
    `# e2e: ${state.scenario}`,
    '',
    `Project: \`${state.project}\``,
    '',
    '| Stage | Result | Time |',
    '|---|---|---|',
  ]
  for (const stage of STAGES) {
    const record = state.stages[stage]
    const result =
      record === undefined
        ? 'not run'
        : record.status === 'failed'
          ? `**failed**: ${record.error ?? ''}`
          : record.status
    lines.push(
      `| ${stage} | ${result.replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${record === undefined ? '' : minutes(record.seconds)} |`,
    )
  }
  lines.push('')
  if (state.spec !== undefined)
    lines.push(
      `- **Spec**: \`${state.spec.path}\`, ${state.spec.rounds} rounds (session \`${state.spec.session}\`)`,
    )
  if (state.prototype !== undefined) {
    lines.push(
      `- **Prototype**: \`${state.prototype.folder}\`, ${state.prototype.rounds} rounds, feedback ${state.prototype.feedbackSent ? 'sent' : 'not sent'} (session \`${state.prototype.session}\`)`,
    )
  }
  if (state.architecture !== undefined) {
    const a = state.architecture
    lines.push(
      `- **Architecture**: \`${a.path}\`, ${a.rounds} rounds, review comment ${a.commentSent ? 'sent' : 'not sent'} (session \`${a.session}\`)`,
    )
  }
  if (state.plan !== undefined)
    lines.push(
      `- **Plan**: \`${state.plan.workflow}\`, ${state.plan.rounds} rounds (session \`${state.plan.session}\`)`,
    )
  if (state.run !== undefined) {
    const run = state.run
    lines.push(
      `- **Run** \`${run.runId}\`: ${run.state} in ${minutes(run.seconds)}${run.branch === '' ? '' : `, finished code on \`${run.branch}\``}`,
    )
    for (const wave of run.waves)
      lines.push(
        `  - wave ${wave.wave}: ${wave.phases.join(', ')}; at most ${wave.maxParallel} at once`,
      )
  }
  if (state.verify !== undefined) {
    const v = state.verify
    lines.push(
      `- **App gates**: typecheck ${v.typecheck ? 'passed' : 'failed'}, tests ${v.testsPassed ? 'passed' : 'failed'}${v.tests === null ? '' : ` (${v.tests} tests in ${v.testFiles ?? '?'} files)`}, build ${v.build ? 'passed' : 'failed'}`,
    )
  }
  if (state.demo !== undefined) {
    lines.push(
      `- **Demo**: ${state.demo.passed}/${state.demo.steps} steps${state.demo.failure === undefined ? '' : `; failed at ${state.demo.failure}`}`,
    )
  }
  if (state.video !== undefined)
    lines.push(`- **Video**: \`${state.video.path}\` (${minutes(state.video.seconds)})`)
  if (state.notes.length > 0) {
    lines.push('', '## Notes', '', ...state.notes.map((note) => `- ${note}`))
  }
  return `${lines.join('\n')}\n`
}

export function writeReport(workdir: string, state: State): void {
  writeFileSync(join(workdir, 'report.md'), renderReport(state))
  writeFileSync(join(workdir, 'report.json'), `${JSON.stringify(state, null, 2)}\n`)
}
