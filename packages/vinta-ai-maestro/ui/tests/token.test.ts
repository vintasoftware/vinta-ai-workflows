import { afterEach, expect, test } from 'vitest'
import { currentToken, inDesktopApp } from '../src/token.ts'

afterEach(() => {
  delete (globalThis as { __VINTA_AI_MAESTRO__?: unknown }).__VINTA_AI_MAESTRO__
  history.replaceState(null, '', '/')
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
