/** Home: what is waiting on a person across every open project, then the projects themselves. */
import { ChevronRight, CircleCheck, FolderPlus, Hand, MessageCircleQuestion, ShieldAlert } from 'lucide-react'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from 'vinta-design-system/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'vinta-design-system/ui/table'

import { Page } from '../App.tsx'
import type { ProjectView, ProjectWaiting } from '../bridge.ts'
import { age, itemRef, itemTitle, lastOpened, STATE } from '../text.ts'

const KIND_ICON: Record<string, typeof Hand> = {
  question: MessageCircleQuestion,
  interview: MessageCircleQuestion,
  review: Hand,
  failed: ShieldAlert,
  stalled: ShieldAlert,
}

export function Home({
  projects,
  waiting,
  onAdd,
  onGo,
  onOpen,
  onSelect,
}: {
  projects: readonly ProjectView[]
  waiting: readonly ProjectWaiting[]
  onAdd: () => void
  onGo: (id: string, route?: string) => void
  onOpen: (id: string) => void
  onSelect: (id: string) => void
}) {
  if (projects.length === 0) {
    return (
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
            <Button onClick={onAdd}>Add project</Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  const rows = waiting.flatMap((project) => project.items.map((item) => ({ project, item }))).sort((a, b) => a.item.since - b.item.since)

  return (
    <Page
      title="Waiting on you"
      lead="Everything that has stopped for a person, across your open projects. Opening one takes you to it in its project."
    >
      {rows.length === 0 ? (
        <Card className="py-2 shadow-none">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CircleCheck />
              </EmptyMedia>
              <EmptyTitle>Nothing is waiting on you</EmptyTitle>
              <EmptyDescription>You'll hear when a run or a session in an open project needs you.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" aria-label="Waiting on you">
          {rows.map(({ project, item }) => {
            const Icon = KIND_ICON[item.kind] ?? Hand
            return (
              <button
                key={`${project.projectId}:${item.key}`}
                type="button"
                className="flex items-center gap-3 px-4 py-3 text-left outline-none hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                onClick={() => onGo(project.projectId, item.route)}
              >
                <Icon className="size-4 shrink-0 text-tone-attention-foreground" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium">{itemTitle(item)}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">{itemRef(item)}</span>
                </span>
                <Badge variant="outline" className="max-w-40" title={project.projectName}>
                  <span className="min-w-0 truncate">{project.projectName}</span>
                </Badge>
                <span className="w-14 shrink-0 text-right text-xs text-muted-foreground">{age(item.since)}</span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            )
          })}
        </Card>
      )}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium">Projects</h2>
          <Button variant="ghost" size="sm" onClick={onAdd}>
            <FolderPlus />
            Add project
          </Button>
        </div>
        <Card className="overflow-hidden py-0 shadow-none">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Project</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Waiting</TableHead>
                <TableHead>Last opened</TableHead>
                <TableHead className="pr-4" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {projects.map((project) => (
                <TableRow key={project.id}>
                  {/* `w-full max-w-0`: the cell takes the width the other columns leave, and its text truncates to it. */}
                  <TableCell className="w-full max-w-0 pl-4">
                    <button type="button" className="flex w-full min-w-0 flex-col text-left" title={project.path} onClick={() => onSelect(project.id)}>
                      <span className="truncate font-medium">{project.name}</span>
                      <span className="truncate font-mono text-xs text-muted-foreground">{project.path}</span>
                    </button>
                  </TableCell>
                  <TableCell>
                    <Badge variant={STATE[project.state].tone}>{STATE[project.state].label}</Badge>
                  </TableCell>
                  <TableCell>
                    {project.waiting > 0 ? <Badge variant="attention">{project.waiting}</Badge> : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{project.state === 'ready' ? 'Open now' : lastOpened(project.lastOpened)}</TableCell>
                  <TableCell className="pr-4 text-right">
                    {project.state === 'ready' ? (
                      <Button variant="outline" size="sm" onClick={() => onGo(project.id)}>
                        Go to
                      </Button>
                    ) : project.state === 'starting' ? null : (
                      <Button variant="outline" size="sm" onClick={() => (project.state === 'served_elsewhere' ? onSelect(project.id) : onOpen(project.id))}>
                        {project.state === 'failed' ? 'Restart' : project.state === 'served_elsewhere' ? 'Details' : 'Open'}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      </section>
    </Page>
  )
}
