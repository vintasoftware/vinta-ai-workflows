# Visual decisions

A picture lets the person see what they are deciding instead of reading about it. In create-spec the audience is product, design and engineering leads deciding a feature's shape, so a picture shows **what the person using the feature would see, wait for or lose**, not the mechanism behind it.

This file says which decisions get a picture and which form it takes. How an HTML explainer is built (the size and width limits, light and dark mode, no network) is in `ai-tools/skills/interview-ui/SKILL.md`, under **HTML explainers**. The patterns named below (**Evidence**, **Side by side**, **Comparison table**, **Before and after**, **Annotated mock-up**, **Lanes**) are in `ai-tools/skills/interview-ui/resources/explainer-kit.html`. Both exist only when the interview-ui skill is installed, which is also the only time the browser surface runs.

## Which decisions get one

Every decision that matches a row gets the picture in that row. A decision that matches no row gets none.

| The decision is about | Show | Form |
| --- | --- | --- |
| Something the project already has (group X) | The request next to what the project does today, each with its source, then the options side by side | HTML: kit **Evidence** + **Side by side** |
| Reusing an existing component or screen versus building a new one | The existing one as it looks today next to the proposed change, with what changes outlined | HTML: kit **Before and after** |
| Two to four options weighed on the same criteria (entry points, audiences, rules) | A table, options as columns, criteria as rows, each cell coloured **and** worded | HTML: kit **Comparison table**, or a Markdown table when colour adds nothing |
| A journey or flow (C1, C2) | The steps and branches | Mermaid `flowchart` in `context` |
| States and transitions (D1) | The lifecycle, forbidden transitions marked | Mermaid `stateDiagram-v2` in `context` |
| Two actors or systems in order: retries, idempotency, concurrency (D3, D4) | The exchange, one branch per option, plus a table of each option's outcome | `.md` explainer: Mermaid `sequenceDiagram` + Markdown table |
| A case nobody has designed: an error, an empty state, a conflict (D2) | The screen the person would land on, tagged **Not designed**, with numbered pins on what the decision settles | HTML: kit **Annotated mock-up**, `.ghost` |
| Words the person reads (an error, a notice, an email subject) | Today's text, verbatim, next to the proposed text | HTML: kit **Before and after**, or a two-row Markdown table |
| Something that unfolds over time: a long job, an expiry, a reminder (D5) | One lane per path, from what the person does to what they see, the bad ending marked | HTML: kit **Lanes** |
| What v1 covers and what it leaves out (F1, F2) | A coverage table: each item in or out, with the reason | Markdown table, or kit **Comparison table** |

No picture for the problem narrative (A), the hypothesis and its signal (B), acceptance scenarios (E), alternatives (G), deadlines (H) or risks (I), unless one of the rows above applies. A picture drawn to fill the space repeats the text above it and teaches the person to skip pictures.

## Where it goes on the decision

- **`context`**: what is true now. Quoted answers, the evidence, and a Mermaid diagram of a flow or a state machine. Keep it short enough to read before the options.
- **Decision `explainer`**: the comparison the options need to be weighed: an HTML pattern, or a `.md` file with a table and a sequence diagram. One explainer per decision.
- **Option `explainer`**: what one option would look like, when the person needs to see it before picking it. A short Markdown note, a small Mermaid diagram, or a narrow HTML mock-up. The page shows it behind **Show details** on the option card, about 330 px wide: no wide tables there.

## Rules for every picture

- **Tag what a mock-up shows** with the kit's state tag: **Today** (read from the code or a screenshot), **In design** (copied from a design file, with its own words and buttons, in its own order), **Proposed** (what an option would add), **Not designed** (an illustration of a missing case, not a design proposal; say so in the caption).
- **Invented data only.** No real customer, person or record. Use `example.com` addresses and obviously made-up names.
- **Quote text as verbatim only if you read it** in the code or the design. Otherwise say it is a paraphrase.
- **The product's look only from what you read.** The kit draws in a neutral style. To draw a screen in the product's colours, override the kit's `--accent`, `--ok`, `--warn` and `--bad` (and `--radius`) with values from the project's theme tokens or design file, and name the source in the caption. Never make up a value: an invented colour passes for the product's.
- **Colour never carries meaning alone.** Every coloured cell or step also says what it means in words or with a symbol.
- **The evidence line keeps its paths.** File paths belong in the **Evidence** pattern's source lines and in `context`. The decision `title` and the option labels stay in the person's words.

## In chat

The terminal draws neither HTML nor Mermaid. The same decisions keep their substance:

- Put the evidence in the question text: one line on what the project does today, with its `path:line`.
- When the harness's question tool shows a per-option preview (Claude Code's `AskUserQuestion` has a `preview` field on each option), put that option's Markdown table or a small text sketch of the screen there.
- Otherwise send the comparison as a short Markdown table in the message just before the question.
