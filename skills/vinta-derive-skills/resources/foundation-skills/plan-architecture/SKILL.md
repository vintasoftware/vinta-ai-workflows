---
name: plan-architecture
description: Decide and record a feature's architecture between its spec (and agreed prototype) and its implementation plan. Interviews the person first — in maestro's browser interview with Mermaid context, container, sequence, data-model and state diagrams, or in chat — then writes `ai-plans/<date>-<feature-kebab>/<date>-<feature-kebab>.architecture.json` (`architecture.v1`: context, components and boundaries, key flows, data model, ADR-style decisions with the options weighed, risks, open questions, traceability to the spec and prototype, build order) and its rendered `_ARCHITECTURE.md`. Hands it over for review on maestro's architecture page (comments on sections, items and diagrams, a chat the agent answers through `vinta-ai-maestro review wait|reply`) or in chat, until the person approves it. `plan-feature` then plans from the approved architecture instead of re-deciding it. Use when the user asks to "design the architecture", "decide how to build", "write an ADR / design doc" for a specced feature, or wants the technical decisions settled before the plan.
disable-model-invocation: true
---

# Plan Architecture

A spec says **what** and **why**. A plan says **in what order, by whom, with what tests**. Between them sit the decisions a plan otherwise makes silently, phase by phase: where the feature lives, which components it adds or changes, how data flows, what the data model becomes, and which of the options on each of those was chosen and why. This skill makes those decisions with the person, out loud, and records them in a document people can read, comment on and approve before anyone plans the work.

It is optional. A small feature can go from spec to plan. Use this step when a feature crosses a boundary, adds a store or a queue, changes a contract other code relies on, or has more than one reasonable shape.

## The files

Every feature has a folder under the plans directory (`ai-plans/` unless `.vinta-ai-workflows.yaml` sets `project.ai_plans_dir`), named `<date>-<feature-kebab>`. The spec already created it. The architecture goes beside the spec, with the same stem:

```
ai-plans/2026-12-01-order-tags/
  2026-12-01-ORDER_TAGS_SPEC.md                    ← input (create-spec)
  2026-12-01-order-tags.architecture.json          ← this skill writes it
  2026-12-01-ORDER_TAGS_ARCHITECTURE.md            ← rendered from the JSON, never edited
  2026-12-01-order-tags.architecture-review.json   ← the review: comments and conversation
```

- **The JSON is the source.** It follows `architecture.v1.schema.json`. When maestro hosts this session, the first message names a copy of the schema to read. Otherwise run `vinta-ai-maestro architecture schema` to print it.
- **The Markdown is rendered.** `vinta-ai-maestro architecture render <json>` writes it from the JSON. Run it after every edit and never edit the `.md` by hand. A project without maestro has no renderer. There, write the `.md` yourself, in the order the renderer uses: Summary, Context, Components, Key flows, Data model, Decisions, Risks, Open questions, Traceability, Build order.
- **The review file** is written by maestro's page and by `review reply`. Never edit it by hand.

## Inputs

- **The spec, always.** Read it whole before anything else. If there is none, stop and point at [create-spec](../create-spec/SKILL.md): an architecture without a spec decides answers to questions nobody asked.
- **The agreed prototype, when there is one.** A folder under the prototypes directory (`prototypes/` unless `prototype-lab.config.ts` says otherwise), with a `prototype.md` whose front matter says `status: Agreed`. Maestro's first message names it. Otherwise, when `.vinta-ai-workflows.yaml` has `integrations.prototype-lab: enabled` and a prototype's title matches the spec, ask once whether to design from it. Read `prototype.md`, every screen under `screens/` and `annotations.json`. The screens show which data each view needs, which states exist and which actions there are. Those are requirements on the components and the data model. The prototype is read-only here.
- **The codebase.** Before the first question, read what the feature touches: the modules and services it extends, the models it changes, the patterns the project already uses for the same kind of problem (a queue, a background job, a permission check, an API style), and the conventions written in `AGENTS.md`. When `ai-tools/skills/create-spec/resources/project-read.md` exists, follow it for how to read. Every component you name later carries the `paths` you opened, and every option you offer is one this project would build.

## Step 0 — Interview before drafting (NON-NEGOTIABLE)

The failure this skill exists to prevent is a confident design nobody chose. Every architectural decision with more than one reasonable answer is asked, with the options drawn and their consequences stated, before the document is written.

### The surface

