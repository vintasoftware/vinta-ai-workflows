/**
 * Setting up a project that has no config or skills yet.
 *
 * Today this is a terminal flow: `npx vinta-ai-workflows install`, then the bootstrap skill's
 * interview. Here the app runs the bundled CLI after showing what it writes, then hosts the
 * interview as a session in the project's page.
 */
import { CircleAlert, FilePlus2, Link2, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor, Hotspot, useScreenNavigation } from 'vinta-prototype-lab'
import { PageHeader, PageHeaderHeading, PageHeaderMeta, PageHeaderTitle } from 'vinta-design-system/layout'
import { cn } from 'vinta-design-system/lib/utils'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'

import { AppWindow, MaestroPage, WindowTitle } from '../kit/shell.tsx'
import { CheckList, Mono, Page, Row, Section } from '../kit/ui.tsx'
import { UNPREPARED_PROJECT } from '../model.ts'

export type SetupVariant = 'default' | 'plan' | 'installing' | 'session' | 'interview' | 'review' | 'done' | 'failed'

const STEPS = ['Agents', 'First files', 'Interview', 'Review'] as const

const STEP_OF: Record<SetupVariant, number> = {
  default: 0,
  plan: 1,
  installing: 1,
  session: 2,
  interview: 2,
  failed: 2,
  review: 3,
  done: 3,
}

function Steps({ at }: { at: number }) {
  return (
    <ol className="flex items-center gap-2 text-sm" aria-label="Setup steps" {...anchor('setup-steps')}>
      {STEPS.map((step, index) => (
        <li key={step} className="flex items-center gap-2" aria-current={index === at ? 'step' : undefined}>
          {index > 0 && <span className="h-px w-6 bg-border" />}
          <span
            className={cn(
              'grid size-5 place-items-center rounded-full text-xs font-medium',
              index < at ? 'bg-tone-ok-soft text-tone-ok-foreground' : index === at ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
            )}
          >
            {index + 1}
          </span>
          <span className={cn(index === at ? 'font-medium' : 'text-muted-foreground')}>{step}</span>
        </li>
      ))}
    </ol>
  )
}

function FileLine({ icon: Icon, path, note }: { icon: typeof FilePlus2; path: string; note?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-4 py-2.5 text-sm">
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{path}</span>
      {note !== undefined && <span className="shrink-0 text-muted-foreground">{note}</span>}
    </div>
  )
}

function Agent({ name, folder, checked = false }: { name: string; folder: string; checked?: boolean }) {
  return (
    <Row title={name} detail={<span className="font-mono text-[13px]">{folder}</span>}>
      <Checkbox defaultChecked={checked} aria-label={name} />
    </Row>
  )
}

