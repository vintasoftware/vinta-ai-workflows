# vinta-e2e

The end-to-end test of the whole toolchain, recorded on video. One run takes a sample app from an empty template to shipped code with real agents:

1. **prepare**: packs `vinta-ai-maestro` from a source checkout, copies the committed template in `templates/` into a fresh project, installs maestro and prototype-lab, and installs the bootstrap skills with the checkout's CLI.
2. **bootstrap**: a headless `claude -p` runs `vinta-bootstrap-ai-tools` there, answering its interviews from the scenario.
3. **spec**: from here a recorded browser drives maestro's page the way a person would. It types the feature, `create-spec` interviews on the page, and the scripted person answers every round, read-back included.
4. **prototype**: starts **Build prototype** on the finished spec. `build-prototype` interviews, builds the screens and compiles them, and maestro starts prototype-lab's viewer. The person looks around it first: each screen and a few of its states, a few clicks on the prototype's own buttons, the screen at phone size, and the canvas that maps every screen. This look-around is best effort: a viewer control that is missing skips its part, with a line in the log. From the viewer's Maestro tab the person then asks for what the prototype doesn't show yet, reads the agent's reply, walks the screens' states again to see what changed, and approves. The stage checks that `prototype.md` says `status: Agreed`. A scenario with `"prototype": null` skips it.
5. **architecture**: starts **Plan architecture** on the agreed prototype, or on the spec when there is none. `plan-architecture` interviews on the structural decisions, then hands over to the architecture's review page. The person looks through the components, flows and decisions, comments on a decision, sends the comment, waits for the agent's reply, and approves. The stage checks that the `.architecture.json` says `"status": "agreed"`. A scenario with `"architecture": null` skips it.
6. **plan**: starts **Generate plan** from the last approved step, so the plan takes the prototype and follows the architecture. `plan-feature` interviews, the person looks at the plan's review page and its schedule, and approves.
7. **run**: starts the run from the approved plan and follows it, noting how many phases each wave ran at once.
8. **verify**: checks out the run's final branch and runs the app's own typecheck, tests and build.
9. **demo**: serves the app and walks the scenario's demo on camera, including a server restart.
10. **edit**: cuts the recording into `walkthrough.mp4`. Agent waits are fast-forwarded and still frames are dropped.

Every step after bootstrap commits what it produced, so the run's lanes see the spec, the prototype, the architecture and the plan.

It spends about an hour of real agent time, so it never runs in `pnpm test` or CI. `pnpm test` here covers the harness's own logic only.

## Running it

Needs the `claude` CLI signed in, `ffmpeg`, and Playwright's Chromium (`pnpm --filter vinta-e2e exec playwright install chromium` once).

```bash
pnpm --filter vinta-e2e e2e run
```

| Flag | Default | What it does |
|---|---|---|
| `--scenario <name>` | `todos-lists-tags-due` | A file under `scenarios/`. `e2e scenarios` lists them. |
| `--workdir <dir>` | `~/.vinta-e2e/<scenario>-<stamp>` | Where the project, logs, video and report go. |
| `--source <dir>` | this checkout | The vinta-ai-workflows checkout to take the CLI, skills and maestro from. For example, a local merge of a feature branch with `alpha`. |
| `--headed` | off | Shows the browser. The video is recorded either way. |
| `--permission` | `auto` | Passed to `maestro ui`. `ask` is refused because a run has nobody to answer it. |
| `--until <stage>` | — | Stops after that stage. `--until prepare` is a free check of the setup. |
| `--desktop` | off | Records Maestro Desktop setting the project up, in place of the headless bootstrap. macOS only. See below. |

A run that fails keeps its state. Resume it at the stage that failed, or go back to an earlier stage with `--from`:

```bash
pnpm --filter vinta-e2e e2e resume ~/.vinta-e2e/todos-lists-tags-due-20261201-1400
```

`e2e edit <workdir> [--idle-speed <n>]` re-cuts the video from the recorded segments.

A run the machine died under resumes the same way. If it died during the run stage, first pick the maestro run back up from the project with `vinta-ai-maestro run --resume <run-id>`. The browser footage recorded before the crash is kept: the edit remuxes the unfinished recording into its own segment and cuts it in ahead of what the resume records.

## Recording Maestro Desktop

With `--desktop`, prepare installs no skills, and the bootstrap stage happens in the app, on camera:

