import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddRemoteScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Attach to another machine', variantLabel: 'Address', viewport: 'desktop' }

export default function AddRemote() {
  return <AddRemoteScreen />
}
