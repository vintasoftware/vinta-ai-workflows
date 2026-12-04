/**
 * What the flow drives: a page to find controls on, and a recording to put
 * cards and captions in. The browser run's `Recorder` is one (Playwright, one
 * page); the desktop run's `DesktopSurface` (`desktop.ts`) is the other, over
 * Maestro Desktop's own windows, with no browser at all.
 *
 * The page and locator types are the part of Playwright's the flow uses, so
 * Playwright's own `Page` and `Locator` satisfy them as they are.
 */
import type { MarkKind } from './recorder.ts'
import { type Target, textMatcher } from './scenario.ts'

export type TextMatch = string | RegExp

export interface ByName {
  name?: TextMatch
  exact?: boolean
}

export interface LocatorLike {
  first(): LocatorLike
  nth(index: number): LocatorLike
  filter(options: { visible?: boolean; hasText?: TextMatch }): LocatorLike
  and(other: LocatorLike): LocatorLike
  getByRole(role: string, options?: ByName): LocatorLike
  count(): Promise<number>
  getAttribute(name: string): Promise<string | null>
  isVisible(): Promise<boolean>
  fill(value: string): Promise<void>
  selectOption(value: string): Promise<unknown>
  waitFor(options: {
    state: 'attached' | 'detached' | 'visible' | 'hidden'
    timeout?: number
  }): Promise<void>
}

export interface PageLike {
  locator(selector: string): LocatorLike
  getByRole(role: string, options?: ByName): LocatorLike
  getByLabel(text: TextMatch, options?: { exact?: boolean }): LocatorLike
  getByText(text: TextMatch, options?: { exact?: boolean }): LocatorLike
  getByPlaceholder(text: TextMatch, options?: { exact?: boolean }): LocatorLike
  /** Playwright answers at once; a desktop window has to be asked. */
  url(): string | Promise<string>
  waitForLoadState(state: 'domcontentloaded'): Promise<void>
  mouse: { wheel(deltaX: number, deltaY: number): Promise<void> }
}

export interface Surface {
  readonly page: PageLike
  goto(url: string): Promise<void>
  locate(target: Target): LocatorLike
  click(target: Target | LocatorLike, timeout?: number): Promise<void>
  /** Types visibly, key by key, after clearing the field. */
  type(target: Target | LocatorLike, text: string, delay?: number): Promise<void>
  card(title: string, subtitle?: string, ms?: number): Promise<void>
  /** A caption along the bottom; an empty text removes it. */
  caption(text: string): Promise<void>
  /** Brackets a wait on agents, which the edit fast-forwards. */
  idle<T>(work: () => Promise<T>): Promise<T>
  mark(kind: MarkKind, label?: string, seconds?: number): void
  /** Seconds into this segment's video. */
  elapsed(): number
}

/** A scenario's target on `page`. */
export function locateIn(page: PageLike, target: Target): LocatorLike {
  let locator: LocatorLike
  if ('role' in target) {
    locator = page.getByRole(target.role, {
      ...(target.name === undefined ? {} : { name: textMatcher(target.name) }),
      exact: target.exact ?? false,
    })
  } else if ('text' in target)
    locator = page.getByText(textMatcher(target.text), { exact: target.exact ?? false })
  else if ('label' in target)
    locator = page.getByLabel(textMatcher(target.label), { exact: target.exact ?? false })
  else if ('placeholder' in target) locator = page.getByPlaceholder(textMatcher(target.placeholder))
  else locator = page.locator(target.css)
  return target.nth === undefined ? locator.first() : locator.nth(target.nth)
}

export const isLocator = (value: Target | LocatorLike): value is LocatorLike =>
  typeof (value as LocatorLike).count === 'function'
