import type { ScreenMeta } from 'vinta-prototype-lab'

import { SetupScreen } from '../../../src/views/setup.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Set up a project', variantLabel: 'What was written', viewport: 'desktop' }

export default function SetupReview() {
  return <SetupScreen variant="review" />
}
