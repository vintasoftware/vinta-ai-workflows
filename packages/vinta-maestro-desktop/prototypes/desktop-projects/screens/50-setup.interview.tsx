import type { ScreenMeta } from 'vinta-prototype-lab'

import { SetupScreen } from '../../../src/views/setup.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Set up a project', variantLabel: 'Interview', viewport: 'desktop' }

export default function SetupInterview() {
  return <SetupScreen variant="interview" />
}
