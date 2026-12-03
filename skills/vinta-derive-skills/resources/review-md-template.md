# Review standard

This is the standard a reviewer applies to a change in this project. The [thermo-nuclear-review-loop](ai-tools/skills/thermo-nuclear-review-loop/SKILL.md) skill's reviewer reads this file instead of the skill's built-in standard; so does every phase review that `implement-plan` and `amend-plan` run.

Apply both of these:

1. **The Review Standard section of [ai-tools/skills/thermo-nuclear-review-loop/SKILL.md](ai-tools/skills/thermo-nuclear-review-loop/SKILL.md), in full**: its stance, evidence bar, what to review, preferred remedies, output, pass-two rules and approval bar. Read it there rather than from memory.
2. **The project rules below.** They add to that standard and never relax it. A violation is a blocker, held to the same evidence bar as any other finding.

Edit the project rules freely: they are this project's, and a refresh of the skills never rewrites this file.

## Project rules

### Test a reachable change through its entry point

A change that a person or a client reaches must have a test that enters through the framework's own request or command entry point. That covers a page, a form, a route, an endpoint, a CLI command and a webhook. A test that calls only the internal function behind the entry point does not count.

Examples of a test that does count:

- a request through React Router's or Remix's request handler built from the app's server build, or against the built server;
- Django's or Flask's test client;
- a Rails request spec;
- Phoenix's `ConnTest`;
- `supertest` against an Express or Nest app;
- the CLI's `main` run with real arguments.

The request goes through the route tree the server runs, every route in it included. A route table the test assembles by hand does not count: it tends to leave out routes the framework adds on its own, such as React Router's root route, and those decide which action a request lands on.

The test covers every state in which a different route answers. The empty or first-run screen often renders the same control from another route than the populated screen does, so it needs its own test.

Why: wiring bugs live in the routing layer. Examples are a form that posts to a route with no action (a form in a pathless layout lands on the nearest route with a path, not on the layout), an index route reached without its marker, a method the route does not accept, or middleware that turns the request away. A test that calls the helper directly passes straight by all of them. Unit tests of the helpers are welcome too; they just are not this test.

When the change has no such test, raise a finding. Name the entry point, the state and the test to add.
