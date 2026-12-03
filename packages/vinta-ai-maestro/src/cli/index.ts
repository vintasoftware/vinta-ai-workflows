/**
 * The `vinta-ai-maestro` command line.
 *
 * A dozen subcommands, dispatched by hand. `node:util`'s `parseArgs` does the flag
 * parsing inside each one, and nothing else does any: a framework here would be
 * a dependency, a plugin lifecycle and a help renderer bought to replace a
 * switch statement over a dozen strings.
 *
 * `main` returns an exit code rather than calling `process.exit`. That is what
 * makes the commands testable without a built binary, and it keeps the one
 * place that ends the process — `bin.ts` — down to a single line. Commands use
 * three codes so a script can tell the cases apart: `0` success, `1` the
 * command ran and the answer was no, `2` the command line itself was wrong.
 * `with` and `gate` are the exceptions: both pass through the exit code of the
 * thing they ran, because a caller asking whether the gate passed wants the
 * gate's answer and not this process's opinion of how the request went.
 */
import { guardHookMain } from '../guard/hook.ts'
import { OK, USAGE, processIo, type Io } from './io.ts'
import { DOCTOR_USAGE, doctorCommand } from './doctor.ts'
import { NOTIFY_USAGE, notifyCommand } from './notify.ts'
import { CODEGEN_USAGE, GATE_USAGE, codegenCommand, gateCommand } from './gate.ts'
import { INTERVIEW_USAGE, interviewCommand } from './interview.ts'
import { JUDGE_USAGE, judgeCommand } from './judge.ts'
import { PAUSE_USAGE, STOP_USAGE, pauseCommand, stopCommand } from './halt.ts'
import { LOGS_USAGE, logsCommand } from './logs.ts'
import { PURGE_USAGE, purgeCommand } from './purge.ts'
import { ARCHITECTURE_USAGE, architectureCommand } from './architecture.ts'
import { REVIEW_USAGE, reviewCommand } from './review.ts'
import { RUN_USAGE, runCommand } from './run.ts'
import { SERVE_USAGE, serveCommand } from './serve.ts'
import { SIMULATE_USAGE, simulateCommand } from './simulate.ts'
import { STATUS_USAGE, statusCommand } from './status.ts'
import { LAND_USAGE, PROPAGATE_USAGE, SYNC_BASE_USAGE, landCommand, propagateCommand, syncBaseCommand } from './land.ts'
import {
  AMEND_USAGE,
  EXEC_USAGE,
  GATE_CACHE_USAGE,
  NODE_USAGE,
  WORKFLOW_USAGE,
  amendCommand,
  execCommand,
  gateCacheCommand,
  nodeCommand,
  workflowCommand,
  FIXER_USAGE,
  fixerCommand,
  SWITCH_HARNESS_USAGE,
  switchHarnessCommand,
} from './steer.ts'
import { VALIDATE_USAGE, validateCommand } from './validate.ts'
import { WITH_USAGE, withCommand } from './with.ts'
import { judgeHookCommandMain } from '../system-one/hook.ts'

