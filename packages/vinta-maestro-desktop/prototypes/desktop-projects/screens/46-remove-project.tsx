import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Remove project', variantLabel: 'Confirm', viewport: 'desktop' }

export default function RemoveProject() {
  return <ProjectScreen variant="remove" />
}
