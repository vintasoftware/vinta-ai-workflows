import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectDetailsScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project details', variantLabel: 'Things to look at', viewport: 'desktop' }

export default function ProjectDetailsProblems() {
  return <ProjectDetailsScreen variant="problems" />
}
