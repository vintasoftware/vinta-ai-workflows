import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectDetailsScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project details', variantLabel: 'In WSL', viewport: 'desktop' }

export default function ProjectDetailsWsl() {
  return <ProjectDetailsScreen variant="wsl" />
}
