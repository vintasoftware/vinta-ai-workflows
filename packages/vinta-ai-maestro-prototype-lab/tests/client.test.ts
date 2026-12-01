import { describe, expect, it, vi } from 'vitest'

import { createClient, MaestroRefused } from '../src/client.ts'
import { configFrom, ENV_NAMES } from '../src/config.ts'
import { PROTOCOL_HEADER, type PrototypeView } from '../src/protocol.ts'

const config = { url: 'http://127.0.0.1:4317', session: 'proto-20261130-abcdef', token: 'scoped' }

const view: PrototypeView = {
  session: config.session,
  status: 'awaiting_feedback',
  prototype: 'prototypes/order-tags',
  slug: 'order-tags',
  approved_at: null,
  server: { url: 'http://127.0.0.1:6007', entry: 'http://127.0.0.1:6007/#/p/order-tags' },
  chat: [],
  queued: 0,
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('configuration (§22.3)', () => {
  it('takes all three variables, or none', () => {
    const env = {
      [ENV_NAMES.url]: 'http://127.0.0.1:4317/',
      [ENV_NAMES.session]: config.session,
      [ENV_NAMES.token]: 'scoped',
    }
    expect(configFrom(env)).toEqual(config)
    expect(configFrom({})).toBeNull()
    expect(configFrom({ ...env, [ENV_NAMES.token]: '' })).toBeNull()
    expect(configFrom({ ...env, [ENV_NAMES.session]: '../etc' })).toBeNull()
    expect(configFrom({ ...env, [ENV_NAMES.url]: 'not a url' })).toBeNull()
  })
})

describe('client', () => {
  it('sends the scoped token and its protocol on every request', async () => {
    const fetch = vi.fn(async () => json(view))
    const client = createClient(config, { fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await client.view()).toEqual(view)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:4317/api/authoring/proto-20261130-abcdef/prototype')
    expect(init.headers).toMatchObject({ authorization: 'Bearer scoped', [PROTOCOL_HEADER]: '1' })

    fetch.mockResolvedValueOnce(json({ entry: { id: 'm-1' } }, 201))
    expect(await client.send({ text: 'hi', references: [], problems: [] })).toEqual({ id: 'm-1' })
    const [sentUrl, sent] = fetch.mock.calls[1] as unknown as [string, RequestInit]
    expect(sentUrl).toMatch(/\/prototype\/messages$/)
    expect(JSON.parse(String(sent.body))).toEqual({ text: 'hi', references: [], problems: [] })
  })

  it('reports a refusal by its code', async () => {
    const fetch = vi.fn(async () => json({ error: 'protocol_mismatch', package: 'x' }, 409))
    const client = createClient(config, { fetch: fetch as unknown as typeof globalThis.fetch })
    await expect(client.view()).rejects.toMatchObject({ code: 'protocol_mismatch', status: 409 })
    await expect(client.approve()).rejects.toBeInstanceOf(MaestroRefused)
  })

  it('follows the event stream, and polls while it is down', async () => {
    vi.useFakeTimers()
    try {
      const sources: FakeSource[] = []
      class FakeSource {
        readonly url: string
        readonly listeners = new Map<string, (event: unknown) => void>()
        closed = false
        constructor(url: string) {
          this.url = url
          sources.push(this)
        }
        addEventListener(name: string, listener: (event: unknown) => void): void {
          this.listeners.set(name, listener)
        }
        close(): void {
          this.closed = true
        }
      }
      const fetch = vi.fn(async () => json({ ...view, queued: 2 }))
      const client = createClient(config, {
        fetch: fetch as unknown as typeof globalThis.fetch,
        EventSource: FakeSource as unknown as typeof EventSource,
        pollMs: 1000,
      })
      const seen: PrototypeView[] = []
      const stop = client.follow(
        (next) => seen.push(next),
        () => {},
      )
      const source = sources[0]
      if (source === undefined) throw new Error('no stream')
      expect(source.url).toBe(
        'http://127.0.0.1:4317/api/authoring/proto-20261130-abcdef/prototype/events?token=scoped&protocol=1',
      )
      source.listeners.get('state')?.({ data: JSON.stringify(view) })
      expect(seen).toEqual([view])

      source.listeners.get('error')?.({})
      await vi.advanceTimersByTimeAsync(0)
      expect(seen.at(-1)?.queued).toBe(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetch).toHaveBeenCalledTimes(2)

      // Back on the stream: the polling stops.
      source.listeners.get('state')?.({ data: JSON.stringify(view) })
      await vi.advanceTimersByTimeAsync(5000)
      expect(fetch).toHaveBeenCalledTimes(2)
      stop()
      expect(source.closed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