export const HELP = `vinta-ai-maestro — code-orchestrated parallel execution of a plan.

usage: vinta-ai-maestro <command> [options]

  validate <workflow.json>   Check a workflow and the plan headings it points
                             at, without running anything. --json for agents.
  review open <workflow.json>
                             Serve the plan's review page — graph, prompts,
                             gates, comments, and a chat with its author.
                             Given an <id>.architecture.json, the
                             architecture's review page instead.
  review wait|reply …        The authoring agent's side of that chat.
  architecture validate|render <id>.architecture.json
                             Check a feature's architecture, or write the
                             Markdown rendered from it.
  interview start|wait|status|stop --dir <interview-dir>
                             A decision-heavy interview as a browser form:
                             the agent writes rounds as JSON, the person
                             answers them on the interview page.
  doctor <workflow.json>     Preflight every check a run depends on, and exit
                             non-zero if a run cannot start.
  notify --test              Send a test OS notification, and say what it
                             looks like and what it needs on this OS.
  simulate <workflow.json>   Project the schedule without running it: wall
                             clock, critical path and pool contention.
  run <workflow.json>        Start the workflow as a background job and
                             return. The run outlives this terminal.
  run --resume <run-id>      Pick a paused, interrupted or failed run back up.
  status [run-id]            What every run — or one run — is doing.
  logs <run-id> [-f]         A run's job log; -f follows it to the end.
  logs --failures <gate-log> The first failure in a gate's log.
  pause <run-id>             Let running steps finish, then stop. Resumable.
  stop <run-id>              Kill the run now. Final.
  node <op> <run-id> <phase> Steer one phase of a live run: context, redirect,
                             pause, resume, interrupt, reassign, step, abort,
                             retry, fresh, answer.
  switch-harness <run-id> --from <h> --to <h> --model <m>
                             Move a live run off a harness, phases in flight
                             included, without pausing it.
  fixer interrupt|reassign <run-id>
                             End, or hand to another agent, the conflict
                             fixer's running round.
  workflow <run-id>          Print a run's workflow as it stands now.
  amend <run-id> <file>      Apply an edited workflow to a live run.
  exec <run-id> <lane|integration> -- <cmd>
                             Run a command in a lane or the integration
                             worktree, with that worktree's environment.
  gate-cache invalidate <run-id> <gate-id> [--tree <hash> | --all] [--databases]
                             Forget a gate's cached result on the tree it last
                             failed on (or one tree, or all of them), so its
                             next run runs the command rather than replaying it;
                             --databases also recreates its test databases.
  land <run-id> [--close]    Which PR lands a finished run, and which of its
                             review PRs are done; --close closes those.
  propagate <run-id> <phase> Carry a fix made on a phase into every integ-*
                             and wave-* branch that has it, live run or not.
  sync-base <run-id>         Bring a base branch that moved on into the plan
                             branch and every wave, live run or not.
  ui                         Serve the browser UI for every run and print the
                             URL to open. Closing it leaves runs running.
                             (\`serve\` is the same command.)
  purge [run-id]             Delete run state under .vinta-ai-maestro/ — transcripts
                             and gate logs hold repository contents verbatim.
  with <resource> -- <cmd>   Run a command while holding a live run's resource.
  gate <gate-id> [--no-cache]
                             Run one of a live run's declared gates against this
                             turn's lane, leased and cached by the daemon.
  codegen [<step-id>]        Run a live run's codegen steps against this turn's
                             lane, so its generated files match their sources.
  judge calibrate            Replay a run's commands, or a file of them,
                             against a permission-judge question and threshold.
  judge-hook                 Internal: the safety hook --permission judged
                             installs. Reads one tool call on stdin.
  guard-hook                 Internal: the gate guard every run installs for
                             claude-code. Reads one tool call on stdin.

  -h, --help                 Print this.

Run \`vinta-ai-maestro <command> --help\` for a command's own options.`

/**
 * Each command's own usage text, so `--help` is answered before `parseArgs`
 * ever sees it. Left to `parseArgs`, `--help` is an unknown option and exits
 * 2 — technically a usage error, and exactly the wrong answer to someone
 * asking what the options are.
 */
const USAGES: Readonly<Record<string, string>> = {
  doctor: DOCTOR_USAGE,
  notify: NOTIFY_USAGE,
  validate: VALIDATE_USAGE,
  review: REVIEW_USAGE,
  architecture: ARCHITECTURE_USAGE,
  interview: INTERVIEW_USAGE,
  simulate: SIMULATE_USAGE,
  serve: SERVE_USAGE,
  ui: SERVE_USAGE,
  run: RUN_USAGE,
  status: STATUS_USAGE,
  logs: LOGS_USAGE,
  pause: PAUSE_USAGE,
  stop: STOP_USAGE,
  node: NODE_USAGE,
  workflow: WORKFLOW_USAGE,
  amend: AMEND_USAGE,
  exec: EXEC_USAGE,
  'gate-cache': GATE_CACHE_USAGE,
  'switch-harness': SWITCH_HARNESS_USAGE,
  fixer: FIXER_USAGE,
  land: LAND_USAGE,
  propagate: PROPAGATE_USAGE,
  'sync-base': SYNC_BASE_USAGE,
  purge: PURGE_USAGE,
  with: WITH_USAGE,
  gate: GATE_USAGE,
  codegen: CODEGEN_USAGE,
  judge: JUDGE_USAGE,
}

