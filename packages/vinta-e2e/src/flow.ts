/**
 * The recorded flow, one stage per step of the product: the hosted setup (with
 * Maestro Desktop), spec, prototype, architecture, plan and run. Each drives maestro's page the way a person
 * would — typing the feature, answering rounds, sending prototype feedback
 * from prototype-lab's Maestro tab, commenting on the architecture, approving,
 * starting the run — and reads the API only to know when an agent's turn is
 * over.
 *
 * Controls are found by their `data-action` hooks where maestro has them, so
 * a reworded button does not fail the run; the interview's options by their
 * `data-option` value.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { Maestro, Session } from './maestro.ts'
import { type Answer, answerRound, decisionsOf, type Round } from './policy.ts'
import type { AnswerRule, Scenario } from './scenario.ts'
import {
  addPrototypeLabTab,
  checkBootstrap,
  commitAll,
  git,
  installPrototypeLabSkills,
} from './setup.ts'
import { type Log, sleep, waitUntil } from './shell.ts'
import type { State, WaveRecord } from './state.ts'
import type { LocatorLike, Surface } from './surface.ts'

/** Longest one agent turn may take before the run gives up on it. */
const TURN_MS = 40 * 60_000

export interface FlowContext {
  scenario: Scenario
  state: State
  project: string
  log: Log
  maestro: Maestro
  /** The browser's page, or Maestro Desktop's windows. */
  recorder: Surface
  save(): void
}

