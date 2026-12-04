# vinta-ai-maestro-tab

The **Maestro** tab for [vinta-prototype-lab](https://www.npmjs.com/package/vinta-prototype-lab)'s
viewer. It lets maestro's prototype session talk to the person reviewing a
prototype: chat, screen and component references, and the session's state.
It imports React and prototype-lab and nothing else, so a project that
prototypes installs this package and not maestro itself.

```bash
npm install --save-dev vinta-prototype-lab vinta-ai-maestro-tab
```

In the tabs module that `prototype-lab.config.ts` names in `tabs`:

```ts
import { definePanelTabs } from 'vinta-prototype-lab'
import { maestroTabs } from 'vinta-ai-maestro-tab'

export default definePanelTabs([...maestroTabs(import.meta.env)])
```

Pass that module's own `import.meta.env`: maestro starts the prototype server
with the session's address and token in it.

It carries the same version as maestro and speaks a protocol maestro checks
(`PROTOTYPE_PROTOCOL`). A maestro that refuses this tab answers
`protocol_mismatch` and names this package to update. Until 0.11 the tab was the
`vinta-ai-maestro/prototype-lab` export, which still re-exports this package
for one release cycle.

## Developing

`src/protocol.ts` mirrors maestro's `src/authoring/prototype-wire.ts`, and
`tests/protocol.test.ts` parses this side's output with maestro's own schemas,
from the workspace source. Change both packages together, and bump
`PROTOTYPE_PROTOCOL` on a breaking change.

```bash
pnpm run typecheck && pnpm test && pnpm run build
```