**Hosted by maestro.** When your first message says maestro hosts this session (`VINTA_AI_MAESTRO_AUTHORING_SESSION` is set), the surface is the browser, and there is nothing to ask about it. Follow the **Hosted by maestro** section of `ai-tools/skills/interview-ui/SKILL.md`: no `interview start|wait|stop`, no chat or `AskUserQuestion` questions, and every turn ends with a status block.

**Otherwise**, when `ai-tools/skills/interview-ui/SKILL.md` exists, ask once via `AskUserQuestion`: *"Where do you want to make the architecture decisions?"*, with `In the browser (one decision per screen, with diagrams) (Recommended)` and `Here in chat`. The browser needs `vinta-ai-maestro` runnable from the project and a browser on this machine. When either is in doubt, say so and default to chat. Without the skill, interview in chat.

### What to ask, round by round

Each question below becomes one decision. In the browser, that is one decision in a round file (`interview-round.v1`). In chat, it is an `AskUserQuestion` with 2–4 options and the recommended one first. Skip a question only when the spec, the prototype or the codebase **settles** it. Then quote what settled it in the round's `intro` (or the batch's preamble) as "settled by the spec", "settled by the prototype" or "the project already does this in `path:line`".

**Round 1 — Context and boundaries.**

1. Where does the feature live? An existing service or module, a new module inside one, or a new deployable. Draw the context diagram of each option.
2. Which components does it add, change or remove? Offer the split you would make, plus one or two alternatives: fewer components, or one more boundary. Draw each as a container diagram.
3. Which external systems and teams does it touch, and through what? An API, an event, a shared database, a file.
4. For each new interface: its style (REST, RPC, event, function call) and who owns its contract.

**Round 2 — Data and flows,** with round 1's answers quoted back in `context`.

5. The data model. New entities, changed fields, where each lives, and which store holds it. Draw an `erDiagram` per option.
6. Each key flow from the spec's use cases (and the prototype's screens). Is it synchronous or asynchronous, and where does the work happen? Draw a `sequenceDiagram` per option.
7. Every state machine the spec names: where the state lives and who may move it. Draw a `stateDiagram-v2`.
8. Consistency. Which writes must be atomic together, and what happens on a partial failure? Covers idempotency, retries and duplicates.

**Round 3 — Cross-cutting,** with rounds 1 and 2 quoted back.

9. Permissions and tenancy: who may do what, and where the check sits.
10. Migration and rollout. Is the migration reversible? Is there a backfill, and is there a period where old and new code run together? Mark every one-way door.
11. Performance and scale: the volumes the spec states, the hot paths, and what is cached or indexed.
12. Observability: what is logged, measured and alerted, and what must never be logged (personal or health data goes in by id only).
13. What could go wrong (risks), and what is still unknown (open questions), with a default for each.

### How each decision looks

- **`context`** quotes what bears on the decision: the spec's words, the prototype's screens and states, earlier answers, and repo facts with `path:line`.
- **A diagram for every structural choice.** Put the Mermaid fence in `context` when one picture serves all options. Use an option-level `explainer` when each option has its own shape. One context diagram per placement option, or one sequence per flow option, lets the person compare shapes, not labels. Use an HTML explainer under `docs/` only when Mermaid cannot express the comparison: options side by side with a coloured trade-off table, or a before-and-after of a data flow. When `ai-tools/skills/interview-ui/resources/explainer-kit.html` exists, start from it.
- **`consequences` on every option** says what picking it does to the plan and to operations: a phase added, a migration that cannot be undone, a dependency on another team, a new thing to run in production.
- **Recommend one.** Mark the option you would pick with `recommended: true`, and say why in its `description`.
- **Every answered decision becomes an ADR** in `decisions[]`. Its options are the round's options. The chosen one is the answer, and its `interview` field is the decision id (`D5`). A `waived` answer means the decision does not apply: leave it out, or record it as out of scope in the summary. A `skipped` answer is an open question.

### The clarity loop and the read-back

After each round, look for gaps: contradictions, follow-ups one answer surfaces, and decisions another decision depends on. Write the next round for those. `replies[]` answers every question the person asked in the previous answers file. Re-ask any decision an answer could change.

The last round is a `kind: "readback"` round. `summary` is a short read-back of the architecture: its placement, its components with their changes, the key flows, the data model, every decision with the chosen option, and the biggest risk. Lead it with the container diagram. It has one `confirm` decision with `Looks good`, `Some corrections (I'll list)`, `More to clarify` and `Stop, rethink`, and `allow_other: true`. Write the document only after `Looks good`. In chat, the read-back is a message followed by an `AskUserQuestion` with the same four options.

## Write the document

Fill `architecture.v1` from the interview, the spec, the prototype and the code. Nothing in it is invented: an unverified assumption is an open question or a risk.