const action = (name: string): string => `[data-action="${name}"]`
const cssString = (value: string): string => value.replace(/["\\]/g, '\\$&')

/** The page's live control for `selector`: the visible one, when a dialog duplicates it. */
function visible(ctx: FlowContext, selector: string): LocatorLike {
  return ctx.recorder.page.locator(selector).filter({ visible: true }).first()
}

/** The chapter number a stage's title card shows, counting only the stages the scenario has. */
function chapter(ctx: FlowContext, stage: 'prototype' | 'architecture' | 'plan' | 'run'): number {
  const has = [
    true,
    ctx.scenario.prototype !== null,
    ctx.scenario.architecture !== null,
    true,
    true,
  ]
  const at = ['spec', 'prototype', 'architecture', 'plan', 'run'].indexOf(stage)
  return has.slice(0, at + 1).filter(Boolean).length
}

async function openSession(ctx: FlowContext, id: string): Promise<void> {
  await ctx.recorder.goto(ctx.maestro.page(`#/authoring/${encodeURIComponent(id)}`))
  await sleep(1500)
}

async function fillModel(ctx: FlowContext): Promise<void> {
  const model = ctx.recorder.page
    .getByLabel('Model', { exact: true })
    .filter({ visible: true })
    .first()
  if ((await model.count()) > 0) await model.fill(ctx.scenario.model)
}

/** The session id the page navigated to after a start button. */
async function newSessionId(ctx: FlowContext, before: string): Promise<string> {
  return waitUntil(
    'the page to open the new session',
    async () => {
      const match = /#\/authoring\/((?:spec|arch|plan|proto|boot)-\d{8}-[0-9a-f]{6})/.exec(
        await ctx.recorder.page.url(),
      )
      return match !== null && match[1] !== before ? match[1] : undefined
    },
    { timeoutMs: 60_000, intervalMs: 500 },
  )
}

function readRound(ctx: FlowContext, session: Session, round: number): Round {
  return JSON.parse(
    readFileSync(
      join(
        ctx.project,
        session.interview_dir,
        'rounds',
        `round-${String(round).padStart(2, '0')}.json`,
      ),
      'utf8',
    ),
  ) as Round
}

async function answerOne(ctx: FlowContext, answer: Answer): Promise<void> {
  const { recorder } = ctx
  const id = cssString(answer.decision.id)
  switch (answer.kind) {
    case 'pick':
      for (const value of answer.values) {
        const button = visible(ctx, `[data-option="${cssString(value)}"] > button[role]`)
        if ((await button.getAttribute('aria-checked')) !== 'true') await recorder.click(button)
        await sleep(350)
      }
      if (answer.note !== undefined)
        ctx.state.notes.push(`${answer.decision.id} (${answer.decision.title}): ${answer.note}`)
      return
    case 'text':
      await recorder.type(visible(ctx, `[id="text-${id}"]`), answer.text, 8)
      return
    case 'other':
      await recorder.type(visible(ctx, '[data-field="other"]'), answer.text, 8)
      return
    case 'skip':
      return
  }
}

/** How the scripted person answers one session's interview. */
interface Answers {
  answers: AnswerRule[]
  defaultText: string
}

/** Answers the open round on the page and submits it. */
async function answerRoundOnPage(
  ctx: FlowContext,
  session: Session,
  rules: Answers,
): Promise<void> {
  const { recorder } = ctx
  const number = session.round ?? 1
  const round = readRound(ctx, session, number)
  const submit = recorder.page.getByRole('button', { name: `Submit round ${number}` })
  try {
    await submit.waitFor({ state: 'attached', timeout: 20_000 })
  } catch {
    // The page missed the round's arrival; a reload shows it.
    await openSession(ctx, session.id)
    await submit.waitFor({ state: 'attached', timeout: 30_000 })
  }
  const total = decisionsOf(round).length
  await recorder.caption(
    round.kind === 'readback'
      ? 'The read-back: nothing is drafted until it is confirmed'
      : `Round ${number}: ${total} decision${total === 1 ? '' : 's'}`,
  )
  await sleep(1500)
  if (round.kind === 'readback') {
    for (let scroll = 0; scroll < 2; scroll++) {
      await recorder.page.mouse.wheel(0, 350)
      await sleep(1600)
    }
  }
  const answers = answerRound(round, rules.answers, rules.defaultText)
  for (const [at, answer] of answers.entries()) {
    await answerOne(ctx, answer)
    if (at < answers.length - 1) {
      await recorder.click(recorder.page.getByRole('button', { name: 'Next decision' }))
      await sleep(500)
    }
  }
  await recorder.caption('')
  await sleep(600)
  await recorder.click(submit)
  await sleep(2000)
}

/**
 * Takes a session through its interview: answers every round until the
 * session waits for something other than answers. `since` is the record's
 * `updated_at` before whatever started the current turn (see `settle`).
 */
async function interview(
  ctx: FlowContext,
  id: string,
  since?: string,
  rules: Answers = ctx.scenario,
): Promise<{ session: Session; rounds: number }> {
  let rounds = 0
  let mark = since
  for (;;) {
    const before = mark
    const session = await ctx.recorder.idle(() => ctx.maestro.settle(id, TURN_MS, before))
    if (session.status !== 'awaiting_answers') return { session, rounds }
    ctx.log.info(`${id}: answering round ${session.round}`)
    mark = session.updated_at
    await answerRoundOnPage(ctx, session, rules)
    rounds++
  }
}

/** Does `act` on the page, then follows the turn it starts. */
async function act(
  ctx: FlowContext,
  id: string,
  act: () => Promise<void>,
): Promise<{ session: Session; rounds: number }> {
  const since = (await ctx.maestro.session(id)).updated_at
  await act()
  return interview(ctx, id, since)
}

/**
 * The session a stage works on. A stage that failed part-way saved its
 * session's id as soon as the page created it, so a resumed stage continues
 * that session instead of starting a second one.
 */
async function startOrResume(
  ctx: FlowContext,
  existing: string | undefined,
  start: () => Promise<string>,
): Promise<{ id: string; resumed: boolean }> {
  if (existing !== undefined && existing !== '') {
    const session = await ctx.maestro.session(existing)
    if (session.status !== 'failed' && session.status !== 'cancelled') {
      ctx.log.info(`resuming session ${existing} (${session.status})`)
      await openSession(ctx, existing)
      return { id: existing, resumed: true }
    }
  }
  return { id: await start(), resumed: false }
}

/**
 * Sets the project up from its page, as Maestro Desktop leaves a person to:
 * installs the bootstrap skills (the dry run, then the confirmed copy), starts
 * **Set up this project**, and answers the bootstrap's interview. Then does
 * what the install step printed and left to the person: adds the prototype
 * viewer's config with its Maestro tab.
 */
export async function setupStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log, maestro } = ctx
  const { id } = await startOrResume(ctx, ctx.state.setup?.session, async () => {
    await recorder.goto(maestro.page('#/authoring'))
    await sleep(1500)
    await recorder.card(
      'Setting the project up',
      'The page installs the bootstrap skills, then an agent sets the project up and interviews you there',
    )
    if ((await visible(ctx, '[data-authoring="install"]').count()) > 0) {
      await recorder.caption('First the bootstrap skills: the page shows what it would copy')
      await visible(ctx, '[data-field="install-tool"]').selectOption('claude-code')
      await recorder.click(visible(ctx, action('plan-install')))
      await visible(ctx, '[data-authoring="install-plan"]').waitFor({
        state: 'visible',
        timeout: 120_000,
      })
      await sleep(3500)
      await recorder.caption('…and copies them only once you confirm')
      await recorder.click(visible(ctx, action('confirm-install')))
    }
    await visible(ctx, '[data-authoring="setup"]').waitFor({ state: 'visible', timeout: 120_000 })
    await recorder.caption(
      'Set up this project: the paths it may write are listed before it starts',
    )
    await sleep(3000)
    await fillModel(ctx)
    await recorder.caption('')
    await recorder.click(visible(ctx, action('start-setup')))
    const created = await newSessionId(ctx, '')
    log.info(`setup session ${created}`)
    ctx.state.setup = { session: created, rounds: 0 }
    ctx.save()
    return created
  })

  const { session, rounds } = await interview(ctx, id, undefined, scenario.bootstrap)
  if (session.status !== 'done')
    throw new Error(`setup session ${id} stopped at ${session.status}, not done`)
  ctx.state.setup = { session: id, rounds: (ctx.state.setup?.rounds ?? 0) + rounds }
  ctx.save()

  await recorder.caption(
    'It ends with what is left for you: the prototype viewer’s skills and its Maestro tab',
  )
  if (scenario.prototype !== null) {
    await installPrototypeLabSkills(ctx.project, log)
    log.info('ran the printed npx prototype-lab install-skill')
  }
  const added = addPrototypeLabTab(scenario, ctx.project)
  if (added.length > 0) log.info(`added what the setup printed: ${added.join(', ')}`)
  await sleep(3000)
  await recorder.caption('')
  if (await commitAll(ctx.project, 'chore: files the setup left uncommitted', log)) {
    ctx.state.notes.push(
      'The setup left files uncommitted (the prototype viewer’s config among them); the e2e committed them so lanes see them.',
    )
  }
  const problems = checkBootstrap(scenario, ctx.project)
  if (problems.length > 0) throw new Error(problems.join('; '))
}

