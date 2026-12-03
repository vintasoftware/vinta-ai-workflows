/** Home: what is waiting on a person across every open project, then the projects themselves. */
import { ChevronRight, CircleCheck, FolderPlus, Hand, MessageCircleQuestion, ShieldAlert } from 'lucide-react'
import { anchor, useScreenNavigation } from 'vinta-prototype-lab'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from 'vinta-design-system/ui/empty'
import { Skeleton } from 'vinta-design-system/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'vinta-design-system/ui/table'

import { useDevice } from '../device.ts'
import { AppWindow, Dialog, useProjects, WindowTitle } from '../kit/shell.tsx'
import { Page } from '../kit/ui.tsx'
import { ATTENTION_TEXT, type AttentionItem, type AttentionKind, attentionOn, type Project } from '../model.ts'

export type HomeVariant = 'default' | 'empty' | 'loading' | 'project-unreachable' | 'project-removed' | 'no-projects' | 'quit'

const KIND_ICON: Record<AttentionKind, typeof Hand> = {
  question: MessageCircleQuestion,
  gate_failed: ShieldAlert,
  interview_round: MessageCircleQuestion,
  plan_review: Hand,
  architecture_review: Hand,
  prototype_feedback: Hand,
  session_stalled: ShieldAlert,
  run_failed: ShieldAlert,
}

function WaitingList({ items }: { items: readonly AttentionItem[] }) {
  const { goToScreen } = useScreenNavigation()
  return (
    <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" {...anchor('waiting-list')}>
      {items.map((item) => {
        const Icon = KIND_ICON[item.kind]
        return (
          <button
            key={item.id}
            type="button"
            className="flex items-center gap-3 px-4 py-3 text-left outline-none hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            onClick={() => goToScreen('project', { variant: 'at-route' })}
          >
            <Icon className="size-4 shrink-0 text-tone-attention-foreground" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium">{ATTENTION_TEXT[item.kind]}</span>
              <span className="truncate font-mono text-xs text-muted-foreground">{item.ref}</span>
            </span>
            <Badge variant="outline">{item.project}</Badge>
            <span className="w-14 shrink-0 text-right text-xs text-muted-foreground">{item.age}</span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        )
      })}
    </Card>
  )
}

function stateBadge(project: Project) {
  switch (project.state) {
    case 'ready':
      return <Badge variant="ok">Open</Badge>
    case 'starting':
      return <Badge variant="active">Starting</Badge>
    case 'closed':
      return <Badge variant="idle">Closed</Badge>
    case 'needs_setup':
      return <Badge variant="attention">Needs setup</Badge>
    case 'failed':
      return <Badge variant="error">Stopped</Badge>
    case 'served_elsewhere':
      return <Badge variant="wait">Open in a terminal</Badge>
  }
}

function live(project: Project): string {
  const parts: string[] = []
  if (project.liveRuns > 0) parts.push(`${project.liveRuns} ${project.liveRuns === 1 ? 'run' : 'runs'}`)
  if (project.liveSessions > 0) parts.push(`${project.liveSessions} ${project.liveSessions === 1 ? 'session' : 'sessions'}`)
  if (parts.length === 0) return 'Nothing'
  return project.state === 'closed' ? `${parts.join(', ')}, unwatched` : parts.join(', ')
}