- **`id`** is the feature folder's name. **`title`** is `<Feature> — architecture`. **`status`** is `draft` until the person approves the document.
- **`inputs`** holds the spec's repo-relative path, plus the prototype folder when there is one.
- **`summary`**: three to six sentences on the shape of the solution and the two or three decisions that matter most.
- **`diagrams[]`** holds every diagram once. Sections point at diagrams by `id`, and the renderer and the review page draw them from there. At minimum include a `context` diagram and a `container` diagram. Add a `sequence` diagram per key flow, a `data` diagram when entities change, and a `state` diagram per state machine. Mermaid rules that keep diagrams rendering:
  - quote labels with spaces or punctuation, as in `A["Tag service"]`;
  - write no HTML in labels;
  - use one diagram per fence;
  - put `flowchart LR` or `flowchart TB` first;
  - group with subgraphs, and name a boundary after the system or service it is.
- **`components[]`**: one entry per box in the container diagram that this feature cares about. **`change`** says what the feature does to it. Every `new`, `changed` or `removed` component must be built by some phase of the plan, and `plan-feature` is checked for that. `responsibility` says what it owns *and what it does not*. `paths` are the files or globs you read, or the ones it will create, following the project's layout.
- **`flows[]`**: one per key use case. `covers` names the spec's use case or acceptance scenario, and the prototype screen it realizes.
- **`data_model`**: entities with each field's `change`, the invariants, and every migration. A migration with `reversible: false` is a one-way door; say why.
- **`decisions[]`**: ADRs `AD1`, `AD2`, …, one per answered architectural decision, plus any decision the codebase forced on you (`context` says which file forced it). `options` lists every option weighed, at least two, each with its pros and cons. An `accepted` decision marks exactly one option `chosen`. `reversibility: one_way` when undoing it later costs a migration, a contract break or lost data.
- **`risks[]`** and **`open_questions[]`**: each open question has the default the plan will assume, and who can answer it.
- **`traceability[]`** maps every spec use case and acceptance scenario, and every prototype screen, to the ids that realize it. A use case with no entry here is a gap in the design: go back and ask about it.
- **`build_order[]`**: which components must exist before which. `plan-feature` reads it as the skeleton of its waves.

Ids are unique across the whole document. Keep them short and stable, because the review anchors comments on them and the plan cites them.

## Validate and render

```bash
vinta-ai-maestro architecture validate ai-plans/<folder>/<id>.architecture.json
vinta-ai-maestro architecture render ai-plans/<folder>/<id>.architecture.json
```

`validate` checks the document against the schema and the cross-references the schema cannot express:
- ids are unique;
- every `diagram`, `depends_on`, `affects`, `blocks`, `addressed_by` and `build_order` reference resolves;
- a section's diagram is of the right kind;
- an accepted decision has exactly one chosen option.

Fix every issue it lists. `render` writes the `_ARCHITECTURE.md` beside the JSON, and prints its path. Run both after every edit.

## Review the architecture with the human

Once the document validates, hand it over for review. Ask with `AskUserQuestion`: header `Review`, question "The architecture is written: `<json path>`, rendered to `<md path>`. How do you want to review it?" Offer `Review page (Recommended)` when maestro is installed, `Review here in chat`, and `Done for now`.

**Hosted by maestro.** When maestro hosts this session, don't ask. The review happens on maestro's architecture page, which it opens once your `DONE` holds. The session then becomes the architecture's reviewer:

1. Maestro's next message says the review is open. Post one opening message with `review reply`, covering:
   - what the architecture decides;
   - the one-way doors;
   - the two or three decisions you are least sure of.

   Then end the turn with `status: AWAITING_REVIEW`.
2. When the person sends something, your next turn carries the JSON object `review wait` would print, with `kind: "messages"`. Handle each comment as below, then end with `status: AWAITING_REVIEW`.
3. On `kind: "approved"`, set `"status": "agreed"` in the JSON, render again, and end with a bare `status: DONE`.

