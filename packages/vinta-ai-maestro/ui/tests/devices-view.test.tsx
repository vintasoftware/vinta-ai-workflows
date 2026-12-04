/**
 * Settings → Devices (§25) on screen.
 *
 * The client is an in-memory double, as the settings view's is: the wire is
 * covered against a real daemon in `tests/devices.test.ts`, and what this file
 * asserts is the page — the list with its inline-confirmed Revoke, and the
 * pairing dialog walking from a QR to the four words to a decision. The double
 * plays the phone by moving the window's state between polls.
 */
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import type { DeviceRecord, PairingState, PairingWindow } from '../../src/daemon/device-wire.ts'
import { DevicesSection } from '../src/Devices.tsx'
import { DevicesRefused, type DevicesClient } from '../src/devices-client.ts'
import { SettingsView } from '../src/Settings.tsx'
import type { SettingsClient } from '../src/settings-client.ts'

const NOW = Date.now()

/** Synthetic devices. */
const PHONE: DeviceRecord = {
  id: 'dev-1',
  name: 'Test iPhone',
  platform: 'ios',
  model: 'iPhone 16',
  pairedAt: NOW - 3 * 86_400_000,
  lastSeenAt: NOW - 5 * 60_000,
  revokedAt: null,
}
const TABLET: DeviceRecord = {
  id: 'dev-2',
  name: 'Old tablet',
  platform: 'android',
  model: null,
  pairedAt: NOW - 30 * 86_400_000,
  lastSeenAt: NOW - 20 * 86_400_000,
  revokedAt: NOW - 86_400_000,
}

interface Double extends DevicesClient {
  devices: DeviceRecord[]
  state: PairingState | null
  addresses: string[]
  readonly calls: string[]
}

function double(devices: DeviceRecord[] = [PHONE, TABLET]): Double {
  const self: Double = {
    devices,
    state: null,
    addresses: ['192.168.1.20', 'studio.local'],
    calls: [],
    list: async () => {
      self.calls.push('list')
      return { devices: self.devices }
    },
    openPairing: async () => {
      self.calls.push('open')
      const window: PairingWindow = {
        id: `pairing-${self.calls.length}`,
        code: 'synthetic-code',
        uri: 'vinta-maestro://pair?v=1&code=synthetic-code&project=acme&port=4321&addr=192.168.1.20',
        addresses: self.addresses,
        port: 4321,
        expiresAt: Date.now() + 5 * 60_000,
      }
      self.state = { id: window.id, state: 'waiting', device: null, words: null, expiresAt: window.expiresAt, reason: null }
      return window
    },
    pairing: async (id) => {
      if (self.state === null || self.state.id !== id) throw new DevicesRefused('unknown_pairing')
      return self.state
    },
    openWindow: async () => ({ pairing: self.state === null || self.state.state === 'closed' ? null : self.state }),
    confirm: async (id) => {
      self.calls.push(`confirm:${id}`)
      if (self.state === null) throw new DevicesRefused('unknown_pairing')
      self.state = { ...self.state, state: 'confirmed' }
      return self.state
    },
    refuse: async (id) => {
      self.calls.push(`refuse:${id}`)
      if (self.state === null) throw new DevicesRefused('unknown_pairing')
      self.state = { ...self.state, state: 'closed', reason: self.state.state === 'waiting' ? 'cancelled' : 'refused' }
      return self.state
    },
    revoke: async (id) => {
      self.calls.push(`revoke:${id}`)
      const device = self.devices.find((other) => other.id === id)
      if (device === undefined) throw new DevicesRefused('unknown_device')
      const revoked = { ...device, revokedAt: Date.now() }
      self.devices = self.devices.map((other) => (other.id === id ? revoked : other))
      return { device: revoked }
    },
  }
  return self
}

/** The phone claims the open window. */
function claimed(client: Double): void {
  if (client.state === null) throw new Error('no window')
  client.state = {
    ...client.state,
    state: 'claimed',
    device: { name: 'Ana’s phone', platform: 'ios', model: null },
    words: ['view', 'leaf', 'meow', 'whiz'],
  }
}

afterEach(() => cleanup())

