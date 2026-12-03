import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Not a git repository', viewport: 'desktop' }

export default function CheckProjectNotARepo() {
  return <CheckProjectScreen variant="not-a-repo" />
}