**The review page** (outside maestro's hosting). Serve it in the background and give the person the URL it prints, which carries the page's access token: put it in your reply and nowhere else. If maestro's `ui` is already running for this project, `review open` prints a route (`#/architectures/…`) instead of a URL and exits. Tell the person to open that route in the maestro page they already have open, and never stop their `ui`.

```bash
vinta-ai-maestro review open ai-plans/<folder>/<id>.architecture.json
vinta-ai-maestro review reply ai-plans/<folder>/<id>.architecture.json --as <your harness> -m "…"
vinta-ai-maestro review wait ai-plans/<folder>/<id>.architecture.json --timeout 110
```

These are the same commands and the same loop as `plan-feature`'s "Review the plan with the human", pointed at the `.architecture.json`. A comment's `anchor` names one of:
- the whole architecture;
- a `section` (`components`, `decisions`, …);
- an `item` (`{section, id}`, such as a component or an ADR);
- a `diagram` (`{id}`).

Its `where` says which in words.

**Handle each comment:**

- **It asks for a change you agree with:** edit the JSON, validate, render, and answer on the thread with what changed. Add `--resolve` only when the edit fully does what was asked.
- **It changes a decision:** update the ADR. The newly chosen option is `chosen`, and the old choice stays among the options with its cons. Update everything the decision `affects`, and say on the thread what else moved.
- **It asks a question, or you disagree:** answer on the thread without `--resolve`. Give your reasoning and what their way would cost.
- **It needs the person's call:** ask in the conversation, with the options and your recommendation.

**Review in chat.** Read the architecture back: the container diagram, the components with their changes, every decision with its choice, the one-way doors, the risks and the open questions. Then ask `AskUserQuestion`: "Anything to change before the architecture is agreed?", with `Looks good (Recommended)`, `Some corrections` and `Stop, rethink`. On `Looks good`, set `status: agreed` and render.

## Hosted by maestro

When maestro hosts the session, the rules in `interview-ui`'s **Hosted by maestro** section hold, and so do these:

- **Write only under the plans directory and the interview directory.** The spec, the prototype and the code are read-only here.
- **Your `DONE` lists both files:**

  ```
  status: DONE
  artifacts:
    - ai-plans/2026-12-01-order-tags/2026-12-01-order-tags.architecture.json
    - ai-plans/2026-12-01-order-tags/2026-12-01-ORDER_TAGS_ARCHITECTURE.md
  ```

  Maestro checks the claim:
  - the JSON is inside the plans directory and parses under `architecture.v1`;
  - it passes `validate`'s checks;
  - its inputs exist;
  - the `.md` is exactly what `render` writes.

  A claim that fails comes back by location. Fix it and end the turn again.
- **While the architecture is under review,** end every turn with `status: AWAITING_REVIEW`. After the approval, end with a bare `status: DONE`. Maestro checks that the document says `agreed` and that the `.md` was rendered again.

## After approval

The architecture is an input to [plan-feature](../plan-feature/SKILL.md). Its **When an architecture is given** section says how the plan follows it:
- each phase names the component and decision ids it builds;
- Guiding Decisions cite the ADRs;
- `build_order` seeds the waves.

On maestro, **Generate plan** on the approved architecture starts that session with the spec, the prototype and the architecture as inputs. In a terminal, invoke `plan-feature` and name the `.architecture.json`.

A change to an agreed architecture is a new review round on the same file: set `status` back to `draft`, revise, and get it approved again. A plan already written from it needs `amend-plan`.

## What to avoid

- **Designing before asking.** A structural decision with more than one reasonable answer is a decision in a round, not a sentence in the summary.
- **Options without pictures.** "Separate service" and "module in the monolith" are labels until each is drawn as a container diagram.
- **Options the project would never build.** Read the code first. An option that ignores the project's existing queue, job runner or API style wastes the person's attention.
- **Re-deciding the spec.** Scope, use cases and acceptance belong to the spec. A gap you find there is an open question, or a note for the person to update the spec. It is not a silent redesign.
- **Planning the work.** Phases, crew, gates and estimates belong to `plan-feature`. `build_order` is a dependency hint, not a schedule.
- **Editing the Markdown.** It is rendered. Edit the JSON.
- **One ADR per trivial choice.** An ADR is for a choice with real alternatives and consequences. Naming, formatting and local implementation detail go to the plan.

## Checklist

- [ ] Spec read whole; prototype read (when there is one); the code the feature touches read, with `path:line` evidence for each component.
- [ ] Interview run in rounds, each structural decision drawn, consequences on every option, and the read-back confirmed before writing.
- [ ] `ai-plans/<folder>/<id>.architecture.json` written: `status: draft`, `inputs` set, a context diagram and a container diagram at least.
- [ ] Every answered decision is an ADR with ≥2 options, pros and cons, exactly one chosen, and its reversibility stated.
- [ ] Every spec use case and acceptance scenario (and every prototype screen) appears in `traceability`.
- [ ] `vinta-ai-maestro architecture validate` passes, and `render` wrote the `_ARCHITECTURE.md`.
- [ ] Review done on the page or in chat; on approval, `status: agreed` and rendered again.
