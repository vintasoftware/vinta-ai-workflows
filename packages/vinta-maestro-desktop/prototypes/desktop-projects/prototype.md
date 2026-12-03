---
title: Maestro Desktop, managing projects
summary: The shell around maestro's page — add, open, check, set up, close and remove projects, and one list of what is waiting across them
entry: welcome
status: Draft
owner: maestro
updated: 3 Dec 2026
---

Maestro Desktop is one app per computer for many projects. Each open project gets its own
`vinta-ai-maestro ui`, started by the app, and shows the page that `ui` serves today. The one
change to that page is its wordmark, which moves to the app's sidebar.
This prototype is the part that is new: the window around that page, and everything a person does
to a project as a whole. It follows `ai-plans/2026-12-03-maestro-desktop-app-evaluation.md`,
phase 3.

Screens are built from `vinta-design-system`. The page inside a project is a stand-in: its top bar
and a runs list, enough to show where the shell stops. The **Device** tab in the side panel
switches light and dark, and the platform: macOS, Windows or Linux window chrome, tray and
wording. The WSL screens always draw Windows.

## Walking it

Two made-up projects carry the add flow. In the folder dialog on **add-project**, pick
`checkout-service` for a repository that is already set up (it is checked, added and opened), or
`mobile-app` for one that is not (it goes through **setup**, then opens). `notes` and `storefront`
in the same dialog lead to "not a git repository" and "already in the list".

Clicking the window's close control goes to **tray**: the window closes, the app stays.

About two dozen states have no control that leads to them, on purpose: they are what the app shows
when something fails (the environment can't be read, a `ui` stops, a distro is unreachable, the
agents' CLI is missing) and nothing a person clicks causes that. Open them from the state list
under each screen. The WSL screens are linked only when the platform is Windows, so switch the
Device tab to Windows to walk **add-wsl** from **add-project**. In the flow canvas (`f`) these
states are the ones marked unreachable.

## The flow

1. **welcome** — first launch. The app reads the login shell's environment and lists the tools it
   found (`git`, `claude`, `codex`, `opencode`, `gh`). Then it asks to send notifications, showing
   one first.
2. **add-project** — a folder on this computer (the OS's folder dialog, or a dropped folder), a
   folder in WSL (Windows only), or a maestro on another machine.
3. **check-project** — the check that decides what happens next: ready, not a git repository,
   already in the list, not set up, skills too old, agents can't start, or open in a terminal.
4. **add-wsl** — pick a distro and a folder, copy maestro's runtime into the distro, then the same
   check plus "Windows can reach it". **add-remote** — paste the address of a maestro reached
   through an SSH tunnel.
5. **project** — the project in the window: starting, open (the page), couldn't start, stopped
   while open, closed, needs setup, open in a terminal. The title bar carries the project's name
   and its actions; **menu** is the rest of them.
6. **project-details** — the check's result, the tools' source, this project's notification
   choices, close and remove.
7. **close-project** and **remove-project** — what each one does to live runs and sessions.
8. **setup** — for a project with no config or skills: choose the coding agents, see the files
   that will be written, write them, read what the interview session may write, the interview (in
   the project's page), the files it wrote, the check again.
9. **home** (Waiting on you) — everything that has stopped for a person across open projects, then
   the projects with their state. Opening an item goes to **project** at that item.
10. **settings** — notifications, startup, tools, updates.
11. **notifications**, **tray**, **quit** — what the app shows outside its window, and what
    quitting leaves running.

## Rules the screens do not show

- **One `ui` per open project, started by the app.** Open means its `ui` child is running. The
  child runs on the Node that ships inside the app, with the login shell's environment and the
  project's folder as its working directory, so the folder's direnv or mise settings apply to its
  agents.
- **Runs are not the app's children.** A run is a detached job. Closing a project, quitting the
  app, an app crash and an update all leave runs going. Hosted sessions (spec, architecture, plan,
  setup) belong to the `ui`, so the same four things interrupt a session that is mid-turn. It can
  be resumed.
- **A project has one maestro at a time.** A `ui` refuses to start while another is live for the
  same folder. The app says so and offers to stop the other one. It never starts a second.
- **The token never leaves memory.** The child hands its address and token to the app over a pipe.
  Nothing prints it, no file holds it, and no URL the person sees carries it. "Open in browser"
  uses a link that works once.
- **The app's list is paths and choices, nothing else.** Per project: where it is, its name, when
  it was last opened, its notification choices. Removing a project edits that list. It deletes
  nothing in the folder.
- **Waiting on you is kinds and ids.** The home list, the tray and notifications read each
  project's attention feed with a read-only token: a fixed sentence per kind, plus run, node or
  session ids. What an agent or a person wrote is only in the project's page.
- **A notification click carries a route, not a token.** It opens the window at that project and
  route.
- **The project check reads, never writes.** It runs when a project is added, every time one is
  opened, and on Check again. Only setup writes, and only after showing what.
- **Setup commits nothing.** It writes into the folder on the branch checked out there. The person
  reads the changes and commits them.
- **Closing asks only when something is live.** With no live run and no session mid-turn, Close
  project closes at once.
- **One version.** The app, maestro and the skills installer share a version number and update
  together.

## Open questions

- **A closed project's runs.** Shown: a closed project is not watched, nothing from it is under
  Waiting on you, and its runs notify through the OS by themselves. For that, the record that tells
  a run "the app is the notifier" has to list the projects the app has open, not just say the app
  is running. The alternative is that the app keeps a `ui` for every project with a live run, and
  Close only hides it.
- **The project's name in a notification.** Shown: the default says the project, the kind and the
  ids. A folder name can say who the client is. "Kind and a count only" drops it, for the app or
  for one project.
- **Two inboxes.** The page has its own bell, for one project. The shell has Waiting on you, for
  all of them. Shown: both stay, and the page's own browser notifications are off inside the app.
- **Updating a project's skills from the app.** Only setup was decided as a hosted session. Shown:
  "Update its skills" takes the same path.
- **An update with live work.** Shown: restarting to update interrupts mid-turn sessions; runs keep
  going on the version they started with, which means an old runtime stays on disk until its last
  run ends. The alternative is to wait for runs to finish.
- **A remote project's token.** Shown: kept in memory, pasted again after a restart. The
  alternative is the OS keychain.
- **Restarting a `ui` that stopped.** Shown: the app says it stopped and offers Restart. It could
  restart it once by itself first.
- **Order of the project list.** Shown: the order the person put them in. It could sort by what is
  waiting.

## Out of scope

Everything inside a project's page: runs, phases, sessions, interviews, reviews, the workflow
editor, logs and a project's own settings are the page maestro serves today. Signing, installers
and the update mechanism. The phone companion, which has its own prototype.
