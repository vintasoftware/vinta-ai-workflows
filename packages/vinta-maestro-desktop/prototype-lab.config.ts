import { defineConfig } from 'vite'
import { prototypeLab } from 'vinta-prototype-lab/vite'

export default defineConfig({
  plugins: [
    prototypeLab({
      title: 'Maestro Desktop',
      css: './src/styles.css',
      storybook: false,
      tabs: './prototype-lab.tabs.tsx',
    }),
  ],
})
