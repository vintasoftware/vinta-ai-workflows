/**
 * The Settings view (§18.6) on screen.
 *
 * The settings client is an in-memory double, as the plan review's is: the
 * wire is covered against a real daemon in `tests/settings.test.ts`, and what
 * this file asserts is the page — that the form is drawn from the schema, that
 * the bootstrap's fields cannot be edited from it, that a save sends the paths
 * it changed, and that a stale read, a missing file and a bootstrap-owned
 * change in the YAML tab each say what they are. The double applies and checks
 * edits with the daemon's own functions, so the file it ends up holding is the
 * one the daemon would write.
 */
import { cleanup, fireEvent, render, waitFor, within, type RenderResult } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import {
  applyEdits,
  BOOTSTRAP_OWNED,
  BOOTSTRAP_SKILL,
  bootstrapChanges,
  checkText,
  configSchema,
  hashText,
} from '../../src/config/settings.ts'
import type { SettingsChangeRequest, SettingsResponse } from '../../src/daemon/schemas.ts'
import { App } from '../src/App.tsx'
import { createClient } from '../src/client.ts'
import { SettingsView } from '../src/Settings.tsx'
import { SettingsRefused, type SettingsClient } from '../src/settings-client.ts'
import { startStubDaemon, type StubDaemon } from './stub-daemon.ts'

/** Synthetic: a bootstrapped project's file. */
const CONFIG = `# Tuned by hand after the bootstrap.
schema_version: 1
vinta_ai_workflows_version: 0.10.0
project:
  name: acme
  default_branch: main
  code_host: github
  stack_summary: Django
  ai_plans_dir: ai-plans
commands:
  lint: 'ruff check'   # quoted on purpose
  build: mypy .
  test_unit: pytest
policies:
  pr_creation: agents-create
  ai_coauthor: allowed
  commit_style: conventional
  stage_pattern: git add <paths>
vendors: [claude]
foundation_skills:
  plan-feature: enabled
foundation_agents:
  implementer: enabled
maestro:
  resources:
    test-suite:
      capacity: 1
      kind: semaphore
`

interface Double extends SettingsClient {
  text: string | null
  readonly saves: SettingsChangeRequest[]
  readonly checks: SettingsChangeRequest[]
}

function double(text: string | null = CONFIG): Double {
  const self: Double = {
    text,
    saves: [],
    checks: [],
    read: async () => respond(),
    check: async (change) => {
      self.checks.push(change)
      const next = candidate(change)
      const checked = checkText(next)
      return {
        valid: checked.issues.length === 0,
        issues: [...checked.issues],
        bootstrapChanged: bootstrapChanges(parse(current()), checked.value),
      }
    },
    save: async (change) => {
      self.saves.push(change)
      const next = candidate(change)
      const checked = checkText(next)
      if (checked.issues.length > 0) throw new SettingsRefused('invalid_settings', checked.issues)
      const changed = bootstrapChanges(parse(current()), checked.value)
      self.text = next
      return { settings: respond(), bootstrapChanged: changed }
    },
  }
  return self

  function current(): string {
    if (self.text === null) throw new SettingsRefused('not_bootstrapped')
    return self.text
  }
  function candidate(change: SettingsChangeRequest): string {
    if (change.hash !== hashText(current())) throw new SettingsRefused('stale')
    return 'edits' in change ? applyEdits(current(), change.edits) : change.text
  }
  function respond(): SettingsResponse {
    const text = current()
    const checked = checkText(text)
    return {
      file: '.vinta-ai-workflows.yaml',
      text,
      hash: hashText(text),
      parses: checked.parses,
      value: checked.parses ? checked.value : null,
      issues: [...checked.issues],
      schema: configSchema(),
      bootstrapOwned: [...BOOTSTRAP_OWNED],
      bootstrapSkill: BOOTSTRAP_SKILL,
    }
  }
}

afterEach(() => {
  cleanup()
  window.location.hash = ''
})

async function open(settings: Double): Promise<RenderResult> {
  const page = render(<SettingsView settings={settings} />)
  await waitFor(() => expect(page.container.querySelector('[data-settings="form"], [data-settings="missing"], [data-settings="yaml"]')).not.toBe(null))
  return page
}

function field(container: HTMLElement, path: string): HTMLElement {
  const element = container.querySelector(`[data-path="${path}"]`)
  if (!(element instanceof HTMLElement)) throw new Error(`no field at ${path}`)
  return element
}

function inputOf(container: HTMLElement, path: string): HTMLInputElement | HTMLSelectElement {
  const element = field(container, path).querySelector('input, select')
  if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) {
    throw new Error(`no control at ${path}`)
  }
  return element
}

