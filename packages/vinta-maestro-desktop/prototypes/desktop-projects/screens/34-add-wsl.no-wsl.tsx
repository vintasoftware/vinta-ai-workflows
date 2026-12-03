import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddWslScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add from WSL', variantLabel: 'No distro', viewport: 'desktop' }

export default function AddWslNoWsl() {
  return <AddWslScreen variant="no-wsl" />
}
