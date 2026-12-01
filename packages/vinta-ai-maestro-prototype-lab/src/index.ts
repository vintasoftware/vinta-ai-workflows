/**
 * vinta-ai-maestro-prototype-lab: the Maestro tab for vinta-prototype-lab's
 * viewer (SPEC §22.4 in vinta-ai-maestro).
 *
 * Add it to the project's tabs module, named by `tabs` in
 * `prototype-lab.config.ts`, passing that module's own `import.meta.env`
 * (`config.ts` says why it must be the project's module that reads it):
 *
 *     import { definePanelTabs } from 'vinta-prototype-lab'
 *     import { maestroTabs } from 'vinta-ai-maestro-prototype-lab'
 *
 *     export default definePanelTabs([...maestroTabs(import.meta.env)])
 */
import './tab.css'

import type { CustomPanelTab } from 'vinta-prototype-lab'

import { configFrom } from './config.ts'
import { maestroTab } from './MaestroTab.tsx'

export { createClient, type MaestroClient, MaestroRefused } from './client.ts'
export { configFrom, ENV_NAMES, type TabConfig } from './config.ts'
export { followLink, type PrototypeLink, parsePrototypeLink } from './links.ts'
export { ConnectedTab, maestroTab } from './MaestroTab.tsx'
export * from './protocol.ts'
export { stageReferences } from './references.ts'

/** The tab list to spread into `definePanelTabs`, for the environment maestro started the server with. */
export function maestroTabs(env: Readonly<Record<string, unknown>>): readonly CustomPanelTab[] {
  return [{ id: 'maestro', label: 'Maestro', component: maestroTab(configFrom(env)) }]
}
