# AGENTS.md

Conventions for any AI agent (Claude Code, Codex, Cursor, Copilot, …) editing this repository.

## What this repo is

`vinta-ai-workflows` — a private npm package that ships **bootstrap skills** (Agent Skills format) into other projects' AI-tooling directories (`.claude/skills/`, `.agents/skills/`, `.cursor/skills/`, `.github/skills/`). The package itself contains:

- `vinta-ai-workflows.mjs` — single-file Node CLI (`install` / `update` / `uninstall` / `list`). Dependency-free. Node ≥ 18.
- `skills/<name>/SKILL.md` — the `vinta-`-prefixed bootstrap skills users invoke after installing.
- `skills/vinta-derive-skills/resources/foundation-skills/<name>/` — **foundation-skill templates** that get copied verbatim into target projects' `ai-tools/skills/` at bootstrap time. These are *content shipped to other repos*, not source compiled here.
- `skills/vinta-derive-skills/resources/plan-execution/` — the **plan-execution unit**: thin shell templates (`shell/{implement-plan,implement-phase,review-phase,integrate-phase,amend-plan}-template.md`) that `<!-- include -->` shared fragments from `partials/` (implementer prompt, model pick, review loop, worktree/`WORKROOT` seam, dispatched-agent guard, PR-context, commit-strategy bodies). `vinta-derive-skills` expands includes → substitutes `{{…}}` → writes one `ai-tools/skills/<name>/SKILL.md` per shell, through the bundled `resources/render-plan-execution.mjs`, whose values file the agent writes. See [plan-execution/README.md](skills/vinta-derive-skills/resources/plan-execution/README.md).
- `skills/vinta-derive-skills/resources/systematic-debugging-template.md` — the other placeholder-rendered skill body (opt-in).
- `skills/vinta-bootstrap-ai-tools/resources/stacks/<stack>/notes.md` — per-stack detection signals + skill / agent categories. **Notes only — no ready-made content.**
- `schemas/*.v1.schema.json` — JSON Schema Draft 2020-12 definitions for every YAML payload the skills produce or consume. `schemas/README.md` documents versioning.
- `scripts/*.mjs` — **source-side maintenance scripts** run by CI, never shipped (excluded from the `files` whitelist). `lockstep.mjs` sets and checks the one version every manifest carries (both npm packages and Maestro Desktop's `package.json`, `Cargo.toml` and `Cargo.lock`); the `release` skill and both publish workflows use it. `validate-schemas.mjs` compiles every schema under `schemas/` and checks its fixtures (`npm test` runs it). `check-ai-models.mjs` is the nightly freshness check for the `plan-feature` AI model tier table (`resources/ai-models.yaml`): it checks the cited ids against a **free, no-key model aggregator** (models.dev, with LiteLLM's JSON as fallback) — detection needs network access but no API keys — and on drift (a cited id disappeared, or a newer same-family model shipped) has an LLM propose an updated table that `.github/workflows/check-ai-models.yml` opens as a PR. The LLM proposal is the only step that wants a key (`ANTHROPIC_API_KEY`), and it's optional. May use devDependencies (e.g. `yaml`) — this does **not** weaken the CLI's zero-runtime-deps property, which only concerns `dependencies` + `vinta-ai-workflows.mjs`.
- `CHANGELOG.md` — Keep a Changelog format, SemVer.

The repo is also a **pnpm workspace** (`pnpm-workspace.yaml`, `packages/*`). The root `package.json` is still the published `vinta-ai-workflows` package and is *also* the workspace root — nothing moved, and the root's `files` whitelist excludes `packages/` so workspace members are never published as part of it. **The CLI's zero-runtime-deps property covers the root `dependencies` only**; workspace packages carry their own dependencies freely and do not weaken it.

