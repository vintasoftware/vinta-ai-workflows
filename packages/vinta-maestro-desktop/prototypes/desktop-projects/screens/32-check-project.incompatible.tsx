import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Skills too old', viewport: 'desktop' }

export default function CheckProjectIncompatible() {
  return <CheckProjectScreen variant="incompatible" />
}
