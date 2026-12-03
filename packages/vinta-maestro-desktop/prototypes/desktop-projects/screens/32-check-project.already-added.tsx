import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Already in the list', viewport: 'desktop' }

export default function CheckProjectAlreadyAdded() {
  return <CheckProjectScreen variant="already-added" />
}
