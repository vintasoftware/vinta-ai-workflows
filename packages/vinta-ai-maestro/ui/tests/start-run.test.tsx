/**
 * **Start run** while the job builds the run's lanes (§10). The request
 * answers once the run is under way, which took fifteen seconds of a bare
 * "Starting the run…" in an e2e run and read as a page that had stopped.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { StartRun } from '../src/StartRun.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.location.hash = ''
})

test('says what it waits for, with the seconds waited, and opens the monitor on the run id', async () => {
  vi.useFakeTimers()
  let answer: (runId: string) => void = () => {}
  const workflows = { start: vi.fn(() => new Promise<string>((resolve) => (answer = resolve))) }
  const { container } = render(<StartRun workflows={workflows} workflowId="plan-1" />)

  fireEvent.click(container.querySelector('[data-action="start-run"]') as HTMLElement)
  fireEvent.click(container.querySelector('[data-action="start-run-confirm"]') as HTMLElement)
  const waiting = (): string => container.querySelector('[data-start-run-waiting]')?.textContent ?? ''
  expect(waiting()).toContain('provisioning a worktree per lane')
  expect(waiting()).toContain('(0s)')

  await act(async () => {
    vi.advanceTimersByTime(7_000)
  })
  expect(waiting()).toContain('(7s)')

  await act(async () => answer('plan-1-abc'))
  expect(window.location.hash).toBe('#/runs/plan-1-abc')
})
