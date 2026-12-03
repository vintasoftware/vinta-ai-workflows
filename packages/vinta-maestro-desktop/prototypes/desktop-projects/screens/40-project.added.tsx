import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Just added', viewport: 'desktop' }

export default function ProjectAdded() {
  return <ProjectScreen variant="added" />
}
