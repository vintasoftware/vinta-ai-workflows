import type { ScreenMeta } from 'vinta-prototype-lab'

import { SetupScreen } from '../../../src/views/setup.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Set up a project', variantLabel: 'What will be written', viewport: 'desktop' }

export default function SetupPlan() {
  return <SetupScreen variant="plan" />
}