export async function specStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log } = ctx
  const { id } = await startOrResume(ctx, ctx.state.spec?.session, async () => {
    await recorder.goto(ctx.maestro.page('#/authoring'))
    await sleep(1500)
    await recorder.card(scenario.title, scenario.subtitle, 5000)
    await recorder.card(
      '1 · The spec',
      'Describe the feature; create-spec interviews you on the page',
    )
    await recorder.caption('The feature, in plain words')
    await recorder.type(recorder.page.getByLabel('What should it do?'), scenario.spec.prompt, 4)
    await fillModel(ctx)
    await recorder.caption('')
    await recorder.click(visible(ctx, action('start-session')))
    const created = await newSessionId(ctx, '')
    log.info(`spec session ${created}`)
    ctx.state.spec = { session: created, rounds: 0, path: '' }
    ctx.save()
    return created
  })

  const { session, rounds } = await interview(ctx, id)
  if (session.status !== 'done')
    throw new Error(`spec session ${id} stopped at ${session.status}, not done`)
  const index = await ctx.maestro.index()
  const spec = session.artifacts.find(
    (path) => path.startsWith(index.plansDir) && path.endsWith('.md'),
  )
  if (spec === undefined)
    throw new Error(`spec session ${id} listed no spec under ${index.plansDir}`)
  await commitAll(ctx.project, `docs: ${scenario.title} spec`, log, [index.plansDir])
  ctx.state.spec = { session: id, rounds: (ctx.state.spec?.rounds ?? 0) + rounds, path: spec }
  ctx.save()

  await recorder.caption('The spec, on the session page')
  await recorder.page.mouse.wheel(0, 400)
  await sleep(1800)
  await recorder.page.mouse.wheel(0, 400)
  await sleep(1800)
  await recorder.caption('')
}

/**
 * Opens prototype-lab's doc panel on its Maestro tab, unless it is already
 * showing. Before 0.6.1 the viewer's reload, when an agent added screens,
 * closed the panel; 0.6.1 keeps it open. Every action in the tab still calls
 * this first, so a panel that did close fails the step that needed it rather
 * than the run.
 */
async function openMaestroTab(ctx: FlowContext): Promise<void> {
  const { recorder } = ctx
  await recorder.page.waitForLoadState('domcontentloaded')
  const message = visible(ctx, '[data-field="message"]')
  if (await message.isVisible()) return
  await sleep(1500)
  await recorder
    .click(recorder.page.getByRole('button', { name: 'Show the doc panel' }), 5000)
    .catch(() => {})
  await recorder.click(recorder.page.getByRole('tab', { name: 'Maestro' }))
  await message.waitFor({ state: 'visible', timeout: 15_000 })
  await sleep(800)
}

/**
 * Shows the prototype the way a person first looks at one: each screen and the
 * states drawn for it, a few clicks through the prototype itself, the same
 * screen on a phone, and the canvas that maps every screen. `states` only walks
 * the screens' states, to show what a feedback round added.
 *
 * prototype-lab's viewer is not this repo's, and what the agent built differs
 * from run to run, so a control that is missing or moved skips its part of the
 * walk, with a line in the log, instead of failing the stage.
 */
