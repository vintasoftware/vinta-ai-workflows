# vinta-maestro-desktop

A clickable prototype of Maestro Desktop's project management: the window that adds, opens, checks,
sets up, closes and removes projects around the page `vinta-ai-maestro ui` serves. It exists to be
looked at before the app is built. Nothing here is the app, and nothing here is published.

It is built with [vinta-prototype-lab](https://github.com/vintasoftware/vinta-prototype-lab) from
`vinta-design-system`'s components. The design it follows is phase 3 of
[the desktop app evaluation](../../ai-plans/2026-12-03-maestro-desktop-app-evaluation.md).

## Run it

```bash
pnpm install
pnpm --filter vinta-maestro-desktop dev
```

Then open <http://localhost:6007/#/p/desktop-projects/welcome>. `dev` takes `--port`.

- The **Device** tab in the side panel switches light and dark, and the platform (macOS, Windows,
  Linux). The platform changes the window chrome, the tray and the wording. The WSL screens are
  linked only on Windows.
- `f` opens the flow canvas, with an arrow for every link between screens.
- [prototype.md](prototypes/desktop-projects/prototype.md) says how to walk the flow, the rules the
  screens do not show, and the questions the prototype leaves open. The viewer shows it beside the
  screens.
- Comments left in the viewer are written back to
  [annotations.json](prototypes/desktop-projects/annotations.json).

`pnpm --filter vinta-maestro-desktop build` writes a static, read-only copy to
`prototype-lab-dist/` to hand to someone.

## Layout

| Path | What it holds |
|---|---|
| `prototypes/desktop-projects/screens/` | One file per state, `NN-<screen>.<state>.tsx`. Each is a few lines: it picks a view and a variant. |
| `src/views/` | The screens themselves, one module per area (welcome, home, add, project, setup, settings, system). |
| `src/kit/` | The window: title bar per platform, sidebar, in-frame dialog, and the stand-in for maestro's page. |
| `src/model.ts` | The shapes the shell would work with and the made-up data in them. No real project, path, person or run. |
| `src/device.ts`, `prototype-lab.tabs.tsx` | The Device tab and its state. |

A new state is a new file under `screens/` plus a variant in its view. Navigate only from buttons,
links and hotspots, so the flow canvas can draw the link.

## Checks

```bash
pnpm --filter vinta-maestro-desktop typecheck
```

The viewer's Problems tab lists structural problems (a link to a screen that does not exist, a note
pinned to a missing target).

## The agent skills

prototype-lab ships skills that walk a coding agent through building a prototype. They are not
committed here. To install them for a session:

```bash
pnpm --filter vinta-maestro-desktop exec prototype-lab install-skill --target ai-tools/skills
```

`ai-tools/` is ignored in this package.