function ProjectsTable({ projects, waiting }: { projects: readonly Project[]; waiting: Record<string, number> }) {
  const { goToScreen } = useScreenNavigation()
  const open = (project: Project) =>
    goToScreen('project', {
      variant:
        project.state === 'closed'
          ? 'closed'
          : project.state === 'failed'
            ? 'stopped'
            : project.kind === 'wsl'
              ? 'wsl'
              : project.kind === 'remote'
                ? 'remote'
                : project.id === 'billing-api'
                  ? 'billing-api'
                  : undefined,
    })
  return (
    <Card className="overflow-hidden py-0 shadow-none" {...anchor('projects-table')}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4">Project</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Live now</TableHead>
            <TableHead>Waiting</TableHead>
            <TableHead>Last opened</TableHead>
            <TableHead className="pr-4" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {projects.map((project) => (
            <TableRow key={project.id}>
              <TableCell className="pl-4">
                <div className="flex flex-col">
                  <span className="font-medium">{project.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {project.kind === 'wsl' ? `${project.distro}: ${project.path}` : project.path}
                  </span>
                </div>
              </TableCell>
              <TableCell>{stateBadge(project)}</TableCell>
              <TableCell className="text-muted-foreground">{live(project)}</TableCell>
              <TableCell>{(waiting[project.id] ?? 0) > 0 ? <Badge variant="attention">{waiting[project.id]}</Badge> : <span className="text-muted-foreground">—</span>}</TableCell>
              <TableCell className="text-muted-foreground">{project.lastOpened === 'now' ? 'Open now' : project.lastOpened}</TableCell>
              <TableCell className="pr-4 text-right">
                <Button variant="outline" size="sm" onClick={() => open(project)}>
                  {project.state === 'failed' ? 'Restart' : project.state === 'closed' ? 'Open' : 'Go to'}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}

export function HomeScreen({ variant = 'default' }: { variant?: HomeVariant }) {
  const device = useDevice()
  const { goToScreen, back } = useScreenNavigation()
  const overrides = variant === 'project-unreachable' ? { 'billing-api': { state: 'failed' as const } } : undefined
  const removed = variant === 'project-removed' ? ['docs-site'] : variant === 'no-projects' ? ['storefront', 'billing-api', 'docs-site', 'data-pipeline', 'ml-training'] : undefined
  const projects = useProjects({ overrides, removed })
  const open = new Set(projects.filter((project) => project.state === 'ready').map((project) => project.id))
  const items = variant === 'empty' ? [] : attentionOn(device.platform).filter((item) => open.has(item.project))
  const waiting: Record<string, number> = {}
  for (const item of items) waiting[item.project] = (waiting[item.project] ?? 0) + 1
  const running = projects.filter((project) => project.state === 'ready' && project.liveRuns > 0)
  const liveRuns = running.reduce((sum, project) => sum + project.liveRuns, 0)

  const quit = variant === 'quit' && (
    <Dialog
      title="Quit AI Maestro?"
      anchorId="quit-dialog"
      footer={
        <>
          <Button variant="ghost" onClick={back}>
            Cancel
          </Button>
          <Button variant="outline" onClick={() => goToScreen('tray')}>
            Keep in the {device.platform === 'macos' ? 'menu bar' : 'tray'}
          </Button>
          <Button onClick={() => goToScreen('notifications')}>Quit</Button>
        </>
      }
    >
      <p>
        <strong className="font-medium text-foreground">{liveRuns} runs keep going</strong> in {running.length} projects. While the app is closed, each run tells you
        through the OS when it needs you, the way it does from a terminal.
      </p>
      <p>
        <strong className="font-medium text-foreground">1 session is in the middle of a turn</strong> in storefront. Quitting interrupts it.
        You can resume it when you open the project again.
      </p>
    </Dialog>
  )

  return (
    <AppWindow
      current="home"
      title={<WindowTitle name="Waiting on you" />}
      overrides={overrides}
      removed={removed}
      loading={variant === 'loading'}
      dialog={quit || undefined}
      toast={
        variant === 'project-removed' ? (
          <>
            <span>docs-site was removed from Maestro. Nothing on disk changed.</span>
            <Button variant="ghost" size="sm" onClick={() => goToScreen('home')} {...anchor('undo-remove')}>
              Undo
            </Button>
          </>
        ) : undefined
      }
    >
      {variant === 'no-projects' ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderPlus />
              </EmptyMedia>
              <EmptyTitle>No projects yet</EmptyTitle>
              <EmptyDescription>Add a project's folder to run its features, plans and runs from here.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => goToScreen('add-project')}>Add project</Button>
            </EmptyContent>
          </Empty>
        </div>
      ) : (
        <Page
          title="Waiting on you"
          lead="Everything that has stopped for a person, across your open projects. Opening one takes you to it in its project."
          width="max-w-4xl"
        >
          {variant === 'project-unreachable' && (
            <Alert variant="destructive" {...anchor('unreachable-alert')}>
              <AlertTitle>billing-api's maestro stopped</AlertTitle>
              <AlertDescription>
                <p>What is waiting in billing-api isn't listed until it is back. Its 2 runs keep going and notify on their own.</p>
                <Button variant="outline" size="sm" className="mt-2 w-fit" onClick={() => goToScreen('project', { variant: 'stopped' })}>
                  See what happened
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {variant === 'loading' ? (
            <Card className="gap-0 divide-y py-0 shadow-none" aria-busy="true">
              {[0, 1, 2].map((row) => (
                <div key={row} className="flex items-center gap-3 px-4 py-3.5">
                  <Skeleton className="size-4 rounded-full" />
                  <div className="flex flex-1 flex-col gap-1.5">
                    <Skeleton className="h-3.5 w-56" />
                    <Skeleton className="h-3 w-40" />
                  </div>
                  <Skeleton className="h-5 w-20 rounded-full" />
                </div>
              ))}
            </Card>
          ) : items.length === 0 ? (
            <Card className="py-2 shadow-none">
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <CircleCheck />
                  </EmptyMedia>
                  <EmptyTitle>Nothing is waiting on you</EmptyTitle>
                  <EmptyDescription>
                    {liveRuns > 0 ? `${liveRuns} runs are going on their own. You'll hear when one needs you.` : 'No run is live in your open projects.'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </Card>
          ) : (
            <WaitingList items={items} />
          )}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium">Projects</h2>
              <Button variant="ghost" size="sm" onClick={() => goToScreen('add-project')}>
                <FolderPlus />
                Add project
              </Button>
            </div>
            <ProjectsTable projects={projects} waiting={variant === 'loading' ? {} : waiting} />
          </section>
        </Page>
      )}
    </AppWindow>
  )
}
