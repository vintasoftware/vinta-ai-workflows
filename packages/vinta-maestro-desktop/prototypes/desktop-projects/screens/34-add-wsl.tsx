import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddWslScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add from WSL', variantLabel: 'Choose distro and folder', viewport: 'desktop' }

export default function AddWsl() {
  return <AddWslScreen />
}
