/**
 * Daemons on this network that announce themselves (`ui --announce`, SPEC §25.1): mDNS
 * `_vinta-maestro._tcp`, with TXT `v`, `ver`, `proj` and `runs`. The announcement carries no secret;
 * pairing still takes the code the daemon shows.
 *
 * iOS asks for Local Network access the first time a search starts. When it is refused the browse
 * fails or finds nothing; `failed` lets the screen offer Settings and the other two ways in.
 *
 * A record can outlive its daemon: one killed hard never says goodbye, and the network keeps
 * answering for it until the record expires. So a found service is listed only once one of its
 * addresses answers `GET /api/hello`, and that address goes first.
 */
import * as ServiceDiscovery from '@inthepocket/react-native-service-discovery'
import { useEffect, useState } from 'react'

import { hello, originOf } from '../api/hello'

import { DEVICE_SERVICE_TYPE } from '../../../vinta-ai-maestro/src/daemon/device-wire.ts'

export interface Announced {
  /** The service name: unique on the network. */
  readonly key: string
  readonly project: string
  readonly host: string
  readonly addresses: readonly string[]
  readonly port: number
  readonly version: string | null
  readonly protocol: number | null
  readonly runs: number | null
}

export interface Nearby {
  readonly found: readonly Announced[]
  readonly searching: boolean
  /** True once the search has run this long without finding anything. */
  readonly settled: boolean
  readonly failed: boolean
}

const SETTLE_MS = 30_000

export function useNearby(enabled: boolean = true): Nearby {
  const [found, setFound] = useState<readonly Announced[]>([])
  const [searching, setSearching] = useState(false)
  const [settled, setSettled] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!enabled) return
    let live = true
    // The latest event per service name, so a probe that finishes after a loss doesn't resurrect it.
    const latest = new Map<string, number>()
    let seq = 0
    const onFound = ServiceDiscovery.addEventListener('serviceFound', (service) => {
      if (!service.type.startsWith(`_${DEVICE_SERVICE_TYPE}._tcp`)) return
      const announced = fromService(service)
      const mine = ++seq
      latest.set(announced.key, mine)
      void answering(announced).then((next) => {
        if (!live || latest.get(announced.key) !== mine) return
        setFound((list) => [...list.filter((d) => d.key !== announced.key), ...(next === null ? [] : [next])])
      })
    })
    const onLost = ServiceDiscovery.addEventListener('serviceLost', (service) => {
      latest.set(service.name, ++seq)
      setFound((list) => list.filter((d) => d.key !== service.name))
    })
    setSearching(true)
    setFailed(false)
    ServiceDiscovery.startSearch(DEVICE_SERVICE_TYPE).catch(() => {
      if (live) setFailed(true)
    })
    const timer = setTimeout(() => live && setSettled(true), SETTLE_MS)
    return () => {
      live = false
      clearTimeout(timer)
      onFound.remove()
      onLost.remove()
      setSearching(false)
      ServiceDiscovery.stopSearch(DEVICE_SERVICE_TYPE).catch(() => {})
    }
  }, [enabled])

  return { found, searching, settled, failed }
}

function fromService(service: ServiceDiscovery.Service): Announced {
  const txt = service.txt ?? {}
  const number = (v: string | undefined): number | null => (v === undefined || !/^\d+$/.test(v) ? null : Number(v))
  const host = service.hostName.replace(/\.$/, '')
  // IPv4 first: a link-local IPv6 address needs a zone id fetch can't take.
  const addresses = [...service.addresses].sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')))
  return {
    key: service.name,
    project: txt.proj ?? service.name,
    host,
    addresses: [...addresses, ...(host.length > 0 ? [host] : [])],
    port: service.port,
    version: txt.ver ?? null,
    protocol: number(txt.v),
    runs: number(txt.runs),
  }
}

/** The record with the first address that answers `hello` moved to the front, or `null` if none does. */
async function answering(announced: Announced): Promise<Announced | null> {
  for (const address of announced.addresses) {
    if ((await hello(originOf(address, announced.port))) !== null) {
      return { ...announced, addresses: [address, ...announced.addresses.filter((a) => a !== address)] }
    }
  }
  return null
}
