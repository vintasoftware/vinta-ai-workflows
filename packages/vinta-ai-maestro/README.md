# vinta-ai-maestro

Runs a `plan-feature` plan as a real, code-orchestrated run: independent phases are scheduled concurrently across git worktree lanes, each phase's branch is cut from its own dependencies, expensive gates queue behind capacity limits instead of stampeding, and a browser UI shows the graph, the transcripts and the queue while it happens.

The executable artifact is `ai-plans/<feature>/<feature>.workflow.json` — the file `plan-feature` writes beside every plan, in the feature's folder. Its schema is [`schemas/workflow.v1.schema.json`](../../schemas/workflow.v1.schema.json) at the repo root, generated from [`src/types.ts`](src/types.ts).

[SPEC.md](SPEC.md) is the authority for everything below. Where this README and the spec disagree, the spec is right and this file is stale.

**Status: private workspace package.** `vinta-ai-maestro` is not published to npm and is not part of the `vinta-ai-workflows` package that `npx vinta-ai-workflows install` puts in your project — the root `files` whitelist excludes `packages/`. You get it by cloning this repository. It is developed on **macOS and Linux**; Windows support exists and is described under [Platforms](#platforms).

## It does not replace the skills path

The zero-install path still works and is still the default. `implement-plan` — the prompt-shaped orchestrator that ships into projects as a skill — runs the same plan with no daemon installed, and that property is the whole value of `vinta-ai-workflows` in a client repo.

`vinta-ai-maestro` is an opt-in upgrade for projects that want a scheduler, a UI and a journal instead of a conductor prompt. The two are readings of one description of the same semantics (the partials under `skills/vinta-derive-skills/resources/plan-execution/partials/`), so a plan written for one runs on the other. Nothing about installing this changes what `plan-feature` emits: it writes `workflow.json` unconditionally, daemon or no daemon.

## Requirements

- **Node 22 or newer.**
- **git 2.17 or newer**, with worktree support. `doctor` checks both.
- **A harness CLI you are already logged into** — `claude`, `codex` or `opencode`. See [Harnesses](#harnesses).
- Docker Compose, only if your workflow's `project` block declares a `compose`-delivered database.

## Platforms

macOS, Linux and Windows. CI runs the whole suite on all three (`.github/workflows/vinta-ai-maestro.yml`) — the *whole* suite, and it passes: **847 tests on Windows**, where eighty of them used to be skipped for being written in `sh`. What still does not run there is one test, for a stated reason, plus whatever needs a real agent CLI that is not installed on a runner. Fixtures are declared as data and rendered for whichever platform is running, so a stand-in CLI is a shebang script on POSIX and a `.cmd` shim on Windows, exactly as npm installs a real one. The four places the operating systems genuinely disagree are decided in one module — `src/platform/platform.ts` — rather than scattered through the code that depends on them. Every function there takes the platform as an argument, so both answers are asserted from either kind of machine in `tests/platform.test.ts`.

What differs, and what you inherit as a consequence:

| | macOS / Linux | Windows |
| --- | --- | --- |
| A gate's `cmd` runs under | `/bin/sh -c` | `cmd.exe /d /s /c` |
| A harness CLI is spawned | directly | through `cmd.exe`, because npm installs it as a `.cmd` shim |
| A timed-out or interrupted process is ended by | one signal to its process group | `taskkill /t` |
| OS notifications | `osascript` / `notify-send` | none — a documented no-op |

**`cmd.exe`, not PowerShell.** A gate is *your* command line, and on Windows your own `package.json` scripts and `.cmd` shims already run under `cmd.exe`. `pnpm test && pnpm run lint` means what you meant there; under PowerShell 5.1 `&&` will not parse, and redirection and `%VAR%` differ under both PowerShell versions. So the shell that matches the rest of your tooling wins.

Four Windows caveats worth knowing before you rely on it:

- **An interrupt is less gentle.** Windows has no console signal Node can send, so `taskkill` is the whole vocabulary. Where POSIX sends `SIGINT` and gives a CLI a moment to persist its session before the deadline, Windows reaches the same deadline having done nothing in between. Take-over and resume still work; the CLI simply gets less warning.
- **A grandchild that outlives its parent survives.** A process group holds every descendant; `taskkill /t` reads parent links that a dead parent no longer has. If a gate backgrounds something that then loses its parent, it can stay running and hold the pipe open. There is no fix for this without a native dependency, which this package does not take.
- **`core.autocrlf`.** Git for Windows enables it by default, which means your gates see CRLF where the same gate on Linux sees LF. Nothing here changes that setting for you — it is your repository's decision — but a formatter or a golden-file test that disagrees across platforms is usually this. CI pins it off so the suite tests the committed bytes.
- **A lane's `node_modules` is its own copy**, on every platform. Where the filesystem supports cloning (APFS, btrfs, XFS, ReFS) the copy shares blocks with the main checkout until a lane changes something; on NTFS it is a full copy, and the disk preflight budgets for that. The one exception is a main checkout whose `node_modules` is itself a link: the lane gets the same link, as a junction, because a directory symlink on Windows needs Developer Mode or an elevated shell.

**The shebang is now covered, and was not before.** Windows never reads a `#!` line: npm rewrites it into a generated `.cmd` shim at install time. That used to be untested here — the package was private, so nothing ever installed it, and CI started the entry point through Node directly, which covers the flag and the module graph and not the shim. CI now packs the tarball and installs it into a throwaway project on all three platforms, so the shim is exercised where it actually exists.

The shipped shebang is also simpler than it was. `dist/cli/bin.js` is plain JavaScript starting with `#!/usr/bin/env node` — no `env -S`, no flags to forward — because the build rewrites it. `src/cli/bin.ts` keeps `#!/usr/bin/env -S node --experimental-transform-types` for running from a checkout, and the build asserts it found that form rather than letting the two drift apart quietly.

**What CI still does not cover** is opening a pull request. `openPullRequest` hands `gh` to `execFile` directly rather than through `commandInvocation`, which is right for the real thing — `gh` is `gh.exe` on Windows and needs no shell — but leaves no way to point it at a test fixture there, since Node refuses to spawn a `.cmd` without one. Routing it through the seam like every other spawn would be worse than the gap: one of `gh`'s arguments is the pull request body, and `cmd.exe` cannot escape a `\"` or a `%` inside a quoted region, so a spawn that cannot be broken by its own payload would become one that can. `tests/support/platform.ts` carries the whole argument.

## Install and run

```bash
git clone https://github.com/vintasoftware/vinta-ai-workflows
cd vinta-ai-workflows
pnpm install
```

That is the development setup. To *use* it, there is no clone at all — the package is published:

```bash
npx vinta-ai-maestro ui
```

`@alpha` while the only published versions are pre-releases. Plain `npx vinta-ai-maestro` resolves the `latest` dist-tag, which is correct once a stable exists.

**An unreleased build, installed from a tarball.** To try a build that is not published, `npm pack` it and add the tarball as a devDependency (`"vinta-ai-maestro": "file:.vendor/vinta-ai-maestro-<version>.tgz"`). npm 11 then asks you to allow the package's `postinstall` (it makes node-pty's `spawn-helper` executable; without it PTY takeover fails with `posix_spawnp failed`), and records the approval in `allowScripts` under the tarball's **absolute path**. A worktree lane has a different absolute path, so `npm ci` in a lane skips the `postinstall` without an error. A lane that reinstalls its dependencies must run `node node_modules/vinta-ai-maestro/scripts/fix-node-pty.mjs` itself afterwards. A lane that copies the main checkout's `node_modules` already has the fix. A registry install keys `allowScripts` by name and version, so this applies to `file:` tarballs only.

### Running it from a checkout

For development, run the CLI **by its path** rather than through `node`:

```bash
packages/vinta-ai-maestro/src/cli/bin.ts --help
alias vinta-ai-maestro="$PWD/packages/vinta-ai-maestro/src/cli/bin.ts"
```

The file is executable and its shebang asks Node for the flags it needs. `node packages/vinta-ai-maestro/src/cli/bin.ts` does **not** work: that bypasses the shebang, and Node's strip-only TypeScript mode rejects the parameter properties the adapters use.

The published binary is a different file — `dist/cli/bin.js`, plain JavaScript started by plain `node`, built by `pnpm --filter vinta-ai-maestro build` and rebuilt by `prepack` on every publish. It needs no flags at all, which is the point: **Node refuses to strip types anywhere under `node_modules`**, so a `bin` pointing at the `.ts` file installs cleanly and then dies on first run with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`.

Every command runs against a project checkout — your project, not this one. `--repo <dir>` names it; with no flag it is the current directory.

## The commands

| Command | What it does |
|---|---|
| `validate <workflow.json> [--repo <dir>] [--json]` | Checks a workflow without running anything. It checks the document's shape and its graph, layered over the project's `.vinta-ai-workflows.yaml`, as a run loads it. It also checks that the file is named `<id>.workflow.json`, and that `plan_ref` and every `prompt_ref`, `plan_context_refs` and chore anchor name a heading that exists in the plan. `--json` prints one object for an agent. `plan-feature` runs this on every workflow it writes. Exits 1 on any issue. |
| `review open <workflow.json\|architecture.json> [--repo <dir>] [--host <host>] [--port <n>]` | Serves the UI and prints the URL of that plan's [review page](#reviewing-a-plan-before-it-runs), or that [architecture's](#deciding-the-architecture-before-the-plan). The `review` commands take either document. |
| `review wait <workflow.json> [--timeout <s>]` | The authoring agent's side of the review chat. It blocks until the person sends something, prints it as JSON, and marks it delivered. It gives up after `--timeout` (default 110 s) with `{"kind":"timeout"}`. |
| `review reply <workflow.json> -m <text\|-> [--comment <id> [--resolve]] [--as <name>]` | Answers in the chat, or on a comment thread, as the agent. |
| `architecture validate\|render <id>.architecture.json` | `plan-architecture`'s tools. `validate [--json]` checks an [architecture](#deciding-the-architecture-before-the-plan) against `architecture.v1` and its cross-references, and says whether the Markdown beside it is up to date. `render` writes that Markdown. `architecture schema` prints the schema. Exits 1 on any issue. |
| `interview start --dir <interview-dir> [--port <n>] [--no-open]` | Serves the [interview page](#running-an-interview-in-the-browser) for one interview in the background and prints its URL — the token is in it. |
| `interview wait --dir <interview-dir> --round <n> [--timeout <s>]` | The agent's side: blocks until the person submits round `<n>` and prints the answers file's path. Exits 124 after `--timeout` (default 3600 s), 1 when no server is up. |
| `interview status\|stop --dir <interview-dir>` | The server and every round with whether it is answered, as JSON; and stopping the server. |
| `doctor <workflow.json> [--repo <dir>] [--resume <run-id>] [--codegen]` | Preflights every check a run depends on and exits non-zero if a run cannot start. `--resume` asks the question for `run --resume <run-id>`: that run's own lanes are holding its phase branches on purpose, and are not leftovers to clear. `--codegen` also runs each codegen step twice in the checkout to flag output that is not deterministic or is stale at `HEAD`, then puts the generated files back. |
| `simulate <workflow.json>` | Projects the schedule without running it — wall clock, critical path, pool contention. Spawns no agent. |
| `run <workflow.json> [--repo <dir>]` | Starts the workflow as a **background job** and returns once it is under way. The run does not need the terminal: close it and the run carries on. `--foreground` hosts it in this process instead and exits when it ends, for CI. |
| `run --resume <run-id>` | Picks a paused, interrupted or failed run back up, as a background job. Done phases stay done; every other phase — a failed run's failed and blocked phases included — is attempted again. Only `done` and `cancelled` runs are refused. It runs under the run's own `--permission`, `--system-one`, `--on-failure`, `--retries`, `--retry-after`, `--no-coordinator`, `--host` and `--harness-profile`, kept in `runs/<id>/policy.json` — the UI's Resume too; a flag given on the command line overrides the stored one. |
| `status [run-id] [--json]` | Every run in the project and what it is doing — or one run, phase by phase. A run whose job died without ending it shows as `interrupted`. |
| `logs <run-id> [-f] [-n <lines>]` | The run's job log: what `run` used to print to the terminal, plus its daemon's records. `-f` follows it until the job exits. |
| `logs --failures <gate-log>` | The first failing test in a gate's log and the first line saying what went wrong, with line numbers — for the log a red base, wave or merge gate names. Printed locally only. |
| `pause <run-id> [--wait] [--reason <why>]` | Nothing new starts; each running phase finishes the step it is in, then the job exits. The run is `paused`, its lanes intact, and `run --resume` continues it. |
| `stop <run-id> [--wait] [--reason <why>]` | Kills every live agent turn and gate now. The run is `cancelled` and cannot be resumed. |
| `node <context\|redirect\|pause\|resume\|abort\|retry\|fresh\|answer> <run-id> <phase> [text]` | Steers one phase of a live run, as the run view's buttons do, and prints what the run did with it (`sent`, `queued`, `held`, `delivered`, or `ignored`, which exits 1). `fresh` drops the phase's agent session so its next turn starts cold. A run whose last runnable phase was aborted stays up for its `retry`. Every `node` verb takes `--reason <why>`, journalled with it. |
| `node interrupt <run-id> <phase>` | Stops the phase's turn **now** without failing it. It is held — lane, branch, commits and uncommitted work kept — until `resume`, `reassign` or `step` lets it go, and the step it was cut in runs again then. |
| `node reassign <run-id> <phase> --crew <member> \| --harness <h> --model <m> [--after-turn]` | Hands the phase to someone else and lets it carry on **at the same pipeline step**: interrupt, amend and resume in one. `--after-turn` lets the live turn finish first. The same member on the same harness keeps its session; anyone else starts fresh with a handoff (the last report, the work in the lane, the red gate). |
| `node step <run-id> <phase> <state>` | Moves the phase's pipeline to `<state>` by hand — for work finished in the lane by someone else. Never a final state: the gates still decide. |
| `switch-harness <run-id> --from <h> --to <h> --model <m> [--after-turn]` | Moves a live run off a harness — an account out of credits — without pausing it: phases in flight are reassigned at their step, phases yet to start run on `<to>`, and the conflict fixer moves too. `defaults.harness_fallbacks` does this by itself on a quota refusal. |
| `fixer interrupt\|reassign <run-id> [--harness <h> --model <m>]` | Ends the conflict fixer's running round as a round spent (what it left stays), or hands later rounds to another agent. |
| `workflow <run-id>` | Prints the run's workflow as it stands now, every amendment applied. |
| `amend <run-id> <workflow.json> [--reason <why>]` | Applies an edited workflow to a live run (§9's amend: refused while a phase it would move is running). A held phase, or one waiting on a question, may change its harness, model or crew member. |
| `land <run-id> [--close] [--ready]` | How a finished run lands: merge the plan PR, with a merge commit, and no other. Lists every review PR with its state and marks the ones whose work is already in the base (merging them would change nothing); `--close` closes those with a comment. Names a draft plan PR; `--ready` marks it ready for review. |
| `propagate <run-id> <phase> [--dry-run] [--no-push]` | Carries a fix made on a phase branch into every `integ-*` and `wave-*` branch that contains the phase, keeping the wave chain, and pushes them. Works on a live run: its job makes the merges, holding the integration worktree's queue. Stops at a conflict, leaving that branch as it was. |
| `sync-base <run-id> [--dry-run] [--no-push]` | Brings a `base_branch` that moved on into `plan/<id>/base` and every wave, keeping the chain. On a live run a wave's conflict goes to the run's conflict fixer; otherwise, and for the plan branch's own merge, a conflict stops it. |
| `exec <run-id> <lane\|integration> -- <cmd>` | Runs a command in a lane or the integration worktree **with that worktree's environment** — its database, compose project and ports — and exits with its code. In `integration` it holds the worktree, so no merge or retry checks a branch out under it; `--priority` queues it behind the current holder only, ahead of every phase waiting. |
| `gate-cache invalidate <run-id> <gate-id> [--tree <hash> \| --all] [--databases]` | Forgets a gate's cached result on the tree it last failed on — or on one named tree, or with `--all` on every tree — so its next run runs the command instead of replaying a verdict whose cause was outside the lane's tracked files. `--databases` also makes the gate's next run in the integration worktree its `fresh_cmd`. The operator's and the run coordinator's. |
| `ui [--repo <dir>] [--host <host>] [--port <n>]` | Serves the browser UI for every run in the project and prints the URL to open. Runs are not hosted here — close it whenever you like. A run started from its editor is launched as a background job. `serve` is the same command. It records the release it loaded in `.vinta-ai-maestro/ui/<pid>.json`, says once when the package under it is upgraded, and `run` and `status` warn about a live `ui` serving another release — restart it to pick up the new code. |
| `purge [run-id] [--repo <dir>] [--yes] [--dry-run] [--lanes] [--branches] [--force]` | Deletes run state under `.vinta-ai-maestro/runs/`; `--lanes` also removes lane worktrees and tears down their databases, service slices and compose stacks from each lane's summary. A run whose job is still running is kept; one that could still be resumed (paused, failed, interrupted) is kept unless named or `--force`. It also drops the `refs/vinta-ai-maestro/wip/*` rescues recycled lanes left for the purged runs' phases that have since landed, and keeps every other rescue. |
| `with <resource> -- <cmd>` | Inside an agent turn, waits for a semaphore resource, runs the command, and releases it. The live run supplies its daemon connection through the lane environment. |
| `status <run-id>` | The run's state and every phase's, including a phase queued behind the integration worktree (and who holds it) — which otherwise reads `running` with nothing running. |
| `gate <gate-id> [--no-cache]` | Inside an agent turn, asks the daemon to run one of the plan's declared gates against this turn's lane. The daemon holds the gate's resources and caches the result; the CLI exits with the gate's exit code. `--no-cache` runs it past a cached result and keeps the new one, for a cause git does not track (an ignored file, a tool cache). |
| `codegen [<step-id>] [--no-cache]` | Inside an agent turn, asks the daemon to run the plan's [codegen steps](#codegen-steps--generated-files-nobody-merges) — or one, with the steps it comes after — against this turn's lane, under their resources. Leaves what they write in the working tree for the agent to commit, and exits with the first failing step's exit code. |

`judge calibrate --system-one <config.json> (--run <run-id> | --commands <file>)` replays commands against the permission judge's question and threshold without running them — see [System One classifiers](#system-one-classifiers).

There are also `judge-hook` and `guard-hook`, which are internal: they are the hooks `--permission judged` and [the gate guard](#the-gate-guard) install, and claude-code runs them, not you.

`--port` defaults to `0`, an OS-assigned port printed with the URL. `--host` defaults to `127.0.0.1` — see [The URL is the credential](#the-url-is-the-credential). `vinta-ai-maestro <command> --help` prints the command's own options.

### After the run

- **Land it with one PR.** Merge the plan PR (the final wave branch into your
  base branch) with a merge commit, and nothing else; every phase and
  integration PR says it is a review unit. `vinta-ai-maestro land <run-id>`
  shows the state of all of them, and `--close` closes the ones whose work has
  landed. A draft plan PR is flagged; `--ready` marks it ready to merge.
- **A fix after the run** goes on the phase branch, so its PR is right; then
  `vinta-ai-maestro propagate <run-id> <phase>` carries it into the
  integration and wave branches, the plan PR's included. It works while the
  run is still going, too: the run's job makes the merges between its own.
- **A `done` run stops its compose stacks**, keeping their volumes, and prints
  how to remove the lanes and volumes when you are done with them. `status`
  and `doctor` list what finished runs still have running or on disk.
- **Crew substitution** is capped by `defaults.substitution` (default
  `up_one_tier`): a warm session never moves a phase up a tier, and `status`,
  the run view and the post-mortem show every phase that ran above its plan.
- **A busy crew member is replaced, not borrowed** (`defaults.max_spare_crew`,
  default 2): a phase whose member is busy gets a spare in that member's image,
  with a worktree of its own, rather than a member another pending phase is
  planned for. `0` keeps the roster to the plan's.
- **A phase the review keeps rejecting moves up a tier**
  (`defaults.escalate_after_rejections`, default 3): after that many reviews
  that did not approve it on one desk, the scheduler amends the run to the
  cheapest member of the next tier up, journalled with the reason. `0` turns
  it off.
- **Read what was decided without you.** Every question a `--retry-after`
  timer or the coordinator answered — failure retries, review budgets stopped,
  agents' design questions given their recommended option — and everything the
  coordinator did on its own is listed in `status <run-id>` (*Decided without
  you*), the run view's panel of that name, the plan PR's *Decided without a
  person* section and the post-mortem's `unattended_decisions`. So is every
  merge resolution that kept lines a phase had deleted (a fixer keeping "both
  sides", or the union driver): the path, the phase and a line count. Review
  it before merging: each line is a choice nobody made.
- **One PR per run** with `defaults.pull_requests: plan`: the plan PR alone,
  instead of a PR per phase and per integration branch (`phase`, the default).

### The run coordinator

Every run has a coordinator: one agent that watches it, fixes what is wrong
around its agents, and tunes how it executes — and the one you talk to in the
run view. It does not orchestrate.

It is **woken** when a phase fails, an attempt errors, maestro logs an error
about itself, a phase waits 20 minutes for the integration worktree, or a phase
or gate crosses its cost threshold (an hour running; half an hour of uncached
gate time). A burst is one wake, wakes are at least two minutes apart, and a
run wakes it at most 24 times. `--no-coordinator` turns the wakes off.

It **acts** with the commands above — `node` (interrupt and reassign
included), `switch-harness`, `fixer`, `workflow`/`amend`, `gate-cache`,
`exec`, `pause` — through the run's API, with a token of its own, so
everything it does is recorded as its own. **Every act carries a reason**, and
the run refuses one from the coordinator without it (`reason_required`): its
unattended decisions can be listed, each with why. Its limits are enforced by
the run, not by its prompt:

- it may change *how* the run executes (models, harnesses and crew, fix
  budgets, gate timeouts, resources, the project environment, a gate flag the
  gate's `tuning.allowed_flags` lists) and move phases between agents;
- it may never weaken a check — drop a gate or chore, rewrite a gate command,
  edit a judge gate, change `hooks`, lower `wave_gates` — whatever authority
  it has;
- it answers the questions `--retry-after` could answer and its own holds,
  never one you are holding;
- it may pause the run; it may not stop it, change *what* the plan builds,
  answer a deferred start or a plan's human gate, or `node step` a pipeline —
  unless you started the run with **`--coordinator-authority full`**, which
  lets it do those (phases, dependency edges, briefs, touch lists and
  deferrals; never a pipeline, chores or the base branch).

### A run is a background job

`run` hands the run to a detached copy of itself — the run's *job* — and returns as soon as the job says the run has started. The job is the run's only host: it holds the scheduler, the agents, and a loopback API the agents call back into (`with`, `gate`). It writes `.vinta-ai-maestro/runs/<run-id>/job.json` — its pid, that API's address and its token — and every other command finds the run through that file. It serves no UI.

`ui` is the browser's way in. It reads every run's history from the journal, and for a run whose job is alive it forwards that run's requests and socket to the job, so the live graph, steering, answering a question and taking over a terminal all work as if the two were one process. Close `ui` and the runs carry on; open it tomorrow and it shows them where they got to.

A run ends one of four ways, and the journal says which: it settles (`done`, final, or `failed`, resumable — the failed phases and those they blocked are attempted again), it is paused (`paused`, resumable), it is stopped (`cancelled`, final), or its job is killed by a signal (`failed`, resumable — exactly what closing the terminal used to do). `status` shows a run whose job vanished without writing any of those — a reboot, a `kill -9` — as `interrupted`, and `run --resume` picks it up.

The daemon-facing commands use three exit codes, so a script can tell the cases
apart: `0` success, `1` the command ran and the answer was no, `2` the command
line was wrong. `with` and `gate` pass through the exit code of the thing they
ran.

### Leasing heavy inner-loop commands

The scheduler acquires a gate's `requires` resources itself. Agents also run
tests and other heavy commands before that outer gate, so their prompts expose
the workflow's semaphore resources and tell them to use the same pools:

```console
$ vinta-ai-maestro with test-suite -- pnpm test
```

The command waits until the daemon grants the resource. While it runs, the CLI
renews a short lease; on exit it releases in a `finally`. If the CLI disappears,
the renewal stops and the daemon expires the lease, so a wedged turn cannot
starve the rest of the run. The worktree lane itself is not leasable through
this verb: the current phase already holds it, and asking for it again would
deadlock against itself.

The verb resolves from inside every lane however maestro was installed. The
daemon writes a launcher for itself into `.vinta-ai-maestro/bin/` on every run
start — the Node it runs under, its flags, its own entry file — and puts that
directory first on the agents' `PATH`. A maestro reached through
`node_modules/.bin` or `npx` is therefore the same `vinta-ai-maestro` the agent's
shell finds.

### Running the outer gate

The gates themselves are not commands an agent should type. A phase's
implementer, each fixer round and the review loop are all told to run the outer
gate, and before this verb every one of those was a bare shell line: invisible
to the gate cache, and inside the resource pool only if the agent remembered to
wrap it. The authoritative `gate` node then ran the same suite a fifth time.

So agents ask for a gate by id instead:

```console
$ vinta-ai-maestro gate unit
```

The daemon resolves the id to the gate's declared `cmd`, runs it in the asking
phase's lane with that lane's environment, and exits with the gate's own code.
Three things follow from the daemon being the one that runs it:

- **The result is cached**, on the same `(gate id, lane tree hash)` key the
  `gate` node reads — so the review loop's run of a gate the implementer
  already ran against an unchanged tree is a lookup, and so is the `verify`
  node's afterwards.
- **The lease cannot be forgotten**, because the daemon takes the gate's
  `requires` around the run rather than trusting the agent to.
- **The command cannot be improvised**, because an id resolves to the plan's
  own command. "I ran the unit gate" in a report means the command the gate
  node will run.

A gate is recorded whoever asked for it: a `gate_result` event and a `gate_run`
entry in the phase transcript, attributed to `gate`.

**Caching depends on your gates not writing into the lane.** The tree hash
covers untracked but non-ignored files, so a gate that leaves `coverage/`,
`.pytest_cache/` or a build directory behind changes the key it was just looked
up under. Where that output varies run to run — a timestamp, a duration, a run
id — the gate invalidates itself every time and nothing is ever cached. Add
those paths to `.gitignore`: ignored files are deliberately outside the key,
and that is the whole fix.

### The gate guard

The prompts ask for `vinta-ai-maestro gate <id>`; on claude-code the guard
makes it stick. Every agent a run starts gets a `PreToolUse` hook, in every
`--permission` mode, that refuses two kinds of Bash line before they run:

- **A gate's full command, typed by hand.** The agent is told the `gate` line
  to use instead.
- **A command matching a pool's `match` pattern without the pool's lease.**
  The agent is told to run it under `vinta-ai-maestro with <pool> --`.

```jsonc
"resources": {
  "test-suite": { "capacity": 1, "kind": "semaphore", "match": ["pytest*", "uv run pytest*"] }
}
```

A pool is the run's own unless it says `"scope": "host"`. A host-scoped pool is
shared by every maestro run on the machine that declares one of the same name —
two runs on one laptop take turns at the full suite instead of running two at
once — through lock files under `~/.vinta-ai-maestro/host-leases/` holding a pid
and a run id (`VINTA_AI_MAESTRO_HOST_LEASES` moves them). A slot whose run died
is taken over. Each run counts against its own `capacity`.

A gate's *scoped* form is not refused as a gate: `pytest app/a.py` is also what
an agent running one test file in its inner loop types, which is the work. It
owes the pool's lease, and the `match` rule asks for exactly that.

The hook is installed through the per-lane settings file the adapter passes
with `--settings` for that one spawn. It never touches the repository's
`.claude/settings.json`, so your own sessions and `implement-plan` are not
affected. It asks the run's daemon, which matches against the gate commands as
they stand now (a retuned gate is matched on its new command), and journals each
refusal as `bare_gate_blocked`. It fails open: no daemon, no answer, unreadable
input, and the call goes ahead as if there were no hook. It never answers
"allow", so it cannot skip a permission prompt your mode asks for.

It compares command lines. `bash -c "…"`, a script that runs the suite, or the
same tool spelled differently are not seen. It is a guardrail against habit, not
a sandbox.

codex has no per-call hook and opencode's is not wired, so on those harnesses a
matching command is only recorded after it ran, as `bare_gate_detected`. `doctor`
says which you are getting, per harness, as `gate-guard:<harness>`.

## Project configuration — `.vinta-ai-workflows.yaml`

Most of a workflow repeats from plan to plan: the test, lint and typecheck
gates, the pool the suite contends for, the comment-hygiene chore, the `project`
block a lane is provisioned from. Put those in `.vinta-ai-workflows.yaml` at the
repository root, and each plan states only what is different. The file is the
one the bootstrap writes; maestro reads two parts of it.

```yaml
commands:                       # shared with implement-plan
  build: uv run mypy .
  test_unit: uv run pytest
  test_unit_scoped: uv run pytest --testmon {changed_files}

maestro:
  defaults:
    gates: [typecheck, test]    # what every phase runs unless it names its own
  gates:
    test:                       # maestro's own line; implement-plan keeps commands.test_unit
      cmd: uv run pytest --reuse-db -n auto
      requires: [test-suite]
  resources:
    test-suite: { capacity: 1, kind: semaphore, match: ['pytest*', 'uv run pytest*'] }
  chores:
    deslop: { skill: deslop-comments, prompt_ref: ai-plans/CHORES.md#deslop }
  project:
    migrate_cmd: uv run python manage.py migrate
```

A plan over that file can be this small. Every node runs `typecheck` and `test`
with the project's commands:

```jsonc
{
  "schema_version": 1,
  "id": "widget-tags",
  "defaults": { "model": "claude-sonnet-5" },
  "resources": { "lane": { "capacity": 2, "kind": "worktree" } },
  "nodes": [ /* … */ ]
}
```

**The layers, lowest first**, each overriding the one before:

1. `commands.*`: the lines `implement-plan` runs.
2. `maestro.*`: what maestro does differently, or what every plan would repeat.
3. The plan's `.workflow.json`.
4. The run's own amendments (an operator's edit, the coordinator's). A config
   change never undoes one of these.

**The merge rules are the workflow's own.** Maps keyed by id (`resources`,
`chores`, custom `gates`, `project.databases`, `project.services`) merge per id, and the higher
layer's entry replaces the lower one's whole. Lists replace (`defaults.gates`,
`defaults.chores`, a node's `gates`), so `[]` still opts out. Plain objects
(`defaults`, `project`, `project.commands`) merge field by field. A plan with no
`base_branch` takes `project.default_branch`. `defaults.harness` and
`defaults.pipeline` default to `claude-code` and `standard-phase`.

**`[]` means none, not "the defaults".** A node with `"gates": []` runs no gate
and passes its gate step vacuously; a plan with `"defaults": { "chores": [] }`
runs no chore. To take the project's `maestro.defaults.gates` or
`maestro.defaults.chores`, omit the key. `validate` refuses a phase that resolves
to no gates, and `doctor` warns naming it, unless the plan sets
`defaults.allow_ungated_phases: true` — a plan whose phases genuinely have
nothing to run.

### The files git does not carry — `project.env_files`

A lane is a worktree, and a worktree has only what git tracks. `.env`,
`.env.docker`, a `settings/local.py` — the gitignored files every hook,
`manage.py` call and compose stack in the project reads — reach a lane only if
`project.env_files` names them, and then each lane gets its own *copy* (never a
link: provisioning appends lane-specific lines to them). Declare them once, here,
and every plan inherits them:

```yaml
maestro:
  project:
    env_files: [.env, .env.docker, app/settings/local.py]
