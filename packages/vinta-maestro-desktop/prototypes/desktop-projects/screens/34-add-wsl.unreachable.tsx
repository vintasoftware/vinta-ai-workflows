import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddWslScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Add from WSL', variantLabel: 'Windows can\'t reach it', viewport: 'desktop' }

export default function AddWslUnreachable() {
  return <AddWslScreen variant="unreachable" />
}
