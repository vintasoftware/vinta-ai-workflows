// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  describeSteps,
  inWindow,
  PRELUDE,
  type Step,
  WindowPage,
  type WindowScripts,
} from '../src/window-page.ts'

type Agent = ReturnType<typeof inWindow>

/** jsdom has no layout: an element is a 100×20 box unless it, or what holds it, is hidden. */
const realRect = Element.prototype.getBoundingClientRect
beforeEach(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const hidden = this.closest('[hidden],[data-hidden]') !== null
    const size = hidden ? 0 : 1
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      width: 100 * size,
      height: 20 * size,
      right: 100 * size,
      bottom: 20 * size,
      toJSON: () => ({}),
    } as DOMRect
  }
  document.body.innerHTML = ''
})
afterEach(() => {
  Element.prototype.getBoundingClientRect = realRect
  Reflect.deleteProperty(document, 'elementFromPoint')
})

/** The in-window half as the driver gets it: from its source, so it uses nothing from the module. */
function agent(): Agent {
  return new Function('cursor', `return (${inWindow.toString()})(cursor, 0)`)(() => {})
}

const html = (markup: string): void => {
  document.body.innerHTML = markup
}
const ids = (elements: Element[]): string[] => elements.map((element) => element.id)

describe('the in-window half', () => {
  it('runs from its source alone, with the cursor it is given', () => {
    const shipped = new Function(`${PRELUDE}; return $e2e;`)() as Agent
    html('<button id="a">Approve</button>')
    expect(ids(shipped.query([{ role: 'button', name: 'approve' }]))).toEqual(['a'])
  })

  it('finds by role and name the way Playwright does', () => {
    html(`
      <button id="submit">Submit round 1</button>
      <button id="icon" aria-label="Show the doc panel"><svg></svg></button>
      <div role="button" id="div">Next  decision</div>
      <input id="send" type="submit" value="Send">
      <a id="link" href="#/x">Open</a>
      <a id="anchor">Not a link</a>`)
    const $ = agent()
    expect(ids($.query([{ role: 'button', name: 'submit ROUND' }]))).toEqual(['submit'])
    expect(ids($.query([{ role: 'button', name: 'Submit round', exact: true }]))).toEqual([])
    expect(ids($.query([{ role: 'button', name: 'Show the doc panel' }]))).toEqual(['icon'])
    expect(ids($.query([{ role: 'button', name: 'Next decision', exact: true }]))).toEqual(['div'])
    expect(ids($.query([{ role: 'button', name: { source: '^Send$', flags: '' } }]))).toEqual([
      'send',
    ])
    expect(ids($.query([{ role: 'link' }]))).toEqual(['link'])
  })

  it('leaves out what a screen reader would not see', () => {
    html(`
      <div aria-hidden="true"><button id="covered">Approve</button></div>
      <button id="gone" hidden>Approve</button>
      <button id="shown">Approve</button>`)
    expect(ids(agent().query([{ role: 'button', name: 'Approve' }]))).toEqual(['shown'])
  })

  it('looks only inside what the chain found so far', () => {
    html(`
      <div role="tablist" aria-label="Architecture views">
        <button role="tab" id="components">Components <span>3</span></button>
        <button role="tab" id="flows">Flows</button>
      </div>
      <div role="tablist" aria-label="Other"><button role="tab" id="other">Components</button></div>`)
    const steps: Step[] = [
      { role: 'tablist', name: 'Architecture views' },
      { role: 'tab', name: { source: '^Components', flags: '' } },
    ]
    expect(ids(agent().query(steps))).toEqual(['components'])
  })

  it('finds a field by its label, however it is labelled', () => {
    html(`
      <label for="model">Model</label><input id="model">
      <label>Model override <input id="override"></label>
      <textarea id="notes" aria-label="Notes for the planner (optional)"></textarea>
      <span id="caption">What should it do?</span><textarea id="prompt" aria-labelledby="caption"></textarea>`)
    const $ = agent()
    expect(ids($.query([{ label: 'Model', exact: true }]))).toEqual(['model'])
    expect(ids($.query([{ label: 'model' }]))).toEqual(['model', 'override'])
    expect(ids($.query([{ label: 'Notes for the planner (optional)' }]))).toEqual(['notes'])
    expect(ids($.query([{ label: 'What should it do?' }]))).toEqual(['prompt'])
  })

  it('filters, picks and intersects', () => {
    html(`
      <div data-hidden><button id="a1" data-action="approve">Approve</button></div>
      <button id="a2" data-action="approve">Approve</button>
      <button id="p1" data-proto-id="one">One</button>
      <button id="p2" data-proto-id="two">Two items</button>`)
    const $ = agent()
    expect(
      ids($.query([{ css: '[data-action="approve"]' }, { visible: true }, { nth: 0 }])),
    ).toEqual(['a2'])
    expect(ids($.query([{ css: 'button[data-proto-id]' }, { nth: -1 }]))).toEqual(['p2'])
    expect(
      ids($.query([{ css: 'button[data-proto-id]' }, { and: [{ css: '[data-proto-id="two"]' }] }])),
    ).toEqual(['p2'])
    expect(ids($.query([{ css: 'button' }, { hasText: 'two' }]))).toEqual(['p2'])
    expect(ids($.query([{ text: 'Two items' }]))).toEqual(['p2'])
  })

  it('clicks with the events a person’s click makes, and moves the focus', async () => {
    html('<button id="b">Go</button>')
    const button = document.getElementById('b') as HTMLButtonElement
    const seen: string[] = []
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
      button.addEventListener(type, () => seen.push(type))
    Object.assign(document, { elementFromPoint: () => button })
    expect(await agent().click([{ css: '#b' }])).toEqual({ ok: true, value: null })
    expect(seen).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
    expect(document.activeElement).toBe(button)
  })

  it('waits while something covers the target, and while it is disabled', async () => {
    html(
      '<button id="b">Go</button><div id="veil">Loading</div><button id="off" disabled>Off</button>',
    )
    const veil = document.getElementById('veil')
    Object.assign(document, { elementFromPoint: () => veil })
    const $ = agent()
    expect(await $.click([{ css: '#b' }])).toEqual({
      wait: '<button#b>Go is covered by <div#veil>Loading',
    })
    expect(await $.click([{ css: '#off' }])).toEqual({ wait: '<button#off>Off is disabled' })
    expect(await $.click([{ css: '#none' }])).toEqual({ wait: 'nothing matches yet' })
  })

  it('fills and types through the field’s own setter, with input events', async () => {
    html('<input id="i" value="old"><textarea id="t"></textarea><button id="b">x</button>')
    const inputs: string[] = []
    document.body.addEventListener('input', (event) =>
      inputs.push(`${(event.target as HTMLElement).id}:${(event as InputEvent).data ?? ''}`),
    )
    const $ = agent()
    expect($.fill([{ css: '#i' }], 'new')).toEqual({ ok: true, value: null })
    expect((document.getElementById('i') as HTMLInputElement).value).toBe('new')
    expect(await $.type([{ css: '#t' }], 'hi', 0)).toEqual({ ok: true, value: null })
    expect((document.getElementById('t') as HTMLTextAreaElement).value).toBe('hi')
    expect(inputs).toEqual(['i:new', 't:h', 't:i'])
    expect($.fill([{ css: '#b' }], 'x')).toEqual({ fail: '<button#b>x is not a text field' })
  })

  it('selects an option by value or label', () => {
    html(
      '<select id="s"><option value="codex">Codex</option><option value="claude-code">Claude Code</option></select>',
    )
    const select = document.getElementById('s') as HTMLSelectElement
    let changed = 0
    select.addEventListener('change', () => changed++)
    const $ = agent()
    expect($.select([{ css: '#s' }], 'claude-code')).toEqual({ ok: true, value: ['claude-code'] })
    expect($.select([{ css: '#s' }], 'Codex')).toEqual({ ok: true, value: ['codex'] })
    expect(select.value).toBe('codex')
    expect(changed).toBe(2)
  })

  it('answers probes and attributes', () => {
    html('<div id="d" aria-checked="true"></div><div id="h" data-hidden></div>')
    const $ = agent()
    expect($.probe([{ css: '#d' }], 'visible')).toEqual({ ok: true, value: null })
    expect($.probe([{ css: '#h' }], 'visible')).toEqual({ wait: 'it is not visible yet' })
    expect($.probe([{ css: '#h' }], 'hidden')).toEqual({ ok: true, value: null })
    expect($.probe([{ css: '#x' }], 'detached')).toEqual({ ok: true, value: null })
    expect($.attribute([{ css: '#d' }], 'aria-checked')).toEqual({ ok: true, value: 'true' })
    expect($.attribute([{ css: '#x' }], 'aria-checked')).toEqual({ wait: 'nothing matches yet' })
  })
})