function button(scope: HTMLElement, action: string): HTMLButtonElement {
  const element = scope.querySelector(`[data-action="${action}"]`)
  if (!(element instanceof HTMLButtonElement)) throw new Error(`no ${action} button`)
  return element
}

async function openDialog(client: Double): Promise<HTMLElement> {
  const page = render(<DevicesSection devices={client} pollMs={10} />)
  await waitFor(() => expect(page.container.querySelector('[data-device-list]')).not.toBe(null))
  fireEvent.click(button(page.container, 'pair-device'))
  await waitFor(() => expect(document.body.querySelector('[data-pairing-qr]')).not.toBe(null))
  const dialog = document.body.querySelector('[data-pairing-dialog]')
  if (!(dialog instanceof HTMLElement)) throw new Error('no dialog')
  return dialog
}

test('lists the devices with their platform, pairing, last sighting and revocation', async () => {
  const { container } = render(<DevicesSection devices={double()} />)
  await waitFor(() => expect(container.querySelectorAll('[data-device]')).toHaveLength(2))
  const phone = container.querySelector('[data-device="dev-1"]') as HTMLElement
  expect(phone.querySelector('[data-device-name]')?.textContent).toBe('Test iPhone')
  expect(phone.querySelector('[data-device-platform]')?.textContent).toBe('ios · iPhone 16')
  expect(phone.textContent).toContain('paired 3d ago')
  expect(phone.textContent).toContain('last seen 5m ago')
  expect(phone.querySelector('[data-device-revoked]')).toBe(null)

  const tablet = container.querySelector('[data-device="dev-2"]') as HTMLElement
  expect(tablet.querySelector('[data-device-revoked]')?.textContent).toContain('revoked 1d ago')
  expect(tablet.querySelector('[data-action="revoke-device"]')).toBe(null)
})

test('says when nothing is paired', async () => {
  const { container } = render(<DevicesSection devices={double([])} />)
  await waitFor(() => expect(container.textContent).toContain('No device is paired'))
})

test('revoking is confirmed inline, and can be called off', async () => {
  const client = double()
  const { container } = render(<DevicesSection devices={client} />)
  await waitFor(() => expect(container.querySelector('[data-device="dev-1"]')).not.toBe(null))
  const row = container.querySelector('[data-device="dev-1"]') as HTMLElement

  fireEvent.click(button(row, 'revoke-device'))
  fireEvent.click(button(row, 'revoke-device-cancel'))
  expect(client.calls.filter((call) => call.startsWith('revoke'))).toEqual([])

  fireEvent.click(button(row, 'revoke-device'))
  expect(within(row).getByRole('group').textContent).toContain('must pair again')
  fireEvent.click(button(row, 'revoke-device-confirm'))
  await waitFor(() => expect(client.calls).toContain('revoke:dev-1'))
  await waitFor(() =>
    expect(container.querySelector('[data-device="dev-1"] [data-device-revoked]')).not.toBe(null),
  )
})

test('pairing: a QR and a countdown, then the claiming phone and its four words, then confirm', async () => {
  const client = double()
  const dialog = await openDialog(client)
  expect(dialog.querySelector('[data-pairing-state="waiting"]')).not.toBe(null)
  expect(dialog.querySelector('[data-pairing-countdown]')?.textContent).toMatch(/^[45]:\d\d$/)
  expect(dialog.querySelector('[data-pairing-qr] path')?.getAttribute('d')).toMatch(/^M\d+ \d+h1v1h-1z/)
  expect(dialog.querySelector('[data-pairing="loopback"]')).toBe(null)

  claimed(client)
  await waitFor(() => expect(dialog.querySelector('[data-pairing-state="claimed"]')).not.toBe(null))
  expect(dialog.querySelector('[data-pairing-device]')?.textContent).toBe('Ana’s phone')
  const words = [...dialog.querySelectorAll('[data-pairing-words] li')].map((item) => item.textContent)
  expect(words).toEqual(['view', 'leaf', 'meow', 'whiz'])

  fireEvent.click(button(dialog, 'confirm-pairing'))
  await waitFor(() => expect(client.calls.some((call) => call.startsWith('confirm:'))).toBe(true))
  await waitFor(() => expect(dialog.querySelector('[data-pairing-state="confirmed"]')).not.toBe(null))

  // The phone collects its token; the page sees the window close as paired and reloads the list.
  const lists = client.calls.filter((call) => call === 'list').length
  if (client.state === null) throw new Error('no window')
  client.state = { ...client.state, state: 'closed', reason: 'paired' }
  await waitFor(() => expect(dialog.querySelector('[data-pairing-outcome="paired"]')).not.toBe(null))
  await waitFor(() => expect(client.calls.filter((call) => call === 'list').length).toBeGreaterThan(lists))
})

