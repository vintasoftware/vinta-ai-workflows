import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Open, after being closed', viewport: 'desktop' }

export default function ProjectDocsSite() {
  return <ProjectScreen variant="docs-site" />
}
