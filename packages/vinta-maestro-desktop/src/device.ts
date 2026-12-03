/**
 * The two OS facts the shell reacts to, set from the viewer's **Device** tab: light or dark, and
 * which platform's window chrome to draw.
 *
 * The real app follows the OS for both. The viewer has no switch for either, so the tab writes the
 * choice here and every mounted screen re-renders with it. Kept in localStorage so a reload keeps
 * it; reads are wrapped because storage can be unavailable.
 */
import { useSyncExternalStore } from 'react'

export type Appearance = 'light' | 'dark'
export type Platform = 'macos' | 'windows' | 'linux'

export interface Device {
  appearance: Appearance
  platform: Platform
}

const KEY = 'maestro-desktop:device'
const EVENT = 'maestro-desktop:device'
const DEFAULT: Device = { appearance: 'light', platform: 'macos' }

function read(): Device {
  try {
    const raw = window.localStorage.getItem(KEY)
    if (raw === null) return DEFAULT
    const parsed = JSON.parse(raw) as Partial<Device>
    return {
      appearance: parsed.appearance === 'dark' ? 'dark' : 'light',
      platform: parsed.platform === 'windows' || parsed.platform === 'linux' ? parsed.platform : 'macos',
    }
  } catch {
    return DEFAULT
  }
}

let current: Device | null = null

export function setDevice(change: Partial<Device>): void {
  current = { ...(current ?? read()), ...change }
  try {
    window.localStorage.setItem(KEY, JSON.stringify(current))
  } catch {
    // The choice still applies until the page reloads.
  }
  window.dispatchEvent(new Event(EVENT))
}

function subscribe(onChange: () => void): () => void {
  const handler = () => onChange()
  const onStorage = () => {
    current = read()
    onChange()
  }
  window.addEventListener(EVENT, handler)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(EVENT, handler)
    window.removeEventListener('storage', onStorage)
  }
}

export function useDevice(): Device {
  return useSyncExternalStore(
    subscribe,
    () => current ?? (current = read()),
    () => DEFAULT,
  )
}
