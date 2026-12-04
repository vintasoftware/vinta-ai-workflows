/**
 * Add WSL project (desktop plan §3.7), on Windows: pick a distro from the ones
 * `wsl.exe -l -q` lists and give the project's folder inside it. Adding a
 * folder through `\\wsl.localhost\<distro>\…` in Add project lands in the same
 * place; this form is for people who know the Linux path, not the share.
 */
import { LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'

import { Page } from '../App.tsx'
import type { Bridge } from '../bridge.ts'

type Distros = { at: 'loading' } | { at: 'listed'; names: string[] } | { at: 'failed'; message: string }

export function AddWsl({
  bridge,
  onAdd,
  onCancel,
}: {
  bridge: Bridge
  onAdd: (distro: string, linuxPath: string) => Promise<void>
  onCancel: () => void
}) {
  const [distros, setDistros] = useState<Distros>({ at: 'loading' })
  const [distro, setDistro] = useState('')
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let current = true
    bridge.listWslDistros().then(
      (names) => {
        if (!current) return
        setDistros({ at: 'listed', names })
        setDistro((picked) => picked || (names[0] ?? ''))
      },
      (thrown: unknown) => current && setDistros({ at: 'failed', message: typeof thrown === 'string' ? thrown : 'WSL did not answer' }),
    )
    return () => {
      current = false
    }
  }, [bridge])

  return (
    <Page
      title="Add a WSL project"
      lead="A project on a WSL distro's own filesystem. Maestro runs inside the distro, where the project's git, Node and agent CLIs are, and this app stays its window and its notifications."
    >
      {distros.at === 'loading' && (
        <Card className="flex-row items-center gap-3 px-4 py-3 shadow-none" aria-busy="true">
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
          <span className="text-sm text-muted-foreground">Asking WSL for its distros…</span>
        </Card>
      )}
      {(distros.at === 'failed' || (distros.at === 'listed' && distros.names.length === 0)) && (
        <Alert>
          <AlertTitle>No WSL distro to add from</AlertTitle>
          <AlertDescription>
            {distros.at === 'failed' ? distros.message : 'WSL has no distros installed yet.'} Install one with{' '}
            <code className="font-mono">wsl --install</code>, then come back.
          </AlertDescription>
        </Alert>
      )}
      {distros.at === 'listed' && distros.names.length > 0 && (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            setBusy(true)
            void onAdd(distro, path.trim()).finally(() => setBusy(false))
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="wsl-distro">Distro</FieldLabel>
              <NativeSelect id="wsl-distro" data-field="wsl-distro" value={distro} onChange={(event) => setDistro(event.target.value)}>
                {distros.names.map((name) => (
                  <NativeSelectOption key={name} value={name}>
                    {name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor="wsl-path">Folder inside the distro</FieldLabel>
              <Input
                id="wsl-path"
                data-field="wsl-path"
                spellCheck={false}
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/home/you/project"
              />
              <FieldDescription>
                The project's absolute Linux path, the one you would <code className="font-mono">cd</code> to in the distro.
              </FieldDescription>
            </Field>
          </FieldGroup>
          <div className="flex gap-2">
            <Button type="submit" data-action="wsl-add" disabled={busy || distro === '' || !path.trim().startsWith('/')}>
              Add this folder
            </Button>
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Page>
  )
}
