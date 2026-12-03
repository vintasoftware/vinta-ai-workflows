/**
 * The app's window: OS chrome, the project sidebar, and the main area.
 *
 * The shell is the only part of Maestro Desktop that is new UI. A project's own page is the one
 * `vinta-ai-maestro ui` serves today, loaded as it is; `MaestroPage` stands in for it here.
 *
 * The design system has no sidebar (its `AppShell` is a top bar and one column, on purpose). The
 * one here is built from its tokens and is the component the design system would gain.
 */
import { Bell, CircleAlert, FolderPlus, House, LoaderCircle, Minus, Moon, Plus, Settings, Square, TriangleAlert, Wrench, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor, Hotspot, useScreenNavigation } from 'vinta-prototype-lab'
import { cn } from 'vinta-design-system/lib/utils'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'

import { BrandMark } from '../../../vinta-ai-maestro/ui/src/Brand.tsx'
import { type Appearance, type Platform, useDevice } from '../device.ts'
import { APP_VERSION, attentionOn, type Project, type ProjectState, projectsOn } from '../model.ts'
import { type Tone, ToneDot } from './ui.tsx'

/** What the sidebar marks as current: a section, or a project id. */
export type Current = 'home' | 'add' | 'settings' | (string & {}) | null

export interface AppWindowProps {
  current: Current
  /** The title bar's text: where you are. */
  title: ReactNode
  /** Controls at the title bar's far end, for the thing on screen. */
  actions?: ReactNode
  children: ReactNode
  /** A dialog over the whole window. */
  dialog?: ReactNode
  /** A message at the bottom of the main area. */
  toast?: ReactNode
  /** Forces a platform, for a screen that only exists on one. */
  platform?: Platform
  appearance?: Appearance
  /** `false` before the first project exists. */
  sidebar?: boolean
  /** A project the flow on screen has added, shown after the registry's own. */
  added?: Project
  /** Per-project changes for this screen: a project the flow has just closed, say. */
  overrides?: Readonly<Record<string, Partial<Project>>>
  /** Ids the flow has removed. */
  removed?: readonly string[]
  /** Greys the counts while the first feed read is in flight. */
  loading?: boolean
  updateReady?: boolean
}

export function useProjects({
  platform,
  added,
  overrides,
  removed,
}: Pick<AppWindowProps, 'platform' | 'added' | 'overrides' | 'removed'>): Project[] {
  const device = useDevice()
  const base = projectsOn(platform ?? device.platform)
    .filter((project) => !removed?.includes(project.id))
    .map((project) => ({ ...project, ...overrides?.[project.id] }))
  return added === undefined ? base : [...base, added]
}

export function AppWindow({
  current,
  title,
  actions,
  children,
  dialog,
  toast,
  platform: forcedPlatform,
  appearance,
  sidebar = true,
  added,
  overrides,
  removed,
  loading = false,
  updateReady = false,
}: AppWindowProps) {
  const device = useDevice()
  const platform = forcedPlatform ?? device.platform
  const dark = (appearance ?? device.appearance) === 'dark'
  const projects = useProjects({ platform, added, overrides, removed })
  const open = new Set(projects.filter((project) => project.state === 'ready').map((project) => project.id))
  const waiting = attentionOn(platform).filter((item) => open.has(item.project))
  return (
    <div
      className={cn(
        'relative flex h-full min-h-[820px] w-full flex-col overflow-hidden bg-background font-sans text-foreground antialiased',
        dark && 'dark',
      )}
      style={{ colorScheme: dark ? 'dark' : 'light' }}
    >
      <TitleBar platform={platform} title={title} actions={actions} />
      <div className="flex min-h-0 flex-1">
        {sidebar && (
          <Sidebar
            current={current}
            projects={projects}
            waitingByProject={countBy(waiting.map((item) => item.project))}
            waiting={waiting.length}
            loading={loading}
            updateReady={updateReady}
          />
        )}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
          {children}
          {toast !== undefined && (
            <div className="pointer-events-none sticky bottom-0 flex justify-center p-4">
              <div className="pointer-events-auto flex items-center gap-3 rounded-lg border bg-popover px-4 py-2.5 text-sm text-popover-foreground shadow-lg">
                {toast}
              </div>
            </div>
          )}
        </main>
      </div>
      {dialog !== undefined && (
        <div className="absolute inset-0 z-50 grid place-items-center bg-black/45 p-8">{dialog}</div>
      )}
    </div>
  )
}

function countBy(ids: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const id of ids) counts[id] = (counts[id] ?? 0) + 1
  return counts
}

/**
 * The window's own bar. macOS draws its three buttons at the start; Windows and Linux draw theirs
 * at the end. The app puts where-you-are and the current thing's actions in the same bar rather
 * than spending a second row on them.
 */
