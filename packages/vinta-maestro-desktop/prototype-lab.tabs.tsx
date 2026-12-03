import { definePanelTabs } from 'vinta-prototype-lab'

import { type Appearance, type Platform, setDevice, useDevice } from './src/device.ts'

const APPEARANCES: readonly { id: Appearance; label: string }[] = [
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]

const PLATFORMS: readonly { id: Platform; label: string }[] = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
]

/** The OS facts the shell reacts to, which the viewer cannot set: appearance and platform. */
function DeviceTab() {
  const device = useDevice()
  const button = (pressed: boolean) =>
    `rounded-md border px-3 py-1.5 text-sm ${pressed ? 'border-primary bg-primary text-primary-foreground' : 'bg-background'}`
  return (
    <div className="flex flex-col gap-4 p-3 text-sm">
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Appearance</h3>
        <p className="text-muted-foreground">The app follows the OS setting. Flip it here to check every screen in both.</p>
        <div className="flex gap-2">
          {APPEARANCES.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={device.appearance === option.id}
              className={button(device.appearance === option.id)}
              onClick={() => setDevice({ appearance: option.id })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </section>
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Platform</h3>
        <p className="text-muted-foreground">
          Changes the window chrome, the tray, the wording (Finder, Explorer, Files) and what Add project offers: WSL
          shows on Windows only. The WSL screens always draw Windows.
        </p>
        <div className="flex flex-wrap gap-2">
          {PLATFORMS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={device.platform === option.id}
              className={button(device.platform === option.id)}
              onClick={() => setDevice({ platform: option.id })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}

export default definePanelTabs([{ id: 'device', label: 'Device', component: DeviceTab }])
