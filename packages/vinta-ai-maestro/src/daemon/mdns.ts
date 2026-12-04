/**
 * `ui --announce` (§25.1): the `ui` published over multicast DNS as
 * `_vinta-maestro._tcp`, so the companion app can find it on the network
 * without anyone typing an address.
 *
 * A found service is only an address. The TXT record carries what
 * `GET /api/hello` answers — the protocol, maestro's version, the project's
 * directory name — and how many runs are live, and never a token or a pairing
 * code: anything on the network can read it.
 *
 * `bonjour-service` has no way to change a published TXT record, so a change
 * in the live-run count is a withdraw and a publish. The publish skips the
 * name probe, because the only holder of the name a moment ago was this
 * process.
 */
import { Bonjour, type Service } from 'bonjour-service'
import { errorFields, nullLogger, type Logger } from '../log/index.ts'
import { DEVICE_PROTOCOL, DEVICE_SERVICE_TYPE } from './device-wire.ts'

/** How often the live-run count is re-read. */
const POLL_MS = 5_000

/** A DNS label's limit, which the instance name is held to. */
const MAX_INSTANCE_NAME = 63

export interface AnnounceOptions {
  readonly project: string
  /** This machine's name, without `.local`. */
  readonly hostname: string
  readonly port: number
  readonly version: string
  /** How many runs are live right now. Re-read every `pollMs`. */
  readonly liveRuns: () => number
  readonly pollMs?: number
  readonly logger?: Logger
}

export interface Announcement {
  /** Withdraws the record and closes the multicast socket. */
  stop(): Promise<void>
}

/** The TXT record (§25.1). Strings, because that is all TXT carries. */
export function serviceTxt(options: { readonly project: string; readonly version: string }, runs: number) {
  return { v: String(DEVICE_PROTOCOL), ver: options.version, proj: options.project, runs: String(runs) }
}

export function announceService(options: AnnounceOptions): Announcement {
  const log = options.logger ?? nullLogger()
  const name = `${options.project} on ${options.hostname}`.slice(0, MAX_INSTANCE_NAME)
  const bonjour = new Bonjour(undefined, (error: unknown) => log.warn('mdns.error', errorFields(error)))

  const count = (): number => {
    try {
      return options.liveRuns()
    } catch (error) {
      log.warn('mdns.count_failed', errorFields(error))
      return runs
    }
  }
  const publish = (live: number, probe: boolean): Service => {
    const service = bonjour.publish({
      name,
      type: DEVICE_SERVICE_TYPE,
      protocol: 'tcp',
      port: options.port,
      txt: serviceTxt(options, live),
      probe,
    })
    service.on('error', (error: unknown) => log.warn('mdns.error', errorFields(error)))
    return service
  }

  let runs = 0
  runs = count()
  let service = publish(runs, true)
  log.info('mdns.published', { port: options.port, runs })

  // Republishes are chained so a slow withdraw never overlaps the next publish.
  let chain: Promise<void> = Promise.resolve()
  const timer = setInterval(() => {
    const next = count()
    if (next === runs) return
    runs = next
    chain = chain.then(async () => {
      await stopService(service)
      service = publish(next, false)
      log.debug('mdns.republished', { runs: next })
    })
  }, options.pollMs ?? POLL_MS)
  timer.unref()

  return {
    async stop(): Promise<void> {
      clearInterval(timer)
      await chain
      await new Promise<void>((resolve) => bonjour.unpublishAll(() => resolve()))
      await new Promise<void>((resolve) => bonjour.destroy(() => resolve()))
      log.info('mdns.withdrawn')
    },
  }
}

function stopService(service: Service): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof service.stop !== 'function') return resolve()
    service.stop(() => resolve())
  })
}
