import { describe, expect, it } from 'vitest'

import { followLink, linkFor, missingTarget, parsePrototypeLink } from '../src/links.ts'
import {
  componentReference,
  describeReference,
  frameReference,
  matchMentions,
  mentionCandidates,
  mergeReferences,
  resolveSelector,
  sourceLine,
  stageReferences,
} from '../src/references.ts'
import { fakeApi } from './fake-api.ts'

describe('references (§22.4)', () => {
  it('resolves selectors the way prototype-lab writes them', () => {
    const api = fakeApi()
    const tree = api.componentTree
    const path = (selector: string) => {
      const found = resolveSelector(tree, selector)
      return found === undefined ? undefined : tree.nodeByPath.get(found)
    }
    expect(path('tag-filter')).toMatchObject({ label: 'Button', anchorId: 'tag-filter' })
    expect(path('order-card/CardContent/Button~1')?.path).toBe('0.0.1')
    expect(path('/Card/CardContent')).toMatchObject({ label: 'CardContent' })
    expect(path('/Card/Nope')).toBeUndefined()
    expect(path('order-card/CardContent/Button~x')).toBeUndefined()
    expect(path('')).toBeUndefined()
  })

  it('reads the picked component’s source line, anchor and name', () => {
    expect(componentReference(fakeApi({ component: 'tag-filter' }))).toEqual({
      type: 'component',
      screen: 'list',
      variant: 'default',
      selector: 'tag-filter',
      anchor: 'tag-filter',
      component: 'Button',
      source: 'prototypes/order-tags/screens/10-list.tsx:12',
      name: 'Filter by tag',
    })
    expect(
      componentReference(fakeApi({ component: 'order-card/CardContent/Button~1' })),
    ).toMatchObject({
      anchor: 'order-card',
      source: 'prototypes/order-tags/screens/10-list.tsx:13',
      name: 'Clear',
    })
    // A selector the tree no longer has still says what was picked.
    expect(componentReference(fakeApi({ component: '/Gone' }))).toMatchObject({
      anchor: null,
      component: null,
      source: null,
    })
    expect(componentReference(fakeApi())).toBeNull()
    expect(sourceLine('a/b.tsx:3:4:Button')).toBe('a/b.tsx:3')
    expect(sourceLine('junk')).toBeNull()
  })

  it('takes what is on stage: screen, component, comment and frame', () => {
    const api = fakeApi({
      component: 'tag-filter',
      selectedNoteId: 'filter-placement',
      viewport: 'mobile',
      deviceFrame: { width: 390, height: 844 },
      version: 'v1',
    })
    const stage = stageReferences(api)
    expect(stage.map((reference) => reference.type)).toEqual([
      'screen',
      'component',
      'comment',
      'frame',
    ])
    expect(stage[0]).toMatchObject({
      prototype: 'order-tags',
      screen: 'list',
      version: 'v1',
      file: 'prototypes/order-tags/screens/10-list.tsx',
    })
    expect(stage[2]).toMatchObject({
      id: 'filter-placement',
      kind: 'question',
      status: 'open',
      target: 'tag-filter',
    })
    expect(frameReference(fakeApi({ viewport: 'tablet' }))).toMatchObject({
      width: 834,
      height: 820,
    })
    expect(frameReference(api)).toEqual({
      type: 'frame',
      viewport: 'mobile',
      width: 390,
      height: 844,
      zoom: 'fit',
      canvas: false,
    })
    expect(stage.map(describeReference)).toEqual([
      'Orders',
      '#tag-filter',
      'Comment: Filter above or beside?',
      'mobile 390×844',
    ])
    expect(mergeReferences(stage, stage)).toHaveLength(4)
  })

  it('offers screens, anchors and comments after @', () => {
    const candidates = mentionCandidates(fakeApi())
    expect(candidates.map((mention) => `${mention.kind}:${mention.token}`)).toEqual([
      'screen:list',
      'screen:list.empty',
      'screen:review',
      'component:order-card',
      'component:tag-filter',
      'comment:filter-placement',
    ])
    expect(matchMentions(candidates, 'tag').map((mention) => mention.token)).toEqual(['tag-filter'])
    expect(matchMentions(candidates, 'list').map((mention) => mention.token)).toEqual([
      'list',
      'list.empty',
    ])
    expect(matchMentions(candidates, 'beside').map((mention) => mention.token)).toEqual([
      'filter-placement',
    ])
  })
})

describe('prototype: links (§22.4)', () => {
  it('parses what a link names and ignores the rest', () => {
    expect(
      parsePrototypeLink('prototype:?screen=review&variant=empty&component=a/B~1&viewport=mobile'),
    ).toEqual({
      screen: 'review',
      variant: 'empty',
      component: 'a/B~1',
      viewport: 'mobile',
    })
    expect(parsePrototypeLink('prototype:?note=filter-placement')).toEqual({
      note: 'filter-placement',
    })
    expect(parsePrototypeLink('prototype:?viewport=watch')).toBeNull()
    expect(parsePrototypeLink('https://example.com')).toBeNull()
  })

  it('moves the viewer, and refuses a target the prototype lacks', () => {
    const api = fakeApi()
    expect(
      followLink(api, {
        screen: 'list',
        variant: 'empty',
        component: 'tag-filter',
        viewport: 'mobile',
      }),
    ).toBe(true)
    expect(api.showScreen).toHaveBeenCalledWith('list', 'empty')
    expect(api.pickComponent).toHaveBeenCalledWith('tag-filter')
    expect(api.setViewport).toHaveBeenCalledWith('mobile')

    expect(missingTarget(api, { screen: 'nope' })).toBe('no screen "nope"')
    expect(missingTarget(api, { screen: 'review', variant: 'empty' })).toBe(
      'no state "empty" of "review"',
    )
    expect(missingTarget(api, { note: 'gone' })).toBe('no comment "gone"')
    expect(followLink(api, { note: 'gone' })).toBe(false)

    const onReview = fakeApi({ screenId: 'review' })
    followLink(onReview, { note: 'filter-placement' })
    expect(onReview.showScreen).toHaveBeenCalledWith('list')
    expect(onReview.selectNote).toHaveBeenCalledWith('filter-placement')

    const onCanvas = fakeApi({ toggles: { canvas: true } })
    followLink(onCanvas, { screen: 'review' })
    expect(onCanvas.setToggle).toHaveBeenCalledWith('canvas', false)
  })

  it('turns a sent reference back into a link', () => {
    const [screen, component] = stageReferences(fakeApi({ component: 'tag-filter' }))
    if (screen === undefined || component === undefined) throw new Error('no stage')
    expect(linkFor(screen)).toEqual({ screen: 'list', variant: 'default' })
    expect(linkFor(component)).toEqual({
      screen: 'list',
      variant: 'default',
      component: 'tag-filter',
    })
  })
})
