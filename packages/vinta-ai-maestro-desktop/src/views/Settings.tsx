/** Settings: what notifications say, and the tools the login shell gave the app. */
import { Check, Minus } from 'lucide-react'
import { Card } from 'vinta-design-system/ui/card'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'

import { Page } from '../App.tsx'
import type { AppInfo, NotificationDetail } from '../bridge.ts'

const RUNTIME: Record<string, string> = {
  bundled: 'The Node and maestro inside this app',
  override: 'Set by the environment (development)',
  workspace: "This workspace's maestro source (development build)",
}

export function Settings({ info, onDetail }: { info: AppInfo; onDetail: (detail: NotificationDetail) => void }) {
  return (
    <Page title="Settings">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Notifications</h2>
        <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none">
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <label htmlFor="notification-detail" className="text-sm font-medium">
                What a notification says
              </label>
              <span className="text-sm text-muted-foreground">
                A folder's name can say who a project is for. "Kind and a count" leaves it, and every id, off the lock screen.
              </span>
            </div>
            <NativeSelect
              id="notification-detail"
              defaultValue={info.notificationDetail}
              onChange={(event) => onDetail(event.target.value as NotificationDetail)}
            >
              <NativeSelectOption value="full">Project, kind and ids</NativeSelectOption>
              <NativeSelectOption value="minimal">Kind and a count</NativeSelectOption>
            </NativeSelect>
          </div>
        </Card>
        <p className="text-xs text-muted-foreground">
          A notification never carries what an agent or a person wrote: only a fixed sentence per kind, plus ids.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Tools</h2>
        <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none">
          <div className="flex flex-col gap-0.5 px-4 py-3">
            <span className="text-sm font-medium">Environment</span>
            <span className="text-sm text-muted-foreground">
              {info.env === null
                ? 'Reading your login shell…'
                : info.env.error !== null
                  ? `Could not read your login shell (${info.env.error}); using the app's own environment.`
                  : info.env.source === 'login-shell'
                    ? "Read from your login shell. Each project's maestro and its agents get it."
                    : "The app's own environment. Each project's maestro and its agents get it."}
            </span>
          </div>
          {info.env?.tools.map((tool) => (
            <div key={tool.name} className="flex items-center gap-3 px-4 py-2.5">
              {tool.found ? <Check className="size-4 text-tone-ok-foreground" aria-label="Found" /> : <Minus className="size-4 text-muted-foreground" aria-label="Not found" />}
              <code className="font-mono text-sm">{tool.name}</code>
              <span className="text-sm text-muted-foreground">{tool.found ? 'found' : 'not on PATH'}</span>
            </div>
          ))}
          <div className="flex flex-col gap-0.5 px-4 py-3">
            <span className="text-sm font-medium">maestro</span>
            <span className="text-sm text-muted-foreground">{info.runtime === null ? (info.runtimeError ?? '—') : (RUNTIME[info.runtime] ?? info.runtime)}</span>
          </div>
        </Card>
      </section>

      <p className="text-xs text-muted-foreground">Vinta AI Maestro {info.version}</p>
    </Page>
  )
}
