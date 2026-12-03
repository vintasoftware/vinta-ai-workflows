import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Opened at a waiting item', viewport: 'desktop' }

export default function ProjectAtRoute() {
  return <ProjectScreen variant="at-route" />
}