```

`doctor` fails a declared file that is missing from the checkout, and warns —
naming them — when a gitignored file has a tracked example (`.env.example`,
`local.py.example`) and nothing declares it. A resume gives each existing lane
the declared files it lacks and leaves the ones it has, so amending the list
reaches lanes that are already there.

### Testing the merged tree — `defaults.wave_gates`

Each phase passes its gates on its own branch. Two phases running in parallel
can each be green and still disagree — one sends a signal without a keyword
argument the other's receiver requires — and only the merged tree shows it.

| Value | Runs the gates in full on the integration worktree |
|---|---|
| `every` (default) | a wave's own gates on every wave, so the next wave builds on a passing tree and a break is named at the wave that introduced it, plus every gate of the plan on the last wave before the plan PR opens — one suite per wave |
| `final` | every gate of the plan on the last wave; a wave's own gates only on a wave whose merge needed a conflict resolution |
| `off` | none of the above |

Under `gate_scope: scoped`, the full form of a narrowed gate still runs on
every wave whatever this says. A red merged tree fails the phase whose merge
built the wave.

A multi-dependency phase's base (`integ-<id>`) is a merged tree as well: its
dependencies' gates run on it in full before the phase starts, cached on the
merged tree so a retry on the same base pays nothing. A red base stops the phase
in its setup, naming the gate and its log.

Each full run can be skipped, in the plan's `defaults` or the project's
`maestro.defaults`:

| Setting | Default | Skips |
|---|---|---|
| `verify_gates: scoped` | `full` | the full suite a phase runs after its review approves; the merged-tree gates are then its first full run |
| `base_gates: off` | `full` | the gates on a multi-dependency phase's merged base |
| `wave_gates: final` / `off` | `every` | the full suite on each wave (see above) |

The run coordinator can make any of these stricter and none of them looser.

### Pausing a phase that is waiting on you

Pause on a phase parked on a question keeps it parked: under `--retry-after`,
no timer answers its question until you do. `status` shows it as "paused by
operator". Any answer releases it.

### Deferred phases — `nodes[].deferred`

A phase the plan says must not start on its own — the flag removal that waits
for a soak — carries `deferred` with the reason. When its dependencies are done
the run asks instead of starting it: `start` runs it now, `stop` fails it with
the reason and blocks what depends on it. Nothing answers that question for
you, whatever `--retry-after` says.

### Gates should run what CI runs

`doctor` reads `.github/workflows/*.yml` and warns about each `run:` command no
gate runs — `manage.py check --deploy`, a `git diff --exit-code` after
regenerating a client — or runs without a flag CI passes. Otherwise every gate
passes and CI fails every PR the run opens. Matching is by tool and subcommand
after wrappers (`uv run`, `npx`, `docker compose run -T svc`, `pnpm x` = `npm
run x`) and is heuristic: `uses:` actions are not read, a script is compared
by its name, and a CI-only step such as a deploy may rightly stay out of the
gates. It is always a warning.

Checks like these usually belong to the project, not to one plan. Declare them
once as **custom gates** under `maestro.gates`, keyed by an id of your own, and
name them in `maestro.defaults.gates`:

```yaml
maestro:
  defaults:
    gates: [typecheck, lint, test, django-check, api-client-fresh]
  gates:
    django-check:
      cmd: uv run python manage.py check --fail-level WARNING
    api-client-fresh:
      cmd: make api_client && git diff --exit-code -- frontend/src/api
      timeout_s: 600
```

A custom gate takes the fields a gate type does (`cmd`, `scoped_cmd`,
`requires`, `timeout_s`, `tuning`) and must carry its own `cmd`: only the four
types inherit one from `commands.*`. Every plan has it under its id, with its
own verdict, cache entry and line in `status` — rather than chained onto
`typecheck` as one verdict for four checks. A plan entry of the same id
replaces it whole. The id is lowercase kebab-case, and `codegen` is reserved
(it names the plan's codegen steps); `validate` refuses either.

### Compose commands need `-T`

A gate runs with no terminal. A command that goes through `docker compose run`
or `exec` without `-T` fails with "the input device is not a TTY" before the
command inside the container starts; `doctor` warns about every such line in
the gates and the `project` block. A compose-delivered database's service in
`compose.publish` also gives the lane `<connection_url_var>_HOST`: the same
connection string on the published host port, for anything that must run on
the host.

### Git hooks — `project.hooks`

`run` (the default) runs the repository's hooks on commits made in a lane;
`skip` points the lane at an empty `core.hooksPath`. The integration worktree
follows the same setting: the merge commits maestro makes there — a resolved
conflict, a wave — run the hooks under `run` and skip them under `skip`. When a
hook refuses one of those commits (typically because it imports a file that is
not in `env_files`), the worktree is **not** left mid-merge. The resolution is
kept under `refs/vinta-ai-maestro/resolutions/<node>`, the merge is abandoned,
and the phase whose merge it is asks: *commit* (hooks again, once you have fixed
what they wanted), *commit --no-verify* (the resolution already passed the
phases' gates), or *abort merge*. Under `--retry-after`, nobody there means
*abort*. The retry reuses the kept resolution.

A merge maestro started that a pause, a stop or a kill caught half-way is not
left for you either. On the next attempt, on `run --resume`, and when a stop
outlives its deadline, maestro keeps what that merge had under
`refs/vinta-ai-maestro/abandoned/<branch>`, aborts it and does it again. A merge
it did not start (yours, or a rebase) is never touched: the phase that needs
the worktree stops and names it.

### Gate types

A gate with a `type` (`test`, `lint`, `typecheck` or `e2e`) takes any field it
does not set from the project: first `maestro.gates.<type>`, then the
`commands.*` line for that type (`test_unit`, `lint`, `build`, `e2e`). Each type
the project has a command for is also available under the type's own name, which
is why the nodes above can say `typecheck` and `test` with no `gates` table.

```jsonc
"gates": {
  "test":   { "type": "test", "timeout_s": 3600 },  // the project's command, a longer timeout
  "smoke":  { "cmd": "./scripts/smoke.sh" }         // untyped: entirely the plan's
}
```

A typed gate merges field by field. An untyped entry replaces whatever the
project had under that id.

### Scoped and full gates

A gate may carry two commands. `cmd` is the full check. `scoped_cmd` is the
same check narrowed to what the phase changed, with `{changed_files}` (the
files the lane changed against the phase's base, uncommitted work included,
deletions excluded) or `{touches}` (the node's Touch List) in it:

```jsonc
"unit": { "cmd": "pnpm vitest run", "scoped_cmd": "pnpm vitest related {changed_files} --run" }
```

Under `defaults.gate_scope: scoped`, the default, a phase's gates run `scoped_cmd`
**until its review approves**: the gate step, the implementer, every fixer round
and the review loop. Once the review approves, `verify` runs every gate's full
`cmd` on the phase branch, so the PR never carries a suite only a scoped run
looked at. A red full run goes back to a fixer — told it failed in full and to
check with `vinta-ai-maestro gate <id> --full` — and through the review again.
That can cost review rounds; a failing suite in a PR costs more. The full `cmd`
also runs on every merged tree in the integration worktree: each wave, and each
multi-dependency base. A red full run there is a regression *between* phases. It
fails the merge and names the gate. `gate_scope: full` runs `cmd` everywhere. A gate with no `scoped_cmd`, or a
placeholder with nothing to substitute, runs `cmd`.

A scoped form that narrows by a cache (`pytest --testmon` and `.testmondata`)
runs everything, slowly, in a lane with no cache. List the cache in
`scope_cache` and give the gate a `cold_cmd` (default `cmd`): a lane without the
file runs that instead, and `gate_started` records which form ran and why.
`project.lane_seed` copies such caches into a lane from the lane its first
dependency ran in, the integration worktree or the main checkout:

```jsonc
"test": {
  "cmd": "make test",
  "scoped_cmd": "make test_changed",
  "cold_cmd": "make test",
  "scope_cache": ["apps/api/.testmondata"]
}
// project: { "lane_seed": ["apps/api/.testmondata"], … }
```

The command must accept any path it is given. A source file with no tests of its
own is a normal member of `{changed_files}`. `vitest related` and
`jest --findRelatedTests` are built for this; `pytest` needs a plugin such as
`pytest-testmon`, or a wrapper. A `commands.test_unit_scoped` line is inherited
only when it has a placeholder. A fixed `pnpm test:patient` is a line for an
agent to interpret, and the daemon has no agent to do that.

### Normalizing a clean merge

Git can merge two phases' additions to one file without a conflict and still
leave code that does not build. `post_merge` runs a command on the files both
sides of a clean merge changed, before the merged tree's gates; what it changes
is committed on top of the merge:

```jsonc
"post_merge": { "cmd": "python -m py_compile {files} && ruff check --fix --select I,F811,F401 {files} && ruff format {files}" }
```

### Fresh state in the integration worktree

The integration worktree merges one tree after another, and its gates share
its test databases. A gate that reuses its database (`pytest --reuse-db`) then
sees migrations from whichever tree ran before. Give it `fresh_cmd`, the same
check from fresh state:

```jsonc
"test": {
  "cmd": "pytest --reuse-db -n auto",
  "fresh_cmd": "pytest --create-db -n auto",
  "fresh_when": ["apps/*/migrations/*.py"]
}
```

`fresh_cmd` runs instead of `cmd` in the integration worktree when the tree
there moved anywhere but forward since the gate last ran, on the gate's first
run there in a process, after a run that was killed (a timeout), after a red
run whose output reads as a stale schema, and after a conflict fixer reports
`ENVIRONMENT_STALE`. With `fresh_when`, it also runs when a file those globs
matched at the gate's last run there is gone or different — a phase that
rewrote or renamed its own migration moves the tree forward and still leaves
the reused database recording the old one. Each one is journalled as
`integration_fresh_state`. `maestro.gates.test.fresh_cmd` and `fresh_when` in
`.vinta-ai-workflows.yaml` set them for every `test`-typed gate, and
`gate-cache invalidate <run> <gate> --databases` asks for fresh state once.

A gate with no `fresh_cmd` cannot be rerun from fresh state. When its red
output in the integration worktree reads as a stale schema, the error says so
instead of calling it a regression between the phases.

### Lane databases on a Postgres you already run

A `delivery: external` Postgres database is forked on the server `server_url`
names: one `<name>_wt_template`, built once, then a `createdb -T` clone per lane
and a `dropdb` + `createdb -T` reset when a lane is recycled. Those are the
host's own `createdb` and `dropdb`, given `-h`, `-p` and `-U` from `server_url`.
The password is never put on a command line — `PGPASSWORD` or `~/.pgpass` has to
supply it.

When the server is a container whose password the host cannot supply, point the
commands at the container instead:

```yaml
maestro:
  project:
    databases:
      dev:
        engine: postgres
        delivery: external
        name: app
        server_url: postgres://app@localhost:5432
        connection_url_var: DATABASE_URL
        createdb_cmd: docker compose exec -T db createdb
        dropdb_cmd: docker compose exec -T db dropdb
```

`createdb_cmd` and `dropdb_cmd` replace only the binary name, in the template
setup, the per-lane clone and the reset alike; the `-h`/`-p`/`-U` flags still
follow, and are valid inside the container. Both default to `createdb` /
`dropdb`. Each is a trusted command prefix, unquoted, like `migrate_cmd` — it is
written by the project, not by the plan. The official `postgres` image trusts
connections made from *inside* the container, so no password is needed there.

These commands cannot hang a run. Each runs with stdin closed, in its own
process group (so there is no terminal for a client to prompt on) and with a
two-minute timeout that ends the whole process tree; a timeout or a non-zero
exit fails the run at once with the command's own stderr. `doctor` runs the
effective `dropdb_cmd --if-exists` against a name that cannot exist
(`<name>_wt_doctor_probe`) and reports a `FAIL` when it fails or does not return
within 15 seconds — usually because no password is available. It probes only a
server that answers; a dead port is reported by the server check.

## The plan branch — changing a run while it runs

Every run works on its own branch, `plan/<workflow-id>/base`, cut from
`base_branch` when the run starts. Dependency-free phases branch from it, lanes
are reset to it, and the wave spine starts from it. Pull requests still target
`base_branch`. If the branch already exists and contains `base_branch`, it is
used as is, so a config change can be committed there before the run starts.
If it is only behind, it is moved forward. If it has diverged, the run refuses
to start.

**Commit to the plan branch to change the run.** The run checks the branch every
few seconds. When new commits touch `.vinta-ai-workflows.yaml` or the plan's own
`.workflow.json`, both are read *at the new commit*, resolved exactly as at
start, and applied to the live run as an amendment authored `config`. The
journal's `workflow_amended` row names the commit.

```console
$ git switch plan/widget-tags/base        # or a worktree of it
$ $EDITOR .vinta-ai-workflows.yaml        # e.g. add --reuse-db to maestro.gates.test.cmd
$ git commit -am "maestro: reuse the test db" && git switch -
```

What a config change may not do:

- **Undo a change made in this run.** A gate, node, chore or pool that an
  operator or the run coordinator amended keeps the run's value.
- **Rewrite a phase that has started.** Its definition stays as it was. A gate
  *command* change reaches every phase at its next gate run, including phases
  already done.
- **Retarget the plan.** `base_branch` is fixed for the run.

A change the amend rules refuse because a node is in flight is retried on the
next check. Anything else that is refused, such as a file that does not parse
or a workflow that does not validate, is journalled as a `config_reload` row and
passed over.

Only commits count. An uncommitted edit in your checkout reaches no run, and an
edit committed on `main` reaches no run already going. A run *starts* from the
checkout's file, and `run` warns when that file differs from what is committed
on the plan branch, because the next config commit would replace those edits.
The commits ship with the plan: each later wave merges the plan branch in, so
the plan PR carries them to `base_branch` for review with everything else.

**When `base_branch` moves on mid-run**, don't merge it into the plan branch by
hand: `vinta-ai-maestro sync-base <run-id>` merges it into the plan branch and
then into every wave in order, so each wave keeps the one below in its history.
On a live run the merges happen inside the run, between its own, and a wave
that conflicts with the new base goes to the run's conflict fixer. `--dry-run`
lists the merges first.

## Codegen steps — generated files nobody merges

A gate judges the tree and a chore is an agent changing it. A codegen step is
the third thing a phase runs: a deterministic command that writes the files it
declares, committed as it comes out, with no agent turn and no fix round.

```jsonc
"codegen": {
  "schema": {
    "cmd": "uv run python manage.py spectacular --file schema.yml",
    "inputs": ["**/serializers.py", "**/views.py"],   // skipped when these did not change
    "outputs": ["schema.yml"]
  },
  "client": {
    "cmd": "pnpm --dir web generate-client",
    "inputs": ["schema.yml"],
    "outputs": ["web/src/api-client/**"],
    "after": ["schema"]                                 // the schema first
  },
  "format": {
    "cmd": "uv run ruff format {changed_files}",       // only what the phase changed
    "outputs": ["**/*.py"],
    "format": true
  }
}
```

They run after every implement and fix turn, before the gates, and what they
change among their outputs is committed in the lane. In the integration
worktree they run after every merge: a conflict in a generated file is settled
by taking either side and regenerating it, so it never reaches the conflict
fixer, and a merge is regenerated before it is committed, so a hook that would
rewrite the same files finds nothing to change. A failing step is a red gate.
Agents are told which files are generated and never to edit them by hand, and
regenerate them mid-turn with `vinta-ai-maestro codegen`. Run
`vinta-ai-maestro doctor <workflow.json> --codegen` once to check each step
writes the same output twice; a step that does not would conflict in every
merge.

A project with no steps still gets past a hook that rewrites files: when a
commit fails having left modified files, they are staged and the commit is
tried once more before you are asked.

### Append-only files — `append_only`

```jsonc
"append_only": ["app/containers.py", "app/urls.py", "app/notifications/kinds.py"]
```

Files every phase only adds entries to — a DI container, URL routes, a registry,
a beat schedule. Merges in the integration worktree use git's `union` driver for
them, so two phases each adding a line is not a conflict. The merged tree is
then gated as any other, which is what catches a union that reads wrong.

A union keeps every line either side has — including one a phase deleted on
purpose, which no gate notices because unused code breaks nothing. After every
merge (a fixer's resolution as well) the integrator checks for lines one side
deleted that the result kept, and lists them with *Decided without you* and in
the post-mortem's `wave_conflicts` (`reverted_deletions`). It flags; it does
not block the merge.

Both are usually project facts: put them under `maestro.codegen` and
`maestro.append_only` in `.vinta-ai-workflows.yaml` and every plan takes them.

## Chores — the other thing a phase runs

A gate judges a phase. A chore *changes* it: rewrite the comments this phase
wrote, add the changelog entry, extract the strings that need translating. It is
an agent turn rather than a shell command, and it runs on the implementer's own
session, so the agent that wrote the diff is the one asked to act on it — it
still holds the brief and its reasons for every line.

Declare them per workflow and pick them per phase:

```jsonc
"defaults": { "chores": ["review", "deslop"] }, // what every phase runs
"chores": {
  "review": {
    "skill": "thermo-nuclear-review-loop",
    "when": "review",                        // the phase's code review
    "prompt": "Run the thermo-nuclear-review-loop skill over this phase's diff until its reviewer approves it."
  },
  "deslop": {
    "prompt_ref": "ai-plans/PLAN.md#deslop", // or `prompt`, inline
    "skill": "deslop-comments",              // named in the prompt, not a CLI flag
    "session": "main"                        // the implementer's, by default
  }
},
"nodes": [
  { "id": "p1" },                            // runs defaults.chores
  { "id": "p2", "chores": ["deslop", "changelog"] },
  { "id": "p3", "chores": [] }               // opts out
]
```

A node's list **replaces** the run-wide default rather than adding to it, which
is what makes `[]` an opt-out.

A chore's `when` says where in the phase it runs. `after_review`, the default,
runs it in the `polish` state, once the review approved and before the gates run
again in `verify`. That position is the design: a chore edits the tree, so
running it after the last gate would merge a diff the gates never saw, and
running it before the review would have the review rewrite what it just did.
Here it runs on the diff that actually merges, and the gates behind it check
what it did — which also means the gate cache misses, correctly, when the tree
changed. `review` and `after_pr` are below.

A chore that fails is journalled and the phase goes on; a chore is
polish, and losing an implemented phase to one that timed out is the worse
trade. Set `on_failure: "fail"` on a chore the phase is not correct without. A
chore the harness had no capacity for is skipped for the same reason, rather
than re-driving a finished phase to fit the turn in. Neither applies to a
review chore: see below.

Each turn lands in the phase transcript attributed to `chore` and its id, beside
a `chore_result` event saying whether it ran, failed or was skipped.

### Chores about the PR — `when: "after_pr"`

Some work is about the pull request rather than the diff: posting a review
canvas, or leaving a summary comment. Give such a chore `"when": "after_pr"` and
`standard-phase` runs it in `integrate`, after `open_pr`. The turn is told the
PR's URL and number, and is told not to edit the tree: by then the phase is
merged and pushed. If no PR opened (no `gh`, or `gh` failed), the chore is
skipped. It cannot be `on_failure: "fail"`, because the merge cannot be undone.

The [PR Review Canvas](https://github.com/vintasoftware/pr-review-canvas)
integration is the motivating case. Once `pr-review install-skill` has run in
the project, this chore posts a topic-grouped review canvas on every phase PR:

```jsonc
"defaults": { "chores": ["review", "deslop", "review-canvas"] },
"chores": {
  "review-canvas": {
    "skill": "pr-review-canvas",
    "when": "after_pr",
    "prompt": "Run `/pr-review-canvas` with this phase's PR number. Report the review URL and the comment link."
  }
}
```

The node view's **Processes** panel lists what the phase is running right
now: its agent's shell commands, marked `waiting on it` while the agent waits
for one and `background` otherwise, and its gates. Two are shown, the rest
behind **Show all**. **Stop** (two clicks) ends a process and everything
under it; a gate stopped this way fails like a cancelled one. The gates and
their logs follow in the same panel. The list needs a live run, and a harness
whose CLI is one process per session: claude-code and codex, not opencode.

The node view links the phase's PR on its **Changes** card, or says why none
opened.

## The review — `when: "review"`

A phase's code review is a chore too ([SPEC §16](SPEC.md#16-the-review-loop)). A chore
with `"when": "review"` runs in the `review` state, once the phase's gates are
green, on the implementer's own session. `plan-feature` gives every plan one,
running the `thermo-nuclear-review-loop` skill:

- **The implementer runs the loop.** It spawns one reviewer sub-agent at the
  harness's most capable tier and keeps it for the whole turn, so a pass costs a
  message to a reviewer that still remembers the last one. The reviewer reads,
  runs commands and never edits.
- **Findings are leads, not orders.** The implementer checks each against the
  code, fixes the ones that hold up, answers the rest with counter-evidence, runs
  the gates through `vinta-ai-maestro gate`, commits the round, and sends the
  reviewer the next pass. A finding that needs your decision — an unreachable
  scenario, a defensive check, a requirements ambiguity, a destructive operation
  — comes to you as an agent question in the node view.
- **It ends on `VERDICT: pass` or `VERDICT: fail`.** Only the reviewer's explicit
  approval is a pass; a turn that states no verdict, or breaks, reads as a fail.
  By default it has no pass limit and runs until the reviewer approves. A node
  with `max_fix_rounds` set stops after that many passes that still had
  blockers, and reports instead of pausing on its own.
- **An unapproved review asks you** whether to continue the review for another
  round of the same budget or stop the phase. Under `--retry-after`, nobody
  answering takes `stop`, as an exhausted fix budget does.

Once the review passes, the `after_review` chores run (`deslop`, in a plan
`plan-feature` writes) and then `verify` runs the gates again on the tree that
merges. A tree the review loop left green and the polish left alone is a cache
hit there. A red `verify` goes back through `fix` and `gate` to the review,
because the fix changed code after the reviewer approved it.

A node with no review chore passes the review state, the way a node with no
gates passes the gate state.

## When an agent stops to ask

An implementer that hits a decision it should not make alone ends its turn with a `NEEDS_INPUT` block. This is the same protocol the shipped skills teach, and the implementer prompt spells it out. A question tool call that was the agent's last act counts too: `AskUserQuestion`, opencode's `question`, Codex's `request_user_input`. Either way the node parks as **Awaiting human**, you get a notification, and the node view shows a card:

- each option is a button, with the agent's description of what it does under it and its recommendation marked;
- the last choice is always **Other**, a text field for an answer no option covers. On a single-choice question it is exclusive: typing in it deselects the option you picked, and picking an option deselects it. On a multi-choice question it is one more box to tick;
- one single-choice question is answered by clicking an option;
- several questions are a wizard: one step each, number keys to pick, then a review step and **Send answers**.

The answer resumes the agent's own session, so it carries on from where it stopped with its context intact. No timer answers it, under `--retry-after` or otherwise: an agent's design choice (a migration, an API shape, what a page shows) waits for you or the run coordinator, which is woken for it and may leave it to you. The questions stay in the transcript, and the journal records only that the node paused and which options were picked (see [SPEC.md §9.1](SPEC.md)).

## Reviewing a plan before it runs

A plan is cheapest to fix before anything has run. The **Plans** section of the UI is a review page for a plan in `ai-plans/` that has not run yet. You can read and comment on all of it, and talk to the agent that wrote it, which revises the plan while you watch.

```bash
npx vinta-ai-maestro review open ai-plans/2026-03-04-bookmark-folders/2026-03-04-bookmark-folders.workflow.json
```

`review open` serves the UI, as `ui` does, and prints a URL that opens on that plan's page. The page has four tabs and a sidebar:

| Tab | What it shows |
|---|---|
| **Graph** | The phase DAG, with wave bands and an artifact label on every edge. Each phase is coloured by its review state: no comments, open comments, comments resolved, or has issues. Below the graph is the selected phase in full: who implements it at which tier and model and whether a review chore reviews it, its pipeline as a strip of steps (implement → gates → review → polish → verify → integrate), what it depends on and unblocks, and its touch list. Its tabs hold the **brief**, the **implementer and fixer prompts**, its **gates** and its **chores** — the review loop's prompt among them. |
| **Plan** | The markdown plan, whole, with an outline. Every section has its own comment button. A section that is a phase's brief links to that phase on the graph. |
| **Gates** | A phase × gate matrix, and each gate's resolved command, scoped command, timeout and the pools it holds. "Resolved" means the project's `.vinta-ai-workflows.yaml` layered under the plan, so these are the commands a run executes. Resource pools and chores are listed too. |
| **Schedule** | `simulate`'s projection drawn as a timeline: which phases run side by side and which chain is the critical path. It uses default durations, so it shows the shape of the schedule, not how long the run will take. |
| **Issues** | Shown only when there are issues. It lists what `validate` reports. |

The prompts are the real ones: the same function a run calls composes them over an empty journal. A run differs in three ways: it uses its lane's path, it names the phase branch, and it adds the dependencies' final reports.

**Comments.** You can comment on the whole plan, a section, a phase, one of a phase's prompts, or a gate. You can also select text in the plan or a prompt and comment on the selection, which quotes it. A comment is saved as a **draft** at once and reaches the agent only when you press **Send to agent**. One send carries every unsent comment, like submitting a code review. Threads take replies and can be resolved or reopened.

**The agent chat.** The agent is the session that ran `plan-feature`, wherever it runs. It sits in a loop:

```bash
vinta-ai-maestro review wait  <workflow.json>          # blocks; prints what you sent as JSON
vinta-ai-maestro review reply <workflow.json> -m "…"   # answers in the chat
vinta-ai-maestro review reply <workflow.json> --comment c3 --resolve -m "…"   # answers on a thread
```

The chat shows the agent's state:

- **listening:** it is blocked in `wait`, so a message is read at once.
- **working:** it picked up your last message and has not answered yet.
- **away:** no agent is listening. The panel prints the exact `review wait` command for any agent to attach.

When the agent edits the plan or the workflow, the page notices and reloads them. **Approve plan** ends the loop: the agent's next `wait` returns `{"kind": "approved"}`. If you write again after approving, the review reopens.

**Where it lives.** The review is a committed document, `<id>.review.json`, written beside the plan and its workflow in the feature's folder and validated by [`plan-review.v1.schema.json`](../../schemas/plan-review.v1.schema.json). The next reader of the plan can see what was questioned and what changed. The agent's presence (pid and heartbeat) and the file lock are per-machine state under `.vinta-ai-maestro/reviews/`. Both the page and the agent write the review under that lock, so neither can overwrite the other. The browser can only write as the person. Agent replies come only through `review reply`.

## Running an interview in the browser

A skill that interviews a person — `create-spec`'s Step 0, through the `interview-ui` foundation skill — can ask its decisions on a page instead of in chat. The agent writes one round at a time as JSON (`.vinta-ai-workflows/interviews/<slug>/rounds/round-01.json`, the [`interview-round.v1`](../../schemas/interview-round.v1.schema.json) schema): groups of decisions, each with the context the agent already knows, an explainer with Mermaid diagrams, and options with their consequences. The page shows one decision per screen; the person answers, waives what does not apply, asks the agent questions in the panel beside it, and submits. The server writes `answers/round-01.json` ([`interview-answers.v1`](../../schemas/interview-answers.v1.schema.json)) and the agent's `wait` returns.

```bash
vinta-ai-maestro interview start --dir .vinta-ai-workflows/interviews/order-tags   # prints the URL; it carries the token
vinta-ai-maestro interview wait  --dir .vinta-ai-workflows/interviews/order-tags --round 1 --timeout 600
vinta-ai-maestro interview stop  --dir .vinta-ai-workflows/interviews/order-tags
```

The server binds `127.0.0.1`, serves documents only from the interview's `docs/`, accepts a round's answers once, and tells the page when the agent writes the next round. It is the same bundle and the same design system as the run monitor, at `dist/ui/interview.html`. Nothing here runs an agent: whichever session runs the skill is the interviewer, and `wait` is how it listens. [SPEC.md § 20](SPEC.md#20-browser-interview) has the protocol.

## Prototyping between the spec and the plan

A spec says what a feature does. It cannot show what a person clicks, what comes next, or what an empty screen looks like. [vinta-prototype-lab](https://github.com/vintasoftware/vinta-prototype-lab) builds that: clickable screens made from the project's own React components, the flow between them, the states each screen can be in, and comments pinned to the elements they are about. Maestro can host that step on the **New feature** page, between a finished spec and its plan. The person iterates on the prototype with the agent from inside prototype-lab's viewer, and the approved prototype becomes an input to the plan. The whole step is optional.

**Setup.** The project opts in with `integrations.prototype-lab: enabled` in `.vinta-ai-workflows.yaml`. The bootstrap asks about it in projects on React 19 or later. Then, in the package that holds the React components:

```bash
npm install --save-dev vinta-prototype-lab vinta-ai-maestro
npx prototype-lab install-skill --target ai-tools/skills
```

The Maestro tab is its own package, [`vinta-ai-maestro-tab`](../vinta-ai-maestro-tab/README.md): React and prototype-lab only, no native modules, so the project installs it and not maestro (`npm install --save-dev vinta-ai-maestro-tab`). Until 0.11 it was this package's `vinta-ai-maestro/prototype-lab` export, which re-exports it for one release cycle and is deprecated. Add the tab to the viewer's tabs module:

```tsx
// prototype-lab.tabs.tsx
import { definePanelTabs } from 'vinta-prototype-lab'
import { maestroTabs } from 'vinta-ai-maestro-tab'

