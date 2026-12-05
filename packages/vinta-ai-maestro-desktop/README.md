# vinta-ai-maestro-desktop

Maestro Desktop: one app per computer for many projects. It supervises one
`vinta-ai-maestro ui` per open project, lists what is waiting on you across
them, and raises native notifications. Tauri 2; the Rust side is thin, and each
project's page is the one its `ui` serves. Private: it ships as an app, not as
an npm package. The contract with maestro is in [maestro's SPEC](../vinta-ai-maestro/SPEC.md) §10,
§11 and §13.5.

## Layout

| Path | What it is |
|---|---|
| `src/` | The app's own window (React, `vinta-design-system`): Waiting on you, the project list, a project's details and check, settings. `src/bridge.ts` is everything it asks of Rust, plus a made-up stand-in for a plain browser and the tests. |
| `src-tauri/src/supervisor.rs` | Starts `ui --notify off --handshake-fd 1` per project, reads the handshake line from its stdout, stops it with SIGTERM. |
| `src-tauri/src/attention.rs` | Reads a project's `/api/attention/events` with its read-only attention token; notification text is maestro's fixed vocabulary plus ids. |
| `src-tauri/src/env.rs` | The login shell's environment, read once, so agents' CLIs and version managers are on `PATH`. |
| `src-tauri/src/runtime.rs` | Which Node and maestro to run: the bundled `runtime/`, an override, or (debug builds) this workspace's source. |
| `src-tauri/src/registry.rs` | The project list: paths, names, last opened, where each project's `ui` runs (local, WSL, remote), the notification-detail choice. Nothing else. |
| `src-tauri/src/wsl.rs` | WSL projects: lists the distros, reads the distro from a `\\wsl.localhost` path, copies the Linux runtime into the distro, starts and stops `ui` inside it through `wsl.exe`, every value as an argument, and reads `.wslconfig`'s idle setting for the close warning. |
| `src-tauri/src/remote.rs` | Remote projects: accepts only a loopback address with a token, and checks that a `ui` answers there. |
| `src-tauri/src/ui_api.rs` | The operator routes the app calls on a `ui`: a one-time link for Open in browser, the live-run count for the WSL close warning, and the running prototype viewers, so a link to one opens in the app. |
| `src-tauri/src/notifier_record.rs` | `~/.vinta-ai-maestro/notifier.json`: the app's pid and its open projects, so their run jobs stay quiet. |
| `src-tauri/src/lib.rs` | State, commands, tray, project and prototype windows. |
| `scripts/stage-runtime.mjs` | Stages Node 22, maestro's build and the `vinta-ai-workflows` installer into `runtime/` for bundling. |

## Where the tokens are

A `ui`'s operator and attention tokens arrive over the child's stdout pipe and
stay in the Rust process. A project's page opens in a window of its own, which
gets the operator token from an initialization script that runs only on that
`ui`'s origin; a link out of the page opens in the browser, never in that
window. The app's own window, the only one granted the app's commands, never
holds a token. Nothing prints a token or writes one to disk.

The one link out of the page that stays in the app is a prototype viewer's,
such as **Open prototype**: when the link's origin is the loopback server of a
running `build-prototype` session, as the project's `ui` reports it, the
viewer opens in the project's prototype window. That window gets no token and
no app commands; the viewer's Maestro tab carries its own scoped token (maestro
SPEC §22.4). Any other link out of the viewer opens in the browser.

**Open in browser** never puts the token in a URL either. The app asks the
project's `ui` for a one-time link (`/open/<ticket>`, good once and for a
minute) and hands that to the operating system. Opening it puts the token in
that browser tab's own `sessionStorage` (maestro SPEC §10).

A remote project's token is pasted, not handed over: the person copies the line
the remote `ui` printed. It is held in memory like the others and is never
written to the project list, so after the app restarts the address is pasted
again. Only a loopback address is accepted, so the app never talks to a `ui`
whose bind was widened past 127.0.0.1.

## Projects in WSL and on other machines

- **WSL.** On Windows, **Add WSL project** lists your distros and takes the
  project's Linux path; adding the folder through `\\wsl.localhost\<distro>\…`
  does the same. The app runs
  maestro inside the distro on a Linux runtime the Windows installer carries
  (`runtime-linux/`, staged by the release workflow's `linux-runtime` job and
  bundled by `scripts/release-config.mjs`), copied into
  `~/.local/share/vinta-ai-maestro/<version>/` on first use. If Windows cannot
  reach the `ui`'s port, the app says which WSL networking setting to look at.
  Closing a WSL project that still has runs going warns first: once the app
  stops holding the distro open, WSL may stop it when idle, and the runs with
  it (they resume when the project opens again). Setting
  `instanceIdleTimeout=-1` under `[general]` in `.wslconfig` turns the warning
  off. The WSL code is unit-tested on every OS; driving a real distro needs a
  Windows machine.
