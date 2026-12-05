---
name: implement-plan
description: Execute a phased implementation plan from `{{PLAN_DIR}}/` in {{PROJECT_NAME}} by orchestrating one subagent per phase (using whatever model the plan suggests and the runtime supports), running independent phases concurrently in their own worktree lanes when the plan's dependency graph allows it, committing one branch per phase (pushed to {{CODE_HOST}} when the repository has a remote), and tracking progress. Use when the user says "implement the plan", "execute plan X", "start implementation", "run phase N of plan Y", "implement {feature} plan", or asks to drive a `*_PLAN.md` file phase-by-phase. NOT for one-off changes, single-file edits, or work that doesn't have an existing plan. {{PR_POLICY_DESCRIPTION}}
disable-model-invocation: true
---

# Implement Plan

Drive a phased plan in [`{{PLAN_DIR}}/`](../../../{{PLAN_DIR}}/) to completion. This skill is a **thin conductor**: it parses the plan once, builds the phase dependency graph, resolves a `WORKROOT` per lane, then runs a fixed three-step pipeline per phase — **several phases at a time when the graph allows it** — delegating the real work to focused sub-skills:

1. [implement-phase](../implement-phase/SKILL.md) — compose prompt, pick model, spawn the implementer.
2. [review-phase](../review-phase/SKILL.md) — the thermo-nuclear review loop over the phase diff.
3. {{INTEGRATE_PHASE_DISPATCH}} — push the branch + open the PR via context file.

The conductor itself owns only: plan parsing, the dependency graph, phase classification, `WORKROOT` resolution, the scheduler, the progress-tracking directory, wave integration, the pause gate, and the final report. Harness-agnostic — claude-code, OpenAI Codex, Google's runtime, or any framework with a "spawn subagent with model + prompt" primitive.

**Parallel by default when the plan allows it.** The plan gives every phase a `**Depends on**:` line; phases whose dependencies are all green run **concurrently**, each in its own worktree lane. A plan whose graph is a straight chain runs exactly as it always did — one phase at a time. Sequential execution is the `max_parallel_lanes = 1` case of the same machinery, not a separate code path.

Execution counterpart to [plan-feature](../plan-feature/SKILL.md). Plan = contract; this skill = build pipeline.

<!-- include: partials/dispatched-agent.md#CONDUCTOR_ENTRY_GUARD -->

## Working assumptions

- Repo: {{PROJECT_NAME}} ({{STACK_SUMMARY}}). Conventions: [AGENTS.md](../../../AGENTS.md).
- Plan files: [`{{PLAN_DIR}}/YYYY-MM-DD-feature-name/YYYY-MM-DD-FEATURE_NAME_PLAN.md`](../../../{{PLAN_DIR}}/), one folder per feature holding its spec, architecture, plan, workflow and tracking. Below, `{plan-path}` is the plan file and `{plan-dir}` the folder holding it (`{{PLAN_DIR}}/` itself for a plan written before feature folders).
- Lint: `{{LINT_CMD}}`.{{FORMAT_NOTE}}
- Type / build gate: `{{BUILD_CMD}}`{{TYPECHECK_NOTE}}.
- Unit / integration tests: `{{TEST_CMD}}` (everything){{SCOPED_TEST_NOTE}}.
{{E2E_BLOCK}}
{{STACK_SPECIFIC_DEPLOY_BLOCK}}
- Code host: **{{CODE_HOST}}**. {{PR_POLICY_BLOCK}}
- {{COAUTHOR_POLICY_BLOCK}}

<!-- include: partials/no-remote.md#NO_REMOTE -->

## Step 0 — Locate + parse plan

Parse once, reuse for every phase:

1. **Identify plan file.** When the user's prompt names a path, use it. Otherwise `ls -t {{PLAN_DIR}}/*/*_PLAN.md {{PLAN_DIR}}/*_PLAN.md` (grep for the feature name when one was given) and ask via `AskUserQuestion` (header `Plan file`), offering the 2–4 best matches, most recent first, each described by its feature name + date + whether a `TRACKING_*` directory exists beside it. The free-text field covers any other path. A single unambiguous match still gets the question, with that plan as the only option plus `Cancel`.
2. **Extract structured fields**, in order:
   - **Feature name** + **plan id** — derived from filename's `FEATURE_NAME` portion only: strip `YYYY-MM-DD-` prefix + `_PLAN.md` suffix (`_IMPLEMENTATION_PLAN.md` on an older plan, which the `*_PLAN.md` glob above also lists). Kebab variant for branch names.
   - **Goals + Non-goals** section — verbatim, used in every phase prompt.
   - **Guiding Decisions** section — verbatim. Pay attention to: feature flag (key, scope, default, flip-on criterion), storage shape, tenant scoping, API contract decisions.
   - **Data Model Changes** section — keep full body; later phases reference earlier subsections.
   - **Phased Rollout** section — parse into phase records: `{ id, title, goal, body, spec_use_case, depends_on, wave, base_branch, crew_member, crew_tier, effort, suggested_model_tier, reusable_skills, has_e2e, desk_check, acceptance, is_cross_repo, is_flag_removal }`. `depends_on` comes from the phase's `**Depends on**:` line; `wave` and `base_branch` are **derived**, never read from the plan. `crew_member` comes from the phase's `**Assigned to**:` line, and its tier from the **Crew** table row of the same id; on a legacy plan with no Crew table, read `suggested_model_tier` off `**Suggested AI model**:` instead and leave `crew_member` null. `effort` comes from the phase's `**Effort**:` line, one of `low`, `medium`, `high`, `xhigh` or `max`, and is null when the line is absent. `desk_check` is the phase's `**Desk check**:` line, the `yes — …` / `no — …` text verbatim. It is null when the line is absent, and an absent line is never read as `yes`.
   - **Risk & Rollout Notes**, **Open Questions**, **Touch List** sections — keep available; include in phase prompts only when relevant. The **Touch List** additionally feeds the file-overlap warning in the graph step below.
