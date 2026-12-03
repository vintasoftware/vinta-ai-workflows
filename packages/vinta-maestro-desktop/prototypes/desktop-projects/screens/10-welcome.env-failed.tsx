import type { ScreenMeta } from 'vinta-prototype-lab'

import { WelcomeScreen } from '../../../src/views/welcome.tsx'

export const screen: Partial<ScreenMeta> = { title: 'First launch', variantLabel: 'Environment couldn\'t be read', viewport: 'desktop' }

export default function WelcomeEnvFailed() {
  return <WelcomeScreen variant="env-failed" />
}