- `packages/vinta-ai-maestro/` — code-orchestrated parallel execution of `plan-feature` plans (the daemon `implement-plan` describes in prose). TypeScript, strict, tested with Vitest. See [SPEC.md](packages/vinta-ai-maestro/SPEC.md) — that spec is the authority; read it before changing anything here. Source of truth for `schemas/workflow.v1.schema.json`, which is **generated** from `src/types.ts`.
- `packages/vinta-ai-maestro-tab/` — the **Maestro** tab for vinta-prototype-lab's viewer (maestro SPEC §22.4), published as `vinta-ai-maestro-tab` in lockstep with maestro: a project that prototypes adds it as a devDependency and imports the tab in its prototype-lab tabs module, and never installs maestro. It imports only React and `vinta-prototype-lab` (its peer dependencies) and has no native code. Its `src/protocol.ts` mirrors maestro's `src/authoring/prototype-wire.ts`; its `tests/protocol.test.ts` parses the tab's output with maestro's schemas from the workspace source, so change both together and bump `PROTOTYPE_PROTOCOL` on a breaking change. Maestro's `vinta-ai-maestro/prototype-lab` export re-exports it for one release cycle (deprecated in 0.11).
- `packages/vinta-e2e/` — the recorded end-to-end test. A sample app goes from a committed template through bootstrap, spec, prototype, plan and a maestro run, all with real agents, driven through maestro's page by a scripted person, and the run is cut into a video. With `--desktop` (macOS) the whole run happens in Maestro Desktop instead, with no browser: the app's windows are driven through its debug-only `e2e` feature and recorded from the screen, and only the demo of the built app runs in a browser, appended to the video. Private. Runs by hand only (about an hour of agent time); see [its README](packages/vinta-e2e/README.md).
- `packages/vinta-ai-maestro-desktop/` — **Maestro Desktop**, the app itself: Tauri 2 (Rust in `src-tauri/`) around a React window built from `vinta-design-system`. It supervises one `vinta-ai-maestro ui` per open project over the `--handshake-fd` contract, reads each project's attention stream, and owns the tray and native notifications. Private; it ships as an app, bundling Node 22, maestro's build and the `vinta-ai-workflows` installer (`vinta-ai-workflows.mjs`, `skills/`, `schemas/`) in `runtime/` (staged by `scripts/stage-runtime.mjs`, never committed). See [its README](packages/vinta-ai-maestro-desktop/README.md); the contract with maestro is in maestro's SPEC §10, §11, §13.5 and §21.6, so a change to `ui --handshake-fd`, `doctor --project --json`, the notifier record, `POST /api/open-link` or `VINTA_AI_WORKFLOWS_CLI` changes both packages together.
- `packages/vinta-maestro-app/` — the maestro companion app for iOS, iPadOS and Android: Expo (React Native) with expo-router. Private. It pairs with a `vinta-ai-maestro ui --announce` over the device protocol (SPEC §25) and runs maestro's own browser clients (`ui/src/*-client.ts`, `transcript.ts`) and `src/daemon/device-wire.ts` from source, so the app and the daemon compile against one contract. Native projects (`ios/`, `android/`) are generated by `expo prebuild` and ignored. See [its README](packages/vinta-maestro-app/README.md).
- `packages/vinta-dag-editor/` — framework-agnostic Web Component rendering and editing plan DAGs. Private (unpublished); mirrors [`vinta-state-machine-editor`](https://github.com/vintasoftware/vinta-state-machine-editor)'s architecture and conventions deliberately, so extraction to npm later is a publish rather than a refactor.

The repo is **self-recursive**: it authors skills it itself does not run. Don't try to "test" a skill by invoking it inside this repo — invoke it inside a target project after `npx vinta-ai-workflows install`.

### `dev-skills/` — maintenance skills for this repo

Separate from `skills/` (which ships to consumer projects), the top-level `dev-skills/` directory holds skills agents load **when editing this repo itself**. They are NOT shipped to consumers — `dev-skills/` is excluded from the package via `package.json`'s `files` whitelist and from the CLI's `SKILLS_SRC` discovery (which only walks `skills/`).

Vendor auto-discovery is wired via committed symlinks at the repo root — no per-developer setup step:

```
.claude/skills                  → ../dev-skills   (Claude Code)
.cursor/skills                  → ../dev-skills   (Cursor)
.github/skills                  → ../dev-skills   (VS Code + Copilot)
.agents/skills                  → ../dev-skills   (Codex; also picked up by Cursor + Copilot)
.github/copilot-instructions.md → ../AGENTS.md    (Copilot reads this file)
```

`.gitignore` un-ignores exactly these paths past the otherwise-ignored vendor dirs (`.claude/*`, `.cursor/*`, `.agents/*`). New committers don't run anything — `git clone` + open the editor is enough. To add a new dev skill: drop the dir under `dev-skills/<name>/` and commit. The symlinks expose it automatically.

| Skill | When to use |
|---|---|
| [add-foundation-skill](dev-skills/add-foundation-skill/SKILL.md) | Add a new foundation skill under `skills/vinta-derive-skills/resources/foundation-skills/<name>/`. Walks the schema-ripple checklist (schema enum, bootstrap interview, derive-skills bucket, foundation-shape lists, outputs tree, CHANGELOG). |
| [add-stack](dev-skills/add-stack/SKILL.md) | Add a new stack template (`skills/vinta-bootstrap-ai-tools/resources/stacks/<stack>/notes.md`). Wires through the orchestrator stack table + `vinta-analyze-codebase` detection signals. Notes-only — never bundles ready-made content. |
| [release](dev-skills/release/SKILL.md) | Cut a release. Pre-flight checks (clean tree, on `main`, fetched), version bump, CHANGELOG section close, commit + tag + push. Surfaces the publish command — never auto-publishes. |
| [validate-skill-md](dev-skills/validate-skill-md/SKILL.md) | Repo-wide lint of every `SKILL.md` (frontmatter, name = dir, surviving placeholders, broken links, missing resources). Read-only; exits 1 on errors. Run before commit. |
| [bump-schema-major](dev-skills/bump-schema-major/SKILL.md) | Cut a `v<N>` → `v<N+1>` of a JSON Schema for a breaking change. Copies file, applies breaking diff to v<N+1>, walks every consumer for dual-read translation during the deprecation window, updates `schemas/README.md` + CHANGELOG. |

## How to verify changes

The **skills side** of this repo (`skills/`, `dev-skills/`, `schemas/`, `vinta-ai-workflows.mjs`) has no build or lint config; verification there is the short fixed list below. The **workspace packages under `packages/`** do have real tooling — see the last rows of the table.

| Change touches | Verification |
|---|---|
| `skills/vinta-install-ai-tools-setup/resources/setup-ai-tools.mjs` | `npm test` runs the generator against a temporary target project and checks its generated files. |
| `skills/vinta-bootstrap-ai-tools/resources/worktree-command/*-template.sh` | `npm test` renders the templates into a temporary git repo and drives the `commands.worktree_prepare` contract end to end: dry run, provision, the conductor's post-checks, teardown, re-provision, the dirty-worktree refusal and the database guards. Keep the scripts Bash 3.2 compatible (macOS's system bash). |
| `skills/vinta-derive-skills/resources/render-plan-execution.mjs`, or anything under `skills/vinta-derive-skills/resources/plan-execution/` | `npm test` renders the plan-execution unit under all three commit strategies and checks that no placeholder or marker survives. A new placeholder needs no test change; a new commit-strategy block needs an entry in the script's `STRATEGY_BLOCKS`. |
| `vinta-ai-workflows.mjs` | `node vinta-ai-workflows.mjs list` from repo root must succeed. `node vinta-ai-workflows.mjs install --tool claude-code --target /tmp/scratch --dry-run` must print a plausible plan. |
| any `*.json` under `schemas/` | `pnpm install` once, then `npm run validate-schemas` — compiles every schema (Ajv, strict 2020-12) and checks `tests/schema-fixtures/<schema-stem>/{valid,invalid}/`. A changed rule gets fixtures proving it: one `valid/` payload it allows, one `invalid/` payload per thing it forbids. |
| any Python in `skills/.../resources/*.py` | `python3 -m py_compile <path>`. These files are templates copied into target projects, but they must be syntactically valid Python so consumers don't get a broken paste. |
| any TypeScript in `skills/.../resources/*.ts` | TS templates carry `// @ts-nocheck` because they reference Node + `@aws-sdk` types that are not present in this repo. Don't remove the directive. Manual read-through is the verification — if you have a target project handy, paste the file there and run `tsc --noEmit` to confirm. |
| any `SKILL.md` body | Frontmatter must include `name:` (kebab-case, matches dir name) + `description:` (dense one-liner). Body is rendered markdown — no `{{PLACEHOLDER}}` strings should survive in foundation-skill copies (they survive only in `*-template.md` files under `resources/`). |
| `scripts/check-ai-models.mjs` or `resources/ai-models.yaml` | `npm install --no-save yaml && node scripts/check-ai-models.mjs --no-llm` (no API keys needed; detection queries the free models.dev aggregator over the network and prints a per-vendor report. **Exit 1 just means drift was found, not a failure** — exit 2 is a real error). Validate the YAML against `schemas/ai-models.v1.schema.json` if `ajv-cli` is available. |