export async function walkPrototype(ctx: FlowContext, depth: 'full' | 'states'): Promise<void> {
  const { recorder, log } = ctx
  const page = recorder.page
  const screens = page.locator('nav[aria-label="Screens"] > div > button')
  const states = page.locator('nav[aria-label="Screens"] > div > div > button')
  const step = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      log.info(
        `prototype walk: skipped ${what}: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`,
      )
    }
  }

  await step('the screens', async () => {
    await recorder.caption(
      depth === 'full'
        ? 'Each screen it built, and the states drawn for it'
        : 'The states the feedback added',
    )
    const count = Math.min(await screens.count(), 3)
    for (let i = 0; i < count; i += 1) {
      await recorder.click(screens.nth(i), 5000)
      await sleep(2000)
      const shown = Math.min(await states.count(), depth === 'full' ? 3 : 6)
      for (let j = 0; j < shown; j += 1) {
        await recorder.click(states.nth(j), 5000)
        await sleep(1800)
      }
    }
  })
  if (depth === 'full') {
    await step('clicks through the prototype', async () => {
      await recorder.click(page.getByRole('button', { name: 'Restart' }), 5000)
      await sleep(1500)
      await recorder.caption(
        'Click through it: the prototype’s own buttons move between its states',
      )
      const tried = new Set<string>()
      let moved = 0
      for (let attempt = 0; attempt < 8 && moved < 3; attempt += 1) {
        const candidates = page
          .locator('button[data-proto-id], a[data-proto-id]')
          .filter({ visible: true })
        const ids: string[] = []
        for (let k = 0, n = await candidates.count(); k < n; k += 1)
          ids.push((await candidates.nth(k).getAttribute('data-proto-id')) ?? '')
        const next = ids.find((id) => id !== '' && !tried.has(id))
        if (next === undefined) break
        tried.add(next)
        const before = new URL(await page.url()).hash
        await recorder.click(
          candidates.and(page.locator(`[data-proto-id="${cssString(next)}"]`)).first(),
          5000,
        )
        await sleep(1500)
        if (new URL(await page.url()).hash !== before) {
          moved += 1
          await sleep(1200)
        }
      }
    })
    await step('the phone size', async () => {
      await recorder.caption('The same screen at phone size')
      await recorder.click(page.getByRole('tab', { name: 'Mobile', exact: true }), 5000)
      await sleep(3000)
      await recorder.click(page.getByRole('tab', { name: 'Desktop', exact: true }), 5000)
      await sleep(1500)
    })
    await step('the canvas', async () => {
      await recorder.caption('The canvas: every screen, and how its buttons connect them')
      await recorder.click(page.getByRole('button', { name: 'Canvas', exact: true }), 5000)
      await sleep(5000)
      await recorder.click(page.getByRole('button', { name: 'Canvas', exact: true }), 5000)
      await sleep(1500)
    })
  }
  await step('the reset', async () => {
    await recorder.click(page.getByRole('button', { name: 'Restart' }), 5000)
    await sleep(1000)
  })
  await recorder.caption('')
}

async function prototypeViewer(ctx: FlowContext, id: string): Promise<string> {
  const { maestro } = ctx
  let view = await maestro.prototypeView(id)
  if (view.server === null) {
    await maestro.api(`/api/authoring/${id}/prototype/server`, { method: 'POST' })
    view = await waitUntil(
      'the prototype viewer to start',
      async () => {
        const current = await maestro.prototypeView(id)
        return current.server === null ? undefined : current
      },
      { timeoutMs: 120_000 },
    )
  }
  if (view.server === null) throw new Error('the prototype viewer did not start')
  // The page's Open prototype link carries what the bare entry does not, such
  // as the page's theme (`?theme=`); open the viewer at it, as a person would.
  const link = ctx.recorder.page
    .locator(`a${action('open-prototype')}`)
    .filter({ visible: true })
    .first()
  const href = await waitUntil(
    'the page to link the prototype',
    async () =>
      (await link.count()) > 0 ? ((await link.getAttribute('href')) ?? undefined) : undefined,
    { timeoutMs: 10_000, intervalMs: 300 },
  ).catch(() => undefined)
  return href ?? view.server.entry
}

