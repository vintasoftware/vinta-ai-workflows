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
import { BOOTSTRAP_SKILL } from './bootstrap.ts'
import type { AuthoringRecord } from './record.ts'

export interface BriefContext {
  /** Repo-relative, forward slashes. */
  readonly plansDir: string
  /** A prototype session's: the prototypes directory, repo-relative (§22.2). */
  readonly prototypesDir?: string
  /** A prototype session's: where its skill was found, repo-relative. */
  readonly skillFile?: string
  /** A bootstrap session's write corridor (§21.6), repo-relative. Others write under the plans directory. */
  readonly writeScope?: readonly string[]
  /**
   * Where maestro wrote `interview-round.v1` and `interview-answers.v1` for
   * this session, repo-relative when it is inside the repo. Absent, the
   * brief names none.
   */
  readonly schemasDir?: string
}

/** The interview schemas' file names, in `BriefContext.schemasDir`. */
export const INTERVIEW_SCHEMA_FILES = {
  round: 'interview-round.v1.schema.json',
  answers: 'interview-answers.v1.schema.json',
} as const

/** The architecture schema's file name, beside them (§23). */
export const ARCHITECTURE_SCHEMA_FILE = 'architecture.v1.schema.json'

/** Which document a reviewer answers for, by its filename. */
function reviewedKind(document: string): 'architecture' | 'plan' {
  return document.endsWith('.architecture.json') ? 'architecture' : 'plan'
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
  'While a plan or architecture you wrote is under review: `status: AWAITING_REVIEW`, and a',
  'bare `status: DONE` after the person approves it.',
]

function hostedContract(record: AuthoringRecord, context: BriefContext): string[] {
  const bootstrapping = record.skill === BOOTSTRAP_SKILL
  // Before a bootstrap there is no `ai-tools/`: interview-ui is still the copy the bootstrap skills carry.
  const interviewUi =
    bootstrapping && context.skillFile !== undefined
      ? context.skillFile.replace(/vinta-bootstrap-ai-tools\/SKILL\.md$/, 'vinta-derive-skills/resources/foundation-skills/interview-ui/SKILL.md')
      : 'ai-tools/skills/interview-ui/SKILL.md'
  return [
    '**You are hosted by vinta-ai-maestro.** Nobody reads this terminal: a person reads',
    'maestro’s page, which shows your interview rounds and your final message. Read the',
    `"Hosted by maestro" section of \`${interviewUi}\` and follow it.`,
    'In short:',
    '',
    `- The interview directory is \`${record.interview_dir}\`. It exists. Write rounds to`,
    '  `rounds/round-NN.json` there. Do not run `vinta-ai-maestro interview start`, `wait` or',
    '  `stop`, and do not ask where to hold the interview: the page is already open.',
    '- Ask nothing in chat or through a question tool (`AskUserQuestion` or its equivalents).',
    '  Every question for the person is a decision in a round.',
    ...(context.schemasDir === undefined
      ? []
      : [
          `- A round follows \`${context.schemasDir}/${INTERVIEW_SCHEMA_FILES.round}\`, and an answers file`,
          `  \`${context.schemasDir}/${INTERVIEW_SCHEMA_FILES.answers}\`. They are the schemas maestro checks`,
          '  your rounds with. Read them there; do not search the disk or the web for another copy.',
        ]),
    ...(bootstrapping && context.writeScope !== undefined
      ? [
          '- Write only these paths, the interview directory, and what lies under them:',
          ...context.writeScope.map((path) => `  \`${path}\``),
          '  Maestro lists any other file a turn changes on the page.',
        ]
      : [
          `- Write only under \`${context.plansDir}/\` and the interview directory. Maestro lists any`,
          '  other file a turn changes on the page.',
        ]),
    '- Run every command in the foreground. The turn ends at your final message, and maestro',
    '  stops anything still running then.',
    `- ${STATUS_BLOCKS.join('\n  ')}`,
    '  Maestro checks the block against the files and starts your next turn when there is',
    '  something to do.',
  ]
}

