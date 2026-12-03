# A desktop app for `vinta-ai-maestro`: OS notifications and a standalone multi-project app

*Written 2026-12-03 against the `feat/mermaid-validation` stack (maestro 0.10.0). This is an evaluation, not an implementation. Web sources are listed at the end, all accessed on 2026-12-03.*

## Summary

**Revised 2026-12-03 after the user set the scope.** The desktop app is a **standalone application, installed once per machine rather than per project.** It moves between several projects and runs sessions in each one, and every session uses that project's own skills.

**Recommendation:**
1. First fix the notification channel maestro already has, and add an attention API (phases 1–2). Both help CLI users today, and they are the feed the app needs.
2. Then build **Maestro Desktop on Tauri with a bundled Node runtime** (phase 3). It is a shell that supervises one existing `ui` process per open project, runs it on the bundled Node, and shows the existing page. It is also the single OS notifier for every project it supervises.

Notifications are no longer the whole reason for an app. They come free with the app. The first version of this document recommended against a desktop app; that verdict was for an app bolted onto a per-project install, and it is kept in §2.4 as the list of costs this scope now has to pay.

The question assumes that a person learns an agent needs them only by looking at the page. That is mostly true in practice, but it is not because the design lacks OS notifications. SPEC §9.1 already requires two channels: a browser channel and an OS channel fired by the daemon. Both exist in code. What's wrong is their coverage and their reach:

- The OS channel fires for only two of the moments that need a person: a pipeline pause and a failed phase. An agent's own question, a run that finished, and every authoring step never reach the OS. Authoring steps are an interview round, a spec, prototype, architecture or plan waiting for review, and a stalled session.
- On macOS the OS channel goes through `osascript`, which recent macOS attributes to Script Editor. It is silent until Script Editor is allowed to notify, and a click on it opens nothing. On Windows it does nothing at all.
- The browser channel has a fresh origin on every `ui` start, because `--port` defaults to 0. Notification permission and the inbox are both per origin, so they reset every time.

Closing those gaps takes days, not weeks. It adds no dependency, needs no signing, and reaches the remote-box setup SPEC §4 was designed around. The same fixes produce the attention feed the desktop app consumes.

The plan (details in §4):

| Phase | Ships | Cost | Needs signing |
|---|---|---|---|
| 1 | One attention model in the daemon. The OS channel covers every moment that needs a person and gains Windows. A stable `ui` port. A `notify --test` check in `doctor`. | ~3–5 days | No |
| 2 | `GET /api/attention`, a server-sent event stream and a read-only attention token. A PWA manifest for people who stay in the browser. | ~2–4 days | No |
| 3a | **Maestro Desktop** (Tauri + bundled Node), see below. | ~4–5 weeks, including webview QA on three engines | — |
| 3b | Signing, notarization and auto-update pipeline | ~1 week + Apple and Microsoft accounts | Yes |
| 3c | WSL projects, bootstrapping a project from the app, remote projects over a port-forward, and splitting the prototype-lab tab out of maestro | ~3–4 weeks | — |
| M | Mobile push, opt-in per device: the B′ sink on Expo push, payloads encrypted end to end, a Notification Service Extension in the companion app (§3.1). It needs phase 2's feed and the mobile app's pairing. | ~1–2 weeks across the daemon and the app | The companion app's own store signing |

Phase 3a covers:
- a project switcher;
- one supervised `ui` per open project;
- the existing UI in a window per project;
- an aggregated "Waiting on you" home;
- a tray icon with the unread count;
- native notifications under its own name;
- login-shell environment resolution;
- a per-project compatibility check.

**Decisions recorded on 2026-12-03:**
- A signed, distributed desktop artifact **is in scope**. The user first chose a Tauri menu-bar helper, then widened the scope to a standalone multi-project app. That helper is folded into the app's tray icon and is no longer a separate product.
- Notification text defaults to **the kind of event plus node and run ids**, today's `node p3: waiting for the operator` shape. The security notes below are updated to match.
- **Runtime: Tauri with a bundled Node 22.** The evaluation recommended Electron; the user chose Tauri. §4 phase 3.4 keeps the comparison and lists what this choice needs.
- **The app's maestro is the only maestro.** Projects stop pinning `vinta-ai-maestro`. The prototype-lab tab moves to a small package with no native code, and the app checks each project for compatibility.
- **Linux ships as a first-class target** in the first release. WebKitGTK passing the UI QA is a release gate, not a best-effort item (§4 phase 3.9).
- **Maestro and the app release in lockstep.** Every maestro release is also an app release, and both carry the same version (§4 phase 3.9).
- **WSL projects are supported** from the first release (§4 phase 3.7).
- **The app bootstraps an unprepared project** (§4 phase 3.8).
- **An agent's question notifies a person only once the run coordinator leaves it to them.** Maestro has no event for that today, so phase 1 adds one (§4 phase 1, step 2).
- **Mobile relay: A + B, with B′ (Expo push) first.** No relay by default. Each device can opt in to pushes that are encrypted end to end, sent through Expo's push service now, and through a Vinta gateway later if needed (§3.1).

---

## 1. How maestro works today

### 1.1 Processes

SPEC §4 splits maestro into processes that live independently:

- **A run is a detached background job** (`run --foreground`, `src/job/`). It has its own loopback API and token, and writes `runs/<id>/job.json` (mode `0600`) so other processes can find it. Its scheduler and executor are where a run's events happen.
- **`vinta-ai-maestro ui`** (`src/cli/serve.ts`) serves the React app and the journal for every run in one project (`--repo`). It forwards a live run's `/api/runs/<id>/*` and `/ws?run=<id>` to that run's job, swapping its own token for the job's (`src/daemon/proxy.ts`). It also **hosts authoring sessions**: create-spec interviews, specs, prototypes, architecture and plans (`AuthoringHost`, SPEC §21–23). Those exist only while a `ui` is up. On restart, a live session is marked `interrupted` with reason `ui_restarted`.
- `ui` writes `.vinta-ai-maestro/ui/<pid>.json` holding the pid, version and start time. It deliberately holds no URL and no token.

There is one `ui` per project, and no process sees every project.

### 1.2 How `ui` starts, and the token

- `ui` binds `127.0.0.1` by default. `--host` is explicit and comes with a warning (SPEC §11).
- **`--port` defaults to 0, an OS-assigned port.** Every start is therefore a new origin.
- A 256-bit token (`src/daemon/auth.ts`) is minted when the process boots. It is accepted from `Authorization: Bearer` or `?token=`, compared in constant time over SHA-256 digests, and printed once on stdout inside the URL. It is never logged (`announce` in `serve.ts`).
- There are three token kinds per daemon: the operator's, the coordinator's and the agents'. Prototype servers add a fourth, scoped to their own routes. The agents' token is the precedent for least-privilege tokens: it reaches only the lease, gate and hook routes, and gets `403 agent_forbidden` everywhere else.

### 1.3 How the page learns about events

| Surface | Transport | File |
|---|---|---|
| A run's event stream and PTY | One WebSocket per run, `?since=<cursor>` resume. The server tails the journal on an interval, because the journal publishes no change notification. | `src/daemon/stream.ts`, `ui/src/client.ts` |
| Notifications for runs not on screen | `watch.ts` polls the run list every 5 s and keeps one quiet WebSocket per running run | `ui/src/watch.ts` |
| Browser interview (`interview.html`) | Polling, plus `EventSource` (SSE) where available | `ui/src/interview-client.ts` |
| Authoring sessions | Polling every 1.5–5 s | `ui/src/Authoring.tsx` |
| Architecture review | Polling every 2 s | `ui/src/ArchitectureReview.tsx` |

### 1.4 The notification channels that exist

**OS channel** (`src/executor/notify.ts`):

- It runs inside the **run job**, called from the executor for the `await_human` effect and for the pipeline's `notify` effect.
- It sends notifications through `osascript -e 'display notification …'` on macOS and `notify-send` on Linux. Every other platform is a documented no-op.
- It never throws: a missing binary means "not delivered" and the run carries on.
- **The body is `<scope> <id>: <reason>`, and the reason is matched against a fixed vocabulary** (`phase failed`, `gate failed`, `waiting for the operator`, `run finished`, otherwise `attention required`). Identifiers are filtered to `[A-Za-z0-9._-]`. So no question text, output or path can reach the notification centre, and shell quoting cannot go wrong. This is the right design and should be kept.

**Browser channel** (`ui/src/notifications.ts`, `Notifications.tsx`):

- It folds journal frames and raises a notification for each `human_question`, each failed `gate_result` and each `run_ended`.
- It delivers once per pause. The key is run, node and effect id, and the keys are kept in `localStorage`, so a reload or reconnect doesn't fire again.
- Every notification lands in an inbox stored in `localStorage` and shared across tabs. That inbox is the fallback when permission is refused.
- Permission is asked on a click, and it detects an `insecure` context, such as a remote `--host` over plain HTTP.
- Opt-in reminders (SPEC O7). Clicking a notification opens `#/runs/<run>/nodes/<node>`.
- The body uses the same identifier-plus-reason shape.

### 1.5 Which events a notification needs, and who fires them today

