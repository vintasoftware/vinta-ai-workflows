import type { ScreenMeta } from 'vinta-prototype-lab'

import { WelcomeScreen } from '../../../src/views/welcome.tsx'

export const screen: Partial<ScreenMeta> = { title: 'First launch', variantLabel: 'Reading the environment', viewport: 'desktop' }

export default function WelcomeEnvResolving() {
  return <WelcomeScreen variant="env-resolving" />
}
