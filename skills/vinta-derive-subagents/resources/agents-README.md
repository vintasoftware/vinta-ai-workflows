# Sub-agents

Canonical, vendor-agnostic definitions of this project's sub-agents. `ai-tools/scripts/setup-ai-tools.mjs` reads every `*.yaml` here and writes the per-vendor copies: `.claude/agents/<name>.md`, `.cursor/agents/<name>.md`, `.github/agents/<name>.agent.md` and `.codex/agents/<name>.toml`, for the vendors the project uses. Edit the YAML, never the generated copies: the next setup run overwrites them.

| Agent | Access | Used for |
|---|---|---|
<!-- One row per YAML in this directory. -->

## Schema

The full contract is [`sub-agent.v1.schema.json`](https://unpkg.com/vinta-ai-workflows/schemas/sub-agent.v1.schema.json) from the `vinta-ai-workflows` package.

```yaml
# yaml-language-server: $schema=https://unpkg.com/vinta-ai-workflows/schemas/sub-agent.v1.schema.json
schema_version: 1             # required
name: <kebab-case>            # required, matches the filename stem
description: <text>           # required; folded or literal block
access: read-only | read-write   # required; drives each vendor's default tools / sandbox
claude-tools: <comma list>    # optional; overrides the Claude Code default for the access class
overrides:                    # optional, per vendor
  claude:   { tools: ... }
  cursor:   { model, readonly, is_background }
  copilot:  { tools: [...], model, user-invocable, disable-model-invocation }
  codex:    { sandbox_mode, model, model_reasoning_effort }
body: |                       # required; the agent's instructions, as Markdown
  ...
```

Every `read-write` agent's body carries a **When you need a human decision** section that returns `status: NEEDS_INPUT` with a `questions:` block, in the shape of **Asking the human** in the root `AGENTS.md`. Sub-agents cannot ask the human directly.

## Adding an agent

1. Create `ai-tools/agents/<name>.yaml` and add its row to the table above.
2. Run `setup:ai-tools` with the project's package manager, or `node ai-tools/scripts/setup-ai-tools.mjs`.
3. Commit the YAML and the generated vendor copies.
