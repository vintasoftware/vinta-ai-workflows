/**
 * The tab's half of the wire: read the session, follow it, send, approve.
 *
 * Every request carries the scoped token and the protocol this package
 * speaks. The event stream is an `EventSource`, which cannot set a header, so
 * it carries both in its query; the daemon logs a request's path, never its
 * query. When the stream drops, the tab polls until it comes back.
 */
import type { TabConfig } from './config.ts'
import {
  type ChatEntry,
  type MessageRequest,
  PROTOCOL_HEADER,
  PROTOTYPE_PROTOCOL,
  type PrototypeView,
} from './protocol.ts'

/** A refusal the daemon explained: `protocol_mismatch`, `session_closed`, `not_prototype`… */
export class MaestroRefused extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number) {
    super(`maestro refused: ${code}`)
    this.name = 'MaestroRefused'
    this.code = code
    this.status = status
  }
}

export interface MaestroClient {
  readonly view: () => Promise<PrototypeView>
  readonly send: (message: MessageRequest) => Promise<ChatEntry>
  readonly approve: () => Promise<void>
  /** Calls `onView` with each new state until the returned function is called. */
  readonly follow: (
    onView: (view: PrototypeView) => void,
    onError: (error: unknown) => void,
  ) => () => void
}

export interface ClientOptions {
  readonly fetch?: typeof fetch
  readonly EventSource?: typeof EventSource
  /** Between two reads while the stream is down. */
  readonly pollMs?: number
}

const POLL_MS = 3_000

export function createClient(config: TabConfig, options: ClientOptions = {}): MaestroClient {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const Source = options.EventSource ?? globalThis.EventSource
  const base = `${config.url}/api/authoring/${encodeURIComponent(config.session)}/prototype`

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        [PROTOCOL_HEADER]: String(PROTOTYPE_PROTOCOL),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw await refusal(response)
    return (await response.json()) as T
  }

  const view = (): Promise<PrototypeView> => call<PrototypeView>('GET', '')

  return {
    view,
    send: async (message) => (await call<{ entry: ChatEntry }>('POST', '/messages', message)).entry,
    approve: async () => {
      await call('POST', '/approve')
    },
    follow: (onView, onError) => {
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let source: EventSource | undefined

      const poll = (): void => {
        if (stopped) return
        view().then(
          (state) => {
            if (!stopped) onView(state)
          },
          (error: unknown) => {
            if (!stopped) onError(error)
          },
        )
        timer = setTimeout(poll, options.pollMs ?? POLL_MS)
      }

      if (Source === undefined) {
        poll()
      } else {
        const query = new URLSearchParams({
          token: config.token,
          protocol: String(PROTOTYPE_PROTOCOL),
        })
        source = new Source(`${base}/events?${query.toString()}`)
        source.addEventListener('state', (event) => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          onView(JSON.parse((event as MessageEvent<string>).data) as PrototypeView)
        })
        // The stream reconnects on its own; until it does, the state is read.
        source.addEventListener('error', () => {
          if (timer === undefined) poll()
        })
      }

      return () => {
        stopped = true
        if (timer !== undefined) clearTimeout(timer)
        source?.close()
      }
    },
  }
}

async function refusal(response: Response): Promise<MaestroRefused> {
  try {
    const body = (await response.json()) as { error?: unknown }
    return new MaestroRefused(
      typeof body.error === 'string' ? body.error : `http_${response.status}`,
      response.status,
    )
  } catch {
    return new MaestroRefused(`http_${response.status}`, response.status)
  }
}