function save(container: HTMLElement): void {
  const button = container.querySelector('[data-action="save"]')
  if (!(button instanceof HTMLButtonElement)) throw new Error('no save button')
  fireEvent.click(button)
}

test('the form is drawn from the schema: sections, inputs, selects, toggles and keyed maps', async () => {
  const { container } = await open(double())
  expect(container.querySelector('[data-section="commands"]')).not.toBe(null)
  expect(container.querySelector('[data-section="maestro"]')).not.toBe(null)

  expect(inputOf(container, 'commands.lint').value).toBe('ruff check')
  expect(field(container, 'commands.lint').getAttribute('data-kind')).toBe('string')
  // An enum is a select offering the schema's values.
  const style = inputOf(container, 'policies.commit_style')
  expect(style).toBeInstanceOf(HTMLSelectElement)
  expect([...(style as HTMLSelectElement).options].map((option) => option.value)).toContain('conventional')
  // A boolean is a toggle, showing the schema's default while unset.
  const toggle = field(container, 'run_options.implement-plan.use_worktree')
  expect(toggle.getAttribute('data-kind')).toBe('boolean')
  expect(within(toggle).getByRole('checkbox')).not.toBe(null)
  expect(toggle.textContent).toContain('not set (false)')
  // A scalar list is a list editor.
  expect(field(container, 'project.pr_template_paths').getAttribute('data-kind')).toBe('list')
  // A description is the field's help text.
  expect(field(container, 'commands.lint').textContent).not.toBe('')

  // `maestro.resources` is a keyed list: its entry is drawn from the entry schema.
  expect(inputOf(container, 'maestro.resources.test-suite.capacity').value).toBe('1')
  expect(container.querySelector('[data-add-entry="maestro.resources"]')).not.toBe(null)
  expect(container.querySelector('[data-add-entry="maestro.gates"]')).not.toBe(null)
  expect(container.querySelector('[data-add-entry="commands"]')).not.toBe(null)
})

test('the bootstrap’s fields are read-only and name the skill that changes them', async () => {
  const { container } = await open(double())
  const section = container.querySelector('[data-section="bootstrap-owned"]')
  if (!(section instanceof HTMLElement)) throw new Error('no bootstrap section')
  expect(section.textContent).toContain('vinta-update-project-skills')
  for (const key of ['schema_version', 'vinta_ai_workflows_version', 'vendors', 'stacks', 'foundation_skills']) {
    expect(section.querySelector(`[data-path="${key}"]`), key).not.toBe(null)
    expect(container.querySelector(`[data-section="${key}"]`), key).toBe(null)
  }
  expect(field(container, 'vinta_ai_workflows_version').hasAttribute('data-readonly')).toBe(true)
  expect((inputOf(container, 'vinta_ai_workflows_version') as HTMLInputElement).disabled).toBe(true)
  expect((inputOf(container, 'foundation_skills.plan-feature') as HTMLSelectElement).disabled).toBe(true)
  for (const box of within(field(container, 'vendors')).getAllByRole('checkbox')) {
    expect(box).toHaveProperty('disabled', true)
  }
  expect(field(container, 'vendors').querySelector('[data-owner="vinta-update-project-skills"]')).not.toBe(null)
  // No add or remove inside the bootstrap's maps.
  expect(section.querySelector('[data-add-entry]')).toBe(null)
  expect(within(section).queryAllByRole('button', { name: /^Remove/ })).toEqual([])
})

test('a save sends the changed paths with the read’s hash, and the file keeps its comments', async () => {
  const settings = double()
  const { container } = await open(settings)
  fireEvent.change(inputOf(container, 'commands.lint'), { target: { value: 'ruff check .' } })
  save(container)
  await waitFor(() => expect(settings.saves).toHaveLength(1))
  expect(settings.saves[0]).toEqual({
    hash: hashText(CONFIG),
    edits: [{ op: 'set', path: ['commands', 'lint'], value: 'ruff check .' }],
  })
  expect(settings.text).toContain("lint: 'ruff check .' # quoted on purpose")
  expect(settings.text).toContain('# Tuned by hand after the bootstrap.')
  await waitFor(() => expect(container.querySelector('[data-settings="notice"]')?.textContent).toBe('Saved.'))
})