function inputsOf(record: AuthoringRecord, context: BriefContext): string[] {
  const { spec, prototype, architecture } = record.inputs
  const designing = record.skill === 'plan-architecture'
  const what = designing ? 'architecture' : 'plan'
  return [
    ...(spec === undefined ? [] : ['', `The spec this ${what} is built from: \`${spec}\`. Read it first.`]),
    ...(prototype === undefined
      ? []
      : designing
        ? [
            '',
            `**The agreed UI is the prototype in \`${prototype}/\`.** Read its \`prototype.md\`, every`,
            'screen under `screens/` and `annotations.json` before the interview: the data each view needs,',
            'its states and its actions are requirements on the components and the data model. Trace',
            'every screen in `traceability`. The prototype is read-only here.',
          ]
        : [
          '',
          `**The agreed UI is the prototype in \`${prototype}/\`.** Follow the "When a prototype is`,
          'given" section of the skill. In short:',
          '',
          '- Read its `prototype.md` and every file under `screens/` before the interview. What the',
          '  prototype settles is not asked again.',
          '- A phase that builds UI names the screen ids and anchor ids it builds, so its review can',
          '  open the prototype on what it checks.',
          '- The open questions and the shared-component notes in `prototype.md` become decisions',
          '  in the plan, asked in a round when the prototype does not settle them.',
          '- The prototype is read-only here. Do not edit it.',
        ]),
    ...(architecture === undefined
      ? []
      : [
          '',
          `**The approved architecture is \`${architecture}\`.** Follow the "When an architecture is`,
          'given" section of the skill. In short: its decisions are settled and not asked again; every',
          'phase carries an `**Architecture**:` line naming the component and decision ids it builds;',
          'every component it marks `new`, `changed` or `removed` is built by some phase, which maestro',
          'checks at `DONE`; its `build_order` seeds the waves. It is read-only here.',
        ]),
    ...(designing && context.schemasDir !== undefined
      ? [
          '',
          `The architecture follows \`${context.schemasDir}/${ARCHITECTURE_SCHEMA_FILE}\`, the schema maestro checks`,
          'it with. After every edit run `vinta-ai-maestro architecture validate <json>` and',
          '`vinta-ai-maestro architecture render <json>`; your `DONE` lists the `.architecture.json` and',
          'the `_ARCHITECTURE.md` it rendered.',
        ]
      : []),
  ]
}

