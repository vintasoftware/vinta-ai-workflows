import type { ScreenMeta } from 'vinta-prototype-lab'

import { SetupScreen } from '../../../src/views/setup.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Set up a project', variantLabel: 'Before the interview', viewport: 'desktop' }

export default function SetupSession() {
  return <SetupScreen variant="session" />
}