3. **Classify each phase**: `is_cross_repo`, `is_flag_removal` — the conductor does NOT auto-execute these (see [Cross-repo phases](#cross-repo-phases) + [Flag-removal phase](#flag-removal-phase-always-out-of-scope)).
4. **Build the dependency graph** — see [Build the phase dependency graph](#build-the-phase-dependency-graph) below. Do this before the opt-in questions: the answer to the parallel-execution question depends on whether the graph has any wave wider than one phase.
5. **Ask the user the opt-in questions** via `AskUserQuestion`, batched into as few calls as the tool allows (Claude Code takes 4 questions per call; Codex takes 3). Put each question's default first with ` (Recommended)` on its label. Defaults are project-specific (see below); record every answer in tracking under `run_options`:

   a. **Pause between phases?** *"Do you want me to pause and wait for confirmation after each phase, before starting the next one? Lets you review the diff / branch / PR / tracking summary before moving on."* Options: `Auto-flow (default) — keep going phase to phase`, `Pause between phases — wait for go after each one`.

   b. **Draft inline review comments per phase?** *"On top of the standard PR description, do you want me to scan each phase's diff and add 3–10 inline comments calling out non-obvious decisions (subtle invariants, feature-flag short-circuits, cross-phase coupling, upstream-contract naming)? Off by default — say yes when reviewers will appreciate annotated diffs."* Options: `Yes — include inline comments`, `No — PR description only`.

   c. **Run phases in a worktree?** *"Do you want every phase's subagent to work inside an isolated git worktree (its own runnable copy of the app with its own dev + test DB, env files, docker-compose project name) instead of sharing your main checkout? Lets you keep using `{{DEFAULT_BRANCH}}` for unrelated work while this plan runs; survives parallel plans on the same repo without DB / port / docker collisions. Costs one extra checkout's worth of disk + the time it takes to provision it."* Provisioning runs the project's `commands.worktree_prepare` when set, else the [prepare-worktree](../prepare-worktree/SKILL.md) skill — see [Pick the provisioner once](#step-05--resolve-workroot). Options: `No — run in current checkout`, `Yes — provision one shared worktree for the whole plan`. Default = value of `run_options.implement-plan.use_worktree` in `.vinta-ai-workflows.yaml` (`No` when unset).

      When `Yes` **and the run is sequential**: one worktree serves every executable phase — all phase branches live inside it. When `Yes` **and the run is parallel**: the conductor provisions a **pool** of worktrees, one per lane, plus one integration worktree — see [Provision the lane worktree pool](#provision-the-lane-worktree-pool). Either way the pool is sized once, at Step 0.5, and never grown mid-run.

      Skip this question entirely when worktrees are unavailable — `foundation_skills.prepare-worktree` is `disabled` **and** `commands.worktree_prepare` is unset in `.vinta-ai-workflows.yaml`: record `run_options.use_worktree = false`; surface a one-line note that worktree isolation is available if the team enables the skill via `vinta-sync-ai-tools` (from the `vinta-ai-workflows` package) or sets `commands.worktree_prepare` to its own provisioning script. When worktrees are unavailable, question (e) below is also skipped and the run is sequential — parallel execution has a hard worktree requirement.

   d. **Full test suite each phase?** *"Each phase's outer gate always runs the repo-wide type/build gate. For tests, do you want the quick path (the scoped suite covering the apps/files that phase touched while it is implemented and reviewed, then the full suite once before it is integrated) or the full repo test suite on every gate run (slower, but catches a regression in untouched code on the first round instead of the last)? New tests still pass individually in the inner loop either way, and every merged tree runs the full suite whichever you pick."* Options: `Quick — scoped tests until review approves, full once (default)`, `Full — run the whole test suite on every gate run`. Default = value of `run_options.implement-plan.full_test_suite` in `.vinta-ai-workflows.yaml` (`Quick`/false when unset). Records `run_options.full_test_suite` (`true` only for the `Full` answer).

   e. **Run independent phases in parallel?** — **ask only when the graph has at least one wave wider than one phase.** *"{N} of this plan's phases have no dependency on each other, so they can be implemented at the same time — each in its own worktree with its own DB and compose stack. Widest point is {W} phases at once. Running them in parallel finishes the plan much faster; it costs one extra runnable checkout per lane and makes the run harder to watch step by step."* Options: `Yes — run up to {min(W, 3)} lanes at a time (default)`, `Yes — but cap at 2 lanes`, `No — one phase at a time`. Default = value of `run_options.implement-plan.parallel_phases` in `.vinta-ai-workflows.yaml` (**`true` when unset** — a plan that declares a parallel graph is asking to be run that way). Records `run_options.parallel_phases` + `run_options.max_parallel_lanes`.

      **Skip the question and record `parallel_phases = false`, `max_parallel_lanes = 1` when**: every wave holds exactly one phase (nothing to parallelize — say so in one line, don't ask), or worktrees are unavailable (skill `disabled` and no `commands.worktree_prepare`), or the user answered `No` to question (c). In the last two cases, when the graph *was* parallelizable, tell the user what they are giving up and why: parallel execution cannot share one working tree.

      `max_parallel_lanes` is capped by the widest wave and by `run_options.implement-plan.max_parallel_lanes` (default `3`). More lanes than the graph can keep busy just burns disk.
{{E2E_RUN_OPTION_QUESTION}}

   g. **Desk-check UI phases in a browser?** Ask only when `foundation_skills.dev-desk-check` is `enabled` and at least one phase's `desk_check` starts with `yes`. *"{N} phases change something a user reaches in the browser ({ids}). After each of those phases' review, the dev-desk-check skill can walk its screens on the local app served from the phase's own worktree, then the implementer fixes the blockers it finds in that phase's diff. It costs a few minutes per marked phase."* Options: `Yes — desk-check the marked phases (default)`, `No — skip it this run`. Default = `run_options.dev-desk-check.per_phase` in `.vinta-ai-workflows.yaml` (`Yes` when unset). Records `run_options.desk_check`.

   PR opening itself is **not** asked here — it's governed by the project's PR creation policy captured at bootstrap (`policies.pr_creation`, stated under [Working assumptions](#working-assumptions)). When that policy = "agents create PRs", the {{INTEGRATE_PHASE_DISPATCH}} step always opens the PR via [open-pr.sh](../open-pr-from-context/scripts/open-pr.sh) regardless of the comment opt-in.{{COMMIT_STRATEGY_STEP0_QUESTION}}

6. **Confirm with user before starting.** When the project has CI workflows (`.github/workflows/*.yml`, `.gitlab-ci.yml`), read their `run:` commands and list, under **Gates vs CI**, each one the outer gate never runs (a `check --deploy`, a "generated client is up to date" diff), naming the file and job. Phases that pass every gate here still go red on those in CI. This is a warning: a deploy or publish step is meant to stay in CI. Then show plan path, phase list (id + title + tier + cross-repo/flag-removal flags + e2e flag), phases this skill will execute vs defer, **the wave schedule** (which phases run together, and what each one waits on), {{BRANCH_NAMING_PATTERN_SUMMARY}}, captured `run_options.pause_between_phases` + `run_options.generate_inline_comments` + `run_options.use_worktree` + `run_options.full_test_suite` + `run_options.parallel_phases` + `run_options.max_parallel_lanes` + `run_options.desk_check` (with the marked phases){{E2E_RUN_OPTION_CONFIRM}}{{COMMIT_STRATEGY_CONFIRM_NOTE}}{{PR_REMINDER_LINE}}.

   Then ask via `AskUserQuestion` (header `Start run`): `Start the run (Recommended)` (name the phases the scheduler dispatches first), `Change run options` (re-ask the opt-in questions, then show this summary again), `Cancel` (exit; nothing written). Never ask the user to type "go". After that, the per-phase pause behavior follows `run_options.pause_between_phases`. Inline-comment drafting follows `run_options.generate_inline_comments`. Worktree isolation follows `run_options.use_worktree`. Outer-gate test scope follows `run_options.full_test_suite`. Concurrency follows `run_options.parallel_phases` + `run_options.max_parallel_lanes`. The per-phase desk check follows `run_options.desk_check`.{{E2E_RUN_OPTION_TRAILER}}{{COMMIT_STRATEGY_STEP0_TRAILER}}

<!-- include: partials/parallel-lanes.md#DAG_PARSE -->

## Agent models — reviewer, conflict fixer, and mechanical steps

The per-phase **implementer** model stays plan-owned: the plan's **Crew** table names the agents and their tiers, and each phase's `**Assigned to**:` line names which one takes it (see [implement-phase](../implement-phase/SKILL.md)). The **reviewer** is derived, never configured: [review-phase](../review-phase/SKILL.md) runs it one tier above the tier the phase's implementer actually ran at. The conflict-fixer and mechanical-step models are `.vinta-ai-workflows.yaml`'s `agent_models` only, and never plan-owned. Read that section once in [Step 0](#step-0--locate--parse-plan) alongside `run_options`. A plan written for the older review may still carry a `Role` column and reviewer rows on its **Crew** table, or `**Review models**:` lines on its phases: ignore all three.

<!-- include: partials/agent-models.md#TIER_RESOLVE -->

<!-- include: partials/agent-models.md#MECHANICAL_DELEGATION -->

<!-- include: partials/worktree-seam.md#WORKROOT_RESOLUTION -->

<!-- include: partials/parallel-lanes.md#LANE_WORKTREE_POOL -->

<!-- include: partials/worktree-seam.md#WORKROOT_TOPOLOGY_RULE -->

<!-- include: partials/parallel-lanes.md#LANE_TOPOLOGY -->

## Step 1 — Scheduler loop

Every phase that's `not is_cross_repo and not is_flag_removal` goes through the same three-step pipeline. **What the scheduler decides is when** — a phase becomes eligible the moment every id in its `depends_on` is green, and it runs as soon as a lane is free.

<!-- include: partials/parallel-lanes.md#LANE_SCHEDULER -->

**The per-phase pipeline.** Each dispatched lane runs the steps below for its own phase, concurrently with (and independently of) every other lane. Everywhere below, `WORKROOT` means **this lane's** workroot.

### 1a. Implement

Invoke [implement-phase](../implement-phase/SKILL.md), passing the phase record, the plan-level decisions (**Goals + Non-goals**, **Guiding Decisions**, the relevant **Data Model Changes** subsection), the **tracking summaries of this phase's transitive dependencies only** (see below), `run_options.full_test_suite`{{E2E_RUN_OPTION_TRACKING}}, and this lane's `WORKROOT` / `SANDBOX_TIER` plus the phase's computed `base_branch`. It returns the implementer's report.

**Prior-phase context is dependency-scoped, not chronological.** A lane must not be told about a sibling phase that happens to have finished first — that work is not in its base branch, so describing it as "already implemented" makes the implementer code against files it cannot see. Pass the `phase-{id}.md` summaries for the phase's **transitive dependency closure**, and nothing else. A wave-1 phase gets "Nothing yet — this phase starts from `<BASE_BRANCH>`."

**Read the report before reviewing it.** Only a `SUCCESS` report whose **Gates** lines are all green goes to review. Check them against the tree: the branch has the phase's commits, and `git -C <WORKROOT> status --porcelain` holds none of the phase's work. A `FAILURE`, a report with no gate lines, or a gate the implementer says it did not run is not a review input: send it back to the implementer once with the gap named, then treat what comes back as the failure it is (Model escalation, below).

**Model escalation.** implement-phase escalates one tier + retries once on a clear capability gap, never into Tier 4 for a phase the plan put below it. When the phase fails with no step left (at Tier 3, or at Tier 4 for a phase planned there), it stops and hands back the failure — update tracking with `❌`, post a 3–5 line digest of the report (what failed, last gate output, files touched), then ask via `AskUserQuestion` (header `Phase fail`): `Amend the plan (Recommended)` (hand over to [amend-plan](../amend-plan/SKILL.md) to split or reshape the phase), `Retry with guidance` (the free-text answer is appended to the phase prompt as `## Guidance from the human`, and recorded in `phase-{id}.md` so every later spawn of this phase carries it), `Skip phase` (mark deferred in tracking, continue — only when later phases don't depend on it), `Stop the run`. Don't silently re-derive tier.

**Sub-agent questions.** implement-phase and review-phase relay any `status: NEEDS_INPUT` report as a clickable prompt before they return (see [Relay a sub-agent's questions](../implement-phase/SKILL.md#relay-a-sub-agents-questions-needs_input)). The conductor never sees a prose question from a sub-agent; if one slips through (a report that ends in a question without the `NEEDS_INPUT` block), apply the same relay: turn it into an `AskUserQuestion` call with 2–4 options drawn from the report, never forward it as prose.

### 1b. Review

Invoke [review-phase](../review-phase/SKILL.md) against the phase diff, passing the phase body (the stated requirement), the phase's `base_branch`, the plan's **Goals + Non-goals** and **Guiding Decisions**, this lane's `WORKROOT` / `SANDBOX_TIER`, `main_checkout`, **every sibling lane's workroot** (for the stray-write check after each fix round), the phase's implementer sub-agent to continue, and the tier that implementer actually ran at — after any escalation, and the covering member's tier when a peer took the phase. review-phase runs the thermo-nuclear review loop with a reviewer one tier above that, and returns `PASS` only once the reviewer explicitly approves, `ACCEPTED` when the human took the phase as it stands with blockers still open, or `STOPPED` when the human stopped the loop. Proceed to integrate on `PASS` or `ACCEPTED`, never on `STOPPED`. An `ACCEPTED` phase carries its open blockers into `phase-{id}.md`, the PR description and the final report, marked "accepted unapproved".

**Polish before integrating.** When the project has the [deslop-comments](../deslop-comments/SKILL.md) skill, continue the phase's implementer once after `PASS` or `ACCEPTED` and have it run that skill over the comments and docstrings the phase diff added, then re-run its outer gate and commit. It rewrites prose only; a change to code goes back through review-phase.

**Desk check the phases the plan marked.** When `run_options.desk_check = true` and this phase's `desk_check` starts with `yes`, continue the phase's implementer once more, after the polish pass. Have it run the `dev-desk-check` skill in phase mode: the `local` environment served from this lane's `WORKROOT`, this phase's diff against its `base_branch`, and its **Acceptance** and **Desk check** lines as the expected outcome. The skill only reports, and its last line is `Desk check: PASS / FINDINGS / BLOCKED / SKIPPED`. On `FINDINGS`, the implementer fixes the Blocker and Major findings this phase's diff caused, re-runs the outer gate, commits, and walks those surfaces again. Send those fixes back through review-phase, like any change to code after approval. Findings outside the phase's diff are not fixed here. `BLOCKED` and `SKIPPED` never stop the phase. Record every result in `phase-{id}.md` with the report path, put the summary in the phase's PR-context file under `## Q.A.`, and list unfixed findings in the final report. A sign-in the walk needs comes back as `NEEDS_INPUT`; relay it like any other question.

**The full suite, once, before integrating.** When `run_options.full_test_suite = false`, the outer gate ran the scoped suite during implementation and review. After `PASS` or `ACCEPTED`, run the full `{{TEST_CMD}}` once in `WORKROOT`. Green → integrate. Red → continue the implementer with the failing output as one more fix round, and send the fix back through review-phase. A phase is never integrated without one full run. Record in `phase-{id}.md` the reviewer's model, the iterations, the rejected findings and the settled decisions it returns.

### 1c. Integrate

Invoke {{INTEGRATE_PHASE_DISPATCH}}, passing this lane's `WORKROOT`, the phase's computed `base_branch` (**not** the plan-level `BASE_BRANCH` — see [Lane branch topology](#lane-branch-topology)), the PR creation policy (`policies.pr_creation`), and `run_options.generate_inline_comments`. It pushes the branch and routes the PR through the context file, returning the branch + PR-context path + status. This is a mechanical step: when `agent_models.integrate` is set, run it as a delegated subagent per the [Delegate a mechanical step to a configured model](#delegate-a-mechanical-step-to-a-configured-model) pattern (the delegate pushes + writes the PR-context file + runs `open-pr.sh`, then reports the branch / path / status back); when unset, run it inline. Either way the PR-context file + `open-pr.sh` is the only PR-creation path.

### 1d. Update tracking

<!-- include: partials/parallel-lanes.md#TRACKING_DIR -->

### 1e. Wave integration (when this phase completes a wave)

After a phase passes review + integrate, check whether **every** phase at its wave is now green. If so, build `plan/{plan-id-kebab}/wave-{N}` in the integration worktree per [Lane branch topology](#lane-branch-topology), write `waves/wave-{N}.md`, and push. If not, do nothing — the wave branch is built once, by whichever lane happens to finish last.

Wave integration runs **in the integration worktree**, never in a lane. It must not block the scheduler: dispatch it and keep filling free lanes with ready phases while it runs.

### 1f. Send brief update to user

One short paragraph: which phase finished on which lane, branch pushed{{PR_LINK_NOTE}}, what got built, and — when the [Integrate](#1c-integrate) step ran — the PR-context file path with its `status` (`published` + URL when `open-pr.sh` opened the PR; `pending` when the script wasn't run because PR policy = branches only or deps were missing). When `status: pending`, mention how to publish later (`bash ai-tools/skills/open-pr-from-context/scripts/open-pr.sh <path>`). Then what the scheduler picked up next, and what is still running on the other lanes. No long retrospective — the tracking directory is the durable record.

Under parallel execution, send **one update per phase completion**, not a merged digest — the user needs to be able to interrupt on a specific lane.

### 1g. Pause gate (opt-in)

`run_options.pause_between_phases = false` (default) → **immediately dispatch the next ready phase**. Do not wait.

`run_options.pause_between_phases = true` → stop dispatching, let every in-flight lane finish, then ask the user via `AskUserQuestion`:

- `Continue — dispatch the next ready phases`
- `Pause — stop here, I'll resume later by re-invoking the skill` (conductor exits cleanly; the tracking directory already records progress so the next invocation resumes mid-plan per [Re-running mid-plan](#re-running-mid-plan)).
- `Stop — abort the plan run` (conductor stops; user decides next steps manually).

Wait for the answer. Don't spawn anything in the meantime — with lanes idle, the pause is genuinely a stop. The pause is the user's review window; they may inspect any lane's diff, branch, PR-context file, or tracking entry before agreeing to continue.

## Cross-repo phases

Phase in another repo:
1. **Do not implement.**
2. Mark it deferred in `run.md`.
3. Keep scheduling every in-repo phase. Don't block on cross-repo work.
4. **Any phase that depends on it is deferred too**, transitively — its base branch would never exist. The [graph step](#build-the-phase-dependency-graph) already computed that closure; report the whole set together so the user sees the real cost of the cross-repo edge, not just one phase.

## Flag-removal phase (always out of scope)

Plan declared a flag → last phase is `Phase N — Remove the {flag-key} feature flag`. This skill **never** executes that phase. Flag removal is gated on real-world soak signal + is the exclusive responsibility of a dedicated flag-removal skill (separate skill).

What this skill does instead:
1. Identify the phase during Step 0; always exclude.
2. Mark in tracking as deferred.
3. End the run with a `/schedule` offer pointing at the dedicated flag-removal skill.
4. Refuse + redirect if the user asks this skill to remove the flag.

## Re-running mid-plan

User invokes the skill against a partially-done plan:

1. Read `{plan-dir}/TRACKING_{plan-id}/run.md` plus every `phase-*.md` beside it. Extract `run_options.*` — including the lane pool and the resolved dependency graph. Never re-prompt the Step 0 opt-in questions on resume; the original answers stick. **Legacy single-file tracking** (`TRACKING_{plan-id}.md`) → migrate it into the directory first, per [Tracking directory](#1d-update-tracking).
2. **Rebuild the graph from the plan file and diff it against the recorded one.** The plan may have been edited between runs. A changed `**Depends on**:` line on a phase that is already `done` is a warning (its branch is already based on the old graph — surface it); on a pending phase it simply takes effect.
3. **Lane pool resume.** When `run_options.use_worktree = true`, for **every** lane in the pool plus the integration worktree:
   - Confirm it still exists (`git worktree list | grep <workroot>`). Missing → ask via `AskUserQuestion`: `Reprovision that lane`, `Shrink the pool and carry on with fewer lanes`, `Stop`.
   - Confirm its summary file still parses; if not, regenerate from the existing worktree state.
   - **Re-probe `SANDBOX_TIER`** (`command -v sandbox-exec || command -v bwrap`) — a resume may run on a different machine than the original provisioning. Update each lane's `sandbox_tier` in `run.md` before spawning; the implement-phase spawn wrapping follows the re-probed value.
   - **Recycle each lane before reuse**, exactly as a mid-run reassignment would ([Recycling a lane for its next phase](#recycling-a-lane-for-its-next-phase)). A lane resumed with a half-applied migration set is the single most likely way a resumed run goes wrong.
   - **An interrupted merge in the integration worktree** (`MERGE_HEAD` exists): save its tree to `refs/wip/{plan-id-kebab}/integ` as the recycle's first step does, abort the merge, and redo it from the start once the scheduler reaches it again.
   - Never grow the pool on resume beyond what `run.md` recorded — a wider pool changes the schedule the user approved.
4. `git -C <integ.workroot> branch -a | grep plan/{plan-id-kebab}` to detect already-pushed phase, `integ-`, and `wave-` branches. A phase whose branch exists and whose `phase-{id}.md` says `done` is green; a phase whose branch exists without a `phase-{id}.md` was interrupted mid-flight — treat it as **not** done, delete the branch, and re-run it. Then check every wave whose phases are all `done`: its `wave-{N}` branch must exist and contain each of their tips. A wave that was never built, or was built short, is queued for the scheduler's wave integration in wave order — not only the final one, because every later wave is built on it.
5. Cross-reference with the plan's phase list, recompute the ready set, and confirm the resumption point via `AskUserQuestion` (header `Resume`) — the question shows which phases are done, which are blocked by a failure, and what the scheduler will dispatch first. Options: `Resume (Recommended)`, `Re-run <phase id>` (when a phase was interrupted or failed), `Stop`. Decisions already recorded in tracking (the `decisions` lists from relayed sub-agent questions) are not asked again.

## Step 2 — Final report

After the scheduler loop exits — every executable phase is `done`, `failed`, or `blocked`:

1. **Build the final wave branch** if the last completed wave has no branch yet, so one branch carries the whole plan. Then **check every wave branch**: each completed `wave-{N}` must contain the tip of every phase branch at wave `N` (`git merge-base --is-ancestor`). Build the ones that are missing or short, in wave order, through the [merged-tree gate](#gate-every-merged-tree). Then run every gate — lint, build, the full test suite, and e2e when this run enabled it — on the final wave branch. A red final gate goes to the fixer like any other merged tree, and the plan PR waits for it.
2. **Delete the `TRACKING_{plan-id}/` directory** (`git rm -r`) on that final wave branch, in one commit. The plan file stays.
3. **Open the plan PR** (per-phase PR strategies only — skip when the commit strategy already keeps one plan-level PR). Only when every phase is `done`: a plan with failed or blocked phases is not ready to land, so list the gap instead. Push the final wave branch, write `.vinta-ai-workflows/prs-context/{feature-kebab}/plan.md` with `kind: plan`, `branch: plan/{plan-id-kebab}/wave-{N}` (the final wave), `base: <BASE_BRANCH>`, and a `# Description` that opens with a **Landing** section — merge this PR, with a merge commit, and no other; the phase and integration PRs are for review and are closed once it merges — followed by every phase and integration PR (wave by wave; plan order inside a wave; each integration PR right before its phase PR), each marked **already in base** when `git merge-tree --write-tree <BASE_BRANCH> <its branch>` prints the same tree as `git rev-parse <BASE_BRANCH>^{tree}` (its changes reached the base some other way, and it can be closed now), and the reverted deletions the wave merges flagged. Run `open-pr.sh` on it under the same PR policy as the phase PRs. This is the PR that lands the plan; a run that ends without it leaves the user to rebuild the merges by hand.
4. Send the user a final summary: the **plan PR URL** first (or why it was not opened — failed phases, PR policy, missing deps); {{FINAL_REPORT_BRANCH_SUMMARY}}; the **wave branches** in order, and which phase branches merged into each; phases that **failed** and the dependents each one **blocked**{{E2E_FINAL_REPORT_SCREENSHOTS}}; deferred phases (cross-repo + flag-removal); next steps for the human, including the two follow-ups a review of the plan PR usually needs — **a fix made on one phase branch after the run** is carried by merging that phase branch into each `integ-` and `wave-` branch that contains it, lowest wave first, then pushing them; **a base branch that moved** is merged into `wave-1`, then each `wave-{N}` into `wave-{N+1}` in order, never rebased, because every later branch is built on those commits. When `run_options.use_worktree = true`: include **every lane's** path + branch + summary file path + teardown command, and the integration worktree's. With the skill, build the teardown from that lane's `<worktree_summary>`: `git worktree remove <path>`, the per-engine drop-db line for each forked DB, and, when `state.compose` is set, `docker compose -p <state.compose.project_name> down`, then `docker volume rm` for each `state.compose.forked_volumes[].forked_name`, then `rm <state.compose.override_path>`. Never `down -v`: it also deletes the volumes listed in `state.compose.shared_volumes`, which belong to the main checkout (see prepare-worktree's **Teardown** step). With the project's command, it is the ready-to-run line from [Teardown with the project's command](#teardown-with-the-projects-command). Do NOT auto-run teardown — the user may still want a lane to debug review feedback or land follow-ups, and a failed phase's lane is the only place its state survives.
{{FINAL_REPORT_PR_NOTE}}
5. Flag-removal phase deferred → end with `/schedule` offer for the dedicated flag-removal skill.

## Important rules

- **Read AGENTS.md** in every phase prompt.
- **Stage explicitly.** No `git add -A`.
- **Subagents work in fresh sessions.** Each phase = a new subagent. The plan file plus the phase's dependency-closure tracking files = the context handoff.
- **Conductor owns git topology.** Phase-work subagents (implementer / conflict fixer) commit, and the reviewer never edits; none of them branch, push, {{PR_RULE_TAIL}}. The one exception is a **mechanical `integrate` delegate** spawned per `agent_models.integrate` — it exists precisely to run the conductor's integrate step (push + PR via `open-pr.sh`) on a cheaper model, and the conductor still dictates the branch/base topology it uses.
{{COAUTHOR_RULE_LINE}}
- **Trust the plan's per-phase model suggestion.** Implementer model selection lives in [implement-phase](../implement-phase/SKILL.md); the conductor never re-derives tiers.
- **The plan never names the reviewer, conflict-fixer or mechanical-step models.** The reviewer runs one tier above the phase's implementer, never into Tier 4 from below it; the others come from `agent_models` (see [Agent models](#agent-models--reviewer-conflict-fixer-and-mechanical-steps)), and an unset key means the spawn uses the runtime default.
- **Don't re-implement what a project skill encodes.**
{{UI_E2E_RULE_LINE}}
- **Two-tier verification, in order, every phase.** Inner scoped, then the outer gate — enforced inside [implement-phase](../implement-phase/SKILL.md). The outer gate always runs the repo-wide type/build gate; its test scope follows `run_options.full_test_suite` (scoped suite by default, full repo suite when opted in).
- **The review loop, every phase, no exceptions** — [review-phase](../review-phase/SKILL.md) is not optional and not inlined here, and a phase merges only on the reviewer's explicit approval.
- **Orchestrator never edits code.**
- **Feature flags = gates, not toggles for tests.**
- **Never remove a feature flag from this skill.**
- **Stop when escalation runs out** — at Tier 3, or at Tier 4 for a phase the plan put there.
- **Every stop for human input is a structured question.** Use `AskUserQuestion` (see **Asking the human** in [AGENTS.md](../../../AGENTS.md)) with 2–4 concrete options, the recommended one first. Never end a turn with a prose question or "reply go". Sub-agents return `NEEDS_INPUT`; the orchestrator relays it.
- **Honor opt-in flags.** `run_options.pause_between_phases` controls the [pause gate](#1g-pause-gate-opt-in); `run_options.generate_inline_comments` controls whether {{INTEGRATE_PHASE_DISPATCH}} drafts inline comments (always writes the file when that step runs at all — empty comments when off); `run_options.use_worktree` controls whether the [Resolve WORKROOT step](#step-05--resolve-workroot) provisions worktrees and thus what `WORKROOT` / `SANDBOX_TIER` resolve to; `run_options.full_test_suite` controls the outer-gate test scope ([Implement](#1a-implement)) — scoped suite by default, full repo suite when `true`; `run_options.parallel_phases` + `run_options.max_parallel_lanes` control how many phases the [scheduler](#dispatch-loop) keeps in flight.{{E2E_RUN_OPTION_RULE}}
- **The graph decides order, not the plan's numbering.** Never run a phase before every id in its `**Depends on**:` set is green, and never serialize two phases the graph says are independent just because one has a lower number.
- **A lane only ever knows its own dependencies.** Pass a phase the tracking summaries of its transitive dependency closure and nothing more. Telling a lane about a sibling's work that is not in its base branch makes it code against files it cannot see.
- **One worktree pool per plan run.** Size it once in the [pool step](#provision-the-lane-worktree-pool) and reuse each lane across phases. Never grow the pool mid-run; never silently fall back to the main checkout when provisioning fails (skill or project command), and never fall back to sequential without asking — parallel execution requires worktrees and refusing is the correct move.
- **Recycle a lane fully before reusing it** — save leftovers to a `refs/wip/` ref, reset, clean, cut the branch, reset the DB, install, in that order. A lane carrying a previous phase's migrations or caches silently invalidates the next phase's gates. No `reset_cmd` in the lane's summary (or no summary) and a migration on either side → re-provision that lane instead. A lane that will not recycle is replaced, not retried.
- **Every merged tree runs the full gate.** Each `integ-` base before its phase is dispatched, each wave merge, and the final wave before the plan PR — whatever `run_options.full_test_suite` says, with a test database that matches the tree.
- **Don't auto-tear-down any worktree.** Step 2 surfaces every lane's teardown command; the user runs them when ready. A failed phase's lane is the only place its state survives.
- **`WORKROOT` is resolved once per lane, used everywhere.** Every sub-skill takes `WORKROOT` / `SANDBOX_TIER` as data — no step re-derives worktree state, and no step reads another lane's. OS-level prevention (sandbox wrap in implement-phase when `SANDBOX_TIER = enforced`, denying the whole pool root) plus the stray-write backstop across the main checkout and every sibling lane, run after the implementer and after every fix round, keep foreign writes out; see [worktree-seam](../implement-phase/SKILL.md#3-spawn-the-subagent).
- **The orchestrator never edits code — merge conflicts included.** A conflicted or red wave or `integ-` merge goes to a fixer subagent in the integration worktree, then back through the merged-tree gate. A failed wave build is the wave's failure: its phases stay done.
- **A failed phase blocks its dependents, not the run.** Let in-flight lanes finish, mark the transitive dependents blocked, keep dispatching what is still reachable, and report the whole picture.
- **PR-context file + `open-pr.sh` is the only PR-creation path.** No raw `gh pr create` / `glab mr create` calls outside the bundled script.
{{DEPENDENCY_LICENSE_RULE_LINE}}
- **Never use `§N` shorthand to point at sections** — neither in this skill body nor in any rendered file (tracking, prs-context, branch description). Always use the section's full name with a markdown link when possible.

## Quick checklist (conductor — once per run, then per phase)

- [ ] Plan parsed; structured fields cached.
- [ ] Cross-repo + flag-removal phases identified + deferred, **with their transitive dependents**.
- [ ] Dependency graph built + validated (no cycles, no unknown ids, no missing `**Depends on**:` line); waves computed; file-overlap warnings resolved with the user.
- [ ] `WORKROOT` / `SANDBOX_TIER` resolved per lane ([Resolve WORKROOT step](#step-05--resolve-workroot)); lane pool + integration worktree provisioned, summaries captured, schedule confirmed by the user when `use_worktree = true`.
- [ ] This phase dispatched only after every id in its `depends_on` was green; its `base_branch` computed from that set (not from plan order).
- [ ] Lane recycled before reuse: leftovers saved to `refs/wip/`, tree reset and cleaned, phase branch cut from its base, DB reset via its `reset_cmd`, dependencies installed when they changed.
- [ ] [implement-phase](../implement-phase/SKILL.md) run: prompt composed with **Goals + Non-goals** + **Guiding Decisions** + relevant **Data Model Changes** subsection + **dependency-closure** tracking summaries + this phase's body; agent claimed off the roster and model resolved from their tier (cheapest available); implementer report received.
- [ ] [review-phase](../review-phase/SKILL.md) run: the reviewer explicitly approved; every fix round re-ran the outer gate and was committed; questions only a person could settle were asked and recorded; when worktrees are in use, `git -C <tree> status --short` clean after the implementer and after every fix round, for the main checkout **and every sibling lane**.
- [ ] Desk check, when `run_options.desk_check = true` and the phase is marked `yes`: dev-desk-check ran in phase mode against this lane's own app; Blocker / Major findings in the phase's diff were fixed, re-gated, committed and re-reviewed; the result and report path are in `phase-{id}.md` and the PR-context `## Q.A.` section.
- [ ] {{INTEGRATE_PHASE_DISPATCH}} run: {{BRANCH_CHECKLIST_LINE}}{{PR_CHECKLIST_NOTE}}
{{COMMIT_STRATEGY_CHECKLIST_BLOCK}}
  - [ ] **Open PR via context file** decision applied per matrix (PR policy + `generate_inline_comments`): file written when at least one of policy=create / comments=true holds; `open-pr.sh` run when policy=create AND deps available (PR URL captured); per-comment failures (exit 1) and hard failures (exit 2) surfaced.
- [ ] `TRACKING_{plan-id}/phase-{id}.md` written on this phase's own branch; `run.md` updated by the conductor only; no lane touched another lane's file.
- [ ] Wave branch built + `waves/wave-{N}.md` written when this phase completed its wave; every merge, clean or conflicted, followed by the full merged-tree gate; conflicts and red merges resolved by a fixer, never by the conductor; reverted deletions flagged.
- [ ] One-paragraph user update sent per phase completion (PR URL or pending-file path included; lane named; what the scheduler picked up next).
- [ ] Every `NEEDS_INPUT` report relayed as an `AskUserQuestion` prompt; answers recorded in tracking; no prose question left at the end of a turn.
- [ ] If `run_options.pause_between_phases = true`: stopped dispatching, let in-flight lanes drain, prompted user (`Continue` / `Pause` / `Stop`); honored answer. Else: next ready phase dispatched immediately.
- [ ] On run end: final wave branch built; tracking directory deleted; plan PR opened (final wave branch → `<BASE_BRANCH>`, the one PR that lands the plan, every phase + integration PR listed, already-in-base ones marked) when every phase is done and the final wave passed every gate and the strategy opens per-phase PRs; final summary leads with the plan PR URL and lists wave + phase branches{{FINAL_CHECKLIST_PR_NOTE}}, failed phases with the dependents they blocked, every lane's teardown command; any `status: pending` PR-context files listed with publish command; `/schedule` offer for flag-removal if applicable.
