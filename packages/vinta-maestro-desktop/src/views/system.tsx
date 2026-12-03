/** What the app shows outside its window: OS notifications and the tray menu. */
import { BellOff, ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor, ScreenLink, useScreenNavigation } from 'vinta-prototype-lab'
import { cn } from 'vinta-design-system/lib/utils'
import { Badge } from 'vinta-design-system/ui/badge'

import { type Platform, useDevice } from '../device.ts'
import { projectLine } from '../kit/shell.tsx'
import { ToneDot } from '../kit/ui.tsx'
import { ATTENTION_TEXT, attentionOn, projectsOn } from '../model.ts'

function AppIcon({ className }: { className?: string }) {
  return (
    <span className={cn('grid shrink-0 place-items-center rounded-md bg-primary font-semibold text-primary-foreground', className)} aria-hidden>
      M
    </span>
  )
}

/** One OS notification, as the system draws it: the app's name, a title and one line. */
export function NotificationBanner({ title, body, time = 'now' }: { title: string; body: string; time?: string }) {
  return (
    <div className="flex w-full max-w-sm items-start gap-3 rounded-2xl border bg-popover/95 p-3 text-left text-popover-foreground shadow-lg" data-slot="notification">
      <AppIcon className="size-9 text-base" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-sm font-semibold">{title}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{time}</span>
        </div>
        <span className="text-sm text-muted-foreground">{body}</span>
      </div>
    </div>
  )
}

/** The desktop behind the app: a bar where the platform keeps its tray, and room for what hangs off it. */
function Desktop({ children, tray, platform }: { children: ReactNode; tray?: ReactNode; platform: Platform }) {
  const device = useDevice()
  const dark = device.appearance === 'dark'
  const bar = (
    <div className="flex h-8 shrink-0 items-center justify-end gap-4 border-b bg-background/80 px-4 text-xs text-muted-foreground">
      {tray}
      <span>Thu 3 Dec</span>
      <span>10:42</span>
    </div>
  )
  return (
    <div
      className={cn('relative flex h-full min-h-[820px] w-full flex-col bg-muted font-sans text-foreground antialiased', dark && 'dark')}
      style={{ colorScheme: dark ? 'dark' : 'light' }}
      data-app-chrome
    >
      {platform !== 'windows' && bar}
      <div className={cn('flex min-h-0 flex-1 flex-col px-4 py-3', platform === 'windows' ? 'justify-end' : 'justify-start')}>{children}</div>
      {platform === 'windows' && <div className="border-t [&>div]:border-b-0">{bar}</div>}
    </div>
  )
}

export type NotificationVariant = 'default' | 'minimal'

export function NotificationsScreen({ variant = 'default' }: { variant?: NotificationVariant }) {
  const device = useDevice()
  const items = attentionOn(device.platform)
  return (
    <Desktop platform={device.platform}>
      <div className="ml-auto flex w-full max-w-sm flex-col gap-2" {...anchor('notifications')}>
        {variant === 'minimal' ? (
          <ScreenLink to="home">
            <NotificationBanner title="AI Maestro" body={`Something is waiting for you (${items.length} open)`} />
          </ScreenLink>
        ) : (
          items.slice(0, 3).map((item, index) => (
            <ScreenLink key={item.id} to="project" variant="at-route">
              <NotificationBanner title={item.project} body={`${ATTENTION_TEXT[item.kind]} · ${item.ref}`} time={index === 0 ? 'now' : `${item.age} ago`} />
            </ScreenLink>
          ))
        )}
      </div>
    </Desktop>
  )
}

export type TrayVariant = 'default' | 'nothing-waiting' | 'paused'

export function TrayScreen({ variant = 'default' }: { variant?: TrayVariant }) {
  const device = useDevice()
  const { goToScreen } = useScreenNavigation()
  const projects = projectsOn(device.platform)
  const open = new Set(projects.filter((project) => project.state === 'ready').map((project) => project.id))
  const items = variant === 'nothing-waiting' ? [] : attentionOn(device.platform).filter((item) => open.has(item.project))
  const item = 'flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50'
  return (
    <Desktop
      platform={device.platform}
      tray={
        <span className="relative grid size-6 place-items-center rounded bg-accent" {...anchor('tray-icon')}>
          <AppIcon className="size-4 rounded text-[10px]" />
          {items.length > 0 && variant !== 'paused' && <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-tone-attention" />}
        </span>
      }
    >
      <div className="ml-auto flex w-80 flex-col gap-1 rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl" role="menu" {...anchor('tray-menu')}>
        {variant === 'paused' && (
          <div className="flex items-center gap-2 rounded-md bg-muted px-2.5 py-2 text-sm">
            <BellOff className="size-4 text-muted-foreground" />
            <span className="flex-1">Notifications paused until 11:42</span>
            <button type="button" className="font-medium text-primary underline-offset-4 hover:underline" onClick={() => goToScreen('tray')}>
              Resume
            </button>
          </div>
        )}
        <div className="flex items-center justify-between px-2.5 pt-1.5 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          <span>Waiting on you</span>
          {items.length > 0 && <Badge variant="attention">{items.length}</Badge>}
        </div>
        {items.length === 0 ? (
          <p className="px-2.5 pb-1.5 text-sm text-muted-foreground">Nothing is waiting on you.</p>
        ) : (
          items.map((entry) => (
            <button key={entry.id} type="button" role="menuitem" className={item} onClick={() => goToScreen('project', { variant: 'at-route' })}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{ATTENTION_TEXT[entry.kind]}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {entry.project} · {entry.ref}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{entry.age}</span>
            </button>
          ))
        )}
        <div className="my-1 border-t" />
        <div className="px-2.5 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">Projects</div>
        {projects.map((project) => (
          <button
            key={project.id}
            type="button"
            role="menuitem"
            className={item}
            onClick={() => goToScreen('project', { variant: project.state === 'closed' ? 'closed' : project.kind === 'wsl' ? 'wsl' : project.kind === 'remote' ? 'remote' : project.id === 'billing-api' ? 'billing-api' : undefined })}
          >
            <ToneDot tone={project.state === 'ready' ? 'ok' : 'idle'} />
            <span className="flex-1 truncate">{project.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{projectLine(project)}</span>
          </button>
        ))}
        <div className="my-1 border-t" />
        <button type="button" role="menuitem" className={item} onClick={() => goToScreen('home')}>
          Open AI Maestro
        </button>
        {variant !== 'paused' && (
          <button type="button" role="menuitem" className={item} onClick={() => goToScreen('tray', { variant: 'paused' })} {...anchor('pause-notifications')}>
            <span className="flex-1">Pause notifications for an hour</span>
            <ChevronRight className="size-3.5 text-muted-foreground" />
          </button>
        )}
        <button type="button" role="menuitem" className={item} onClick={() => goToScreen('quit')} {...anchor('tray-quit')}>
          Quit AI Maestro
        </button>
      </div>
    </Desktop>
  )
}
