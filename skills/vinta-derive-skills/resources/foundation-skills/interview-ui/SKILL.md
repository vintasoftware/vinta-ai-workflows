---
name: interview-ui
description: Run an agent interview as a full-screen browser form instead of a chat exchange. The agent writes one round at a time as JSON (`interview-round.v1`) plus Markdown/Mermaid or HTML explainer docs; `vinta-ai-maestro interview` serves the interview page — the same design system as maestro's run monitor — where the user answers one decision per screen with context, diagrams, and per-option consequences in view, and writes the answers back as JSON (`interview-answers.v1`) to unblock the agent. The chat panel inside the page is for questions to the agent, not decisions. Used by `create-spec`, `plan-architecture` and `plan-feature` for their Step 0 interviews (and by the `vinta-bootstrap-ai-tools` setup interview, from the copy its bundle carries) when the user prefers the browser, and always when maestro's UI hosts the session (turn-based, ending each turn with a status block); reusable by any skill with a decision-heavy interview. Use when a user says "open the interview in the browser", "I want to see the options properly", "walk me through the decisions in a UI", or when a skill delegates its interview here.
disable-model-invocation: true
---

# Interview UI

Chat is a poor surface for deciding. Options arrive as one-line labels, the context that makes them meaningful scrolled away three messages ago, and a diagram is impossible. This skill moves the **decisions** of an interview into a browser form where each decision owns the whole screen: what the agent already knows, an explanation with diagrams, the options as cards with their consequences, and the agent's recommended default marked. The chat that remains inside the page is for **questions** — the user asks, the agent answers in the next round.

