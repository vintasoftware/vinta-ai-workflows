---
name: vinta-sync-ai-tools
description: Bring a project up to date with the latest `vinta-ai-workflows` package version. Reads the project's `.vinta-ai-workflows.yaml` (the single source of truth for which surface area is enabled), reads the cloned package's `CHANGELOG.md` to enumerate releases since the project's recorded version, classifies each change against the project's opt-in surface (affects-project / opt-in-offer / config-schema-change / not-applicable), shows per-change diffs, asks the user one `AskUserQuestion` per change (`Apply` / `Skip` / `Show diff`), applies approved changes (re-render templates, add new foundation skills, patch setup script, migrate config schema), and bumps `vinta_ai_workflows_version` + `last_synced_at` at the end. Layers on top of [vinta-update-project-skills](../vinta-update-project-skills/SKILL.md), which it invokes for foundation-skill body diffs. Use after `npm update vinta-ai-workflows` or pulling a newer git+ssh ref.
---

# vinta-sync-ai-tools

The version-upgrade path. Companion to the rest of the builder skills:

- [vinta-bootstrap-ai-tools](../vinta-bootstrap-ai-tools/SKILL.md) — writes the project for the first time.
- **vinta-sync-ai-tools** — this skill. Updates the project against a newer package version.
- [vinta-update-project-skills](../vinta-update-project-skills/SKILL.md) — narrow tool for refreshing only the foundation-skill bodies. This skill calls it as a sub-step.

## Source of truth

`.vinta-ai-workflows.yaml` at the repo root. Defined by [`schemas/vinta-ai-workflows-config.v1.schema.json`](../../schemas/vinta-ai-workflows-config.v1.schema.json). Every consumer (this skill, every other builder skill, every template render) reads from this file. Modifying values there is the only supported way to change project-wide settings — never hand-edit values inlined into rendered SKILL.md bodies, those will be overwritten on the next sync.

If `.vinta-ai-workflows.yaml` is missing (older bootstrap or hand-built project), the sync skill's first step builds one by reverse-extracting state from the project's existing artifacts and interview-filling gaps. See "Bootstrapping the config file" below.

## Inputs

1. The project root (default: cwd).
2. The cloned `vinta-ai-workflows` source. Auto-detected via the same paths as [vinta-update-project-skills](../vinta-update-project-skills/SKILL.md) — symlink realpath, copy-mode marker, or asked.
3. The project's `.vinta-ai-workflows.yaml` (read; rewritten at the end).

## Steps

### 1. Locate + load the config

`<project>/.vinta-ai-workflows.yaml` is required. If absent, run "Bootstrapping the config file" below to seed it before continuing.

Validate the config against the schema matching its `schema_version`. Any validation error → stop, surface the error path. Don't proceed against a malformed config.

Read:

- `vinta_ai_workflows_version` (call it `OLD_VERSION`).
- The current `version` field of the cloned package's `package.json` (call it `NEW_VERSION`).
- `foundation_skills`, `foundation_agents`, `vendors`, `stacks`, `policies` — used to decide what's `affects-project` vs `not-applicable` per change.

`OLD_VERSION === NEW_VERSION` → nothing to sync. Print "already up to date" and exit.

### 2. Enumerate releases

Read the cloned package's `CHANGELOG.md`. Parse each `## [X.Y.Z]` heading. Build the ordered list of releases between `OLD_VERSION` (exclusive) and `NEW_VERSION` (inclusive).

For each release, parse the `### Added`, `### Changed`, `### Removed`, `### Deprecated`, `### Notes` sub-sections into a list of change records: `{ release, kind, summary, body }`.

If the changelog is missing entries that file diffs reveal exist (orphan diffs), surface them at the end as "undocumented changes — please cross-check with maintainers". Don't try to apply orphans automatically.

### 3. Classify each change

For each change record, decide its bucket:

