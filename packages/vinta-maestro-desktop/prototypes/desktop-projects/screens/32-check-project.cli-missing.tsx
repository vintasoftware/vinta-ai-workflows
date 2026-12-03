import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Agents can\'t start', viewport: 'desktop' }

export default function CheckProjectCliMissing() {
  return <CheckProjectScreen variant="cli-missing" />
}
