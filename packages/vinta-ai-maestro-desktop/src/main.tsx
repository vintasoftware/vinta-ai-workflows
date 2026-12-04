import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import './app.css'
import { App } from './App.tsx'
import { fakeBridge, inTauri, tauriBridge } from './bridge.ts'

const root = document.getElementById('root')
if (root === null) throw new Error('index.html has no #root')

// Follows the OS appearance, like maestro's page.
const dark = window.matchMedia('(prefers-color-scheme: dark)')
const applyTheme = () => document.documentElement.classList.toggle('dark', dark.matches)
applyTheme()
dark.addEventListener('change', applyTheme)

const bridge = inTauri() ? await tauriBridge() : fakeBridge()
createRoot(root).render(
  <StrictMode>
    <App bridge={bridge} />
  </StrictMode>,
)