export default definePanelTabs([...maestroTabs(import.meta.env) /*, your own tabs */])
```

```ts
// prototype-lab.config.ts
prototypeLab({ tabs: './prototype-lab.tabs.tsx' })
```

Pass `import.meta.env` from that module, as shown. Vite caches a dependency's code across server restarts but transforms the project's own module afresh each time, so the tab always gets the token of the server maestro is running now. `react` and `vinta-prototype-lab` are optional peer dependencies of maestro, so a project that never prototypes installs neither.

Until every piece is there, a finished spec shows only **Generate plan**. In a project that opted in, the page names the missing piece: prototype-lab older than 0.6.1, the `build-prototype` skill, or the tab.

**The session.** On a finished spec, **Build prototype** starts a hosted session that runs prototype-lab's `build-prototype` skill on the spec. It has the same harness and model choice as **Generate plan**, plus optional notes such as "phone first".

1. **Interview.** The agent asks what the spec leaves open, such as which states each screen has, as rounds on the page.
2. **Build.** The agent writes `prototypes/<slug>/`. Maestro accepts it only once the folder has a `prototype.md` and a screen, and `prototype-lab build` compiles. A build error is reported by file and line.
3. **Feedback.** Maestro starts `prototype-lab dev` on a free port from 6007, on loopback only, and the page shows **Open prototype**. A server the project's own config puts on the network is stopped rather than used. After a `ui` restart, **Start prototype server** starts it again.
4. **Approval.** **Approve prototype**, in the tab or on the page, gives the agent a closing turn: it marks `prototype.md` agreed, and the server stops.

**The Maestro tab.** Open the viewer's side panel and pick **Maestro**. Each message carries references to what you were looking at:

- the screen and its state;
- the component you picked, with its anchor id and the `file:line` it was written at;
- the comment you picked;
- the frame: viewport, width × height, zoom;
- the viewer's **Problems** list.

What is on stage shows as dashed chips, and **×** leaves one out. **Add** keeps the current references in the message while you pick something else, such as a second screen to compare. Type `@` to point at a screen, an element with an anchor on this screen, or a comment. **⌘/Ctrl + Enter** sends. The agent edits the prototype in place, and the viewer reloads it. Its replies link back into the prototype: a link like `[the confirm button](prototype:?screen=review&component=confirm-booking&viewport=mobile)` shows that screen, picks that component and switches the viewport. A link to something the prototype does not have is struck through. The session's page on maestro shows the same conversation, and its links open the running viewer.

The tab holds a token scoped to that one session's `/prototype` routes, and the daemon allows cross-origin requests from that prototype server only. Opened from a `prototype-lab dev` you started yourself, the tab says there is no session and does nothing else. A tab from another maestro release than the daemon you run is refused with `protocol_mismatch`, and the tab tells you to update `vinta-ai-maestro`.

**Into the plan.** **Generate plan** on an approved prototype session, or on its spec, where the prototype is ticked by default, starts `plan-feature` with two inputs: the spec and the prototype folder. The plan reads the prototype before its interview. The prototype's open questions become plan decisions, and its notes on shared components become phase changes. Each UI phase names the screens and anchors it builds, so its review can open the prototype on what it checks. The prototype is read-only to the plan.

[SPEC.md § 22](SPEC.md#22-hosted-prototyping) has the protocol.

## Deciding the architecture before the plan

A plan decides the feature's structure one phase at a time unless someone decides it first: where it lives, which components it adds or changes, how the data flows, and what the data model becomes. The optional `plan-architecture` step decides all of that with the person before the plan. It records each decision with the options weighed, as diagrams, and the plan then follows what was decided.

**Setup.** Bootstrap with the `plan-architecture` foundation skill. The bootstrap offers it, and recommends it when `interview-ui` is on. With the skill installed, a finished spec and an approved prototype both show **Plan architecture** beside **Generate plan**.

**The session.** It interviews in rounds like the plan's. Each structural choice is drawn as a Mermaid diagram per option: context and container diagrams for placement, a sequence diagram per flow, an `erDiagram` for the data. Each option states what picking it costs. The agent then writes the feature folder's `<id>.architecture.json` ([`architecture.v1`](../../schemas/architecture.v1.schema.json)) and renders `<DATE>-<FEATURE>_ARCHITECTURE.md` beside it:

```bash
vinta-ai-maestro architecture validate ai-plans/2026-12-01-order-tags/2026-12-01-order-tags.architecture.json
vinta-ai-maestro architecture render   ai-plans/2026-12-01-order-tags/2026-12-01-order-tags.architecture.json
```

The Markdown is generated, never edited by hand. A hosted session cannot finish while the `.md` differs from what `render` writes.

**The review page.** `#/architectures/<id>`, listed under Plans. The tabs are Overview, Components, Flows, Data, Decisions (each decision's options side by side, the chosen one marked) and Risks & questions, and every diagram is drawn. You can comment on a section, a component, a decision, a risk or a diagram. Sending, the agent chat, **Host an agent here** and approval work as on a plan's page, with the same `review wait|reply` commands pointed at the `.architecture.json`. The review is `<id>.architecture-review.json` beside it ([`architecture-review.v1`](../../schemas/architecture-review.v1.schema.json)). When you approve, the agent sets the document to `agreed` and renders it again.

