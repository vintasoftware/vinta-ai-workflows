/**
 * Which chores a node runs, and what each one resolves to.
 *
 * The list lives in two places — `defaults.chores` for the run, `node.chores`
 * for the exception — and every consumer has to agree on how they combine. The
 * scheduler spawns from it, the validator checks the ids in it, and the
 * post-run report counts the turns it produced: three readings of one rule is
 * two too many, so the rule is here and nowhere else.
 *
 * **Absent takes the default; a list replaces it.** `node.chores` is optional
 * rather than defaulted precisely so that `[]` is a thing a plan can say. Under
 * a merge rule there would be no way to skip a run-wide chore on the one phase
 * it makes no sense for, and the plan's author would have to drop it from
 * `defaults` and repeat it on every other node instead.
 *
 * `node.extra_chores` is the one addition: chores this phase runs after that
 * list, for a chore the plan judged only some phases need. It adds and never
 * replaces, so a phase that names one still runs the run-wide list.
 *
 * An id naming no declared chore is dropped here and refused by `validate.ts`.
 * A resolver that threw would turn an authoring mistake into a phase that dies
 * mid-run, long after the document could have been fixed.
 */
import type { StoredEvent } from './journal/events.ts'
import type { Chore, ChoreTiming, Node, Workflow } from './types.ts'

/** The chore ids this node runs, in order, before any of them are resolved. */
export function choreIdsFor(
  workflow: Pick<Workflow, 'defaults'>,
  node: Pick<Node, 'chores' | 'extra_chores'>,
): readonly string[] {
  const base = node.chores ?? workflow.defaults.chores
  const extra = (node.extra_chores ?? []).filter((id, i, all) => !base.includes(id) && all.indexOf(id) === i)
  return extra.length === 0 ? base : [...base, ...extra]
}

/** One resolved chore: its id, so the journal can name it, and its declaration. */
export interface ResolvedChore {
  readonly id: string
  readonly chore: Chore
}

/**
 * The chores this node runs, in order, with undeclared ids dropped.
 *
 * `when` narrows the list to one point in the phase. One list per node rather
 * than one per timing, because which chores a phase runs is the plan's choice
 * and when each runs is the chore's own: a review-canvas chore runs after the
 * PR on every phase that names it, without the plan having to say so twice.
 */
export function choresFor(
  workflow: Pick<Workflow, 'defaults' | 'chores'>,
  node: Pick<Node, 'chores' | 'extra_chores'>,
  when?: ChoreTiming,
): readonly ResolvedChore[] {
  return choreIdsFor(workflow, node).flatMap((id) => {
    const chore = workflow.chores[id]
    if (chore === undefined) return []
    return when === undefined || chore.when === when ? [{ id, chore }] : []
  })
}

/** A chore whose last turn on a phase failed, and when. */
export interface FailedChore {
  readonly node: string
  readonly chore: string
  readonly at: number
}

/**
 * Every chore whose latest `chore_result` on its phase is `failed`, oldest
 * first. Latest, because a phase that was retried runs its chores again, and a
 * failure the next attempt's turn made good is not one anybody has to act on.
 *
 * `status`, the plan PR and the post-mortem all list these. A failed chore does
 * not fail its phase (`on_failure: continue`), so this list is the only place
 * a PR left without the canvas its plan asked for shows up at all.
 */
export function failedChores(events: readonly StoredEvent[]): readonly FailedChore[] {
  const latest = new Map<string, FailedChore & { readonly failed: boolean }>()
  for (const event of events) {
    if (event.type !== 'chore_result') continue
    const key = `${event.nodeId}\u0000${event.payload.chore}`
    latest.delete(key)
    latest.set(key, { node: event.nodeId, chore: event.payload.chore, at: event.ts, failed: event.payload.status === 'failed' })
  }
  return [...latest.values()].filter((entry) => entry.failed).map(({ node, chore, at }) => ({ node, chore, at }))
}
