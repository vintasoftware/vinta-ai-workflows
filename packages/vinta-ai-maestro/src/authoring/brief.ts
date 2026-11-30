/**
 * What a hosted authoring session is told, turn by turn (§21.1–21.2).
 *
 * Short on purpose. The skill is the authority on what to ask and what to
 * write, and `interview-ui`'s *Hosted by maestro* section is the authority on
 * how a hosted turn ends; the brief names both by path rather than restating
 * them, so the three cannot drift apart. What only maestro knows — the
 * interview directory it made, the plans directory, the person's own words —
 * is what the brief carries.
 */
import type { Handover } from '../review/handover.ts'
import type { AuthoringRecord } from './record.ts'

export interface BriefContext {
  /** Repo-relative, forward slashes. */
  readonly plansDir: string
}

const skillPath = (skill: string): string => `ai-tools/skills/${skill}/SKILL.md`

/** The skill file a session needs, repo-relative. */
export const skillFile = skillPath

/** A fence longer than any run of backticks in `text`, so the text cannot close it. */
function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
  return '`'.repeat(Math.max(3, longest + 1))
}

function quoted(text: string): string {
  const mark = fence(text)
  return `${mark}text\n${text}\n${mark}`
}

const STATUS_BLOCKS = [
  'End every turn with a status block as the last thing in your final message:',
  '`status: AWAITING_ANSWERS` with `round: NN` after writing a round;',
  '`status: DONE` with an `artifacts:` list once the artefact is written;',
  '`status: BLOCKED` with a one-line `reason:` when you cannot go on.',
  'While a plan you wrote is under review: `status: AWAITING_REVIEW`, and a bare',
  '`status: DONE` after the person approves it.',
]

function hostedContract(record: AuthoringRecord, context: BriefContext): string[] {
  return [
    '**You are hosted by vinta-ai-maestro.** Nobody reads this terminal: a person reads',
    'maestro’s page, which shows your interview rounds and your final message. Read the',
    '"Hosted by maestro" section of `ai-tools/skills/interview-ui/SKILL.md` and follow it.',
    'In short:',
    '',
    `- The interview directory is \`${record.interview_dir}\`. It exists. Write rounds to`,
    '  `rounds/round-NN.json` there. Do not run `vinta-ai-maestro interview start`, `wait` or',
    '  `stop`, and do not ask where to hold the interview: the page is already open.',
    '- Ask nothing in chat or through a question tool (`AskUserQuestion` or its equivalents).',
    '  Every question for the person is a decision in a round.',
    `- Write only under \`${context.plansDir}/\` and the interview directory. Maestro lists any`,
    '  other file a turn changes on the page.',
    `- ${STATUS_BLOCKS.join('\n  ')}`,
    '  Maestro checks the block against the files and starts your next turn when there is',
    '  something to do.',
  ]
}

function inputsOf(record: AuthoringRecord): string[] {
  return record.inputs.spec === undefined
    ? []
    : ['', `The spec this plan is built from: \`${record.inputs.spec}\`. Read it first.`]
}

/** The first turn's prompt, and a cold one's after the vendor forgot the session. */
export function firstBrief(record: AuthoringRecord, context: BriefContext, cold = false): string {
  if (record.review !== null) return reviewerBrief(record, record.review, context, cold)
  return [
    `Run the \`${record.skill}\` skill. Read \`${skillPath(record.skill)}\` now and follow it from`,
    'the start: it decides what to ask and what to write.',
    '',
    ...hostedContract(record, context),
    ...inputsOf(record),
    ...(cold
      ? [
          '',
          '**This session started earlier and its conversation was lost.** The interview',
          'directory holds every round already asked and every answer already given. Read all',
          'of them before anything else, carry on from where they stop, and do not ask again',
          'what was answered.',
        ]
      : []),
    ...(record.prompt.trim() === ''
      ? []
      : ['', 'The feature, in the person’s own words:', '', quoted(record.prompt)]),
  ].join('\n')
}

/** After a turn was cut off (Stop, or a `ui` restart). */
export function resumeBrief(record: AuthoringRecord): string {
  return [
    'Your last turn was cut off before it ended. Read the interview directory',
    `(\`${record.interview_dir}\`) and the files you were writing, and continue from where`,
    'they stand. End the turn with a status block.',
  ].join('\n')
}

