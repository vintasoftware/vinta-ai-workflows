import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add project', variantLabel: 'On Windows, with WSL', viewport: 'desktop' }

export default function AddProjectWindows() {
  return <AddProjectScreen variant="windows" />
}