| Moment a person is needed | Where it is recorded | Browser channel | OS channel |
|---|---|---|---|
| Pipeline pause (`await_human` effect) | `human_question` (journal) | ✅ | ✅ `waiting for the operator` |
| **Agent asks a question** (`NEEDS_INPUT`, a question tool) | `human_question` `kind:'agent'`, parked by the scheduler (`scheduler.ts` ~5048) | ✅ | ❌ The scheduler parks directly, with no notify effect. |
| Failure question, refused merge and other scheduler parks (`#ask` call sites ~3538, 3641, 3953, 5245, 5676, 5728) | `human_question` | ✅ | ❌ |
| Gate failed | `gate_result` | ✅ | ❌ The reason is in the vocabulary, but the standard pipeline never emits it. |
| Phase failed | pipeline `failed` state → `notify` | ❌ | ✅ |
| Run finished or ended | `run_ended` | ✅ | ❌ |
| Waiting on harness capacity (quota) | `waiting_on_capacity`. SPEC §6.1 says it should "notify the user once". | ❌ | ❌ (no notify call found) |
| **Interview round open** (create-spec, plan-feature, architecture) | authoring record → `awaiting_answers` | ❌ | ❌ |
| **Spec, prototype or plan waiting for review or feedback** | authoring record → `awaiting_review` / `awaiting_feedback` | ❌ | ❌ |
| Authoring session stalled or failed | authoring record → `stalled` / `failed` | ❌ | ❌ |
| Plan review or architecture review waiting on a person | review documents (SPEC §19, §23) | ❌ | ❌ |

**Reading the table.** Run-side questions mostly reach the browser channel, which only fires while some maestro tab is open. The OS channel misses the most common run-side case, an agent's question. Nothing in the authoring flow, which is where people now spend the start of every feature, notifies anyone. The events already exist: `human_question` rows, and authoring status transitions in `AuthoringHost`. What's missing is a single place that turns them into "a person is needed".

Coordinator nuance: an agent's question first goes to the run coordinator, which may answer it itself or leave it to a person (SPEC §9.1, `question_waiting`). Notifying a person the moment the question is raised could be noise when the coordinator answers seconds later. The cleaner trigger is the point where a question is left to a person (open question Q4).

### 1.6 Problems with the existing channels

- **macOS attribution.** On recent macOS, `osascript` notifications are attributed to **Script Editor**. They stay silent until Script Editor has notification permission, which is usually granted by running a notification from Script Editor once. They cannot be told apart from other scripts in Focus or Notification settings, and clicking them does nothing ([LateNightSW forum][lns], [zenn.dev write-up, macOS 15.6][zenn]). Maestro never tells the operator about this.
- **No click-through.** Neither `osascript` nor plain `notify-send` opens the page. Getting there would need `terminal-notifier -open <url>` or `notify-send --action`. Either way the URL with the token would end up in a process's argv, readable with `ps`, which must not happen.
- **Windows is a no-op**, even though SPEC Wave 7 puts Windows in scope.
- **A new origin on every `ui` start.** With the default port of 0, notification permission (which is per origin), the inbox and the delivered-key set (in `localStorage`, also per origin) all reset each time. A PWA installed from one origin is dead after the next restart.
- **Process placement.** The OS channel lives in the job and runs only there. Authoring lives in `ui`. A notifier hooked into one effect misses everything the scheduler parks directly.

---

## 2. Options compared

### 2.1 Web Notifications and a PWA, from the existing page

**What it is.** Add a web app manifest and a service worker to what `ui` serves. Then Chrome or Edge can install it as an app window, and Safari on macOS 14+ can add it to the Dock. Notifications go through `ServiceWorkerRegistration.showNotification()`.

**Facts that matter**

