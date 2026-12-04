import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App.tsx'
import { type Bridge, fakeBridge } from '../src/bridge.ts'
import { age, itemRef } from '../src/text.ts'

afterEach(cleanup)

async function mount(bridge: Bridge = fakeBridge()) {
  const view = render(<App bridge={bridge} />)
  await act(async () => {})
  return view
}

describe('the app window', () => {
  it('lists what is waiting across projects, and a row goes to its route', async () => {
    const bridge = fakeBridge()
    const show = vi.spyOn(bridge, 'showProject')
    await mount(bridge)

    const list = screen.getByLabelText('Waiting on you')
    expect(within(list).getByText('Waiting for the operator')).toBeTruthy()
    expect(within(list).getByText('node p3 in run r1')).toBeTruthy()

    fireEvent.click(within(list).getByRole('button'))
    expect(show).toHaveBeenCalledWith('p0000000000000001', '#/runs/r1/nodes/p3')
  })

  it('opens a closed project and shows its check', async () => {
    const bridge = fakeBridge()
    await mount(bridge)
    fireEvent.click(screen.getAllByText('billing-api')[0]!)
    await act(async () => {})

    expect(screen.getByLabelText('Project check').textContent).toContain('a git repository')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Go to project' })).toBeTruthy()
  })

  it('removes a project only after asking, and says nothing on disk changes', async () => {
    const bridge = fakeBridge()
    const remove = vi.spyOn(bridge, 'removeProject')
    await mount(bridge)
    fireEvent.click(screen.getAllByText('billing-api')[0]!)
    await act(async () => {})

    expect(screen.getByText(/Nothing in its folder changes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove project' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove billing-api' }))
    await act(async () => {})
    expect(remove).toHaveBeenCalledWith('p0000000000000002')
    expect(screen.queryByText('billing-api')).toBeNull()
  })

  it('adds the folder the OS dialog returns, and shows a refusal', async () => {
    const bridge = fakeBridge()
    await mount(bridge)
    fireEvent.click(screen.getAllByRole('button', { name: 'Add project' })[0]!)
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'checkout-service' })).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: 'Add project' })[0]!)
    await act(async () => {})
    expect(screen.getByText('this project is already in the list')).toBeTruthy()
  })
})

describe('remote projects', () => {
  const paste = (address: string) => {
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: address } })
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Add and connect)$/ }))
  }

  it('adds one from a pasted loopback address and never lists its token', async () => {
    const bridge = fakeBridge()
    const add = vi.spyOn(bridge, 'addRemoteProject')
    await mount(bridge)
    fireEvent.click(screen.getByRole('button', { name: 'Add remote project' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'devbox shop' } })
    paste('http://127.0.0.1:47123/?token=secret')
    await act(async () => {})

    expect(add).toHaveBeenCalledWith('http://127.0.0.1:47123/?token=secret', 'devbox shop')
    expect(screen.getByRole('heading', { name: 'devbox shop' })).toBeTruthy()
    expect(screen.getByText('http://127.0.0.1:47123')).toBeTruthy()
    expect(document.body.textContent).not.toContain('secret')
    // Its check runs on its own machine.
    expect(screen.queryByLabelText('Project check')).toBeNull()
  })

  it('refuses an address that is not loopback', async () => {
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add remote project' }))
    paste('http://10.0.0.5:47123/?token=t')
    await act(async () => {})
    expect(screen.getByText(/only a loopback address/)).toBeTruthy()
  })

  it('connects a listed one again from a fresh address instead of opening it', async () => {
    const bridge = fakeBridge()
    const id = await bridge.addRemoteProject('http://127.0.0.1:47123/?token=t', 'devbox')
    await bridge.closeProject(id)
    const connect = vi.spyOn(bridge, 'connectRemote')
    await mount(bridge)
    fireEvent.click(screen.getAllByText('devbox')[0]!)
    await act(async () => {})

    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
    paste('http://127.0.0.1:47200/?token=u')
    await act(async () => {})
    expect(connect).toHaveBeenCalledWith(id, 'http://127.0.0.1:47200/?token=u')
    expect(screen.getByRole('button', { name: 'Go to project' })).toBeTruthy()
  })
})

describe('opening in a browser, and WSL projects', () => {
  it('opens an open project in the browser through the app, never with a token in the window', async () => {
    const bridge = fakeBridge()
    const open = vi.spyOn(bridge, 'openInBrowser')
    await mount(bridge)
    fireEvent.click(screen.getAllByText('storefront')[0]!)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }))
    await act(async () => {})
    expect(open).toHaveBeenCalledWith('p0000000000000001')
  })

  it('adds a project from a listed distro and its Linux folder', async () => {
    const bridge = fakeBridge()
    const add = vi.spyOn(bridge, 'addWslProject')
    await mount(bridge)
    fireEvent.click(screen.getByRole('button', { name: 'Add WSL project' }))
    await act(async () => {})
    fireEvent.change(screen.getByLabelText('Distro'), { target: { value: 'Debian' } })
    fireEvent.change(screen.getByLabelText('Folder inside the distro'), { target: { value: '/home/dev/shop' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add this folder' }))
    await act(async () => {})
    expect(add).toHaveBeenCalledWith('Debian', '/home/dev/shop')
    expect(screen.getByRole('heading', { name: 'shop' })).toBeTruthy()
  })

  it('warns before closing a WSL project whose runs WSL may stop, and closes only when asked', async () => {
    const bridge = fakeBridge()
    const close = vi.spyOn(bridge, 'closeProject')
    await mount(bridge)
    fireEvent.click(screen.getAllByText('ledger')[0]!)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    expect(screen.getByText(/1 run is still going/)).toBeTruthy()
    expect(close).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Keep it open' }))
    expect(screen.queryByText(/1 run is still going/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }))
    await act(async () => {})
    expect(close).toHaveBeenCalledWith('p0000000000000003')
  })

  it('closes a local project without asking', async () => {
    const bridge = fakeBridge()
    const close = vi.spyOn(bridge, 'closeProject')
    await mount(bridge)
    fireEvent.click(screen.getAllByText('storefront')[0]!)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    expect(close).toHaveBeenCalledWith('p0000000000000001')
  })
})

describe('text', () => {
  it('says ids and ages, nothing else', () => {
    expect(itemRef({ key: 'k', kind: 'interview', scope: { authoringId: 's2' }, since: 0, route: '#/', reason: 'interview waiting' })).toBe('session s2')
    expect(age(0, 3 * 60_000)).toBe('3 min')
    expect(age(0, 3 * 3_600_000)).toBe('3 h')
  })
})