`run-in-background` long verifications when convenient.

| Change touches | Verification |
|---|---|
| anything under `packages/vinta-ai-maestro/` | From that directory: `pnpm run typecheck` and `pnpm test`. Both must pass. |
| `packages/vinta-ai-maestro/src/types.ts` | Additionally `pnpm --filter vinta-ai-maestro schema:gen` and commit the regenerated `schemas/workflow.v1.schema.json` — a test fails when the committed file drifts from the zod source. Never hand-edit that JSON. |
| `packages/vinta-ai-maestro/src/review/document.ts` | Additionally `pnpm --filter vinta-ai-maestro review:schema:gen` and commit the regenerated `schemas/plan-review.v1.schema.json` — `tests/review.test.ts` fails when the committed file drifts. |
| `packages/vinta-ai-maestro/src/interview/document.ts` | Additionally `pnpm --filter vinta-ai-maestro interview:schema:gen` and commit the regenerated `schemas/interview-round.v1.schema.json` and `schemas/interview-answers.v1.schema.json` — `tests/interview.test.ts` fails when either committed file drifts. That test also parses the `interview-ui` foundation skill's example round, so the example and the schema cannot drift apart. |
| anything under `packages/vinta-ai-maestro-tab/` | From that directory: `pnpm run typecheck`, `pnpm test` and `pnpm run build`. A change to `src/protocol.ts` also needs maestro's `pnpm test` (the protocol test reads its source). |
| `packages/vinta-ai-maestro/package.json`'s `exports` | Additionally `pnpm run build` from `packages/vinta-ai-maestro/`: it writes the deprecated `vinta-ai-maestro/prototype-lab` re-export and fails if the export's files are missing. |
| anything under `packages/vinta-dag-editor/` | From that directory: `pnpm run typecheck`, `pnpm test`, and `pnpm run lint` (Biome, configured in `biome.jsonc` to the repo's style rather than Biome's defaults). |
| anything under `packages/vinta-e2e/` | From that directory: `pnpm run typecheck`, `pnpm test` and `pnpm run lint`. These cover the harness's own logic. `pnpm e2e run --until prepare` checks the setup without spending on agents, and `pnpm e2e run --desktop --until prepare` also builds the driven Maestro Desktop and checks the screen can be recorded. Run the full `pnpm e2e run` (real agents, about an hour) only when a change touches the flow it drives. |
| maestro's page, the interview page, prototype-lab's Maestro tab, or the bootstrap skills | Consider a full `pnpm --filter vinta-e2e e2e run`: it is the only check that drives them end to end. It finds controls by their `data-action` / `data-option` / `data-field` hooks, so renaming or removing one of those breaks it. |
| anything under `packages/vinta-maestro-app/` | From that directory: `pnpm typecheck` and `npx expo export --platform ios` (bundles the JS: catches a maestro import Metro can't resolve). Then `pnpm ios` / `pnpm android` on a simulator or emulator against a real `vinta-ai-maestro ui --announce`, and pair. A change to the maestro files it imports (`ui/src/client.ts`, `*-client.ts`, `transcript.ts`, `src/daemon/device-wire.ts`) needs the app's typecheck too. |
| anything under `packages/vinta-ai-maestro-desktop/` | From that directory: `pnpm run typecheck` and `pnpm test` for the window; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets` and `cargo test --manifest-path src-tauri/Cargo.toml` for the Rust side. When the change touches how the app starts or talks to `ui`, also `cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored`: its smoke test starts a real `ui` (on `runtime/` when staged, else the workspace source) and checks the handshake, the attention stream and the attention token's refusal. `pnpm tauri build --debug --no-bundle` checks that the app builds. A change to `src-tauri/src/e2e.rs` or to what it drives also needs `cargo clippy` and `cargo test` with `--features e2e`, and a `data-action` hook renamed in the window breaks vinta-e2e's desktop run. When the change touches bundling or `scripts/stage-runtime.mjs`, stage (`pnpm run stage --node <node 22>`), `pnpm tauri build --bundles app`, and run the smoke test against the runtime inside the bundle (`VINTA_AI_MAESTRO_DESKTOP_NODE` / `VINTA_AI_MAESTRO_DESKTOP_CLI` pointed into `Contents/Resources/runtime`). The release scripts (`stage-runtime`, `sign-runtime`, `release-config`) each have a `--dry-run`. Needs a Rust toolchain. |
| anything under `packages/design-system/` | From that directory: `pnpm run typecheck`, `pnpm test`, and `pnpm run lint` (same Biome setup). Then from `packages/vinta-ai-maestro/`: `pnpm run typecheck`, `pnpm test` and `pnpm run ui:build` — the app is the only consumer, and Tailwind only emits classes it can scan, so the build is the check that a new component's classes reach the bundle. |
| `scripts/lockstep.mjs`, or any manifest version | `npm test` (its test checks every manifest carries one version) and `node scripts/lockstep.mjs check`. |
| `pnpm-workspace.yaml`, root `package.json`, or anything that could reach the published package | `npm pack --dry-run` at the root must list **exactly** the same files as before the change, and root `dependencies` must stay absent. |

Beyond the above there is nothing else to run — no Jest, pytest, ruff, or eslint anywhere in this repo, and no lint or build on the skills side.

## Layout rules

- **Skills live under `skills/<name>/`.** Dir name must equal the SKILL.md `name:` frontmatter field (Cursor + Copilot constraint). Bundled resources go under `skills/<name>/resources/` or `skills/<name>/scripts/`.
- **`vinta-`-prefixed skills are the bootstrap layer.** They run once in a target project, then get uninstalled. Don't add long-running operational logic here.
- **Foundation skills under `skills/vinta-derive-skills/resources/foundation-skills/<name>/`** ship verbatim into target projects. **Don't reference source-repo paths from inside their bodies** (e.g. `<source-repo>/ai-plans/`, `apps/<service>/`). The bundled body must read cleanly when pasted into an unrelated repo. `vinta-derive-skills` does a final scrub pass after copy, but the source should be clean to begin with.
- **Stack notes (`vinta-bootstrap-ai-tools/resources/stacks/<stack>/notes.md`) are descriptions, not templates.** They tell the orchestrator what to ask the user about. Skill / agent content for stack-specific work is **user-supplied** at bootstrap time, not bundled here.
- **Schemas are versioned in the filename**: `<name>.v<N>.schema.json`. Bump `v<N>` only on breaking changes; additive fields land in the same major. See [schemas/README.md](schemas/README.md).
- **Source-side tooling lives in `scripts/` and `.github/workflows/`** — CI maintenance code that runs *for* this repo, never ships into target projects. Both are excluded from the `files` whitelist and from the CLI's `skills/`-only discovery. This is the home for things like `check-ai-models.mjs` + its nightly workflow. Unlike the CLI and foundation skills, code here MAY take `devDependencies`.
- **A skill's `resources/` may hold runtime *data*, not just templates.** `plan-feature/resources/ai-models.yaml` is reference data the shipped skill reads at plan time (and the nightly job edits) — schema-backed like any other YAML the toolchain consumes. Keep such data files schema-validated and dated (`last_verified`) so staleness is visible.
- **Generated artifacts never land in git here.** `.installed-by-vinta-ai-workflows` markers, vendor-symlinks, and per-machine state belong in target projects, not this one.

## Coding conventions

- **CLI (`vinta-ai-workflows.mjs`)**: ESM, Node ≥ 18, no runtime deps. New flags must keep the existing pattern (`--<long>` + short alias when it earns one). Path resolution always via `node:path` `resolve` / `join` — never string concatenation. Symlinks use `realpathSync` to compare ownership; the `MARKER` file is the only signal of "we own this dir".
- **Foundation skill Python** (`one_off_script_base.py` and any future): Python 3.10+ syntax, `from __future__ import annotations` at top, type-hint everything, no runtime deps unless explicitly justified. Optional integrations (boto3, etc.) gate behind `try: import ... except ImportError`.
- **Foundation skill TypeScript** (`one_off_script_base.ts` etc.): Node 20+, ESM, `// @ts-nocheck` header (template, not source), only `node:*` builtins or dynamic-imported optional deps (`@aws-sdk/client-s3`).
- **Source-side scripts (`scripts/*.mjs`)**: ESM, Node ≥ 18, `// @ts-nocheck` when they read untyped JSON. They run only in CI / on a maintainer's machine and never ship, so they MAY use `devDependencies` (declared in `package.json` `devDependencies`, installed in the workflow with `npm install --no-save`). This is the one documented exception to the dep-light rule below — it never touches the CLI binary or shipped skills.
- **No new dependencies** without a clear reason. The CLI's "zero runtime deps" property is load-bearing — it lets `npx git+ssh://…` install in 2 seconds. Foundation skills shipped to other projects must also stay dep-light: a Django project shouldn't have to take on five new packages just to use `add-one-off-script`. (Source-side `scripts/` are the exception — see above — because they never reach a consumer.)
- **Comment policy** mirrors the global rule: only when WHY is non-obvious. Don't restate code. Module docstrings carry the "what is this file" context — use them, then stop.
- **Path references in markdown**: relative links from the file's own location, not absolute. `[implement-plan](../implement-plan/SKILL.md)`, not `/skills/implement-plan/SKILL.md`.

## Skill / schema authoring rules

- **Every stop for human input is a structured question.** Any new skill asks through `AskUserQuestion` (read as "the harness's structured question tool" — the per-vendor names and the question shape live in [asking-the-human.md](skills/vinta-write-agents-md/resources/asking-the-human.md)): 2–4 concrete options with descriptions, the recommended one first, no "Other" option. Open questions still offer the candidates the agent found; prose only when there is no candidate at all. Never write "ask the user", "confirm with the user" or "wait for go" without naming the question and its options. Instructions to a **sub-agent** never say "ask the user" — sub-agents return `status: NEEDS_INPUT` ([implementer-prompt.md#NEEDS_INPUT](skills/vinta-derive-skills/resources/plan-execution/partials/implementer-prompt.md)) and the orchestrator relays it ([relay-questions.md](skills/vinta-derive-skills/resources/plan-execution/partials/relay-questions.md)).
- **Step 0 interview is non-negotiable** for skills that produce per-project artifacts. Don't draft from a one-line prompt; interrogate first.
- **Read before write.** Any skill that touches existing files (AGENTS.md, project skills, sub-agents) must read + reconcile first; never blind-overwrite.
- **Foundation set is a unit.** `plan-feature` + `create-spec` + `open-pr-from-context` always ship together and reference each other. `create-qa-use-cases` ships **only when `add-e2e-test` is enabled** (it seeds e2e specs); `plan-feature`'s e2e content lives inside `<!-- e2e:start/end -->` markers that derive-skills strips for no-e2e projects. If you change one, audit the cross-links in the others — and confirm no e2e cross-link dangles when e2e is off.
- **Schema changes ripple — how far depends on the schema.** The **config schema** (`vinta-ai-workflows-config.v1.schema.json`) drives bootstrap, so adding a field there requires:
  1. Schema entry with description.
  2. Bootstrap interview question that captures it (or default-derivation from inventory).
  3. Step 0.5 YAML emission in `vinta-bootstrap-ai-tools/SKILL.md`.
  4. Whichever downstream skill consumes it knows how.
  5. CHANGELOG entry.
  Skipping any step leaves the field orphaned.
- **Integrations are external tools, not foundation skills.** An entry under `integrations` in the config schema (today `pr-review-canvas` and `prototype-lab`) names a tool whose CLI installs its own skills into `ai-tools/skills/` (`pr-review-canvas/`; `build-prototype/` and `build-guided-tour/`). Bundle none of its content here, and give it no `foundation-skills/` directory. The release pre-flight's "every enum has a directory" check covers `foundation_skills` only. The ripple contract above still applies: schema entry, bootstrap question (group D.2), Step 0.5 emission, the consumer (`vinta-install-ai-tools-setup` step 7b plus whatever reads the flag at runtime), and a CHANGELOG entry. Never auto-install the tool's CLI or packages. Print the install command instead, as `open-pr.sh` does for `gh`. **Standalone resource schemas** (e.g. `ai-models.v1.schema.json`, which validates a data file a single skill reads — not a per-project produced artifact) have a lighter contract: the schema file + a `schemas/README.md` inventory row + the one consuming skill + a CHANGELOG entry. No bootstrap interview, no Step 0.5 emission.

## Branch model

Two long-lived branches, and which one you are on decides what may be cut from it.

- **`alpha`** — where work lands. Every PR targets it, and every alpha pre-release (`X.Y.Z-alphaN`) is tagged on it. This is the default branch for day-to-day work.
- **`main`** — the stable line. `alpha` merges here when a series is ready, and stable tags (`X.Y.Z`) are cut here.

So the normal path is: branch off `alpha` → PR into `alpha` → alphas ship from `alpha` → `alpha` merges to `main` → the stable graduates on `main`.

The [`release`](dev-skills/release/SKILL.md) skill asserts this rather than inferring it: an alpha asked for on `main`, or a stable asked for on `alpha`, stops with the reason instead of being reinterpreted. It never switches branches or merges for you.

## CHANGELOG + version policy

- Every user-facing change gets an entry under the current `[unreleased]` or in-progress `[X.Y.Z]` section. Keep a Changelog vocabulary: **Added** / **Changed** / **Deprecated** / **Removed** / **Fixed** / **Security**.
- Entries describe **what consumers see** — new skill, new schema field, renamed flag, migration consideration. They don't restate the diff.
- SemVer:
  - **Patch** — bug fixes, doc fixes, internal refactors invisible to consumers.
  - **Minor** — new skills, new opt-in fields, additive schema fields (no major bump on the schema itself), new CLI flags with backward-compatible defaults.
  - **Major** — removed skill, breaking schema change (new `v<N+1>` schema file), CLI flag rename without alias, default-behavior flip.
  - **Alpha** — a pre-release of the next stable, tagged `X.Y.Z-alphaN` on `alpha` and published under the `alpha` dist-tag. The CHANGELOG section stays **open** across an alpha series: bullets accumulate under the `[X.Y.Z]` placeholder until the stable graduates and dates it.
- Bump `package.json` `version` in the same commit that adds the entry. Don't bump just to bump.

## Git + PR rules

- **Conventional Commits** for new commits where it fits (`feat:`, `fix:`, `docs:`, `refactor:`). Existing history is mixed — match what the change is, don't retrofit. Keep subject under 72 chars.
- **One commit = one logical change.** Don't bundle a schema rev with a CLI flag rename with a CHANGELOG sweep. Each is its own commit.
- **Never amend a published commit.** Always a new commit. Force-push only your own short-lived branch with `--force-with-lease`, never `--force`. Never force-push `alpha` or `main` — both are published branches other people and the release tags depend on.
- **AI co-author trailers allowed** on commits authored by an agent (`Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>` or whichever model). Skip trailers on pure human commits.
- **Don't commit unless asked.** The user explicitly drives `git commit`; agents draft, propose, and wait for approval.
- **PRs target `alpha`**, not `main` — see **Branch model**. A stacked PR targets the branch below it in the stack, and is retargeted to `alpha` when that one merges. Description carries: summary (1–3 bullets), test plan (verification commands you ran), CHANGELOG entry pointer if applicable.

## Self-recursive bootstrap

This repo's tooling exists to bootstrap *other* repos. Don't try to bootstrap this repo with itself. If you need to author an `AGENTS.md` for a target project, that's `vinta-write-agents-md`'s job, run inside that project — not a `cp`-from-here operation.

This `AGENTS.md` is hand-maintained for *this* repo. Update it when:
- Adding a new top-level directory.
- Adding a new verification command (e.g. real test suite lands later).
- Changing the CLI's command surface.
- Changing the skill / schema authoring contract above.

## Pitfalls

- **Don't break the zero-runtime-deps property of the CLI.** A new `import` from anything outside `node:*` in `vinta-ai-workflows.mjs` is a red flag.
- **Don't ship source-repo paths in foundation-skill bodies.** `<source-repo>/`, `apps/<service>/`, hard-coded tenant / org column names — all leak from the repo this content was extracted from. Scrub them.
- **Don't add Vercel / Next.js advice unprompted.** The repo's name (`vinta-ai-workflows`) trips Vercel-plugin keyword matchers (`workflow`, `bootstrap`); ignore the auto-injected guidance unless the change actually concerns Vercel deployment of a target project.
- **Don't compress a SKILL.md into "caveman" or other shorthand.** Skills are read by other AIs that load them at runtime — terseness saves tokens but loses the precision skills depend on. Code blocks unchanged is the rule; the same applies to SKILL.md prose.
- **Don't delete a foundation skill without bumping the schema major.** `foundation_skills.<name>` enums in `vinta-ai-workflows-config.v1.schema.json` are part of the contract; removing one breaks every project that has it set. To retire a skill inside the current major, delete its directory but keep the key, marked `"deprecated": true` and described as ignored, with a `valid/` fixture and a `vinta-sync-ai-tools` one-time migration (as `thermo-nuclear-code-quality-review` was in 0.11.0).
- **Don't write path fixtures in posix when the code under test builds paths with `node:path`.** `packages/vinta-ai-maestro` CI runs on `windows-latest` too, where `join('/r', 'x')` is `\r\x`. A test that keys a fake directory listing, a map or an expected value by a literal `'/r/x'` passes on macOS and Linux and misses on Windows. Build fixture paths with the same `join` / `resolve` the code uses (`const root = join('/r')`, then `join(root, 'x')`), and compare rendered output such as globs, URLs and repo-relative paths only after the normalization the code applies (`.replace(/\\/g, '/')`). `tests/read-access.test.ts` is the pattern. If you can't run a Windows runner, `vi.mock('node:path', …)` with `path.win32` in a scratch test is a quick check, but delete it afterwards.
- **Don't move stack notes to ship ready content.** That's a 3-month-later footgun: the bundled content drifts from the team's actual templates and agents start generating skills against stale assumptions. Notes describe categories, the team supplies content.
