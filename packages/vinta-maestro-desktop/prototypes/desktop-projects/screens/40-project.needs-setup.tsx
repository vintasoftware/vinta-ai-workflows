import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Needs setup', viewport: 'desktop' }

export default function ProjectNeedsSetup() {
  return <ProjectScreen variant="needs-setup" />
}
