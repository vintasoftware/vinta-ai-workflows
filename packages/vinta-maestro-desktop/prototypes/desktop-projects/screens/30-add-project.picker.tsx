import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add project', variantLabel: 'Folder dialog', viewport: 'desktop' }

export default function AddProjectPicker() {
  return <AddProjectScreen variant="picker" />
}
