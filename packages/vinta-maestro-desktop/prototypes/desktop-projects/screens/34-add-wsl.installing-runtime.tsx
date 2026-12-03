import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddWslScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add from WSL', variantLabel: 'Copying the runtime', viewport: 'desktop' }

export default function AddWslInstallingRuntime() {
  return <AddWslScreen variant="installing-runtime" />
}