export async function main(argv: readonly string[], io: Io = processIo()): Promise<number> {
  const [command, ...rest] = argv

  if (command === undefined) {
    // No command is a usage error, not a request for help: exiting zero here
    // would let `vinta-ai-maestro` succeed having done nothing.
    io.err(HELP)
    return USAGE
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    io.out(HELP)
    return OK
  }

  const usage = USAGES[command]
  // Only this command's own options: after `--` the words belong to the
  // command `with` or `exec` runs, which may well take a `--help` of its own.
  const end = rest.indexOf('--')
  const own = end === -1 ? rest : rest.slice(0, end)
  if (usage !== undefined && own.some((arg) => arg === '--help' || arg === '-h')) {
    io.out(usage)
    return OK
  }

  switch (command) {
    case 'doctor':
      return await doctorCommand(rest, io)
    case 'notify':
      return await notifyCommand(rest, io)
    case 'validate':
      return await validateCommand(rest, io)
    case 'review':
      return await reviewCommand(rest, io)
    case 'architecture':
      return await architectureCommand(rest, io)
    case 'interview':
      return await interviewCommand(rest, io)
    case 'simulate':
      return await simulateCommand(rest, io)
    case 'serve':
    case 'ui':
      return await serveCommand(rest, io)
    case 'run':
      return await runCommand(rest, io)
    case 'status':
      return await statusCommand(rest, io)
    case 'logs':
      return await logsCommand(rest, io)
    case 'pause':
      return await pauseCommand(rest, io)
    case 'stop':
      return await stopCommand(rest, io)
    case 'node':
      return await nodeCommand(rest, io)
    case 'workflow':
      return await workflowCommand(rest, io)
    case 'amend':
      return await amendCommand(rest, io)
    case 'exec':
      return await execCommand(rest, io)
    case 'gate-cache':
      return await gateCacheCommand(rest, io)
    case 'switch-harness':
      return await switchHarnessCommand(rest, io)
    case 'fixer':
      return await fixerCommand(rest, io)
    case 'land':
      return await landCommand(rest, io)
    case 'propagate':
      return await propagateCommand(rest, io)
    case 'sync-base':
      return await syncBaseCommand(rest, io)
    case 'purge':
      return await purgeCommand(rest, io)
    case 'with':
      return await withCommand(rest, io)
    case 'gate':
      return await gateCommand(rest, io)
    case 'codegen':
      return await codegenCommand(rest, io)
    case 'judge':
      return await judgeCommand(rest, io)
    case 'judge-hook':
      return await judgeHookCommandMain({
        stdin: readStdin,
        out: io.out,
        err: io.err,
        env: process.env,
      })
    case 'guard-hook':
      return await guardHookMain({ stdin: readStdin, out: io.out, env: process.env })
    default:
      // The unknown word is echoed back because a typo is the likely cause and
      // seeing it is how the reader spots one. It is an argument, never a path
      // read from disk, so nothing from the repository is in this line.
      io.err(`vinta-ai-maestro: unknown command "${command}"`)
      io.err('')
      io.err(HELP)
      return USAGE
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}

export { OK, FAILED, USAGE, processIo, type Io } from './io.ts'
export { doctorCommand } from './doctor.ts'
export { simulateCommand } from './simulate.ts'
export { validateCommand } from './validate.ts'
export { reviewCommand, type ReviewDeps } from './review.ts'
export { describeAnchor } from '../review/index.ts'
export { interviewCommand, INTERVIEW_USAGE, WAIT_TIMED_OUT, type InterviewDeps } from './interview.ts'
export { serveCommand, announce, type ServeDeps } from './serve.ts'
export { runCommand, type RunDeps } from './run.ts'
export { statusCommand } from './status.ts'
export { logsCommand, type LogsDeps } from './logs.ts'
export { pauseCommand, stopCommand, type HaltDeps } from './halt.ts'
export { purgeCommand } from './purge.ts'
export { withCommand, type WithDeps } from './with.ts'
export { codegenCommand, gateCommand, type GateDeps } from './gate.ts'
export { laneRootFor, runsRootFor, storeFor } from './paths.ts'
