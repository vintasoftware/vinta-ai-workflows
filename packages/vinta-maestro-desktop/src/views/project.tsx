/** One project in the shell: its page when maestro is up, and what the shell says when it isn't. */
import { CircleAlert, Ellipsis, ExternalLink, Info, LoaderCircle, Play, PowerOff, Terminal, Wrench } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor, Hotspot, useScreenNavigation } from 'vinta-prototype-lab'
import { PageHeader, PageHeaderActions, PageHeaderHeading, PageHeaderMeta, PageHeaderTitle } from 'vinta-design-system/layout'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from 'vinta-design-system/ui/empty'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'vinta-design-system/ui/table'

import { type Platform, useDevice } from '../device.ts'
import { AppWindow, type AppWindowProps, Dialog, MaestroPage, WindowTitle } from '../kit/shell.tsx'
import { CheckList, Command, Mono, Page, Row, Section } from '../kit/ui.tsx'
import { type Check, NEW_PROJECT, PROJECTS, type Project, type ProjectState, RUNS, type RunRow, UNPREPARED_PROJECT } from '../model.ts'

export type ProjectVariant =
  | 'default'
  | 'at-route'
  | 'billing-api'
  | 'docs-site'
  | 'starting'
  | 'added'
  | 'failed'
  | 'stopped'
  | 'closed'
  | 'closed-now'
  | 'needs-setup'
  | 'set-up'
  | 'served-elsewhere'
  | 'menu'
  | 'wsl'
  | 'remote'
  | 'close'
  | 'remove'

interface Scene {
  id: string
  state: ProjectState
  /** What the main area shows when the state is `ready`. */
  page?: 'runs' | 'no-runs' | 'node'
  platform?: Platform
}

const SCENES: Record<ProjectVariant, Scene> = {
  default: { id: 'storefront', state: 'ready' },
  'at-route': { id: 'storefront', state: 'ready', page: 'node' },
  menu: { id: 'storefront', state: 'ready' },
  close: { id: 'storefront', state: 'ready' },
  'closed-now': { id: 'storefront', state: 'closed' },
  'billing-api': { id: 'billing-api', state: 'ready' },
  stopped: { id: 'billing-api', state: 'failed' },
  'docs-site': { id: 'docs-site', state: 'ready' },
  closed: { id: 'docs-site', state: 'closed' },
  remove: { id: 'docs-site', state: 'closed' },
  starting: { id: 'checkout-service', state: 'starting' },
  added: { id: 'checkout-service', state: 'ready', page: 'no-runs' },
  failed: { id: 'checkout-service', state: 'failed' },
  'needs-setup': { id: 'mobile-app', state: 'needs_setup' },
  'set-up': { id: 'mobile-app', state: 'ready', page: 'no-runs' },
  'served-elsewhere': { id: 'checkout-service', state: 'served_elsewhere' },
  wsl: { id: 'data-pipeline', state: 'ready', platform: 'windows' },
  remote: { id: 'ml-training', state: 'ready' },
}

function registered(id: string): Project {
  const project = PROJECTS.find((entry) => entry.id === id)
  if (project === undefined) throw new Error(`no project ${id}`)
  return project
}

/** The project a scene is about, in the state the scene puts it in, and how the window shows that. */
function sceneFor(variant: ProjectVariant): { project: Project; frame: Pick<AppWindowProps, 'added' | 'overrides' | 'platform'> } {
  const scene = SCENES[variant]
  const fresh = [NEW_PROJECT, UNPREPARED_PROJECT].find((entry) => entry.id === scene.id)
  if (fresh !== undefined) {
    const project = { ...fresh, state: scene.state }
    return { project, frame: { added: project } }
  }
  const base = registered(scene.id)
  const project = { ...base, state: scene.state, lastOpened: scene.state === 'closed' ? base.lastOpened : 'now' }
  return { project, frame: { overrides: { [project.id]: { state: scene.state } }, platform: scene.platform } }
}

export function revealLabel(platform: Platform): string {
  return platform === 'macos' ? 'Reveal in Finder' : platform === 'windows' ? 'Show in Explorer' : 'Show in Files'
}

function where(project: Project): string {
  return project.kind === 'wsl' ? `${project.distro}: ${project.path}` : project.path
}

