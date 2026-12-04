import { afterEach, expect, test } from 'vitest'
import { currentToken, inDesktopApp } from '../src/token.ts'

afterEach(() => {
  delete (globalThis as { __VINTA_AI_MAESTRO__?: unknown }).__VINTA_AI_MAESTRO__
  history.replaceState(null, '', '/')
  sessionStorage.clear()
})

test('a browser reads the token from the URL ui printed', () => {
  history.replaceState(null, '', '/?token=from-url')
  expect(currentToken()).toBe('from-url')
  expect(inDesktopApp()).toBe(false)
})

test('inside Maestro Desktop the injected token wins, and no URL needs to carry one', () => {
  history.replaceState(null, '', '/')
  ;(globalThis as { __VINTA_AI_MAESTRO__?: unknown }).__VINTA_AI_MAESTRO__ = { token: 'from-app' }
  expect(currentToken()).toBe('from-app')
  expect(inDesktopApp()).toBe(true)
})

test('a tab opened from a one-time link reads the token the link left in its sessionStorage', () => {
  history.replaceState(null, '', '/')
  expect(currentToken()).toBe('')
  sessionStorage.setItem('vinta-ai-maestro.token', 'from-open-link')
  expect(currentToken()).toBe('from-open-link')
  history.replaceState(null, '', '/?token=from-url')
  expect(currentToken()).toBe('from-url')
})
