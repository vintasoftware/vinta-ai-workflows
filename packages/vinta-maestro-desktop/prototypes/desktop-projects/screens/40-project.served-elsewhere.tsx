import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Open in a terminal', viewport: 'desktop' }

export default function ProjectServedElsewhere() {
  return <ProjectScreen variant="served-elsewhere" />
}
