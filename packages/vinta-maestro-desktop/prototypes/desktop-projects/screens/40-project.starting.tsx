import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Starting', viewport: 'desktop' }

export default function ProjectStarting() {
  return <ProjectScreen variant="starting" />
}