/** Runs scripts in this jsdom document, as the driver runs them in a window. */
const here: WindowScripts = {
  async run<T>(_label: string, script: string): Promise<T> {
    return (await new Function(`return (async () => {\n${script}\n})()`)()) as T
  },
}

describe('a window as a page', () => {
  it('retries an action until its element turns up', async () => {
    html('')
    setTimeout(() => html('<button id="late" data-action="approve">Approve</button>'), 150)
    let clicked = false
    document.body.addEventListener('click', () => {
      clicked = true
    })
    Object.assign(document, {
      elementFromPoint: () => document.getElementById('late'),
    })
    const page = new WindowPage(here, () => 'project-p1')
    await page.locator('[data-action="approve"]').filter({ visible: true }).first().click(5000)
    expect(clicked).toBe(true)
  })

  it('stops at once on what can never work, and says what it waited for on a timeout', async () => {
    html('<button id="b">x</button>')
    const page = new WindowPage(here, () => 'main')
    await expect(page.locator('#b').fill('x')).rejects.toThrow(
      /to fill #b: <button#b>x is not a text field/,
    )
    await expect(page.getByRole('button', { name: 'Missing' }).click(300)).rejects.toThrow(
      /timed out after 0s waiting to click role=button\[name="Missing"i\]: nothing matches yet/,
    )
  })

  it('counts, reads and asks for the URL', async () => {
    html(
      '<div role="tablist" aria-label="Views"><button role="tab" aria-selected="true">A</button><button role="tab">B</button></div>',
    )
    const page = new WindowPage(here, () => 'main')
    const tabs = page.getByRole('tablist', { name: 'Views' }).getByRole('tab')
    expect(await tabs.count()).toBe(2)
    expect(await tabs.first().getAttribute('aria-selected')).toBe('true')
    expect(await page.url()).toBe(location.href)
  })
})

describe('describing a locator', () => {
  it('reads like Playwright’s selectors', () => {
    expect(
      describeSteps([
        { css: '[data-action="send"]' },
        { visible: true },
        { nth: 0 },
        { role: 'tab', name: { source: '^Comp', flags: '' }, exact: false },
      ]),
    ).toBe('[data-action="send"] >> visible=true >> nth=0 >> role=tab[name=/^Comp/i]')
  })
})
