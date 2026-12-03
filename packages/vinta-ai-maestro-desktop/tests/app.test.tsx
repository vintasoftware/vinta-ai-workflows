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
    expect(screen.getAllByText('checkout-service').length).toBeGreaterThan(0)

    fireEvent.click(screen.getAllByRole('button', { name: 'Add project' })[0]!)
    await act(async () => {})
    expect(screen.getByText('this project is already in the list')).toBeTruthy()
  })
})

describe('text', () => {
  it('says ids and ages, nothing else', () => {
    expect(itemRef({ key: 'k', kind: 'interview', scope: { authoringId: 's2' }, since: 0, route: '#/', reason: 'interview waiting' })).toBe('session s2')
    expect(age(0, 3 * 60_000)).toBe('3 min')
    expect(age(0, 3 * 3_600_000)).toBe('3 h')
  })
})
