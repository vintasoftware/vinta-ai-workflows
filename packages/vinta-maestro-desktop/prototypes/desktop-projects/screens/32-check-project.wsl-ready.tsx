import type { ScreenMeta } from 'vinta-prototype-lab'

import { CheckProjectScreen } from '../../../src/views/add.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project check', variantLabel: 'Ready, in WSL', viewport: 'desktop' }

export default function CheckProjectWslReady() {
  return <CheckProjectScreen variant="wsl-ready" />
}
