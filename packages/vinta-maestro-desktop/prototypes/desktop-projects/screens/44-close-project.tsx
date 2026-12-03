import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Close project', variantLabel: 'With live work', viewport: 'desktop' }

export default function CloseProject() {
  return <ProjectScreen variant="close" />
}
