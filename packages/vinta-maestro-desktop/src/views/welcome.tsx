/** First launch: what the app is, whether it can find the person's tools, and the notification ask. */
import { BellRing, FolderPlus } from 'lucide-react'
import { anchor, Hotspot, useScreenNavigation } from 'vinta-prototype-lab'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'

import { AppWindow, WindowTitle } from '../kit/shell.tsx'
import { CheckList, Mono } from '../kit/ui.tsx'
import type { Check, CheckStatus } from '../model.ts'
import { NotificationBanner } from './system.tsx'

export type WelcomeVariant = 'default' | 'env-resolving' | 'env-failed' | 'notifications'

function tools(variant: WelcomeVariant): Check[] {
  const status = (found: CheckStatus): CheckStatus => (variant === 'env-resolving' ? 'running' : found)
  const missing = variant === 'env-failed'
  return [
    { id: 'git', label: 'git', status: status('ok'), detail: variant === 'env-resolving' ? undefined : '/usr/bin/git' },
    {
      id: 'claude',
      label: 'claude',
      status: status(missing ? 'fail' : 'ok'),
      detail: variant === 'env-resolving' ? undefined : missing ? 'Not on the default PATH' : '~/.local/bin/claude, signed in',
    },
    {
      id: 'codex',
      label: 'codex',
      status: status(missing ? 'fail' : 'ok'),
      detail: variant === 'env-resolving' ? undefined : missing ? 'Not on the default PATH' : '~/.local/share/mise/shims/codex, signed in',
    },
    {
      id: 'opencode',
      label: 'opencode',
      status: status('warn'),
      detail: variant === 'env-resolving' ? undefined : 'Not found. Only projects whose workflow uses it need it.',
    },
    { id: 'gh', label: 'gh', status: status(missing ? 'warn' : 'ok'), detail: variant === 'env-resolving' ? undefined : missing ? 'Not found. Needed to open pull requests.' : '/opt/homebrew/bin/gh, signed in' },
  ]
}

export function WelcomeScreen({ variant = 'default' }: { variant?: WelcomeVariant }) {
  const { goToScreen } = useScreenNavigation()
  if (variant === 'notifications') {
    return (
      <AppWindow current={null} sidebar={false} title={<WindowTitle name="AI Maestro" />}>
        <div className="m-auto flex w-full max-w-xl flex-col gap-6 px-8 py-10">
          <div className="flex flex-col gap-2">
            <BellRing className="size-6 text-primary" />
            <h1 className="text-2xl font-semibold tracking-tight">Hear when an agent needs you</h1>
            <p className="text-muted-foreground">
              Runs go on for hours. Maestro can notify you when one stops to wait for a person: a question the run
              couldn't settle, a failed gate, a plan to review.
            </p>
          </div>
          <div className="flex flex-col gap-2" {...anchor('notification-preview')}>
            <NotificationBanner title="storefront" body="A question is waiting for you · run r-1203-a1 · node p3" />
            <p className="text-sm text-muted-foreground">
              A notification says what kind of thing happened and where. It never shows what an agent or a person wrote.
            </p>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => goToScreen('add-project')} {...anchor('allow-notifications')}>
              Turn on notifications
            </Button>
            <Button variant="ghost" onClick={() => goToScreen('add-project')}>
              Not now
            </Button>
          </div>
        </div>
      </AppWindow>
    )
  }
  return (
    <AppWindow current={null} sidebar={false} title={<WindowTitle name="AI Maestro" />}>
      <div className="m-auto flex w-full max-w-xl flex-col gap-6 px-8 py-10">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">Your projects' agents, in one window</h1>
          <p className="text-muted-foreground">
            Add a project's folder once. Maestro runs that project's features, plans and runs with the project's own
            skills, and keeps one list of what is waiting on you across all of them.
          </p>
        </div>

        <section className="flex flex-col gap-2" {...anchor('environment')}>
          <h2 className="text-sm font-medium">Your tools</h2>
          {variant === 'env-failed' ? (
            <Alert>
              <AlertTitle>Maestro couldn't read your shell's environment</AlertTitle>
              <AlertDescription>
                <Mono>/bin/zsh</Mono> didn't answer within 10 seconds, so this is the default <Mono>PATH</Mono>. Agents
                can't start until <Mono>claude</Mono> or <Mono>codex</Mono> is found.
              </AlertDescription>
            </Alert>
          ) : (
            <p className="text-sm text-muted-foreground">
              {variant === 'env-resolving' ? 'Reading the environment from your login shell…' : (
                <>
                  Found through your login shell (<Mono>/bin/zsh</Mono>), the way a terminal finds them.
                </>
              )}
            </p>
          )}
          <div className="relative">
            <CheckList checks={tools(variant)} />
            {variant === 'env-resolving' && <Hotspot to="welcome" label="The environment is read" />}
          </div>
        </section>

        <div className="flex gap-2">
          {variant === 'env-failed' ? (
            <>
              <Button onClick={() => goToScreen('welcome', { variant: 'env-resolving' })}>Try again</Button>
              <Button variant="ghost" onClick={() => goToScreen('welcome', { variant: 'notifications' })}>
                Continue anyway
              </Button>
            </>
          ) : (
            <Button
              disabled={variant === 'env-resolving'}
              onClick={() => goToScreen('welcome', { variant: 'notifications' })}
              {...anchor('get-started')}
            >
              <FolderPlus />
              Add your first project
            </Button>
          )}
        </div>
      </div>
    </AppWindow>
  )
}
