/**
 * The app's own window: the project sidebar, "Waiting on you", a project's
 * details and the settings. Modelled on the `desktop-projects` prototype in
 * `packages/vinta-maestro-desktop`.
 *
 * One difference from the prototype is deliberate: a project's page opens in a
 * window of its own instead of this window's main area. That window holds the
 * project's operator token, so it is kept apart from this one, which holds no
 * token and is the only window with access to the app's commands.
 */
import { FolderPlus, House, LoaderCircle, Network, Plus, Settings as SettingsIcon, Terminal, TriangleAlert } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { cn } from 'vinta-design-system/lib/utils'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'

import { BrandMark } from './Brand.tsx'
import type { AppInfo, Bridge, ProjectView, ProjectWaiting } from './bridge.ts'
import { projectLine, STATE } from './text.ts'
import { Home } from './views/Home.tsx'
import { ProjectDetails } from './views/ProjectDetails.tsx'
import { AddRemote } from './views/RemoteForm.tsx'
import { Settings } from './views/Settings.tsx'
import { AddWsl } from './views/WslForm.tsx'

export type View = { at: 'home' } | { at: 'settings' } | { at: 'add-remote' } | { at: 'add-wsl' } | { at: 'project'; id: string }

export interface Snapshot {
  info: AppInfo | null
  projects: ProjectView[]
  waiting: ProjectWaiting[]
}

/** Reads everything the window shows, again on every change the Rust side announces. */
export function useSnapshot(bridge: Bridge): Snapshot & { refresh: () => Promise<void> } {
  const [snapshot, setSnapshot] = useState<Snapshot>({ info: null, projects: [], waiting: [] })
  const refresh = useCallback(
    () =>
      Promise.all([bridge.appInfo(), bridge.listProjects(), bridge.waiting()]).then(([info, projects, waiting]) =>
        setSnapshot({ info, projects, waiting }),
      ),
    [bridge],
  )
  useEffect(() => {
    void refresh()
    return bridge.subscribe(() => void refresh())
  }, [bridge, refresh])
  return { ...snapshot, refresh }
}