**Into the plan.** **Generate plan** on the approved architecture starts `plan-feature` with the spec, the prototype if there is one, and the architecture. Each phase of the plan carries an `**Architecture**:` line naming the component ids it builds. Maestro refuses the plan's `DONE` while a component the architecture adds, changes or removes is on no phase's line, or while a line names an id the architecture does not have.

[SPEC.md § 23](SPEC.md#23-architecture) has the protocol.

## Walkthrough — two phases in parallel

A repository with two phases that depend on nothing, so both belong to wave 1 and both run at once.

**1. Have a workflow.** `plan-feature` writes one beside every plan, as `ai-plans/YYYY-MM-DD-<feature-kebab>/YYYY-MM-DD-<feature-kebab>.workflow.json`. The folder holds everything for the feature: spec, architecture, plan, workflow, reviews and tracking. The workflow is committed, reviewed with the markdown plan, and the same file every command below is pointed at. By hand, save the smallest one that runs two phases in parallel as `ai-plans/widget-tags/widget-tags.workflow.json`:

```jsonc
{
  "$schema": "https://github.com/vintasoftware/vinta-ai-workflows/schemas/workflow.v1.schema.json",
  "schema_version": 1,
  "id": "widget-tags",
  "plan_ref": "ai-plans/widget-tags/2026-09-10-WIDGET_TAGS_PLAN.md",
  "base_branch": "main",
  "defaults": { "harness": "claude-code", "model": "claude-sonnet-5", "pipeline": "standard-phase" },
  "resources": {
    "lane":       { "capacity": 2, "kind": "worktree" },
    "test-suite": { "capacity": 1, "kind": "semaphore" }
  },
  "gates": {
    "types": { "cmd": "npm run typecheck", "timeout_s": 300 },
    "unit":  { "cmd": "npm test", "requires": ["test-suite"], "timeout_s": 1800 }
  },
  "nodes": [
    { "id": "p1", "name": "Tag model", "depends_on": [],
      "prompt_ref": "ai-plans/widget-tags/2026-09-10-WIDGET_TAGS_PLAN.md#phase-1",
      "touches": ["src/tag.js"], "gates": ["types", "unit"] },
    { "id": "p2", "name": "Tag list endpoint", "depends_on": [],
      "prompt_ref": "ai-plans/widget-tags/2026-09-10-WIDGET_TAGS_PLAN.md#phase-2",
      "touches": ["src/list.js"], "gates": ["types", "unit"] }
  ]
}
```

**2. Prepare the project.** Two things, both one-time and both easy to discover the hard way:

- Add `.vinta-ai-maestro/` to the project's `.gitignore`. A project bootstrapped with `vinta-bootstrap-ai-tools` has it already (`setup-ai-tools.mjs` adds it on every run); the daemon never adds it, and what lands there holds your repository's contents verbatim — see [What `.vinta-ai-maestro/` holds](#what-vinta-ai-maestro-holds). Add `.vinta-ai-workflows/worktrees/` too: a run writes one summary per lane there, and every one of them is absolute paths and machine-local state.
- Commit the harness permissions a phase needs. A lane is a worktree of your repository, so committed settings travel into it; without them the agents run headless with nothing able to approve a prompt, and each phase ends its turn asking for permission it will never get. For `claude-code` that is a `.claude/settings.json`:

  ```json
  { "permissions": { "defaultMode": "acceptEdits", "allow": ["Bash", "Read", "Write", "Edit", "Glob", "Grep"] } }
  ```

  Scope it to what your phases actually need; this is the permissive end.

**3. Review and approve it in the editor.** `ui` serves the browser UI for the project. Its Editor lists every `*.workflow.json` under `ai-plans/` in the project — the file you just wrote, or the one `plan-feature` wrote — and saving writes back to that same file:

```console
$ vinta-ai-maestro ui
vinta-ai-maestro: daemon listening on http://127.0.0.1:52218
Open this URL. It carries the access token, so treat it as a secret:
  http://127.0.0.1:52218/?token=<the-token-printed-here>
```

The document's `id` and its filename must agree: `widget-tags` lives in `widget-tags.workflow.json`. The id lands in every branch a run cuts (`plan/widget-tags/phase-p1`), so a file that disagrees with itself is refused rather than quietly opened. A save is a rewrite of a committed file, in place and atomically — review it the way you review the plan beside it, with `git diff`:

```console
$ git diff ai-plans/widget-tags/widget-tags.workflow.json
```

A save writes the *validated* document — the one the executor would run — so the first save of a hand-written file also normalizes it: two-space indentation, and the fields the schema defaults made explicit (`plan_context_refs: []`, each node's `depends_on`, `gates`, `touches`). That is a one-time diff; every save after it shows only what you changed.

Nothing here is copied into `.vinta-ai-maestro/`. The store holds run state; `ai-plans/` holds the source, and the editor edits the source. Saving *during* a run is a different operation: the run has its own frozen snapshot, so the save goes through the amend path, which refuses while an affected node is in flight and rebases the finished ones whose base moved. The file is written only after the run accepts the change.

**4. Preflight.**

```console
$ vinta-ai-maestro doctor ai-plans/widget-tags/widget-tags.workflow.json
vinta-ai-maestro doctor

  PASS  harness claude-code: installed and authenticated (2.1.236 (Claude Code))
  PASS  git: 2.54.0
  PASS  git worktrees: usable
  PASS  docker compose: not required by this project
  PASS  disk: 2 lanes + 1 integration worktree needs 0 MiB, 28.4 GiB free
  PASS  lane summaries: none yet — lanes will be provisioned fresh

0 failed, 0 warned, 6 passed
A run can start.
```

Every check runs even after one fails, so one report names everything wrong at minute zero. A `FAIL` blocks the run; a `WARN` means it starts degraded — a lane whose forked database has no `reset_cmd` is the usual one, and it just means the lane is single-use.

**5. Project the schedule.** `simulate` drives the real scheduler on a virtual clock against a mock harness. It is the cheapest way to see whether the graph is actually parallel, and whether the lane count or a gate pool is the constraint:

```console
$ vinta-ai-maestro simulate ai-plans/widget-tags/widget-tags.workflow.json
Simulated run — projection, not a prediction.

Projected wall clock: 1h

Critical path
  p2 (wave 1)  0s → 1h  work 50m, queued 10m

Nodes
  node                 wave  status      start       finish      work        queued
  p1                   1     done        0s          50m         50m         0s
  p2                   1     done        0s          1h          50m         test-suite 10m

Pools
  pool                 capacity  peak  busy        saturated   queued
  lane                 2         2     1h          50m         0s
  test-suite           1         1     20m         20m         10m
```

Both phases start at `0s` — that is the parallelism the plan claimed, confirmed before a model turn is spent. `p2` finishes ten minutes later only because `test-suite` has capacity 1 and `p1` was holding it.

**6. Run it.**

```console
$ vinta-ai-maestro run ai-plans/widget-tags/widget-tags.workflow.json
vinta-ai-maestro: starting run widget-tags-mtvodosx in the background…
vinta-ai-maestro: run widget-tags-mtvodosx started (job pid 48213).
  status   vinta-ai-maestro status widget-tags-mtvodosx
  logs     vinta-ai-maestro logs widget-tags-mtvodosx --follow
  ui       vinta-ai-maestro ui
  pause    vinta-ai-maestro pause widget-tags-mtvodosx
  stop     vinta-ai-maestro stop widget-tags-mtvodosx
```

The command returns; the run does not need this terminal. The preflight is the job's — if it refuses, `run` prints the report and says the run did not start. Watch it from the terminal with `status` and `logs -f`, or keep `ui` open in another one and follow it in the browser. Both phases are assigned a lane immediately and implement concurrently, each in its own worktree under `.vinta-ai-maestro/lanes/`, on its own branch cut from `base_branch`:

```console
$ git branch
* main
+ plan/widget-tags/phase-p1
+ plan/widget-tags/phase-p2
+ wt/widget-tags-mtvodosx-integ
  wt/widget-tags-mtvodosx-lane-1
  wt/widget-tags-mtvodosx-lane-2
```

`plan/…/phase-<id>` is the phase's own branch; `wt/…` are the branches the lane and integration worktrees are checked out on. Need the machine back for an hour? `vinta-ai-maestro pause <run-id>` lets the phases finish the step they are in and ends the job; `vinta-ai-maestro run --resume <run-id>` carries on later. When the run ends, read [What this walkthrough has and has not been run against](#what-this-walkthrough-has-and-has-not-been-run-against) before you read the last two lines it prints.

**7. Read what happened, then clean up.** A finished run leaves its worktrees, branches and databases in place on purpose — they are the evidence. The post-mortem is written at the end and is what `plan-feature` reads before drawing the next feature's graph:

```console
$ cat .vinta-ai-maestro/runs/<run-id>/postmortem.json
$ vinta-ai-maestro purge <run-id> --dry-run
$ vinta-ai-maestro purge <run-id>
```

### What this walkthrough has and has not been run against

Every step above is transcribed from a real run of exactly these commands, and that run predates agent prompt composition — at the time, the scheduler handed the harness `node.prompt_ref` as the entire prompt for every role, so the reviewer of that time was never told to end its turn with `VERDICT: pass`, every node fell back to the fail-closed default, and the run ended with `failed nodes: p1, p2`.

**That cause is fixed.** `spawn_agent`'s `prompt_template` now selects a composed, per-role prompt, and the shipped `standard-phase` pipeline is driven to `done` in the test suite against real git worktrees, real branches, real gate commands and real merges — including the fix loop, where a red gate produces a fixer and the review that follows passes. The verdict protocol the review is asked for and the parser that reads it are one definition, so they cannot drift.

What has **not** happened is a live run with real agents since that landed. The mechanism is tested; the numbers in the walkthrough above are from the older run. Treat the failure output it describes as history rather than as current behaviour, and expect to be the first to see a full real-agent run reach a merged wave branch.

`simulate` remains the fastest way to size `resources.lane` for a plan, because it answers the scheduling question without spending a model turn.

## What `.vinta-ai-maestro/` holds

Everything a run writes lives inside the project, never in a global cache directory, so the project's own retention rules reach it:

```
.vinta-ai-maestro/
  flow.db                       # SQLite event log — opaque identifiers only
  gate-cache.db                 # gate results keyed by (gate id, lane tree hash)
  logs/daemon.ndjson            # the daemon's own log — opaque identifiers only
  logs/daemon.<n>.ndjson        # rotations, oldest pruned past five
  lanes/<lane>/                 # the lane worktrees, and .templates/ for forked DBs
  runs/<run-id>/
    job.json                    # while the job runs: pid, API address, token (0600)
    job.log                     # the job's console, every attempt appended
    workflow.json               # the snapshot frozen at run start
    postmortem.json             # written once the run has ended
    nodes/<node-id>/
      transcript.jsonl          # normalized agent events
      raw.jsonl                 # the harness's native stream
      gates/<gate-id>.log       # the gate's output
```

**Transcripts and gate logs contain repository contents verbatim** — files the agent read, diffs it produced, test output. Treat that directory as a copy of your source, because it is one. `flow.db` is different by design: structured log fields carry only run, node and session identifiers, never file contents or record data.

Two things follow. **Add `.vinta-ai-maestro/` to `.gitignore`** — the daemon does not do it for you (a bootstrapped project's `setup-ai-tools.mjs` does), and an unignored store commits your transcripts. And **purge on a schedule if the repository carries a data-handling obligation.**

One directory sits outside the store: a run writes a per-lane summary to `.vinta-ai-workflows/worktrees/<lane>.yaml`, in the layout `prepare-worktree` defines. Those hold absolute paths and lane state rather than repository contents, but they are machine-local and belong in `.gitignore` as well.

**Retention default: keep until purged.** Nothing under `.vinta-ai-maestro/` expires, rotates, or is deleted on its own; a run's directory survives until someone removes it. `purge` is the mechanism:

```console
$ vinta-ai-maestro purge --dry-run          # every run, listed, nothing deleted
$ vinta-ai-maestro purge <run-id>           # names every path, then asks
$ vinta-ai-maestro purge <run-id> --yes     # for scripts
```

It removes the run *directory* — snapshot, transcripts, raw streams, gate logs — and the run's rows in `flow.db`. A run id is a single name, never a path: anything containing a separator or `..` is refused before anything is unlinked.

Without a run id it purges every run **except** one whose job is still running and one that could still be resumed — paused, failed or interrupted — because purging a run ends it. Those are named and kept; name the run, or pass `--force`, to purge it anyway. A running job is kept regardless.

`--lanes` also removes the lane worktrees under `.vinta-ai-maestro/lanes/` and undoes what each lane's summary records outside git: its compose stack and forked volumes, its own service namespaces, and its forked databases (`dropdb`, or the project's `dropdb_cmd`). Summaries whose worktree is already gone are cleaned up the same way. Every command is listed before anything runs — `--dry-run` stops there — and anything a summary names that is not provably that lane's alone (a compose-delivered database, an index-numbered service slot) is listed and left. A step that fails is reported and keeps its lane's summary, so running the purge again retries it.

## When something goes wrong: the daemon's own log

Transcripts say what the *agents* did. This says what the *daemon* did — which is the half you need when the answer is "nothing happened", "it stopped", or "the process is gone".

It is a file and a view, and they show the same records. Every process writes to the same file — each run's job and `ui` — and every record carries its `pid`. For one run's job alone, `vinta-ai-maestro logs <run-id>` is shorter:

```console
$ vinta-ai-maestro ui
vinta-ai-maestro: daemon listening on http://127.0.0.1:52765
Open this URL. It carries the access token, so treat it as a secret:
  http://127.0.0.1:52765/?token=<the-token-printed-here>
Daemon log: /your/project/.vinta-ai-maestro/logs/daemon.ndjson
```

Open the **Logs** tab in the UI to read it live — filter by level, by run, or by a substring of any event name or field; it follows the tail until you scroll up, and resumes following when you scroll back down. Or read the file directly, since it is NDJSON:

```console
$ tail -f .vinta-ai-maestro/logs/daemon.ndjson | jq -c '{ts,level,event,run,fields}'
$ jq -c 'select(.level=="error")' .vinta-ai-maestro/logs/daemon.ndjson
```

### What it records

| Event | When |
|---|---|
| `daemon.listening`, `daemon.closing` | The process's own lifetime. The host and the port; never the token. |
| `daemon.uncaught_exception`, `daemon.unhandled_rejection` | **A crash.** The error's kind and message, its stack frames, and which runs were in flight when it died. |
| `daemon.process_warning` | A Node warning — `MaxListenersExceededWarning` is what a leak looks like an hour before it matters. |
| `api.request`, `api.threw`, `bridge.threw` | Every HTTP request's method, path and status. Refusals at `warn`; the ordinary 200s at `debug`. |
| `ws.refused`, `ws.attached` | Why a socket upgrade was turned away — a bad token, an unknown run, a malformed cursor. From the browser these are one symptom. |
| `runs.refused`, `runs.started` | A start request that produced no run has no run id, so it has no journal row, no transcript and no post-mortem. This is the only record of it. |
| `run.preflight_refused`, `run.provision_failed` | The two commonest ways a run does not begin. |
| `scheduler.started`, `scheduler.dispatch`, `scheduler.node_status`, `scheduler.ended` | Every dispatch and every node transition, on the same clock as everything above. |
| `scheduler.deadlock` | Nothing running, nothing ready, something pending — the failure that looks like nothing at all, with the pending set named. |
| `scheduler.node_threw` | An exception escaping a node's own handling. The node fails and its dependents block; the rest of the DAG keeps going. |

### Why a crash used to be silent

The scheduler dispatches each node as a floating promise. An exception escaping one became an unhandled rejection, and an unhandled rejection terminates the process — correctly, and with nothing written anywhere. A plan that had been running for hours simply was not any more, and the only evidence was the shape of the hole.

Three things changed. A node that throws is now **contained** rather than fatal, by the same rule a failed node already followed: it fails, its transitive dependents block, and everything independent of it finishes. A crash that is still fatal is **recorded first** — kind, frames, and the ids of every run in flight. And before the process goes, those runs are journalled as ended, so `vinta-ai-maestro run --resume <run-id>` can pick them up instead of finding a row that says `running` for ever.

### Errors carry their own words

Every record that describes a failure has two fields: `error`, the kind (`TypeError`, `Error: ENOENT`), and `message`, what the error actually said. A crash adds numbered `stack_N` frames. The kind names a category; the message names the bug, and you want both.

```json
{"ts":1758035071550,"level":"error","event":"scheduler.node_threw","run":"auth-m9x2k1",
 "fields":{"node":"p1-endpoints","error":"TypeError",
           "message":"Cannot read properties of undefined (reading 'lane')"}}
```

`--log-detail kind` drops the message and keeps the kind and the frames, for a checkout under a data-handling obligation stricter than this store's own. It is not the default, because `.vinta-ai-maestro/runs/` in this same directory already holds every agent transcript and gate log **verbatim** — an error message is a rounding error against that, and excluding it costs the one string that most often explains a failure.

### What it will not record

Everything other than `message` is **identifiers only** — the rule `flow.db` follows — and it is enforced rather than asked for. A field may only be a string, a number, a boolean or null, so an object handed to the logger is *dropped* rather than stringified, which is how a diff or a file read would otherwise become a log line. Identifier values are capped at 200 characters and `message`, the single allowlisted prose field, at 2000. Field names that are secrets by their name are redacted. And the daemon's token is registered as a secret at boot, so any value containing it — including inside a message — comes back `<redacted>`.

Flags:

```console
$ vinta-ai-maestro ui --log-level debug   # adds a line per request and per socket
$ vinta-ai-maestro ui --log-stderr        # also print to the terminal, one line each
$ vinta-ai-maestro ui --log-detail kind   # drop error messages, keep kinds and frames
```

`run` accepts the same three, and writes to the same file.

**It is bounded, and `purge` does not touch it.** The active file rotates at 8 MiB and five rotations are kept — about 40 MiB, whatever the daemon's uptime. `purge` leaves it alone for the same reason it leaves `flow.db` alone: it holds no repository contents, and deleting it would remove the record of the failure somebody is about to ask about.

## The URL is the credential

There is no login, no account and no session. The daemon mints a random token at boot, requires it on every request including the WebSocket upgrade, and prints it exactly once, on stdout, in the URL:

```
vinta-ai-maestro: daemon listening on http://127.0.0.1:52765
Open this URL. It carries the access token, so treat it as a secret:
  http://127.0.0.1:52765/?token=<the-token-printed-here>
```

That line is the only place in this package's output where the token ever appears. It is not in the "listening on" line, not in warnings, not in errors — so pasting a log into a ticket is safe, and pasting *that* URL into a ticket publishes the run.

Each run's job has a token of its own, which it is never printed: it is written to that run's `job.json`, readable by your user only, and removed when the job ends. `ui` reads it to forward a live run's traffic, and the browser never sees it — its requests carry `ui`'s token, which the job would refuse. Treat `job.json` like the URL: it is access to the run.

The run's agents never hold that token. Each lane is handed a narrower one, as `VINTA_AI_MAESTRO_TOKEN`, that reaches only what a lane calls: its own leases (`with`), `gate`, and the permission-judge and gate-guard hooks. Everything else — steering, abort, retry, amend, `exec`, pause, stop, the editor, even reading the run — answers it `403 agent_forbidden`, and it cannot open the WebSocket. An agent can wait on a pool or run a gate; it cannot steer its own run. The run coordinator has a third token of its own (see [The run coordinator](#the-run-coordinator)).

**`--host` is explicit and warned about.** The default bind is `127.0.0.1`. Any other value makes the daemon reachable from other machines, and the daemon prints a warning naming the host — on stderr, where it cannot be mistaken for part of the URL. Anyone who can reach the daemon and holds the token can drive the run: there is no per-user access control, by design. Prefer an SSH port-forward to `--host` for a daemon on a bigger box.

## Harnesses

Three adapters: `claude-code`, `codex`, `opencode`. They are process supervisors around a CLI you have already logged into.

**Subscription authentication only. The daemon never handles an API key** — it does not read a credential store, never prompts for a secret, and never forwards one. `doctor` *reports* on authentication and never performs it: if a harness is logged out, the check fails and prints the command **you** run to log in.

Point the adapter at a specific binary with an environment variable, which overrides the bare name on `PATH`:

| Harness | Variable | Default |
|---|---|---|
| `claude-code` | `VINTA_AI_MAESTRO_CLAUDE_BIN` | `claude` |
| `codex` | `VINTA_AI_MAESTRO_CODEX_BIN` | `codex` |
| `opencode` | `VINTA_AI_MAESTRO_OPENCODE_BIN` | `opencode` |

**A second account is a harness profile.** Name a binary and an environment once, in `~/.config/vinta-ai-maestro/profiles.yaml` (`$XDG_CONFIG_HOME`, or `$VINTA_AI_MAESTRO_PROFILES` for another file), and pick it per run with `--harness-profile <name>` on `run` or `ui`:

```yaml
harness_profiles:
  claude-second:
    harness: claude-code
    bin: ~/.local/bin/claude      # optional; sets VINTA_AI_MAESTRO_CLAUDE_BIN
    env:
      CLAUDE_CONFIG_DIR: ~/.claude-second
```

One profile per harness per run. The job applies it to its own environment before the preflight, so `doctor`'s login check asks the same account the agents use. The run keeps only the profile's name, and a resume reads the file again; the provider keys each adapter strips are still stripped.

### What an agent may do in its lane

`--permission <ask|auto|full|judged>` on `run` and `ui` (for the runs it starts), defaulting to **`auto`**: the agent works unattended inside its own lane, which is what a lane is for.

**The operator sets this, never the workflow document.** It is an argument to the command rather than a field in the JSON, and deliberately so — the document is committed and shared, and a file in a repository should not be able to tell someone else's machine to run agents without approvals. A plan may say which model writes a phase; it may not say how much of a stranger's filesystem that model gets.

| | claude-code | codex |
|---|---|---|
| `ask` | `--permission-mode manual` | `--sandbox workspace-write` |
| `auto` | `--permission-mode auto` | `--approve-for-me` |
| `full` | `--allow-dangerously-skip-permissions --permission-mode bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` |
| `judged` | as `full`, plus a `PreToolUse` hook that asks a System One classifier about each judged call | refused by `doctor` |

`ask` is the CLIs' own default and the one to avoid headlessly: nothing answers a permission prompt in a `run`. The request surfaces as a `permission_request` event and the transcript renders it, but no reply is ever sent — so the agent reports a blocked working directory and the phase fails having written nothing. Use it with `ui` open and a human watching, or not at all.

`full` is available and is not the default. Both vendors describe their equivalent as being for sandboxes with no internet access, and a lane is not that — it has the network and whatever credentials the machine holds.

`judged` is `full` with a check: every call to a judged tool (default `Bash`) is put to the classifier configured with `--system-one`, and runs only if it is judged safe. Anything that goes wrong along the way — no answer, no daemon, a hook that crashed — is a denial. It is faster than waiting on vendor prompts nobody will answer, and it is not a sandbox: a classifier reads one command line and cannot see what a script it names will do.

Two argument combinations are refused by the CLIs themselves, which is why the table is not symmetric: codex rejects `--sandbox` alongside `--approve-for-me` (the latter already implies the former), and `codex exec resume` accepts neither, so a resumed thread keeps the policy it was created under.

A lane is still a worktree of your repository, so committed settings travel into it: for `claude-code`, a `.claude/settings.json` narrowing tools further is honoured on top of whatever mode is passed.

## System One classifiers

`--system-one <config.json>` on `run`, `ui` and `doctor` points a run at a fast classifier — one that answers yes/no or scores a fixed set of labels, and writes nothing. The file is the operator's and never part of the plan:

```jsonc
{
  "adapter": { "type": "http", "url": "https://classifier.internal/v1", "api_key_env": "S1_API_KEY" },
  "judges": {
    "gate_triage": { "rerun_above": 0.8 },   // rerun a red gate the classifier calls flaky, once
    "permission": { "tools": ["Bash"], "allow_above": 0.9 }   // needed by --permission judged
  }
}
```

`http` POSTs `{ kind, question, labels, input }` and reads `{ scores }` or `{ yes }` back, with the key from the environment variable you name (removed from the daemon's environment once read, so agents never see it). Before a run starts, the preflight asks the classifier one synthetic question, so a missing or rejected key, or an unreachable URL, stops the run at minute zero instead of at the first gate. Set `"probe": false` to skip it. `doctor` also warns about an `http` adapter with no `api_key_env`, since that sends no `Authorization` header. `command` runs a local program with the same JSON on stdin and stdout — the choice when repository content must not leave the machine, because a hosted classifier receives diffs, gate logs and shell commands.

**Tuning the permission judge.** It fails closed, so a question that is too cautious shows up as agents that cannot run `ls`, not as an error. The shipped question separates reading secret *values* (refused) from listing `.env*` files or reading `.env.example` (allowed), allows read-only inspection (`docker ps`, `git status`/`log`) and the project's own `make`/`npm`/`pnpm` commands in the worktree, and still refuses pushes, `sudo`, writes outside the worktree and another project's containers or volumes. If your project needs more — naming its own tooling, saying which files hold secrets — set `judges.permission.question`, and measure it before a run relies on it:

```console
$ vinta-ai-maestro judge calibrate --system-one s1.json --run <run-id>
$ vinta-ai-maestro judge calibrate --system-one s1.json --commands cases.tsv \
    --question-file question.txt --threshold 0.7
```

`--run` replays every `Bash` call a past run's agents made; `--commands` takes a file with one command per line, optionally prefixed `safe<TAB>` or `unsafe<TAB>` for what it must get. Nothing is executed — only the classifier is asked. The report gives allowed and refused counts, the score distribution, every labelled command judged the wrong way and the highest-scoring must-deny command, and exits 1 on a misjudged one, so a case file can guard a question in CI. It prints commands as recorded and never their output. Raise or lower `allow_above` only on what it shows: the default stays 0.9.

A plan can then declare **judge gates** next to its command gates:

```jsonc
"gates": {
  "unit": { "cmd": "pytest", "requires": ["test-suite"] },
  "no-body-logs": {
    "judge": { "question": "Does this diff log request or response bodies?", "fail_on": ["yes"], "threshold": 0.6 }
  }
}
```

A judge gate asks its question about the lane's diff and reports exit 0 or 1, so the pipeline and the fix loop treat it as any other gate; its log holds the question and the answer, which is what the fixer reads. It can only fail a phase — gates run in order and stop at the first red one — and without `--system-one` it answers per its `on_unavailable` (`pass` by default). See [SPEC.md §17](SPEC.md).

## Limits worth knowing before you rely on it

- **Windows runs the same suite as macOS and Linux**, minus one test that cannot be given a fixture there. See [Platforms](#platforms) for that one, and for the caveats you inherit — a less gentle interrupt, `taskkill` in place of process groups, no OS notifications.
- **One project, one run at a time** per daemon. The journal is keyed by run id, so this is a boundary rather than a design limit — but it is today's boundary.
- **A full run with real agents has not been done since prompt composition landed.** The path is covered end to end by tests against real git worktrees, gates and merges, but the walkthrough's transcript is from an older run. See [What this walkthrough has and has not been run against](#what-this-walkthrough-has-and-has-not-been-run-against).
- **A projection is not a prediction.** `simulate` answers "given these durations, what schedule follows", and three things it cannot know:
  - **It cannot predict an agent's turn length.** The durations are yours; the schedule is its answer to them.
  - **Harness concurrency ceilings are not modelled.** A mock session drains instantly, so admission control never blocks. A run that a vendor would throttle projects as if it were not throttled.
  - **It simulates the clean path.** Every review passes, every gate exits zero, no phase needs a fix round.

## Developing on it

From this directory:

```bash
pnpm run typecheck
pnpm test
pnpm run schema:check              # workflow.v1 vs src/types.ts
pnpm run postmortem:schema:check   # postmortem.v1 vs src/postmortem/postmortem.ts
pnpm run review:schema:check       # plan-review.v1 vs src/review/document.ts
```

`schemas/workflow.v1.schema.json`, `schemas/postmortem.v1.schema.json` and `schemas/plan-review.v1.schema.json` are **generated** and drift-checked. Edit the zod source and regenerate with `schema:gen` / `postmortem:schema:gen` / `review:schema:gen`; never hand-edit the JSON.

The browser UI lives in `ui/` and is built on the workspace's design system, [`packages/design-system`](../design-system/README.md) — its tokens, its shadcn/ui components and its layout kit; the two canvas Web Components are re-skinned through their own custom properties in `ui/src/app.css` so the graph and the badges beside it share one palette. `pnpm run ui:dev` serves it with Vite against a running daemon; `pnpm run ui:build` writes the bundle the daemon serves into `dist/ui`. The UI follows the operating system's light or dark scheme by default; the toggle in the top bar remembers a choice per browser. Fonts ship in the bundle — the page makes no request outside its own origin.
