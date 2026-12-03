import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Open in a terminal', viewport: 'desktop' }

export default function CheckProjectAlreadyServed() {
  return <CheckProjectScreen variant="already-served" />
}