1. The person adds the project in Maestro Desktop, sees the check say it is not set up yet, and opens it.
2. **Open in browser** hands its one-time link to the harness, and the recorded browser takes over on maestro's page.
3. The page's install step installs the bootstrap skills for Claude Code.
4. **Set up this project** starts `vinta-bootstrap-ai-tools`, which interviews on the page. The scripted person answers each round from the scenario's `bootstrap.answers`, with `bootstrap.defaultText` for free text no rule matches.
5. The person then writes prototype-lab's config and tabs files, which the setup prints for a person to add and never writes. They come from `templates/prototype-lab/<template>/`, and a file the project already has is kept.

The rest of the run is the same, through the same `ui` the app started. The edit cuts the app's screen recording in ahead of the browser's.

It needs, on top of the above:

- A Rust toolchain. Prepare builds a debug Maestro Desktop with its `e2e` feature (`pnpm tauri build --debug --no-bundle --features e2e`), which lets the harness drive the window over a loopback port with a token. Release builds never carry it.
- Screen Recording permission for the terminal that runs the harness (System Settings → Privacy & Security → Screen Recording). Prepare captures one frame to check it, and stops with that instruction when it is missing.
- The main display. The window is placed on the display at the top left of the desktop, and the recording is cut out of it.
- `--permission auto`, which is what the app's `ui` runs with. Any other is refused.

`--until prepare` checks all of that without spending on agents. The run uses its own data directory and notifier record under the work directory, so it never touches the projects in your own Maestro Desktop.

## What a run leaves

In the work directory:

- `report.md` and `report.json`: per-stage result and time, session ids and round counts, whether the prototype feedback and the architecture comment were sent, the run's waves with their peak parallelism, app gate results with test counts, the demo's result, and notes. A note is written when a scripted answer fell back to the agent's recommendation.
- `walkthrough.mp4`, or `walkthrough-failed.mp4` when a stage failed.
- `logs/`: every command's output, the bootstrap agent's transcript (`bootstrap.jsonl`) and its report, maestro's log with the access token redacted, and a screenshot of any failed demo step.
- The project itself, with its plan branches, and `app/`, a worktree of the finished code.

The run exits 1 when any stage fails. A stage fails when:

- a session ends anywhere but where the flow expects;
- the approved prototype or architecture isn't marked agreed in its own file;
- the run does not end `done`;
- no wave ran two phases at once (when the scenario asks for that);
- the app's gates fail;
- a demo step does not find what it expects.

## Scenarios

A scenario is JSON (`src/scenario.ts` has the type) with these parts:

- **The feature prompt.** It names the accessible names the demo needs, because a demo can't be scripted against controls an agent names freely. The spec carries them as acceptance criteria. Put them as a plain requirement and never tell the agents the demo exists. A plan that knows an outside browser run is coming hands it the route-level checks instead of writing its own. That happened once: the plan's tests never went through a route, and a 405 on the first-run page shipped.
- **The bootstrap decisions**, one line each.
- **Prototype notes and feedback.** `feedback` is sent from the viewer's Maestro tab before approving; `null` approves the first build. `"prototype": null` skips the stage.
- **Architecture notes and a review comment.** `comment` goes on the architecture's first decision and is sent to the agent before approving; `null` approves it as written. `"architecture": null` skips the stage, and the bootstrap then needn't enable `plan-architecture`.
- **Planner notes.**
- **`answers`**: rules for the scripted person. A rule matches a decision's title, or its id, case-insensitively. `pick` chooses options by label prefix and `text` fills a free-text answer. A decision no rule matches gets the agent's recommended options. A free-text decision no rule matches gets `defaultText`.
- **`expect`**: the time budget, and whether a wave must run phases in parallel.
- **The demo steps**, with targets by role and name, label, text, placeholder or CSS. A name written as `/source/flags` is a regular expression.

## Templates

`templates/react-router` is `create-react-router@8.5.3`'s default template plus Vitest and one passing test, with its lockfile. It is committed so every run starts from the same app instead of re-running the generator. Its package is named `sample-app`, and `prepare` renames the copy after the scenario's project.

`templates/prototype-lab/react-router` holds the two prototype-lab files a desktop run adds after the hosted setup: `prototype-lab.config.ts`, pointing at the app's CSS and the tabs file, and `prototype-lab.tabs.tsx`, which adds maestro's tab.

To refresh it, re-run the generator into a scratch directory and add `vitest.config.ts`, `app/lib/cx.ts` and its test. Then run `npm install`, rename the package to `sample-app` in `package.json` and `package-lock.json`, and replace the directory.
