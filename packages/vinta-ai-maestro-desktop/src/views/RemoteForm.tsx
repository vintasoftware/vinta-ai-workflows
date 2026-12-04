/**
 * A remote project: a `ui` someone started on another machine and reaches
 * through an SSH port-forward. The person pastes the address that `ui` printed,
 * token included. The app keeps the token in memory only, so after a restart
 * the address is pasted again (`connect`), never read back from disk.
 */
import { type ReactNode, useState } from 'react'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'

import { Page } from '../App.tsx'

export const TUNNEL_COMMAND = 'ssh -N -L 47123:127.0.0.1:47123 devbox'

export function AddRemote({ onAdd, onCancel }: { onAdd: (address: string, name: string) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState('')
  return (
    <Page
      title="Add a remote project"
      lead="A project on another machine, served by a maestro ui started there and reached through an SSH port-forward. Nothing is started from here."
    >
      <Card className="gap-2 px-4 py-3 shadow-none">
        <p className="text-sm">On the other machine, in the project's folder:</p>
        <code className="font-mono text-xs select-text">vinta-ai-maestro ui</code>
        <p className="text-sm">Then, on this computer, forward the port it printed:</p>
        <code className="font-mono text-xs select-text">{TUNNEL_COMMAND}</code>
      </Card>
      <AddressForm
        submit="Add and connect"
        onSubmit={(address) => onAdd(address, name)}
        onCancel={onCancel}
        extra={
          <Field>
            <FieldLabel htmlFor="remote-name">Name</FieldLabel>
            <Input id="remote-name" data-field="remote-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Remote on 47123" />
          </Field>
        }
      />
    </Page>
  )
}

/** The pasted-address form, shared by adding a remote project and connecting one again. */
export function AddressForm({
  submit,
  onSubmit,
  onCancel,
  extra,
}: {
  submit: string
  onSubmit: (address: string) => Promise<void>
  onCancel?: () => void
  extra?: ReactNode
}) {
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        setBusy(true)
        void onSubmit(address.trim()).finally(() => {
          setBusy(false)
          setAddress('')
        })
      }}
    >
      <FieldGroup>
        {extra}
        <Field>
          <FieldLabel htmlFor="remote-address">Address</FieldLabel>
          <Input
            id="remote-address"
            data-field="remote-address"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="http://127.0.0.1:47123/?token=…"
          />
          <FieldDescription>
            The whole line the ui printed, with its token. Only a loopback address is accepted. The token stays in memory until Maestro quits.
          </FieldDescription>
        </Field>
      </FieldGroup>
      <div className="flex gap-2">
        <Button type="submit" data-action="remote-connect" disabled={busy || address.trim() === ''}>
          {submit}
        </Button>
        {onCancel !== undefined && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  )
}
