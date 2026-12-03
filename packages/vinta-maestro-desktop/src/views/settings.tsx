/** The app's own settings: notifications, startup, the tools it found, updates. A project's settings stay in its page. */
import { CircleAlert } from 'lucide-react'
import { anchor, useScreenNavigation } from 'vinta-prototype-lab'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'

import { type Platform, useDevice } from '../device.ts'
import { AppWindow, WindowTitle } from '../kit/shell.tsx'
import { CheckList, Mono, Page, Row, Section } from '../kit/ui.tsx'
import { APP_VERSION, type Check } from '../model.ts'

export type SettingsVariant = 'default' | 'notifications-denied' | 'update-ready' | 'env-problem'

const OS_SETTINGS: Record<Platform, string> = {
  macos: 'System Settings › Notifications › AI Maestro',
  windows: 'Settings › System › Notifications › AI Maestro',
  linux: "your desktop's notification settings",
}

const TRAY: Record<Platform, string> = {
  macos: 'Stays in the menu bar and keeps notifying. Quit from there.',
  windows: 'Stays in the notification area and keeps notifying. Quit from there.',
  linux: 'Stays in the tray and keeps notifying. On GNOME that needs the AppIndicator extension; without it, closing the window quits.',
}

function tools(problem: boolean): Check[] {
  return [
    { id: 'git', label: 'git', status: 'ok', detail: '/usr/bin/git' },
    problem
      ? { id: 'claude', label: 'claude', status: 'fail', detail: 'Not found. It was at ~/.local/bin/claude the last time.' }
      : { id: 'claude', label: 'claude', status: 'ok', detail: '~/.local/bin/claude, signed in' },
    { id: 'codex', label: 'codex', status: 'ok', detail: '~/.local/share/mise/shims/codex, signed in' },
    { id: 'opencode', label: 'opencode', status: 'warn', detail: 'Not found. Only projects whose workflow uses it need it.' },
    { id: 'gh', label: 'gh', status: 'ok', detail: '/opt/homebrew/bin/gh, signed in' },
  ]
}

export function SettingsScreen({ variant = 'default' }: { variant?: SettingsVariant }) {
  const device = useDevice()
  const { goToScreen } = useScreenNavigation()
  const denied = variant === 'notifications-denied'
  const update = variant === 'update-ready'
  return (
    <AppWindow current="settings" title={<WindowTitle name="Settings" />} updateReady={update}>
      <Page title="Settings" lead="These are for the app on this computer. A project's own settings are in its page, under Settings.">
        {update && (
          <Alert {...anchor('update-ready')}>
            <AlertTitle>Version 0.12.1 is downloaded</AlertTitle>
            <AlertDescription>
              <p>
                It installs when Maestro restarts. Restarting interrupts the session that is mid-turn in storefront; you can resume it after.
                The 3 live runs keep going, on the version they started with.
              </p>
              <div className="mt-2 flex gap-2">
                <Button size="sm" onClick={() => goToScreen('home', { variant: 'loading' })}>
                  Restart and update
                </Button>
                <Button size="sm" variant="ghost" onClick={() => goToScreen('settings')}>
                  Later
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        <Section title="Notifications" anchorId="settings-notifications">
          {denied ? (
            <div className="p-3">
              <Alert variant="destructive" {...anchor('notifications-denied')}>
                <CircleAlert />
                <AlertTitle>{device.platform === 'macos' ? 'macOS' : device.platform === 'windows' ? 'Windows' : 'Your desktop'} isn't letting Maestro notify you</AlertTitle>
                <AlertDescription>
                  <p>Turn notifications on in {OS_SETTINGS[device.platform]}. Until then, what needs you only shows under Waiting on you.</p>
                  <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => goToScreen('settings')}>
                    Open notification settings
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <Row title="Notifications are on" detail="Maestro notifies you while it is running, for every open project.">
              <Button variant="outline" size="sm" onClick={() => goToScreen('notifications')}>
                Send a test
              </Button>
            </Row>
          )}
          <Row
            title="What a notification says"
            detail={
              <>
                The project, the kind of event, and the run and node. Never what an agent or a person wrote. A project can ask for less in its
                details.
              </>
            }
            anchorId="notification-detail"
          >
            <NativeSelect defaultValue="ids" size="sm" aria-label="What a notification says" disabled={denied}>
              <NativeSelectOption value="ids">Project, kind and ids</NativeSelectOption>
              <NativeSelectOption value="minimal">Kind and a count only</NativeSelectOption>
            </NativeSelect>
          </Row>
          <Row title="An agent's question is left to you" detail="After the run's coordinator has passed on it, or ten minutes have gone by.">
            <Checkbox defaultChecked disabled={denied} aria-label="An agent's question is left to you" />
          </Row>
          <Row title="A gate fails">
            <Checkbox defaultChecked disabled={denied} aria-label="A gate fails" />
          </Row>
          <Row title="Something is ready for you to answer or review" detail="An interview round, a plan, an architecture, a prototype.">
            <Checkbox defaultChecked disabled={denied} aria-label="Something is ready for you to answer or review" />
          </Row>
          <Row title="A run ends" detail="Finished or failed.">
            <Checkbox disabled={denied} aria-label="A run ends" />
          </Row>
        </Section>

        <Section title="Startup" anchorId="settings-startup">
          <Row title="Open Maestro when I sign in">
            <Checkbox aria-label="Open Maestro when I sign in" />
          </Row>
          <Row title="Reopen the projects that were open" detail="Maestro starts for each of them, so they are watched from the start.">
            <Checkbox defaultChecked aria-label="Reopen the projects that were open" />
          </Row>
          <Row title="Keep running when the window is closed" detail={TRAY[device.platform]} anchorId="keep-in-tray">
            <Checkbox defaultChecked aria-label="Keep running when the window is closed" />
          </Row>
        </Section>

        <section className="flex flex-col gap-2" {...anchor('settings-tools')}>
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Tools</h2>
            <Button variant="ghost" size="sm" onClick={() => goToScreen('settings')}>
              Look again
            </Button>
          </div>
          {variant === 'env-problem' && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertTitle>claude is no longer found</AlertTitle>
              <AlertDescription>
                Runs that use it stop at their next step and wait. Install it or fix your shell's <Mono>PATH</Mono>, then look again. Open
                projects pick the change up when Maestro restarts for them.
              </AlertDescription>
            </Alert>
          )}
          <CheckList checks={tools(variant === 'env-problem')} />
          <p className="text-xs text-muted-foreground">
            Found through your login shell (<Mono>/bin/zsh</Mono>) when the app started, at 09:02. Each project also gets its own folder's
            direnv or mise settings.
          </p>
        </section>

        <Section title="Updates" anchorId="settings-updates">
          <Row title={`Version ${APP_VERSION}`} detail={`The app, maestro ${APP_VERSION} and the skills installer share one version. Node 22.11 comes with it.`}>
            {update ? <Badge variant="active">0.12.1 ready</Badge> : <span className="text-muted-foreground">Up to date</span>}
          </Row>
          <Row title="Channel" detail="Alpha gets changes first, and breaks more often.">
            <NativeSelect defaultValue="stable" size="sm" aria-label="Channel">
              <NativeSelectOption value="stable">Stable</NativeSelectOption>
              <NativeSelectOption value="alpha">Alpha</NativeSelectOption>
            </NativeSelect>
          </Row>
          <Row title="Check for updates" detail="Checked today at 09:02.">
            <Button variant="outline" size="sm" onClick={() => goToScreen('settings', { variant: 'update-ready' })}>
              Check now
            </Button>
          </Row>
        </Section>
      </Page>
    </AppWindow>
  )
}