export async function prototypeStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log, maestro } = ctx
  const prototype = scenario.prototype
  const spec = ctx.state.spec
  if (prototype === null || spec === undefined)
    throw new Error('the prototype stage needs a spec and a scenario prototype')
  const index = await maestro.index()
  if (!index.prototyping.enabled || index.prototyping.missing !== null) {
    throw new Error(
      `the project cannot host a prototype session: ${index.prototyping.missing ?? 'prototype-lab is not enabled'}`,
    )
  }

  const { id, resumed } = await startOrResume(ctx, ctx.state.prototype?.session, async () => {
    await openSession(ctx, spec.session)
    await recorder.card(
      `${chapter(ctx, 'prototype')} · The prototype`,
      'build-prototype turns the spec into clickable screens; you steer it from the viewer’s Maestro tab',
    )
    await recorder.click(visible(ctx, action('build-prototype')))
    await sleep(1000)
    await recorder.type(
      recorder.page.getByLabel('Notes for the prototype (optional)'),
      prototype.notes,
      8,
    )
    await fillModel(ctx)
    await recorder.click(visible(ctx, action('start-prototype')))
    const created = await newSessionId(ctx, spec.session)
    log.info(`prototype session ${created}`)
    ctx.state.prototype = { session: created, rounds: 0, folder: '', feedbackSent: false }
    ctx.save()
    return created
  })
  const record = ctx.state.prototype ?? { session: id, rounds: 0, folder: '', feedbackSent: false }
  ctx.state.prototype = record

  let { session, rounds } = await interview(ctx, id)
  record.rounds += rounds
  if (session.status === 'awaiting_feedback') {
    record.folder = session.prototype ?? record.folder
    ctx.save()
    if (!resumed) {
      await recorder.caption('Built and compiled; maestro started the viewer')
      await sleep(2000)
    }
    await recorder.goto(await prototypeViewer(ctx, id))
    await sleep(4000)
    await recorder.caption('')
    if (!record.feedbackSent) await walkPrototype(ctx, 'full')
    await openMaestroTab(ctx)

    if (prototype.feedback !== null && !record.feedbackSent) {
      const feedback = prototype.feedback
      await recorder.caption('Ask for what the prototype does not show yet')
      const after = await act(ctx, id, async () => {
        await recorder.type(visible(ctx, '[data-field="message"]'), feedback, 8)
        await recorder.click(visible(ctx, action('send')))
        await recorder.caption('')
      })
      record.feedbackSent = true
      record.rounds += after.rounds
      ctx.save()
      session = after.session
      if (session.status !== 'awaiting_feedback')
        throw new Error(`prototype session ${id} stopped at ${session.status} after feedback`)
      await openMaestroTab(ctx)
      await recorder.caption('The agent’s reply, in the Maestro tab')
      await sleep(4000)
      await recorder.caption('')
      await walkPrototype(ctx, 'states')
    }

    await openMaestroTab(ctx)
    await recorder.caption('Agreed: approve the prototype')
    const final = await act(ctx, id, async () => {
      await recorder.click(visible(ctx, action('approve')))
      await sleep(1000)
      await recorder.click(visible(ctx, action('confirm-approve')))
      await recorder.caption('')
    })
    record.rounds += final.rounds
    session = final.session
  }
  if (session.status !== 'done')
    throw new Error(`prototype session ${id} stopped at ${session.status}, not done`)
  record.folder = session.prototype ?? record.folder
  const manifest = readFileSync(join(ctx.project, record.folder, 'prototype.md'), 'utf8')
  if (!/^status:\s*Agreed\s*$/im.test(manifest))
    throw new Error(`${record.folder}/prototype.md is not marked Agreed`)
  await commitAll(ctx.project, `docs: agreed prototype for ${scenario.title}`, log, [
    index.prototyping.prototypesDir,
  ])
  ctx.save()
}

/**
 * Opens a tab of the architecture page's views by its label. The tabs are
 * buttons with `role="tab"`, and a tab that shows a count has it in its name.
 */
async function architectureTab(ctx: FlowContext, label: string): Promise<void> {
  const tabs = ctx.recorder.page.getByRole('tablist', { name: 'Architecture views' })
  await ctx.recorder.click(tabs.getByRole('tab', { name: new RegExp(`^${label}`) }), 5000)
  await sleep(2500)
}

