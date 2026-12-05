---
name: vinta-bootstrap-ai-tools
description: Bootstrap a project's AI-tooling layout (root `AGENTS.md`, `ai-tools/skills/`, `ai-tools/agents/*.yaml`) plus the multi-vendor setup script that wires the canonical sources into Claude Code, Cursor, Codex, and VS Code Copilot. Project-agnostic — adapts to whatever stack it finds. Detects langs, frameworks, build tools, deploy paths, multi-tenancy patterns, and CI conventions, interviews the user for the gaps, then drafts AGENTS.md, the foundation sub-agents (implementer / reviewer / fixer), and a starter set of project-specific skills. Stack-specific skill + agent templates (Medplum, Django, …) live as resources and get copied when the detected stack matches. Use when invoked in a fresh repo that doesn't yet have an `ai-tools/` directory, or to refresh an existing one. Orchestrates several sub-skills — see "Sub-skill flow" below.
---

# Bootstrap AI tools

This skill produces, in the target repo:

- `AGENTS.md` at the **repo root** — universal project conventions read by Claude Code, Cursor, Codex, Copilot. The one AI-tooling doc that lives outside `ai-tools/`: the tools expect it at the root, and its relative links only resolve for every reader from there.
- `ai-tools/skills/<name>/SKILL.md` — domain-specific skills (always: foundation set + stack-matched copies).
- `ai-tools/agents/<name>.yaml` — vendor-agnostic sub-agent definitions; the setup script materializes per-vendor copies.
- `ai-tools/scripts/setup-ai-tools.mjs` + a `setup:ai-tools` script alias (run with the project's package manager).
- All vendor symlinks + generated agent files (Claude markdown, Cursor markdown, Copilot `.agent.md`, Codex TOML).

Project-agnostic. Adapts to whatever the analysis finds. Stack-specific skill + agent templates (Medplum, Django, ...) live under [`resources/stacks/`](resources/stacks/) and get copied when the detected stack signals match.

## Sub-skill flow

This orchestrator runs six sub-skills in order. Each is its own SKILL.md so it can be invoked standalone (e.g. to refresh just AGENTS.md without redoing analysis from scratch).

1. [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) — walk the repo, build a structured inventory: languages, frameworks, build tools, test frameworks, deploy targets, monorepo shape, env model, multi-tenancy patterns, CI providers. Outputs an in-memory inventory the rest of the flow consumes.
2. [vinta-write-agents-md](../vinta-write-agents-md/SKILL.md) — synthesize the root `AGENTS.md` from the inventory + a focused interview for what the analysis can't see.
3. [vinta-derive-subagents](../vinta-derive-subagents/SKILL.md) — author `ai-tools/agents/*.yaml`. Always emits the foundation trio (`implementer`, `reviewer`, `fixer`); adds stack-specific specialists when the user supplies a template for a matched stack.
4. [vinta-derive-skills](../vinta-derive-skills/SKILL.md) — author `ai-tools/skills/*/SKILL.md`, and create the plan directory (`ai-plans/.gitkeep`) when it is missing. Always copies the project-agnostic foundation set (`plan-feature`, `create-spec`, `create-qa-use-cases`) verbatim from its bundled resources. Generates `implement-plan` from a parameterized template using project specifics. Asks the user whether the optional `add-e2e-test` and `add-env-var` skills are needed. Asks for stack-specific templates per matched stack.
   - *Optional, after step 4:* [Generate the worktree command](#optional-step--generate-the-worktree-command) — only when the `prepare-worktree` answer was `generate a provisioning script`. Writes `prepare.sh` / `teardown.sh` into the project from bundled templates.
5. [vinta-migrate-plans-specs](../vinta-migrate-plans-specs/SKILL.md) — find any pre-existing implementation plans / feature specs scattered across the repo (`docs/`, `specs/`, `plans/`, root markdown, etc.) and propose moving them to the canonical layout, one folder per feature: `ai-plans/YYYY-MM-DD-{feature-name}/YYYY-MM-DD-{FEATURE_NAME}_{PLAN|SPEC}.md`. Read-only by default; every rename is gated on per-file user approval. Skipped automatically when the analysis finds no candidates.
6. [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) — copy the canonical `setup-ai-tools.mjs` into `ai-tools/scripts/`, wire the package script alias, run setup, verify all vendor paths resolve. Then install the skills of any enabled integration (D.2) through that tool's own CLI.

**The install step runs last, and nothing after it loads a `vinta-*` skill.** `npx vinta-ai-workflows install` put the bootstrap skills in real vendor directories (`.claude/skills/vinta-*`, …), and the install step replaces those directories with symlinks to `ai-tools/skills/`. From then on, no `vinta-*` skill can be loaded in this session or any other. So load [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) only after every other sub-skill finished. The [Verification](#verification) below is part of this skill, already loaded, so it still runs. To run a `vinta-*` skill later, install the bootstrap skills again with `npx vinta-ai-workflows install`.

Each sub-skill returns a short status report. Don't run the next sub-skill until the previous finished cleanly. If a sub-skill fails or surfaces ambiguity, resolve it with the user before continuing — as an `AskUserQuestion` with concrete options (e.g. `Retry <sub-skill> (Recommended)`, `Skip it, continue`, `Stop`), never as a prose question at the end of the status report.

### Sibling skill — `create-qa-use-cases`

[create-qa-use-cases](../vinta-derive-skills/resources/foundation-skills/create-qa-use-cases/SKILL.md) lives alongside the five sub-skills above but is **not** dispatched by the orchestrator at bootstrap time. It serves two distinct purposes:

- **Foundation skill that ships to the target**. [vinta-derive-skills](../vinta-derive-skills/SKILL.md) copies the same SKILL.md (bundled at `derive-skills/resources/foundation-skills/create-qa-use-cases/SKILL.md`) into the target's `ai-tools/skills/create-qa-use-cases/`.
- **Sub-skill of `plan-feature` at runtime in the target**. When `plan-feature` runs in the target project and detects no `QA_USE_CASES.md`, it invokes `create-qa-use-cases` to bootstrap the doc from the active feature's spec + plan.

The bootstrap orchestrator doesn't need to invoke it directly. It just needs to make sure derive-skills ships it as part of the foundation set.

## When to use

- Repo has no `ai-tools/` directory and the user wants to introduce Vinta's setup.
- Repo has a partial setup and the user wants to refresh / extend it. (This orchestrator is idempotent in spirit — sub-skills read what's there before writing.)
- Forking the Vinta conventions into a new project.

If the repo already has an `AGENTS.md` (at the root, or at the legacy `ai-tools/AGENTS.md` path), **do not overwrite** without explicit confirmation. The orchestrator's first interview question covers this.

## Hosted by maestro

Maestro's page (and Maestro Desktop, through it) can run this skill as a hosted session: a person clicks **Set up this project** on a project that has no foundation skills yet, and maestro runs this orchestrator in a headless agent session. You are hosted when your first message says so and `VINTA_AI_MAESTRO_AUTHORING_SESSION` is set in your environment. The whole flow, every sub-skill included, then changes in four ways. *What* each step asks, and in what order, stays as written.

- **Every question is a decision in an interview round.** Nobody reads your terminal. Wherever this skill or a sub-skill says `AskUserQuestion` (or its per-vendor equivalent in [asking-the-human.md](../vinta-write-agents-md/resources/asking-the-human.md)), write that question as a decision in `rounds/round-NN.json` in the interview directory the first message names, end the turn with `status: AWAITING_ANSWERS` and `round: NN`, and read the answers file when maestro says the round is answered. The rules are the "Hosted by maestro" section of the interview-ui skill this bundle carries ([interview-ui](../vinta-derive-skills/resources/foundation-skills/interview-ui/SKILL.md)), and the round format is the schema the first message points to. The rounds are the ones [What to ask, round by round](#what-to-ask-round-by-round) lays out, each decision shaped as [How each decision looks](#how-each-decision-looks) says, and the last one is the read-back. Never ask in chat. A sub-skill's per-file approvals (`vinta-migrate-plans-specs`) become one multi-select decision listing the files.
- **Write only the corridor.** The first message lists the paths you may write: `AGENTS.md`, the config, `ai-tools/`, the vendor directories and their links, `package.json` for the script alias, and the plans directory. Maestro shows that list to the person before the session starts, and lists on its page any other file a turn changes. When a step needs a file outside it (a worktree script directory other than `scripts/worktree/`, a stack pack's test-config edit), say so in the round that leads to it, so the person expects it.
- **Install nothing yourself.** As in a terminal: print an integration's install command, never run it. Running the project's own `setup:ai-tools` script is part of the install step and stays.
- **End every turn with a status block.** After the [Verification](#verification), end with `status: DONE` and an `artifacts:` list of the files you wrote, at least `.vinta-ai-workflows.yaml` and `AGENTS.md`. Maestro holds the `DONE` when the config parses, `ai-tools/skills/` exists and every listed file exists inside the corridor. When you cannot go on, end with `status: BLOCKED` and a one-line `reason:`. The install step removes the bootstrap skills, this one included. So finish every round before loading [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md): a cut-off turn after it can no longer reread this file.

## Interview (Step 0 — before any sub-skill writes)

The failure this interview exists to prevent is a setup nobody chose: commands guessed from file names, policies the team never agreed to, skills shipped because they were on by default. Every decision with more than one reasonable answer is asked, with what the analysis found quoted back and each option's consequences stated, before `.vinta-ai-workflows.yaml` is written. The interview runs in rounds, like the `create-spec`, `plan-architecture` and `plan-feature` interviews, and ends with a read-back the person confirms.

Only round 1 runs before any sub-skill. [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md), which only reads, runs right after it, because every later round offers what the analysis found as its options. No sub-skill that writes runs until the read-back is confirmed.

### The surface

**Hosted by maestro.** When your first message says maestro hosts this session (`VINTA_AI_MAESTRO_AUTHORING_SESSION` is set), the surface is the browser, and there is nothing to ask about it. Follow [Hosted by maestro](#hosted-by-maestro) above and the **Hosted by maestro** section of the [interview-ui](../vinta-derive-skills/resources/foundation-skills/interview-ui/SKILL.md) skill this bundle carries: no `interview start|wait|stop`, no chat or `AskUserQuestion` questions, and every turn ends with a status block.

**Otherwise**, ask once, before round 1, via `AskUserQuestion`: *"Where do you want to make the setup decisions?"*, with `In the browser (one decision per screen, with what I found beside each) (Recommended)` and `Here in chat`. The project has no `ai-tools/skills/interview-ui/` yet (this skill writes it), so the browser surface follows the copy this bundle carries, [interview-ui](../vinta-derive-skills/resources/foundation-skills/interview-ui/SKILL.md), with `bootstrap` as the interview slug and `.vinta-ai-workflows/interviews/bootstrap/` as its directory. The browser needs `vinta-ai-maestro` runnable from the project (`npx --no-install vinta-ai-maestro interview --help`, or `npx vinta-ai-maestro interview --help` when the person accepts fetching it), Node ≥ 22, and a browser on this machine. When any of them is in doubt, say so, put `Here in chat` first as the recommendation, and say why. Before the first round on the browser surface, add `.vinta-ai-workflows/` to `.gitignore` when it is missing, so the interview files never show as untracked; [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) adds the same line, so it is not a second change.

**Chat surface.** Every question goes through `AskUserQuestion` — the harness's structured question tool, which renders clickable options plus a free-text field. On harnesses other than Claude Code, use the equivalent tool listed in [asking-the-human](../vinta-write-agents-md/resources/asking-the-human.md), and follow its shape rules: 2–4 options, recommended first with ` (Recommended)`, no "Other" option, up to 4 questions per call (3 on Codex). A round becomes as many calls as it needs, in the order below. For open-ended questions, offer the candidates the analysis found (detected commands, paths, environments, branch names) as options; the free-text field covers the rest. Plain prose only when there is no candidate at all, one question per message. Each question's `*Why:*` line goes in its question text, shortened, and each option's consequence in its description.

### What to ask, round by round

The groups below ([A](#a-scope) to [F](#f-design-system-doc-designmd)) hold every question and its rules: the options, when to skip a question, and which config key the answer lands in. This section says which round asks which question, and why each matters; the `*Why:*` line is the decision's `why`. A question is asked only when the group's rules say so (C.9 only with a test framework, D.8 only for an API-only repo, …). Skip a question the repo **settles**, and quote what settled it in the round's `intro` (or the batch's preamble in chat): "settled by the `origin` remote", "settled by `package.json:14`". Never treat a guess as settled: a `lint` script settles the lint command, a `.prettierrc` alone does not settle whether the team lints.

**Round 1 — Scope.** Before any sub-skill runs.

1. A.1 Existing setup — only when `ai-tools/` or an `AGENTS.md` is already there. *Why: a refresh reads and reconciles what is there; a fresh bootstrap would draft over the team's own edits.*
2. A.2 Which sub-skills run. *Why: a skipped sub-skill leaves its files as they are, and a later one reads the inventory or files it would have written.*
3. A.3 Vendor coverage. *Why: only the chosen tools get links and generated agent files, and each extra tool is another copy kept in sync.*

Then run [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) (or read the prior inventory when A.2 skipped it).

**Round 2 — What the analysis found, and how the team works,** with the inventory summed up in `intro`: languages, frameworks, package manager, test runners, CI, deploy targets, each with the file that shows it.

4. B Anything the analysis missed. A `text` decision, `required: false`, with the inventory in its `context`. *Why: every later default comes from the inventory, so a missed service or a misread framework spreads into AGENTS.md, the commands and the skills.*
5. C.1 Code style, and the lint command. *Why: agents run the lint command in every gate, so a wrong one fails every phase, and a stand-in for a missing linter runs the same check twice.*
6. C.2 Test frameworks. *Why: it decides whether `write-unit-test` ships and which framework pack it carries.*
7. C.3 Code host — settled by the `origin` remote whenever there is one. *Why: it picks how `implement-plan` and `open-pr-from-context` open PRs.*
8. C.4 PR creation policy. *Why: with `branches-only`, no agent ever opens a PR, and every PR-shaped feature (canvases, PR context) has nothing to attach to.*
9. C.5 Co-author trailers. *Why: every agent commit carries the answer, and a repo that forbids trailers rejects the commits that have one.*
10. C.6 Deploy targets. *Why: AGENTS.md tells agents what a change can break in production, and the plans' rollout notes follow it.*
11. C.8 Commit strategy. *Why: it decides how many branches and PRs a plan produces, which is what reviewers live with.*

**Round 3 — What is already here,** with what the [Existing AI-tooling artifacts](../vinta-analyze-codebase/SKILL.md#11-existing-ai-tooling-artifacts) scan found listed in `intro`.

12. E One decision per artifact, never one for the whole list: a group for the instruction docs, one for the skills and one for the sub-agents, each artifact's path and first lines in its `context`. Integration-owned skills get no decision; say so in the group's first decision. *Why: an artifact nobody asked about is one the bootstrap overwrites or orphans, and a teammate's three skills are exactly what gets lost.*
13. F `DESIGN.md` disposition, and its globs — only when the file exists. *Why: agents read it before writing UI only when it is wired in, and the file is the team's, so it is never rewritten.*
14. The per-file moves `vinta-migrate-plans-specs` proposes, as one `multi` decision listing every file, when A.2 kept that sub-skill and the scan found candidates. *Why: a move breaks every link to the old path.*

**Round 4 — Policies,** with rounds 2 and 3 quoted back where they bear on a question.

15. C.7 Dependency license policy: the enforcement, then the forbidden list, the existing overrides and the notes when it is not `Off`. *Why: agents add dependencies on their own, and one viral license in a shipped product is a legal problem, not a code one.*
16. C.9 Test conventions — only with a test framework, the inferred values as the recommended options. *Why: the rendered `write-unit-test` writes tests in this shape, and a house style that differs from the suite gets rewritten in review.*
17. C.10 Agent model tiers. *Why: unset roles run on the runtime's default model, often the most expensive one, for mechanical work.*

**Round 5 — Skills and integrations,** with the always-on set listed in `intro` as already included (see [D](#d-optional-foundation-skills)).

18. D.1–D.9 One decision per optional skill the group's rules ask about. *Why: each one ships a skill agents load and a team maintains; a skill nobody uses is noise in every agent's context.*
19. D.2 One decision per integration whose condition holds. *Why: the tool installs its own skill and asks for its own setup, which the team takes on.*
20. C.11 Maestro defaults, the opening question only. *Why: without project defaults, every plan's `.workflow.json` repeats the gates, pools and chores, and drifts.*

**Round 6 — Follow-ups,** with each answer that led to a follow-up quoted in its decision's `context`.

21. The follow-ups of every round-5 answer that has them: `add-one-off-script`, `prepare-worktree` (whichever provisioner was picked), the `implement-plan` worktree and parallel-lane defaults, the `systematic-debugging` MCP servers and the `handoff-to-client` config. *Why: each lands in the config the rendered skill reads at runtime, and a default that does not match the project fails on the first run.*
22. C.11's questions, when the answer was `Set project defaults`: the gates, the type-check command, scoped gates, the test-suite pool, the files git does not carry, the cache ignores, the CI checks, codegen and the registries. *Why: maestro runs these in every lane, and a lane missing an env file or a gate fails in ways that look like code problems.*

A question that depends on an answer in the same round waits for the next round: the clarity loop below asks it (C.11's per-type commands, cold lanes, the fresh database and when the full suite runs all depend on round 6's answers). A round with no question left is not written; renumber the rest.

### How each decision looks

- **`context`** quotes what bears on the decision: what the analysis found with its `path:line` (the `lint` script in `package.json:14`, the `origin` remote, the `.gitignore` lines), what an existing AGENTS.md already says, and earlier answers.
- **Options are the candidates the analysis found.** The most specific one first and marked `recommended: true`, with why in its `description`. A question with candidates and room for more gets `allow_other: true`. A question with no candidate at all is a `text` input whose `placeholder` is a real example answer. A multi-select question is `input.type: multi`.
- **`consequences` on every option** says what picking it does to the project: which skills ship or stay out, which config key it writes, which files the next steps create or change, and what an agent does differently on every run.
- **A diagram only when the decision is a shape.** A.3's vendor links (each tool's directory linked to `ai-tools/`) and C.8's branches and PRs per plan are worth a Mermaid fence in `context`; a command or a yes/no is not.
- **Files outside the corridor.** When an answer leads to a file this skill does not usually write (a worktree script directory other than `scripts/worktree/`, a stack pack's test-config edit, a `.gitignore` line, a Makefile target), the option's `consequences` names it, so the person expects it.

[resources/examples/round-02.json](resources/examples/round-02.json) is a round 2 written this way, and [resources/examples/readback.json](resources/examples/readback.json) a read-back, both for a made-up Django and React project. Shape your rounds on them; never copy their content.

### The questions

Every question, with its options, when it is skipped and where its answer lands. The rounds above say when each one is asked.

#### A. Scope

1. **Existing setup?** `ai-tools/` already present → confirm: refresh in place, or stop and route to specific sub-skill (e.g. just re-run install-ai-tools-setup). `AskUserQuestion` options: `Fresh bootstrap`, `Refresh in place`, `Stop, run a specific sub-skill instead`.
2. **Which sub-skills to run?** Default = all six in order. `AskUserQuestion` options: `All six`, `Skip analyze-codebase (use prior inventory)`, `Skip derive-skills (foundation only)`, `Skip migrate-plans-specs (no prior planning docs)`, `Custom selection (ask me)`.
3. **Vendor coverage.** Which AI tools does the team use? `AskUserQuestion` multi-select: `Claude Code`, `Cursor`, `VS Code Copilot`, `Codex`. Record the answer as the schema's `vendors` values: `Claude Code` → `claude`, `Cursor` → `cursor`, `VS Code Copilot` → `copilot`, `Codex` → `codex`. Never write `claude-code` in `.vinta-ai-workflows.yaml`: the schema rejects it. The install step passes the same values to the setup script's `--only` flag.

#### B. Stack detection

Don't ask yet — let `vinta-analyze-codebase` do its scan first, then echo back what it found and ask "anything I missed?". The interview for stack details lives inside each sub-skill where the question is most relevant.

#### C. Project conventions worth surfacing early

These bleed across sub-skills, so capture once now:

1. **Source of truth for code style** — Biome, Prettier, ruff, black, gofmt, etc. (`AskUserQuestion` with the common options + `Other (I'll list)`).
   - **Lint command.** `AskUserQuestion` (header `Lint`): the lint commands the analysis found (a `lint` script, `ruff check`, `pre-commit run`, …), the most specific first and marked ` (Recommended)`, plus `No linter — leave commands.lint unset`. When the analysis found no lint script and no linter config, put `No linter` first as the recommendation, and keep one option for the command the team says it uses. On `No linter`, write no `commands.lint` line. Never stand the type check or the build in for it: that runs the same check twice in every gate, and tells agents the project lints when it does not. The plan-execution skills then skip their lint step and say why, and the maestro gate question below offers no `lint`.
2. **Test framework(s)** — Vitest, Jest, pytest, Go test, etc. Multi-select.
3. **Code host** — GitHub, GitLab, Bitbucket, self-hosted, other. Read it from the `origin` remote; a repo with no remote yet is `other`. Drives the `implement-plan` template's PR-creation block.
4. **PR creation policy** — agents open PRs, or only push branches and humans open PRs?
5. **Co-author trailer policy** — repo allows AI co-author trailers in commits, or strictly human-only?
6. **Deploy targets** — Vercel, AWS, Kubernetes, Heroku, custom, none.
7. **Third-party dependency license policy.** Should agents check the SPDX license of any new dep against a forbidden list before running `npm add` / `pnpm add` / `pip install` / `poetry add` / `uv add` / `cargo add` / `go get` (etc.)?
   - **Enforcement.** `AskUserQuestion` options: `Block (recommended)` — refuse install + surface violation, ask user to confirm override before proceeding; `Warn` — proceed but flag in the phase report; `Off` — skip the check entirely.
   - **Forbidden SPDX list.** Show the default seed (`GPL-2.0-only`, `GPL-3.0-only`, `AGPL-3.0-only`, `SSPL-1.0`) targeting viral copyleft licenses, then ask via open prose: *"Add or remove entries? Common additions: `LGPL-2.1-only`, `LGPL-3.0-only`, `BSL-1.1`, `EUPL-1.2`, `CC-BY-NC-*` (non-commercial)."* Skip when enforcement = `Off`.
   - **Existing overrides (optional).** Open prose: *"Any packages already in the manifest with a forbidden license the team has accepted? Format: `<package> <SPDX-id> <one-line reason>`. Leave blank if none."* Each entry lands in `policies.dependency_licenses.allowed_overrides[]`. Skip when enforcement = `Off`.
   - **Notes (optional).** Open prose: *"Any nuance the structured fields can't capture? (e.g. 'LGPL fine for dynamic linking only', 'viral-license deps go through @counsel before merge'.)"* Lands in `policies.dependency_licenses.notes`.
8. **Commit strategy** — how `implement-plan` should structure branches + commits across phases. `AskUserQuestion` options:
   - `Stacked branches (default) — one branch + one PR per phase, stacked on top of each other` — current behavior. Each phase ships one commit on its own branch; reviewers see one PR per phase.
   - `Modular commits — one branch + one PR for the whole plan, atomic commit per logical unit` — each phase produces multiple commits (one per service / use-case wire-up / init / serializer field / refactor / fix). Tests travel in the same commit as the code they test. Reviewers read the commit list as a TOC.
   - `Ask me each run` — `implement-plan` prompts at Step 0 (alongside `pause_between_phases` / `generate_inline_comments`) and caches the answer in `TRACKING_{plan-id}.md`.

   Lands in `.vinta-ai-workflows.yaml` `policies.commit_strategy`. Drives the `implement-plan` template's branch / commit / PR-opening flow + the `amend-plan` skill's supported-strategies check.

9. **Test conventions for `write-unit-test`.** The `write-unit-test` foundation skill ships **by default whenever a unit-test framework is detected** (item 2 above) — it's not an opt-in in group D. Capture the project's test conventions so the rendered skill matches the suite instead of imposing a house style. Land them under `skills.write-unit-test.*` in `.vinta-ai-workflows.yaml`.

   **On an existing project, infer first, then confirm.** [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md#6-tests)'s `tests.conventions` block reports the dominant patterns it read from the suite (test style, data setup, assertion style, DB isolation, plus any recurring extras). Present those inferred values as the defaults and ask only "these match? anything to change?". On a greenfield project with no tests yet, ask directly (recommend `framework-default` for all four — the shipped framework pack already encodes the idiomatic choice). Skip this item entirely when no test framework was detected (`foundation_skills.write-unit-test: disabled`).

   Four structured `AskUserQuestion` fields (each offers a `Framework default` option — pick it to defer to the pack):
   - **Test style** — `Standalone functions`, `Test classes`, `Framework default`. → `test_style`.
   - **Test-data setup** — `Factory classes / builders`, `Fixtures`, `Inline in the test`, `Framework default`. → `data_setup`.
   - **Assertion style** — `Plain assert / expect`, `Framework assertion methods (self.assertEqual …)`, `Framework default`. → `assertion_style`.
   - **DB isolation** — `Transaction rollback`, `Truncate between tests`, `Recreate schema/DB`, `Framework default`. → `db_isolation`.

   **Additional conventions (optional).** Open prose: *"Any recurring test conventions the four fields above don't capture? (e.g. 'co-locate tests as `*.test.ts` next to source', 'name tests `should_<behavior>_when_<condition>`', 'mock HTTP with our recorded-cassette helper'.)"* On an existing project, seed this from the extras `vinta-analyze-codebase` surfaced and let the user trim. Each entry lands in `skills.write-unit-test.additional_conventions[]`. Leave empty when there's nothing project-specific — the universal rules + framework pack already cover the essentials.

10. **Agent model tiers (optional).** The plan-execution family picks the **implementer** model per phase from the plan itself, and `review-phase` runs its reviewer one tier above the implementer, so neither is asked here. The merge-conflict **fixer** and the mechanical steps (**worktree prep**, **opening the PR / integrate**) have no model input unless the project sets one. Offer to pin each to a **tier** (1–4) into the same table `plan-feature` uses — `ai-tools/skills/plan-feature/resources/ai-models.yaml` — so cheap mechanical work runs on a cheap model. `AskUserQuestion`: `Use recommended defaults (fixer 2, worktree prep 1, integrate 1)`, `Customize each`, `Leave unset — every spawn uses the runtime default`. On `Customize each`, ask a per-role tier (1–4) for `fixer` / `worktree_prep` / `integrate`. Never ask for or emit `reviewer`: `agent_models.reviewer` is deprecated and ignored. Land the chosen tiers in `.vinta-ai-workflows.yaml` `agent_models`; omit any role the user leaves unset (unset → runtime default). Recommend the defaults for most teams; recommend `Leave unset` only when the runtime exposes a single model anyway. Note `worktree_prep` is a no-op unless `prepare-worktree` is enabled, and setting `worktree_prep` / `integrate` makes `implement-plan` delegate those steps to a cheap subagent instead of running them inline.

11. **`vinta-ai-maestro` defaults (optional).** Every plan `plan-feature` writes ships a `.workflow.json` that [vinta-ai-maestro](https://github.com/vintasoftware/vinta-ai-workflows/tree/main/packages/vinta-ai-maestro) executes, and most of what is in it repeats from plan to plan: which gates every phase runs, the pool the test suite contends for, the review and comment-hygiene chores. A `maestro:` section here holds those once, and each plan states only what is different. `AskUserQuestion` (header `Maestro`): `Set project defaults (Recommended)`, `Skip — plans carry everything themselves`. Recommend skipping only when the team does not run maestro.

   On `Set project defaults`, capture:
   - **Gates every phase runs.** Multi-select `AskUserQuestion` over the types the commands above give a command for: `typecheck` (from `commands.typecheck`, else `commands.build`), `lint` (only when `commands.lint` is set), `test` (from `commands.test_unit`), and `e2e` only when `add-e2e-test` is enabled. → `maestro.defaults.gates`.
   - **The type-check command.** Only when `typecheck` is selected. Maestro's `typecheck` gate, and the `project.commands.typecheck` line it hands to agents, run `commands.typecheck` when it is set and `commands.build` otherwise, so a project whose build is not its type check needs `commands.typecheck`. `AskUserQuestion` (header `Type check`): the type-check command [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) found (`npm run typecheck`, `tsc --noEmit`, `mypy .`) marked ` (Recommended)` when it differs from `commands.build`, then `The build is the type check (<commands.build>)`. The first lands in `commands.typecheck`; the second emits nothing. Ask this before the next question, so its `Same as commands.*` option names the right line.
   - **A different command for maestro.** `AskUserQuestion` per selected type: `Same as commands.* (Recommended)` (naming the line, e.g. `commands.typecheck`), `Different for maestro (I'll give it)`. Teams pick a different one when lanes need a flag the inner loop does not, e.g. `pytest --reuse-db -n auto`. `Same as commands.*` emits nothing: maestro reads the `commands.*` line itself (`commands.typecheck`, else `commands.build`, for `typecheck`). `Different for maestro` → `maestro.gates.<type>.cmd`. `implement-plan` keeps running `commands.*`.
   - **Scoped gates.** Only when `test` (or `lint`) is selected: should a phase's gate run narrowed to the files the phase changed until its review approves, with the full command run after the review and on every merged tree? `AskUserQuestion`: `Yes — scoped until review, full after (Recommended)`, `No — full command every time`. On `Yes`, propose a template with `{changed_files}` for the detected runner (`npx vitest related {changed_files} --run --passWithNoTests`, `npx jest --findRelatedTests {changed_files} --passWithNoTests`, `pytest --testmon {changed_files}`, `ruff check {changed_files}`) and confirm it. Maestro runs the template in a plain shell, not through a package script, so `node_modules/.bin` is not on the PATH: a Node tool needs the package manager's runner (`npx`, `pnpm exec`, `yarn`, `bunx`), and a Python tool needs its environment's (`uv run`, `poetry run`) unless the shell already finds it. A scoped test command must exit 0 when no test relates to the changed files, as after a phase that touches only docs or config. Vitest and Jest exit 1 then unless they get `--passWithNoTests`, and pytest exits 5 when it collects nothing, so check the template on a change with no tests before you propose it. It lands in `commands.test_unit_scoped` / `commands.lint_scoped`, where `implement-plan` reads it too. `No` sets `maestro.defaults.gate_scope: full`.
   - **Cold lanes.** Only when the scoped template narrows by a cache, as `pytest --testmon` does with `.testmondata`. A lane has no cache until a run builds one, and a testmon run without one runs **every** test, serially: one observed run spent 30–40 minutes per phase gate that way. Say so, and that `--testmon` together with `-n` (xdist) trades correctness for speed — testmon cannot see which tests a worker ran, so the project's scoped line normally runs without `-n`. `AskUserQuestion` (header `Cold lanes`): `Run the full suite in parallel until a lane has a cache (Recommended)`, `Keep the scoped command — it handles a missing cache itself`. On the first, emit `maestro.gates.test.scope_cache` (the cache path, relative to the repo, e.g. `apps/api/.testmondata`), `maestro.gates.test.cold_cmd` (the parallel full suite, e.g. `make test`), and `maestro.project.lane_seed` with the same paths, so a lane is handed a copy from its dependency's lane. When the scoped line is a task-runner target (`make test_changed`), also propose the fallback in the target itself, so `implement-plan` and a person get it too:

     ```make
     test_changed:
     	@if [ ! -f .testmondata ]; then $(MAKE) test; else <the testmon command>; fi
     ```

     Show it as a proposed edit and apply it only on the user's yes.
   - **Fresh database in the integration worktree.** Only when the test command keeps its database between runs (`--reuse-db`, `--keepdb`, a fixture that skips migrations on an existing schema). Maestro's integration worktree runs merges for different branches one after another, and a reused database applies each tree's migrations on top of the last tree's — one observed run had three merges fail on columns and tables that belonged to another branch. `AskUserQuestion` (header `Fresh DB`): `Recreate the database there when the tree changes (Recommended)`, `Keep reusing it`. On the first, propose the fresh form of the command (`--create-db` in place of `--reuse-db`, or `make test_reset test`), confirm it, and emit it as `maestro.gates.test.fresh_cmd`, plus `tuning.allowed_flags: ['--create-db']` when the flag form fits, so the run coordinator can add the flag without being refused for rewriting the command. Then name the migration files from the inventory as globs (`apps/*/migrations/*.py`, `db/migrate/*.rb`, `prisma/migrations/**`) and emit them as `maestro.gates.test.fresh_when`: a phase that rewrites or renames one of its own migrations moves the tree forward and still leaves a reused database recording the old one, and these globs are what tell maestro so. Offer them as candidates in the same confirmation rather than as a second question.
   - **When the full suite runs.** Only on `Yes` above. `AskUserQuestion`: `After each review and on every merged tree (Recommended)`, `Only on merged trees`, `Only on merged waves`. The first is the default and emits nothing. `Only on merged trees` skips the per-phase full run after review (`maestro.defaults.verify_gates: scoped`), for a suite too slow to run once per phase. `Only on merged waves` also leaves multi-dependency bases unchecked (`verify_gates: scoped` and `base_gates: off`).
   - **A test-suite pool.** `AskUserQuestion`: `One suite at a time (Recommended for DB-backed suites)`, `Two at a time`, `No limit`. A limit emits `maestro.resources.test-suite` (`kind: semaphore`, `capacity` 1 or 2, `scope: host`) and `maestro.gates.test.requires: [test-suite]`. `scope: host` makes the limit hold across every maestro run on the machine, not just within one: two runs on one laptop, each with a one-suite limit, otherwise run two suites at once — the contention the limit exists to prevent. Then offer the runner's command patterns as the pool's `match` (`pytest*`, `uv run pytest*`, `pnpm test*`), which makes agents take the lease before running tests by hand.
   - **Files git does not carry.** A maestro lane is a worktree and has only what git tracks. Read `.gitignore` for entries with a tracked `*.example` / `*.sample` / `*.template` sibling, the compose file's `env_file:` lines, and the gitignored settings module the framework imports (`DJANGO_SETTINGS_MODULE`'s local module, typically). Propose the list in a multi-select `AskUserQuestion` (header `Env files`), each path pre-selected; the user confirms or drops entries. → `maestro.project.env_files`. Every hook, gate and `manage.py` call in a lane depends on these, and a plan that omits them fails in ways that look like code problems. Nothing found → omit the key and say so.

   - **Test-tool caches git must not carry.** Gates in a lane write cache and report files into the worktree, and an agent's `git add -A` there commits whatever is not ignored. Read `.gitignore` for the outputs of the runners and gates selected above: `.testmondata*` (pytest-testmon's SQLite database, plus its `-shm` / `-wal` siblings — tens of MB), `.pytest_cache/`, `junit/` or `junit*.xml`, `coverage/`, `.coverage`, `.coverage.*`, `htmlcov/`, `coverage.xml`, `.nyc_output/`, `.vitest/` and `.jest-cache/` where those runners are in use. Then read `.pre-commit-config.yaml` (or the project's hook runner) for `check-added-large-files`: that hook checks staged files, so a testmon database that is not ignored fails every lane commit and every maestro merge commit (`project.hooks: run`), and looks like a hook problem rather than a missing ignore rule. Propose the missing entries in a multi-select `AskUserQuestion` (header `Cache ignores`), each pre-selected, with `Add the selected entries (Recommended)` meaning append them to `.gitignore` under a `# test-tool caches` comment. When one is already tracked, say so: ignoring it does not untrack it, and the human runs `git rm --cached <path>` themselves. Nothing missing → say so and add nothing.
   - **CI checks.** Read the CI config (`.github/workflows/*.yml`, `.gitlab-ci.yml`) for each check it runs — tests, lint, type check, `makemigrations --check --dry-run`, `check --deploy --fail-level WARNING`, a "generated client is current" diff — and compare with the gates chosen above. For each check no gate runs, `AskUserQuestion` (header `CI check`): `Add it as a project gate (Recommended)`, `Leave it to CI — it needs CI (I'll say why)`. A gate lands as `maestro.gates.<id>.cmd` with its id added to `maestro.defaults.gates`. A check left to CI lands under `maestro.ci_only` with its command and the reason, which `vinta-ai-maestro doctor` reports as a decision rather than warning about it on every run. Never drop one silently: an unrecorded gap is a warning in every run's log that people learn to skip.
   - **Generated files and append-only registries.** Read the project for generators — an API schema command (`spectacular`, an `openapi.json` dump), a generated client (`openapi-ts`, `orval`, `openapi-generator`, `graphql-codegen`; `*.gen.ts`), a route tree (`routeTree.gen.ts`) — and for file-modifying hooks in `.pre-commit-config.yaml` / `lefthook.yml` / `lint-staged` (a schema hook, `ruff format`, `prettier --write`). Propose each as a codegen step in a multi-select `AskUserQuestion` (header `Codegen`), pre-selected, showing its command, inputs and outputs; a formatter is `format: true` with `{changed_files}` in its command. → `maestro.codegen`. Then propose append-only registries — DI containers, URL route lists, notification-kind registries, beat schedules — in a second multi-select (header `Registries`). → `maestro.append_only`. Nothing found → omit both keys and say so.

   Everything here is a default under every plan. A plan's own `.workflow.json` overrides any of it, and a commit to this file on a running plan's branch (`plan/<workflow-id>/base`) is applied to that run.

#### D. Optional foundation skills

**Not asked here: the skills that always ship.** `plan-feature`, `create-spec`, `open-pr-from-context`, the plan-execution unit (`implement-plan`, `implement-phase`, `review-phase`, `integrate-phase`, `amend-plan`), `thermo-nuclear-review-loop`, `deslop-comments` and `handoff` ship in every project, and `write-unit-test` ships whenever a unit-test framework was found. The others depend on all but `handoff` and `write-unit-test`, so none of those is an opt-out. `handoff` depends on nothing and nothing depends on it, but it still ships by default and stays `enabled` in the config, even when the user turns down every question below: a "skip the rest" answer covers this list of ten, never the always-on set. When you show the user which skills will ship, list the always-on ones as already included. A team that wants `handoff` gone sets `foundation_skills.handoff: disabled` in `.vinta-ai-workflows.yaml` by hand; `vinta-derive-skills` then leaves it out.

Ten skills are part of the foundation set but aren't always needed. Ask explicitly:

1. **`add-e2e-test`** — does the project have e2e tests (Playwright / Cypress / similar) or plan to add them? `AskUserQuestion` options: `Yes — already has them`, `Yes — planning to add`, `No — skip`. If yes, [vinta-derive-skills](../vinta-derive-skills/SKILL.md)'s **Optional — ask the user** bucket follows up to ask whether the user has a template or wants to draft from scratch. **This answer also governs `create-qa-use-cases` and the e2e content inside `plan-feature`**: on `No — skip`, set `foundation_skills.create-qa-use-cases: disabled` too — derive-skills won't ship `create-qa-use-cases` and strips `plan-feature`'s `<!-- e2e:start/end -->` regions so no-e2e projects carry zero Playwright / `QA_USE_CASES.md` / `pr-screenshots/` references. On either `Yes`, set both `add-e2e-test` and `create-qa-use-cases` to `enabled`.
2. **`add-env-var`** — does the project have a non-trivial env-var propagation flow (multiple files / build configs / CI updates per new var) or a single `.env` file is enough? `AskUserQuestion` options: `Yes — non-trivial flow`, `No — single .env is enough`. Skip if `No`.
3. **`systematic-debugging`** — should agents follow a root-cause-first debugging flow that mandates pulling evidence from the project's observability MCP servers before proposing any fix? `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend enabling whenever any observability MCP server is wired up — the skill bakes the project's real test / lint / build commands into the rendered checklist and instructs the agent to discover available calls on those servers at runtime (so it stays correct even as MCP servers add or rename tools).
4. **`add-one-off-script`** — does the project ever need one-off operational scripts (backfills, cleanups, ad-hoc data fixes) that mutate production data outside the regular migration / ETL / cron path? `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend `Yes` for any project with a relational DB or large user dataset; the bundled `BaseOneOffScript` template enforces the safety contract (dry-run by default, idempotent re-runs, batched DB ops, streamed reads, segmented CSV backups capped at 1M cells per file with one set of files per affected table, interruption-safe signal handlers, console + filesystem + S3 logs that survive an interruption). Skip for read-only projects or projects whose only writes go through a migration tool.

   **Follow-up only when `add-one-off-script` = Yes.** Three short questions land in `skills.add-one-off-script` of `.vinta-ai-workflows.yaml`:
   - **Scripts dir.** Default `scripts/one_off`. Override for monorepos that nest scripts under a service / package dir. Free-form string.
   - **Primary language.** `AskUserQuestion`: `Python`, `TypeScript`. Auto-pick from `inventory.frameworks` when one language clearly dominates; ask only when polyglot. Drives which `BaseOneOffScript` template gets staged at `<scripts_dir>/_base.{py,ts}`.
   - **S3 bucket + prefix.** Open prose. Empty bucket disables S3 upload (filesystem copy stays authoritative). The skill also reads the `ONE_OFF_S3_BUCKET` / `ONE_OFF_S3_PREFIX` env vars at runtime, so leaving the config blank is fine if the team prefers env-only.

5. **`prepare-worktree`** — does the team want to run long-running plans / experiments inside an isolated git worktree (its own runnable copy of the app, with its own dev + test DB, env files, docker-compose project name) instead of swapping branches in the main checkout? `AskUserQuestion` options: `Yes — enable the skill`, `Yes — we provision with our own script/command`, `Yes — generate a provisioning script for this project`, `No — skip`. The second option is for teams that already have a provisioning script, and the third writes one for them. Both make provisioning deterministic and LLM-free: `implement-plan` runs the command instead of the skill (see the follow-ups below). Recommend the third for teams that want worktrees but have no script, when runs are frequent or parallel: the provisioning decisions are made once at bootstrap instead of by a model on every lane. Recommend it over the skill when inventory found an existing worktree script (`commands.worktree_candidates`): a `bin/*worktree*` / `scripts/*worktree*` file, or a Makefile / `justfile` / `package.json` target with `worktree` in its name. Recommend `Yes` for any project with long migrations, multi-day plans, or teams where parallel concurrent work in the same checkout is common (one dev shipping a feature while another runs a migration; an agent driving `implement-plan` for hours while the human keeps coding on `main`). Skip for solo projects where branch-switching in place is unproblematic.

   **Follow-up only when `prepare-worktree` = own script/command.** The skill does not ship (`foundation_skills.prepare-worktree: disabled`). Worktrees stay available, because `implement-plan` treats a configured command as the provisioner.
   - **Prepare command.** `AskUserQuestion` (header `Worktree cmd`): one option per `commands.worktree_candidates` entry, as its invocation (`./bin/new-worktree`, `make worktree`, …); free text for any other. Prose only when nothing was found. Lands in `commands.worktree_prepare`. Show the user the contract their script must honor. It runs from the repo root with `VINTA_WORKTREE_NAME`, `VINTA_WORKTREE_PATH`, `VINTA_WORKTREE_BRANCH`, `VINTA_WORKTREE_BASE_REF`, `VINTA_WORKTREE_KIND`, `VINTA_MAIN_CHECKOUT`, `VINTA_PLAN_PATH` and `VINTA_WORKTREE_SUMMARY` set. It must create a runnable worktree at that path on that new branch, and exit non-zero on failure. Writing the summary YAML is optional. The full text is the `commands.worktree_prepare` description in the config schema. If their existing script takes positional arguments instead, offer a wrapper invocation (`./bin/new-worktree "$VINTA_WORKTREE_NAME" "$VINTA_WORKTREE_PATH"`) as the candidate.
   - **Teardown command.** `AskUserQuestion` (header `Teardown`): the candidates found, plus `No teardown command — just git worktree remove`. Note on that option that any DB, volume or cache the prepare command creates would be left behind. Lands in `commands.worktree_teardown`; omit the key on `No`.
   - **Worktree root.** Same question as in the skill follow-up below. Lands in `skills.prepare-worktree.worktree_root`; the conductor uses it to build `VINTA_WORKTREE_PATH`. The deps / test-DB strategy questions are skill-only, so skip them.
   - The `implement-plan` worktree default and the parallel-execution follow-ups below apply as they do for the skill.

   **Follow-up only when `prepare-worktree` = generate a provisioning script.** The skill does not ship (`foundation_skills.prepare-worktree: disabled`). The scripts are written by the optional [Generate the worktree command](#optional-step--generate-the-worktree-command) step after derive-skills; here, capture only what Step 0.5 needs:
   - **Script directory.** `AskUserQuestion` (header `Script dir`): `scripts/worktree (Recommended)`, `bin/worktree`, plus any existing scripts directory the inventory found. Free text covers other paths. Step 0.5 emits `commands.worktree_prepare: <dir>/prepare.sh` and `commands.worktree_teardown: <dir>/teardown.sh`.
   - **Worktree root.** Same question as in the skill follow-up below; lands in `skills.prepare-worktree.worktree_root`.
   - The `implement-plan` worktree default and the parallel-execution follow-ups below apply as they do for the skill.

   **Follow-up only when `prepare-worktree` = Yes — enable the skill — worktree defaults.** Three short questions land under `skills.prepare-worktree.*`:
   - **Worktree root.** `AskUserQuestion`: `.claude/worktrees` (claude-code convention; the runtime's `EnterWorktree` puts them there), `../<repo-name>-wt-` (sibling dirs of the main checkout — survives across runtimes; relative-path tooling that walks up still works). Auto-pick the first when claude-code is the only selected vendor; ask when multiple vendors are in the **Scope** group's vendor coverage answer. A root inside the repo must be gitignored, whichever provisioner uses it: an unignored `.claude/worktrees/` shows as untracked in the main checkout's `git status`, and `implement-plan`'s clean-main post-check then fails every lane. [Step 0.5](#step-05--write-vinta-ai-workflowsyaml-single-source-of-truth) adds the ignore line.
   - **Default deps strategy.** Every worktree gets its own dependency dirs and never symlinks main's. `AskUserQuestion`: `copy` (copy-on-write clone of main's `node_modules` / `vendor/` — fast and close to free on disk on APFS / btrfs / XFS; right for npm / pnpm / cargo / go / bundler), `reinstall` (run the package manager fresh in the worktree — slower, but always correct). Recommend `copy`, except `reinstall` for poetry / uv / venv / yarn PnP projects, whose trees store absolute paths into the main checkout. The skill reinstalls virtualenvs and yarn PnP regardless of this default.
   - **Default test-DB strategy.** `AskUserQuestion`: `fork-on-schema-change` (default — only forks when the plan body shows migrations), `always-fork` (defensive — every worktree gets its own test DB regardless), `share` (only safe for solo work; flaky cross-worktree test runs are the cost).

   **Follow-up — `implement-plan` default for worktree opt-in.** `AskUserQuestion`: should the `implement-plan` Step 0 question (c) — "run phases in a worktree?" — default to `Yes` or `No`? Lands in `run_options.implement-plan.use_worktree`. Recommend `No` for solo projects + short plans; `Yes` for teams that already use worktrees as part of their workflow.

   **Follow-up — parallel phase execution.** Two questions, both landing under `run_options.implement-plan`:
   - **Default for Step 0 question (e)?** `AskUserQuestion`: when a plan's dependency graph says several phases are independent, should `implement-plan` implement them **concurrently** (one worktree lane each) by default, or one at a time? Lands in `run_options.implement-plan.parallel_phases`. **Recommend `Yes` (the schema default)** — it is the whole reason the plan carries a dependency graph. Recommend `No` when review capacity is the team's bottleneck (a fan of simultaneous PRs helps nobody), when the repo has a merge queue that serializes anyway, or when developer machines are too small to run several app copies.
   - **Lane cap.** `AskUserQuestion`: `2`, `3` (default), `4`, `6`. Lands in `run_options.implement-plan.max_parallel_lanes`. Each lane is a full runnable checkout — deps, forked dev + test DBs, its own compose project. Size it to the machine, not to the plan; the runtime caps it again at the widest wave.

   Both are skipped, and `parallel_phases` is emitted as `false`, when `prepare-worktree` = No (neither the skill nor a command) — parallel execution has a hard worktree requirement and `implement-plan` refuses rather than degrading.

   **Follow-up only when `systematic-debugging` = Yes — observability MCP server inventory.** First read the MCP servers actually configured in the project's AI tooling (`.mcp.json`, `~/.claude/mcp_servers.json`, `.codex/mcp.json`, etc.). Then ask a multi-select `AskUserQuestion` (header `MCP servers`): *"Which of these MCP servers expose observability data (errors, traces, logs, metrics)?"*, one option per configured server (up to 4; split into further calls when there are more). The free-text field takes any server not listed, in whatever shorthand the team uses (`sentry`, `datadog`, `our-internal-traces`, `grafana-prod`, etc.). When nothing is configured, ask the same thing in prose. The intent is not to pick from a fixed catalogue — that goes stale fast — but to give the systematic-debugging agent a starter list of servers to introspect at Phase 0. The selection lands in `skills.systematic-debugging.observability_mcp_servers` of `.vinta-ai-workflows.yaml` (free-form string array). Empty array is allowed but warn the user that Phase 0 collapses to "local logs only" and production-only bugs without telemetry become a guess factory. The agent will discover specific tool names + categories (error tracking, traces, logs, metrics, alerts, deploys, dashboards) from the live MCP tool list at runtime — see [vinta-derive-skills/resources/systematic-debugging-mcp-tools.md](../vinta-derive-skills/resources/systematic-debugging-mcp-tools.md) for the evidence categories baked into the rendered SKILL.md.

   **Cache scaffolding.** Preflight state lives at `.vinta-ai-workflows/cache.yaml` ([`mcp-preflight-cache.v1`](../../schemas/mcp-preflight-cache.v1.schema.json)). The bootstrap orchestrator must:

   - Add `.vinta-ai-workflows/` to `.gitignore` if not already present (the cache is per-developer-machine state — never committed). [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) handles the gitignore patch alongside the existing `.vinta-ai-workflows/prs-context/` entry.
   - Do **not** seed the cache file at bootstrap. The first debug run preflights all configured servers and writes the file then. An empty / missing `.vinta-ai-workflows/cache.yaml` is a valid initial state.
   - Mention to the user how to refresh: delete the file to re-preflight everything, or edit one entry's `status` to `dirty` to refresh that one server. Token rotated → cache will catch the auth error on the next call and flip the entry to `dirty` automatically.

6. **`interview-ui`** — does the team want spec interviews (and, later, other decision-heavy interviews) to run as a full-screen browser form instead of a chat exchange? One decision per screen, with the context the agent already knows, Markdown/Mermaid explainers, and each option's consequences in view; the in-page chat is for questions to the agent, not decisions. `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend `Yes` for teams where product or non-engineering stakeholders answer the spec interview, or whenever specs carry state machines and trade-offs that are hard to weigh in chat. Skip for solo engineers who prefer staying in the terminal. The page is served by `vinta-ai-maestro interview` (Node ≥ 22; `npx vinta-ai-maestro`, or a devDependency) and needs a browser on the machine running the agent. No follow-up config — the body is project-agnostic; `create-spec` asks per interview whether to use the browser or chat.

7. **`handoff-to-client`** — is this an API-only repo whose consumers live in separate client codebases (mobile apps, SPAs, partner integrations) that need API changes documented for them? Ask **only when the inventory suggests an API-only shape** — backend framework with no co-located frontend app (no SPA package, no templates-rendered UI beyond an admin). `AskUserQuestion` options: `Yes — enable`, `No — skip`. Skip the question entirely (set `disabled`) for full-stack repos and monorepos that contain their own clients — there the API diff is visible to the client code in the same PR. When enabled, agents can generate a markdown API-change handoff document (endpoints added / changed / deprecated / removed vs the default branch, request/response shapes, breaking-change flags, per-platform migration notes) for client implementers who cannot read this repo.

   **Follow-up only when `handoff-to-client` = Yes — client-handoff config.** Four short questions land under `skills.handoff-to-client.*`:
   - **Client platforms.** Open prose → free-form string array, e.g. `iOS (Swift)`, `Android (Kotlin)`, `web SPA (React)`, `partner integrations`. Required, non-empty — this is the document's audience and drives the per-operation migration-notes sections.
   - **API style.** `AskUserQuestion`: `REST`, `GraphQL`, `gRPC`, other (free-form). Auto-pick from the inventory when unambiguous (e.g. DRF routers → REST, graphene/strawberry → GraphQL); ask only when mixed.
   - **API spec path.** Open prose. Repo-relative path to a machine-readable spec (OpenAPI file, GraphQL schema, proto dir) plus the command that regenerates it, if one exists (e.g. `docs/openapi.yaml (regenerate: make openapi)`). Cross-check the inventory for spec files the user forgot. Empty is fine — the rendered skill then enumerates changes from route/serializer code alone.
   - **Output dir.** Default `.vinta-ai-workflows/client-handoffs`. Override if the team wants handoffs committed (e.g. `docs/api-changes/`) — note that the default lives under the gitignored `.vinta-ai-workflows/`, so docs there must be shared manually.

8. **`plan-architecture`** — does the team want an optional architecture step between a feature's spec (and agreed prototype) and its implementation plan? The agent interviews the person about placement, components, data model, key flows and cross-cutting concerns, drawing each option as a Mermaid diagram, then writes an `architecture.v1` document (components, flows, data model, ADR-style decisions, risks, build order) beside the spec, takes it through review until it is approved, and `plan-feature` plans from it. `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend `Yes` when `interview-ui` = Yes (its browser rounds are where the diagrams are drawn and compared), and for projects with several services, stores or queues, where features regularly cross a boundary. It works in chat without `interview-ui`; the review page and the `architecture validate` / `render` commands come from `vinta-ai-maestro`. It ships as a user-invoked skill and is optional per feature: a small feature still goes straight from spec to plan. No follow-up config — the body is project-agnostic.

9. **`dev-desk-check`** — should agents be able to QA a change by driving a real browser through the app: preflight the environment, walk the flows a user would, and report what actually renders? Ask only when the project has a user-facing frontend; with none, set `disabled` without asking. **Default-on with a frontend**: `AskUserQuestion` options `Yes — enable (Recommended)`, `No — skip`, and a "skip the rest" answer counts as `Yes` here. Explain what the default does. `plan-feature` marks each phase whose change a user can reach in the browser `**Desk check**: yes`, and `implement-plan` (after that phase's review) and `vinta-ai-maestro` (as a chore on that node) run the skill on exactly those phases. The other phases are never walked. That is the only browser pass a plan run gets, because `run_options.run_e2e` is off by default. Note the prerequisite: the skill needs a browser skill or MCP in the harness and refuses to run without one; it ships no browser tooling of its own.

   **Follow-up only when `dev-desk-check` = Yes (or `qa-review` = Yes — the two share one config block).** These land under `skills.dev-desk-check.*`. Ask them once, even if both skills are enabled.

   - **Environments.** For each environment the team QAs (`local`, `staging`, `production`, …): its base URL; optionally the API URL + health path; and for `local` only, the command that starts the frontend. **Leave the start command blank unless it should really be run** — no key means probe and stop, which is what you want when a dev server may already be up on that port.
   - **Write policy per environment.** `AskUserQuestion` per environment: `free` (writes proceed; a ledger is kept either way), `confirm` (every write enumerated and authorised before the browser opens, in a confirmation that names the environment), `forbidden` (the run refuses and proposes instead). Recommend `confirm` for anything prod-like and `free` for local. Setup writes — feature flags, seeds, migrations — stay propose-only under every value; say so when the user picks `free` for production.
   - **Data sensitivity per environment.** `AskUserQuestion`: `none`, `client`, `phi`. Default `none`. Explain what it drives: `client` keeps screenshots in the gitignored report dir and off PRs and design tools; `phi` adds opaque-ids-only reports and removes the shareable-Artifact deliverable entirely. Ask directly for any environment carrying production records — this is the field that keeps evidence handling correct, and guessing it wrong is the expensive kind of wrong.
   - **Edge proxy per environment.** Open prose, usually empty. Name the proxy (`cloudflare`, …) when one fronts the environment; the rendered skill then emits no `curl` preflight there, because such proxies answer non-browser traffic with a 403 and reading that as downtime kills a healthy run.
   - **Backing services (optional).** For each: name, a **read-only, time-bounded** probe command, whether it is required, and optionally a start command. Omit entirely and the services section is stripped from the rendered skill rather than shipped empty.
   - **Auth accounts.** For each role a QA run may need: the role description, plus **a pointer to where the credential lives** (`e2e/.env (gitignored)`, `1Password → QA vault`). **Never the credential.** Login is always manual — the agent cannot type a password in any environment; say this out loud so nobody tries to supply one.
   - **Feature-flag system.** `AskUserQuestion`: `waffle`, `launchdarkly`, `env`, `none`. On anything but `none`, ask where to find which flags apply to which QA account. On `none` the whole region is stripped rather than shipping as dead advice.
   - **Design source.** `AskUserQuestion`: `Figma (live, via MCP)`, `Designer-supplied exports`, `None — skip the design pass`. On Figma, ask for the file / node URL; on exports, the directory. On `None` the design pass is skipped, and the rendered skill records the skip under *Not tested* rather than dropping it.
   - **Escalation contact (optional).** Open prose: who a reviewer asks when blocked (`#acme-eng on Slack`, `the on-call engineer`). Mostly matters for `qa-review`, whose holder has no repo. Omit and the render says "the engineer who gave you this file".
   - **Report dir + use-cases path.** Defaults `.vinta-ai-workflows/qa` and `QA_USE_CASES.md`. Keep the report default under the gitignored `.vinta-ai-workflows/` unless every environment is `data_sensitivity: none` — `client` and `phi` require it.
   - **Per-phase run.** `AskUserQuestion` (only when `dev-desk-check` = Yes): `Desk-check every phase the plan marks (Recommended)`, `Manual runs only`. Lands in `run_options.dev-desk-check.per_phase` (`true` / `false`). With `Manual runs only`, plans still get their **Desk check** lines but no run executes them.
   - **Per-run defaults.** `AskUserQuestion` for `screenshots` (default on) and default `scope` (`diff` / `use-cases` / `description`), plus open prose for the preferred `browser` tool name. Land in `run_options.dev-desk-check.*`.

10. **`qa-review`** — do product managers or designers on this project need to QA a feature themselves, in a browser, without a code checkout? `AskUserQuestion` options: `Yes — enable`, `No — skip`. Asked **independently** of `dev-desk-check` — a project can take the engineer path alone, the review path alone, or both — but it renders from the same `skills.dev-desk-check` config block, so ask the follow-ups above exactly once. Recommend `Yes` for teams where a PM or designer signs off on a flow before release. Explain what they get: one self-contained `SKILL.md` an engineer hands over, which works when dropped into their own agent setup with no repo, no terminal, and no install.

If the user answers "No" to any of the ten, that skill won't ship. If the user answers "Yes" to `add-e2e-test` / `add-env-var` but doesn't have a template, derive-skills drafts one via interview. `systematic-debugging` is always template-rendered — no per-project drafting interview, just the MCP-server inventory above. `add-one-off-script` is copied verbatim from [vinta-derive-skills/resources/foundation-skills/add-one-off-script/](../vinta-derive-skills/resources/foundation-skills/add-one-off-script/) — its body is project-agnostic; the per-project variability lives in the `skills.add-one-off-script.*` config block above and in env vars consumed at runtime. `prepare-worktree` is also copied verbatim from [vinta-derive-skills/resources/foundation-skills/prepare-worktree/](../vinta-derive-skills/resources/foundation-skills/prepare-worktree/) — same pattern: project-agnostic body, per-project defaults under `skills.prepare-worktree.*`. `interview-ui` is copied verbatim from [vinta-derive-skills/resources/foundation-skills/interview-ui/](../vinta-derive-skills/resources/foundation-skills/interview-ui/) as a whole directory (SKILL.md + `resources/`) with no follow-up config; the server and the page are `vinta-ai-maestro interview`'s, not bundled. `plan-architecture` is copied verbatim from [vinta-derive-skills/resources/foundation-skills/plan-architecture/](../vinta-derive-skills/resources/foundation-skills/plan-architecture/) as a whole directory (SKILL.md + `agents/`) with no follow-up config. `handoff-to-client` is always template-rendered from [vinta-derive-skills/resources/handoff-to-client-template.md](../vinta-derive-skills/resources/handoff-to-client-template.md) — no per-project drafting interview, just the client-handoff config follow-up above. `dev-desk-check` and `qa-review` are both template-rendered from [vinta-derive-skills/resources/dev-desk-check-template.md](../vinta-derive-skills/resources/dev-desk-check-template.md) and [qa-review-template.md](../vinta-derive-skills/resources/qa-review-template.md) — no per-project drafting interview, just the shared config follow-ups above. They are independent opt-ins over one config block: enabling only `qa-review` is a valid answer, and still requires the environment / write-policy / data-sensitivity questions.

#### D.2 Integrations (external tools)

Integrations are external tools that ship their own skill. They are not foundation skills: this package bundles none of their content. When one is enabled, the tool's own CLI installs its skill, and this flow only wires that skill in. Ask once per integration:

1. **`pr-review-canvas`** ([PR Review Canvas](https://github.com/vintasoftware/pr-review-canvas), CLI `pr-review`). Should agents generate a review canvas for every PR they open? A canvas is the PR's diff grouped by topic, with attention points for the reviewer. It is shared as a PR comment and read in a local review app (`pr-review serve`). Ask **only when** `project.code_host` is `github` or `gitlab` **and** the `pr_creation` policy (C.4) is `agents-create`. Otherwise set `disabled` without asking: the tool supports only those two hosts, and with `branches-only` no agent opens a PR to attach a canvas to. `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend `Yes` for teams that review agent-written PRs, where a large multi-phase diff is the normal case. Default to `Yes` when [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) already found the tool in use: a `pr-review-canvas` skill classified `integration`, or a `pr-review.config.yml`.

   Mention the requirements in the question: Node.js 22+, a logged-in `gh` or `glab`, and Claude Code or Codex as the agent. Do **not** install the CLI. Like `open-pr.sh`'s `yq` / `jq` / `gh`, it is a machine-level dependency the user installs. [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) checks for it and prints `npm install -g @vintasoftware/pr-review-canvas` when it is missing.

   No follow-up config. The tool's own settings (sharing on/off, high-risk paths, prompt overrides) live in its `pr-review.config.yml` at the repo root, and the tool owns that file.

2. **`prototype-lab`** ([Prototype Lab](https://github.com/vintasoftware/vinta-prototype-lab), CLI `prototype-lab`). Should agents build clickable UI prototypes from this project's own React components before planning a UI feature? A prototype is a folder under `prototypes/<slug>/`: one file per screen state, the links between screens, a document that explains the intent, and the designer's comments pinned to elements. It is shown in a local viewer (`prototype-lab dev`). When enabled, maestro offers **Build prototype** between a finished spec and its plan, and `plan-feature` reads the agreed prototype as the UI the plan builds. Ask **only when** the inventory found `react` at major version 19 or later in the repo root's `package.json` or in a workspace package's. Otherwise set `disabled` without asking: the package's screens are React components and it requires React 19, and a project without a React UI has nothing to prototype with. `AskUserQuestion` options: `Yes — enable`, `No — skip`. Recommend `Yes` when the team designs UI before building it, or hands designs from designers to engineers. Default to `Yes` when [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) already found the tool in use: `vinta-prototype-lab` in a `package.json`, a `prototypes/` directory with `prototype.md` files, or `build-prototype` / `build-guided-tour` skills classified `integration`.

   Mention the requirements in the question: React 19, Node.js 22 or later, and two project devDependencies, `vinta-prototype-lab` 0.6.1 or later and `vinta-ai-maestro-tab` (the Maestro tab that lets maestro's prototype session talk to the person from inside the viewer; React only, no native modules). The project does not need to use Vite: the viewer brings its own. Do **not** install the packages. Adding dependencies to the project is the team's decision. [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) checks for the package and prints the install command when it is missing.

   No follow-up config. The viewer's settings (stylesheets, path aliases, Storybook link, extra panel tabs) live in the project's `prototype-lab.config.ts`, and the team owns that file.

#### E. Existing AI artifacts (per-artifact disposition)

[vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md#11-existing-ai-tooling-artifacts)'s **Existing AI-tooling artifacts** scan produces an inventory of **every** AI-tooling artifact already in the repo: instruction docs (AGENTS.md / CLAUDE.md / .cursorrules / .github/copilot-instructions.md / ...), skills under `.claude/skills/`, `.cursor/skills/`, `.codex/skills/`, `.github/skills/`, `.agents/skills/`, `ai-tools/skills/`, and sub-agent files under `.claude/agents/`, `.cursor/agents/`, `.codex/agents/`, `.github/agents/`, `ai-tools/agents/`.

**Don't skip this step even when the inventory is short.** Three skill files in `.cursor/skills/` from a teammate's experiment are exactly the artifacts that get clobbered if the orchestrator forgets they exist.

For each artifact, read it (frontmatter + body), then ask the user via `AskUserQuestion`:

- **Instruction docs** (`AGENTS.md`, `CLAUDE.md`, etc.):
  - `Merge into new AGENTS.md` — `vinta-write-agents-md` folds existing content into the canonical sections at the repo root, preserving anything still accurate.
  - `Keep as-is, link from AGENTS.md` — leave the file in place, reference it.
  - `Replace from scratch` — discard existing, draft fresh from inventory + interview.

- **Skills** (each under any vendor `skills/` dir):
  - `Migrate to ai-tools/skills/<name>/` — move into the canonical layout; `setup-ai-tools.mjs` will re-link to the chosen vendors. Vendor-prefixed dir (`vinta-*`) is left alone — installed by the `vinta-ai-workflows` CLI.
  - `Keep in current vendor path, don't touch` — leaves it where it is. AGENTS.md may reference it; downstream skill setup won't manage it.
  - `Drop` — delete (rare; usually the user wants to migrate).

  **Integration-owned skills** get no question. Leave them where they are. There are two kinds:
  - `pr-review-canvas`, owned by PR Review Canvas through its marker file (`.pr-review-install`). Its `doctor` / `upgrade` commands manage it.
  - `build-prototype` and `build-guided-tour`, owned by Prototype Lab when `vinta-prototype-lab` is in a `package.json` or `integrations.prototype-lab` is `enabled`. The tool writes no marker file, so recognise them by name. Without either signal, a skill with one of those names is the team's own and gets the usual question. Never edit or replace these copies here. A team may have edited its copy, and `prototype-lab install-skill` keeps an existing copy unless it is run with `--force`.

  When the integration is `enabled` and the existing copy sits in a real `.claude/skills/` or `.agents/skills/` directory rather than in `ai-tools/skills/`, tell the user once. [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) installs a fresh copy into `ai-tools/skills/`, so the old copy becomes redundant once the vendor directory is a symlink. A `build-prototype` or `build-guided-tour` copy in that position may carry the team's edits, which a fresh copy would lose. For those two, ask with `AskUserQuestion` instead: `Move into ai-tools/skills/` (recommended: keeps the team's edits, and `prototype-lab install-skill` then leaves the copy alone) or `Let the tool install a fresh copy` (the old copy goes away when the vendor directory becomes a symlink).

  Foundation-shape skills (name matches `plan-feature`, `create-spec`, `create-qa-use-cases`, `implement-plan`, `implement-phase`, `review-phase`, `integrate-phase`, `amend-plan`, `add-e2e-test`, `add-env-var`, `add-one-off-script`, `prepare-worktree`, `interview-ui`, `plan-architecture`, `thermo-nuclear-review-loop`, `deslop-comments`, `handoff`, `handoff-to-client`, `write-unit-test`, `dev-desk-check`, `qa-review`) get an extra option: `Replace with Vinta foundation version` — overwrites with the canonical foundation content, preserving the user's name. Useful when the existing version is stale. (`implement-phase` / `review-phase` / `integrate-phase` are the plan-execution sub-skills co-shipped with `implement-plan`; replace them as a unit.)

- **Sub-agents** (each under any vendor `agents/` dir):
  - `Migrate to ai-tools/agents/<name>.yaml` — converts vendor-specific format → canonical YAML; `setup-ai-tools.mjs` re-emits per-vendor copies.
  - `Keep in current vendor path, don't touch` — leaves it where it is.
  - `Drop`.

  Foundation-shape (`implementer`, `reviewer`, `fixer`) gets the `Replace with Vinta foundation version` option as well.

Surface decisions per artifact, **not** as a single batch. The user might want to migrate one custom skill but keep two others where they are.

#### F. Design system doc (`DESIGN.md`)

Scan the repo root for `DESIGN.md` (case-insensitive). Per [Design.md with Cursor](https://designmd.app/blog/design-md-with-cursor/), this file holds the project's design system (colors, typography, spacing, components) in a Markdown format AI agents can consume before generating UI. **Never overwrite or rewrite an existing `DESIGN.md`** — the team owns its contents.

If present, ask via `AskUserQuestion`:

- `Keep and wire into AI tooling` (recommended) — leave file untouched at repo root; reference it from `AGENTS.md`; when `cursor` is in **Scope → Vendor coverage**, write `.cursor/rules/design.mdc` (Cursor Project Rules, Option A from the linked blog post) so Cursor auto-loads it before generating UI files.
- `Keep as-is, don't reference` — leave the file alone; no AGENTS.md mention, no Cursor rule.
- `Drop` — delete (rare; confirm twice before removing).

If absent, no prompt — don't fabricate a `DESIGN.md`. Record the gap so [vinta-write-agents-md](../vinta-write-agents-md/SKILL.md) can mention it as a TODO if the user wants design-system guidance.

The disposition lands in `project.design_md` of `.vinta-ai-workflows.yaml`, one of `wired` (Keep and wire), `kept-unreferenced` (Keep as-is) or `absent` (no file, or Drop). The schema rejects any other value. [vinta-write-agents-md](../vinta-write-agents-md/SKILL.md) reads it when `wired` and inserts a "Design system" section pointing at `DESIGN.md`. [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) reads it when `wired` + `cursor` ∈ `vendors` and writes `.cursor/rules/design.mdc` with this exact body:

```markdown
---
description: Design system rules — read DESIGN.md before generating UI
globs: ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.astro", "**/*.css"]
---

Before generating any visual component, read the DESIGN.md file at the project root.

Rules:
- Use ONLY the colors defined in DESIGN.md
- Follow the typographic scale exactly
- Apply spacing values from the Spacing section
- Follow component patterns from the Components section
- Never violate the Do's and Don'ts section
- When in doubt, reference DESIGN.md — do not invent new values
```

Globs may need tuning for the project's actual UI file extensions (Svelte-only projects, RN `.tsx`, etc.). When the analysis surfaced a UI framework not covered by the default glob list, ask once via `AskUserQuestion`: `Add <framework> globs (Recommended)` (name the globs you'd add), `Ship the defaults`. Otherwise ship the defaults.

### The clarity loop and the read-back

After each round, look for gaps: contradictions (C.4 `branches-only` with `pr-review-canvas` enabled, `prepare-worktree` off with parallel lanes on), follow-ups one answer surfaces, and decisions another decision depends on. Write the next round for those. `replies[]` answers every question the person asked in the previous answers file. Re-ask any decision an answer could change, under its old id. A `waived` answer means the question does not apply: write the config key's default, or nothing when the key has none. A `skipped` answer goes into the read-back as an open question, with the default you would write.

The last round is a `kind: "readback"` round. `summary` is a short read-back of the setup:

- the vendors, and the sub-skills that will run;
- the commands (lint, type check, tests, build) and the code host, PR, trailer and commit-strategy policies;
- every skill that ships, the always-on ones marked as included, and every integration enabled, with its install command;
- the disposition of every existing artifact and of `DESIGN.md`, and every file `vinta-migrate-plans-specs` will move;
- the maestro defaults, when set;
- every file the next steps will write or change outside `AGENTS.md`, `.vinta-ai-workflows.yaml`, `ai-tools/` and the vendor directories;
- each open question with its default.

It has one `confirm` decision with `Looks good`, `Some corrections (I'll list)`, `More to clarify` and `Stop, rethink`, and `allow_other: true`. Write `.vinta-ai-workflows.yaml` (Step 0.5) only after `Looks good`. On `Some corrections` or `More to clarify`, write the round those answers call for, then a new read-back. On `Stop, rethink`, ask what to rethink and go back to that round. In chat, the read-back is a message followed by an `AskUserQuestion` with the same four options.

The dispositions become inputs to:

- `vinta-write-agents-md` — knows whether to merge / link / replace.
- `vinta-derive-subagents` — knows which agents to migrate vs leave; doesn't redrop a foundation file the user said `Replace`.
- `vinta-derive-skills` — same logic for skills. Doesn't ship a foundation version the user said `Keep` for.

## Step 0.5 — Write `.vinta-ai-workflows.yaml` (single source of truth)

Captured interview state lands in **one** YAML file at the repo root: `.vinta-ai-workflows.yaml`. Schema: [`schemas/vinta-ai-workflows-config.v1.schema.json`](../../schemas/vinta-ai-workflows-config.v1.schema.json) (`schema_version: 1`).

This file is the **only** source of truth for project-wide settings. Every downstream sub-skill (4 → 6 below) reads from it instead of receiving values via in-conversation state. Every meta-skill ([vinta-sync-ai-tools](../vinta-sync-ai-tools/SKILL.md), [vinta-update-project-skills](../vinta-update-project-skills/SKILL.md)) reads + rewrites it.

Write the file now, once the read-back is confirmed and before any sub-skill that writes runs. Populate from the interview groups **Scope**, **Stack detection**, **Project conventions**, **Optional foundation skills**, **Integrations**, and **Existing AI artifacts**:

```yaml
# yaml-language-server: $schema=https://unpkg.com/vinta-ai-workflows@<pkg version>/schemas/vinta-ai-workflows-config.v1.schema.json

schema_version: 1
vinta_ai_workflows_version: <the installed package's version: the `version:` line of this skill's `.installed-by-vinta-ai-workflows` on a copy install, else `version` in the `package.json` two directories above this skill's real path>
last_synced_at: <ISO 8601 now>

project:
  name: <from inventory>
  default_branch: <from inventory>
  code_host: <github | gitlab | bitbucket | self-hosted | other>  # from the `origin` remote's host; `other` when the repo has no remote yet (or the host is none of the four). The plan-execution skills check for a remote at run time, so `other` needs no other change.
  stack_summary: <inventory.frameworks one-liner>
  ai_plans_dir: <ai-plans | apps/<service>/ai-plans | ...>
  pr_template_paths: <inventory.existing_ai_artifacts.pr_templates[].path>  # empty array if none found
  design_md: <Step 0.F → wired | kept-unreferenced | absent>

commands:
  lint: <Project conventions → Lint command; omit the line on "No linter" — never the type check or the build in its place>
  format: <derived; omit when the project has no formatter apart from lint>
  build: <derived>
  typecheck: <C.11 "The type-check command" → only when it differs from build; omit otherwise>
  test_unit: <Project conventions → Test framework(s)>
  test_unit_scoped: <C.11 scoped-gates template with {changed_files} when confirmed; else derived from monorepo shape>
  lint_scoped: <C.11 scoped lint template; omit unless confirmed>
  test_unit_new_pattern: <derived>
  e2e: <only when foundation_skills.add-e2e-test = enabled>
  # Only when the prepare-worktree answer was "own script/command" or "generate".
  worktree_prepare: <own-command follow-up → prepare command | generate follow-up → <script dir>/prepare.sh>
  worktree_teardown: <own-command follow-up → teardown command, omitted on "No teardown command" | generate follow-up → <script dir>/teardown.sh>

policies:
  pr_creation: <Project conventions → PR creation policy>
  commit_strategy: <Project conventions → Commit strategy>  # stacked-branches | modular-commits | ask
  ai_coauthor: <Project conventions → Co-author trailer policy>
  commit_style: <conventional | imperative | other>
  # The pathspecs that follow `git add`, space-separated, without `git add` itself:
  # the templates render `git add <stage_pattern>`. Real git pathspecs, e.g.
  # `app/ tests/ ai-plans/ package.json package-lock.json` — never `-A` or `.`.
  stage_pattern: <derived from the source and test directories plus manifests and lockfiles>
  anti_git_add_all_reason: <derived>
  # Only emit `dependency_licenses` when enforcement != Off (the `off` value is
  # supported by the schema but the agent never needs the rest of the block
  # when there is no check to run — keep the config slim).
  dependency_licenses:
    enforcement: <Project conventions → license policy enforcement → block | warn | off>
    forbidden_spdx: <license policy forbidden list — array of SPDX IDs the user confirmed at bootstrap>
    allowed_overrides:                       # empty array when the user listed no exceptions
      - package: <name>
        license: <SPDX ID — must appear in forbidden_spdx>
        reason: <one-line justification>
    notes: <free-form prose, omit when blank>

vendors: <Scope → Vendor coverage, as schema values — any of claude | cursor | copilot | codex; never claude-code>

foundation_skills:
  plan-feature: enabled
  create-spec: enabled
  create-qa-use-cases: enabled
  implement-plan: enabled
  amend-plan: enabled
  open-pr-from-context: enabled
  add-e2e-test: <Optional foundation skills → add-e2e-test answer → enabled | disabled>
  add-env-var: <Optional foundation skills → add-env-var answer → enabled | disabled>
  systematic-debugging: <Optional foundation skills → systematic-debugging answer → enabled | disabled>
  add-one-off-script: <Optional foundation skills → add-one-off-script answer → enabled | disabled>
  prepare-worktree: <Optional foundation skills → prepare-worktree answer → enabled | disabled; disabled for "own script/command" and "generate">
  interview-ui: <Optional foundation skills → interview-ui answer → enabled | disabled>
  plan-architecture: <Optional foundation skills → plan-architecture answer → enabled | disabled>
  thermo-nuclear-review-loop: enabled  # always ships — review-phase runs it over every phase, and so does the review chore of every maestro workflow plan-feature writes
  deslop-comments: enabled  # always ships — the integrate-phase / amend-plan PR-context prose pass and maestro's deslop chore depend on it
  handoff: enabled  # always ships — project-agnostic session-continuation handoff docs
  handoff-to-client: <Optional foundation skills → handoff-to-client answer → enabled | disabled; only asked for API-only repos>
  write-unit-test: <enabled when a unit-test framework was detected (Project conventions → Test framework(s)); disabled when none found — default-on, not an opt-in>
  dev-desk-check: <Optional foundation skills → dev-desk-check answer → enabled | disabled; default enabled when a user-facing frontend was detected, disabled without asking when none was>
  qa-review: <Optional foundation skills → qa-review answer → enabled | disabled>

foundation_agents:
  implementer: enabled
  reviewer: enabled
  fixer: enabled

integrations:
  pr-review-canvas: <Integrations → pr-review-canvas answer → enabled | disabled; disabled without asking when code_host ∉ {github, gitlab} or pr_creation = branches-only>
  prototype-lab: <Integrations → prototype-lab answer → enabled | disabled; disabled without asking when the inventory found no react >= 19>

# Only emit the roles the user chose in the "Agent model tiers" question (C.10).
# Omit the whole block on "Leave unset"; omit any individual role left unset.
# Each value is a tier (1–4) into ai-tools/skills/plan-feature/resources/ai-models.yaml.
agent_models:
  fixer: <C.10 → fixer tier, default 2>
  worktree_prep: <C.10 → worktree_prep tier, default 1; omit when prepare-worktree disabled (including the own-command case — a command runs inline)>
  integrate: <C.10 → integrate tier, default 1>

stacks: <Stack detection → matched stacks>
stack_specialist_agents: <empty unless user supplied templates>

run_options:
  implement-plan:
    pause_between_phases: false
    generate_inline_comments: false
    full_test_suite: false  # default: each phase's outer gate runs scoped tests only; set true to run the full suite every phase
    use_worktree: <Optional foundation skills → prepare-worktree follow-up → default for Step 0 question (c); false unless team opted in>
    parallel_phases: <Optional foundation skills → parallel-execution follow-up → default for Step 0 question (e); true when worktrees are available (skill enabled or own command) and the team didn't opt out, false otherwise>
    max_parallel_lanes: <parallel-execution follow-up → lane cap, default 3; omit when parallel_phases is false>
  amend-plan:
    blast_radius_signal_threshold: 2
  # Only emit this block when foundation_skills.dev-desk-check or qa-review = enabled.
  dev-desk-check:
    per_phase: <dev-desk-check follow-up → true (default) | false; omit when only qa-review is enabled>
    screenshots: true
    scope: <diff | use-cases | description>   # qa-review supports use-cases | description only
    browser: <preferred browser tool as the harness names it; omit to let the skill pick>
    dry_run: false

# Only emit on C.11 → "Set project defaults". Omit the whole block on "Skip".
# Defaults UNDER every plan's .workflow.json: the plan wins wherever it says
# something. Emit only the keys the user answered; nothing here repeats a
# value maestro would derive from `commands` on its own.
maestro:
  defaults:
    gates: <C.11 → gates every phase runs, e.g. [typecheck, lint, test]>
    gate_scope: <C.11 → omit for "scoped" (the default); `full` on "No — full command every time">
    verify_gates: <C.11 → omit (the default, `full`); `scoped` on "Only on merged trees" or "Only on merged waves">
    base_gates: <C.11 → omit (the default, `full`); `off` on "Only on merged waves">
  gates:
    # One entry per gate type with a maestro-only command; omit a type that uses its commands.* line.
    test:
      cmd: <C.11 → maestro-only test command; omit to use commands.test_unit>
      fresh_cmd: <C.11 "Fresh database in the integration worktree" → the same command from a fresh test database, e.g. pytest --create-db -n auto; omit when the suite keeps no database between runs>
      fresh_when: <C.11 "Fresh database in the integration worktree" → globs of the migration files, e.g. ['apps/*/migrations/*.py']; only alongside fresh_cmd>
      tuning:
        allowed_flags: <C.11 → ['--create-db'] alongside fresh_cmd, so the coordinator may add it; omit otherwise>
      cold_cmd: <C.11 "Cold lanes" → what runs while a lane has no scope cache, e.g. the parallel full suite; omit when the scoped template needs no cache>
      scope_cache: <C.11 "Cold lanes" → the cache files the scoped template narrows by, e.g. [apps/api/.testmondata]; omit otherwise>
      requires: [test-suite]  # only with a test-suite pool
  resources:
    test-suite:  # only on a pool limit
      capacity: <1 | 2>
      kind: semaphore
      scope: host
      match: <C.11 → runner command patterns, e.g. ['pytest*', 'uv run pytest*']>
  codegen:  # C.11 → generators and file-modifying hooks; omit when none
    <step-id>:
      cmd: <the generator command, e.g. uv run python manage.py spectacular --file schema.yml>
      inputs: <globs it reads, e.g. ['**/serializers.py', '**/views.py']; omit to run every time>
      outputs: <globs it writes, e.g. [schema.yml]>
      after: <steps that run first, e.g. [schema]; omit when none>
      format: <true for a formatter whose cmd takes {changed_files}; omit otherwise>
  append_only: <C.11 → registries phases only append to, e.g. [app/containers.py, app/urls.py]; omit when none>
  ci_only:  # C.11 "CI checks" → each CI command deliberately left to CI; omit when every one has a gate
    - command: <the CI command as CI runs it>
      reason: <why no gate runs it: credentials, a deploy, a hosted service>
  project:
    env_files: <C.11 → gitignored files every lane needs its own copy of, e.g. [.env, .env.docker, app/settings/local.py]; omit when none>
    lane_seed: <C.11 "Cold lanes" → the same scope-cache paths, so a new lane gets a copy; omit otherwise>

skills:
  # Only emit this block when foundation_skills.systematic-debugging = enabled.
  systematic-debugging:
    observability_mcp_servers: <systematic-debugging follow-up — free-form array of MCP server identifiers, e.g. [sentry, datadog, our-internal-traces]>

  # Only emit this block when foundation_skills.handoff-to-client = enabled.
  handoff-to-client:
    client_platforms: <handoff-to-client follow-up — free-form array, e.g. [iOS (Swift), Android (Kotlin), web SPA (React)]>
    api_style: <handoff-to-client follow-up — REST | GraphQL | gRPC | free-form>
    api_spec_path: <handoff-to-client follow-up — repo-relative spec path + regen command; omit when none>
    output_dir: .vinta-ai-workflows/client-handoffs

  # Only emit this block when foundation_skills.write-unit-test = enabled.
  # Values come from Project conventions → C.9 (Test conventions), inferred from the
  # existing suite (analyze-codebase tests.conventions) and confirmed. Omit any field
  # left at framework-default and the whole block when there's nothing but defaults.
  write-unit-test:
    test_style: <C.9 → functions | classes | framework-default>
    data_setup: <C.9 → factories | fixtures | inline | framework-default>
    assertion_style: <C.9 → plain-assert | framework-methods | framework-default>
    db_isolation: <C.9 → transaction-rollback | truncate | recreate | framework-default>
    additional_conventions: <C.9 → free-form array of extra conventions inferred/supplied; [] when none>

  # Only emit this block when foundation_skills.dev-desk-check OR foundation_skills.qa-review = enabled.
  # Both skills render from this one block. NEVER put a credential here — auth.accounts[].where
  # is a pointer to where a secret lives, not the secret.
  dev-desk-check:
    use_cases_path: QA_USE_CASES.md
    report_dir: .vinta-ai-workflows/qa
    escalation_contact: <who a reviewer asks when blocked; omit when there is no single answer>
    environments:
      <name>:                                  # at least one required
        base_url: <where the browser opens>
        api_url: <backend base URL; omit when there is nothing to probe separately>
        api_health_path: /health/
        frontend_start: <command; OMIT unless it should really be run — absence means probe and stop>
        writes: <free | confirm | forbidden>   # confirm is the default for anything prod-like
        data_sensitivity: <none | client | phi>
        edge_proxy: <cloudflare | ...; omit when none — presence suppresses the curl preflight>
    services:                                  # omit entirely to strip the services region
      - name: <service>
        probe: <read-only, time-bounded command>
        required: <true | false>
        start: <command; offered in `local` only, and only with approval>
    auth:
      login: manual                            # the only supported value
      accounts:
        - role: <what this account is>
          where: <pointer to where the credential lives — never the credential>
    feature_flags:                             # omit, or system: none, to strip the region
      system: <waffle | launchdarkly | env | none>
      check: <where to find which flags apply to which QA account>
    design_source:                             # omit, or type: none, to skip the design pass
      type: <figma | exports | none>
      file_url: <figma file/node URL; type: figma only>
      export_dir: <exports directory; type: exports only>

  # Only emit this block when foundation_skills.prepare-worktree = enabled, or when
  # commands.worktree_prepare is set — then emit worktree_root + summary_dir only.
  prepare-worktree:
    worktree_root: <prepare-worktree follow-up — `.claude/worktrees` | `../<repo>-wt-`>
    deps_strategy: <prepare-worktree follow-up — copy | reinstall>
    compose_network: per-worktree
    test_db_strategy: <prepare-worktree follow-up — fork-on-schema-change | always-fork | share>
    summary_dir: .vinta-ai-workflows/worktrees
    # Compose volume keys safe to keep shared across worktrees (read-only dep/venv
    # caches only — NEVER a data/DB volume). Empty = fork every external/named
    # volume (safest). See prepare-worktree Step 4a.
    shared_volumes: []

  # Only emit this block when foundation_skills.add-one-off-script = enabled.
  add-one-off-script:
    scripts_dir: <add-one-off-script follow-up — default `scripts/one_off`>
    language: <add-one-off-script follow-up — `python` | `typescript`>
    log_dir: .vinta-ai-workflows/one-off-runs
    default_batch_size: 500
    csv_max_cells: 1000000
    s3_bucket: <add-one-off-script follow-up — empty disables S3 upload>
    s3_prefix: one-off-runs/
```

**The `$schema` URL names the installed version**, the same one as `vinta_ai_workflows_version`. Without a version, unpkg serves the latest stable release, and that schema can disagree with the skills you are running: an alpha's skills write fields the stable schema rejects as additional properties, such as `project.design_md`.

Validate the file against the schema before writing — if any required field is unresolved, route back to the relevant interview question. Don't write a partial config. **Validate against the schema file the link at the top of this step points to**, resolved from the real path of this skill's directory (`node -e "console.log(require('fs').realpathSync('.claude/skills/vinta-bootstrap-ai-tools'))"`, or the `.agents/skills/` path for another vendor). It is the installed version's own copy in both install modes: a symlinked install links into the package's `schemas/`, and a `--copy` install carries the schema in this skill's own `schemas/` directory. Resolve it now, while the bootstrap skills are still installed. The install step replaces `.claude/skills/` and the other vendor skill directories with links to `ai-tools/skills/`. A symlinked install's package directory stays, so note the schema's absolute path for the [Verification](#verification). A `--copy` install's schema is deleted with the directory, so first copy it to `.vinta-ai-workflows/vinta-ai-workflows-config.v1.schema.json`, the per-machine directory the setup script gitignores (create the directory first: nothing has made it yet), and validate against that copy.

**The schema is JSON Schema draft 2020-12.** Use a validator that supports that draft. With Ajv, that is the `ajv/dist/2020` entry (`new (require('ajv/dist/2020'))()`) plus `ajv-formats`: the default `ajv` export knows only draft-07 and fails with `no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`.

**Then gitignore an in-repo worktree root.** When `skills.prepare-worktree.worktree_root` is set and is inside the repo (it does not start with `../` or `/`), check it with `git check-ignore -q <root>/`. When that fails, append the root as an anchored directory pattern (`/.claude/worktrees/`) to `.gitignore`, under a `# git worktrees (skills.prepare-worktree.worktree_root)` comment. Do it now, not later: the [Generate the worktree command](#optional-step--generate-the-worktree-command) smoke test makes a worktree there before the install step runs. The setup script that [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md) installs repeats this check on every run, so a root changed later is covered too. The same script adds `.vinta-ai-workflows/` and `.vinta-ai-maestro/` (vinta-ai-maestro's store of run journals, agent transcripts and gate logs, which hold repository contents verbatim) in every project. Nothing else ignores maestro's store: the daemon does not, and the first `vinta-ai-maestro ui` would otherwise leave it untracked in the main checkout.

Existing-project case: `.vinta-ai-workflows.yaml` already present → that's a re-bootstrap. Show the existing config, ask via `AskUserQuestion`: `Keep existing config and refresh sub-skills only`, `Re-interview and overwrite`, `Stop`. The `Refresh sub-skills only` path is the common case for older projects whose config was written by an earlier `vinta-bootstrap-ai-tools`.

## Optional step — Generate the worktree command

Runs after [vinta-derive-skills](../vinta-derive-skills/SKILL.md) (step 4) and before the install step, **only** when the `prepare-worktree` answer (D.5) was `Yes — generate a provisioning script for this project`. Skip it silently otherwise.

It writes `<script dir>/lib.sh`, `prepare.sh` and `teardown.sh` into the project, plus `gen-compose-worktree-override.sh` when the project uses docker compose. The source is the bundled templates in [resources/worktree-command/](resources/worktree-command/). The templates carry the `commands.worktree_prepare` contract, already tested: env resolution, `--dry-run`, sanity checks, `git worktree add`, rollback of a half-made worktree, compose isolation, the full summary YAML, and a teardown that refuses dirty worktrees and never runs `down -v`. This step fills only the **PROJECT STEPS** regions with this project's dependency, env, database and service handling, decided from the inventory, plus a few structured questions.

Follow [resources/worktree-command/README.md](resources/worktree-command/README.md): read before write in the chosen directory, render the placeholders, fill the regions, then verify (`bash -n`, a `--dry-run`, and an optional real smoke test the user opts into). It returns a status report like every sub-skill. On failure, the README's fix question can fall back to the `prepare-worktree` skill, which also updates `.vinta-ai-workflows.yaml`.

## Stack templates — detection only, content is user-supplied

[`resources/stacks/<stack>/notes.md`](resources/stacks/) defines **detection signals** + lists the **categories of skills + sub-agents that typically belong** to each stack. **It does NOT ship ready-made skill / agent content.** The team's specific skill library lives wherever the team keeps it (a shared repo, a personal `~/skills/` dir, a published package, a private gist) — the bootstrap orchestrator asks the user to point at it when a stack matches.

| Stack | Detected by | What the notes.md describes |
|---|---|---|
| Medplum | `@medplum/*` deps + `bots/` dir + tenant compartmenting signals | bot skills, AccessPolicy skill, deploy-author agent |
| Django + Postgres | `manage.py` + Django dep + `migrations/` dirs (multi-tenant signals optional) | model + migration skills, migration-author agent |
| TypeScript monorepo | `turbo.json` / `pnpm-workspace.yaml` + `apps/`+`lib/` layout | env-var + shared-package skills (foundation only) |
| Python package | `pyproject.toml` without Django; `src/<pkg>/` layout | module + CLI + release skills as applicable |
| Next.js App Router | `next.config.*` + `app/` dir | route, server-action, caching, middleware, route-handler skills |

For each matched stack, the orchestrator (via [vinta-derive-skills](../vinta-derive-skills/SKILL.md) and [vinta-derive-subagents](../vinta-derive-subagents/SKILL.md)):

1. Reads `<stack>/notes.md`.
2. Surfaces the match: *"Detected stack X. Notes say teams typically maintain skills for: A, B, C. Do you have existing templates for any?"*
3. If the user has templates → ask for paths (filesystem path, Git URL, package name on disk, etc) and copy + adapt them into the target's `ai-tools/`.
4. If not → record as a known gap. The user can run `vinta-derive-skills` standalone later to draft them from scratch using the canonical structure.

If multiple stacks match (common — TypeScript monorepo + Medplum, or Django + Python-package), the orchestrator handles each; the user can supply templates for any subset.

### Adding a new stack

1. `mkdir resources/stacks/<stack-name>`.
2. Write `notes.md` with detection signals + skill / agent categories + placeholders to ask about.
3. Update the **Frameworks (from dependencies)** scan in [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md#3-frameworks-from-dependencies) if a new dep / signal needs to be detected.
4. Update the table above.

No skill / agent content lives in `resources/stacks/<stack>/`. That's by design — those are project- and team-specific.

## Outputs

After Step 0.5 + all six sub-skills run, the target repo has:

```
AGENTS.md                                   ← project conventions, at the repo root as a regular
                                              file (not under ai-tools/, not a symlink) so its
                                              relative links resolve for every reader
REVIEW.md                                   ← the review standard phase reviews apply: points at
                                              thermo-nuclear-review-loop's Review Standard and adds
                                              the project rules (vinta-derive-skills; an existing
                                              file is appended to, never overwritten)
.vinta-ai-workflows.yaml                    ← single source of truth (Step 0.5)
                                              schema: schemas/vinta-ai-workflows-config.v1.schema.json
.vinta-ai-workflows/                        ← gitignored local state (only when systematic-debugging enabled)
└── cache.yaml                              ← MCP preflight cache, schema: mcp-preflight-cache.v1.schema.json
.vinta-ai-maestro/                          ← gitignored vinta-ai-maestro store (run journal, transcripts, gate logs);
                                              the `.gitignore` entry is added in every project, by setup-ai-tools.mjs
ai-tools/
├── skills/
│   ├── plan-feature/SKILL.md            ← always (copied verbatim from derive-skills resources)
│   ├── create-spec/                     ← always (whole dir copied verbatim: SKILL.md + resources/)
│   ├── create-qa-use-cases/SKILL.md     ← always (copied verbatim)
│   ├── thermo-nuclear-review-loop/SKILL.md ← always (copied verbatim; the review chore of every maestro workflow plan-feature writes runs it)
│   ├── deslop-comments/SKILL.md         ← always (copied verbatim; the integrate-phase / amend-plan PR-context prose pass and maestro's deslop chore depend on it)
│   ├── handoff/SKILL.md                 ← always (copied verbatim; session-continuation handoff docs under .vinta-ai-workflows/handoffs/)
│   ├── implement-plan/SKILL.md          ← always (conductor; generated from template, project-specific)
│   ├── implement-phase/SKILL.md         ← always (plan-execution unit; co-shipped with implement-plan)
│   ├── review-phase/SKILL.md            ← always (plan-execution unit; shared by implement-plan / amend-plan / systematic-debugging)
│   ├── integrate-phase/SKILL.md         ← always (plan-execution unit; push + PR. Under commit_strategy=ask: integrate-phase-stacked/ + integrate-phase-modular/ instead)
│   ├── amend-plan/SKILL.md              ← always (conductor; generated from template, project-specific)
│   ├── add-e2e-test/SKILL.md            ← optional — only if user opts in
│   ├── add-env-var/SKILL.md             ← optional — only if user opts in
│   ├── systematic-debugging/SKILL.md    ← optional — only if user opts in (template-rendered)
│   ├── handoff-to-client/SKILL.md       ← optional — only for API-only repos, if user opts in (template-rendered; config under skills.handoff-to-client.*)
│   ├── write-unit-test/                 ← default-on when a unit-test framework was detected (template-rendered; config under skills.write-unit-test.*)
│   │   ├── SKILL.md
│   │   └── resources/packs/             ← verbatim packs for the detected runner + matched stacks only
│   │       ├── runners/<runner>.md      ← one: pytest.md / vitest.md / jest.md
│   │       └── stacks/<stack>.md        ← only matched: django / fastapi / flask / medplum / react / nextjs / tanstack-start / react-router / prisma / python-package / typescript-package
│   ├── add-one-off-script/              ← optional — only if user opts in (verbatim copy + bundled BaseOneOffScript + LocalRuntime templates)
│   │   ├── SKILL.md
│   │   └── resources/
│   │       ├── one_off_script_base.py
│   │       └── one_off_script_base.ts
│   ├── prepare-worktree/SKILL.md       ← optional — only if user opts in (verbatim copy; project-agnostic body, defaults under skills.prepare-worktree.*)
│   ├── dev-desk-check/SKILL.md             ← optional — only if user opts in (template-rendered; config under skills.dev-desk-check.*)
│   ├── qa-review/SKILL.md               ← optional — only if user opts in (template-rendered, self-contained: no relative links, no repo commands — handed to a PM / designer as one file)
│   ├── interview-ui/                    ← optional — only if user opts in (verbatim copy of the whole dir; browser form for decision-heavy interviews, used by create-spec Step 0; the page is served by `vinta-ai-maestro interview`)
│   │   ├── SKILL.md
│   │   └── resources/
│   │       └── examples/                ← sample round + explainer doc
│   ├── plan-architecture/               ← optional — only if user opts in (verbatim copy of the whole dir; architecture interview + `architecture.v1` document between spec and plan, reviewed on maestro's architecture page or in chat)
│   │   ├── SKILL.md
│   │   └── agents/openai.yaml
│   ├── pr-review-canvas/                ← integration — only when integrations.pr-review-canvas = enabled and `pr-review` is installed. Written by `pr-review install-skill`, never by this flow; owned through its `.pr-review-install` marker, refreshed by `pr-review upgrade`
│   ├── build-prototype/                 ← integration — only when integrations.prototype-lab = enabled and `vinta-prototype-lab` >= 0.6.1 is installed. Written by `prototype-lab install-skill --target ai-tools/skills`, never by this flow; no marker, recognised by name; refreshed by the same command with `--force`, after asking, since that overwrites local edits
│   ├── build-guided-tour/               ← integration — installed alongside build-prototype by the same command, same ownership
│   ├── run-one-off-script-django/       ← optional sister skill — only when stack matches + user supplies template (authors Jupyter notebook / mgmt command runner + JupyterRuntime / DjangoMgmtRuntime adapter in the per-script folder)
│   ├── run-one-off-script-medplum/      ← optional sister skill — only when stack matches + user supplies template (authors Medplum bot + MedplumBotRuntime adapter in the per-script folder)
│   └── <stack-specific skills>/SKILL.md ← only if user supplied templates
├── agents/
│   ├── implementer.yaml                 ← always (foundation)
│   ├── reviewer.yaml                    ← always (foundation)
│   ├── fixer.yaml                       ← always (foundation)
│   ├── README.md                        ← schema doc
│   └── <stack-specific>.yaml            ← only if user supplied templates
└── scripts/
    └── setup-ai-tools.mjs               ← copied from install-ai-tools-setup resources

<script dir>/                             ← only when D.5 = generate (default scripts/worktree/); the project owns these
├── prepare.sh                            ← commands.worktree_prepare
├── teardown.sh                           ← commands.worktree_teardown
├── lib.sh                                ← shared plumbing, sourced by both
└── gen-compose-worktree-override.sh      ← only when the project uses docker compose

DESIGN.md                                 ← preserved at repo root if pre-existing (never overwritten)
.cursor/rules/design.mdc                  ← only when DESIGN.md exists, user opted Wire it in,
                                              and `cursor` ∈ vendors (Cursor Project Rules, Option A
                                              from https://designmd.app/blog/design-md-with-cursor/)

ai-plans/                                 ← created by derive-skills (step 4); filled by migrate-plans-specs (step 5)
├── .gitkeep                             ← only when derive-skills created the directory
├── YYYY-MM-DD-FEATURE_NAME_SPEC.md      ← migrated from docs/, specs/, root, etc.
└── YYYY-MM-DD-FEATURE_NAME_PLAN.md      ← future docs land here too (foundation
                                            skills `create-spec` + `plan-feature`
                                            write to this layout)
```

Plus the symlinks + per-vendor generated files, set up by the install step. The doc aliases among them (`CLAUDE.md`, `.github/copilot-instructions.md`) point at the root `AGENTS.md` and are created only for selected vendors.

Foundation skills break into three buckets — see [vinta-derive-skills](../vinta-derive-skills/SKILL.md) for the full mechanics:

- **Always copy verbatim**: `plan-feature`, `create-spec`, `create-qa-use-cases`, `thermo-nuclear-review-loop`, `deslop-comments`, `handoff`. Bundled with the bootstrap skill set; project-agnostic enough to ship as-is (with light path scrubs). `deslop-comments` always ships because `integrate-phase` / `amend-plan` run it over the PR-context file and maestro's `deslop` chore runs it on every phase. `thermo-nuclear-review-loop` always ships because it is the per-phase review on both execution paths: `review-phase` runs it with the conductor as host, and the `review` chore of every `vinta-ai-maestro` workflow `plan-feature` writes runs it on a phase once its gates are green. `handoff` always ships because its session-continuation body is fully project-agnostic.
- **Always generate**: the plan-execution unit — `implement-plan` (conductor) + its co-shipped sub-skills `implement-phase` / `review-phase` / `integrate-phase`, plus `amend-plan` (conductor). Bodies have too much project-specific content (test commands, branch convention, PR + co-author policy, agent dispatch) — generated from parameterized templates + shared partials using interview answers + inventory. The sub-skills are not independently opt-in; they always ship with the conductors. `write-unit-test` is also template-rendered but **conditionally generated** — it ships whenever a unit-test framework was detected (not an opt-in question, not ask-first): the rendered body bakes in the project's test command + captured `skills.write-unit-test.*` conventions, and the verbatim packs land in its `resources/packs/` — one runner pack for the detected test framework plus a stack pack per matched stack (Django / FastAPI / Flask / Medplum / React / Next.js / TanStack Start / React Router / Prisma / pure-package), so framework-specific advice only ships when that framework is present. A few stack packs also apply a one-time project-setup step at derive time (e.g. Medplum wires the two FHIR-indexing Vitest setup files — `test.globalSetup.ts` + `test.setup.ts` — into the Vitest config so `MockClient` search filtering works) — a project mutation done once, not per test.
- **Optional, ask first**: `add-e2e-test`, `add-env-var`, `systematic-debugging`, `add-one-off-script`, `prepare-worktree`, `interview-ui`, `plan-architecture`, `handoff-to-client`, `dev-desk-check`, `qa-review`. Skipped by default; orchestrator asks via `AskUserQuestion` whether the project has the relevant flow at all. `add-e2e-test` / `add-env-var`: if yes + user has a template → copy + adapt; if yes + no template → draft from scratch via interview; if no → don't ship. `systematic-debugging`: if yes → render the bundled template plus the per-tool MCP catalogue blocks for the observability tools selected in its follow-up; if no → don't ship. `add-one-off-script`: if yes → copy the bundled SKILL.md verbatim plus the language-specific `BaseOneOffScript` template (`one_off_script_base.py` / `one_off_script_base.ts`) chosen via its follow-up; if no → don't ship. `prepare-worktree`: if yes → copy the bundled SKILL.md verbatim, populate `skills.prepare-worktree.*` defaults from its follow-ups, (when the user opted in via the worktree-default follow-up) flip `run_options.implement-plan.use_worktree` to `true` so `implement-plan`'s Step 0 question (c) defaults to yes, and emit `run_options.implement-plan.parallel_phases` + `max_parallel_lanes` from the parallel-execution follow-up; if own script/command → don't ship, and emit `commands.worktree_prepare` / `commands.worktree_teardown`; if generate → don't ship, emit the same keys pointing at `<script dir>/prepare.sh` / `teardown.sh`, and run the [Generate the worktree command](#optional-step--generate-the-worktree-command) step after derive-skills; if no → don't ship, and emit `parallel_phases: false` (parallel execution cannot run without worktrees). `plan-architecture`: if yes → copy the bundled directory verbatim (no follow-up config); if no → don't ship. `handoff-to-client`: asked only for API-only repos; if yes → render the bundled template using `skills.handoff-to-client.*` (client platforms, API style, spec path, output dir) from its follow-ups; if no → don't ship. `dev-desk-check` / `qa-review`: independent opt-ins over one shared `skills.dev-desk-check` config block (environments + per-environment write policy and data sensitivity, optional service probes, auth account pointers, feature-flag system, design source); if yes → render the matching template; if no → don't ship. `qa-review` additionally renders self-contained — no relative links, no repo-dependent commands — because it is handed to someone with no checkout.

Stack-specific skills + agents land in the target only when the user provides templates for them. If they don't have templates yet, the orchestrator records the detected stacks + skill categories as a TODO list the user can address later via [vinta-derive-skills](../vinta-derive-skills/SKILL.md) / [vinta-derive-subagents](../vinta-derive-subagents/SKILL.md) standalone runs.

## Rules

- **Read before write.** Always check what's in the target repo first. Don't clobber existing AGENTS.md / skills / agents without an explicit confirmation in Step 0.
- **Stack templates are starting points, not finals.** Each copied skill / agent must be reviewed against the actual project (interview the user about specifics) and edited where the template's assumptions don't fit.
- **Every stop for input is a structured question.** See [asking-the-human](../vinta-write-agents-md/resources/asking-the-human.md). A prose question at the end of a long report is the failure mode — the user has to hunt for it and type the answer.
- **Don't fabricate conventions.** If `vinta-analyze-codebase` doesn't find a thing, ask the user (`AskUserQuestion`, offering what you did find as candidates). Don't write "Use bulk_create instead of loop+save" into AGENTS.md just because Django was detected — confirm the team actually follows it.
- **Foundation skills are universal.** Every project gets `add-env-var`, `add-e2e-test`, `plan-feature`, `implement-plan`, `create-spec`, `create-qa-use-cases`. The bodies need light per-project edits (test commands, branch conventions) — `vinta-derive-skills` handles that.
- **Foundation agents are universal.** `implementer` / `reviewer` / `fixer` always. Stack specialists (`deploy-author` for Medplum, `migration-author` for Django) only when the stack matches.
- **Don't run install-ai-tools-setup until AGENTS.md + agents YAMLs + skills exist.** The setup script reads these files; running it on an empty `ai-tools/` produces nothing useful.
- **Multi-vendor coverage matches the user's selection.** The install step's `--only` flag is set from the Step 0 **Scope → Vendor coverage** answer.
- **`DESIGN.md` is sacrosanct.** If the repo already has one, never overwrite, rewrite, or "clean up" its contents. Only ever read it to verify shape, and only ever write the sibling `.cursor/rules/design.mdc` pointer when the user opts in + `cursor` is a selected vendor.

## Pitfalls

- **Bootstrapping a project that already has its own conventions.** The user's existing AGENTS.md / CONTRIBUTING.md / `.cursorrules` is gospel. Treat as input to `vinta-write-agents-md`, not noise to overwrite.
- **Detecting Django without verifying multi-tenancy.** Many Django projects are single-tenant; emitting `tenant_id` rules into AGENTS.md is wrong for them. Stack templates are starting points — interview before assuming.
- **Stack templates pulling source-repo-specific paths.** Templates are written to be project-agnostic (no `apps/<service>` hard-coding) but they may slip. Review each copied SKILL.md / agent.yaml for hard-coded paths from the source repo.
- **Skipping the interview because "the analysis is enough".** It isn't. Conventions humans hold but don't commit (PR review tone, deploy approvals, who-owns-what) only surface in conversation.
- **Forgetting to commit the canonical sources.** Generated vendor files are noisy in PRs. `vinta-derive-subagents` writes YAML; `vinta-install-ai-tools-setup` runs the script that produces vendor copies. Commit both — don't gitignore the vendor outputs unless the team agrees.

## Verification

After all sub-skills finish:

1. `.vinta-ai-workflows.yaml` validates against the schema file you kept at [Step 0.5](#step-05--write-vinta-ai-workflowsyaml-single-source-of-truth), after its last edit. Re-run the check whenever you edit the file after the install step.
2. `ls -la AGENTS.md ai-tools/` — confirm root `AGENTS.md` is a regular file and `ai-tools/` has skills/, agents/, scripts/.
3. `node ai-tools/scripts/setup-ai-tools.mjs` — runs cleanly, no errors.
4. Each selected vendor's directory has the expected files: `.claude/agents/*.md`, `.cursor/agents/*.md`, `.github/agents/*.agent.md`, `.codex/agents/*.toml`.
5. Spot-check one skill, one agent: open SKILL.md / `<agent>.yaml` and confirm content describes THIS project (not a copy-pasted template with `<placeholder>` strings).
6. If the project uses Claude Code: in a new session, ask Claude to invoke one of the project-specific skills. Confirm it loads + the body looks right.
7. If the worktree command was generated: `bash -n` passes on `<script dir>/*.sh`, `<script dir>/prepare.sh vinta-smoke --dry-run` prints a plausible plan, and `.vinta-ai-workflows.yaml` points `commands.worktree_prepare` / `commands.worktree_teardown` at the generated files.
8. If [vinta-migrate-plans-specs](../vinta-migrate-plans-specs/SKILL.md) ran: `ls ai-plans/*/` lists the migrated docs in canonical `YYYY-MM-DD-{feature-name}/YYYY-MM-DD-{FEATURE_NAME}_{PLAN|SPEC}.md` form. `git status` shows the renames staged (or already committed). No plan/spec markdown left orphaned in `docs/`, `specs/`, or repo root unless the user explicitly skipped them.

End the run with a one-paragraph summary: what was created, what was skipped (per `--only`), what manual edits the user should review.
