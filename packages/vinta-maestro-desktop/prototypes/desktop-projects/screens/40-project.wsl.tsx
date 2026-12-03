import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Open, in WSL', viewport: 'desktop' }

export default function ProjectWsl() {
  return <ProjectScreen variant="wsl" />
}
