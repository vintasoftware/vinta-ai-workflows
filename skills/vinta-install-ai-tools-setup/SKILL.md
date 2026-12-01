---
name: vinta-install-ai-tools-setup
description: Install the multi-vendor `setup-ai-tools.mjs` script in the target project, wire up a `pnpm setup:ai-tools` (or equivalent) script alias, ensure the YAML parser dependency is present, then run the script to generate per-vendor AGENTS.md / skill / sub-agent files. Final step of [vinta-bootstrap-ai-tools](../vinta-bootstrap-ai-tools/SKILL.md). Idempotent — safe to re-run after editing canonical sources.
---

# Install ai-tools setup

The setup script reads root `AGENTS.md`, `ai-tools/skills/`, and `ai-tools/agents/*.yaml` (canonical sources) and emits per-vendor copies + symlinks. This skill installs the script + its package wiring + runs it for the first time.

## Output

- `ai-tools/scripts/setup-ai-tools.mjs` — copied from this skill's [resources/setup-ai-tools.mjs](resources/setup-ai-tools.mjs).
- `package.json` (or equivalent) gains a `setup:ai-tools` script alias.
- `yaml` (npm) added as a devDependency.
- Vendor symlinks + generated files materialized.

## Inputs

- `AGENTS.md` at the repo root (from [vinta-write-agents-md](../vinta-write-agents-md/SKILL.md))
- `ai-tools/agents/*.yaml` (from [vinta-derive-subagents](../vinta-derive-subagents/SKILL.md))
- `ai-tools/skills/<name>/SKILL.md` (from [vinta-derive-skills](../vinta-derive-skills/SKILL.md))
- Step 0 vendor selection from the [vinta-bootstrap-ai-tools](../vinta-bootstrap-ai-tools/SKILL.md#a-scope) **Scope → Vendor coverage** answer.

## Steps

### 1. Prerequisite check

`AGENTS.md` exists at the repo root — as a **regular file**, not a symlink. `ai-tools/agents/*.yaml` has at least the foundation trio (`implementer`, `reviewer`, `fixer`). `ai-tools/skills/` is non-empty.

If the project predates the move to the root (a root `AGENTS.md` symlink pointing at `ai-tools/AGENTS.md`), migrate before running the script — `git mv ai-tools/AGENTS.md AGENTS.md` after deleting the symlink, then fix the relative links inside the doc and the links pointing at it from `ai-tools/**`. [vinta-sync-ai-tools](../vinta-sync-ai-tools/SKILL.md) does this as a guided migration.

If any are missing → stop. Route the user back to the relevant sub-skill ([vinta-write-agents-md](../vinta-write-agents-md/SKILL.md), [vinta-derive-subagents](../vinta-derive-subagents/SKILL.md), [vinta-derive-skills](../vinta-derive-skills/SKILL.md)).

### 2. Copy the setup script

Copy [resources/setup-ai-tools.mjs](resources/setup-ai-tools.mjs) (bundled with this skill) into the target repo at `ai-tools/scripts/setup-ai-tools.mjs`. Make it executable: `chmod +x ai-tools/scripts/setup-ai-tools.mjs`.

The script is self-contained — no project-specific edits required. It reads vendor agent paths + skill paths relative to the repo root.

### 3. Add the package script

For Node/TS projects: add `"setup:ai-tools": "node ai-tools/scripts/setup-ai-tools.mjs"` to root `package.json:scripts`.

For Python / Go / Rust / etc projects: there's no `package.json`, but Node is still required to run the script. Add a Makefile target / Justfile recipe / shell alias instead:

```makefile
setup-ai-tools:
	@node ai-tools/scripts/setup-ai-tools.mjs
.PHONY: setup-ai-tools
```

Or a `bin/setup-ai-tools` shell wrapper. Document the invocation in the project README + AGENTS.md.

### 4. Add the YAML parser dependency

The script imports `yaml` (npm). Add to devDependencies:

- pnpm: `pnpm add -D -w yaml` (root of workspace) or `pnpm add -D yaml` (single package).
- npm: `npm install --save-dev yaml`.
- yarn: `yarn add -D yaml`.

For projects without a Node toolchain (pure Python / Go / Rust / etc): the agent must still install `yaml` somewhere `node` can find it. Two options:
- (a) Add a minimal `package.json` at the repo root with just `{"devDependencies": {"yaml": "^2.8.0"}}` and run `npm install` in CI / dev setup.
- (b) Bundle `yaml` as a vendored copy under `ai-tools/scripts/node_modules/yaml/` (heavier, but no Node ecosystem footprint elsewhere).

Default to (a). Confirm via `AskUserQuestion`, with (a) first and marked ` (Recommended)`.

### 5. Configure vendor selection (optional)

If the user only wants a subset of vendors (per the Step 0 **Scope → Vendor coverage** answer), pass `--only` on the first run:

```bash
node ai-tools/scripts/setup-ai-tools.mjs --only claude-code,cursor
```

Or wire the alias to default to the subset:

```json
"setup:ai-tools": "node ai-tools/scripts/setup-ai-tools.mjs --only claude-code,cursor"
```

If the user wants all four vendors (default), no `--only` flag needed.

### 6. Run the script

```bash
pnpm setup:ai-tools
# or: node ai-tools/scripts/setup-ai-tools.mjs
```

Expected output: list of symlinks ensured, list of generated per-vendor files, list of agents with their access class. No errors.

### 7. Verify each selected vendor

For each vendor in the user's selection:

- **Claude Code**: `ls .claude/agents/` lists every agent's `.md`. `ls .claude/skills/` (or `ls -L`) lists every skill dir. `cat CLAUDE.md` resolves to the root `AGENTS.md` content.
- **Cursor**: `ls .cursor/agents/` + `ls .cursor/skills/`. Open Cursor and check that the agent + skill panels surface them.
- **VS Code Copilot**: `ls .github/agents/` lists `*.agent.md`. `ls .github/skills/` lists skill dirs. `cat .github/copilot-instructions.md` resolves to the canonical AGENTS.md.
- **Codex**: `ls .codex/agents/` lists `*.toml`. Each TOML opens cleanly + has `name` / `description` / `sandbox_mode` / `developer_instructions` fields.

Any mismatches → re-run the script. If still wrong → inspect the script's output for warnings (it warns when a target path exists as a non-symlink real file).

### 7b. Install integration skills

Read `integrations` from `.vinta-ai-workflows.yaml`. Skip this step when nothing there is `enabled`. Run it **after** step 6: the vendor skill paths must already be symlinks into `ai-tools/skills/`, or the tool would create real vendor directories that block those symlinks.

**`pr-review-canvas` = enabled:**

1. Check for the CLI with `pr-review --version`. If it is missing, print the install command and skip the rest of this integration. **Do not install it yourself.** It is a global, machine-level tool, like `gh`:

   ```bash
   npm install -g @vintasoftware/pr-review-canvas
   ```

   Tell the user to install it, then re-run this step (or run `pr-review install-skill --claude-dir ai-tools/skills --codex-dir ai-tools/skills` themselves).
2. Install the skill into the canonical directory:

   ```bash
   pr-review install-skill --claude-dir ai-tools/skills --codex-dir ai-tools/skills --json
   ```

   Both flags point at `ai-tools/skills/`, so the tool writes one copy, `ai-tools/skills/pr-review-canvas/`. Every vendor then reaches that copy through its symlink. The tool also adds `.pr-review/settings.yml` to `.gitignore`. Then make sure `.gitignore` ignores the whole `.pr-review/` directory, adding the line under the tool's own when it is missing: a maestro lane's canvas chore writes its data there, inside the lane (`--data-dir .pr-review`), because an agent in a lane may not write to the main checkout, and an unignored data directory would land in the phase's commits.
3. **Never edit `ai-tools/skills/pr-review-canvas/SKILL.md`.** The tool stamps a body hash into its frontmatter, and `pr-review doctor` and `pr-review serve` flag a modified copy as stale. To refresh the skill, run `pr-review upgrade`, not this flow.
4. Run `pr-review doctor`. Its `skill` check must pass, and it reads the copy through `.agents/skills/`, which step 6 always links. Show any other failed checks to the user with the hints the tool prints, most often `gh auth login` / `glab auth login` or a missing `origin` remote. These do not block the bootstrap.
5. Do not write `pr-review.config.yml`. Every key in it is optional, and the defaults are correct. Mention that the team can copy the tool's example config to change sharing or mark high-risk paths.

On `SKILL_DIR_EXISTS` (exit 1), a hand-made `ai-tools/skills/pr-review-canvas/` without the tool's marker is in the way. Show the user its path, its `SKILL.md` frontmatter and whether git tracks it (`git ls-files ai-tools/skills/pr-review-canvas`), then ask with `AskUserQuestion`:

- `Keep it and skip the install` (recommended) — leave the directory as it is and skip steps 3–5. The integration stays `enabled`, so agents run the team's copy, and `pr-review doctor` reports its `skill` check failing. Print the `--force` command below so the team can replace the copy later.
- `Replace with the tool's copy` — re-run step 2 with `--force` added. This deletes the hand-made directory and writes the tool's copy in its place. Say first whether git tracks the old copy, since an untracked one cannot be recovered. Then carry on with step 3.

**`prototype-lab` = enabled:**

Prototype Lab is a project devDependency, not a global CLI. So is `vinta-ai-maestro` here: the Maestro tab ships inside it, as the `vinta-ai-maestro/prototype-lab` export, so the project installs maestro even if it otherwise runs it with `npx`. Both belong in the `package.json` of the package that holds the React components the prototypes are built from: the repo root, or that workspace package in a monorepo. Run the commands below from that package's directory. When it is not the repo root, point `--target` at the repo root's `ai-tools/skills/` with a relative path (for example `--target ../../ai-tools/skills`).

1. Check for the package by reading `node_modules/vinta-prototype-lab/package.json` in that directory. If the file is missing, or its `version` is older than `0.6.0`, print the install command in the project's package manager and skip the rest of this integration. **Do not install it yourself.** Adding dependencies to the project is the team's decision:

   ```bash
   npm install --save-dev vinta-prototype-lab vinta-ai-maestro
   # pnpm add -D vinta-prototype-lab vinta-ai-maestro
   # yarn add -D vinta-prototype-lab vinta-ai-maestro
   ```

   Tell the user to install both packages, then re-run this step (or run `npx prototype-lab install-skill --target ai-tools/skills` themselves). When only `node_modules/vinta-ai-maestro/package.json` is missing, carry on with step 2 and print the install command for `vinta-ai-maestro` alone with step 4: the skills do not need it, the tab does. Mention that `vinta-ai-maestro` brings its native modules (`node-pty`, `better-sqlite3`) into the project's install.
2. Install the skills into the canonical directory:

   ```bash
   npx prototype-lab install-skill --target ai-tools/skills
   ```

   The command copies two skills, `ai-tools/skills/build-prototype/` and `ai-tools/skills/build-guided-tour/`. Every vendor then reaches them through its symlink. The tool writes no marker file, so these two are recognised by name as integration-owned whenever `vinta-prototype-lab` is in a `package.json` or this integration is `enabled`.
3. If the output has a line such as `Skipped build-prototype: it is already in ai-tools/skills. Pass --force to replace it.`, a copy is already there, and the team may have edited it. Show the user which skills were skipped, then ask with `AskUserQuestion`:
   - `Keep the existing copy` (recommended) — leave it as it is. The team can refresh it later with the command below.
   - `Replace with the package's copy` — run `npx prototype-lab install-skill --target ai-tools/skills --force`. This overwrites any local edits in both skills.
4. Print the two changes that add the Maestro tab to the viewer, and tell the user to make them. **Do not write these files.** The team owns the viewer's config. The tab lets maestro's prototype session talk to the person from inside the viewer:

   ```tsx
   // prototype-lab.tabs.tsx
   import { definePanelTabs } from 'vinta-prototype-lab'
   import { maestroTabs } from 'vinta-ai-maestro/prototype-lab'

   export default definePanelTabs([...maestroTabs(import.meta.env)])
   ```

   ```ts
   // prototype-lab.config.ts
   prototypeLab({ tabs: './prototype-lab.tabs.tsx' })
   ```

   The second line is the `tabs` option on the `prototypeLab()` plugin call the project's `prototype-lab.config.ts` already has. When the project has no such file yet, point the user at the tool's README for the full config. Say why the tabs module passes its own `import.meta.env`: Vite caches the package's code across restarts, so the package cannot read the project's environment itself.
5. Do not add a `prototypes/` directory or a first prototype. The `build-prototype` skill writes one when a person asks for it, and maestro's **Build prototype** step runs it between a finished spec and its plan.

### 8. Commit

Stage:
- `ai-tools/` (canonical sources + script, plus any integration skill from step 7b, such as `pr-review-canvas/` or `build-prototype/` + `build-guided-tour/`)
- `.gitignore` (when step 7b's `pr-review install-skill` added `.pr-review/settings.yml`)
- `package.json` (script alias + yaml dep)
- `pnpm-lock.yaml` / `package-lock.json` / `yarn.lock` (after install)
- `AGENTS.md` (regular file at the repo root)
- `CLAUDE.md`, `.claude/`, `.cursor/`, `.github/agents/`, `.github/skills/`, `.github/copilot-instructions.md`, `.codex/agents/`, `.agents/skills/` — whichever vendors selected

Commit message style matches the project's convention captured during the bootstrap interview's **Project conventions** group. Default: `Bootstrap ai-tools layout (AGENTS.md, skills, sub-agents, vendor wiring)`.

## What gets re-run vs left alone

The setup script is **selective by vendor** but **destructive within a vendor**:

- For vendors in `--only` (or all four by default): the script `rm -rf` the target dir and regenerates. Hand-edits to per-vendor files are lost.
- For vendors NOT in `--only`: the script leaves their files untouched.

**Always edit the canonical sources** (`ai-tools/agents/*.yaml`, `ai-tools/skills/`, root `AGENTS.md`). Generated vendor files are derived; they get overwritten on the next run.

## Pitfalls

- **Skipping the prerequisite check.** Running the script on an empty `ai-tools/` produces empty output — no error, but no useful files either. Always confirm canonical sources exist first.
- **Hand-editing a generated vendor file.** The auto-generated header at the top of every output points at the YAML / canonical source. Edit there, re-run the script.
- **Adding `yaml` to dependencies (not devDependencies).** Setup is dev-time only. Putting `yaml` in production deps inflates bundles.
- **Forgetting to commit the symlinks.** Most VCS handle symlinks fine, but verify your repo's setup. `git config core.symlinks true` (default on macOS / Linux). Windows: enable Developer Mode or use `core.symlinks = true` and admin shell.
- **Using `--only` without communicating to the team.** A teammate runs `pnpm setup:ai-tools` on their machine and wipes the vendors you didn't include. Document the selection in AGENTS.md or the script alias.

## Verification

Final smoke test:

1. `pnpm setup:ai-tools` runs cleanly, no errors.
2. Spot-check one agent file in each selected vendor — content matches the canonical YAML.
3. Spot-check one skill — the skill description shows up in the vendor's UI (Claude `/help`, Cursor agent panel, Copilot chat slash menu, Codex slash menu).
4. Edit `AGENTS.md` (add a comment line). Confirm the change appears at each selected vendor's instruction-file path (`CLAUDE.md`, `.github/copilot-instructions.md`).
5. Edit `ai-tools/agents/implementer.yaml` (e.g. tweak description). Re-run setup. Confirm changes propagate to all selected vendor agent files.