function TitleBar({ platform, title, actions }: { platform: Platform; title: ReactNode; actions?: ReactNode }) {
  return (
    <header
      className="flex h-11 shrink-0 items-center gap-3 border-b bg-muted/60 pr-2 pl-3"
      data-app-chrome
      {...anchor('title-bar')}
    >
      {platform === 'macos' && (
        <div className="relative flex w-[52px] shrink-0 items-center gap-2" {...anchor('window-close')}>
          <span className="size-3 rounded-full bg-tone-error" />
          <span className="size-3 rounded-full bg-warning" />
          <span className="size-3 rounded-full bg-tone-ok" />
          <Hotspot to="tray" label="Closing the window leaves Maestro in the menu bar" />
        </div>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">{title}</div>
      {actions !== undefined && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      {platform !== 'macos' && (
        <div className="ml-1 flex shrink-0 items-center text-muted-foreground">
          {platform === 'windows' && (
            <>
              <span className="grid h-11 w-11 place-items-center"><Minus className="size-4" /></span>
              <span className="grid h-11 w-11 place-items-center"><Square className="size-3" /></span>
            </>
          )}
          <span className={cn('relative grid place-items-center', platform === 'windows' ? 'h-11 w-11' : 'mx-2 size-6 rounded-full bg-muted-foreground/15')} {...anchor('window-close')}>
            <X className={platform === 'windows' ? 'size-4' : 'size-3.5'} />
            <Hotspot to="tray" label="Closing the window leaves Maestro in the tray" />
          </span>
        </div>
      )}
    </header>
  )
}

/** Text for the title bar: a name and, muted, what qualifies it. */
export function WindowTitle({ name, detail }: { name: ReactNode; detail?: ReactNode }) {
  return (
    <>
      <span className="truncate font-medium">{name}</span>
      {detail !== undefined && <span className="truncate text-muted-foreground">{detail}</span>}
    </>
  )
}

const STATE_TONE: Record<ProjectState, Tone> = {
  ready: 'ok',
  starting: 'active',
  closed: 'idle',
  needs_setup: 'attention',
  failed: 'error',
  served_elsewhere: 'wait',
}

/** The line under a project's name: the one fact that explains its dot. */
export function projectLine(project: Project): string {
  switch (project.state) {
    case 'ready': {
      const parts: string[] = []
      if (project.liveRuns > 0) parts.push(`${project.liveRuns} ${project.liveRuns === 1 ? 'run' : 'runs'} live`)
      if (project.liveSessions > 0) parts.push(`${project.liveSessions} ${project.liveSessions === 1 ? 'session' : 'sessions'}`)
      return parts.length === 0 ? 'Idle' : parts.join(' · ')
    }
    case 'starting':
      return 'Starting…'
    case 'closed':
      return project.liveRuns > 0 ? `Closed · ${project.liveRuns} ${project.liveRuns === 1 ? 'run' : 'runs'} unwatched` : 'Closed'
    case 'needs_setup':
      return 'Needs setup'
    case 'failed':
      return 'Stopped'
    case 'served_elsewhere':
      return 'Open in a terminal'
  }
}

/** Which state of the project screen a sidebar row opens. */
function projectTarget(project: Project): string | undefined {
  if (project.id === 'checkout-service') {
    return { ready: 'added', starting: 'starting', closed: 'closed', needs_setup: 'needs-setup', failed: 'failed', served_elsewhere: 'served-elsewhere' }[project.state]
  }
  if (project.id === 'mobile-app') return project.state === 'ready' ? 'set-up' : 'needs-setup'
  if (project.kind === 'wsl') return 'wsl'
  if (project.kind === 'remote') return 'remote'
  if (project.id === 'billing-api') return 'billing-api'
  if (project.state === 'closed') return project.id === 'storefront' ? 'closed-now' : 'closed'
  return undefined
}

function Sidebar({
  current,
  projects,
  waitingByProject,
  waiting,
  loading,
  updateReady,
}: {
  current: Current
  projects: readonly Project[]
  waitingByProject: Record<string, number>
  waiting: number
  loading: boolean
  updateReady: boolean
}) {
  const { goToScreen } = useScreenNavigation()
  return (
    <nav
      aria-label="Projects"
      className="flex w-60 shrink-0 flex-col border-r bg-muted/40"
      data-app-chrome
      data-slot="sidebar"
      {...anchor('sidebar')}
    >
      {/* The one wordmark in the window. The page's top bar drops its own inside the app, since two side by side read as two apps. */}
      <div className="flex h-12 shrink-0 items-center gap-2 px-4 text-sm font-semibold tracking-tight" {...anchor('sidebar-brand')}>
        <BrandMark />
        AI Maestro
      </div>
      <div className="px-2">
        <SidebarButton current={current === 'home'} onClick={() => goToScreen('home')} anchorId="sidebar-home">
          <House className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1 truncate text-left">Waiting on you</span>
          {waiting > 0 && !loading && <Badge variant="attention">{waiting}</Badge>}
        </SidebarButton>
      </div>
      <div className="mt-4 flex items-center justify-between pr-2 pl-4">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Projects</h2>
        <Button variant="ghost" size="icon-xs" aria-label="Add project" onClick={() => goToScreen('add-project')}>
          <Plus />
        </Button>
      </div>
      <ul className="mt-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2" {...anchor('project-list')}>
        {projects.map((project) => (
          <li key={project.id}>
            <SidebarButton
              current={current === project.id}
              onClick={() => goToScreen('project', { variant: projectTarget(project) })}
              className="h-12"
            >
              <ToneDot tone={STATE_TONE[project.state]} pulse={project.state === 'starting'} />
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="flex items-center gap-1.5">
                  <span className={cn('truncate', project.state === 'closed' && 'text-muted-foreground')}>{project.name}</span>
                  {project.kind === 'wsl' && <KindChip>WSL</KindChip>}
                  {project.kind === 'remote' && <KindChip>SSH</KindChip>}
                </span>
                <span className="truncate text-xs font-normal text-muted-foreground">{projectLine(project)}</span>
              </span>
              <RowTrail project={project} waiting={loading ? 0 : (waitingByProject[project.id] ?? 0)} />
            </SidebarButton>
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-2 border-t p-2">
        <Button variant="outline" size="sm" className="justify-start" onClick={() => goToScreen('add-project')} {...anchor('add-project')}>
          <FolderPlus />
          Add project
        </Button>
        <div className="flex items-center gap-1">
          <SidebarButton current={current === 'settings'} onClick={() => goToScreen('settings', { variant: updateReady ? 'update-ready' : undefined })} className="flex-1">
            <Settings className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1 text-left">Settings</span>
            {updateReady ? <Badge variant="active">Update</Badge> : <span className="text-xs font-normal text-muted-foreground">{APP_VERSION}</span>}
          </SidebarButton>
        </div>
      </div>
    </nav>
  )
}

function KindChip({ children }: { children: ReactNode }) {
  return <span className="rounded border px-1 text-[10px] leading-4 font-medium text-muted-foreground">{children}</span>
}

function RowTrail({ project, waiting }: { project: Project; waiting: number }) {
  if (project.state === 'starting') return <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
  if (project.state === 'needs_setup') return <Wrench className="size-3.5 shrink-0 text-tone-attention-foreground" />
  if (project.state === 'failed') return <CircleAlert className="size-3.5 shrink-0 text-tone-error-foreground" />
  if (project.state === 'served_elsewhere') return <TriangleAlert className="size-3.5 shrink-0 text-muted-foreground" />
  if (waiting > 0) return <Badge variant="attention">{waiting}</Badge>
  return null
}

function SidebarButton({
  current,
  onClick,
  className,
  anchorId,
  children,
}: {
  current: boolean
  onClick: () => void
  className?: string
  anchorId?: string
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
      {...(anchorId === undefined ? {} : anchor(anchorId))}
    >
      {children}
    </button>
  )
}

/** A centred dialog. Drawn inside the window so it stays in the prototype's frame. */
export function Dialog({
  title,
  children,
  footer,
  anchorId,
  className,
}: {
  title: ReactNode
  children: ReactNode
  footer: ReactNode
  anchorId?: string
  className?: string
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      data-slot="dialog-content"
      className={cn('flex w-full max-w-md flex-col gap-4 rounded-xl border bg-background p-6 shadow-xl', className)}
      {...(anchorId === undefined ? {} : anchor(anchorId))}
    >
      <h2 className="text-lg leading-none font-semibold">{title}</h2>
      <div className="flex flex-col gap-3 text-sm text-muted-foreground">{children}</div>
      <div className="flex justify-end gap-2">{footer}</div>
    </div>
  )
}

/**
 * Stand-in for the page `vinta-ai-maestro ui` serves: its own top bar, then whatever route is
 * open. The app loads the real page here. The one thing that differs from the browser is the
 * wordmark: the sidebar carries it, so the page leaves it out when the app is its host.
 */
export function MaestroPage({ section = 'runs', children }: { section?: 'authoring' | 'runs' | 'plans'; children: ReactNode }) {
  const links: readonly { id: string; label: string }[] = [
    { id: 'authoring', label: 'New feature' },
    { id: 'runs', label: 'Runs' },
    { id: 'plans', label: 'Plans' },
    { id: 'editor', label: 'Editor' },
    { id: 'logs', label: 'Logs' },
    { id: 'settings', label: 'Settings' },
  ]
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-slot="maestro-page" {...anchor('maestro-page')}>
      <div className="flex h-12 shrink-0 items-center gap-4 border-b px-5">
        <span className="-ml-2.5 flex items-center gap-1">
          {links.map((link) => (
            <span
              key={link.id}
              className={cn('rounded-md px-2.5 py-1.5 text-sm text-muted-foreground', link.id === section && 'font-medium text-foreground')}
            >
              {link.label}
            </span>
          ))}
        </span>
        <span className="ml-auto flex items-center gap-3 text-muted-foreground" {...anchor('page-inbox')}>
          <Bell className="size-4" />
          <Moon className="size-4" />
        </span>
      </div>
      <div className="flex flex-1 flex-col gap-5 px-5 py-6">{children}</div>
    </div>
  )
}
