import type { ScreenMeta } from 'vinta-prototype-lab'

import { WelcomeScreen } from '../../../src/views/welcome.tsx'

export const screen: Partial<ScreenMeta> = { title: 'First launch', variantLabel: 'Tools found', viewport: 'desktop' }

export default function Welcome() {
  return <WelcomeScreen />
}
