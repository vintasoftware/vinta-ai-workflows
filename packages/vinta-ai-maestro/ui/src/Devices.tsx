/**
 * Settings → Devices (§25): the phones and tablets paired with this `ui`, and
 * pairing another.
 *
 * The list is what `GET /api/devices` says — never a token, never a digest —
 * with Revoke on each, confirmed inline because it is final: the device loses
 * access on its next request and its open sockets close at once.
 *
 * **Pair a device** opens a window and shows its QR. The page then polls the
 * window: once a phone claims it, the page shows the phone's name and the four
 * words, and the operator confirms only when the phone in their hand shows the
 * same four. That comparison is the whole defence against someone who saw the
 * QR and claimed first, so the words are shown large and the buttons say what
 * they decide. Closing the dialog before deciding refuses the claim.
 */
import { SmartphoneIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { encode } from 'uqr'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from 'vinta-design-system/ui/dialog'
import type { DeviceRecord, PairingState, PairingWindow } from '../../src/daemon/device-wire.ts'
import { Chip } from './Chip.tsx'
import { DevicesRefused, type DevicesClient } from './devices-client.ts'
import { EmptyNote, Panel } from './Panel.tsx'
import { ago, useNow } from './time.ts'

/** How often the dialog asks how the window is doing. */
export const PAIRING_POLL_MS = 1000

type Load =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly code: string }
  | { readonly status: 'ready'; readonly devices: readonly DeviceRecord[] }

export function DevicesSection({
  devices,
  pollMs = PAIRING_POLL_MS,
}: {
  readonly devices: DevicesClient
  readonly pollMs?: number
}) {
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [pairing, setPairing] = useState(false)
  // A window the page did not open (`ui --pair`, another tab) that a device claimed.
  const [adopted, setAdopted] = useState<PairingState | null>(null)
  const now = useNow(30_000)

  const reload = useCallback(async () => {
    try {
      setLoad({ status: 'ready', devices: (await devices.list()).devices })
    } catch (error) {
      setLoad({ status: 'failed', code: error instanceof DevicesRefused ? error.code : 'unreachable' })
    }
  }, [devices])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (pairing) return
    const timer = setInterval(() => {
      devices.openWindow().then(
        ({ pairing: open }) => {
          if (open !== null && open.state === 'claimed') {
            setAdopted(open)
            setPairing(true)
          }
        },
        () => {},
      )
    }, pollMs)
    return () => clearInterval(timer)
  }, [devices, pairing, pollMs])

  return (
    <Panel
      title="Devices"
      description="Phones and tablets paired with this ui through the Maestro app. Each holds its own token, which reaches everything here but the terminal and the project's configuration."
      action={
        <Button
          type="button"
          size="sm"
          data-action="pair-device"
          onClick={() => {
            setAdopted(null)
            setPairing(true)
          }}
        >
          <SmartphoneIcon aria-hidden="true" /> Pair a device
        </Button>
      }
      data-settings="devices"
    >
      {load.status === 'loading' && <EmptyNote>Reading the paired devices…</EmptyNote>}
      {load.status === 'failed' && <EmptyNote>Could not read the paired devices ({load.code}).</EmptyNote>}
      {load.status === 'ready' &&
        (load.devices.length === 0 ? (
          <EmptyNote>No device is paired. Pair one to follow runs and answer questions from a phone.</EmptyNote>
        ) : (
          <ul className="divide-y" data-device-list="">
            {load.devices.map((device) => (
              <DeviceRow key={device.id} device={device} now={now} devices={devices} onRevoked={() => void reload()} />
            ))}
          </ul>
        ))}
      <Dialog open={pairing} onOpenChange={setPairing}>
        {pairing && (
          <PairDialog
            devices={devices}
            pollMs={pollMs}
            adopt={adopted}
            onPaired={() => void reload()}
            onDone={() => setPairing(false)}
          />
        )}
      </Dialog>
    </Panel>
  )
}