- `http://localhost` and `http://127.0.0.1` are **secure contexts**, so service workers and notifications work without HTTPS. Firefox has treated localhost this way since version 84. A LAN address over plain HTTP (`--host 0.0.0.0`, opened as `http://192.168.x.x`) is **not** a secure context ([MDN, Secure contexts][mdn-secure]; [Pushwoosh test setup][pushwoosh]). Maestro already detects this case as `insecure`.
- **Chrome 152+ on macOS** attributes notifications from installed PWAs to the PWA's own name and icon instead of Chrome. Each PWA can then be allowed or silenced per Focus mode, and gets its own OS-level permission. On the down side, `requireInteraction` is no longer supported for installed PWAs, whether an alert persists becomes a per-app user setting in System Settings, and the badging API now needs notification permission ([Chrome for Developers, "Native notification attribution for web apps on macOS"][chrome-attr]).
- **Safari:** web push works in Safari 16 on macOS 13+. A page added to the Dock (macOS Sonoma+) is always treated as a web app, and Safari revokes the permission if a push is not shown at once ([Apple, Sending web push notifications][apple-webpush]; [WWDC23 10120][wwdc23]). One forum thread reports push permission failing on localhost, which is unconfirmed ([Apple forums 776525][apple-776525]).
- **The hard limit: no page, no notification.** Without **Web Push**, a service worker cannot wake itself to raise a notification. Something has to be running: a tab, an installed app window (minimized is fine) or a live service worker. Web Push requires a push service run by the browser vendor (FCM, APNs or Mozilla's autopush) and internet access, and the daemon would have to send to it. For a loopback daemon handling HIPAA work, that is off-machine traffic. It should be opt-in at most.

**Cost.** A manifest, icons, a small service worker, and a **stable origin**, meaning a stable port. Roughly 2–4 days, including routing notification clicks to `clients.openWindow(route)`.

**Reach.** Chrome and Edge on macOS, Windows and Linux. Safari on macOS 14+ via Add to Dock. Firefox has notifications but no PWA install on desktop.

**Fit.** Very good. It is the same page, so there's nothing to keep in sync, and it works unchanged when the daemon runs on a remote box behind a port-forward, the case SPEC §4 was designed for. It doesn't solve "no maestro window open anywhere", which is the OS channel's job.

### 2.2 Native notifications from the daemon, with no UI app

**What it is.** The channel that already exists, finished:

- every attention event wired to it;
- Windows added;
- emitted from both processes: the job for run events, `ui` for authoring.

**Options for the mechanism**

| Mechanism | macOS | Windows | Linux | Click-through | Dependency |
|---|---|---|---|---|---|
| OS command, as today (`osascript` / PowerShell / `notify-send`) | ✅ shows as Script Editor | ✅ via PowerShell toast | ✅ | ❌ (Linux: `--action` with libnotify ≥ 0.7.10, needs a waiting process) | none |
| `node-notifier` (bundles `terminal-notifier`, SnoreToast, `notify-send`) | ✅ shows as terminal-notifier; `-open URL` | ✅ | ✅ | ✅ but the URL is in argv | npm package with vendored binaries; Snyk rates maintenance "inactive" ([Snyk][snyk-nn]; [npm][npm-nn]) |
| A small signed native notifier binary that maestro ships | ✅ own identity | ✅ own AUMID | ✅ | ✅ | a signed binary per OS, which is phase 3's cost anyway |

**Windows.** A desktop app can raise a toast only through a valid **AppUserModelID** backed by a Start menu shortcut or registry entry. The common no-install trick reuses Windows PowerShell 5.1's own AUMID; PowerShell 7 has no WinRT projection ([Microsoft Learn, toast from unpackaged apps][ms-toast]; [AUMID legacy guidance][ms-aumid]; [LoudToast module][loudtoast]; [BurntToast][burnttoast]). An `execFile('powershell.exe', ['-NoProfile', '-Command', <fixed script>])` with the body passed as an argument fits maestro's no-new-dependency rule. The vocabulary guard means nothing a person typed can reach the script.

**Cost.** Low, about 3–5 days with tests. No signing and no new dependency if it stays on OS commands.

**Reach.** All three OSes, but the notification always belongs to someone else: Script Editor, PowerShell or the desktop's generic notifier. There's no badge, no per-app Focus rule and no click-through on macOS or Windows.

**Fit.** Native to the architecture, since the job and `ui` already exist and already have the events. It covers "no browser open at all". It **does not reach a person when the daemon is on a remote box**: the notification appears on the remote machine. That case is phase 2's, through the browser or PWA, or a relay.

### 2.3 A tray or menu-bar app

**What it is.** A small resident app that shows an icon with an unread count, a short list of what is waiting (an identifier and a reason per row), "Open" (which opens the page in the browser or a webview) and native notifications under **its own identity**. It **attaches** to running `ui` processes and never hosts a run.

| | Tauri v2 | Electron | Swift/AppKit helper |
|---|---|---|---|
| Notifications | `@tauri-apps/plugin-notification` on Windows, macOS and Linux. On Windows it only works for installed apps, and macOS needs an explicit permission request. Desktop action callbacks landed recently, and third-party reports disagree on desktop buttons, so verify per OS ([Tauri plugin docs][tauri-notif]; [changelog][tauri-notif-log]; [community notes][stuffbucket-notif]). | `Notification` in the main process. Windows needs a Start menu shortcut with an AUMID and a `ToastActivatorCLSID` ([Electron notifications tutorial][electron-notif]). | `UNUserNotificationCenter`, the most capable option on macOS (interruption levels, actions) |
| Tray / menu bar | `TrayIconBuilder`. The menu-bar pattern is a tray icon, a frameless window and a positioner. `ActivationPolicy::Accessory` hides the Dock icon ([Tauri system tray][tauri-tray]; [docs.rs TrayIconBuilder][tauri-traybuilder]; [dev.to guide][devto-menubar]). | `Tray` + `menubar` package | `NSStatusItem` |
| Size | A few MB to ~10 MB typical. One independent macOS benchmark measured 57 MB ([dev.to, Hopp][hopp]; [Better Stack][betterstack]). | ~85–250 MB+ ([same sources][hopp]) | < 5 MB |
| Reach | macOS, Windows, Linux | macOS, Windows, Linux | macOS only |
| Language | Rust shell plus a web UI (the helper's UI could be ~200 lines of TS) | Node/TS, the team's own language | Swift |

**Shared costs of any distributed native app**

- **macOS signing and notarization.** Since macOS Sequoia, Control-click no longer overrides Gatekeeper for software that is not correctly signed and notarized ([Apple developer news][apple-sequoia]; [MacRumors][macrumors]; [Eclectic Light][eclectic]). That requires a paid Apple Developer Program membership, reported at $99/year ([flaviocopes][flavio]).
- **Windows signing.** An unsigned installer triggers SmartScreen. Microsoft's Artifact Signing (formerly Trusted Signing) Basic tier is listed at **$9.99/month for 5,000 signatures** ([Azure pricing][azure-signing]).
- **Auto-update.** Electron's `autoUpdater` (Squirrel.Mac) does not work unless the app is signed, and `update.electronjs.org` requires code-signed macOS builds on a public GitHub repo ([Electron updates][electron-updates]; [update.electronjs.org][electron-update-svc]). Tauri's updater signs its artifacts with its own key, on top of OS signing ([dev.to][devto-tauri-update]).
- **Discovery.** A helper has to find the `ui`s and authenticate. Today `ui/<pid>.json` deliberately holds no URL or token, and the operator's token can open a PTY, which is a shell. The helper should hold a **new, read-only "attention" token** scoped to `GET /api/attention*` (§4.3). Finding projects across the machine needs a per-user registry outside any project. That is a new at-rest surface. It holds only paths, ports and that read-only token, never project content, but it should be stated in SPEC §11.

**Cost.** About 2–3 weeks for a Tauri helper, plus a signing and release pipeline for two OSes, plus a recurring ~$220/year. Electron would cost about the same in engineering and ship roughly 20× the bytes. Swift is the best macOS app but covers one OS.

**Fit.** Good. It consumes the same attention stream as phase 2. It never touches `node-pty` or `better-sqlite3`, because it is only a client. It is the only option that gives maestro its own name in Notification Center, Focus rules, a badge and click-to-open with no token in argv: the helper already holds its token, and "Open" goes through a one-time link (§4.3).

### 2.4 A full desktop app embedding the page

> **Revised scope.** The user has since chosen a standalone multi-project app, which is this option done properly (§4 phase 3). The costs below were first written as reasons not to build it. They are now the requirements list that phase 3 answers.

**What it is.** A Tauri or Electron app that shows maestro's UI in a webview and either **spawns** the daemon or **attaches** to one.

**Why spawning is the expensive half**

- **Native modules.** Maestro depends on `node-pty` and `better-sqlite3`, and requires Node ≥ 22.
  - *Electron:* both must be rebuilt against Electron's ABI (`@electron/rebuild`, which itself needs Node ≥ 22.12) and unpacked from the asar, and every Electron upgrade risks an ABI break ([Electron, native modules][electron-native]; [@electron/rebuild][electron-rebuild]).
  - *Tauri:* the daemon becomes a **sidecar** binary. A Node single-executable application cannot load `.node` addons from its embedded file system: `process.dlopen` needs a real file, so they would have to be extracted at runtime ([Node SEA docs][node-sea]; [terrably notes][terrably]). In practice that means shipping a whole Node runtime plus `node_modules` as resources, with every `.node` file signed on macOS, and an NSIS reinstall bug that leaves a stale sidecar in place ([Tauri Node sidecar][tauri-sidecar-node]; [tauri#15134][tauri-15134]).
- **The harnesses live in the user's shell.** Maestro drives `claude`, `codex` and `opencode`, which are logged in through the user's environment. A GUI app launched from the Dock or Start menu doesn't inherit the login shell's `PATH` or environment, so a spawned daemon would need to rebuild it. That is a known source of "works in the terminal, fails in the app".
- **The remote-box case dies.** SPEC §4 chose a daemon plus a browser because "the first time it needs to run on a bigger remote box or a devcontainer, a browser UI is a port-forward and a desktop app is a rewrite". A spawning desktop app brings that rewrite back.
- **Version skew.** The daemon is a project devDependency. An app that bundles its own copy would run a different maestro version from the project's. `ui` already warns about version drift for this reason (SPEC §10).
- **The webview.** Tauri renders with WKWebView, WebView2 or WebKitGTK. The UI (xterm.js, Mermaid, the DAG Web Components) would have to be tested on all three, and WebKitGTK on Linux is the one most likely to lag.

**Attaching instead** is just phase 3's helper with a bigger window. It's cheap once the helper exists, and the browser already does it for free.

**Electrobun**, which SPEC §4 mentions, has tray and notification APIs. Reported sizes range from about 14 MB (vendor figures) to 418 MB (an independent benchmark), depending on whether Chromium is bundled. It runs on Bun, and maestro has not been verified on Bun: `better-sqlite3` is a Node addon ([Electrobun README][electrobun]; [Better Stack comparison][betterstack]).

**Cost.** One to two months for a spawning app, then ongoing work: ABI bumps, signing renewals, updater, webview QA on three engines. **Not recommended.** It adds no notification capability that phase 3 lacks.

### 2.5 Other options

- **A push relay: ntfy, the mobile companion's push, or a webhook.** The daemon POSTs a content-free event to a relay, which delivers it to phones and desktops. ntfy is HTTP pub/sub with iOS, Android and web clients, and it can be self-hosted. On the public `ntfy.sh` server, topic names are public and Android delivery goes through FCM ([ntfy docs][ntfy-docs]; [ntfy GitHub][ntfy-gh]). This is the only option that reaches a person away from the machine, and it is the natural meeting point with the mobile companion (§3). It sends data off the machine, so it must be **opt-in**, carry only the fixed vocabulary, and preferably go to a self-hosted relay.
- **Configurable sinks.** A `notifications.sinks` list in project or user config (`os`, `webhook:<url>`, `ntfy:<topic>`) turns Slack, Teams and phone delivery into configuration rather than products. The webhook route is how a team would pipe maestro into its own chat.
- **An editor extension (VS Code / Cursor).** Developers who live in the editor would see notifications there. It has the same attach-and-attention-token design as the helper, minus the signing burden, since the marketplace signs. Worth a look after phase 2 if the team mostly works in one editor.
- **Terminal bell / OSC 9 or 777 escape sequences** from `run`'s foreground output. These are nearly free, but `run` detaches, so no terminal is attached. Not worth it.

### 2.6 Side by side

| | Smallest step that notifies | Reaches a closed browser | Reaches a remote daemon | Own identity, Focus rules, click-through | macOS / Win / Linux | Signing | New deps | Fits §4 (daemon + browser) |
|---|---|---|---|---|---|---|---|---|
| 2.2 Daemon OS channel, finished | ✅ days | ✅ | ❌ (notifies the remote box) | ❌ | ✅ / ✅ PowerShell / ✅ | no | none | ✅ |
| 2.1 PWA + stable origin | ✅ days | only if the PWA window is open | ✅ through the browser | ✅ on Chrome 152+ macOS; partial elsewhere | ✅ (Chrome/Edge), Safari Dock | no | none | ✅ |
| 2.5 Relay (ntfy / webhook) | ✅ days | ✅ | ✅ | depends on the client | ✅ + phones | no | none (HTTP) | ✅ (off-machine, opt-in) |
| 2.3 Tauri menu-bar helper | weeks | ✅ | ✅ (attaches over the forward) | ✅ | ✅ / ✅ / ✅ | **yes** | a separate app | ✅ (a client) |
| 2.4 Full desktop app | months | ✅ | ❌ if it spawns | ✅ | ✅ | **yes** | Electron/Tauri + rebuilt natives | ❌ (SPEC §4 rejects it) |

---

## 3. How this relates to the mobile companion

The mobile prototype and any desktop surface need **the same thing from the daemon**: a small, content-free statement of what needs a person, and somewhere to answer it. If each surface derives "needs a person" on its own (journal frames for the browser, effects for the OS channel, authoring polling for the page), they drift apart, as §1.5 already shows. So:

- **One attention model, many sinks.** Phase 1 puts one `AttentionItem` projection in the daemon. The browser inbox, the OS notifier, a future helper and a mobile push relay are all consumers of it. They share one vocabulary and one "already delivered" rule.
- **The phone cannot reach a loopback daemon.** Mobile needs either a relay (push) or a tunnel to a `--host` daemon. Either way the payload it carries should be an `AttentionItem` with no project content, and answering a question should deep-link into the page. Answering from the notification itself would mean putting question text on a lock screen.
- **The desktop app and mobile push are two sinks, not two systems.** Both read the attention feed. The desktop app could also become the phone's single pairing point for every project it supervises, instead of the phone pairing with each project's `ui`.

### 3.1 The mobile relay: the options

The mobile prototype (`packages/vinta-maestro-mobile`, in its own worktree) decided:
- React Native with Expo;
- discovery over mDNS, then QR pairing that mints a device-scoped, revocable token;
- reach over the LAN or the user's own tunnel (Tailscale or a VPN), with **no relay**;
- notifications raised locally by the app.

That leaves one gap. **While the app is closed, the phone hears nothing.** iOS does not keep an app's socket alive in the background, and background refresh is opportunistic. Only a push through APNs reliably wakes an iPhone. Android can use FCM, or keep a foreground service holding the stream.

There are two separate problems:
- **Reach:** the phone talks to the daemon to read and answer. This is already solved by the LAN or tunnel.
- **Wake:** something tells a closed app that a person is needed. This is what a relay is for.

**The constraint that shapes every option.** Pushing to a native app needs that app's APNs and FCM credentials: Vinta's Apple team key for the app's bundle id, and an FCM service account. Those can't ship inside the desktop app or the daemon, because anyone could extract them and push to every user. So **a native-app push always goes through a server that holds those credentials**: one Vinta runs, or a vendor's such as Expo's. The two ways around that are Web Push to a PWA, where each daemon makes its own VAPID keys, and a third-party app such as ntfy.

| Option | How the phone gets woken | Infra | iOS | What a third party sees | Fits the prototype's decisions |
|---|---|---|---|---|---|
| **A. No relay** (prototype today) | Only while the app runs. iOS background refresh is best effort. An Android foreground service can hold the stream. | none | ❌ unreliable when closed | nothing | ✅ as is |
| **B. Vinta push gateway, end-to-end encrypted** | Daemon → gateway → APNs/FCM → the companion app | A small stateless service (a worker or function) holding the APNs and FCM credentials. **B′:** Expo's push service instead of our own gateway. | ✅ | Device push token, ciphertext size, timing. No content. | ✅ same app; the tunnel is still needed to answer |
| **C. Self-hosted ntfy** | Daemon → the team's ntfy server → the ntfy app | The team runs ntfy | ⚠️ instant only with `upstream-base-url: https://ntfy.sh`, which forwards a poll request. Without it, delays of up to hours. | ntfy.sh sees poll requests (a message id), not the message | ❌ a second app; the companion doesn't own the notification |
| **D. Web Push to a PWA** | The daemon itself is the push sender (VAPID, RFC 8291 encryption) → Apple/Google push service → the installed web app | none from Vinta. Needs an HTTPS origin the phone reaches: **Tailscale Serve** gives a tailnet-only `*.ts.net` certificate. | ✅ iOS 16.4+, Home Screen web app only | Push services see ciphertext only | ⚠️ reaches the PWA, not the React Native app |
| **E. Chat or webhook sinks** (Slack, Teams, email) | The daemon posts a content-free message | none | ✅ through the chat app | The chat vendor sees kind and ids | Complement only |
| **F. Hosted remote-access relay** | The daemon dials out to a Vinta relay. The phone reaches the daemon anywhere, with no tunnel, and gets push. | A real service: uptime, auth, abuse handling | ✅ | Ciphertext of everything, if end-to-end encrypted | ❌ reverses "no relay" for reach |

**Notes per option**

- **B, the recommended one.** Encryption and pairing:
  - At QR pairing the phone and the daemon (or the desktop app) exchange a key (X25519, then AES-GCM).
  - The daemon encrypts the `AttentionItem` (kind and ids, the decided default) and sends `{ device push token, ciphertext }` to the gateway, authenticated by a per-device gateway credential also minted at pairing.
  - On iOS a Notification Service Extension decrypts it (`mutable-content: 1`, which needs an `alert` in the payload). If decryption fails or runs out of time, the visible fallback is a generic "maestro needs you". On Android a data message is decrypted in the app.
  - The gateway stores nothing but rate-limit counters.

  The gateway sees no content, so the payload carries no PHI even before encryption. Whether a forwarder of encrypted, content-free metadata needs BAA review is **a compliance call, so it goes to the human rather than being assumed here.** B′ (Expo push) needs no service of our own but adds Expo as the party seeing ciphertext. It is a reasonable first step that B can replace.
- **C** is the cheapest way for a team to get phone pings this week, with no app work. It works best as a configurable sink (§2.5) and not as the companion's design.
- **D** is the only option with no server and no Apple credential anywhere. Maestro's page already fits a phone (SPEC §10), so an installed PWA over Tailscale Serve could be the closed-app notifier, and even the whole companion. Choosing D for the companion would revisit the React Native decision. Keeping both would mean two notification paths.
- **F** solves reach and wake together, and it is the biggest commitment: a hosted service that carries project traffic, even if encrypted.

**Recommendation.** Keep **A** as the default, since nothing leaves the network, and add **B** as an opt-in per device. The sender is the daemon's attention sink, so it works with or without the desktop app, and the payload is encrypted end to end. Start on B′ (Expo push) if a gateway is not wanted yet. Offer **C** and **E** as configurable sinks for teams that want pings before the app ships. Leave **F** out unless the tunnel requirement proves to be the real barrier.

**Decided 2026-12-03: A + B, with B′ (Expo push) first.**

The design B′ commits to:
- **The device opts in.** At pairing, or later from the companion's per-daemon notification toggle, the phone sends three things over the paired, authenticated channel: its `ExponentPushToken`, a fresh public key (X25519), and the opt-in. The daemon stores them with the device's pairing record:
  - inside the project's `.vinta-ai-maestro/`, at `0600`, for a CLI-only `ui`;
  - in the desktop app's data, for the app.

  Revoking the device deletes them.
- **The sender is the attention sink.** For each new `AttentionItem` that a device has opted into, the sink:
  - encrypts `{ kind, runId?, nodeId?, authoringId?, route }`;
  - POSTs `{ to, title: "Vinta AI Maestro", body: "Maestro needs you", mutableContent: true, data: { v: 1, c: <ciphertext> } }` to `https://exp.host/--/api/v2/push/send`.

  The visible fallback text is generic. The ids exist only inside the ciphertext. Delivery is once per item key per device, and one push ticket's result is logged with opaque keys.
- **Decryption on the phone.** On iOS, a Notification Service Extension decrypts the payload and rewrites it to the decided text (kind plus ids). Expo doesn't ship one: it comes from a config plugin such as `@bacons/apple-targets`, which needs a development build rather than Expo Go. On Android, the app's data-message handler decrypts the payload and posts a local notification.
- **The catch with Expo: its push API is open by default.** Turning on Expo's "enhanced push security" needs an Expo access token on every send ([Expo, sending notifications][expo-send]). That token can't ship in the daemon or the desktop app, for the same reason the APNs key can't. So B′ runs with enhanced security **off**, and anyone holding a device's `ExponentPushToken` could push to it. Mitigations:
  - The token is treated as a secret: it is held only by paired daemons and never logged.
  - A forged push can't carry content: it fails decryption, and the extension shows only the generic fallback.
  - Suppressing forged pushes entirely would need Apple's notification-filtering entitlement, which has to be requested from Apple. Leave that as a follow-up.
- **When to move from B′ to B.** Move when B′'s open-token risk, Expo's availability, or a compliance review says so. B is the same client and the same payload, sent through a Vinta gateway that holds the Apple key, Google's FCM credentials and Expo's access token. Only the URL the sink posts to changes. The BAA question for whichever party forwards the ciphertext (Expo, or the gateway) is still compliance's to answer.

---

## 4. Recommendation and phased plan

### Phase 1: make the OS channel true to SPEC §9.1 (the smallest step that delivers)

1. **One attention projection.** Add `src/attention/` with `AttentionItem` and a fold that turns the events into items:
   - from the journal: `human_question` / `human_answered`, `run_ended`, a failed `node_status`, `waiting_on_capacity`;
   - from authoring: transitions into `awaiting_answers`, `awaiting_review`, `awaiting_feedback`, `stalled` and `failed`.

   ```ts
   interface AttentionItem {
     key: string            // run|node|effect, or authoring|<id>|<status>|<turn>
     kind: 'question' | 'interview' | 'review' | 'failed' | 'finished' | 'capacity' | 'stalled'
     scope: { runId?: string; nodeId?: string; authoringId?: string }
     since: number
     route: string          // '#/runs/<run>/nodes/<node>', '#/authoring/<id>'
     open: boolean          // false once answered or settled
   }
   ```

2. **Fire the OS channel from where the event is born, once.**
   - *Runs:* hook the scheduler's `#ask` (the one place every `human_question` is appended) and `run_ended`, instead of the `await_human` effect. Delivery then follows the journal: a restart appends no new row, so nothing fires twice, which is the property SPEC §9.1 asks for.
   - *Authoring:* hook `AuthoringHost`'s status saves in `ui`.
   - Keep `await_human`'s call, de-duplicated by key, or drop it.
   - **Agent questions wait for the coordinator (decided).** An agent question (`kind: 'agent'`) wakes the run coordinator (`question_waiting`), which either answers it or "leaves it, and says so" in its own conversation (`src/coordinator/triggers.ts`). No event records that second outcome today: the question just stays open. So add one:
     - A coordinator verb, `node defer <node>` / `POST …/nodes/:node/defer`, journalled as `question_deferred` with `by: coordinator` and the effect id. This is the trigger for the agent-question notification. The coordinator prompt's "leave it, and say so" becomes "call `node defer`, and say so".
     - **Fallbacks, so a question is never swallowed:**
       - notify at once when the run has no coordinator (`--no-coordinator`) or its loop is down;
       - notify when the coordinator's turn for that trigger ends without answering or deferring;
       - notify when the question has been open for a bounded time (default 10 minutes) with no answer.

       The item's key is the effect id, so whichever path fires first is the only notification.
     - Pipeline pauses and failure questions are the operator's by default (`#coordinatorMayNotAnswer`), so they keep notifying immediately.
3. **Extend the fixed vocabulary** with `question waiting`, `interview waiting`, `review waiting`, `run finished`, `run failed`, `waiting on capacity` and `session stalled`. Keep matching, never interpolating.
4. **Windows:** a PowerShell 5.1 toast using its built-in AUMID, fed by a fixed script with the body as an argument. Keep the no-op fallback.
5. **macOS:** make the Script Editor attribution visible.
   - Add `vinta-ai-maestro notify --test`, which `doctor` also runs. It sends a test notification and explains that it shows as "Script Editor" and needs to be allowed in System Settings → Notifications.
   - Document that Focus rules apply to Script Editor.
6. **A stable `ui` port.** Default to a deterministic per-project port, for example one derived from the repo path within a fixed range, with a fallback when it's taken. Also allow a config or env override. Permission, inbox and a future PWA then survive restarts. `--port 0` stays available.
7. **The browser side folds the same items**, so the browser and OS channels can no longer disagree about what deserves a notification. Today the browser misses `phase failed` and the OS channel misses agent questions.

*Protocol change:* new journal-derived items only, no new journal event types. If SPEC wants delivery recorded, one optional `notified` row per key is enough. *SPEC edits:* §9.1 (the trigger moves from the effect to `#ask`, and authoring is in scope), §10 (port), §11 (vocabulary). *Tests:*
- one notification per `human_question` across a simulated restart;
- authoring transitions notify once;
- the Windows script receives only vocabulary strings, tested with an injected `execFile` the way `createOsNotifier(platform)` is today.

### Phase 2: an installable page, plus an attention API

1. **`GET /api/attention`** returns the open items across every run and authoring session `ui` knows about. **`GET /api/attention/events`** is a server-sent event stream; `EventSource` with `?token=` matches how `interview-client.ts` already works. This replaces `watch.ts`'s 5-second run-list poll and its one-socket-per-run fan-out for notification purposes.
2. **A PWA manifest and service worker** served by `ui`, so Chrome or Edge can "Install" and Safari can "Add to Dock". Notifications go through `registration.showNotification`, and `notificationclick` calls `clients.openWindow(route)`. This only works on `localhost` / `127.0.0.1`, which a stable port makes possible. On an insecure remote origin, keep today's `insecure` state and point people at the port-forward.
3. **Badge** the unread count with the Badging API, which needs notification permission.
4. **Explain the setting** in the inbox: "Install maestro as an app to get its own notifications and Focus setting (Chrome 152+ on macOS)". Note that installed PWAs ignore `requireInteraction`, so a person who wants alerts that stay should set the app's alert style to Persistent.

*Protocol change:* two read-only routes, ideally also served to a **new attention token** (`403` everywhere else, redacted like the others). That token is what a helper, an editor extension or a relay bridge would hold, so none of them needs the operator token that opens a PTY.

### Phase 3: Maestro Desktop, a standalone multi-project app

**Scope, as the user set it.** One application installed per machine, not per project. It moves between many projects and runs sessions in each, and every session works with **that project's own skills**: `ai-tools/skills/`, the vendor skill directories, `AGENTS.md` and `.vinta-ai-workflows.yaml`.

The costs §2.4 lists don't go away under this scope. Each one becomes a requirement below.

#### 3.1 Architecture: a shell that supervises one `ui` per open project

SPEC §1 still defers "multiple projects per daemon", and the app doesn't need to change that. The cheapest correct design leaves the one-project-per-daemon boundary in place and puts the multi-project part in the shell:

```
Maestro Desktop (Tauri shell, Rust)
 ├─ project registry (app data: paths + last opened, nothing else)
 ├─ login-shell environment, resolved once
 ├─ bundled resources: node (22.x, signed) + maestro dist + node_modules with native prebuilds for that Node
 ├─ per open project:  <bundled node> maestro/cli/bin.js ui --repo <path> --port 0 --notify off   (child process, cwd = project)
 │      └─ runs stay detached jobs (SPEC §4); quitting the app stops no run
 ├─ window / tab per project → the existing React UI, loaded from that ui's loopback origin
 ├─ Home: "Waiting on you" across projects  ← each ui's /api/attention/events
 └─ tray icon + native notifications under "Vinta AI Maestro"
```

- **No UI rewrite.** Each project shows the page maestro serves today. The shell adds a project sidebar, a home view and the tray.
- **Tokens never leave memory.** The child reports its URL and token to the Rust shell over a pipe (`ui --handshake-fd`) instead of printing them. The webview gets the token from a Tauri command or an initialization script scoped to that project's window, not from a visible URL. No registry file holds a token.
- **Run jobs use the same Node.** A run started from the app is a detached `run --foreground` job like any other. It has to be launched with the bundled Node (`process.execPath` of the `ui` child), so a job outlives the app on the runtime it started with.
- **Quitting closes the `ui` children, not the runs.** Jobs are detached and keep running. Reopening a project starts its `ui`, which picks the live jobs up again through `job.json`, as it does today.
- **One notifier, no duplicates.** While the app is running it is the OS notifier for every project it supervises, and it starts its `ui` children with `--notify off`. Run jobs fire their own OS channel today. They should check a per-user "notifier present" record (the app's pid, removed on exit, ignored once the pid is gone) and stay quiet while the app is up. With the app closed, phase 1's CLI channel still covers people.
- **Remote projects (3c).** "Add remote project" attaches to a `ui` URL reached over an SSH port-forward and never spawns anything. That keeps SPEC §4's remote-box and devcontainer story.

#### 3.2 "Their own skills": what the app must do, and what comes free

**Free.** Every session already runs the harness CLI with the project, or a lane worktree of it, as its working directory. Claude Code, Codex and OpenCode therefore pick up the project's skills, `AGENTS.md` and settings with no help from the app. Hosted authoring sessions (SPEC §21–23) work the same way.

**Must add:**
- **A project health check when a project is opened.** Check that:
  - `.vinta-ai-workflows.yaml` exists and validates;
  - `ai-tools/skills/` and its vendor links are present;
  - the harness CLIs are installed and logged in.

  `doctor` covers most of this already; the app should call `doctor --json`. A project that isn't bootstrapped is offered the app's bootstrap flow (phase 3.8). Before that flow runs, the app shows what is missing and the install command. Running the bootstrap skills as a hosted session from the app is phase 3c.
- **A version contract.** Today each project pins maestro, either as a devDependency or through `npx`. With an app-owned maestro, a project's skills were rendered by one `vinta-ai-workflows` version and the app runs another maestro. Add a compatibility check per project, using the config schema major, a version stamp on the plan-execution unit and `workflow.v1`. On a mismatch the app shows what to update, or refuses that project with a reason.
- **The prototype-lab tab.** This is the one place a project still imports maestro: `vinta-ai-maestro/prototype-lab`, which pulls maestro's native modules into the project's install. Move it into a small package with no native code (protocol plus React) so projects can drop maestro as a dependency (3c).

#### 3.3 The environment: harness CLIs from a GUI launch

An app started from the Dock or the Start menu does not get the user's login-shell environment. `claude`, `codex`, `opencode`, `gh`, `node` and `pnpm` can then be missing from `PATH`, and per-project version managers (nvm, asdf, mise, direnv) never run.

- Resolve the login-shell environment once at startup, with a timeout. This is the approach VS Code takes: run `$SHELL -ilc env`, delimited so shell banners don't corrupt it.
- Start each project's `ui` with that environment and the project as its working directory, so directory hooks such as direnv or mise apply to its agents.
- Show what was resolved in the project health check.
- Windows mostly reads `PATH` from the registry. Projects that live inside WSL get the distro's login-shell environment instead (phase 3.7).

#### 3.4 Runtime: Electron vs Tauri, now that the app hosts the daemon

| | Electron (recommended at first) | **Tauri + bundled Node (chosen)** | Tauri shell + the user's Node |
|---|---|---|---|
| How it runs maestro | Electron's own Node, through `utilityProcess` or `ELECTRON_RUN_AS_NODE` | A Node 22 binary shipped as a sidecar or resource | The machine's Node ≥ 22, with maestro npm-installed into app data |
| `node-pty`, `better-sqlite3` | Rebuilt for Electron's ABI (`@electron/rebuild`) and unpacked from the asar. Repeat on every Electron bump. `node-pty` inside Electron is the arrangement VS Code's terminal uses. | Prebuilds for stock Node. Every `.node` file is signed and notarized inside the bundle. Not embeddable in a Node single-executable app. | npm prebuilds for the user's Node. Outside the signed bundle. |
| UI engine | Chromium on every OS, the browser the page is built and tested in | WKWebView, WebView2 and WebKitGTK: xterm, Mermaid and the DAG components need QA on three engines | Same as the previous column |
| Size | ~100–250 MB | Shell of a few MB + Node (~30–45 MB compressed) + maestro's dependencies | A few MB |
| Updates | electron-builder + `autoUpdater` (needs signing) | Tauri updater; Node and maestro ship inside the bundle | Shell through the Tauri updater; maestro through npm, separately |
| Toolchain | TypeScript only | TypeScript + Rust | TypeScript + Rust |
| Main risk | ABI churn, memory | Sidecar packaging, the NSIS stale-sidecar bug, signing every native file | Depends on the machine's Node; native builds when no prebuild exists; runs npm-installed code the app never signed |

**The evaluation recommended Electron.** It runs maestro's Node code unmodified next to Chromium, in one language, along the well-travelled native-module path. **The user chose Tauri with a bundled Node.** That still runs maestro on stock Node, so there is no Electron ABI rebuild, and the native modules use the same prebuilds as the CLI. It keeps the shell small and the runtime signed inside the bundle.

What the Tauri choice needs:

- **Packaging the runtime.** Ship Node 22 per target as an `externalBin` sidecar named with the target triple (`binaries/node-<triple>`). Ship maestro's built `dist/` and a production `node_modules` as bundled resources.
  - A Node single-executable app is ruled out, because `.node` addons cannot load from its embedded file system.
  - Build `node_modules` per OS and architecture in a CI matrix (macOS arm64 and x64, Windows x64, Linux x64) using the same Node version, so `better-sqlite3` and `node-pty` match its ABI. `scripts/fix-node-pty.mjs` has to run in that pipeline too.
  - Keep the resource directory versioned, as a guard against the NSIS stale-sidecar bug ([tauri#15134][tauri-15134]).
- **Signing every native file on macOS.** Sign the `node` binary and every `.node` file under the hardened runtime before the app is notarized. Node's V8 needs the JIT entitlements: `com.apple.security.cs.allow-jit`, and `allow-unsigned-executable-memory` if V8 requires it. Confirm the exact set in a notarization dry run.
- **Webview QA on three engines.** The UI has so far been built and tested in browsers. Under Tauri it renders in WKWebView on macOS, WebView2 on Windows and WebKitGTK on Linux. xterm.js (PTY takeover), Mermaid, the DAG and state-machine Web Components, and `EventSource` / WebSocket to a loopback origin all need a pass on each.
  - WebKitGTK is the likeliest to lag. Linux is first-class (decided), so its QA pass is a release gate (phase 3.9).
  - "Open in browser" stays available for every project, using a one-time open link (phase 3.5). It is a convenience, not the Linux fallback.
- **Loading a loopback origin.** Each project's window loads its `ui`'s `http://127.0.0.1:<port>` page. The Tauri IPC exposed to that origin must be scoped through a capability whose `remote.urls` lists only the supervised loopback origins. Grant only the commands the page needs (token handoff, notifications), and no shell or filesystem plugins.
- **Notifications and tray** come from `@tauri-apps/plugin-notification` and `TrayIconBuilder`.
  - On Windows the notification plugin works only for the installed app.
  - Desktop action buttons are unverified, so clicking the notification body opens the route, which is enough.
  - On macOS, request permission explicitly on first run.
- **Updates.** Tauri's updater, which signs artifacts with its own key on top of OS signing. A maestro upgrade is an app release, since Node and maestro live inside the bundle. Release maestro and the app in lockstep, or let the app pin a maestro version that it updates.
- **Toolchain.** Rust joins the repo's CI for this package only. Keep the Rust side thin: process supervision, the handshake, the tray, notifications and the registry. Leave the logic in TypeScript.
- **Size.** Expect tens of MB: the shell is a few MB, Node is ~30–45 MB compressed, plus maestro's dependencies. Measure it in the first CI build.

The separate Tauri menu-bar helper chosen earlier is folded into this app's tray icon.

#### 3.5 Daemon and protocol changes the app needs

- `ui --handshake-fd <n>`: URL and token sent to the parent, never printed.
- `ui --notify off|os`, plus the per-user "notifier present" record that run jobs check.
- Phase 2's `/api/attention` and SSE stream behind the read-only attention token. The app's home view and tray read those, never the operator routes.
- `doctor --json` for the health check, plus a version stamp the app can compare.
- A way to open a route without putting the token in a URL: a Tauri command hands the token to the page's client, and the page stops reading it from `location.search` when it runs inside the app. For "Open in browser", `ui` mints a one-time, short-lived open link.
- Jobs already launch with the Node they run on (`spawnChild(process.execPath, …)` in `src/job/job.ts`), so jobs started from the app stay on the bundled runtime with no change. Keep it that way: never resolve `node` from `PATH`.
- **Version contract (replaces project pinning).** Two parts:
  - Stamp the plan-execution unit and the config schema major into the files `vinta-derive-skills` renders.
  - Have maestro's `doctor --json` report whether a project's stamps are compatible with the running maestro.

#### 3.6 Distribution (3b)

- **macOS:** Developer ID signed with hardened runtime and notarized. The bundled `node` and every `.node` file are signed individually rather than with `--deep`, which is Apple's advice. Node needs its JIT entitlements.
- **Windows:** the installer, the shell, `node.exe` and the `.node` files are signed through Artifact Signing.
- **Linux:** AppImage or `.deb`.
- **Updates:** Tauri's updater, served from GitHub Releases, with the updater key kept in CI secrets.
- **Location in the repo:** `packages/vinta-ai-maestro-desktop/` (the Tauri project, its `src-tauri/`, and a build script that stages Node and maestro's production `node_modules` per target). It stays private until published and depends on `vinta-ai-maestro` through `workspace:*`. The root `files` whitelist already excludes `packages/`, so the published CLI package is untouched. AGENTS.md gains its verification row: `cargo check`, a bundle dry run, and a smoke test that starts a bundled `ui` against a fixture project.
- **Prototype-lab tab.** Extract `vinta-ai-maestro/prototype-lab` into its own native-free package, for example `vinta-ai-maestro-tab`. Projects that prototype depend on that package and no longer on maestro.

#### 3.7 WSL projects (decided: supported)

A project inside WSL lives on a Linux filesystem, and its harness CLIs, Node toolchain and git all run inside the distro. Maestro's `ui` and its jobs must therefore run **inside WSL**, not on Windows over `\\wsl$` (which is slow, and the CLIs aren't there). The Windows app stays the shell, the window and the notifier.

- **Detection.** A project path under `\\wsl.localhost\<distro>\…` or `\\wsl$\<distro>\…`, or one picked from an "Add WSL project" list (`wsl.exe -l -q`), is a WSL project. It is stored in the registry as `{ distro, linuxPath }`.
- **The runtime inside the distro.** The bundled Node is a Windows binary, so the app also carries the **linux-x64 bundle** (Node plus maestro plus `node_modules` with Linux prebuilds). This is the same artifact the Linux build produces, so Linux being first-class pays for this. On first use the app copies it into the distro under a versioned directory (`~/.local/share/vinta-ai-maestro/<version>/`). The copy comes from inside the signed app, so nothing is downloaded. Lockstep releases keep the two copies identical.
- **Launching.** The app runs `wsl.exe -d <distro> --cd <linuxPath> -- <bundle>/node <bundle>/maestro/cli/bin.js ui --repo <linuxPath> --notify off --handshake-fd 3`, wrapped in the distro user's login shell so `PATH`, nvm or mise and the harness logins apply (phase 3.3). The handshake travels over the `wsl.exe` process's stdout pipe, because a file descriptor does not cross the boundary.
- **Reaching the `ui`.** The `ui` binds `127.0.0.1` inside the distro.
  - In WSL2's default NAT mode, localhost forwarding makes that port reachable from Windows as `127.0.0.1:<port>`.
  - In mirrored networking mode (Windows 11 22H2+), loopback is shared, but there are known loopback and firewall issues. Hyper-V firewall rules may be needed ([Microsoft Learn, WSL networking][wsl-net]; [WSL#10683][wsl-10683]).
  - The app checks reachability after the handshake. If the port can't be reached, it says which networking mode the distro is in and what to change.
  - Never bind a WSL `ui` to `0.0.0.0` to work around this.
- **Notifications.** The Windows app raises them from the attention stream. Nothing inside WSL needs `notify-send`.
- **Jobs.** Runs started from a WSL project are detached jobs inside the distro. Shutting WSL down (`wsl --shutdown`, or the distro's idle timeout) stops them as a reboot would, and maestro already resumes them as crash-safe runs. The app warns when a WSL project has live runs and the distro is set to shut down when idle.
- **Tests.** A Windows CI job with WSL (Ubuntu) runs the smoke test against a fixture project inside the distro.

#### 3.8 Bootstrapping an unprepared project from the app (decided)

"Open project" on a repo with no `.vinta-ai-workflows.yaml` or no `ai-tools/skills/` offers **Set up this project**. Today that is a terminal flow: `npx vinta-ai-workflows install`, then the `vinta-bootstrap-ai-tools` skill, which interviews the person and writes `AGENTS.md`, the config, the derived skills and the vendor links, then uninstalls the bootstrap skills.

- **Install step.** The app bundles the `vinta-ai-workflows` CLI. It has no runtime dependencies, so bundling it is cheap, and it ships in lockstep with the app. The app runs `install --tool <chosen> --target <repo>` on the bundled Node, after showing the `--dry-run` plan and asking for confirmation, because this writes into the person's repo.
- **The interview, hosted.** Bootstrapping becomes a hosted session kind next to `create-spec`, `plan-architecture` and `plan-feature` (SPEC §21). Three changes:
  - **Questions become interview rounds.** The bootstrap skills ask everything through the structured question tool (AGENTS.md: "Every stop for human input is a structured question"). Under `VINTA_AI_MAESTRO_AUTHORING_SESSION` that maps onto §21.2's interview rounds, the contract `create-spec` already follows. The bootstrap skills gain the *Hosted by maestro* branch that `interview-ui` documents.
  - **A wider write scope.** Hosted sessions confine editing to `project.ai_plans_dir` and the interview directory. Bootstrap must write `AGENTS.md`, `ai-tools/`, `.vinta-ai-workflows.yaml`, the vendor directories and their symlinks. It gets its own deny-rule corridor listing exactly those paths. The session's start card shows that list.
  - **No `skill_missing` refusal.** Today a missing skill is refused with the bootstrap command printed. In the app, the bootstrap session is the thing that runs instead.
- **Where it runs.** In the main checkout, on the person's current branch, as other authoring sessions do. Nothing is committed: the app shows the diff at the end, and the person commits.
- **Afterwards.** The project re-runs the health check (phase 3.2), and the version contract stamps (phase 3.5) are written by `vinta-derive-skills` as part of the bootstrap.
- **Cost.** About 1–2 weeks, mostly in the bootstrap skills' hosted branch and the session's write scope. It belongs to phase 3c.

#### 3.9 Linux first-class, and lockstep releases (decided)

**Linux first-class**
- The CI matrix builds, signs where the platform has signing, and smoke-tests `linux-x64` beside macOS and Windows. `linux-arm64` is worth adding if anyone runs maestro on ARM workstations.
- The packages are an AppImage plus a `.deb`. An `.rpm` is optional.
- A Linux release is gated on a WebKitGTK QA pass: xterm takeover, Mermaid, the DAG and state-machine editors, `EventSource` and WebSocket over loopback. Automate what can be: Tauri's WebDriver support drives WebKitGTK (`tauri-driver`), so the pass can be a scripted check rather than a manual one.
- Notifications use the plugin's D-Bus backend. Tray support varies by desktop: GNOME needs the AppIndicator extension. So the "Waiting on you" home view, not the tray, is the main surface on Linux.

**Lockstep releases**
- Maestro, the app and the bundled `vinta-ai-workflows` CLI carry **one version number**, and one tag produces all of them.
- The `release` dev skill and `.github/workflows/publish.yml` gain the app's build, sign, notarize and publish jobs. A tag that fails to produce signed app artifacts on all three OSes fails the release, rather than publishing maestro alone.
- Alpha releases follow the same rule on the `alpha` channel of the Tauri updater. Stable releases use the stable channel.
- Consequence: a fix that only touches the CLI still ships an app release, and an app-only fix bumps maestro's version. Accept that; it is the price of one compatibility story.

### Security notes, for every phase

- **The token.** The operator token never goes into a notification, a click payload, a process argv or a registry file. Notification clicks carry only a route fragment (`#/runs/<run>/nodes/<node>`). An installed PWA or an open tab already holds the token. A helper gets a read-only attention token and a one-time open link.
- **Local-only binding** stays the default. The OS channel only notifies the machine the daemon runs on. A remote daemon reaches a person through the browser over a port-forward, or through an opt-in relay. Never widen `--host` to make notifications work.
- **No PHI or project content in notification text by default.** Keep the fixed-vocabulary rule and extend it to every new sink. Lock screens, Notification Center history, screen shares and phone mirroring are the most exposed surfaces maestro has.
  - **Decided default: the kind plus node and run ids**, as today (`node p3: waiting for the operator`).
  - Identifiers can still carry meaning: a phase id like `export-patient-labs` or a feature slug can name a client or a dataset. So also offer `notifications.detail: minimal` (kind plus a count, e.g. "maestro: a question is waiting (2 open)") for engagements where that matters.
  - `plan-feature` should keep phase ids opaque (`p1`, `p2`, …) or generic, never naming data subjects.
  - The inbox in the page can show more, because it sits behind the token.
- **Relays are off-machine.** Any ntfy, webhook or push sink is opt-in per project, carries only the vocabulary and ids (no ids under `detail: minimal`), and a self-hosted relay is the documented recommendation for HIPAA engagements.
- **No logging of bodies beyond the vocabulary.** Log delivery outcomes with opaque keys only, the same rule as SPEC §11.
- **A new at-rest surface (phase 3).** The app's project registry and the "notifier present" record live in per-user app data, outside any project. That goes against the "inside the project directory" rule, so SPEC §11 should say so explicitly. They hold paths and a pid only: no tokens, no project content. Transcripts and journals stay under each project's `.vinta-ai-maestro/`.
- **Tauri hardening (phase 3).**
  - Each project window gets a capability whose `remote.urls` lists only its own loopback origin.
  - Only the token handoff and notification commands are granted. No `shell`, `fs` or `http` plugin permissions are given to a remote origin.
  - Navigation and new windows are refused outside the supervised origins. External links open through an allowlisted opener.
  - IPC carries identifiers, never project content.
  - The operator token stays in the Rust process and in that project's webview. PTY takeover works exactly as it does through `ui`.
  - The bundled Node and `node_modules` are part of the signed bundle. Nothing is downloaded and executed at runtime.

---

## 5. Open questions for the user

*Decided on 2026-12-03:*
- A signed, distributed app is in scope, and it is a standalone multi-project app.
- Notifications show the kind of event plus node and run ids by default.
- The runtime is Tauri with a bundled Node 22.
- The app's maestro is the only maestro. Projects stop pinning it, and the prototype-lab tab moves to its own package.

- Linux is first-class.
- Maestro and the app release in lockstep.
- WSL projects are supported.
- The app bootstraps unprepared projects.
- An agent's question notifies only once the coordinator leaves it to a person, with the fallbacks in phase 1.
- The mobile relay is A + B, with B′ (Expo push, encrypted end to end) first.

1. **Should a stable `ui` port become the default** for CLI use (deterministic per project), or stay opt-in through `--port` or config? Under the app it matters less, because the app owns the origin.
2. **Compliance review of the push path:** does forwarding ciphertext that carries only the kind and ids (through Expo now, a Vinta gateway later) need BAA coverage on HIPAA engagements? This goes to compliance; the evaluation doesn't answer it.
3. **Reminders:** SPEC O7 keeps them off by default for the browser. Should the OS channel offer the same opt-in interval, or stay strictly once per item?
4. **The fallback window** for a question the coordinator neither answers nor defers. 10 minutes is proposed.

---

## 6. How much of maestro changes

**Very little is rewritten.** Maestro today is about 105k lines of TypeScript across `src/`, `ui/src/` and `prototype-lab/src/`. The plan leaves the core untouched: the scheduler, pipelines, executor, journal, harness adapters, lanes, gates, integration and landing, the review loop, analytics and nearly every UI view. Most of the work is **new code beside it**: the Tauri shell, the attention feed, the push sink, the WSL launcher and the release pipeline. What changes in existing files is targeted. Only about 750 lines are replaced outright, all in the notification files.

| Area | Existing size | What happens | Phase |
|---|---|---|---|
| Scheduler, executor, pipelines (`src/scheduler`, `src/executor`, `src/pipeline`) | ~9k | **Small edits.** Hook `#ask` and `run_ended` into the attention sink. Drop or de-duplicate the `await_human` notify call. | 1 |
| OS notifier (`src/executor/notify.ts`) | ~110 | **Rewritten.** It becomes a sink interface with the extended vocabulary, plus the PowerShell toast for Windows. | 1 |
| Coordinator (`src/coordinator`, `src/daemon/control.ts`, journal events) | — | **Additive.** A `node defer` verb and route, a `question_deferred` event, and one changed line in the `question_waiting` prompt. | 1 |
| Authoring host (`src/authoring`) | ~3k | **Small edits.** Status saves feed the attention sink. **Additive:** the bootstrap session kind and its write corridor (`scopeDenyRules`). | 1, 3c |
| Daemon server and auth (`src/daemon`, `src/cli/serve.ts`) | ~7.6k | **Modified.** `--handshake-fd`, `--notify`, a stable default port, `/api/attention` + SSE, and a read-only attention token. **For mobile:** the first tokens that persist at rest (device tokens, revocable), LAN bind and mDNS, `409` "answered elsewhere", and one aggregate stream that can resume. | 1–2, M |
| **One `ui` per project** (`src/cli/ui-record.ts`, `AuthoringHost.recover`) | — | **Fix required.** On startup, `recover()` marks every authoring session still running as `interrupted` (`ui_restarted`). A second `ui` on the same project, such as the app's beside a terminal's, would interrupt the first one's live sessions. `liveUis()` already finds live `ui`s, so a second one should refuse (or the app offers "stop it and open here"). This hazard exists today even without the app. | 1 |
| Web UI token handling (`ui/src/*-client.ts`) | 9 call sites | **Mechanical.** Each client factory reads `location.search`. Replace that with one `currentToken()` that prefers the app's bridge. | 3a |
| Browser notifications (`ui/src/notifications.ts`, `watch.ts`, `Notifications.tsx`) | ~985 | **Mostly rewritten.** The fold over journal frames and the one-socket-per-run watcher give way to the attention feed. The inbox UI stays. Inside the app the browser Notification API is switched off, because the app is the notifier. | 2 |
| Rest of the UI (~23k) | ~23k | **Unchanged in code.** It may need WebKit fixes found by QA on WKWebView, WebView2 and WebKitGTK. Their size is unknown until the first QA pass. A known constraint: Tailwind v4 targets Safari 16.4-class engines, so Linux needs a minimum WebKitGTK version (and so a minimum distro). | 3a |
| Prototype-lab tab (`prototype-lab/`) | ~1.4k | **Moved, not rewritten,** into its own package without native modules. Maestro's `./prototype-lab` export becomes a re-export for one release cycle (CHANGELOG: deprecated), then is removed. The protocol test moves with it. | 3c |
| Windows native | — | **Not a rewrite, but a dependency.** The platform layer (`src/platform/platform.ts`: `cmd.exe` for gates, process-tree kill) and the `windows-latest` CI already exist. SPEC Wave 7, "full suite green on Windows", becomes a release gate for the Windows app. The `worktree_prepare` templates are Bash, so native Windows projects need Git Bash, while WSL projects don't. | 3a |
| Skills side (`skills/`) | — | **Prose and template edits.** The bootstrap skills gain a *Hosted by maestro* branch. `vinta-derive-skills` writes version stamps; if the stamp lives in the config, that is the five-step config-schema ripple from AGENTS.md. The setup skills stop telling projects to add maestro as a devDependency. | 1, 3c |
| SPEC | — | **Rewritten sections.** §4's "why not a desktop app" reverses into "how the app hosts `ui`". §9.1 (triggers, deferral), §10 (port, token source), §11 (attention and device tokens, the app's at-rest registry) and §21 (the bootstrap kind) change. A new section covers the app. | with each phase |
| Release (`dev-skills/release`, `.github/workflows/publish.yml`) | — | **Extended** for lockstep: app build, sign, notarize and publish jobs, and alpha and stable updater channels. | 3b |

**Rough share of the effort:**

| Work | Share |
|---|---|
| New code (Tauri shell, home view, WSL launcher, push sink, CI and signing) | about two-thirds |
| Targeted edits to existing daemon and UI code | about a quarter |
| Real rewrites (the notification files and SPEC §4) | the remainder |

## Sources

All accessed 2026-12-03.

**Web platform and PWA**
- [MDN, Secure contexts][mdn-secure]: localhost is potentially trustworthy; Firefox 84+.
- [MDN, `ServiceWorkerRegistration.showNotification()`][mdn-shownotif]
- [Pushwoosh, web push in test environments][pushwoosh]: LAN HTTP is not a secure context.
- [Chrome for Developers, "Native notification attribution for web apps on macOS"][chrome-attr]: Chrome 152, per-PWA identity and Focus, `requireInteraction` dropped, badging tied to permission.
- [Apple, Sending web push notifications in web apps and browsers][apple-webpush]; [WWDC23 session 10120][wwdc23]; [Apple forums thread 776525][apple-776525]

**macOS notifications, signing and Gatekeeper**
- [LateNightSW forum, osascript notifications attributed to Script Editor][lns]; [zenn.dev, macOS 15.6 diagnosis][zenn]
- [Apple developer news, runtime protection in macOS Sequoia][apple-sequoia]; [MacRumors, Sequoia Gatekeeper change][macrumors]; [Eclectic Light, Gatekeeper and notarization in Sequoia][eclectic]
- [flaviocopes, avoiding "Open Anyway"][flavio]: Developer Program $99/year (secondary source).
- [Apple HIG, managing notifications][apple-hig-notif]: time-sensitive interruption level.

**Windows**
- [Microsoft Learn, local toast from unpackaged apps][ms-toast]; [AUMID legacy guidance][ms-aumid]; [LoudToast][loudtoast]; [BurntToast][burnttoast]
- [Azure Artifact Signing pricing][azure-signing]

**Electron**
- [Electron, Notifications][electron-notif]; [Native modules][electron-native]; [@electron/rebuild][electron-rebuild]; [Updating applications][electron-updates]; [update.electronjs.org][electron-update-svc]; [Code signing][electron-signing]

**Tauri**
- [Notification plugin][tauri-notif]; [Notification plugin changelog][tauri-notif-log]; [System tray][tauri-tray]; [`TrayIconBuilder`][tauri-traybuilder]; [Node.js as a sidecar][tauri-sidecar-node]; [tauri#15134, stale sidecar on NSIS reinstall][tauri-15134]
- [dev.to, menu-bar app with Tauri v2][devto-menubar]; [dev.to, Tauri v2 auto-updates][devto-tauri-update]; [stuffbucket, Tauri notification notes][stuffbucket-notif]

**Sizes and alternatives**
- [dev.to (Hopp), Tauri vs Electron performance and bundle size][hopp]; [Better Stack, Tauri vs Electron vs Deno vs Electrobun][betterstack]; [Electrobun README][electrobun]

**Node packaging**
- [Node.js, Single executable applications][node-sea]; [terrably, native addons][terrably]

**Notifier packages and relays**
- [node-notifier on npm][npm-nn]; [Snyk, node-notifier health][snyk-nn]
- [ntfy docs][ntfy-docs]; [ntfy GitHub][ntfy-gh]; [ntfy config, `upstream-base-url`][ntfy-config]; [ntfy known issues, iOS delays][ntfy-known]
- [RFC 8291, Message Encryption for Web Push][rfc8291]; [Tailscale Serve][tailscale-serve]; [Apple, modifying content in newly delivered notifications][apple-nse]
- [Expo, sending notifications (open API, enhanced push security)][expo-send]; [expo-apple-targets, notification service extension][apple-targets]

**WSL**
- [Microsoft Learn, WSL networking][wsl-net]; [WSL#10683, mirrored-mode loopback][wsl-10683]

[mdn-secure]: https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts
[mdn-shownotif]: https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification
[pushwoosh]: https://help.pushwoosh.com/hc/en-us/articles/27512825868445-Set-up-Web-push-notifications-in-your-test-environment
[chrome-attr]: https://developer.chrome.com/blog/notification-attribution-macos
[apple-webpush]: https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
[wwdc23]: https://developer.apple.com/videos/play/wwdc2023/10120/
[apple-776525]: https://developer.apple.com/forums/thread/776525
[lns]: https://forum.latenightsw.com/t/trying-to-use-terminal-for-display-notification/5068
[zenn]: https://zenn.dev/todesking/articles/d45044c470339e
[apple-sequoia]: https://developer.apple.com/news/?id=saqachfa
[macrumors]: https://www.macrumors.com/2024/08/06/macos-sequoia-gatekeeper-security-change/
[eclectic]: https://eclecticlight.co/2024/08/10/gatekeeper-and-notarization-in-sequoia/
[flavio]: https://flaviocopes.com/macos-open-anyway/
[apple-hig-notif]: https://developer.apple.com/design/human-interface-guidelines/managing-notifications
[ms-toast]: https://learn.microsoft.com/en-us/windows/apps/design/shell/tiles-and-notifications/send-local-toast-other-apps
[ms-aumid]: https://learn.microsoft.com/en-us/previous-versions/windows/desktop/legacy/hh802762(v=vs.85)
[loudtoast]: https://www.powershellgallery.com/packages/LoudToast/1.0.0/Content/LoudToast.psm1
[burnttoast]: https://www.powershellgallery.com/packages/BurntToast
[azure-signing]: https://azure.microsoft.com/en-us/pricing/details/artifact-signing/
[electron-notif]: https://www.electronjs.org/docs/latest/tutorial/notifications
[electron-native]: https://electronjs.org/docs/latest/tutorial/using-native-node-modules
[electron-rebuild]: https://unpkg.com/@electron/rebuild@4.0.1/README.md
[electron-updates]: https://www.electronjs.org/docs/latest/tutorial/updates
[electron-update-svc]: https://github.com/electron/update.electronjs.org
[electron-signing]: https://electronjs.org/docs/latest/tutorial/code-signing
[tauri-notif]: https://v2.tauri.app/plugin/notification
[tauri-notif-log]: https://v2.tauri.app/de/release/notification/all-versions/
[tauri-tray]: https://v2.tauri.app/learn/system-tray/
[tauri-traybuilder]: https://docs.rs/tauri/latest/tauri/tray/struct.TrayIconBuilder.html
[tauri-sidecar-node]: https://v2.tauri.app/it/learn/sidecar-nodejs
[tauri-15134]: https://github.com/tauri-apps/tauri/issues/15134
[devto-menubar]: https://dev.to/hiyoyok/complete-guide-to-building-a-macos-menu-bar-app-with-tauri-v2-aji
[devto-tauri-update]: https://dev.to/eddie_mate/tauri-v2-auto-updates-without-maintaining-latestjson-14de
[stuffbucket-notif]: https://stuffbucket.github.io/skills/catalog/tauri-plugins-notification/
[hopp]: https://dev.to/gethopp/tauri-vs-electron-performance-bundle-size-and-the-real-trade-offs-1el4
[betterstack]: https://betterstack.com/community/guides/scaling-nodejs/tauri-vs-electron-vs-deno-vs-electrobun/
[electrobun]: https://github.com/blackboardsh/electrobun
[node-sea]: https://nodejs.org/api/single-executable-applications.html
[terrably]: https://paambaati.github.io/terrably/docs/development/native-addons/
[npm-nn]: https://npmjs.com/package/node-notifier
[snyk-nn]: https://security.snyk.io/package/npm/node-notifier
[ntfy-docs]: https://docs.ntfy.sh/publish
[ntfy-gh]: https://github.com/binwiederhier/ntfy
[wsl-net]: https://learn.microsoft.com/en-us/windows/wsl/networking
[wsl-10683]: https://github.com/microsoft/WSL/issues/10683
[ntfy-known]: https://docs.ntfy.sh/known-issues/
[ntfy-config]: https://docs.ntfy.sh/config/
[rfc8291]: https://www.rfc-editor.org/rfc/rfc8291
[tailscale-serve]: https://tailscale.com/kb/1312/serve
[apple-nse]: https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications
[expo-send]: https://docs.expo.dev/push-notifications/sending-notifications
[apple-targets]: https://www.mintlify.com/EvanBacon/expo-apple-targets/guides/notifications
