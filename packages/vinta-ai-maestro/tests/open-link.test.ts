/**
 * §10's one-time open links: a ticket the operator's token mints, which opens
 * the page once in a browser without the token in any URL.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import { createOpenLinks, OPEN_LINK_TTL_MS } from '../src/daemon/open-link.ts'
import { openJournal } from '../src/journal/journal.ts'
import { AttentionFeed } from '../src/attention/feed.ts'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('createOpenLinks', () => {
  it('redeems a ticket once, into a page that stores the token and lands on the route', () => {
    const links = createOpenLinks('the-token')
    const ticket = links.mint('#/runs/run-1')
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const page = links.redeem(ticket ?? '')
    expect(page).toContain('sessionStorage.setItem("vinta-ai-maestro.token", "the-token")')
    expect(page).toContain('location.replace("/#/runs/run-1")')
    expect(links.redeem(ticket ?? '')).toBeNull()
  })

  it('lets a ticket expire unopened', () => {
    let now = 1_000
    const links = createOpenLinks('the-token', () => now)
    const ticket = links.mint(null) ?? ''
    now += OPEN_LINK_TTL_MS
    expect(links.redeem(ticket)).toBeNull()
  })

  it('mints nothing for a route that is not a plain hash route', () => {
    const links = createOpenLinks('the-token')
    for (const route of ['/runs', '#/x"</script>', 'javascript:alert(1)', '#/a b']) expect(links.mint(route)).toBeNull()
    expect(links.redeem('not-a-ticket')).toBeNull()
  })
})

describe('POST /api/open-link and GET /open/<ticket>', () => {
  async function serve(): Promise<Daemon> {
    const dir = mkdtempSync(join(tmpdir(), 'maestro-open-link-'))
    const journal = openJournal(dir)
    const feed = new AttentionFeed({ journal, coordinatorOf: () => false })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    cleanups.push(() => journal.close())
    const daemon = await startDaemon({ journal, attention: feed })
    cleanups.push(() => daemon.close())
    cleanups.push(() => feed.stop())
    return daemon
  }

  const mint = (daemon: Daemon, token: string | null, body: unknown = {}): Promise<Response> =>
    fetch(`${daemon.url}/api/open-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    })

  it('mints a link for the operator that opens the page once, and holds no token in the link', async () => {
    const daemon = await serve()
    const minted = await mint(daemon, daemon.token, { route: '#/runs' })
    expect(minted.status).toBe(200)
    const { path } = (await minted.json()) as { path: string }
    expect(path).toMatch(/^\/open\/[A-Za-z0-9_-]+$/)
    expect(path).not.toContain(daemon.token)

    const opened = await fetch(`${daemon.url}${path}`)
    expect(opened.status).toBe(200)
    expect(opened.headers.get('cache-control')).toBe('no-store')
    expect(opened.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await opened.text()).toContain(daemon.token)

    const again = await fetch(`${daemon.url}${path}`)
    expect(again.status).toBe(404)
    expect(await again.text()).not.toContain(daemon.token)
  })

  it('mints nothing for a narrower token, or for no token', async () => {
    const daemon = await serve()
    expect((await mint(daemon, null)).status).toBe(401)
    expect((await mint(daemon, daemon.coordinatorToken)).status).toBe(403)
    expect((await mint(daemon, daemon.agentToken)).status).toBe(403)
    expect((await mint(daemon, daemon.attentionToken)).status).toBe(403)
  })

  it('refuses a route that is not a hash route', async () => {
    const daemon = await serve()
    const refused = await mint(daemon, daemon.token, { route: 'https://example.com' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: 'invalid_route' })
  })
})