export function answeredBrief(round: number, path: string): string {
  return `Round ${String(round).padStart(2, '0')} is answered: \`${path}\``
}

export function operatorBrief(text: string): string {
  return `From the operator:\n${text}`
}

/** A claim that did not hold, by location. */
export function claimBrief(failures: readonly string[]): string {
  return [
    'Your status block did not hold:',
    ...failures.map((failure) => `- ${failure}`),
    '',
    'Fix it and end the turn again with a status block. A second failed claim stops the',
    'session until a person looks.',
  ].join('\n')
}

/** A turn that ended with no block, or by calling a question tool. */
export function contractBrief(askedThroughTool: boolean): string {
  return [
    askedThroughTool
      ? 'Your turn ended on a question tool call. Nobody reads this terminal, so the question'
      : 'Your turn ended without a status block. Nobody reads this terminal, so maestro',
    askedThroughTool
      ? 'never reached anyone: put it in a round instead.'
      : 'cannot tell what you left for the person.',
    '',
    ...STATUS_BLOCKS,
    '',
    'A second turn like this stops the session until a person looks.',
  ].join('\n')
}

/** Where the review steps live in the skill, so every brief points at the same place. */
const REVIEW_SECTION =
  '"Review the plan with the human" in `ai-tools/skills/plan-feature/SKILL.md`, and its **Hosted by maestro** steps'

function reviewContract(record: AuthoringRecord, workflow: string, context: BriefContext): string[] {
  return [
    `The plan under review is \`${workflow}\` (its markdown is the workflow's \`plan_ref\`). Maestro has`,
    'opened its review page, and **this session is its listener**: never run',
    '`vinta-ai-maestro review open` or `review wait`. Answer the person only through',
    `\`vinta-ai-maestro review reply ${workflow} --as ${record.harness} …\`, and edit the plan as the skill says.`,
    `Write only under \`${context.plansDir}/\`. Nobody reads this terminal, so ask nothing here.`,
    '',
    'End every turn with a status block as the last thing in your final message:',
    '`status: AWAITING_REVIEW` while the review goes on; a bare `status: DONE` once the',
    'person has approved the plan; `status: BLOCKED` with a one-line `reason:` when you cannot',
    'go on.',
  ]
}

/**
 * A plan session that reviews (§21.4): started by **Host an agent here**, or a
 * generated plan's session after its conversation was lost.
 */
export function reviewerBrief(record: AuthoringRecord, workflow: string, context: BriefContext, cold = false): string {
  return [
    `You are hosted by vinta-ai-maestro to answer the review of a plan. Read ${REVIEW_SECTION}, and`,
    'follow them. Skip the interview: the plan is written.',
    '',
    ...reviewContract(record, workflow, context),
    '',
    cold
      ? `**This session's conversation was lost.** The review file beside the plan (\`${workflow.replace(/\.workflow\.json$/, '.review.json')}\`) holds every comment, reply and message so far. Read it first, carry on from where it stands, and do not post the opening message again.`
      : 'Begin at item 1 of those steps: post the opening message, then end the turn.',
  ].join('\n')
}

/** After a plan session's `DONE` held: the same session now answers the review. */
export function reviewOpenBrief(record: AuthoringRecord, workflow: string, context: BriefContext): string {
  return [
    `Maestro checked the plan and opened its review. Continue with ${REVIEW_SECTION}, from item 1:`,
    'post the opening message, then end the turn.',
    '',
    ...reviewContract(record, workflow, context),
  ].join('\n')
}

/** The person sent something on the review page: what `review wait` would have printed. */
export function reviewTurnBrief(handed: Handover): string {
  const json = JSON.stringify(handed, null, 2)
  const mark = fence(json)
  return [
    'The person sent this on the review page. It is the object `review wait` would print:',
    '',
    `${mark}json\n${json}\n${mark}`,
    '',
    handed.kind === 'approved'
      ? 'The person approved the plan. Do what the skill says for an approval, then end the turn with `status: DONE`.'
      : 'Handle it as the skill says, answering every thread through `review reply`, then end the turn with `status: AWAITING_REVIEW`.',
  ].join('\n')
}
