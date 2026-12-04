import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { Progress } from '../src/ui/progress.tsx'
import { Spinner } from '../src/ui/spinner.tsx'

afterEach(cleanup)

test('a value fills the bar that far and says so to assistive tech', () => {
  const { container } = render(<Progress value={40} aria-label="Done" />)
  const bar = container.querySelector('[data-slot="progress"]')
  const indicator = container.querySelector<HTMLElement>('[data-slot="progress-indicator"]')
  expect(bar?.getAttribute('aria-valuenow')).toBe('40')
  expect(indicator?.style.transform).toBe('translateX(-60%)')
  expect(indicator?.className).not.toContain('animate-progress-indeterminate')
})

test('a null value is indeterminate: no number, a sweeping bar that holds still under reduced motion', () => {
  const { container } = render(<Progress value={null} aria-label="Working" />)
  const bar = container.querySelector('[data-slot="progress"]')
  const indicator = container.querySelector<HTMLElement>('[data-slot="progress-indicator"]')
  expect(bar?.getAttribute('data-state')).toBe('indeterminate')
  expect(bar?.hasAttribute('aria-valuenow')).toBe(false)
  expect(indicator?.style.transform).toBe('')
  expect(indicator?.className).toContain('animate-progress-indeterminate')
  expect(indicator?.className).toContain('motion-reduce:animate-none')
})

test('the spinner is a status named Loading, unless the caller names or hides it', () => {
  const named = render(<Spinner />)
  const spinner = named.container.querySelector('[data-slot="spinner"]')
  expect(spinner?.getAttribute('role')).toBe('status')
  expect(spinner?.getAttribute('aria-label')).toBe('Loading')
  cleanup()

  const hidden = render(<Spinner aria-hidden="true" className="size-3" />)
  const quiet = hidden.container.querySelector('[data-slot="spinner"]')
  expect(quiet?.getAttribute('aria-hidden')).toBe('true')
  expect(quiet?.getAttribute('class')).toContain('size-3')
})
