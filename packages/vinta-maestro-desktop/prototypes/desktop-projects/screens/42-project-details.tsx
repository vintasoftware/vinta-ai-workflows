import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectDetailsScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project details', variantLabel: 'Healthy', viewport: 'desktop' }

export default function ProjectDetails() {
  return <ProjectDetailsScreen />
}