export async function architectureStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log, maestro } = ctx
  const architecture = scenario.architecture
  const from = ctx.state.prototype?.session ?? ctx.state.spec?.session
  if (architecture === null || from === undefined)
    throw new Error('the architecture stage needs a spec and a scenario architecture')
  const index = await maestro.index()
  if (index.skills['plan-architecture'] !== true)
    throw new Error('the project has no plan-architecture skill; the bootstrap did not enable it')

  const { id } = await startOrResume(ctx, ctx.state.architecture?.session, async () => {
    await openSession(ctx, from)
    await recorder.card(
      `${chapter(ctx, 'architecture')} · The architecture`,
      'plan-architecture interviews you on the structural decisions and draws them as diagrams you review',
    )
    await recorder.click(visible(ctx, action('plan-architecture')))
    await sleep(1000)
    await recorder.type(
      recorder.page.getByLabel('Notes for the architect (optional)'),
      architecture.notes,
      8,
    )
    await fillModel(ctx)
    await recorder.click(visible(ctx, action('start-architecture')))
    const created = await newSessionId(ctx, from)
    log.info(`architecture session ${created}`)
    ctx.state.architecture = { session: created, rounds: 0, path: '', commentSent: false }
    ctx.save()
    return created
  })
  const record = ctx.state.architecture ?? { session: id, rounds: 0, path: '', commentSent: false }
  ctx.state.architecture = record

  let { session, rounds } = await interview(ctx, id)
  record.rounds += rounds
  if (session.status === 'awaiting_review') {
    if (session.review === null || !session.review.endsWith('.architecture.json'))
      throw new Error(`architecture session ${id} awaits review with no architecture`)
    record.path = session.review
    ctx.save()
    const architectureId = basename(session.review, '.architecture.json')
    await recorder.goto(maestro.page(`#/architectures/${encodeURIComponent(architectureId)}`))
    await sleep(3000)
    await recorder.caption('The architecture’s review page: its context and components, drawn')
    await sleep(3500)
    await architectureTab(ctx, 'Components')
    await architectureTab(ctx, 'Flows')
    await recorder.caption('Each decision weighs its options')
    await architectureTab(ctx, 'Decisions')
    await recorder.caption('')

    if (architecture.comment !== null && !record.commentSent) {
      const comment = architecture.comment
      await recorder.caption('Comment on a decision and send it to the agent')
      const after = await act(ctx, id, async () => {
        const onItem = visible(ctx, `[data-item] ${action('comment')}`)
        await recorder.click((await onItem.count()) > 0 ? onItem : visible(ctx, action('comment')))
        await recorder.type(visible(ctx, '[data-field="comment"]'), comment, 8)
        await recorder.click(visible(ctx, action('save-comment')))
        await sleep(800)
        await recorder.click(visible(ctx, action('send-comments')))
        await recorder.caption('')
      })
      record.commentSent = true
      record.rounds += after.rounds
      ctx.save()
      session = after.session
      if (session.status !== 'awaiting_review')
        throw new Error(`architecture session ${id} stopped at ${session.status} after the comment`)
      await recorder.caption('The agent’s reply, and the architecture updated on the page')
      await sleep(4500)
      await recorder.caption('')
    }

    await recorder.caption('Agreed: approve the architecture')
    const final = await act(ctx, id, async () => {
      await recorder.click(visible(ctx, action('approve')))
      await sleep(1000)
      await recorder.click(visible(ctx, action('approve-confirm')))
      await recorder.caption('')
    })
    record.rounds += final.rounds
    session = final.session
  }
  if (session.status !== 'done')
    throw new Error(`architecture session ${id} stopped at ${session.status}, not done`)
  if (record.path === '' && session.review !== null) record.path = session.review
  if (record.path === '')
    throw new Error(`architecture session ${id} finished without naming its architecture`)
  const document = JSON.parse(readFileSync(join(ctx.project, record.path), 'utf8')) as {
    status?: unknown
  }
  if (document.status !== 'agreed')
    throw new Error(
      `${record.path} says "status": ${JSON.stringify(document.status)}, not "agreed"`,
    )
  await commitAll(ctx.project, `docs: architecture for ${scenario.title}`, log, [index.plansDir])
  ctx.save()
}