export function SetupScreen({ variant = 'default' }: { variant?: SetupVariant }) {
  const { goToScreen } = useScreenNavigation()
  const project = { ...UNPREPARED_PROJECT, state: variant === 'done' ? ('ready' as const) : ('needs_setup' as const) }
  const name = project.name

  if (variant === 'interview') {
    return (
      <AppWindow current={project.id} added={project} title={<WindowTitle name={name} detail="Setting up" />}>
        <MaestroPage section="authoring">
          <PageHeader>
            <PageHeaderHeading>
              <PageHeaderTitle>Set up {name}</PageHeaderTitle>
              <PageHeaderMeta>
                <Badge variant="attention">Waiting on you</Badge>
                <span>Round 1</span>
              </PageHeaderMeta>
            </PageHeaderHeading>
          </PageHeader>
          <div className="relative">
            <Card className="border-dashed px-6 py-10 text-center text-sm text-muted-foreground shadow-none" {...anchor('setup-interview')}>
              The interview round, as maestro's page shows one for a spec today: one decision at a time, options with what each one means, the
              recommended one first.
            </Card>
            <Hotspot to="setup" variant="review" label="The interview finishes" />
          </div>
        </MaestroPage>
      </AppWindow>
    )
  }

  let title: string
  let lead: ReactNode
  let content: ReactNode
  let actions: ReactNode
  switch (variant) {
    case 'plan':
    case 'installing':
      title = 'What Maestro writes first'
      lead =
        "These are the setup skills: instructions the interviewing agent follows. They are copied into the project, and removed again when setup finishes. The project's own files come from the interview."
      content = (
        <div className="relative">
          <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" {...anchor('install-plan')}>
            <FileLine icon={FilePlus2} path=".claude/skills/vinta-bootstrap-ai-tools/" note="and 8 more setup skills" />
            <FileLine icon={FilePlus2} path=".agents/skills/vinta-bootstrap-ai-tools/" note="the same 9, for Codex" />
            <FileLine icon={Trash2} path=".claude/skills/vinta-*  .agents/skills/vinta-*" note="removed when setup finishes" />
          </Card>
          {variant === 'installing' && <Hotspot to="setup" variant="session" label="The files are written" />}
        </div>
      )
      actions =
        variant === 'installing' ? (
          <Button disabled>Writing…</Button>
        ) : (
          <>
            <Button onClick={() => goToScreen('setup', { variant: 'installing' })} {...anchor('confirm-install')}>
              Write these files
            </Button>
            <Button variant="ghost" onClick={() => goToScreen('setup')}>
              Back
            </Button>
          </>
        )
      break
    case 'session':
      title = 'Start the setup interview'
      lead =
        'An agent reads the repository, then asks you how the project works: its stack, the commands that test and lint it, how it branches and reviews. You answer here, the way you answer a spec interview.'
      content = (
        <>
          <Section
            title="What this session may write"
            anchorId="write-scope"
            note="Nothing else in the repository. Nothing is committed: you read the changes at the end and commit them yourself."
          >
            <FileLine icon={FilePlus2} path="AGENTS.md" />
            <FileLine icon={FilePlus2} path=".vinta-ai-workflows.yaml" />
            <FileLine icon={FilePlus2} path="ai-tools/" note="the project's skills and sub-agents" />
            <FileLine icon={Link2} path=".claude/skills  .agents/skills" note="links to ai-tools/skills" />
          </Section>
          <Section title="How it runs">
            <Row title="Agent">
              <NativeSelect defaultValue="claude" size="sm" aria-label="Agent">
                <NativeSelectOption value="claude">claude</NativeSelectOption>
                <NativeSelectOption value="codex">codex</NativeSelectOption>
              </NativeSelect>
            </Row>
            <Row title="Where" detail="In the project's folder, on the branch checked out there now." />
          </Section>
        </>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('setup', { variant: 'interview' })} {...anchor('start-setup-interview')}>
            Start the interview
          </Button>
          <Button variant="ghost" onClick={() => goToScreen('project', { variant: 'needs-setup' })}>
            Not now
          </Button>
        </>
      )
      break
    case 'failed':
      title = "Setup stopped before it finished"
      lead = 'What it wrote so far is still in the folder, uncommitted. You can pick the interview up where it stopped.'
      content = (
        <Alert variant="destructive" {...anchor('setup-failed')}>
          <CircleAlert />
          <AlertTitle>The agent's session ended during the interview</AlertTitle>
          <AlertDescription>
            <Mono>claude</Mono> exited after round 2. Your answers to rounds 1 and 2 are kept.
          </AlertDescription>
        </Alert>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('setup', { variant: 'interview' })}>Resume the interview</Button>
          <Button variant="outline" onClick={() => goToScreen('setup')}>
            Start over
          </Button>
        </>
      )
      break
    case 'review':
      title = 'Setup wrote these files'
      lead = 'Nothing is committed. Read the changes, then commit them yourself, on whatever branch you like.'
      content = (
        <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" {...anchor('setup-changes')}>
          <FileLine icon={FilePlus2} path="AGENTS.md" note="212 lines" />
          <FileLine icon={FilePlus2} path=".vinta-ai-workflows.yaml" note="64 lines" />
          <FileLine icon={FilePlus2} path="ai-tools/skills/" note="11 skills" />
          <FileLine icon={FilePlus2} path="ai-tools/agents/" note="3 sub-agents" />
          <FileLine icon={Link2} path=".claude/skills  .agents/skills" note="links" />
          <FileLine icon={Trash2} path="the 9 setup skills" note="removed" />
        </Card>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('setup', { variant: 'done' })}>Check the project</Button>
          <Button variant="outline">See the changes</Button>
        </>
      )
      break
    case 'done':
      title = `${name} is ready`
      lead = 'The changes are still uncommitted in its folder.'
      content = (
        <CheckList
          checks={[
            { id: 'config', label: '.vinta-ai-workflows.yaml is there and valid', status: 'ok' },
            { id: 'skills', label: 'Its skills are installed', status: 'ok', detail: 'ai-tools/skills, linked for Claude Code and Codex' },
            { id: 'version', label: 'Its skills match this Maestro', status: 'ok' },
            { id: 'harness', label: 'Its agents can start', status: 'ok', detail: 'claude and codex found and signed in' },
          ]}
        />
      )
      actions = <Button onClick={() => goToScreen('project', { variant: 'set-up' })}>Open project</Button>
      break
    default:
      title = `Set up ${name}`
      lead =
        "Setup gives the project what agents need to work in it: an AGENTS.md, a config, and skills written for this project. Maestro copies in the setup skills, then an agent interviews you and writes the rest."
      content = (
        <Section title="Which coding agents work in this project?" note="The project's skills are linked into each one's folder, so every agent reads the same ones." anchorId="setup-agents">
          <Agent name="Claude Code" folder=".claude/skills" checked />
          <Agent name="Codex" folder=".agents/skills" checked />
          <Agent name="Cursor" folder=".cursor/skills" />
          <Agent name="GitHub Copilot" folder=".github/skills" />
        </Section>
      )
      actions = (
        <>
          <Button onClick={() => goToScreen('setup', { variant: 'plan' })}>Show what will be written</Button>
          <Button variant="ghost" onClick={() => goToScreen('project', { variant: 'needs-setup' })}>
            Cancel
          </Button>
        </>
      )
  }

  return (
    <AppWindow current={project.id} added={project} title={<WindowTitle name={name} detail="Setting up" />}>
      <Page title={title} lead={lead}>
        <Steps at={STEP_OF[variant]} />
        {content}
        <div className="flex flex-wrap gap-2">{actions}</div>
      </Page>
    </AppWindow>
  )
}