| Bucket | Trigger |
|---|---|
| `affects-project` | Touches surface area enabled in the config. Examples: foundation-skill body changed and the skill is `enabled`; template gained a section and the project has the rendered skill. |
| `opt-in-offer` | New optional surface area. Project doesn't have it enabled. Show the description; offer to enable. |
| `config-schema-change` | Adds a field to the config schema or bumps its major. Migrate the config; ask user to fill new required fields. |
| `not-applicable` | Project opted out (`disabled` in config) or never applicable (e.g. stack-specific change for a stack the project doesn't use). |
| `tooling` | Setup-script / gitignore / packaging changes that propagate transparently — no per-change question; apply if approved as a batch. |
| `layout-migration` | The project's on-disk layout has to move before the new surface works. Never batched — one question, with the file moves listed. See "One-time migrations" below. |

Cross-check via file diff: every `affects-project` change should correspond to a real file delta between `OLD_VERSION`'s source (reachable via git tag in the clone) and `NEW_VERSION`'s source. Diffs without changelog entries → flag as orphan (see step 2).

### 4. Build the proposal

Group by bucket. Print as a structured report. Example:

```
vinta-ai-workflows sync: 0.1.0 → 0.1.2 (2 releases)
====================================================

AFFECTS PROJECT — your enabled surface gained changes
  [0.1.1] implement-plan template: "Open PR via context file" PR-context flow added
    file: ai-tools/skills/implement-plan/SKILL.md (will re-render)
    diff: +88 lines, -6 lines

  [0.1.2] amend-plan template: blast-radius gate added
    file: ai-tools/skills/amend-plan/SKILL.md (will re-render)
    diff: +52 lines, -0 lines

OPT-IN OFFER — new optional surface area
  [0.1.2] foundation skill: open-pr-from-context
    your config has: foundation_skills.open-pr-from-context: <missing>
    enabling will: copy SKILL.md + scripts/open-pr.sh into ai-tools/skills/

CONFIG SCHEMA CHANGE
  [0.1.2] new field: run_options.amend-plan.blast_radius_signal_threshold (int, default 2)

TOOLING (batch-apply if approved)
  [0.1.2] setup-ai-tools.mjs: appends `.vinta-ai-workflows/prs-context/` to .gitignore on first run

NOT APPLICABLE (skipped — opted out / unused stack)
  [0.1.1] add-env-var optional skill update — your config has add-env-var: disabled
  [0.1.1] medplum stack notes update — project doesn't use medplum stack
```

For each `affects-project` and `opt-in-offer` entry, expand a unified diff inline on user request.

### 5. Per-change confirmation

**Critical: never apply silently.**

For each `affects-project` and `opt-in-offer` and `config-schema-change` entry, ask the user via `AskUserQuestion`:

- `Apply`
- `Skip` (records as opted-out for this version; next sync won't re-propose; user can later flip the foundation skill back to `enabled` to re-offer)
- `Show diff` (re-displays in full, then re-asks)

`tooling` changes batch under one prompt: `Apply all tooling changes?` — they're typically idempotent and small.

`opt-in-offer` `Skip` writes the corresponding entry to `foundation_skills` (or `integrations`, or wherever it lives) as `disabled` so the next sync respects the choice.

Don't batch `affects-project` decisions. Each is a separate decision so the user can keep their hand-tuned wording for one skill while accepting another.

### 6. Apply approved changes

In order:

1. **`config-schema-change`** first. Migrate `.vinta-ai-workflows.yaml`:
   - Add new optional fields with defaults from the schema.
   - For new required fields: prompt the user for a value with `AskUserQuestion`.
   - On schema major bump: apply the documented migration from the bumped schema's release notes.
   - Bump `schema_version` if the major changed.

2. **`opt-in-offer` accepts** — flip the corresponding entry to `enabled` in the config; copy / render the artifact (foundation skill, agent, etc.).
   - **An integration** (`integrations.<name>` in the config, such as `pr-review-canvas` or `prototype-lab`) has no bundled artifact to copy. Flip it to `enabled`, then run [vinta-install-ai-tools-setup](../vinta-install-ai-tools-setup/SKILL.md)'s **Install integration skills** step, which uses the tool's own CLI. The plan-execution skills and `plan-feature` read the flag at runtime, so nothing needs re-deriving. Offer it only when its preconditions hold. For `pr-review-canvas`, that means `project.code_host` is `github` / `gitlab` and `policies.pr_creation` is `agents-create`. For `prototype-lab`, it means the root `package.json` or a workspace package's depends on `react` at major version 19 or later. `Skip` writes `disabled` under `integrations`.

3. **`affects-project` accepts** — re-render the relevant template (for `implement-plan` / `amend-plan`) or re-copy the foundation skill body (for verbatim ones — delegated to [vinta-update-project-skills](../vinta-update-project-skills/SKILL.md)). Use the values in `.vinta-ai-workflows.yaml` as the substitution source. Validate every `{{PLACEHOLDER}}` is resolved.

4. **`layout-migration` accepts** — run the migration from "One-time migrations" below **before** the setup script, so the script wires the vendors against the final layout.

5. **`tooling` accepts** — run setup-ai-tools.mjs from the new package version in idempotent mode. The script handles gitignore append, vendor symlinks, vendor agent file regeneration.

6. Re-validate every YAML file under the project against its schema (`.vinta-ai-workflows.yaml`, `ai-tools/agents/*.yaml`, any `.vinta-ai-workflows/prs-context/**/*.md` frontmatter blocks). Surface validation failures; don't silently proceed.

### 7. Bump version + final report

After all approved changes apply:

1. Update `.vinta-ai-workflows.yaml`:
   - `vinta_ai_workflows_version: <NEW_VERSION>`.
   - `last_synced_at: <ISO timestamp>`.
   - The `# yaml-language-server: $schema=https://unpkg.com/vinta-ai-workflows@<version>/…` line at the top: set `<version>` to `<NEW_VERSION>`. Do the same in every `ai-tools/agents/*.yaml`. A directive with no version is pinned now too.
2. Print the final summary:
   - Applied (per-change list).
   - Skipped — and where the user can re-evaluate later (config file path).
   - New `foundation_skills` / `foundation_agents` entries set to `disabled`.
   - Orphan diffs (undocumented changes from step 2) for the user's review.
   - If the package version was a major bump (e.g. `0.x.y` → `1.0.0`): warn the user to read the full changelog, especially the `### Removed` / `### Deprecated` sections.

## Bootstrapping the config file

Run on first sync against a project without `.vinta-ai-workflows.yaml`:

1. Detect the installed package version: read `node_modules/vinta-ai-workflows/package.json` (or the clone's). Use as `vinta_ai_workflows_version`.
2. Detect project facts:
   - `project.name` → `package.json#name` or `Cargo.toml#package.name` or repo dir name; confirm.
   - `project.default_branch` → `git remote show origin | grep 'HEAD branch'` or `git rev-parse --abbrev-ref origin/HEAD`.
   - `project.code_host` → parse `git remote get-url origin`.
   - `project.stack_summary` → run [vinta-analyze-codebase](../vinta-analyze-codebase/SKILL.md) inventory, take the one-liner.
   - `project.ai_plans_dir` → look for `ai-plans/`, `apps/<service>/ai-plans/`, etc.
3. Detect commands by scanning `package.json#scripts`, `Makefile`, etc. Confirm each via `AskUserQuestion`.
4. Detect policies by reading the existing `ai-tools/skills/implement-plan/SKILL.md` (if present) — reverse-extract `pr_creation`, `ai_coauthor`, `commit_style` from the rendered body. Interview-fill gaps.
5. Detect vendor coverage from existing vendor symlinks/dirs (`.claude/`, `.cursor/`, `.codex/`, `.github/agents/`).
6. Detect foundation-skill opt-ins by scanning `ai-tools/skills/`.
7. Detect stacks via `vinta-analyze-codebase` matched-stacks list.
8. Write `.vinta-ai-workflows.yaml` with the inferred state. Add the schema-language-server directive at the top.
9. Print the final config to the user; ask `AskUserQuestion`: `Looks right — proceed with sync` / `Edit values first` / `Stop`.

Then re-enter step 1 of the main flow.

## One-time migrations

### `ai-tools/AGENTS.md` → root `AGENTS.md` (0.6.0)

**Detect**: root `AGENTS.md` is a symlink (`test -L AGENTS.md`) and `ai-tools/AGENTS.md` exists. A project bootstrapped on 0.6.0 or later already has the doc at the root as a regular file — skip.

**Why**: the doc was read from the root through the symlink, so its links were written as repo-root paths. That broke them whenever the real file was opened at `ai-tools/AGENTS.md` — on GitHub, in a file tree, in any editor that follows the real path. Moving the file to the root makes one set of links correct everywhere.

**Steps** — ask once via `AskUserQuestion` (`Apply` / `Skip` / `Show the file list`), then:

1. `rm AGENTS.md` (the symlink), `git mv ai-tools/AGENTS.md AGENTS.md`. Use `git mv` so the file's history follows it.
2. Fix links **inside** the doc. They were already repo-root-relative, so most need no change — but verify every one from the root:

   ```bash
   grep -noE '\]\(([^)]+)\)' AGENTS.md | sed -E 's/\]\(//; s/\)$//' | while IFS=: read -r line target; do
     link_path="${target%%#*}"
     case "$link_path" in http*|"") continue ;; esac
     [ -e "$link_path" ] || echo "BROKEN line $line: $target"
   done
   ```

3. Fix links **pointing at** the doc from inside `ai-tools/`. Every `ai-tools/skills/<name>/SKILL.md` sits three levels below the root, so the link is `../../../AGENTS.md`. Files at other depths (e.g. `ai-tools/rules/*.md`, two levels down) need `../../AGENTS.md`. Bare `[AGENTS.md](AGENTS.md)` links inside a skill folder were always broken — they resolved to a non-existent sibling — and get the same fix.
4. Rewrite prose references to the old path in the canonical sources: `ai-tools/agents/*.yaml`, `ai-tools/skills/**/SKILL.md`, any `ai-tools/rules/*.md`. `ai-tools/AGENTS.md` → `AGENTS.md`.
5. Re-run the setup script so the vendor aliases repoint: `CLAUDE.md → AGENTS.md` (claude), `.github/copilot-instructions.md → ../AGENTS.md` (copilot). The generated vendor agent files under `.claude/agents/`, `.cursor/agents/`, `.github/agents/`, `.codex/agents/` are regenerated from the YAMLs in step 4 — don't hand-edit them.
6. Confirm nothing live still points at the old path:

   ```bash
   grep -rn "ai-tools/AGENTS.md" --exclude-dir=node_modules --exclude-dir=.git .
   ```

   Historical records (`ai-plans/*.md`, changelogs, past plan docs) are dated snapshots — leave them. Show the list, then ask via `AskUserQuestion`: `Leave historical records (Recommended)`, `Rewrite them too`.

**Order matters**: run this migration *before* `setup-ai-tools.mjs`. Running the new script against the old layout leaves `.github/copilot-instructions.md` pointing at `../AGENTS.md`, which resolves through the surviving root symlink — it works, but hides the fact that the migration hasn't happened.

### Structured questions + sub-agent `NEEDS_INPUT` (0.7.0)

**Detect**: `grep -c 'asking-the-human:start' AGENTS.md` prints `0`. A project bootstrapped on 0.7.0 or later already has the section — skip.

**Why**: skills and sub-agents used to stop for input with a prose question at the end of a long report, so the user had to find it in the transcript and type the answer. The **Asking the human** section tells every agent to ask through the harness's structured question tool (clickable options plus free text). It also defines the `NEEDS_INPUT` block that sub-agents return, since sub-agents cannot call that tool. The re-rendered `implement-phase` / `review-phase` / `amend-plan` relay that block, so the agent YAMLs must emit it.

**Steps** — one `AskUserQuestion` for the whole migration (`Apply (Recommended)`, `Show diff`, `Skip`):

1. Append the block between the `asking-the-human:start` / `asking-the-human:end` markers of [vinta-write-agents-md/resources/asking-the-human.md](../vinta-write-agents-md/resources/asking-the-human.md) to the root `AGENTS.md`, markers included. Place it after the **Dependency licenses** section when there is one, else before **Key Documentation**, else at the end. When the doc already has a hand-written section about asking the user, show both and ask which to keep.
2. For every `ai-tools/agents/*.yaml` with `access: read-write` whose body doesn't mention `NEEDS_INPUT`, add a **When you need a human decision** section to the body, per the [Needs-input contract](../vinta-derive-subagents/SKILL.md#needs-input-contract-every-read-write-agent-body). Show each body diff; this is project-tailored prose, so don't batch-apply it silently.
3. Re-render the plan-execution skills (`implement-plan`, `implement-phase`, `review-phase`, `integrate-phase`, `amend-plan`) and the template-rendered skills that gained structured questions (`systematic-debugging` when enabled), plus the verbatim foundation skills that changed (`plan-feature`, `create-spec`, `create-qa-use-cases`, `prepare-worktree`, `handoff`, `add-one-off-script`). These ride the normal `affects-project` flow; this migration only makes sure they're proposed together with steps 1–2, since a re-rendered `implement-phase` that relays `NEEDS_INPUT` is only useful when the agents emit it.
4. Re-run the setup script so the vendor agent files regenerate from the edited YAMLs.

**Optional, per harness** — mention once, don't apply: Codex only offers `request_user_input` in Plan mode unless the user sets `[features] default_mode_request_user_input = true` in `~/.codex/config.toml`. OpenCode agents other than `build` / `plan` need `"permission": { "question": "allow" }`.

### Explicit-only skills (0.10.0)

**Detect**: a workflow skill under `ai-tools/skills/` whose frontmatter lacks `disable-model-invocation: true`, or whose directory lacks `agents/openai.yaml`. The workflow skills are the ones [vinta-derive-skills](../vinta-derive-skills/SKILL.md) lists under **Workflow skills load only when invoked by name**: `plan-feature`, `create-spec`, `create-qa-use-cases`, `open-pr-from-context`, `thermo-nuclear-review-loop`, `handoff`, `prepare-worktree`, `interview-ui`, `plan-architecture`, the plan-execution unit, `systematic-debugging` and `handoff-to-client`. Other skills keep loading by description, so leave them alone.

**Why**: workflow skills used to load as soon as their description matched the conversation. A long `plan-feature` or `implement-plan` body could enter context during an unrelated question, and a workflow could start when nobody asked for it. Now they load only when someone invokes them by name. Links between skills still resolve, because the agent reads the linked `SKILL.md` directly.

**Steps** — one `AskUserQuestion` for the whole migration (`Apply (Recommended)`, `Show the list`, `Skip`):

1. For each workflow skill found by **Detect**, insert `disable-model-invocation: true` right after the `description:` line, and write `agents/openai.yaml` with `policy.allow_implicit_invocation: false`. Change nothing else in the file. That way the migration also works on a body the user declined to refresh or edited by hand.
2. Re-run the setup script so vendors that receive copies instead of symlinks pick up the change.

### `thermo-nuclear-code-quality-review` removed (0.11.0)

**Detect**: `.vinta-ai-workflows.yaml` has a `foundation_skills.thermo-nuclear-code-quality-review` key. A project bootstrapped on 0.11.0 or later has no such key — skip.

**Why**: the opt-in deep audit duplicated the review the project already runs. [thermo-nuclear-review-loop](../vinta-derive-skills/resources/foundation-skills/thermo-nuclear-review-loop/SKILL.md) always ships, holds the same structural-simplification standard in its Review Standard, and can be run by name over any commit, branch or range, not only inside `review-phase`. It also fixes what it finds, where the audit only reported. The package no longer ships or refreshes the audit skill, and the config key is deprecated and ignored.

**Steps** — when `ai-tools/skills/thermo-nuclear-code-quality-review/` does not exist (the key was `disabled`, or the directory is already gone), delete the key and report it; there is nothing to ask. Otherwise one `AskUserQuestion` for the whole migration:

- `Remove it (Recommended)` — delete the skill and its config key; the team runs `thermo-nuclear-review-loop` for deliberate deep reviews.
- `Keep it as a project skill` — delete only the config key and leave the directory in place as a skill the project owns. The package never updates it again.
- `Skip` — change nothing; the migration is offered again at the next sync.

1. On `Remove it`: delete `ai-tools/skills/thermo-nuclear-code-quality-review/`, plus any copy or symlink of it under the vendor skill directories (`.claude/skills/`, `.agents/skills/`, `.cursor/skills/`, `.github/skills/`). Then `grep -rn 'thermo-nuclear-code-quality-review' AGENTS.md ai-tools/` and show each remaining mention with a proposed rewrite to `thermo-nuclear-review-loop`; apply the ones the user approves.
2. On `Remove it` or `Keep it as a project skill`: delete the `foundation_skills.thermo-nuclear-code-quality-review` line from `.vinta-ai-workflows.yaml`. That is what stops this migration from being offered again.

## Pitfalls

- **Builder skills inside `ai-tools/skills/`.** After bootstrap the vendor skills dirs link to `ai-tools/skills/`, so `vinta-ai-workflows install` puts this skill and its siblings there (listed in `.git/info/exclude`). Never treat a `vinta-*` entry as a project skill, and never stage one. When the sync is done, tell the user to run `npx vinta-ai-workflows uninstall --tool all`.
- **Hand-edited rendered skill bodies.** `vinta-sync-ai-tools` re-renders templates from the config — any inline edits the user made to the rendered `ai-tools/skills/<name>/SKILL.md` will be overwritten on `Apply`. Surface a warning when re-rendering would clobber a body the user touched (heuristic: file modified after the bootstrap commit). Default action: ask before overwriting.
- **`OLD_VERSION` lower than the oldest changelog entry.** Some projects predate the changelog. Treat anything before the earliest documented version as "best-effort sync" and rely on file diff entirely.
- **Multiple package versions in the clone.** If the user has both `node_modules/vinta-ai-workflows/` and a separate `git clone`, they may diverge. Pick one source and pin to it for the run; surface the choice up front.
- **Orphan diffs.** Surfaced, never auto-applied. Ask the maintainer to add a changelog entry; don't try to interpret an undocumented change.
- **Breaking schema bump (`schema_version: N → N+1`).** Migration code must come from the package's release notes. If migration data is missing, stop — don't guess.
- **Sticky opt-outs.** A user who accepted `add-env-var: disabled` once stays disabled across sync runs. To re-offer, manually flip to `enabled` in `.vinta-ai-workflows.yaml` and re-run sync.
- **A `layout-migration` skipped but the tooling batch applied.** The setup script runs fine against the pre-migration layout, so nothing errors — the project just sits half-migrated, with skill links still written for the old depth. Record the skip in the final report and re-offer the migration on the next sync (unlike a skipped foundation skill, a layout migration is not sticky).

## Verification

1. **Up-to-date project**: `OLD_VERSION === NEW_VERSION` → "already up to date", no changes.
2. **Single template change accepted**: re-renders one skill body, all `{{PLACEHOLDER}}` resolved, `vinta_ai_workflows_version` bumped, no other files touched.
3. **Opt-in declined**: `foundation_skills.<name>: disabled` written to config; nothing else added.
4. **Schema bump**: new field added with default; `schema_version` bumped if major changed; payload still validates.
5. **Bootstrap from missing config**: `.vinta-ai-workflows.yaml` written with reverse-extracted values; user confirms before main flow runs.
6. **Orphan diff**: changelog has no entry for a real file change; sync surfaces it at the end without applying.
7. **Layout migration applied**: `AGENTS.md` is a regular file at the root, `ai-tools/AGENTS.md` is gone, `grep -rn "ai-tools/AGENTS.md"` returns only historical records, and both link checks in "One-time migrations" print nothing.
8. **Structured-questions migration applied**: `grep -c 'asking-the-human:start' AGENTS.md` prints `1`; every `access: read-write` agent YAML mentions `NEEDS_INPUT`; the re-rendered `implement-phase` contains a "Relay a sub-agent's questions" section.
9. **Explicit-only migration applied**: every workflow skill present has `disable-model-invocation: true` in its frontmatter and an `agents/openai.yaml` beside it. No other skill gained either.