export async function planStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log, maestro } = ctx
  const from =
    ctx.state.architecture?.session ?? ctx.state.prototype?.session ?? ctx.state.spec?.session
  if (from === undefined) throw new Error('the plan stage needs a spec')
  const inputs = [
    'the spec',
    ...(ctx.state.prototype === undefined ? [] : ['the agreed prototype']),
    ...(ctx.state.architecture === undefined ? [] : ['the approved architecture']),
  ]
  const reads =
    inputs.length === 1 ? inputs[0] : `${inputs.slice(0, -1).join(', ')} and ${inputs.at(-1)}`

  const { id } = await startOrResume(ctx, ctx.state.plan?.session, async () => {
    await openSession(ctx, from)
    await recorder.card(
      `${chapter(ctx, 'plan')} · The plan`,
      `plan-feature reads ${reads}; independent features become parallel phases`,
    )
    await recorder.click(visible(ctx, action('generate-plan')))
    await sleep(1000)
    if (ctx.state.architecture !== undefined) {
      // Ticked by default; the plan is checked against the architecture only when it carries it.
      const follow = visible(ctx, '[data-field="architecture"]')
      if ((await follow.getAttribute('aria-checked')) === 'false') await recorder.click(follow)
    }
    await recorder.type(
      recorder.page.getByLabel('Notes for the planner (optional)'),
      scenario.plan.notes,
      8,
    )
    await fillModel(ctx)
    await recorder.click(visible(ctx, action('start-plan')))
    const created = await newSessionId(ctx, from)
    log.info(`plan session ${created}`)
    ctx.state.plan = { session: created, rounds: 0, workflow: '' }
    ctx.save()
    return created
  })
  const record = ctx.state.plan ?? { session: id, rounds: 0, workflow: '' }
  ctx.state.plan = record

  let { session, rounds } = await interview(ctx, id)
  record.rounds += rounds
  if (session.status === 'awaiting_review') {
    if (session.review === null) throw new Error(`plan session ${id} awaits review with no plan`)
    record.workflow = session.review
    ctx.save()
    const workflowId = basename(session.review, '.workflow.json')
    await recorder.goto(maestro.page(`#/plans/${encodeURIComponent(workflowId)}`))
    await sleep(3000)
    await recorder.caption('The plan’s review page: phases, waves and who builds each')
    await sleep(3500)
    await recorder.click(recorder.page.getByRole('tab', { name: 'Schedule' }), 5000).catch(() => {})
    await sleep(3000)
    await recorder.caption('Approve the plan')
    const final = await act(ctx, id, async () => {
      await recorder.click(visible(ctx, action('approve')))
      await sleep(1000)
      await recorder.click(visible(ctx, action('approve-confirm')))
      await recorder.caption('')
    })
    record.rounds += final.rounds
    session = final.session
  }
  if (session.status !== 'done')
    throw new Error(`plan session ${id} stopped at ${session.status}, not done`)
  if (record.workflow === '' && session.review !== null) record.workflow = session.review
  if (record.workflow === '')
    throw new Error(`plan session ${id} finished without naming its workflow`)
  const index = await maestro.index()
  await commitAll(ctx.project, `docs: plan for ${scenario.title}`, log, [index.plansDir])
  ctx.save()
}

/** The highest `plan/<workflow>/wave-N` branch: where the run left the finished code. */
async function finalBranch(project: string, workflowId: string, log: Log): Promise<string> {
  const refs = await git(
    project,
    ['for-each-ref', '--format=%(refname:short)', `refs/heads/plan/${workflowId}/`],
    log,
  )
  const waves = refs
    .split('\n')
    .map((ref) => ({ ref, wave: Number(/\/wave-(\d+)$/.exec(ref)?.[1] ?? Number.NaN) }))
    .filter((entry) => Number.isFinite(entry.wave))
    .sort((a, b) => b.wave - a.wave)
  const top = waves[0]
  if (top === undefined) throw new Error(`the run left no plan/${workflowId}/wave-N branch`)
  return top.ref
}

const ENDED = new Set(['done', 'failed', 'cancelled', 'stopped', 'interrupted', 'paused'])
/** How long a run may sit on a person's answer before the e2e stops and says so. */
const ASKING_GRACE_MS = 60_000

const runsDir = (project: string): string => join(project, '.vinta-ai-maestro', 'runs')

/** The project's run directories: one per run maestro was asked for, started or refused. */
export function runDirectories(project: string): Set<string> {
  const runs = runsDir(project)
  return new Set(existsSync(runs) ? readdirSync(runs) : [])
}

/**
 * Whether a run asked for since `before` was refused: maestro checks the
 * environment first and writes the refusal at the end of the run's job log.
 * The page shows it too, but this reads the same on every surface.
 */
export function refusedSince(project: string, before: ReadonlySet<string>): boolean {
  return [...runDirectories(project)]
    .filter((name) => !before.has(name))
    .some((name) => {
      const job = join(runsDir(project), name, 'job.log')
      return existsSync(job) && readFileSync(job, 'utf8').includes('refusing to start')
    })
}

/**
 * Why maestro refused a run: the failed checks of the newest run's job log,
 * which is where its environment check writes them.
 */
