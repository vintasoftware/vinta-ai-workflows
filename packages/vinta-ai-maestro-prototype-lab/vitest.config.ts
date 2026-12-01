import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

/** DOM tests only: the tab runs in prototype-lab's viewer and nowhere else. */
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'jsdom',
  },
})