export function App({ bridge }: { bridge: Bridge }) {
  const { info, projects, waiting, refresh } = useSnapshot(bridge)
  const [view, setView] = useState<View>({ at: 'home' })
  const [error, setError] = useState<string | null>(null)

  const attempt = useCallback(
    async (action: () => Promise<unknown>) => {
      setError(null)
      try {
        await action()
      } catch (thrown) {
        setError(typeof thrown === 'string' ? thrown : thrown instanceof Error ? thrown.message : 'That did not work')
      }
      await refresh().catch(() => {})
    },
    [refresh],
  )

  const addProject = () =>
    attempt(async () => {
      const path = await bridge.pickFolder()
      if (path === null) return
      const id = await bridge.addProject(path)
      // The list must hold it before its details show, or they find nothing and go home.
      await refresh()
      setView({ at: 'project', id })
    })

  const current = view.at === 'project' ? projects.find((project) => project.id === view.id) : undefined
  // A removed project's details have nothing to show.
  useEffect(() => {
    if (view.at === 'project' && current === undefined && projects.length > 0) setView({ at: 'home' })
  }, [view, current, projects.length])

  const total = waiting.reduce((sum, project) => sum + project.items.length, 0)

  return (
    <div className="flex h-full w-full bg-background font-sans text-foreground antialiased">
      <nav aria-label="Projects" className="flex w-60 shrink-0 flex-col border-r bg-muted/40" data-app-chrome>
        <div className="flex h-12 shrink-0 items-center gap-2 px-4 text-sm font-semibold tracking-tight">
          <BrandMark />
          AI Maestro
        </div>
        <div className="px-2">
          <SidebarButton current={view.at === 'home'} onClick={() => setView({ at: 'home' })}>
            <House className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1 truncate text-left">Waiting on you</span>
            {total > 0 && <Badge variant="attention">{total}</Badge>}
          </SidebarButton>
        </div>
        <div className="mt-4 flex items-center justify-between pr-2 pl-4">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Projects</h2>
          <Button variant="ghost" size="icon-xs" aria-label="Add project" onClick={addProject}>
            <Plus />
          </Button>
        </div>
        <ul className="mt-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2">
          {projects.map((project) => (
            <li key={project.id}>
              <SidebarButton
                current={view.at === 'project' && view.id === project.id}
                onClick={() => setView({ at: 'project', id: project.id })}
                className="h-12"
              >
                <StateDot project={project} />
                <span className="flex min-w-0 flex-1 flex-col text-left">
                  <span className={cn('truncate', project.state === 'closed' && 'text-muted-foreground')}>{project.name}</span>
                  <span className="truncate text-xs font-normal text-muted-foreground">{projectLine(project)}</span>
                </span>
                {project.state === 'starting' && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
                {project.state === 'failed' && <TriangleAlert className="size-3.5 shrink-0 text-tone-error-foreground" />}
                {project.state === 'ready' && project.waiting > 0 && <Badge variant="attention">{project.waiting}</Badge>}
              </SidebarButton>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-2 border-t p-2">
          <Button variant="outline" size="sm" className="justify-start" data-action="add-project" onClick={addProject}>
            <FolderPlus />
            Add project
          </Button>
          <Button variant="ghost" size="sm" className="justify-start" data-action="add-remote" onClick={() => setView({ at: 'add-remote' })}>
            <Network />
            Add remote project
          </Button>
          {info?.wsl === true && (
            <Button variant="ghost" size="sm" className="justify-start" data-action="add-wsl" onClick={() => setView({ at: 'add-wsl' })}>
              <Terminal />
              Add WSL project
            </Button>
          )}
          <SidebarButton current={view.at === 'settings'} onClick={() => setView({ at: 'settings' })}>
            <SettingsIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1 text-left">Settings</span>
            {info !== null && <span className="text-xs font-normal text-muted-foreground">{info.version}</span>}
          </SidebarButton>
        </div>
      </nav>
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        {error !== null && (
          <div className="mx-auto w-full max-w-4xl px-8 pt-6">
            <Alert variant="destructive">
              <AlertTitle>That did not work</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          </div>
        )}
        {info?.runtimeError != null && (
          <div className="mx-auto w-full max-w-4xl px-8 pt-6">
            <Alert variant="destructive">
              <AlertTitle>This build carries no maestro</AlertTitle>
              <AlertDescription>{info.runtimeError}</AlertDescription>
            </Alert>
          </div>
        )}
        {view.at === 'home' && (
          <Home
            projects={projects}
            waiting={waiting}
            onAdd={addProject}
            onGo={(id, route) => attempt(() => bridge.showProject(id, route))}
            onOpen={(id) =>
              // A remote project connects from a pasted address, on its details.
              projects.find((project) => project.id === id)?.kind === 'remote'
                ? setView({ at: 'project', id })
                : attempt(() => bridge.openProject(id))
            }
            onSelect={(id) => setView({ at: 'project', id })}
          />
        )}
        {view.at === 'add-remote' && (
          <AddRemote
            onCancel={() => setView({ at: 'home' })}
            onAdd={(address, name) =>
              attempt(async () => {
                const id = await bridge.addRemoteProject(address, name)
                await refresh()
                setView({ at: 'project', id })
              })
            }
          />
        )}
        {view.at === 'add-wsl' && (
          <AddWsl
            bridge={bridge}
            onCancel={() => setView({ at: 'home' })}
            onAdd={(distro, linuxPath) =>
              attempt(async () => {
                const id = await bridge.addWslProject(distro, linuxPath)
                await refresh()
                setView({ at: 'project', id })
              })
            }
          />
        )}
        {view.at === 'project' && current !== undefined && (
          <ProjectDetails
            key={current.id}
            project={current}
            bridge={bridge}
            onOpen={() => attempt(() => bridge.openProject(current.id))}
            onConnect={(address) => attempt(() => bridge.connectRemote(current.id, address))}
            onShow={() => attempt(() => bridge.showProject(current.id))}
            onBrowser={() => attempt(() => bridge.openInBrowser(current.id))}
            onClose={() => attempt(() => bridge.closeProject(current.id))}
            onRemove={() =>
              attempt(async () => {
                await bridge.removeProject(current.id)
                setView({ at: 'home' })
              })
            }
          />
        )}
        {view.at === 'settings' && info !== null && (
          <Settings info={info} bridge={bridge} onDetail={(detail) => attempt(() => bridge.setNotificationDetail(detail))} />
        )}
      </main>
    </div>
  )
}

const DOT = { ok: 'bg-tone-ok', active: 'bg-tone-active', idle: 'bg-tone-idle', error: 'bg-tone-error', wait: 'bg-tone-wait' } as const

function StateDot({ project }: { project: ProjectView }) {
  const tone = STATE[project.state].tone
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-label={STATE[project.state].label}>
      {project.state === 'starting' && <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', DOT[tone])} />}
      <span className={cn('relative size-2 rounded-full', DOT[tone])} />
    </span>
  )
}

function SidebarButton({
  current,
  onClick,
  className,
  children,
}: {
  current: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-sm font-medium outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
        current && 'bg-accent text-accent-foreground',
        className,
      )}
    >
      {children}
    </button>
  )
}

/** The main area's content column: a heading, an optional lead, then the content. */
export function Page({ title, lead, actions, children }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-8 py-8">
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {lead !== undefined && <p className="max-w-prose text-sm text-muted-foreground">{lead}</p>}
        </div>
        {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  )
}
