import type { ScreenMeta } from 'vinta-prototype-lab'

import { AddRemoteScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Attach to another machine', variantLabel: 'Nothing answers', viewport: 'desktop' }

export default function AddRemoteUnreachable() {
  return <AddRemoteScreen variant="unreachable" />
}
