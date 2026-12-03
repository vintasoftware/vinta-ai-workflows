import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Open, on another machine', viewport: 'desktop' }

export default function ProjectRemote() {
  return <ProjectScreen variant="remote" />
}