/** The first turn's prompt, and a cold one's after the vendor forgot the session. */
export function firstBrief(record: AuthoringRecord, context: BriefContext, cold = false): string {
  if (record.review !== null) return reviewerBrief(record, record.review, context, cold)
  if (record.skill === 'build-prototype') return prototypeBrief(record, context, cold)
  return [
    `Run the \`${record.skill}\` skill. Read \`${context.skillFile ?? skillPath(record.skill)}\` now and follow it from`,
    'the start: it decides what to ask and what to write.',
    ...(record.skill === BOOTSTRAP_SKILL
      ? [
          'Follow its "Hosted by maestro" section: it says how the bootstrap and its sub-skills ask',
          'through interview rounds here. Your `DONE` lists the files you wrote: at least',
          '`.vinta-ai-workflows.yaml` and `AGENTS.md`. It holds once the config parses and',
          '`ai-tools/skills/` exists.',
        ]
      : []),
    '',
    ...hostedContract(record, context),
    ...inputsOf(record, context),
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
    ...(failures.some((failure) => failure.includes(': Mermaid: '))
      ? [
          'A Mermaid diagram that does not parse reaches the person as a warning and its source,',
          'not a picture. Fix its syntax where the line above points. Punctuation in labels is the',
          'usual cause: quote a flowchart label (`A["Done: <title>"]`), and keep a second `:` out of',
          'a state transition’s text.',
          '',
        ]
      : []),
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
function reviewSection(kind: 'architecture' | 'plan'): string {
  return kind === 'architecture'
    ? '"Review the architecture with the human" in `ai-tools/skills/plan-architecture/SKILL.md`, and its **Hosted by maestro** steps'
    : '"Review the plan with the human" in `ai-tools/skills/plan-feature/SKILL.md`, and its **Hosted by maestro** steps'
}

function reviewContract(record: AuthoringRecord, document: string, context: BriefContext): string[] {
  const kind = reviewedKind(document)
  return [
    kind === 'architecture'
      ? `The architecture under review is \`${document}\` (its Markdown is rendered beside it). Maestro has`
      : `The plan under review is \`${document}\` (its markdown is the workflow's \`plan_ref\`). Maestro has`,
    'opened its review page, and **this session is its listener**: never run',
    '`vinta-ai-maestro review open` or `review wait`. Answer the person only through',
    kind === 'architecture'
      ? `\`vinta-ai-maestro review reply ${document} --as ${record.harness} …\`, and edit the JSON, validate and render as the skill says.`
      : `\`vinta-ai-maestro review reply ${document} --as ${record.harness} …\`, and edit the plan as the skill says.`,
    `Write only under \`${context.plansDir}/\`. Nobody reads this terminal, so ask nothing here.`,
    '',
    'End every turn with a status block as the last thing in your final message:',
    '`status: AWAITING_REVIEW` while the review goes on; a bare `status: DONE` once the',
    `person has approved the ${kind}; \`status: BLOCKED\` with a one-line \`reason:\` when you cannot`,
    'go on.',
  ]
}

/** The review file beside a reviewed document. */
function reviewFileOf(document: string): string {
  return reviewedKind(document) === 'architecture'
    ? document.replace(/\.architecture\.json$/, '.architecture-review.json')
    : document.replace(/\.workflow\.json$/, '.review.json')
}

/**
 * A session that reviews (§21.4, §23.3): started by **Host an agent here**,
 * or a generated plan's or architecture's session after its conversation was
 * lost.
 */
export function reviewerBrief(record: AuthoringRecord, document: string, context: BriefContext, cold = false): string {
  const kind = reviewedKind(document)
  return [
    `You are hosted by vinta-ai-maestro to answer the review of a ${kind}. Read ${reviewSection(kind)}, and`,
    `follow them. Skip the interview: the ${kind} is written.`,
    '',
    ...reviewContract(record, document, context),
    '',
    cold
      ? `**This session's conversation was lost.** The review file beside the ${kind} (\`${reviewFileOf(document)}\`) holds every comment, reply and message so far. Read it first, carry on from where it stands, and do not post the opening message again.`
      : 'Begin at item 1 of those steps: post the opening message, then end the turn.',
  ].join('\n')
}

/** After a plan or architecture session's `DONE` held: the same session now answers the review. */
export function reviewOpenBrief(record: AuthoringRecord, document: string, context: BriefContext): string {
  const kind = reviewedKind(document)
  return [
    `Maestro checked the ${kind} and opened its review. Continue with ${reviewSection(kind)}, from item 1:`,
    'post the opening message, then end the turn.',
    '',
    ...reviewContract(record, document, context),
  ].join('\n')
}

/** The person sent something on the review page: what `review wait` would have printed. */
export function reviewTurnBrief(handed: Handover): string {
  const json = JSON.stringify(handed, null, 2)
  const mark = fence(json)
  const kind = 'architecture_id' in handed ? 'architecture' : 'plan'
  return [
    'The person sent this on the review page. It is the object `review wait` would print:',
    '',
    `${mark}json\n${json}\n${mark}`,
    '',
    handed.kind === 'approved'
      ? `The person approved the ${kind}. Do what the skill says for an approval, then end the turn with \`status: DONE\`.`
      : 'Handle it as the skill says, answering every thread through `review reply`, then end the turn with `status: AWAITING_REVIEW`.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// §22: a prototype session. prototype-lab's `build-prototype` knows nothing of
// maestro, so the brief carries what the skill would otherwise get wrong.

const PROTOTYPE_LINKS = [
  'Link to the prototype with `prototype:` links, which the tab turns into chips that move the',
  'viewer: `[the confirm button](prototype:?screen=review&variant=default&component=confirm-booking&viewport=mobile)`',
  'shows a screen state, picks a component by its anchor id or selector and switches the viewport;',
  '`[the timezone question](prototype:?note=choose-time-timezone)` opens a comment. Leave out what you',
  'do not need: `prototype:?screen=review` is enough to show a screen. Never put a link inside bold',
  'or italics (`**[the button](prototype:…)**`): the tab shows that as raw text. Bold the words around it.',
]

function feedbackContract(folder: string, prototypesDir: string): string[] {
  return [
    `Change the prototype in place: the screens, \`prototype.md\` and \`annotations.json\` in \`${folder}/\`.`,
    'The person’s viewer reloads each edit as it lands. When something is the person’s call rather',
    'than yours, pin a `question` comment on the element it is about instead of guessing.',
    `Write only under \`${prototypesDir}/\`; a change a screen needs in a shared component is a line in`,
    '`prototype.md` for the plan, not an edit. Ask nothing in chat or through a question tool.',
    '',
    'End the turn with your reply to the person as plain markdown, then the status block',
    '`status: AWAITING_FEEDBACK` as the last thing in your final message. The reply is what the',
    'person reads in the prototype’s Maestro tab, so say what you changed and where.',
    ...PROTOTYPE_LINKS,
    'Use `status: BLOCKED` with a one-line `reason:` only when you cannot go on.',
  ]
}

/** What a reference-carrying message looks like to the agent, said once per brief. */
const REFERENCES_NOTE = [
  'Each message carries `references` to what the person was looking at: a `screen` (id, variant,',
  'source file, version), a `component` (the selector, its anchor id, its source `file:line`), a',
  '`comment` (its id in `annotations.json`) and a `frame` (viewport, width × height, zoom). Read',
  '"the button" as the referenced component. `problems` is the viewer’s Problems list, which you',
  'cannot see otherwise: fix what it reports.',
]

/** The first turn of a prototype session, or a cold one after the vendor forgot it. */
export function prototypeBrief(record: AuthoringRecord, context: BriefContext, cold = false): string {
  const prototypesDir = context.prototypesDir ?? 'prototypes'
  const skill = context.skillFile ?? `ai-tools/skills/build-prototype/SKILL.md`
  if (record.prototype !== null) return feedbackColdBrief(record, record.prototype, prototypesDir)
  return [
    `Run vinta-prototype-lab's \`build-prototype\` skill. Read \`${skill}\` now and follow it, with the`,
    'changes below: it was written for a person at a terminal, and here nobody is.',
    '',
    '**You are hosted by vinta-ai-maestro.** A person reads maestro’s page, which shows your interview',
    'rounds and your final message. Read the "Hosted by maestro" section of',
    '`ai-tools/skills/interview-ui/SKILL.md` and follow it for the rounds and the status blocks.',
    '',
    ...(record.inputs.spec === undefined ? [] : [`- The spec this prototype shows is \`${record.inputs.spec}\`. Read it first.`]),
    `- Step 1, "Ask before building", is a round, not a message. Write \`rounds/round-NN.json\` in`,
    `  \`${record.interview_dir}\` with only what the spec leaves open, and end the turn with`,
    '  `status: AWAITING_ANSWERS` and `round: NN`. When the spec answers all of it, skip the round.',
    '  Do not run `vinta-ai-maestro interview start`, `wait` or `stop`: the page is already open.',
    '- Step 0: if `vinta-prototype-lab` is not installed, install nothing. End the turn with',
    '  `status: BLOCKED` and a one-line `reason:`.',
    '- Do not run `prototype-lab dev`: maestro runs the viewer once the prototype is built. Step 9’s',
    '  viewer checks are the person’s; run the project’s type check and linter over the new files.',
    `- Write only under \`${prototypesDir}/\` and the interview directory. Screens import the project’s`,
    '  components and do not edit them: a change a screen needs in a shared component is a line in',
    '  `prototype.md` for the plan.',
    '- Ask nothing in chat or through a question tool (`AskUserQuestion` or its equivalents).',
    `- Once the prototype is built, end the turn with \`status: DONE\` and an \`artifacts:\` list naming`,
    `  its \`prototype.md\` (\`${prototypesDir}/<slug>/prototype.md\`). Before the block, write a short`,
    '  note to the person: what you built and which screen to open first. Maestro checks the claim by',
    '  building the prototype with `prototype-lab build`, then opens it for the person.',
    '- After that the person reviews the prototype in its viewer and messages you from its Maestro',
    '  tab. Each of those turns ends with your reply, then `status: AWAITING_FEEDBACK`.',
    ...(cold
      ? [
          '',
          '**This session started earlier and its conversation was lost.** The interview directory holds',
          'every round already asked and every answer already given, and the prototypes directory holds',
          'what you built. Read them before anything else, and carry on from where they stop.',
        ]
      : []),
    ...(record.prompt.trim() === '' ? [] : ['', 'Notes from the person:', '', quoted(record.prompt)]),
  ].join('\n')
}

function feedbackColdBrief(record: AuthoringRecord, folder: string, prototypesDir: string): string {
  return [
    `You are hosted by vinta-ai-maestro, taking feedback on the prototype in \`${folder}/\`, which you built`,
    `with vinta-prototype-lab's \`build-prototype\` skill. **This session's conversation was lost.** The`,
    `conversation with the person so far is \`.vinta-ai-maestro/authoring/${record.id}/prototype-chat.jsonl\`,`,
    'one entry per line. Read it and the prototype before anything else, and do not repeat what you',
    'already answered.',
    '',
    ...REFERENCES_NOTE,
    '',
    ...feedbackContract(folder, prototypesDir),
  ].join('\n')
}

/** Messages from the tab, carried as one turn (§22.5). */
export function prototypeTurnBrief(folder: string, prototypesDir: string, messages: readonly unknown[]): string {
  const json = JSON.stringify({ kind: 'prototype_messages', prototype: folder, messages }, null, 2)
  const mark = fence(json)
  return [
    'From the designer, on the prototype:',
    '',
    `${mark}json\n${json}\n${mark}`,
    '',
    ...REFERENCES_NOTE,
    '',
    ...feedbackContract(folder, prototypesDir),
  ].join('\n')
}

/** **Approve prototype** (§22.5): the closing turn. */
export function prototypeApprovedBrief(folder: string): string {
  return [
    'The person approved the prototype.',
    '',
    `Set \`status: Agreed\` in the front matter of \`${folder}/prototype.md\` and change nothing else.`,
    'Then end the turn with a bare `status: DONE`.',
  ].join('\n')
}