test('pairing: a claim on a window the page did not open (ui --pair) opens the dialog with its words', async () => {
  const client = double()
  const page = render(<DevicesSection devices={client} pollMs={10} />)
  await waitFor(() => expect(page.container.querySelector('[data-device-list]')).not.toBe(null))
  // Opened in the terminal: the page never saw the code, and a waiting window does not interrupt it.
  client.state = { id: 'terminal-window', state: 'waiting', device: null, words: null, expiresAt: Date.now() + 60_000, reason: null }
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(document.body.querySelector('[data-pairing-dialog]')).toBe(null)

  claimed(client)
  await waitFor(() => expect(document.body.querySelector('[data-pairing-state="claimed"]')).not.toBe(null))
  const dialog = document.body.querySelector('[data-pairing-dialog]')
  if (!(dialog instanceof HTMLElement)) throw new Error('no dialog')
  expect(dialog.querySelector('[data-pairing-qr]')).toBe(null)
  expect([...dialog.querySelectorAll('[data-pairing-words] li')].map((item) => item.textContent)).toEqual(['view', 'leaf', 'meow', 'whiz'])
  expect(client.calls).not.toContain('open')

  fireEvent.click(button(dialog, 'confirm-pairing'))
  await waitFor(() => expect(client.calls).toContain('confirm:terminal-window'))
})

test('pairing: refusing a claim, and starting again with a new code', async () => {
  const client = double()
  const dialog = await openDialog(client)
  claimed(client)
  await waitFor(() => expect(dialog.querySelector('[data-pairing-state="claimed"]')).not.toBe(null))
  fireEvent.click(button(dialog, 'refuse-pairing'))
  await waitFor(() => expect(dialog.querySelector('[data-pairing-outcome="refused"]')).not.toBe(null))

  fireEvent.click(button(dialog, 'new-pairing'))
  await waitFor(() => expect(dialog.querySelector('[data-pairing-state="waiting"]')).not.toBe(null))
  expect(client.calls.filter((call) => call === 'open')).toHaveLength(2)
})

test('pairing: an expired window offers a new code', async () => {
  const client = double()
  const dialog = await openDialog(client)
  if (client.state === null) throw new Error('no window')
  client.state = { ...client.state, state: 'closed', reason: 'expired' }
  await waitFor(() => expect(dialog.querySelector('[data-pairing-outcome="expired"]')).not.toBe(null))
  expect(dialog.querySelector('[data-action="new-pairing"]')).not.toBe(null)
})

test('closing the dialog before deciding closes the window', async () => {
  const client = double()
  const dialog = await openDialog(client)
  fireEvent.click(button(dialog, 'close-pairing'))
  await waitFor(() => expect(client.calls.some((call) => call.startsWith('refuse:'))).toBe(true))
  expect(client.state?.reason).toBe('cancelled')
})

test('says a phone cannot reach a ui that listens on loopback only', async () => {
  const client = double()
  client.addresses = ['127.0.0.1']
  const dialog = await openDialog(client)
  expect(dialog.querySelector('[data-pairing="loopback"]')?.textContent).toContain('--announce')
})

test('the Settings page draws the Devices section under the file', async () => {
  const settings: SettingsClient = {
    read: async () => {
      throw new Error('unreachable')
    },
    check: async () => {
      throw new Error('unreachable')
    },
    save: async () => {
      throw new Error('unreachable')
    },
  }
  const { container } = render(<SettingsView settings={settings} devices={double()} />)
  await waitFor(() => expect(container.querySelector('[data-settings="devices"] [data-device="dev-1"]')).not.toBe(null))
})
