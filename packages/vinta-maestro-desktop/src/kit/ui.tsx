/**
 * Small pieces the screens share, each built from the design system's tokens and components.
 */
import { Check as CheckIcon, Circle, CircleAlert, Copy, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { anchor } from 'vinta-prototype-lab'
import { cn } from 'vinta-design-system/lib/utils'
import { Card } from 'vinta-design-system/ui/card'

import type { Check, CheckStatus } from '../model.ts'

export type Tone = 'idle' | 'active' | 'wait' | 'attention' | 'ok' | 'error'

const DOT: Record<Tone, string> = {
  idle: 'bg-tone-idle',
  active: 'bg-tone-active',
  wait: 'bg-tone-wait',
  attention: 'bg-tone-attention',
  ok: 'bg-tone-ok',
  error: 'bg-tone-error',
}

export function ToneDot({ tone, pulse = false }: { tone: Tone; pulse?: boolean }) {
  return (
    <span className="relative inline-flex size-2 shrink-0">
      {pulse && <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', DOT[tone])} />}
      <span className={cn('relative size-2 rounded-full', DOT[tone])} />
    </span>
  )
}

/** The main area's content column: a heading, an optional lead, then the content. */
export function Page({
  title,
  lead,
  actions,
  width = 'max-w-3xl',
  children,
}: {
  title: ReactNode
  lead?: ReactNode
  actions?: ReactNode
  width?: string
  children: ReactNode
}) {
  return (
    <div className={cn('mx-auto flex w-full flex-col gap-6 px-8 py-8', width)}>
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

/** A titled group of rows in one card, with hairlines between them. */
export function Section({
  title,
  note,
  children,
  anchorId,
}: {
  title: ReactNode
  note?: ReactNode
  children: ReactNode
  anchorId?: string
}) {
  return (
    <section className="flex flex-col gap-2" {...(anchorId === undefined ? {} : anchor(anchorId))}>
      <h2 className="text-sm font-medium">{title}</h2>
      <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none">{children}</Card>
      {note !== undefined && <p className="text-xs text-muted-foreground">{note}</p>}
    </section>
  )
}

/** One row of a section: what it is, a line about it, and its control or value at the end. */
export function Row({
  title,
  detail,
  children,
  anchorId,
}: {
  title: ReactNode
  detail?: ReactNode
  children?: ReactNode
  anchorId?: string
}) {
  return (
    <div className="flex items-center gap-4 px-4 py-3" {...(anchorId === undefined ? {} : anchor(anchorId))}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        {detail !== undefined && <span className="text-sm text-muted-foreground">{detail}</span>}
      </div>
      {children !== undefined && <div className="flex shrink-0 items-center gap-2 text-sm">{children}</div>}
    </div>
  )
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === 'ok') return <CheckIcon className="size-4 shrink-0 text-tone-ok-foreground" aria-label="Passed" />
  if (status === 'warn') return <TriangleAlert className="size-4 shrink-0 text-tone-attention-foreground" aria-label="Needs a look" />
  if (status === 'fail') return <CircleAlert className="size-4 shrink-0 text-tone-error-foreground" aria-label="Failed" />
  if (status === 'running') return <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" aria-label="Checking" />
  return <Circle className="size-4 shrink-0 text-muted-foreground/40" aria-label="Not checked yet" />
}

/** The project check as a list: each line says what was looked at and, when it matters, what was found. */
export function CheckList({ checks, anchorId }: { checks: readonly Check[]; anchorId?: string }) {
  return (
    <Card className="gap-0 divide-y overflow-hidden py-0 shadow-none" {...(anchorId === undefined ? {} : anchor(anchorId))}>
      {checks.map((check) => (
        <div key={check.id} className="flex items-start gap-3 px-4 py-2.5">
          <span className="mt-0.5">
            <StatusIcon status={check.status} />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className={cn('text-sm', check.status === 'pending' && 'text-muted-foreground')}>{check.label}</span>
            {check.detail !== undefined && <span className="text-sm text-muted-foreground">{check.detail}</span>}
          </div>
        </div>
      ))}
    </Card>
  )
}

/** A command or path the person may copy, in the mono face. */
export function Command({ children, anchorId }: { children: ReactNode; anchorId?: string }) {
  return (
    <div
      className="flex items-center gap-3 rounded-md border bg-muted/50 px-3 py-2 font-mono text-[13px] select-text"
      {...(anchorId === undefined ? {} : anchor(anchorId))}
    >
      <code className="min-w-0 flex-1 break-all">{children}</code>
      <Copy className="size-3.5 shrink-0 text-muted-foreground" aria-label="Copy" />
    </div>
  )
}

export function Mono({ children }: { children: ReactNode }) {
  return <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
}
