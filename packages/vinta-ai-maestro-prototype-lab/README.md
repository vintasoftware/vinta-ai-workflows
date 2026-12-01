# vinta-ai-maestro-prototype-lab

The **Maestro** tab for [vinta-prototype-lab](https://github.com/vintasoftware/vinta-prototype-lab)'s viewer.

When [vinta-ai-maestro](../vinta-ai-maestro) hosts a prototype session, an agent builds the prototype
from your spec with prototype-lab's `build-prototype` skill. Maestro then runs `prototype-lab dev` for
you. This tab is where you tell that agent what to change. Each message carries what you were looking
at:

- the **screen** and its state;
- the **component** you picked, with its anchor id and the `file:line` it was written at;
- the **comment** you picked;
- the **frame**: viewport, width × height, zoom;
- the viewer's **Problems** list.

The agent edits the prototype in place, and the viewer reloads it. Its replies link back into the
prototype: a link like `[the confirm button](prototype:?screen=review&component=confirm-booking&viewport=mobile)`
shows that screen state, picks that component and switches the viewport.

## Install

In the project that has the prototypes:

```bash
npm install --save-dev vinta-ai-maestro-prototype-lab
```

Add the tab to the tabs module your `prototype-lab.config.ts` names:

```tsx
// prototype-lab.tabs.tsx
import { definePanelTabs } from 'vinta-prototype-lab'
import { maestroTabs } from 'vinta-ai-maestro-prototype-lab'

export default definePanelTabs([...maestroTabs(import.meta.env) /*, your own tabs */])
```

Pass `import.meta.env` from this module, as shown. Vite caches the package's own code across server
restarts, but it transforms your module afresh each time, so the tab always gets the token of the
server maestro is running now.

```ts
// prototype-lab.config.ts
prototypeLab({ tabs: './prototype-lab.tabs.tsx' })
```

It needs `react` 19 and `vinta-prototype-lab` 0.6.0 or later, as peer dependencies. It has no runtime
dependencies of its own, so none of the daemon's native modules come into your install.

## Using it

Start a prototype session from a finished spec on maestro's **New feature** page (**Build
prototype**), answer its questions there, and press **Open prototype** once it is built. In the
**Maestro** tab:

- What is on stage comes along with your message as dashed chips. **×** leaves one out.
- **Add** keeps the current references in the message, so you can go and pick something else, such as
  a second screen to compare.
- Type `@` to point at a screen, an anchored element on this screen, or a comment.
- **⌘/Ctrl + Enter** sends.
- **Approve prototype** ends the session. The agent marks `prototype.md` agreed, and the prototype
  becomes an input for the plan.

Opened from a `prototype-lab dev` you started yourself, the tab says there is no session and does
nothing else.

## How it reaches maestro

Maestro starts `prototype-lab dev` with three variables, which Vite hands to this tab:
`VITE_VINTA_AI_MAESTRO_URL`, `VITE_VINTA_AI_MAESTRO_SESSION` and `VITE_VINTA_AI_MAESTRO_TOKEN`. The
token reaches only that one session's `/prototype` routes and stops working when the server stops.
The daemon allows cross-origin requests only from that server's origin. A tab from an older or newer
release than the daemon is refused with `protocol_mismatch`, and the tab says which package to
update.

## Developing

From this directory: `pnpm run typecheck`, `pnpm test` and `pnpm run lint`. `pnpm run build` writes
`dist/`. `tests/protocol.test.ts` parses what the tab sends with maestro's own schemas, so the two
sides cannot drift apart.
