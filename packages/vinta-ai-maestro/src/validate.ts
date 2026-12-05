/**
 * Cross-reference validation — everything JSON Schema structurally cannot say.
 *
 * A shape-valid workflow can still be unrunnable: a dependency naming a node
 * that does not exist, a cycle, a gate requiring a pool nobody declared. Those
 * are caught here, and every issue carries a path so the error points at the
 * offending line rather than at the document.
 */
import { findCycle } from './graph.ts'
import { BUILT_IN_PIPELINES } from './pipeline/standard.ts'
import { isJudgeGate, type Judge, type Workflow, WorkflowSchema } from './types.ts'

export interface ValidationIssue {
  /** JSON path to the offending value, e.g. `['nodes', 2, 'depends_on', 0, 'node']`. */
  readonly path: readonly (string | number)[]
  readonly message: string
}

export type ParseResult =
  | { readonly ok: true; readonly workflow: Workflow }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

export interface ValidateOptions {
  /**
   * The run’s definition an amendment replaces. A roster member it already had
   * may be left with no node: the amendment moved that work to another desk,
   * which is not the plan defect the idle-member rule exists to catch. A member
   * the amendment adds is still held to it.
   */
  readonly amending?: Workflow
  /**
   * Reading a run’s frozen definition back. It was validated when it was
   * written, and an amendment since may have left a member idle on purpose.
   */
  readonly frozen?: boolean
}

