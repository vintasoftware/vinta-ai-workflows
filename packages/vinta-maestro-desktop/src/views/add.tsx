/** Adding a project: choosing where it is, then the check that decides what the app can do with it. */
import { Folder, FolderGit2, FolderOpen, Server, Terminal } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor, Hotspot, useScreenNavigation } from 'vinta-prototype-lab'
import { cn } from 'vinta-design-system/lib/utils'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from 'vinta-design-system/ui/empty'
import { Field, FieldDescription, FieldError, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { Progress } from 'vinta-design-system/ui/progress'

import { type Platform, useDevice } from '../device.ts'
import { AppWindow, WindowTitle } from '../kit/shell.tsx'
import { CheckList, Command, Mono, Page } from '../kit/ui.tsx'
import type { Check } from '../model.ts'

function Choice({
  icon: Icon,
  title,
  children,
  action,
  anchorId,
}: {
  icon: typeof Folder
  title: string
  children: ReactNode
  action: ReactNode
  anchorId: string
}) {
  return (
    <Card className="flex-row items-center gap-4 px-5 py-4 shadow-none" {...anchor(anchorId)}>
      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Icon className="size-5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{children}</span>
      </div>
      {action}
    </Card>
  )
}

export type AddProjectVariant = 'default' | 'picker' | 'windows'

/** A folder in the dialog, and the result its check comes back with. */
const FOLDERS: readonly { name: string; opens: CheckVariant }[] = [
  { name: 'checkout-service', opens: 'checking' },
  { name: 'mobile-app', opens: 'not-set-up' },
  { name: 'notes', opens: 'not-a-repo' },
  { name: 'storefront', opens: 'already-added' },
]

/** The OS's own folder dialog. Drawn only to carry the flow; the app does not design it. */
function FolderPicker() {
  const { goToScreen, back } = useScreenNavigation()
  return (
    <div className="flex w-full max-w-lg flex-col overflow-hidden rounded-xl border bg-background shadow-xl" role="dialog" aria-modal="true" {...anchor('folder-picker')}>
      <div className="flex items-center gap-2 border-b bg-muted/60 px-4 py-2.5 text-sm">
        <FolderOpen className="size-4 text-muted-foreground" />
        <span className="font-medium">code</span>
        <span className="text-muted-foreground">Choose a project's folder</span>
      </div>
      <ul className="flex flex-col p-1.5">
        {FOLDERS.map((folder) => (
          <li key={folder.name}>
            <button
              type="button"
              className={cn(
                'flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                folder.name === 'checkout-service' ? 'bg-primary text-primary-foreground' : 'hover:bg-accent',
              )}
              onClick={() => goToScreen('check-project', { variant: folder.opens })}
            >
              <Folder className="size-4 shrink-0" />
              {folder.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button variant="outline" size="sm" onClick={back}>
          Cancel
        </Button>
        <Button size="sm" onClick={() => goToScreen('check-project', { variant: 'checking' })}>
          Open
        </Button>
      </div>
    </div>
  )
}

export function AddProjectScreen({ variant = 'default' }: { variant?: AddProjectVariant }) {
  const device = useDevice()
  const { goToScreen } = useScreenNavigation()
  const platform: Platform = variant === 'windows' ? 'windows' : device.platform
  return (
    <AppWindow
      current="add"
      title={<WindowTitle name="Add project" />}
      platform={variant === 'windows' ? 'windows' : undefined}
      removed={platform === 'windows' ? ['data-pipeline'] : undefined}
      dialog={variant === 'picker' ? <FolderPicker /> : undefined}
    >
      <Page
        title="Add a project"
        lead="Maestro needs the folder of a git repository. It works in that folder, with the skills and settings the project keeps there. It never copies or moves it."
      >
        <div className="flex flex-col gap-3">
          <Choice
            icon={FolderGit2}
            title="A folder on this computer"
            anchorId="add-local"
            action={<Button onClick={() => goToScreen('add-project', { variant: 'picker' })}>Choose folder…</Button>}
          >
            Pick the repository's folder, or drop it on this window.
          </Choice>
          {platform === 'windows' && (
            <Choice
              icon={Terminal}
              title="A folder in WSL"
              anchorId="add-wsl"
              action={
                <Button variant="outline" onClick={() => goToScreen('add-wsl')}>
                  Choose from WSL…
                </Button>
              }
            >
              For a repository that lives inside a Linux distro. Maestro and the project's agents run inside the distro.
            </Choice>
          )}
          <Choice
            icon={Server}
            title="A project on another machine"
            anchorId="add-remote"
            action={
              <Button variant="outline" onClick={() => goToScreen('add-remote')}>
                Attach…
              </Button>
            }
          >
            Attach to a maestro already running on a dev box or in a container, through an SSH tunnel you opened.
          </Choice>
        </div>
      </Page>
    </AppWindow>
  )
}

export type CheckVariant =
  | 'default'
  | 'checking'
  | 'not-set-up'
  | 'not-a-repo'
  | 'already-added'
  | 'incompatible'
  | 'cli-missing'
  | 'already-served'
  | 'wsl-ready'

const OK: readonly Check[] = [
  { id: 'repo', label: 'It is a git repository', status: 'ok' },
  { id: 'config', label: '.vinta-ai-workflows.yaml is there and valid', status: 'ok' },
  { id: 'skills', label: 'Its skills are installed', status: 'ok', detail: 'ai-tools/skills, linked for Claude Code and Codex' },
  { id: 'version', label: 'Its skills match this Maestro', status: 'ok', detail: 'Written by vinta-ai-workflows 0.12; this is 0.12.0' },
  { id: 'harness', label: 'Its agents can start', status: 'ok', detail: 'claude and codex found and signed in' },
  { id: 'single', label: 'No other maestro is serving it', status: 'ok' },
]

function checks(variant: CheckVariant): Check[] {
  const from = (index: number, change: Partial<Check>, rest: Check['status'] = 'pending'): Check[] =>
    OK.map((check, at) => (at < index ? check : at === index ? { ...check, ...change } : { ...check, status: rest, detail: undefined }))
  switch (variant) {
    case 'checking':
      return from(2, { status: 'running', detail: undefined })
    case 'not-a-repo':
      return from(0, { status: 'fail', label: 'It is not a git repository', detail: 'No .git in ~/code/notes' })
    case 'not-set-up':
      return OK.map((check) =>
        check.id === 'config'
          ? { ...check, status: 'fail', label: 'No .vinta-ai-workflows.yaml' }
          : check.id === 'skills'
            ? { ...check, status: 'fail', label: 'No skills installed', detail: 'ai-tools/skills is missing' }
            : check.id === 'version'
              ? { ...check, status: 'pending', detail: undefined }
              : check,
      )
    case 'incompatible':
      return OK.map((check) =>
        check.id === 'version'
          ? { ...check, status: 'fail', label: 'Its skills are older than this Maestro reads', detail: 'Written by vinta-ai-workflows 0.8; this Maestro reads 0.11 and later' }
          : check,
      )
    case 'cli-missing':
      return OK.map((check) =>
        check.id === 'harness'
          ? { ...check, status: 'fail', label: "Its agents can't start", detail: 'claude is installed but not signed in. codex is signed in.' }
          : check,
      )
    case 'already-served':
      return OK.map((check) =>
        check.id === 'single'
          ? { ...check, status: 'fail', label: 'Another maestro is serving it', detail: 'Started from a terminal: pid 48213, version 0.12.0, since 09:14' }
          : check,
      )
    case 'wsl-ready':
      return [
        ...OK,
        { id: 'runtime', label: "Maestro's runtime is in Ubuntu-24.04", status: 'ok', detail: '~/.local/share/vinta-ai-maestro/0.12.0' },
        { id: 'reach', label: 'Windows can reach it', status: 'ok', detail: 'Over localhost; the distro uses NAT networking' },
      ]
    default:
      return [...OK]
  }
}

export function CheckProjectScreen({ variant = 'default' }: { variant?: CheckVariant }) {
  const { goToScreen } = useScreenNavigation()
  const wsl = variant === 'wsl-ready'
  const name =
    variant === 'not-a-repo'
      ? 'notes'
      : variant === 'already-added'
        ? 'storefront'
        : variant === 'not-set-up' || variant === 'incompatible'
          ? 'mobile-app'
          : wsl
            ? 'data-pipeline'
            : 'checkout-service'
  const where = wsl ? 'Ubuntu-24.04: /home/dev/data-pipeline' : `~/code/${name}`
  const another = (
    <Button variant="ghost" onClick={() => goToScreen('add-project', { variant: wsl ? 'windows' : 'picker' })}>
      Choose another folder
    </Button>
  )

  let title: string
  let lead: ReactNode
  let actions: ReactNode
  let extra: ReactNode = null
  switch (variant) {
    case 'checking':
      title = `Checking ${name}`
      lead = 'This reads the folder. It changes nothing in it.'
      actions = (
        <Button variant="ghost" onClick={() => goToScreen('add-project')}>
          Cancel
        </Button>
      )
      break
    case 'not-a-repo':
      title = `${name} can't be added`
      lead = 'Maestro runs each phase of a plan in its own git worktree, so a project has to be a git repository.'
      actions = another
      break
    case 'already-added':
      title = `${name} is already in Maestro`
      lead = 'A folder is one project. It is in your list.'
      actions = (
        <>
          <Button onClick={() => goToScreen('project')}>Go to storefront</Button>
          {another}
        </>
      )
      break
    case 'not-set-up':
      title = `${name} isn't set up for Maestro yet`
      lead =
        "Setting it up writes the project's AGENTS.md, its config and its skills, after asking you a few questions about how the project works. Nothing is committed for you."
      actions = (
        <>
          <Button onClick={() => goToScreen('setup')} {...anchor('set-up-project')}>
            Set up this project
          </Button>
          <Button variant="outline" onClick={() => goToScreen('project', { variant: 'needs-setup' })}>
            Add it without setting up
          </Button>
          {another}
        </>
      )
      break
    case 'incompatible':
      title = `${name} needs its skills updated`
      lead =
        "Its skills were written for an older Maestro, and this one can't run plans with them. Updating rewrites them for this version. It runs as a session in the project, like setup, and commits nothing."
      actions = (
        <>
          <Button onClick={() => goToScreen('setup', { variant: 'plan' })} {...anchor('update-skills')}>
            Update its skills
          </Button>
          <Button variant="outline" onClick={() => goToScreen('check-project', { variant: 'checking' })}>
            Check again
          </Button>
          {another}
        </>
      )
      break
    case 'cli-missing':
      title = `${name} can be added, but its agents can't start yet`
      lead = (
        <>
          Its workflow runs phases with <Mono>claude</Mono>. Run <Mono>claude</Mono> in a terminal, sign in, then check again.
        </>
      )
      extra = (
        <p className="text-sm text-muted-foreground" {...anchor('environment-source')}>
          Tools are looked up the way a terminal opened in this folder would find them: your login shell (<Mono>/bin/zsh</Mono>), plus the
          folder's own direnv or mise settings.
        </p>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('check-project', { variant: 'checking' })}>Check again</Button>
          <Button variant="outline" onClick={() => goToScreen('project', { variant: 'starting' })}>
            Add it anyway
          </Button>
        </>
      )
      break
    case 'already-served':
      title = `${name} is open in a terminal`
      lead = 'A project has one maestro at a time. You can keep using the one in the terminal, or move the project here.'
      extra = (
        <Alert {...anchor('served-elsewhere-warning')}>
          <AlertTitle>Moving it here stops the one in the terminal</AlertTitle>
          <AlertDescription>
            A session it is in the middle of is interrupted and can be resumed here. Runs are not affected: they keep going and show up here.
          </AlertDescription>
        </Alert>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('project', { variant: 'starting' })} {...anchor('take-over-ui')}>
            Stop it and open here
          </Button>
          <Button variant="outline" onClick={() => goToScreen('project', { variant: 'served-elsewhere' })}>
            Add it and leave it there
          </Button>
        </>
      )
      break
    default:
      title = `${name} is ready`
      lead = 'Maestro will start for this project and keep it in your list.'
      actions = (
        <>
          <Button onClick={() => goToScreen('project', { variant: wsl ? 'wsl' : 'starting' })} {...anchor('add-and-open')}>
            Add and open
          </Button>
          {another}
        </>
      )
  }

  return (
    <AppWindow
      current="add"
      title={<WindowTitle name="Add project" detail={where} />}
      platform={wsl ? 'windows' : undefined}
      removed={wsl ? ['data-pipeline'] : undefined}
    >
      <Page title={title} lead={lead}>
        <div className="flex items-center gap-2 text-sm">
          <FolderGit2 className="size-4 text-muted-foreground" />
          <span className="font-mono text-[13px]">{where}</span>
          {wsl && <Badge variant="outline">WSL</Badge>}
        </div>
        <div className="relative">
          <CheckList checks={checks(variant)} anchorId="project-check" />
          {variant === 'checking' && <Hotspot to="check-project" label="The check finishes" />}
        </div>
        {extra}
        <div className="flex flex-wrap gap-2">{actions}</div>
      </Page>
    </AppWindow>
  )
}

export type AddWslVariant = 'default' | 'installing-runtime' | 'unreachable' | 'no-wsl'

function Distro({ name, state, selected = false }: { name: string; state: string; selected?: boolean }) {
  return (
    <div className={cn('flex items-center gap-3 px-4 py-3', selected && 'bg-accent/60')} role="radio" aria-checked={selected}>
      <span className={cn('grid size-4 place-items-center rounded-full border', selected && 'border-primary')}>
        {selected && <span className="size-2 rounded-full bg-primary" />}
      </span>
      <span className="flex-1 text-sm font-medium">{name}</span>
      <span className="text-sm text-muted-foreground">{state}</span>
    </div>
  )
}

export function AddWslScreen({ variant = 'default' }: { variant?: AddWslVariant }) {
  const { goToScreen } = useScreenNavigation()
  const frame = { current: 'add' as const, platform: 'windows' as const, removed: ['data-pipeline'] }
  if (variant === 'no-wsl') {
    return (
      <AppWindow {...frame} title={<WindowTitle name="Add project" detail="WSL" />}>
        <div className="flex flex-1 items-center justify-center p-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Terminal />
              </EmptyMedia>
              <EmptyTitle>WSL has no distro on this computer</EmptyTitle>
              <EmptyDescription>Install one, put your repository in it, then come back.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Command>wsl --install</Command>
              <div className="flex gap-2">
                <Button onClick={() => goToScreen('add-wsl')}>Look again</Button>
                <Button variant="ghost" onClick={() => goToScreen('add-project', { variant: 'windows' })}>
                  Back
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        </div>
      </AppWindow>
    )
  }
  if (variant === 'installing-runtime') {
    return (
      <AppWindow {...frame} title={<WindowTitle name="Add project" detail="Ubuntu-24.04: /home/dev/data-pipeline" />}>
        <Page
          title="Putting Maestro's runtime into Ubuntu-24.04"
          lead="A project in WSL runs its maestro and its agents inside the distro. This copies the Linux build that came with the app. Nothing is downloaded."
        >
          <div className="relative flex flex-col gap-3" {...anchor('wsl-runtime')}>
            <Progress value={62} />
            <div className="flex justify-between text-sm text-muted-foreground">
              <span className="font-mono text-[13px]">~/.local/share/vinta-ai-maestro/0.12.0</span>
              <span>53 of 86 MB</span>
            </div>
            <Hotspot to="check-project" variant="wsl-ready" label="The copy finishes" />
          </div>
          <div>
            <Button variant="ghost" onClick={() => goToScreen('add-wsl')}>
              Cancel
            </Button>
          </div>
        </Page>
      </AppWindow>
    )
  }
  return (
    <AppWindow {...frame} title={<WindowTitle name="Add project" detail="WSL" />}>
      <Page
        title="Add a project from WSL"
        lead="Maestro and the project's agents run inside the distro, with its login shell and its tools. This window stays on Windows."
      >
        {variant === 'unreachable' && (
          <Alert variant="destructive" {...anchor('wsl-unreachable')}>
            <AlertTitle>Maestro started in Ubuntu-24.04, but Windows can't reach it</AlertTitle>
            <AlertDescription>
              <p>
                This distro uses mirrored networking, and the Hyper-V firewall is blocking connections to it from Windows. Allow inbound
                connections for WSL in the Hyper-V firewall, or set <Mono>networkingMode=nat</Mono> in <Mono>.wslconfig</Mono> and restart WSL.
              </p>
              <p>Maestro in the distro only listens on its own loopback address. That is not changed to work around this.</p>
            </AlertDescription>
          </Alert>
        )}
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">Distro</h2>
          <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" role="radiogroup" {...anchor('distro-list')}>
            <Distro name="Ubuntu-24.04" state="Running · default" selected />
            <Distro name="Debian" state="Stopped" />
          </Card>
        </section>
        <Field>
          <FieldLabel htmlFor="wsl-path">Folder in Ubuntu-24.04</FieldLabel>
          <div className="flex gap-2">
            <Input id="wsl-path" defaultValue="/home/dev/data-pipeline" className="font-mono text-[13px]" />
            <Button variant="outline">Browse…</Button>
          </div>
          <FieldDescription>A folder under /mnt/c is a Windows folder: add that one as a folder on this computer.</FieldDescription>
        </Field>
        <div className="flex gap-2">
          <Button onClick={() => goToScreen('add-wsl', { variant: 'installing-runtime' })}>{variant === 'unreachable' ? 'Try again' : 'Continue'}</Button>
          <Button variant="ghost" onClick={() => goToScreen('add-project', { variant: 'windows' })}>
            Back
          </Button>
        </div>
      </Page>
    </AppWindow>
  )
}

export type AddRemoteVariant = 'default' | 'unreachable'

export function AddRemoteScreen({ variant = 'default' }: { variant?: AddRemoteVariant }) {
  const { goToScreen } = useScreenNavigation()
  return (
    <AppWindow current="add" title={<WindowTitle name="Add project" detail="Another machine" />} removed={['ml-training']}>
      <Page
        title="Attach to a maestro on another machine"
        lead="For a project on a dev box or in a container. Maestro Desktop starts nothing there: it shows the maestro you started, and tells you when it needs you."
      >
        <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm" {...anchor('remote-steps')}>
          <li className="flex flex-col gap-1.5">
            <span>On that machine, in the project's folder, start maestro.</span>
            <Command>vinta-ai-maestro ui --port 7433</Command>
          </li>
          <li className="flex flex-col gap-1.5">
            <span>On this computer, open a tunnel to it.</span>
            <Command>ssh -N -L 7433:127.0.0.1:7433 devbox</Command>
          </li>
          <li>Paste the address maestro printed.</li>
        </ol>
        <Field data-invalid={variant === 'unreachable'}>
          <FieldLabel htmlFor="remote-url">Address</FieldLabel>
          <Input id="remote-url" defaultValue="http://127.0.0.1:7433/?token=••••••••••••" aria-invalid={variant === 'unreachable'} className="font-mono text-[13px]" {...anchor('remote-address')} />
          {variant === 'unreachable' ? (
            <FieldError>Nothing answers at 127.0.0.1:7433. Check that the tunnel is open and maestro is still running there.</FieldError>
          ) : (
            <FieldDescription>The address carries an access token. It is kept for this session only, never written to disk.</FieldDescription>
          )}
        </Field>
        <Field>
          <FieldLabel htmlFor="remote-name">Name in your list</FieldLabel>
          <Input id="remote-name" defaultValue="ml-training" />
        </Field>
        <div className="flex gap-2">
          <Button onClick={() => goToScreen('project', { variant: 'remote' })}>Attach</Button>
          <Button variant="ghost" onClick={() => goToScreen('add-project')}>
            Back
          </Button>
        </div>
      </Page>
    </AppWindow>
  )
}
