import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Ready', viewport: 'desktop' }

export default function CheckProject() {
  return <CheckProjectScreen />
}