/** Cross-reference checks over an already shape-valid workflow. */
export function validateWorkflow(workflow: Workflow, options: ValidateOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const nodeIds = new Set<string>()
  // A workflow may name a pipeline the package ships instead of authoring one.
  const pipelineIds = new Set([
    ...Object.keys(workflow.pipelines),
    ...Object.keys(BUILT_IN_PIPELINES),
  ])
  const gateIds = new Set(Object.keys(workflow.gates))
  const choreIds = new Set(Object.keys(workflow.chores))
  const resourceIds = new Set(Object.keys(workflow.resources))
  const crewIds = new Set(Object.keys(workflow.crew))
  const staffed = crewIds.size > 0
  /** Members some node actually named. Filled by the node pass below. */
  const employed = new Set<string>()

  if (!resourceIds.has('lane')) {
    issues.push({
      path: ['resources'],
      message: 'a `lane` pool is required — it is what phases are dispatched into',
    })
  }

  if (!pipelineIds.has(workflow.defaults.pipeline)) {
    issues.push({
      path: ['defaults', 'pipeline'],
      message: `unknown pipeline "${workflow.defaults.pipeline}"`,
    })
  }

  for (const [gateId, gate] of Object.entries(workflow.gates)) {
    gate.requires.forEach((resource, i) => {
      if (!resourceIds.has(resource)) {
        issues.push({
          path: ['gates', gateId, 'requires', i],
          message: `unknown resource pool "${resource}"`,
        })
      }
    })
    if (isJudgeGate(gate)) issues.push(...judgeIssues(gateId, gate.judge))
  }

  issues.push(...codegenIssues(workflow, resourceIds))

  // A chore with neither instruction is an agent turn with nothing to do, and a
  // chore with both leaves nothing to say which one the agent is handed. Both
  // are shape rules in spirit; they live here because expressing "exactly one
  // of these two" in zod means a refinement, and a refinement is not something
  // `z.toJSONSchema` can put in the generated document.
  for (const [choreId, chore] of Object.entries(workflow.chores)) {
    const declared = [chore.prompt, chore.prompt_ref].filter((text) => text !== undefined).length
    if (declared !== 1) {
      issues.push({
        path: ['chores', choreId],
        message:
          declared === 0
            ? `chore "${choreId}" declares neither \`prompt\` nor \`prompt_ref\``
            : `chore "${choreId}" declares both \`prompt\` and \`prompt_ref\` — keep one`,
      })
    }
    // By the time an `after_pr` chore runs, the phase is merged and pushed.
    // Failing the phase then would mark merged work as failed, and nothing
    // could undo the merge.
    if (chore.when === 'after_pr' && chore.on_failure === 'fail') {
      issues.push({
        path: ['chores', choreId, 'on_failure'],
        message: `chore "${choreId}" runs after the PR opens, so it cannot \`on_failure: fail\` — the phase is already merged`,
      })
    }
  }

  workflow.defaults.chores.forEach((chore, i) => {
    if (!choreIds.has(chore)) {
      issues.push({ path: ['defaults', 'chores', i], message: `unknown chore "${chore}"` })
    }
  })

  workflow.nodes.forEach((node, i) => {
    if (nodeIds.has(node.id)) {
      issues.push({ path: ['nodes', i, 'id'], message: `duplicate node id "${node.id}"` })
    }
    nodeIds.add(node.id)

    if (node.pipeline !== undefined && !pipelineIds.has(node.pipeline)) {
      issues.push({ path: ['nodes', i, 'pipeline'], message: `unknown pipeline "${node.pipeline}"` })
    }

    node.gates.forEach((gate, j) => {
      if (!gateIds.has(gate)) {
        issues.push({ path: ['nodes', i, 'gates', j], message: `unknown gate "${gate}"` })
      }
    })

    // Only what the node itself named: a bad id in `defaults.chores` is already
    // reported once above, and reporting it again per node would bury the one
    // line that says where to fix it under one line per phase on the plan.
    node.chores?.forEach((chore, j) => {
      if (!choreIds.has(chore)) {
        issues.push({ path: ['nodes', i, 'chores', j], message: `unknown chore "${chore}"` })
      }
    })
    node.extra_chores?.forEach((chore, j) => {
      if (!choreIds.has(chore)) {
        issues.push({ path: ['nodes', i, 'extra_chores', j], message: `unknown chore "${chore}"` })
      }
    })

    if (node.crew !== undefined) {
      if (!crewIds.has(node.crew)) {
        issues.push({
          path: ['nodes', i, 'crew'],
          message: `unknown crew member "${node.crew}"`,
        })
      }
      employed.add(node.crew)

      // Both would answer "which model runs this phase", and nothing says which
      // wins. The roster is the answer a staffed workflow is asking for, so the
      // node-level override has to go rather than be quietly outranked.
      if (node.model !== undefined) {
        issues.push({
          path: ['nodes', i, 'model'],
          message:
            `node "${node.id}" sets both \`model\` and \`crew\` — a crew member carries ` +
            'a model, so drop the override or drop the assignment',
        })
      }
    } else if (staffed) {
      // Half a roster is worse than none: the scheduler would run two staffing
      // rules at once, and the plan's own idleness arithmetic would be wrong.
      issues.push({
        path: ['nodes', i, 'crew'],
        message: `node "${node.id}" names no crew member, but this workflow is staffed`,
      })
    }
  })

  if (staffed) {
    for (const memberId of crewIds) {
      // A member nobody was assigned to is an agent the plan pays to watch. It
      // is the exact defect a roster exists to make visible, so it is refused
      // rather than warned about.
      const rostered = options.amending?.crew[memberId] !== undefined
      if (!employed.has(memberId) && !rostered && options.frozen !== true) {
        issues.push({
          path: ['crew', memberId],
          message: `crew member "${memberId}" is assigned no node`,
        })
      }
    }
  }

  // Dependencies are checked in a second pass so forward references resolve.
  workflow.nodes.forEach((node, i) => {
    node.depends_on.forEach((dep, j) => {
      if (dep.node === node.id) {
        issues.push({
          path: ['nodes', i, 'depends_on', j, 'node'],
          message: `node "${node.id}" depends on itself`,
        })
      } else if (!nodeIds.has(dep.node)) {
        issues.push({
          path: ['nodes', i, 'depends_on', j, 'node'],
          message: `unknown node "${dep.node}"`,
        })
      }
    })
  })

  const cycle = findCycle(workflow.nodes)
  if (cycle) {
    issues.push({ path: ['nodes'], message: `dependency cycle: ${cycle.join(' → ')}` })
  }

  for (const [pipelineId, pipeline] of Object.entries(workflow.pipelines)) {
    const stateIds = new Set<string>()
    pipeline.states.forEach((state, i) => {
      if (stateIds.has(state.id)) {
        issues.push({
          path: ['pipelines', pipelineId, 'states', i, 'id'],
          message: `duplicate state id "${state.id}"`,
        })
      }
      stateIds.add(state.id)
    })

    pipeline.transitions.forEach((transition, i) => {
      for (const end of ['from', 'to'] as const) {
        if (!stateIds.has(transition[end])) {
          issues.push({
            path: ['pipelines', pipelineId, 'transitions', i, end],
            message: `unknown state "${transition[end]}"`,
          })
        }
      }
    })

    for (const key of ['initialStateIds', 'finalStateIds'] as const) {
      pipeline[key].forEach((stateId, i) => {
        if (!stateIds.has(stateId)) {
          issues.push({
            path: ['pipelines', pipelineId, key, i],
            message: `unknown state "${stateId}"`,
          })
        }
      })
    }
  }

  return issues
}

