import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Open, another project', viewport: 'desktop' }

export default function ProjectBillingApi() {
  return <ProjectScreen variant="billing-api" />
}