function DeviceRow({
  device,
  now,
  devices,
  onRevoked,
}: {
  readonly device: DeviceRecord
  readonly now: number
  readonly devices: DevicesClient
  readonly onRevoked: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function revoke(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await devices.revoke(device.id)
      setConfirming(false)
      onRevoked()
    } catch (caught) {
      setError(`Not revoked (${caught instanceof DevicesRefused ? caught.code : 'unreachable'}).`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0" data-device={device.id}>
      <div className="flex min-w-0 flex-col">
        <span className="font-medium text-sm" data-device-name="">
          {device.name}
        </span>
        <span className="text-xs text-muted-foreground">
          <span data-device-platform="">
            {device.platform}
            {device.model === null ? '' : ` · ${device.model}`}
          </span>
          {' · '}
          <span title={new Date(device.pairedAt).toLocaleString()}>paired {ago(device.pairedAt, now)}</span>
          {' · '}
          <span title={new Date(device.lastSeenAt).toLocaleString()}>last seen {ago(device.lastSeenAt, now)}</span>
        </span>
      </div>
      <span className="ml-auto flex items-center gap-2">
        {device.revokedAt !== null ? (
          <span title={new Date(device.revokedAt).toLocaleString()} data-device-revoked="">
            <Chip tone="idle">revoked {ago(device.revokedAt, now)}</Chip>
          </span>
        ) : confirming ? (
          <span className="flex items-center gap-2" role="group" aria-label={`Confirm revoking ${device.name}`}>
            <span className="text-[13px]">Revoke? It loses access now and must pair again.</span>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-action="revoke-device-confirm"
              disabled={busy}
              onClick={() => void revoke()}
            >
              Revoke
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-action="revoke-device-cancel"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep
            </Button>
          </span>
        ) : (
          <Button type="button" variant="outline" size="sm" data-action="revoke-device" onClick={() => setConfirming(true)}>
            Revoke
          </Button>
        )}
      </span>
      {error !== null && <span className="w-full text-xs text-destructive">{error}</span>}
    </li>
  )
}

// ---------------------------------------------------------------------------
// The pairing dialog
// ---------------------------------------------------------------------------

type Phase =
  | { readonly status: 'opening' }
  | { readonly status: 'failed'; readonly code: string }
  /** `window` is null for an adopted window: the page never saw its code. */
  | { readonly status: 'open'; readonly window: PairingWindow | null; readonly state: PairingState }

function PairDialog({
  devices,
  pollMs,
  adopt = null,
  onPaired,
  onDone,
}: {
  readonly devices: DevicesClient
  readonly pollMs: number
  /** A claimed window someone else opened: show it instead of opening one. */
  readonly adopt?: PairingState | null
  readonly onPaired: () => void
  readonly onDone: () => void
}) {
  const [phase, setPhase] = useState<Phase>(adopt === null ? { status: 'opening' } : { status: 'open', window: null, state: adopt })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const now = useNow(1000)
  // Read by the unmount cleanup, which must see the latest state, not the first.
  const latest = useRef<PairingState | null>(adopt)
  // Each open replaces the last on the daemon, so only the newest answer is shown.
  const attempt = useRef(0)

  const open = useCallback(async () => {
    const mine = ++attempt.current
    setPhase({ status: 'opening' })
    setError(null)
    try {
      const window = await devices.openPairing()
      if (mine !== attempt.current) return
      const state: PairingState = {
        id: window.id,
        state: 'waiting',
        device: null,
        words: null,
        expiresAt: window.expiresAt,
        reason: null,
      }
      latest.current = state
      setPhase({ status: 'open', window, state })
    } catch (caught) {
      if (mine !== attempt.current) return
      setPhase({ status: 'failed', code: caught instanceof DevicesRefused ? caught.code : 'unreachable' })
    }
  }, [devices])

  const adopting = useRef(adopt !== null)
  useEffect(() => {
    if (adopting.current) return
    void open()
  }, [open])

  // A claim nobody decided on is refused when the dialog goes, so the window
  // does not sit open for its five minutes with a stranger's phone in it.
  useEffect(
    () => () => {
      const state = latest.current
      if (state !== null && (state.state === 'waiting' || state.state === 'claimed')) {
        void devices.refuse(state.id).catch(() => {})
      }
    },
    [devices],
  )

  const windowId = phase.status === 'open' ? phase.state.id : null
  const settled = phase.status === 'open' && phase.state.state === 'closed'
  useEffect(() => {
    if (windowId === null || settled) return
    const timer = setInterval(() => {
      devices.pairing(windowId).then(
        (state) => {
          latest.current = state
          setPhase((current) => (current.status === 'open' && current.state.id === windowId ? { ...current, state } : current))
          if (state.state === 'closed' && state.reason === 'paired') onPaired()
        },
        (caught: unknown) => {
          // Another window replaced this one — `ui --pair`, or a second tab.
          if (caught instanceof DevicesRefused && caught.code === 'unknown_pairing') {
            setPhase((current) => {
              if (current.status !== 'open' || current.state.id !== windowId) return current
              const state: PairingState = { ...current.state, state: 'closed', reason: 'cancelled' }
              latest.current = state
              return { ...current, state }
            })
          }
        },
      )
    }, pollMs)
    return () => clearInterval(timer)
  }, [devices, windowId, settled, pollMs, onPaired])

  async function decide(verdict: 'confirm' | 'refuse'): Promise<void> {
    if (phase.status !== 'open') return
    setBusy(true)
    setError(null)
    try {
      const state = await (verdict === 'confirm' ? devices.confirm(phase.state.id) : devices.refuse(phase.state.id))
      latest.current = state
      setPhase({ ...phase, state })
    } catch (caught) {
      setError(`Not ${verdict === 'confirm' ? 'confirmed' : 'refused'} (${caught instanceof DevicesRefused ? caught.code : 'unreachable'}).`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContent className="sm:max-w-md" data-pairing-dialog="">
      <DialogHeader>
        <DialogTitle>Pair a device</DialogTitle>
        <DialogDescription>
          {adopt === null
            ? 'Scan this with the Maestro app on the phone or tablet, then check that the four words it shows match the ones here.'
            : 'A device claimed a pairing code this page didn’t open, such as the one printed in the terminal. Check that the four words it shows match the ones here.'}
        </DialogDescription>
      </DialogHeader>

      {phase.status === 'opening' && <EmptyNote>Opening a pairing window…</EmptyNote>}
      {phase.status === 'failed' && (
        <Alert variant="destructive">
          <AlertDescription>Could not open a pairing window ({phase.code}).</AlertDescription>
        </Alert>
      )}
      {phase.status === 'open' && (
        <PairingBody window={phase.window} state={phase.state} now={now} />
      )}
      {error !== null && <p className="text-xs text-destructive">{error}</p>}

      <DialogFooter>
        {phase.status === 'open' && phase.state.state === 'claimed' ? (
          <>
            <Button type="button" variant="outline" data-action="refuse-pairing" disabled={busy} onClick={() => void decide('refuse')}>
              Refuse
            </Button>
            <Button type="button" data-action="confirm-pairing" disabled={busy} onClick={() => void decide('confirm')}>
              The words match — pair it
            </Button>
          </>
        ) : phase.status === 'failed' ||
          (phase.status === 'open' && phase.state.state === 'closed' && phase.state.reason !== 'paired') ? (
          <>
            <Button type="button" variant="outline" onClick={onDone}>
              Close
            </Button>
            <Button type="button" data-action="new-pairing" onClick={() => void open()}>
              New code
            </Button>
          </>
        ) : (
          <Button type="button" variant="outline" data-action="close-pairing" onClick={onDone}>
            {phase.status === 'open' && phase.state.state === 'closed' ? 'Done' : 'Cancel'}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  )
}

function PairingBody({
  window,
  state,
  now,
}: {
  readonly window: PairingWindow | null
  readonly state: PairingState
  readonly now: number
}) {
  const remaining = Math.max(0, state.expiresAt - now)
  const countdown = `${Math.floor(remaining / 60_000)}:${String(Math.floor((remaining % 60_000) / 1000)).padStart(2, '0')}`
  const loopbackOnly = window !== null && window.addresses.every((address) => /^(127\.|::1$|localhost$)/.test(address))

  return (
    <div className="flex flex-col gap-3" data-pairing-state={state.state}>
      {state.state === 'waiting' && window === null && (
        <p className="text-sm text-muted-foreground">Waiting for a device to claim the code. It was opened outside this page, so its QR code isn’t shown here.</p>
      )}
      {state.state === 'waiting' && window !== null && (
        <>
          <QrCode value={window.uri} />
          <p className="text-center text-xs text-muted-foreground">
            The code works once. It expires in <span data-pairing-countdown="">{countdown}</span>.
          </p>
          {loopbackOnly && (
            <Alert data-pairing="loopback">
              <AlertTitle>A phone cannot reach this ui yet</AlertTitle>
              <AlertDescription>
                It listens on this machine only. Restart it with <code>--announce</code> (or <code>--host</code>) for a
                phone on the network to reach it.
              </AlertDescription>
            </Alert>
          )}
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">Enter it by hand instead</summary>
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt>Address</dt>
              <dd className="font-mono">
                {window.addresses.join(', ')} · port {window.port}
              </dd>
              <dt>Code</dt>
              <dd className="break-all font-mono" data-pairing-code="">
                {window.code}
              </dd>
            </dl>
          </details>
        </>
      )}
      {(state.state === 'claimed' || state.state === 'confirmed') && state.device !== null && (
        <>
          <p className="text-sm">
            <span className="font-medium" data-pairing-device="">
              {state.device.name}
            </span>{' '}
            <span className="text-muted-foreground">
              ({state.device.platform}
              {state.device.model === null ? '' : ` · ${state.device.model}`})
            </span>{' '}
            {state.state === 'claimed' ? 'wants to pair.' : 'is collecting its token…'}
          </p>
          <ol className="grid grid-cols-2 gap-2 font-mono text-lg" data-pairing-words="">
            {(state.words ?? []).map((word, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: four fixed positions
              <li key={index} className="rounded-md border px-3 py-2 text-center">
                {word}
              </li>
            ))}
          </ol>
          {state.state === 'claimed' && (
            <p className="text-xs text-muted-foreground">
              Pair it only if the device in your hand shows these four words, in this order. If it shows others, or
              nothing, someone else claimed this code: refuse.
            </p>
          )}
        </>
      )}
      {state.state === 'closed' && (
        <p className="text-sm" data-pairing-outcome={state.reason ?? ''}>
          {closedText(state)}
        </p>
      )}
    </div>
  )
}

function closedText(state: PairingState): string {
  switch (state.reason) {
    case 'paired':
      return `Paired ${state.device?.name ?? 'the device'}. It appears in the list.`
    case 'refused':
      return 'Refused. Nothing was paired.'
    case 'expired':
      return 'This code expired before it was used.'
    default:
      return 'This code was replaced by another, or cancelled.'
  }
}

/** The QR as SVG, drawn from `uqr`'s module grid: one path, no injected markup. */
function QrCode({ value }: { readonly value: string }) {
  const { path, size } = useMemo(() => {
    const qr = encode(value, { border: 2 })
    let d = ''
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`
      }),
    )
    return { path: d, size: qr.size }
  }, [value])
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="mx-auto block aspect-square w-56 rounded-md bg-white"
      shapeRendering="crispEdges"
      role="img"
      aria-label="Pairing QR code"
      data-pairing-qr=""
    >
      <path d={path} fill="#000" />
    </svg>
  )
}
