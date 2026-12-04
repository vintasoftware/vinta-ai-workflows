/**
 * A sticky column that is always the rest of the window tall.
 *
 * The authoring page keeps the agent's conversation beside a long interview
 * round. A box that scrolls away with the page loses the conversation, and a
 * fixed-height box under the session header runs off the bottom of the window
 * until the page is scrolled. So the box sticks under the top bar, and its
 * height is whatever the window has left below its top edge:
 *
 * - At the top of the page its top edge is under the session header, so it is
 *   shorter and the header shows above it.
 * - Scrolling down moves its top edge up and it grows with every frame, until
 *   it sticks under the bar and is the window's height.
 * - It shrinks again only when its top edge moves back down, which is when the
 *   page is scrolled back up to the header.
 *
 * The height is written to the element's style, not to React state, because it
 * changes on every scroll frame and nothing else on the page depends on it.
 * Its top is read from the element's own computed `top`, so the stylesheet
 * says once where it sticks.
 */
import { useEffect, useLayoutEffect, useState } from 'react'

/** Under this the box is too short to read; it runs past the window instead. */
const MIN_HEIGHT = 320

/**
 * Whether a media query matches, followed as it changes. jsdom has no
 * `matchMedia`, and matches nothing there.
 */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  )
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const list = window.matchMedia(query)
    const update = (): void => setMatches(list.matches)
    update()
    list.addEventListener('change', update)
    return () => list.removeEventListener('change', update)
  }, [query])
  return matches
}

/**
 * Size the element to reach `gap` pixels above the window's bottom, from its
 * top edge or from where it sticks, whichever is lower. Off, the element's
 * height is its content's again.
 *
 * Returns a callback ref: the element can mount after the hook first runs (a
 * page that renders it once its data has loaded), and is followed from then.
 */
export function useStickyFill<T extends HTMLElement>(enabled: boolean, gap: number): (element: T | null) => void {
  const [element, setElement] = useState<T | null>(null)

  // Before paint, so the box never shows a frame at its content's height.
  useLayoutEffect(() => {
    if (element === null || !enabled) return
    const fit = (): void => {
      const stuck = Number.parseFloat(getComputedStyle(element).top)
      const top = Math.max(element.getBoundingClientRect().top, Number.isNaN(stuck) ? 0 : stuck)
      element.style.height = `${Math.max(MIN_HEIGHT, Math.round(window.innerHeight - top - gap))}px`
    }
    fit()
    // Scroll events already arrive once a frame; measuring in the handler
    // keeps the bottom edge with the page instead of a frame behind it.
    window.addEventListener('scroll', fit, { passive: true })
    window.addEventListener('resize', fit)
    // What is above the box can change height without a scroll: a notice, an
    // alert, the header's status.
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    resize?.observe(document.body)
    return () => {
      window.removeEventListener('scroll', fit)
      window.removeEventListener('resize', fit)
      resize?.disconnect()
      element.style.removeProperty('height')
    }
  }, [element, enabled, gap])

  return setElement
}
