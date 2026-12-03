# vinta-ai-maestro-desktop

Maestro Desktop: one app per computer for many projects. It supervises one
`vinta-ai-maestro ui` per open project, lists what is waiting on you across
them, and raises native notifications. Tauri 2; the Rust side is thin, and each
project's page is the one its `ui` serves. Private: it ships as an app, not as
an npm package. The design it follows is the `desktop-projects` prototype in
[`packages/vinta-maestro-desktop`](../vinta-maestro-desktop/README.md), and the
contract with maestro is in [maestro's SPEC](../vinta-ai-maestro/SPEC.md) §10,
§11 and §13.5.

## Layout

| Path | What it is |
|---|---|
| `src/` | The app's own window (React, `vinta-design-system`): Waiting on you, the project list, a project's details and check, settings. `src/bridge.ts` is everything it asks of Rust, plus a made-up stand-in for a plain browser and the tests. |
| `src-tauri/src/supervisor.rs` | Starts `ui --notify off --handshake-fd 1` per project, reads the handshake line from its stdout, stops it with SIGTERM. |
| `src-tauri/src/attention.rs` | Reads a project's `/api/attention/events` with its read-only attention token; notification text is maestro's fixed vocabulary plus ids. |
| `src-tauri/src/env.rs` | The login shell's environment, read once, so agents' CLIs and version managers are on `PATH`. |
| `src-tauri/src/runtime.rs` | Which Node and maestro to run: the bundled `runtime/`, an override, or (debug builds) this workspace's source. |
| `src-tauri/src/registry.rs` | The project list: paths, names, last opened, the notification-detail choice. Nothing else. |
| `src-tauri/src/notifier_record.rs` | `~/.vinta-ai-maestro/notifier.json`: the app's pid and its open projects, so their run jobs stay quiet. |
| `src-tauri/src/lib.rs` | State, commands, tray, project windows. |
| `scripts/stage-runtime.mjs` | Stages Node 22 and maestro's build into `runtime/` for bundling. |

## Where the tokens are

A `ui`'s operator and attention tokens arrive over the child's stdout pipe and
stay in the Rust process. A project's page opens in a window of its own, which
gets the operator token from an initialization script that runs only on that
`ui`'s origin; a link out of the page opens in the browser, never in that
window. The app's own window, the only one granted the app's commands, never
holds a token. Nothing prints a token or writes one to disk.

## Developing

```bash
pnpm install
pnpm --filter vinta-ai-maestro-desktop tauri dev
```

A debug build runs this workspace's maestro source with the `node` on your
login shell's `PATH` (Node 22 or later). `pnpm dev` alone serves the window in a
browser against made-up projects.

## Checks

```bash
pnpm run typecheck && pnpm test
```

```bash
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets && cargo test --manifest-path src-tauri/Cargo.toml
```

The smoke test starts a real `ui` on a temporary repository, reads its
handshake and attention snapshot, and checks that the attention token is
refused on an operator route:

```bash
cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored
```

## Building

```bash
pnpm run stage --node /path/to/node22
```

```bash
pnpm tauri build
```

`stage` refuses a Node that is not 22 and a maestro whose version differs from
the app's: the app, maestro and the skills installer ship in lockstep. It
replaces `runtime/` each time, and `--dry-run` prints the plan. Each platform's
build machine stages its own, because maestro's native modules are installed for
the platform that stages them. Signing, notarization and the updater are not set
up yet.

## Not done yet

- A notification click does not open its project: the notification plugin has
  no click callback on desktop. Waiting on you does.
- WSL projects, remote projects over a tunnel, and setting a project up from the
  app (the prototype's setup flow).
- Signed, notarized installers and updates.