export function refusalReasons(project: string): string {
  const runs = runsDir(project)
  const newest = existsSync(runs)
    ? readdirSync(runs)
        .map((name) => ({ name, at: statSync(join(runs, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at)[0]?.name
    : undefined
  const job = newest === undefined ? '' : join(runs, newest, 'job.log')
  if (job === '' || !existsSync(job)) return 'see logs/desktop.log or maestro’s log'
  const failed = readFileSync(job, 'utf8')
    .split('\n')
    .filter((line) => /^\s*(FAIL|fix:)/.test(line))
    .map((line) => line.trim())
  return failed.length > 0 ? failed.join('; ') : `see ${job}`
}

export async function runStage(ctx: FlowContext): Promise<void> {
  const { recorder, scenario, log, maestro } = ctx
  const plan = ctx.state.plan
  if (plan === undefined) throw new Error('the run stage needs an approved plan')
  const workflowId = basename(plan.workflow, '.workflow.json')

  let runId = ctx.state.run?.runId
  if (runId === undefined) {
    await recorder.goto(maestro.page(`#/plans/${encodeURIComponent(workflowId)}`))
    await sleep(2500)
    await recorder.card(
      `${chapter(ctx, 'run')} · Implementation`,
      'Agents build each phase in its own lane: gated, reviewed and merged wave by wave',
    )
    await recorder.caption('Start the run from the approved plan')
    await recorder.click(visible(ctx, action('start-run')))
    await sleep(1000)
    const before = runDirectories(ctx.project)
    await recorder.click(visible(ctx, action('start-run-confirm')))
    runId = await waitUntil(
      'the page to open the run monitor',
      async () => {
        const opened = /#\/runs\/([^/?#]+)/.exec(await recorder.page.url())?.[1]
        if (opened !== undefined) return opened
        if (refusedSince(ctx.project, before))
          throw new Error(`maestro refused the run: ${refusalReasons(ctx.project)}`)
        return undefined
      },
      { timeoutMs: 120_000, intervalMs: 500 },
    )
    runId = decodeURIComponent(runId)
    await recorder.caption('')
    ctx.state.run = { runId, workflowId, state: 'running', seconds: 0, branch: '', waves: [] }
    ctx.save()
  } else {
    await recorder.goto(maestro.page(`#/runs/${encodeURIComponent(runId)}`))
  }
  log.info(`run ${runId}`)

  const waves = new Map<number, WaveRecord>()
  let shownWave = 0
  let askingSince: number | null = null
  const deadline = Date.now() + scenario.expect.maxRunMinutes * 60_000
  let status = await maestro.status(runId)
  for (;;) {
    for (const node of status.nodes) {
      const wave = waves.get(node.wave) ?? { wave: node.wave, phases: [], maxParallel: 0 }
      if (!wave.phases.includes(node.nodeId)) wave.phases.push(node.nodeId)
      waves.set(node.wave, wave)
    }
    const running = status.nodes.filter((node) => node.status === 'running')
    for (const wave of waves.values()) {
      wave.maxParallel = Math.max(
        wave.maxParallel,
        running.filter((node) => node.wave === wave.wave).length,
      )
    }
    const active = Math.max(0, ...running.map((node) => node.wave))
    if (active > shownWave) {
      shownWave = active
      const phases = running.filter((node) => node.wave === active).map((node) => node.nodeId)
      log.info(`wave ${active}: ${phases.join(', ')} running`)
      await recorder.caption(
        `Wave ${active}: ${phases.length} phase${phases.length === 1 ? '' : 's'} at once (${phases.join(', ')})`,
      )
      await sleep(4500)
      await recorder.caption('')
    }
    if (ENDED.has(status.state)) break
    // The scripted person answers interviews, not a run's questions: those
    // are decisions about the run (retry a wave, skip a phase) and belong to
    // whoever is watching. Waiting on one until the deadline would only hide it.
    const asking = status.nodes.filter((node) => node.asking)
    askingSince = asking.length === 0 ? null : (askingSince ?? Date.now())
    if (askingSince !== null && Date.now() - askingSince > ASKING_GRACE_MS) {
      const questions = asking.map((node) => {
        const q = node.question
        const choices = q?.choices === undefined ? '' : ` [${q.choices.join(' | ')}]`
        return `${node.nodeId} asks: ${q?.question ?? 'a question'}${choices}`
      })
      throw new Error(
        `run ${runId} is waiting for a person. ${questions.join(' ')} ` +
          `Answer with \`vinta-ai-maestro node answer ${runId} <phase> <choice>\` in ${ctx.project}, then resume this e2e.`,
      )
    }
    if (Date.now() > deadline)
      throw new Error(
        `run ${runId} still ${status.state} after ${scenario.expect.maxRunMinutes} minutes`,
      )
    status = await recorder.idle(async () => {
      await sleep(15_000)
      return maestro.status(runId)
    })
  }

  const seconds = Math.round(((status.endedAt ?? Date.now()) - status.startedAt) / 1000)
  const record = {
    runId,
    workflowId,
    state: status.state,
    seconds,
    branch: '',
    waves: [...waves.values()].sort((a, b) => a.wave - b.wave),
  }
  ctx.state.run = record
  ctx.save()
  if (status.state !== 'done') throw new Error(`run ${runId} ended ${status.state}`)
  record.branch = await finalBranch(ctx.project, workflowId, log)
  ctx.save()
  await recorder.caption(`Run done in ${Math.floor(seconds / 60)}m ${seconds % 60}s`)
  await sleep(4000)
  await recorder.caption('')
  if (scenario.expect.parallelWave && !record.waves.some((wave) => wave.maxParallel >= 2)) {
    throw new Error('no wave ran two phases at the same time')
  }
}