The protocol is round-based and file-based, so it works identically under Claude Code, Codex, Cursor, and Copilot: nothing in the browser talks to the agent directly. The agent writes a round, blocks on a `wait` command, and resumes when the answers file lands. The page is served by [vinta-ai-maestro](https://github.com/vintasoftware/vinta-ai-workflows/tree/main/packages/vinta-ai-maestro): the same package, bundle and design system as its run monitor, so an interview looks like the rest of the toolchain.

```
<interview-dir>/
├── rounds/round-01.json     ← agent writes   (interview-round.v1)
├── answers/round-01.json    ← page writes    (interview-answers.v1), via the server
├── docs/**.md | **.html     ← agent writes explainer docs the round references
├── server.json              ← pid + URL of the running server (managed by maestro)
└── server.log               ← the server's output
```

Default `<interview-dir>`: `.vinta-ai-workflows/interviews/<slug>/` — the gitignored per-machine state dir the toolchain already uses. The durable artefact is whatever the calling skill produces (the spec, the plan); the interview files are the working trail. Keep them until the artefact is written and confirmed, then leave them — they are cheap and useful when the artefact is questioned later.

## Requirements

- **`vinta-ai-maestro`** reachable from the project. When it is a devDependency, every command below is `npx --no-install vinta-ai-maestro interview …`. When it is not, `npx vinta-ai-maestro interview …` fetches the latest stable release. The commands below write `vinta-ai-maestro` and mean whichever of those the project uses. Run `vinta-ai-maestro interview --help` once to confirm it is there; a failure means the browser surface is unavailable and the interview runs in chat.
- Node ≥ 22 on the machine running the agent (maestro's requirement).
- A browser on the same machine. The server binds `127.0.0.1` only and never accepts remote connections.

No network access is needed from the browser: the page, its Markdown renderer and Mermaid are bundled.

## Protocol

### 0. Decide the surface

Only when the calling skill hasn't already decided, and never when maestro hosts the session (see [Hosted by maestro](#hosted-by-maestro)). `AskUserQuestion`: *"Where do you want to make the interview decisions?"* with options `In the browser (one decision per screen, with diagrams)` and `Here in chat`. Browser requires `vinta-ai-maestro` to be runnable and the user to have a browser on this machine; if either is in doubt, say so and default to chat.

### 1. Start the server once per interview

```bash
vinta-ai-maestro interview start --dir .vinta-ai-workflows/interviews/<slug>
```

Prints the page's URL and tries to open the default browser (`--no-open` to skip). Re-running `start` on a live server is a no-op that reprints the URL. Tell the user the URL in chat as well — the browser may not open in a sandboxed session. `--port N` pins a port; default is random. **The URL carries the access token** — it is the credential to the interview, so put it in chat for the user and nowhere else.

### 2. Write a round

Author `rounds/round-NN.json` against [`interview-round.v1`](https://github.com/vintasoftware/vinta-ai-workflows/blob/main/schemas/interview-round.v1.schema.json). `NN` is two-digit, 1-based. A round is the unit the user submits; keep each round to what you can ask without the answers to it (the create-spec groups A–C in round 1, D–F in round 2 once the journeys are known, and so on). Never put every question in one round — the form makes that tempting and it is worse than chat.

Per decision, fill in:

- **`title`** — the question as a full sentence. **`short`** — rail label.
- **`why`** — one sentence on why it matters. For create-spec this is the `*Why:*` line of the question bank.
- **`context`** — Markdown. Quote back the user's earlier answers that bear on this decision ("Your journey in A2 has tags edited from the order page **and** the bulk import"). Add repo facts you found. Use a Mermaid fence when the situation is a flow or a state machine.
- **`explainer`** — when the options need more than a sentence each to be chosen well. Inline Markdown for a few paragraphs; `{ "path": "docs/<id>-<topic>.md" }` for a comparison table plus a sequence diagram; `{ "path": "docs/<id>-<topic>.html" }` when the person has to *see* the options: components side by side, a coloured comparison table, a screen before and after, an annotated mock-up. Build HTML explainers from the kit, under [HTML explainers](#html-explainers).
- **`input.options[]`** — every option carries `label`, `description`, and **`consequences`**: what picking it implies downstream — a new plan phase, a one-way door, a dependency on another team, a cost. Mark the default with `recommended: true` (at most one). Use `tags` for the one-glance signal (`{label: "One-way door", tone: "warn"}`). Set `allow_other: true` when the list might be incomplete. An option's own `explainer` shows behind **Show details** on its card: use it when one option has to be seen before it is picked (what its screen would look like), and keep it narrow.
- **`input.type`** — `single`, `multi`, `text`, or `confirm`. Use `text` only for genuinely open answers (the problem narrative, a journey walk-through). Everything with a finite answer set gets options, same rule as `AskUserQuestion` in chat.
- **`waivable`** — leave on (default) so the user can mark a decision not applicable; the answer comes back as `waived`, which is an explicit out-of-scope signal, not an unknown.

Round-level: **`intro`** says what this round is about and what changed. **`replies[]`** answers every question the user asked in the previous round's `questions[]` — quote the question, answer in Markdown, set `decision_id` so it shows next to the decision. If an answer could change a decision already made, re-ask that decision in this round with the new information in its `context`.

See [resources/examples/round-01.json](resources/examples/round-01.json) for a complete round, with a Markdown explainer ([docs/D4-concurrency.md](resources/examples/docs/D4-concurrency.md)), an HTML explainer built from the kit ([docs/X1-existing-labels.html](resources/examples/docs/X1-existing-labels.html)) and an option-level explainer.

### 3. Block until the round is submitted

```bash
vinta-ai-maestro interview wait --dir .vinta-ai-workflows/interviews/<slug> --round NN --timeout 600
```

Exits `0` and prints the answers path when `answers/round-NN.json` appears; `124` on timeout (default one hour — set `--timeout` under the ceiling your harness puts on one command, and run `wait` again when it returns `124`); `1` when the round file is missing, a Mermaid diagram in the round or in a `.md` explainer it points at does not parse, or the server is not running. A diagram that does not parse is listed by file, JSON path or line, and the token Mermaid stopped at: fix it and run `wait` again, since the page shows such a diagram as its source under a warning, not as a picture. Say in chat, before waiting: *"Round NN is ready at `<url>`. I'll continue when you submit it."* Nothing else — the decisions happen in the browser.

The page saves drafts in the browser, so a reload or a closed tab loses nothing before submission.

### 4. Read the answers and loop

Read `answers/round-NN.json` ([`interview-answers.v1`](https://github.com/vintasoftware/vinta-ai-workflows/blob/main/schemas/interview-answers.v1.schema.json)). Then apply the calling skill's clarity loop exactly as it would in chat:

- `answered` → a decision. `values` holds option values; `other` holds free text from "Something else"; `text` holds free-form answers; `note` holds nuance the user attached — quote it, don't paraphrase it away.
- `waived` → explicitly not applicable. Record it as negative scope or "n/a", never as an open question.
- `skipped` → left open. Only `required: false` decisions can come back this way. Treat as **Open questions** material or re-ask.
- `questions[]` → every one gets a `replies[]` entry in the next round. A question is often a signal that the options or the context were not enough; improve the explainer, don't just answer in a sentence.
- `general_note` → carry into the artefact.

Scan for gaps (contradictions, follow-ups one answer surfaces, decisions another decision depends on) and write the next round. Repeat until the calling skill's exit conditions hold.

### 5. Read-back round

The last round has `"kind": "readback"`: a `summary` in Markdown of every load-bearing decision, plus one `confirm` decision with the options the calling skill uses (for create-spec: `Looks good`, `Some corrections (I'll list)`, `More to clarify`, `Stop, rethink`) and `allow_other: true` so corrections can be typed in place. Only draft when the confirm comes back as the "go" option.

### 6. Stop the server

```bash
vinta-ai-maestro interview stop --dir .vinta-ai-workflows/interviews/<slug>
```

After the artefact is written. `status` prints the server state and which rounds are answered, useful when resuming an interrupted interview: start the server again, and `wait` on the first unanswered round.

## Hosted by maestro

Maestro's UI can start the session itself: a person types the feature on its **New feature** page, and maestro runs the calling skill in a headless agent session. You are hosted when your first message says so and names the interview directory, and when `VINTA_AI_MAESTRO_AUTHORING_SESSION` is set in your environment. Steps 0, 1, 3 and 6 above change. Steps 2, 4 and 5 (writing rounds, reading answers, the read-back) stay exactly as written, and so does everything the calling skill says about *what* to ask.

- **The surface is decided: the browser.** Do not ask where to hold the interview. Do not run `interview start`, `wait` or `stop`. The page is part of maestro's UI and is already open, so there is no URL to give anyone. `interview start` refuses to run in a hosted session.
- **Nobody reads your terminal.** Do not ask anything in chat or through your harness's question tool (`AskUserQuestion` and its equivalents). A question for the person is a decision in a round, including one you would normally ask in chat, such as "anything I got wrong before I draft?" (that is the read-back round).
- **End every turn with a status block** as the last thing in your final message. Maestro reads it, checks it against the files, and starts your next turn when there is something to do:

  ```
  status: AWAITING_ANSWERS
  round: 03
  ```

  after writing `rounds/round-03.json`. The next message you get is `Round 03 is answered: <path>`. Read that file and carry on from step 4.

  ```
  status: DONE
  artifacts:
    - ai-plans/2026-11-29-order-tags/2026-11-29-ORDER_TAGS_SPEC.md
  ```

  once the artefact is written. List every file the calling skill produces. For `plan-feature`, that is the plan markdown and its `workflow.json`; for `plan-architecture`, the `.architecture.json` and its rendered `_ARCHITECTURE.md`.

  ```
  status: BLOCKED
  reason: the spec this plan names does not exist
  ```

  when you cannot go on. Write the reason in one line, for the person reading the page.

- **The schemas are in the first message.** Maestro writes `interview-round.v1` and `interview-answers.v1` into the session's own directory and names both paths in your first message. They are the copies it checks your rounds with, so they match the running maestro. Read those; do not search the disk or the web for another copy.
- **Run every command in the foreground.** The turn ends at your final message, and maestro stops anything still running then.
- **The block is checked.** `AWAITING_ANSWERS` must name a round file that validates against `interview-round.v1` and has no answers yet. `DONE` must list files that exist under the project's plans directory, and a `workflow.json` must pass `vinta-ai-maestro validate`. When a claim does not hold, the next message says what failed and where (a JSON path, a validate issue count). Fix it and end the turn again. A second failed claim stops the session until a person looks.
- **Messages from the person** may arrive between rounds, prefixed `From the operator:`. Treat one as interview input: answer it in the next round's `replies[]` and quote it in the artefact where it bears on a decision, as you would a `note`.
- **Write only what the skill produces**: files under the plans directory and the interview directory. Maestro lists any other file a turn changed on the page.

## Page behaviour the agent can rely on

- One decision per screen; the left rail lists every group and decision with done / waived / open state and lets the user go back and change an earlier answer before submitting.
- Submit is refused while a `required` decision is neither answered nor waived; the page jumps to the first open one.
- A round is accepted once. Submitted rounds stay viewable read-only; the page switches to the next round on its own when the agent writes it (server-sent events, with polling as fallback).
- Markdown renders with GitHub-flavoured tables and Mermaid fences; HTML explainers render in a sandboxed iframe (`allow-scripts`, no same-origin). Raw HTML inside Markdown is shown as text.
- Light and dark themes follow the OS, or the toggle in the top bar — the same theme setting as maestro's run monitor.

## HTML explainers

An HTML explainer is your own page inside the decision. [resources/explainer-kit.html](resources/explainer-kit.html) holds a small set of patterns that read well there, each shown once with invented data:

| Pattern | For |
| --- | --- |
| **Evidence** | What the request says next to what the project does today, each with its source line |
| **Side by side** | Two or three options or components as cards, the recommended one marked, each with its gains and costs |
| **Comparison table** | Options as columns, criteria as rows, each cell coloured *and* worded |
| **Before and after** | The same screen or text today and as proposed, with what changes outlined |
| **Annotated mock-up** | A neutral wireframe of a screen with numbered pins explained below it; `.ghost` and the **Not designed** tag for a case nobody has designed |
| **Lanes** | Something that unfolds over time, one lane per path, the bad ending marked |

Copy the kit's `<script>` and `<style>` blocks into `docs/<id>-<topic>.html`, then the markup of the patterns the decision needs. Drop the patterns you do not use. Flows, state machines and sequences stay in Mermaid, in `context` or a `.md` explainer: the page draws those itself.

What the page gives an HTML explainer, and the rules that follow from it:

- **A sandboxed iframe with no same-origin access.** Scripts run; the document cannot reach the page, the interview API or its token.
- **Self-contained.** Relative links to other files under `docs/` do not carry the access token, so a separate stylesheet, script or image fails to load. Inline everything. Images are inline SVG.
- **No network.** No web fonts, CDNs, analytics or remote images. The interview may be read offline, and a remote request leaks that it happened. Use the system font stack the kit uses.
- **A fixed frame.** The decision's explainer is about 700 px wide and 480 px tall; anything taller scrolls inside the frame. An option's explainer is about 330 px wide. Fit one screen: if the picture needs more, split it between the decision's explainer and the options' explainers, or move the table to Markdown. No wide tables in an option explainer.
- **Light and dark.** Inside the frame, `prefers-color-scheme` follows the OS, not the page's theme toggle. So the page passes its own theme in the frame's URL as `#theme=light` or `#theme=dark`, and reloads the frame when the person flips the toggle. The kit reads that fragment, falls back to the OS when it is absent (an older maestro), and paints its own background in both modes. Keep the kit's `<script>` and colour variables rather than writing colours by hand, so both modes stay readable.
- **Small.** At most 50 KB per file, kit included. A bigger file means too much in one picture.
- **Invented data.** No real customer, person or record; `example.com` addresses. A screen drawn in the product's look takes its colours from the project's theme tokens or design file, overriding the kit's variables, never from a guess.
- **Colour never carries meaning alone.** Every coloured cell or step also says what it means.

## Pitfalls

- **Dumping the whole question bank into round 1.** The form removes the friction that kept chat rounds small; keep them small anyway. Later groups depend on earlier answers, and the context you quote back is what makes the screens worth having.
- **Options without consequences.** A card that says only "Optimistic lock" is the chat experience with more pixels. The `consequences` line is the point.
- **Answering a user question in one sentence when the explainer was the problem.** If they had to ask, the screen did not explain enough. Fix the screen and re-ask.
- **Treating `waived` as unknown.** It is the user saying "not applicable". Put it in negative scope.
- **Writing `round-2.json`.** Two digits: `round-02.json`. The server lists only `round-NN.json`, and the body's `round` must match the number in the filename.
- **Explainer paths outside `docs/`.** The server refuses them. Keep docs under `<interview-dir>/docs/` and reference them as `docs/<file>`.
- **An HTML explainer that loads anything.** A stylesheet next to it, a web font, a CDN script: none of them load in the frame. Inline it, from the kit.
- **A picture on every decision.** A picture that repeats the text above it teaches the person to skip pictures. Draw one when seeing the options changes the choice.
- **Forgetting to tell the user the URL.** In headless or sandboxed sessions the browser does not open on its own.
- **Leaving the server running across interviews.** One server per interview dir; `stop` when the artefact is written.
- **A `wait` longer than the harness allows.** The default is an hour; a harness that caps a command at ten minutes kills it first. Pass `--timeout` under the cap and loop on exit code `124`.

## Verification

- `vinta-ai-maestro interview status --dir <interview-dir>` shows `server.alive: true` and the expected rounds with `answered` flags.
- `curl -s -H "Authorization: Bearer <token>" http://127.0.0.1:<port>/api/interview/rounds/1 | head` returns the round JSON you wrote (the token is the one in the printed URL); a `404` means the filename is wrong, a `422` that the file does not match the schema — the body names the field.
- The answers file validates against `interview-answers.v1` (`ajv validate -s schemas/interview-answers.v1.schema.json -d answers/round-01.json` when `ajv-cli` is available).
