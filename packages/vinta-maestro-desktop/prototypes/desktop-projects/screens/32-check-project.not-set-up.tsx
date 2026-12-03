import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Not set up', viewport: 'desktop' }

export default function CheckProjectNotSetUp() {
  return <CheckProjectScreen variant="not-set-up" />
}