- **Remote.** Start `vinta-ai-maestro ui` on the other machine, forward its port
  (`ssh -N -L 47123:127.0.0.1:47123 devbox`), then **Add remote project** and
  paste the line it printed. The app starts nothing there; closing disconnects.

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

### Driving the app from a test

The `e2e` cargo feature lets [vinta-e2e](../vinta-e2e/README.md) drive the
window: WKWebView has no automation port, and tauri-driver does not run on
macOS. It is for debug builds only, and a release build with it does not
compile.

```bash
pnpm tauri build --debug --no-bundle --features e2e
```

Such a build serves a driver only when `VINTA_AI_MAESTRO_DESKTOP_E2E` names a
file. It listens on `127.0.0.1` at a free port and writes `{port, token, pid}`
there, readable by the owner only. Every request carries the token as a bearer
token. It can list the app's windows (the main one, `project-<id>`,
`prototype-<id>`), run a script in any of them and return its result, load a
URL in one through its own navigation rules, read and place one (the placed
window is the only one kept on top, for the screen recording), quit the app,
and answer the next folder picker in place of the native panel. With it on:

- `VINTA_AI_MAESTRO_DESKTOP_DATA_DIR` moves the app's project list and settings
  out of the user's own.
- `VINTA_AI_MAESTRO_DESKTOP_NODE` and `VINTA_AI_MAESTRO_DESKTOP_CLI` pick the
  maestro build, as in any build, and `VINTA_AI_WORKFLOWS_CLI` then picks the
  installer the page's install step runs.

## Building

```bash
pnpm run stage --node /path/to/node22
```

```bash
pnpm tauri build
```

`stage` refuses a Node that is not 22 and a maestro whose version differs from
the app's. It stages maestro's production dependencies as real directories,
because Tauri copies resources without their symlinks, and refuses any link it
cannot drop. It replaces `runtime/` each time, and `--dry-run` prints the plan.
Each platform's build machine stages its own, because maestro's native modules
are installed for the platform that stages them.

## Releasing

The app, maestro and the skills installer share one version
([`scripts/lockstep.mjs`](../../scripts/lockstep.mjs) sets and checks it in every
manifest; `tauri.conf.json` reads it from this `package.json`). The release tag
that publishes the npm packages also runs
[`maestro-desktop-release.yml`](../../.github/workflows/maestro-desktop-release.yml).
Per platform it:

1. stages the runtime;
2. signs the runtime's nested code (`scripts/sign-runtime.mjs`): on macOS each
   Mach-O one by one with the hardened runtime, `node` with
   `src-tauri/node.entitlements.plist`; on Windows `node.exe` and the `.node`
   files;
3. writes `src-tauri/tauri.release.json` from CI secrets and variables
   (`scripts/release-config.mjs`), so no key, endpoint or signing command is
   committed;
4. builds a `.dmg`, an NSIS installer, an AppImage and a `.deb`;
5. attaches them to the version's GitHub release (the one the release tag
   announces; created as a draft if it does not exist yet).

A pull request that touches the pipeline runs the same builds without
attaching anything, and `workflow_dispatch` with a `tag` rebuilds and attaches
a release's installers from any ref.

Each piece that needs an account turns itself off when its secrets are missing,
and the installers are then unsigned. The workflow's header lists the secrets.
Every script has a `--dry-run`.

**Updates** are Tauri's updater, compiled in only with the `updater` cargo
feature, which the release build turns on when it has an updater key. An update
is verified against the public key before it installs, and it installs only when
the person asks, from Settings, because the app restarts.

**Open before the first signed release:**

- An Apple Developer ID certificate and a notarization login.
- An Artifact Signing (Azure) account for Windows.
- An updater key pair.
- A host for the update manifest that the app can read without credentials.
  This repository is private, so its release downloads are not that host.

## Setting a project up

The runtime carries the `vinta-ai-workflows` installer (it has no
dependencies), and each `ui` gets its path as `VINTA_AI_WORKFLOWS_CLI`. A project
without the bootstrap skills opens, and its New feature page offers to install
them: it shows what the installer would copy (`install --copy --dry-run`) and
writes only when you confirm. The hosted setup session then interviews you
(maestro SPEC §21.6).

## Not done yet

- A notification click does not open its project: the notification plugin has
  no click callback on desktop. Waiting on you does.
- The prototype's own setup screens. A project that needs setup opens anyway,
  and its page installs the bootstrap skills and runs the hosted bootstrap
  (maestro SPEC §21.6).
- The WSL close warning covers **Close project** only. Quitting the app from
  the tray closes every project without it.
- A remote project whose `ui` restarts stays listed as open until it is closed
  and connected again with the new address.
- Writing the update manifest (`latest.json`) to the update host: it waits for the host.