const RUN_BADGE: Record<RunRow['state'], ReactNode> = {
  running: <Badge variant="active">Running</Badge>,
  waiting: <Badge variant="attention">Waiting on you</Badge>,
  done: <Badge variant="ok">Done</Badge>,
  failed: <Badge variant="error">Failed</Badge>,
}

function RunsView({ empty }: { empty: boolean }) {
  return (
    <>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>Runs</PageHeaderTitle>
          <PageHeaderMeta>{empty ? 'No runs yet' : `${RUNS.length} runs`}</PageHeaderMeta>
        </PageHeaderHeading>
        <PageHeaderActions>
          <Button size="sm">
            <Play />
            Start a run
          </Button>
        </PageHeaderActions>
      </PageHeader>
      {empty ? (
        <Card className="shadow-none">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No runs yet</EmptyTitle>
              <EmptyDescription>Start with New feature to write a spec and a plan, then run the plan.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="overflow-hidden py-0 shadow-none">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Run</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Phases</TableHead>
                <TableHead className="pr-4">Started</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {RUNS.map((run) => (
                <TableRow key={run.id}>
                  <TableCell className="pl-4 font-mono text-[13px]">{run.id}</TableCell>
                  <TableCell>{run.plan}</TableCell>
                  <TableCell>{RUN_BADGE[run.state]}</TableCell>
                  <TableCell className="text-muted-foreground">{run.phases}</TableCell>
                  <TableCell className="pr-4 text-muted-foreground">{run.started}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  )
}

function NodeView() {
  return (
    <>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>p3</PageHeaderTitle>
          <PageHeaderMeta>
            <span className="font-mono text-[13px]">r-1203-a1</span>
            <Badge variant="attention">Waiting on you</Badge>
          </PageHeaderMeta>
        </PageHeaderHeading>
      </PageHeader>
      <Card className="border-dashed px-6 py-10 text-center text-sm text-muted-foreground shadow-none" {...anchor('opened-route')}>
        The agent's question and its answer form, as maestro's page shows them today at{' '}
        <span className="font-mono text-[13px]">#/runs/r-1203-a1/nodes/p3</span>.
      </Card>
    </>
  )
}

/** A message in the middle of the main area, for a project with no page to show. */
function Stage({ children }: { children: ReactNode }) {
  return <div className="m-auto flex w-full max-w-xl flex-col gap-5 px-8 py-10">{children}</div>
}

function ProjectMenu({ project, platform }: { project: Project; platform: Platform }) {
  const { goToScreen } = useScreenNavigation()
  const item = 'flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50'
  return (
    <div className="absolute top-1 right-2 z-40 flex w-60 flex-col gap-0.5 rounded-lg border bg-popover p-1.5 text-popover-foreground shadow-lg" role="menu" data-app-chrome {...anchor('project-menu')}>
      <button type="button" role="menuitem" className={item} onClick={() => goToScreen('project')} {...anchor('open-in-browser')}>
        Open in browser
      </button>
      {project.kind !== 'remote' && (
        <button type="button" role="menuitem" className={item} onClick={() => goToScreen('project')}>
          {revealLabel(platform)}
        </button>
      )}
      <button type="button" role="menuitem" className={item} onClick={() => goToScreen('project-details')}>
        Project details
      </button>
      <button type="button" role="menuitem" className={item} onClick={() => goToScreen('project', { variant: 'starting' })}>
        Restart Maestro for this project
      </button>
      <div className="my-1 border-t" />
      <button type="button" role="menuitem" className={item} onClick={() => goToScreen('close-project')}>
        Close project
      </button>
      <button type="button" role="menuitem" className={`${item} text-destructive hover:text-destructive`} onClick={() => goToScreen('remove-project')}>
        Remove from Maestro…
      </button>
    </div>
  )
}

export function ProjectScreen({ variant = 'default' }: { variant?: ProjectVariant }) {
  const device = useDevice()
  const { goToScreen, back } = useScreenNavigation()
  const { project, frame } = sceneFor(variant)
  const platform = frame.platform ?? device.platform
  const scene = SCENES[variant]
  const detailsVariant = project.kind === 'wsl' ? 'wsl' : project.id === 'billing-api' ? 'problems' : undefined

  const actions = (
    <>
      {project.state === 'ready' && (
        <Button variant="ghost" size="icon-sm" aria-label="Open in browser" {...anchor('title-open-in-browser')}>
          <ExternalLink />
        </Button>
      )}
      <Button variant="ghost" size="icon-sm" aria-label="Project details" onClick={() => goToScreen('project-details', { variant: detailsVariant })}>
        <Info />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="More" onClick={() => goToScreen('project', { variant: 'menu' })} {...anchor('project-more')}>
        <Ellipsis />
      </Button>
    </>
  )

  const dialog =
    variant === 'close' ? (
      <Dialog
        title={`Close ${project.name}?`}
        anchorId="close-dialog"
        footer={
          <>
            <Button variant="ghost" onClick={back}>
              Cancel
            </Button>
            <Button onClick={() => goToScreen('project', { variant: 'closed-now' })}>Close project</Button>
          </>
        }
      >
        <p>
          <strong className="font-medium text-foreground">1 run keeps going.</strong> While the project is closed, Maestro doesn't watch it. The
          run tells you through the OS when it needs you, the way it does from a terminal.
        </p>
        <p>
          <strong className="font-medium text-foreground">1 session is in the middle of a turn.</strong> Closing interrupts it. You can resume
          it when you open the project again.
        </p>
      </Dialog>
    ) : variant === 'remove' ? (
      <Dialog
        title={`Remove ${project.name} from Maestro?`}
        anchorId="remove-dialog"
        footer={
          <>
            <Button variant="ghost" onClick={back}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => goToScreen('home', { variant: 'project-removed' })}>
              Remove
            </Button>
          </>
        }
      >
        <p>
          It leaves your list. <strong className="font-medium text-foreground">Nothing on disk is deleted</strong>: the repository, its runs and
          their history stay where they are, and adding the folder again brings them back.
        </p>
        <p>1 run is still going there. It keeps going.</p>
      </Dialog>
    ) : undefined

  let body: ReactNode
  switch (project.state) {
    case 'ready':
      body = (
        <MaestroPage>
          {scene.page === 'node' ? <NodeView /> : <RunsView empty={scene.page === 'no-runs' || project.id === 'ml-training' || project.id === 'docs-site'} />}
        </MaestroPage>
      )
      break
    case 'starting':
      body = (
        <Stage>
          <div className="flex items-center gap-3">
            <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
            <h1 className="text-xl font-semibold tracking-tight">Starting Maestro for {project.name}</h1>
          </div>
          <div className="relative">
            <CheckList
              anchorId="start-steps"
              checks={[
                { id: 'env', label: "Read your shell's environment in this folder", status: 'ok' },
                { id: 'spawn', label: `Started maestro in ${project.path}`, status: 'ok' },
                { id: 'handshake', label: 'Waiting for it to answer', status: 'running' },
              ]}
            />
            <Hotspot to="project" variant="added" label="Maestro answers" />
          </div>
        </Stage>
      )
      break
    case 'failed':
      body =
        variant === 'stopped' ? (
          <Stage>
            <Alert variant="destructive" {...anchor('stopped-alert')}>
              <CircleAlert />
              <AlertTitle>Maestro for {project.name} stopped</AlertTitle>
              <AlertDescription>
                It stopped unexpectedly a minute ago. Its {project.liveRuns} runs are separate processes and keep going. What they need from you
                isn't listed here until Maestro is back; until then each run notifies you by itself.
              </AlertDescription>
            </Alert>
            <div className="flex gap-2">
              <Button onClick={() => goToScreen('project', { variant: 'billing-api' })}>Restart</Button>
              <Button variant="outline">Show its log</Button>
            </div>
          </Stage>
        ) : (
          <Stage>
            <Alert variant="destructive" {...anchor('failed-alert')}>
              <CircleAlert />
              <AlertTitle>Maestro couldn't start for {project.name}</AlertTitle>
              <AlertDescription>
                <p>It exited right after starting. The last thing it said:</p>
                <Command>.vinta-ai-workflows.yaml: commands.test is required</Command>
              </AlertDescription>
            </Alert>
            <div className="flex gap-2">
              <Button onClick={() => goToScreen('project', { variant: 'starting' })}>Try again</Button>
              <Button variant="outline">Show its log</Button>
              <Button variant="ghost" onClick={() => goToScreen('project-details', { variant: 'problems' })}>
                Project details
              </Button>
            </div>
          </Stage>
        )
      break
    case 'closed':
      body = (
        <Stage>
          <Empty className="p-0 md:p-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PowerOff />
              </EmptyMedia>
              <EmptyTitle>{project.name} is closed</EmptyTitle>
              <EmptyDescription>Open it to see its runs and sessions, and to have Maestro watch them.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => goToScreen('project', { variant: project.id === 'docs-site' ? 'docs-site' : undefined })} {...anchor('open-closed-project')}>
                Open project
              </Button>
            </EmptyContent>
          </Empty>
          {project.liveRuns > 0 && (
            <Alert {...anchor('unwatched-runs')}>
              <AlertTitle>
                {project.liveRuns} {project.liveRuns === 1 ? 'run is' : 'runs are'} still going
              </AlertTitle>
              <AlertDescription>
                Maestro Desktop doesn't watch a closed project, so nothing from it shows under Waiting on you. The run notifies you through the
                OS by itself.
              </AlertDescription>
            </Alert>
          )}
        </Stage>
      )
      break
    case 'needs_setup':
      body = (
        <Stage>
          <div className="flex flex-col gap-2">
            <Wrench className="size-6 text-tone-attention-foreground" />
            <h1 className="text-xl font-semibold tracking-tight">{project.name} isn't set up for Maestro yet</h1>
            <p className="text-sm text-muted-foreground">
              It has no <Mono>.vinta-ai-workflows.yaml</Mono> and no skills, so there is nothing for Maestro to run here. Setting it up writes
              them after asking you a few questions about the project.
            </p>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => goToScreen('setup')}>Set up this project</Button>
            <Button variant="outline" onClick={() => goToScreen('check-project', { variant: 'not-set-up' })}>
              Check again
            </Button>
          </div>
        </Stage>
      )
      break
    case 'served_elsewhere':
      body = (
        <Stage>
          <div className="flex flex-col gap-2">
            <Terminal className="size-6 text-muted-foreground" />
            <h1 className="text-xl font-semibold tracking-tight">{project.name} is open in a terminal</h1>
            <p className="text-sm text-muted-foreground">
              A maestro started from a terminal is serving it (pid 48213, since 09:14). A project has one at a time, so Maestro Desktop isn't
              showing this one or watching it. Use the address that terminal printed, or move the project here.
            </p>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => goToScreen('project', { variant: 'starting' })}>Stop it and open here</Button>
            <Button variant="outline" onClick={() => goToScreen('check-project', { variant: 'checking' })}>
              Check again
            </Button>
          </div>
        </Stage>
      )
      break
  }

  return (
    <AppWindow
      current={project.id}
      {...frame}
      title={
        <>
          <WindowTitle name={project.name} detail={where(project)} />
          {project.kind === 'wsl' && <Badge variant="outline">WSL</Badge>}
          {project.kind === 'remote' && <Badge variant="outline">SSH</Badge>}
        </>
      }
      actions={actions}
      dialog={dialog}
    >
      {variant === 'menu' && <ProjectMenu project={project} platform={platform} />}
      {body}
    </AppWindow>
  )
}

export type DetailsVariant = 'default' | 'problems' | 'wsl'

const HEALTHY: readonly Check[] = [
  { id: 'config', label: '.vinta-ai-workflows.yaml is there and valid', status: 'ok' },
  { id: 'skills', label: 'Its skills are installed', status: 'ok', detail: 'ai-tools/skills, linked for Claude Code and Codex' },
  { id: 'version', label: 'Its skills match this Maestro', status: 'ok', detail: 'Written by vinta-ai-workflows 0.12; this is 0.12.0' },
  { id: 'harness', label: 'Its agents can start', status: 'ok', detail: 'claude and codex found and signed in' },
]

const PROBLEMS: readonly Check[] = HEALTHY.map((check) =>
  check.id === 'version'
    ? { ...check, status: 'warn', label: 'Its skills are one release behind', detail: 'Written by vinta-ai-workflows 0.11. They work; updating brings the fixes since.' }
    : check.id === 'harness'
      ? { ...check, status: 'fail', label: "Reviews can't start", detail: "codex isn't signed in. This project's workflow reviews each phase with it." }
      : check,
)

export function ProjectDetailsScreen({ variant = 'default' }: { variant?: DetailsVariant }) {
  const device = useDevice()
  const { goToScreen } = useScreenNavigation()
  const id = variant === 'wsl' ? 'data-pipeline' : variant === 'problems' ? 'billing-api' : 'storefront'
  const project = registered(id)
  const platform = variant === 'wsl' ? 'windows' : device.platform
  const back = () => goToScreen('project', { variant: variant === 'wsl' ? 'wsl' : variant === 'problems' ? 'billing-api' : undefined })
  return (
    <AppWindow
      current={project.id}
      platform={variant === 'wsl' ? 'windows' : undefined}
      title={
        <>
          <WindowTitle name={project.name} detail="Project details" />
        </>
      }
      actions={
        <Button variant="ghost" size="sm" onClick={back}>
          Back to the project
        </Button>
      }
    >
      <Page
        title={project.name}
        lead={<span className="font-mono text-[13px]">{where(project)}</span>}
        actions={
          <Button variant="outline" size="sm" onClick={() => goToScreen('check-project', { variant: 'checking' })}>
            Check again
          </Button>
        }
      >
        {variant === 'problems' && (
          <Alert {...anchor('details-problems')}>
            <CircleAlert />
            <AlertTitle>Two things need a look</AlertTitle>
            <AlertDescription>The project is open and its runs work up to the review step.</AlertDescription>
          </Alert>
        )}

        <Section title="Maestro for this project" anchorId="details-maestro">
          <Row title="Running" detail="Since 09:02 today, version 0.12.0">
            <Button variant="outline" size="sm" onClick={() => goToScreen('project', { variant: 'starting' })}>
              Restart
            </Button>
          </Row>
          <Row title="Open in browser" detail="Opens this project's page in your browser, through a link that works once." anchorId="details-open-in-browser">
            <Button variant="outline" size="sm">
              Open
            </Button>
          </Row>
          {variant !== 'wsl' && (
            <Row title="Folder" detail={<span className="font-mono text-[13px]">{project.path}</span>}>
              <Button variant="outline" size="sm">
                {revealLabel(platform)}
              </Button>
            </Row>
          )}
        </Section>

        {variant === 'wsl' && (
          <Section title="WSL" anchorId="details-wsl">
            <Row title="Distro" detail="Ubuntu-24.04, NAT networking" />
            <Row title="Maestro's runtime in the distro" detail={<span className="font-mono text-[13px]">~/.local/share/vinta-ai-maestro/0.12.0</span>} />
            <Row
              title="This distro shuts down when nothing uses it"
              detail="A run stops with the distro, and picks up where it was when the project is opened again. Maestro keeps the distro awake while a run is live."
              anchorId="wsl-idle"
            >
              <Badge variant="attention">Worth knowing</Badge>
            </Row>
          </Section>
        )}

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">Project check</h2>
          <CheckList checks={variant === 'problems' ? PROBLEMS : HEALTHY} anchorId="details-check" />
          <p className="text-xs text-muted-foreground">
            Checked when the project was opened. Tools are found through your login shell ({variant === 'wsl' ? "the distro's" : <Mono>/bin/zsh</Mono>}), read in
            this folder so its direnv or mise settings apply.
          </p>
        </section>

        <Section title="Notifications" anchorId="details-notifications">
          <Row title="Notify me about this project">
            <Checkbox defaultChecked aria-label="Notify me about this project" />
          </Row>
          <Row title="What a notification says" detail="Use the shorter form when this project's run and phase names say more than a lock screen should.">
            <NativeSelect defaultValue="app" aria-label="What a notification says" size="sm">
              <NativeSelectOption value="app">Same as the app: kind and ids</NativeSelectOption>
              <NativeSelectOption value="minimal">Kind and a count only</NativeSelectOption>
            </NativeSelect>
          </Row>
        </Section>

        <Section title="Leave" anchorId="details-leave">
          <Row title="Close project" detail="Stops Maestro for it. Its runs keep going.">
            <Button variant="outline" size="sm" onClick={() => goToScreen('close-project')}>
              Close
            </Button>
          </Row>
          <Row title="Remove from Maestro" detail="Takes it off your list. Nothing on disk is deleted.">
            <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => goToScreen('remove-project')}>
              Remove…
            </Button>
          </Row>
        </Section>
      </Page>
    </AppWindow>
  )
}
