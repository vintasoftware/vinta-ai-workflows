import type { ScreenMeta } from 'vinta-prototype-lab'

import { SettingsScreen } from '../../../src/views/settings.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Settings', variantLabel: 'A tool went missing', viewport: 'desktop' }

export default function SettingsEnvProblem() {
  return <SettingsScreen variant="env-problem" />
}
