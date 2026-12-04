/**
 * Android 17 (API 37) puts the local network behind a runtime permission, `ACCESS_LOCAL_NETWORK`,
 * in the Nearby devices group: without it mDNS finds nothing and a LAN address doesn't answer. The
 * app asks for it itself, after saying why, rather than leaving the system to prompt at whatever
 * moment the first packet goes out. iOS asks on its own the first time, with the Local Network
 * text from app.json, so there it reads as granted.
 */
import { useCallback, useEffect, useState } from 'react'
import { AppState, PermissionsAndroid, Platform, type Permission } from 'react-native'

const LOCAL_NETWORK = 'android.permission.ACCESS_LOCAL_NETWORK' as Permission
const NEEDED = Platform.OS === 'android' && typeof Platform.Version === 'number' && Platform.Version >= 37

/**
 * - `granted`: go ahead.
 * - `ask`: not asked yet, or refused once; asking again shows the prompt.
 * - `blocked`: refused for good; only Settings can turn it on.
 */
export type LocalNetwork = 'checking' | 'granted' | 'ask' | 'blocked'

export async function requestLocalNetwork(): Promise<Exclude<LocalNetwork, 'checking'>> {
  if (!NEEDED) return 'granted'
  if (await PermissionsAndroid.check(LOCAL_NETWORK)) return 'granted'
  const result = await PermissionsAndroid.request(LOCAL_NETWORK)
  if (result === PermissionsAndroid.RESULTS.GRANTED) return 'granted'
  return result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ? 'blocked' : 'ask'
}

export interface LocalNetworkState {
  readonly status: LocalNetwork
  readonly request: () => Promise<void>
}

export function useLocalNetwork(): LocalNetworkState {
  const [status, setStatus] = useState<LocalNetwork>(NEEDED ? 'checking' : 'granted')
  useEffect(() => {
    if (!NEEDED) return
    let live = true
    const check = () => void PermissionsAndroid.check(LOCAL_NETWORK).then((ok) => live && setStatus((was) => (ok ? 'granted' : was === 'blocked' ? 'blocked' : 'ask')))
    check()
    // Back from Settings, or from the system's own prompt: read it again.
    const subscription = AppState.addEventListener('change', (state) => state === 'active' && check())
    return () => {
      live = false
      subscription.remove()
    }
  }, [])
  const request = useCallback(async () => setStatus(await requestLocalNetwork()), [])
  return { status, request }
}
