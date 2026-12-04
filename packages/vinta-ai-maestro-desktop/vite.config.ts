/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * The app's own window, built into `dist/` for Tauri to bundle. `pnpm dev`
 * serves it on 6110: inside `tauri dev` it talks to the Rust side, and in a
 * plain browser `src/bridge.ts` falls back to a made-up project list so the
 * screens can be worked on without the app.
 */
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  test: { environment: 'jsdom', include: ['tests/**/*.test.{ts,tsx}'] },
})