test('keyed maps add and remove entries', async () => {
  const settings = double()
  const { container } = await open(settings)
  const add = container.querySelector('[data-add-entry="maestro.resources"]')
  if (!(add instanceof HTMLElement)) throw new Error('no add row')
  fireEvent.change(within(add).getByRole('textbox'), { target: { value: 'db' } })
  fireEvent.click(within(add).getByRole('button', { name: /Add/ }))
  await waitFor(() => expect(container.querySelector('[data-path="maestro.resources.db"]')).not.toBe(null))
  fireEvent.change(inputOf(container, 'maestro.resources.db.capacity'), { target: { value: '2' } })
  fireEvent.change(inputOf(container, 'maestro.resources.db.kind'), { target: { value: 'semaphore' } })
  fireEvent.click(within(field(container, 'maestro.resources.test-suite')).getByRole('button', {
    name: 'Remove maestro.resources.test-suite',
  }))
  expect(container.querySelector('[data-path="maestro.resources.test-suite"]')).toBe(null)
  save(container)
  await waitFor(() => expect(settings.saves).toHaveLength(1))
  const written = parse(settings.text ?? '') as { maestro: { resources: unknown } }
  expect(written.maestro.resources).toEqual({ db: { capacity: 2, kind: 'semaphore' } })
})

test('inline errors come from the daemon’s check, by path', async () => {
  const settings = double()
  const { container } = await open(settings)
  fireEvent.change(inputOf(container, 'project.name'), { target: { value: '' } })
  await waitFor(() => expect(settings.checks.length).toBeGreaterThan(0))
  await waitFor(() =>
    expect(field(container, 'project.name').querySelector('[data-slot="field-error"]')).not.toBe(null),
  )
  expect(container.querySelector('[data-settings="issues"] [data-issue="project.name"]')).not.toBe(null)
})

test('the YAML tab warns when a change touches a bootstrap-owned field', async () => {
  const settings = double()
  const { container } = await open(settings)
  fireEvent.click(within(container).getByRole('tab', { name: /YAML/ }))
  const box = within(container).getByLabelText('The file as YAML')
  fireEvent.change(box, { target: { value: CONFIG.replace('vendors: [claude]', 'vendors: [claude, codex]') } })
  await waitFor(() => expect(container.querySelector('[data-settings="bootstrap-warning"]')).not.toBe(null))
  const warning = container.querySelector('[data-settings="bootstrap-warning"]')?.textContent ?? ''
  expect(warning).toContain('vendors')
  expect(warning).toContain('vinta-update-project-skills')
  save(container)
  await waitFor(() => expect(settings.saves).toHaveLength(1))
  expect(settings.saves[0]).toHaveProperty('text')
  await waitFor(() =>
    expect(container.querySelector('[data-settings="notice"]')?.textContent).toContain('vinta-update-project-skills'),
  )
})

test('a stale save is refused and the page reloads the file as it now is', async () => {
  const settings = double()
  const { container } = await open(settings)
  fireEvent.change(inputOf(container, 'commands.lint'), { target: { value: 'ruff' } })
  settings.text = CONFIG.replace('build: mypy .', 'build: mypy --strict .')
  save(container)
  await waitFor(() =>
    expect(container.querySelector('[data-settings="notice"]')?.textContent).toContain('changed since'),
  )
  await waitFor(() => expect(inputOf(container, 'commands.build').value).toBe('mypy --strict .'))
  expect(inputOf(container, 'commands.lint').value).toBe('ruff check')
  expect(settings.text).toContain('mypy --strict')
})

test('says a run reads its plan branch, and that the page never commits', async () => {
  const { container } = await open(double())
  const note = container.querySelector('[data-settings="live-run-note"]')?.textContent ?? ''
  expect(note).toContain('plan branch')
  expect(note).toContain('never commits')
})

test('a missing file asks for the bootstrap and draws no form', async () => {
  const { container } = await open(double(null))
  expect(container.querySelector('[data-settings="missing"]')?.textContent).toContain('vinta-bootstrap-ai-tools')
  expect(container.querySelector('[data-settings="form"]')).toBe(null)
  expect(container.querySelector('[data-action="save"]')).toBe(null)
})

test('a file that does not parse opens on the YAML tab, and the form will not draw it', async () => {
  const { container } = await open(double('schema_version: 1\ncommands: [\n'))
  expect(container.querySelector('[data-settings="yaml"]')).not.toBe(null)
  fireEvent.click(within(container).getByRole('tab', { name: /Form/ }))
  expect(container.querySelector('[data-settings="unparseable"]')).not.toBe(null)
  expect(container.querySelector('[data-settings="form"]')).toBe(null)
})

let daemon: StubDaemon | null = null

afterEach(async () => {
  await daemon?.close()
  daemon = null
})

test('Settings is a section of the app at #/settings', async () => {
  daemon = await startStubDaemon({ runs: [], snapshots: {} })
  window.location.hash = '#/settings'
  const page = render(<App client={createClient(daemon.origin, daemon.token)} settings={double()} />)
  await waitFor(() => expect(page.container.querySelector('[data-view="settings"]')).not.toBe(null))
  const link = within(page.container).getByRole('link', { name: 'Settings' })
  expect(link.getAttribute('href')).toBe('#/settings')
  expect(link.getAttribute('aria-current')).toBe('page')
})
