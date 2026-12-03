import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add project', variantLabel: 'Choose where', viewport: 'desktop' }

export default function AddProject() {
  return <AddProjectScreen />
}
