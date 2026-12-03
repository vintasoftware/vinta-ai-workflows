/**
 * A stand-in for prototype-lab's viewer API: the state a tab reads, a real
 * component tree built by prototype-lab's own `buildComponentTree` from a
 * screen's DOM, and spies for every action the tab may call.
 */
import { buildComponentTree, type PrototypeLabApi } from 'vinta-prototype-lab'
import { vi } from 'vitest'

/** A list screen: a card named `order-card` holding two buttons, one named `tag-filter`. */
export const LIST_SCREEN = `
  <div data-slot="card" data-proto-id="order-card" data-proto-src="prototypes/order-tags/screens/10-list.tsx:8:6:Card">
    <div data-slot="card-content" data-proto-src="prototypes/order-tags/screens/10-list.tsx:9:8:CardContent">
      <button data-slot="button" data-proto-id="tag-filter" data-proto-src="prototypes/order-tags/screens/10-list.tsx:12:10:Button">Filter by tag</button>
      <button data-slot="button" data-proto-src="prototypes/order-tags/screens/10-list.tsx:13:10:Button" aria-label="Clear">x</button>
    </div>
  </div>`

const screen = (id: string, variant: string, title: string, variantLabel = 'Default') => ({
  id,
  variant,
  title,
  variantLabel,
  viewport: 'desktop' as const,
  order: 10,
  // Vite's spelling: from the project root, with a leading slash.
  source: `/prototypes/order-tags/screens/10-${id}${variant === 'default' ? '' : `.${variant}`}.tsx`,
  Component: () => null,
})

const notes = [
  {
    id: 'filter-placement',
    target: 'tag-filter',
    screen: 'list',
    kind: 'question' as const,
    title: 'Filter above or beside?',
    number: 1,
  },
]

export function fakeApi(
  overrides: Partial<Record<keyof PrototypeLabApi, unknown>> = {},
): PrototypeLabApi {
  const frame = document.createElement('div')
  frame.innerHTML = LIST_SCREEN
  document.body.append(frame)
  const screens = [
    screen('list', 'default', 'Orders'),
    screen('list', 'empty', 'Orders', 'Empty'),
    screen('review', 'default', 'Review'),
  ]
  const prototype = {
    slug: 'order-tags',
    group: [],
    doc: { title: 'Order tags', body: '' },
    screens,
    annotations: notes,
    issues: [] as string[],
  }
  const api = {
    prototypes: [prototype],
    prototype,
    versionPrototype: prototype,
    screen: screens[0],
    screenId: 'list',
    variant: 'default',
    component: undefined,
    componentTree: buildComponentTree(frame),
    version: undefined,
    canGoBack: false,
    toggles: {
      notes: true,
      hotspots: false,
      inspect: false,
      canvas: false,
      arrows: true,
      screens: true,
      doc: true,
    },
    measuring: false,
    panelTab: 'maestro',
    viewport: 'desktop',
    deviceFrame: undefined,
    zoom: 'fit',
    presenting: undefined,
    notes,
    selectedNoteId: undefined,
    canEdit: true,
    canUploadShare: false,
    openPrototype: vi.fn(),
    goToScreen: vi.fn(),
    showScreen: vi.fn(),
    selectVariant: vi.fn(),
    back: vi.fn(),
    restart: vi.fn(),
    pickVersion: vi.fn(),
    pickComponent: vi.fn(),
    toggle: vi.fn(),
    setToggle: vi.fn(),
    openFlow: vi.fn(),
    toggleMeasure: vi.fn(),
    openTab: vi.fn(),
    selectNote: vi.fn(),
    composeComment: vi.fn(),
    setViewport: vi.fn(),
    setDeviceFrame: vi.fn(),
    setZoom: vi.fn(),
    present: vi.fn(),
    stopPresenting: vi.fn(),
    showToast: vi.fn(),
    saveAnnotation: vi.fn(),
    deleteAnnotation: vi.fn(),
    nameComponent: vi.fn(),
    saveCanvas: vi.fn(),
    downloadPng: vi.fn(),
    downloadShare: vi.fn(),
    uploadShare: vi.fn(),
    screenElement: () => frame,
    ...overrides,
  }
  return api as unknown as PrototypeLabApi
}