/**
 * A judge gate's own consistency. The same "exactly one of two" rule a chore's
 * instruction follows, plus the one a classifier makes necessary: `fail_on`
 * may only name labels the classifier is offered, because a label it is never
 * asked about scores zero and the gate would pass for ever.
 */
/**
 * Codegen steps: an `after` naming a step that exists, no cycle through
 * `after` (the chain would have no first step), pools that exist and are not
 * the lane the step already runs in, and a formatter that can be told which
 * files to format.
 */
function codegenIssues(workflow: Workflow, resourceIds: ReadonlySet<string>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const steps = workflow.codegen
  for (const [stepId, step] of Object.entries(steps)) {
    step.after.forEach((before, i) => {
      if (steps[before] === undefined) {
        issues.push({ path: ['codegen', stepId, 'after', i], message: `unknown codegen step "${before}"` })
      }
    })
    step.requires.forEach((resource, i) => {
      if (resource === 'lane') {
        issues.push({
          path: ['codegen', stepId, 'requires', i],
          message: 'a codegen step runs in the lane its phase already holds — it cannot require `lane`',
        })
      } else if (!resourceIds.has(resource)) {
        issues.push({ path: ['codegen', stepId, 'requires', i], message: `unknown resource pool "${resource}"` })
      }
    })
    if (step.format && !step.cmd.includes('{changed_files}')) {
      issues.push({
        path: ['codegen', stepId, 'cmd'],
        message: `format step "${stepId}" must take \`{changed_files}\` — it formats only what the phase changed`,
      })
    }
  }
  const cycle = findCycle(
    Object.entries(steps).map(([id, step]) => ({
      id,
      depends_on: step.after.filter((before) => steps[before] !== undefined).map((node) => ({ node })),
    })),
  )
  if (cycle !== null) issues.push({ path: ['codegen'], message: `codegen cycle through \`after\`: ${cycle.join(' → ')}` })
  return issues
}

function judgeIssues(gateId: string, judge: Judge): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const at = ['gates', gateId, 'judge']
  const declared = [judge.question, judge.question_ref].filter((text) => text !== undefined).length
  if (declared !== 1) {
    issues.push({
      path: at,
      message: 'a judge gate needs exactly one of `question` and `question_ref`',
    })
  }
  if (new Set(judge.labels).size !== judge.labels.length) {
    issues.push({ path: [...at, 'labels'], message: 'labels must be distinct' })
  }
  const labels = new Set(judge.labels)
  judge.fail_on.forEach((label, i) => {
    if (!labels.has(label)) {
      issues.push({
        path: [...at, 'fail_on', i],
        message: `"${label}" is not one of this judge's labels`,
      })
    }
  })
  if (judge.fail_on.length === judge.labels.length && labels.size === judge.labels.length) {
    issues.push({
      path: [...at, 'fail_on'],
      message: 'fail_on names every label, so the gate could never pass',
    })
  }
  return issues
}

/** Shape parse followed by cross-reference validation. */
export function parseWorkflow(input: unknown, options: ValidateOptions = {}): ParseResult {
  const shape = WorkflowSchema.safeParse(input)
  if (!shape.success) {
    return {
      ok: false,
      issues: shape.error.issues.map((issue) => ({
        // zod types paths as PropertyKey[]; symbols can't occur for JSON input.
        path: issue.path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
        message: issue.message,
      })),
    }
  }

  const issues = validateWorkflow(shape.data, options)
  return issues.length > 0 ? { ok: false, issues } : { ok: true, workflow: shape.data }
}

/** One issue per line, `nodes[2].depends_on[0].node: unknown node "p9"`. */
export function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues
    .map(({ path, message }) => {
      const location = path.reduce<string>(
        (acc, segment) =>
          typeof segment === 'number' ? `${acc}[${segment}]` : acc === '' ? segment : `${acc}.${segment}`,
        '',
      )
      return `${location === '' ? '(root)' : location}: ${message}`
    })
    .join('\n')
}
