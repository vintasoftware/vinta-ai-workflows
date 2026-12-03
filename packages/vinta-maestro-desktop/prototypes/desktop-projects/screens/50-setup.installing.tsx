import type { ScreenMeta } from 'vinta-prototype-lab'

import { SetupScreen } from '../../../src/views/setup.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Set up a project', variantLabel: 'Writing', viewport: 'desktop' }

export default function SetupInstalling() {
  return <SetupScreen variant="installing" />
}
