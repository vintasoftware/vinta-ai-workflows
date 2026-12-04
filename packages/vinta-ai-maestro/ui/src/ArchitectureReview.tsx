/**
 * A feature's architecture, and the page a person reviews it on (§23.2).
 *
 * Diagram first: every tab opens on its diagram, drawn from the Mermaid in the
 * document, and the prose under it is the detail. The tabs follow the
 * questions approving an architecture comes down to — what is in play and
 * where its edges are (Overview, Components), how it behaves (Flows, Data),
 * why it is shaped this way (Decisions), and what could still go wrong (Risks
 * & questions). Every section, item and diagram takes a comment.
 *
 * The comments, the conversation, approval and the hosted reviewer are the
 * plan page's (§19), on the architecture's own review file. Like that page it
 * polls the review and a stamp of the document, so the agent's edits and
 * replies show up without a reload.
 */
import { CheckCircle2Icon, MessageSquarePlusIcon, MessagesSquareIcon, RefreshCwIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PageHeader, PageHeaderActions, PageHeaderHeading, PageHeaderMeta, PageHeaderTitle } from 'vinta-design-system/layout'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'vinta-design-system/ui/table'
import { cn } from 'vinta-design-system/lib/utils'
import type { Architecture, ArchitectureSection, Diagram } from '../../src/architecture/document.ts'
import type { ArchitectureReviewResponse, ArchitectureSummary, ArchitectureViewResponse } from '../../src/daemon/schemas.ts'
import type { ArchitectureAnchor } from '../../src/review/document.ts'
import type { Choice } from './agent-choice.tsx'
import { ArchitectureRefused, type ArchitecturesClient } from './architectures-client.ts'
import { AuthoringRefused, type AuthoringClient } from './authoring-client.ts'
import { ReviewSharePanel } from './Share.tsx'
import { Chip } from './Chip.tsx'
import { Prose } from './Markdown.tsx'
import { Mermaid } from './Mermaid.tsx'
import { EmptyNote, ErrorNote, Hint } from './Panel.tsx'
import { isUnsent } from './plan-model.ts'
import { ReviewChat } from './ReviewChat.tsx'
import { ReviewComments, type DraftTarget } from './ReviewComments.tsx'
import { Segmented } from './Segmented.tsx'
import type { Tone } from './status.ts'
import { ago } from './time.ts'

const POLL_MS = 2_000
const WHOLE = { kind: 'architecture' } as const

type MainTab = 'overview' | 'components' | 'flows' | 'data' | 'decisions' | 'risks' | 'issues'
type SideTab = 'comments' | 'chat'

/** Which tab shows each section. */
const TAB_OF: Readonly<Record<ArchitectureSection, MainTab>> = {
  summary: 'overview',
  context: 'overview',
  components: 'components',
  flows: 'flows',
  data_model: 'data',
  decisions: 'decisions',
  risks: 'risks',
  open_questions: 'risks',
  traceability: 'risks',
  build_order: 'components',
}

const SECTION_LABEL: Readonly<Record<ArchitectureSection, string>> = {
  summary: 'Summary',
  context: 'Context',
  components: 'Components',
  flows: 'Key flows',
  data_model: 'Data model',
  decisions: 'Decisions',
  risks: 'Risks',
  open_questions: 'Open questions',
  traceability: 'Traceability',
  build_order: 'Build order',
}

const CHANGE_TONE: Readonly<Record<string, Tone>> = { new: 'ok', changed: 'attention', removed: 'error', unchanged: 'idle' }
const LEVEL_TONE: Readonly<Record<string, Tone>> = { low: 'idle', medium: 'attention', high: 'error' }

const REFUSALS: Readonly<Record<string, string>> = {
  comment_already_sent: 'That comment was already sent to the agent, so it stays — resolve it instead.',
  review_busy: 'The review file is busy. Try again in a moment.',
  invalid_review: 'The review file is not valid JSON any more. Fix or remove it, then reload.',
  already_approved: 'This architecture is already approved.',
  empty_message: 'There is nothing to send.',
  unknown_comment: 'That comment no longer exists.',
}

const HOST_REFUSALS: Readonly<Record<string, string>> = {
  skill_missing: 'This project has no plan-architecture skill under ai-tools/skills/.',
  architecture_missing: 'The architecture is no longer in the plans directory.',
  review_hosted: 'A maestro session already answers this review.',
  review_attended: 'An agent is already listening from a terminal.',
  coordinator_forbidden: 'Only the operator can host an agent.',
}

/** A stable key for an anchor: the reveal target's `data-anchor` and the per-item comment count. */
export function architectureAnchorKey(anchor: ArchitectureAnchor): string {
  switch (anchor.kind) {
    case 'architecture':
      return 'architecture'
    case 'section':
      return `section:${anchor.section}`
    case 'item':
      return `item:${anchor.section}:${anchor.id}`
    case 'diagram':
      return `diagram:${anchor.id}`
  }
}

export function architectureAnchorLabel(anchor: ArchitectureAnchor, doc: Architecture | null): string {
  switch (anchor.kind) {
    case 'architecture':
      return 'Whole architecture'
    case 'section':
      return SECTION_LABEL[anchor.section]
    case 'item': {
      const name = doc === null ? undefined : itemName(doc, anchor.section, anchor.id)
      return `${SECTION_LABEL[anchor.section]} · ${anchor.id}${name === undefined ? '' : ` · ${name}`}`
    }
    case 'diagram': {
      const diagram = doc?.diagrams.find((candidate) => candidate.id === anchor.id)
      return `Diagram · ${diagram?.title ?? anchor.id}`
    }
  }
}

function itemName(doc: Architecture, section: ArchitectureSection, id: string): string | undefined {
  switch (section) {
    case 'context':
      return doc.context.actors.find((actor) => actor.id === id)?.name
    case 'components':
    case 'build_order':
      return doc.components.find((component) => component.id === id)?.name
    case 'flows':
      return doc.flows.find((flow) => flow.id === id)?.name
    case 'data_model':
      return doc.data_model.entities.find((entity) => entity.id === id)?.name
    case 'decisions':
      return doc.decisions.find((decision) => decision.id === id)?.title
    default:
      return undefined
  }
}

/**
 * Where each diagram is drawn. A diagram a section names is drawn there; one
 * nobody names goes to Components when it is about structure, else Overview.
 */
function diagramHomes(doc: Architecture): Map<string, MainTab> {
  const homes = new Map<string, MainTab>()
  if (doc.context.diagram !== undefined) homes.set(doc.context.diagram, 'overview')
  for (const flow of doc.flows) if (flow.diagram !== undefined) homes.set(flow.diagram, 'flows')
  if (doc.data_model.diagram !== undefined) homes.set(doc.data_model.diagram, 'data')
  for (const diagram of doc.diagrams) {
    if (homes.has(diagram.id)) continue
    homes.set(diagram.id, ['container', 'component', 'deployment'].includes(diagram.kind) ? 'components' : 'overview')
  }
  return homes
}

// ---------------------------------------------------------------------------
// The list, shown under the plans
// ---------------------------------------------------------------------------

export function ArchitecturesTable({ architectures }: { readonly architectures: ArchitecturesClient }) {
  const [list, setList] = useState<readonly ArchitectureSummary[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let stopped = false
    architectures
      .list()
      .then((next) => !stopped && setList(next))
      .catch(() => !stopped && setFailed(true))
    return () => {
      stopped = true
    }
  }, [architectures])

  if (failed) return <ErrorNote>The architectures could not be listed.</ErrorNote>
  if (list === null || list.length === 0) return null
  return (
    <section className="flex flex-col gap-2" data-architectures>
      <h2 className="text-sm font-semibold">Architectures</h2>
      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Architecture</TableHead>
              <TableHead className="w-32">Checks</TableHead>
              <TableHead className="w-32">Review</TableHead>
              <TableHead className="w-40">Comments</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((entry) => (
              <TableRow key={entry.id} data-architecture-row={entry.id}>
                <TableCell>
                  <a href={`#/architectures/${encodeURIComponent(entry.id)}`} className="flex flex-col hover:underline">
                    <span className="font-medium">{entry.title ?? entry.id}</span>
                    <span className="font-mono text-xs text-muted-foreground">{entry.id}</span>
                  </a>
                </TableCell>
                <TableCell>
                  <Chip tone={entry.valid ? 'ok' : 'error'}>{entry.valid ? 'valid' : 'issues'}</Chip>
                </TableCell>
                <TableCell>
                  <Chip tone={entry.status === 'approved' ? 'ok' : 'idle'}>
                    {entry.status === 'approved' ? 'approved' : 'in review'}
                  </Chip>
                </TableCell>
                <TableCell className="text-[13px]">
                  {entry.openComments} open
                  {entry.unsentComments > 0 && <span className="text-muted-foreground"> · {entry.unsentComments} unsent</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </section>
  )
}

// ---------------------------------------------------------------------------
// One architecture
// ---------------------------------------------------------------------------

function useArchitectureData(client: ArchitecturesClient, id: string) {
  const [view, setView] = useState<ArchitectureViewResponse | null>(null)
  const [state, setState] = useState<ArchitectureReviewResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [changedAt, setChangedAt] = useState<number | null>(null)
  const stamp = useRef<string | null>(null)

  const loadView = useCallback(
    async (changed: boolean) => {
      try {
        const next = await client.view(id)
        stamp.current = next.stamp
        setView(next)
        setLoadError(null)
        if (changed) setChangedAt(Date.now())
      } catch (error) {
        setLoadError(
          error instanceof ArchitectureRefused && error.code === 'unknown_architecture'
            ? `There is no ${id}.architecture.json under the plans directory in this project.`
            : 'The architecture could not be loaded.',
        )
      }
    },
    [client, id],
  )

  useEffect(() => {
    void loadView(false)
  }, [loadView])

  useEffect(() => {
    let stopped = false
    const tick = async (): Promise<void> => {
      try {
        const next = await client.review(id)
        if (stopped) return
        setState(next)
        if (stamp.current !== null && next.stamp !== stamp.current) {
          stamp.current = next.stamp
          void loadView(true)
        }
      } catch {
        // The next tick asks again; the view's own failure says why.
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), POLL_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [client, id, loadView])

  return { view, state, setState, loadError, changedAt }
}

export function ArchitectureReviewView({
  architectures,
  architectureId,
  authoring,
}: {
  readonly architectures: ArchitecturesClient
  readonly architectureId: string
  readonly authoring?: AuthoringClient
}) {
  const { view, state, setState, loadError, changedAt } = useArchitectureData(architectures, architectureId)
  const [tab, setTab] = useState<MainTab>('overview')
  const [side, setSide] = useState<SideTab>('comments')
  const [target, setTarget] = useState<DraftTarget<ArchitectureAnchor>>({ anchor: WHOLE })
  const [focusToken, setFocusToken] = useState(0)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [seenChat, setSeenChat] = useState(0)
  const [reveal, setReveal] = useState<{ readonly key: string; readonly at: number } | null>(null)

  const doc = view?.architecture ?? null
  const review = state?.review ?? null
  const homes = useMemo(() => (doc === null ? new Map<string, MainTab>() : diagramHomes(doc)), [doc])
  const counts = useMemo(() => {
    const byKey = new Map<string, number>()
    for (const comment of review?.comments ?? []) {
      if (comment.status !== 'open') continue
      const key = architectureAnchorKey(comment.anchor)
      byKey.set(key, (byKey.get(key) ?? 0) + 1)
    }
    return byKey
  }, [review])

  const conversation = review?.conversation ?? []
  const agentMessages = conversation.filter((message) => message.author.kind === 'agent').length
  useEffect(() => {
    if (side === 'chat') setSeenChat(agentMessages)
  }, [side, agentMessages])

  // Scroll a revealed anchor into view once its tab has rendered.
  useEffect(() => {
    if (reveal === null) return
    const element = document.querySelector(`[data-anchor="${CSS.escape(reveal.key)}"]`)
    // Not every DOM has it (jsdom does not).
    element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }, [reveal, tab])

  const compose = useCallback((anchor: ArchitectureAnchor) => {
    setTarget({ anchor })
    setSide('comments')
    setFocusToken((token) => token + 1)
  }, [])

  const show = useCallback(
    (anchor: ArchitectureAnchor) => {
      switch (anchor.kind) {
        case 'architecture':
          setTab('overview')
          break
        case 'section':
        case 'item':
          setTab(TAB_OF[anchor.section])
          break
        case 'diagram':
          setTab(homes.get(anchor.id) ?? 'overview')
      }
      setReveal({ key: architectureAnchorKey(anchor), at: Date.now() })
    },
    [homes],
  )

  async function mutate(action: () => Promise<ArchitectureReviewResponse>): Promise<boolean> {
    try {
      setState(await action())
      setActionError(null)
      return true
    } catch (error) {
      setActionError(
        error instanceof ArchitectureRefused
          ? (REFUSALS[error.code] ?? `The change was refused (${error.code}).`)
          : 'The daemon could not be reached.',
      )
      return false
    }
  }

  if (view === null) {
    return loadError === null ? (
      <EmptyNote>Loading the architecture…</EmptyNote>
    ) : (
      <div className="flex flex-col gap-3">
        <ErrorNote>{loadError}</ErrorNote>
        <a href="#/plans" className="text-sm text-primary hover:underline">
          ← Plans
        </a>
      </div>
    )
  }

  const comments = review?.comments ?? []
  const open = comments.filter((comment) => comment.status === 'open').length
  const unsent = comments.filter(isUnsent).length
  const approved = review?.status === 'approved'
  const unreadChat = Math.max(0, agentMessages - seenChat)
  const issues = view.issues
  const commentable = { counts, onComment: compose }

  return (
    <div className="flex flex-col gap-5" data-architecture-review={architectureId}>
      <a href="#/plans" className="-mb-3 w-fit text-[13px] text-muted-foreground hover:text-foreground">
        ← Plans
      </a>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>{doc?.title ?? architectureId}</PageHeaderTitle>
          <PageHeaderMeta>
            <span>{view.path}</span>
            {doc !== null && <span>spec {doc.inputs.spec}</span>}
            {doc?.inputs.prototype !== undefined && <span>prototype {doc.inputs.prototype}</span>}
          </PageHeaderMeta>
        </PageHeaderHeading>
        <PageHeaderActions>
          <button type="button" className="cursor-pointer" data-action="checks" onClick={() => setTab(issues.length > 0 ? 'issues' : 'overview')}>
            <Chip tone={view.valid ? 'ok' : 'error'}>
              {view.valid ? 'valid' : `${issues.length} issue${issues.length === 1 ? '' : 's'}`}
            </Chip>
          </button>
          <span title={view.markdownPath ?? undefined} data-markdown={view.fresh ? 'fresh' : 'stale'}>
            <Chip tone={view.fresh ? 'ok' : 'attention'}>{view.fresh ? 'Markdown up to date' : 'Markdown out of date'}</Chip>
          </span>
          {doc !== null && <Chip tone={doc.status === 'agreed' ? 'ok' : 'idle'}>{doc.status}</Chip>}
          {approved ? (
            <span className="flex items-center gap-1.5 text-[13px] text-tone-ok-foreground" data-approved>
              <CheckCircle2Icon className="size-4" aria-hidden="true" />
              Approved{review?.approved_at !== undefined ? ` ${ago(Date.parse(review.approved_at), Date.now())}` : ''}
            </span>
          ) : confirming ? (
            <span className="flex items-center gap-1.5 text-[13px]" data-confirm-approve>
              {open > 0 || unsent > 0
                ? `${open} open${unsent > 0 ? `, ${unsent} unsent` : ''} — approve anyway?`
                : 'Approve this architecture?'}
              <Button
                type="button"
                size="sm"
                data-action="approve-confirm"
                onClick={() => {
                  setConfirming(false)
                  void mutate(() => architectures.approve(architectureId))
                }}
              >
                Approve
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </span>
          ) : (
            <Button type="button" size="sm" data-action="approve" onClick={() => setConfirming(true)}>
              <CheckCircle2Icon />
              Approve architecture
            </Button>
          )}
        </PageHeaderActions>
      </PageHeader>

      {changedAt !== null && Date.now() - changedAt < 60_000 && (
        <p
          className="-mt-2 flex items-center gap-2 rounded-lg border border-tone-active/30 bg-tone-active-soft/40 px-3 py-2 text-[13px]"
          data-architecture-changed
          role="status"
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          The architecture changed on disk and this page now shows the new version.
        </p>
      )}

      <ReviewSharePanel {...(authoring === undefined ? {} : { authoring })} kind="architecture" id={architectureId} />

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,400px)]">
        <div className="flex min-w-0 flex-col gap-4">
          <Segmented<MainTab>
            label="Architecture views"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'overview', label: 'Overview' },
              { value: 'components', label: 'Components', count: doc?.components.length ?? 0 },
              { value: 'flows', label: 'Flows', count: doc?.flows.length ?? 0 },
              { value: 'data', label: 'Data' },
              { value: 'decisions', label: 'Decisions', count: doc?.decisions.length ?? 0 },
              { value: 'risks', label: 'Risks & questions' },
              ...(issues.length > 0 ? [{ value: 'issues' as const, label: 'Issues', count: issues.length, tone: 'error' as const }] : []),
            ]}
          />

          {doc === null ? (
            <ErrorNote>The architecture does not have an architecture's shape yet — see Issues.</ErrorNote>
          ) : (
            <>
              {tab === 'overview' && <Overview doc={doc} homes={homes} {...commentable} />}
              {tab === 'components' && <Components doc={doc} homes={homes} {...commentable} />}
              {tab === 'flows' && <Flows doc={doc} {...commentable} />}
              {tab === 'data' && <DataModel doc={doc} {...commentable} />}
              {tab === 'decisions' && <Decisions doc={doc} {...commentable} />}
              {tab === 'risks' && <Risks doc={doc} {...commentable} />}
            </>
          )}
          {tab === 'issues' && <IssueList issues={issues} />}
        </div>

        <Card className="gap-3 px-3 py-3 lg:sticky lg:top-16 lg:max-h-[calc(100vh-5rem)]" data-review-sidebar>
          <Segmented<SideTab>
            label="Review"
            value={side}
            onChange={setSide}
            className="w-full"
            options={[
              { value: 'comments', label: 'Comments', count: open, tone: 'attention' },
              {
                value: 'chat',
                label: (
                  <span className="flex items-center gap-1.5">
                    <MessagesSquareIcon className="size-3.5" aria-hidden="true" />
                    Agent
                  </span>
                ),
                count: unreadChat,
                tone: 'attention',
              },
            ]}
          />
          {side === 'comments' ? (
            <ReviewComments<ArchitectureAnchor>
              review={review}
              label={(anchor) => architectureAnchorLabel(anchor, doc)}
              noun="architecture"
              whole={WHOLE}
              target={target}
              focusToken={focusToken}
              onClearTarget={() => setTarget({ anchor: WHOLE })}
              onSave={(draft, body) =>
                mutate(() =>
                  architectures.comment(architectureId, {
                    anchor: draft.anchor,
                    body,
                    ...(draft.quote === undefined ? {} : { quote: draft.quote }),
                  }),
                )
              }
              onReply={(id, body) => mutate(() => architectures.reply(architectureId, id, body))}
              onStatus={(id, status) => mutate(() => architectures.setStatus(architectureId, id, status))}
              onDiscard={(id) => mutate(() => architectures.discard(architectureId, id))}
              onSend={async (note) => {
                const ok = await mutate(() => architectures.message(architectureId, note, 'unsent'))
                if (ok) setSide('chat')
                return ok
              }}
              onReveal={show}
              error={actionError}
            />
          ) : (
            <ReviewChat<ArchitectureAnchor>
              review={review}
              presence={state?.presence ?? null}
              documentPath={view.path}
              noun="architecture"
              onSend={(body) => mutate(() => architectures.message(architectureId, body, 'none'))}
              onReveal={show}
              {...(authoring === undefined
                ? {}
                : {
                    onHost: async (choice: Choice) => {
                      try {
                        await authoring.hostReview({ architecture: architectureId, ...choice, model: choice.model.trim() })
                        return null
                      } catch (error) {
                        return error instanceof AuthoringRefused
                          ? (HOST_REFUSALS[error.code] ?? `The daemon refused it (${error.code}).`)
                          : 'The daemon could not be reached.'
                      }
                    },
                  })}
              error={actionError}
            />
          )}
        </Card>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// The tabs
// ---------------------------------------------------------------------------

interface Commentable {
  readonly counts: ReadonlyMap<string, number>
  readonly onComment: (anchor: ArchitectureAnchor) => void
}

function CommentButton({ anchor, counts, onComment, label }: Commentable & { readonly anchor: ArchitectureAnchor; readonly label: string }) {
  const count = counts.get(architectureAnchorKey(anchor)) ?? 0
  return (
    <Button type="button" variant="ghost" size="xs" aria-label={`Comment on ${label}`} data-action="comment" onClick={() => onComment(anchor)}>
      <MessageSquarePlusIcon />
      {count > 0 ? count : null}
    </Button>
  )
}

function Section({
  section,
  children,
  ...commentable
}: Commentable & { readonly section: ArchitectureSection; readonly children: ReactNode }) {
  const anchor = { kind: 'section', section } as const
  return (
    <section className="flex flex-col gap-3" data-anchor={architectureAnchorKey(anchor)} data-section={section}>
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{SECTION_LABEL[section]}</h2>
        <CommentButton anchor={anchor} label={SECTION_LABEL[section]} {...commentable} />
      </header>
      {children}
    </section>
  )
}

function Item({
  section,
  id,
  title,
  meta,
  children,
  ...commentable
}: Commentable & {
  readonly section: ArchitectureSection
  readonly id: string
  readonly title: ReactNode
  readonly meta?: ReactNode
  readonly children?: ReactNode
}) {
  const anchor = { kind: 'item', section, id } as const
  return (
    <Card className="gap-2 px-4 py-3" data-anchor={architectureAnchorKey(anchor)} data-item={id}>
      <header className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-muted-foreground">{id}</span>
            <span className="font-medium">{title}</span>
          </span>
          {meta !== undefined && <span className="flex flex-wrap items-center gap-1.5 text-xs">{meta}</span>}
        </div>
        <CommentButton anchor={anchor} label={id} {...commentable} />
      </header>
      {children}
    </Card>
  )
}

function DiagramCard({ diagram, ...commentable }: Commentable & { readonly diagram: Diagram }) {
  const anchor = { kind: 'diagram', id: diagram.id } as const
  return (
    <figure className="flex flex-col gap-1.5" data-anchor={architectureAnchorKey(anchor)} data-diagram={diagram.id}>
      <figcaption className="flex items-center justify-between gap-2 text-sm">
        <span>
          <span className="font-medium">{diagram.title}</span>{' '}
          <span className="font-mono text-xs text-muted-foreground">
            {diagram.id} · {diagram.kind}
          </span>
        </span>
        <CommentButton anchor={anchor} label={`diagram ${diagram.id}`} {...commentable} />
      </figcaption>
      <Mermaid source={diagram.mermaid} />
      {diagram.caption !== undefined && <Hint className="text-xs">{diagram.caption}</Hint>}
    </figure>
  )
}

function DiagramsAt({
  doc,
  ids,
  ...commentable
}: Commentable & { readonly doc: Architecture; readonly ids: readonly (string | undefined)[] }) {
  return (
    <>
      {ids.map((id) => {
        const diagram = id === undefined ? undefined : doc.diagrams.find((candidate) => candidate.id === id)
        return diagram === undefined ? null : <DiagramCard key={diagram.id} diagram={diagram} {...commentable} />
      })}
    </>
  )
}

function List({ label, items }: { readonly label: string; readonly items: readonly string[] }) {
  if (items.length === 0) return null
  return (
    <div className="text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <ul className="ml-4 list-disc">
        {items.map((item, i) => (
          <li key={i}>
            <Prose text={item} className="markdown-quiet" />
          </li>
        ))}
      </ul>
    </div>
  )
}

const Ids = ({ ids }: { readonly ids: readonly string[] }) => (
  <>
    {ids.map((id) => (
      <code key={id} className="rounded bg-muted px-1 font-mono text-[11px]">
        {id}
      </code>
    ))}
  </>
)

function Overview({ doc, homes, ...commentable }: Commentable & { readonly doc: Architecture; readonly homes: ReadonlyMap<string, MainTab> }) {
  const rest = doc.diagrams.filter((diagram) => homes.get(diagram.id) === 'overview' && diagram.id !== doc.context.diagram)
  return (
    <div className="flex flex-col gap-6">
      <Section section="summary" {...commentable}>
        <Prose text={doc.summary} />
      </Section>
      <Section section="context" {...commentable}>
        <DiagramsAt doc={doc} ids={[doc.context.diagram]} {...commentable} />
        <Prose text={doc.context.summary} />
        {doc.context.actors.length > 0 && (
          <div className="grid gap-2 sm:grid-cols-2">
            {doc.context.actors.map((actor) => (
              <Item key={actor.id} section="context" id={actor.id} title={actor.name} meta={<Chip tone="idle">{actor.kind}</Chip>} {...commentable}>
                {actor.description !== undefined && <Prose text={actor.description} className="markdown-quiet text-sm" />}
              </Item>
            ))}
          </div>
        )}
      </Section>
      {rest.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">Other diagrams</h2>
          {rest.map((diagram) => (
            <DiagramCard key={diagram.id} diagram={diagram} {...commentable} />
          ))}
        </section>
      )}
    </div>
  )
}

function Components({ doc, homes, ...commentable }: Commentable & { readonly doc: Architecture; readonly homes: ReadonlyMap<string, MainTab> }) {
  const structural = doc.diagrams.filter((diagram) => homes.get(diagram.id) === 'components')
  return (
    <div className="flex flex-col gap-6">
      <Section section="components" {...commentable}>
        {structural.map((diagram) => (
          <DiagramCard key={diagram.id} diagram={diagram} {...commentable} />
        ))}
        {doc.components.map((component) => (
          <Item
            key={component.id}
            section="components"
            id={component.id}
            title={component.name}
            meta={
              <>
                <Chip tone={CHANGE_TONE[component.change] ?? 'idle'}>{component.change}</Chip>
                <Chip tone="idle">{component.kind}</Chip>
                {component.boundary !== undefined && <span className="text-muted-foreground">in {component.boundary}</span>}
              </>
            }
            {...commentable}
          >
            <Prose text={component.responsibility} className="markdown-quiet text-sm" />
            {component.interfaces.length > 0 && (
              <ul className="flex flex-col gap-0.5 text-xs">
                {component.interfaces.map((face) => (
                  <li key={`${face.kind}:${face.name}`}>
                    <code className="font-mono">{face.name}</code> <span className="text-muted-foreground">({face.kind})</span>
                    {face.description !== undefined && <span className="text-muted-foreground"> — {face.description}</span>}
                  </li>
                ))}
              </ul>
            )}
            {component.depends_on.length > 0 && (
              <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                depends on <Ids ids={component.depends_on} />
              </span>
            )}
            {component.paths.length > 0 && (
              <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                <Ids ids={component.paths} />
              </span>
            )}
          </Item>
        ))}
      </Section>
      {doc.build_order.length > 0 && (
        <Section section="build_order" {...commentable}>
          <ol className="flex flex-col gap-1.5 text-sm">
            {doc.build_order.map((step, i) => (
              <li key={step.component} className="flex flex-wrap items-center gap-1.5" data-anchor={`item:build_order:${step.component}`}>
                <span className="w-5 text-right font-mono text-xs text-muted-foreground">{i + 1}.</span>
                <Ids ids={[step.component]} />
                {step.after.length > 0 && (
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    after <Ids ids={step.after} />
                  </span>
                )}
                {step.notes !== undefined && <span className="text-xs text-muted-foreground">— {step.notes}</span>}
              </li>
            ))}
          </ol>
        </Section>
      )}
    </div>
  )
}

function Flows({ doc, ...commentable }: Commentable & { readonly doc: Architecture }) {
  return (
    <Section section="flows" {...commentable}>
      {doc.flows.length === 0 && <EmptyNote>No flows.</EmptyNote>}
      {doc.flows.map((flow) => (
        <Item key={flow.id} section="flows" id={flow.id} title={flow.name} {...commentable}>
          <Hint className="text-xs">{flow.trigger}</Hint>
          <DiagramsAt doc={doc} ids={[flow.diagram]} {...commentable} />
          <ol className="ml-5 list-decimal text-sm">
            {flow.steps.map((step, i) => (
              <li key={i}>
                <Prose text={step} className="markdown-quiet" />
              </li>
            ))}
          </ol>
          {flow.covers.length > 0 && <List label="Covers" items={flow.covers} />}
        </Item>
      ))}
    </Section>
  )
}

function DataModel({ doc, ...commentable }: Commentable & { readonly doc: Architecture }) {
  const model = doc.data_model
  return (
    <Section section="data_model" {...commentable}>
      <DiagramsAt doc={doc} ids={[model.diagram]} {...commentable} />
      {model.summary !== undefined && <Prose text={model.summary} />}
      {model.entities.length === 0 && <EmptyNote>No data changes.</EmptyNote>}
      {model.entities.map((entity) => (
        <Item
          key={entity.id}
          section="data_model"
          id={entity.id}
          title={entity.name}
          meta={<Chip tone={CHANGE_TONE[entity.change] ?? 'idle'}>{entity.change}</Chip>}
          {...commentable}
        >
          {entity.fields.length > 0 && (
            <Table>
              <TableBody>
                {entity.fields.map((field) => (
                  <TableRow key={field.name}>
                    <TableCell className="font-mono text-xs">{field.name}</TableCell>
                    <TableCell className="font-mono text-xs">{field.type}</TableCell>
                    <TableCell>
                      <Chip tone={CHANGE_TONE[field.change] ?? 'idle'}>{field.change}</Chip>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{field.notes}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <List label="Invariants" items={entity.invariants} />
        </Item>
      ))}
      {model.migrations.length > 0 && (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Migrations</span>
          {model.migrations.map((migration, i) => (
            <span key={i} className="flex flex-wrap items-center gap-1.5">
              <Chip tone={migration.reversible ? 'ok' : 'attention'}>{migration.reversible ? 'reversible' : 'one-way'}</Chip>
              {migration.description}
            </span>
          ))}
        </div>
      )}
    </Section>
  )
}

function Decisions({ doc, ...commentable }: Commentable & { readonly doc: Architecture }) {
  return (
    <Section section="decisions" {...commentable}>
      {doc.decisions.length === 0 && <EmptyNote>No decisions recorded.</EmptyNote>}
      {doc.decisions.map((decision) => (
        <Item
          key={decision.id}
          section="decisions"
          id={decision.id}
          title={decision.title}
          meta={
            <>
              <Chip tone={decision.status === 'accepted' ? 'ok' : decision.status === 'proposed' ? 'attention' : 'idle'}>{decision.status}</Chip>
              <Chip tone={decision.reversibility === 'one_way' ? 'attention' : 'idle'}>
                {decision.reversibility === 'one_way' ? 'one-way door' : 'two-way door'}
              </Chip>
              {decision.affects.length > 0 && <Ids ids={decision.affects} />}
            </>
          }
          {...commentable}
        >
          <Prose text={decision.context} className="markdown-quiet text-sm" />
          <div className="grid gap-2 md:grid-cols-2">
            {decision.options.map((option) => (
              <div
                key={option.id}
                className={cn('flex flex-col gap-1 rounded-lg border p-2.5 text-sm', option.chosen && 'border-tone-ok bg-tone-ok-soft/30')}
                data-option={option.id}
                data-chosen={option.chosen ? 'true' : undefined}
              >
                <span className="flex items-center gap-1.5 font-medium">
                  {option.chosen && <CheckCircle2Icon className="size-4 text-tone-ok-foreground" aria-label="chosen" />}
                  {option.label}
                </span>
                <Prose text={option.summary} className="markdown-quiet" />
                <List label="Pros" items={option.pros} />
                <List label="Cons" items={option.cons} />
              </div>
            ))}
          </div>
          <Prose text={`**Decision:** ${decision.decision}`} className="markdown-quiet text-sm" />
          <List label="Consequences" items={decision.consequences} />
        </Item>
      ))}
    </Section>
  )
}

function Risks({ doc, ...commentable }: Commentable & { readonly doc: Architecture }) {
  return (
    <div className="flex flex-col gap-6">
      <Section section="risks" {...commentable}>
        {doc.risks.length === 0 && <EmptyNote>No risks recorded.</EmptyNote>}
        {doc.risks.map((risk) => (
          <Item
            key={risk.id}
            section="risks"
            id={risk.id}
            title={risk.risk}
            meta={
              <>
                <Chip tone={LEVEL_TONE[risk.likelihood] ?? 'idle'}>likelihood {risk.likelihood}</Chip>
                <Chip tone={LEVEL_TONE[risk.impact] ?? 'idle'}>impact {risk.impact}</Chip>
                {risk.components.length > 0 && <Ids ids={risk.components} />}
              </>
            }
            {...commentable}
          >
            <Prose text={`**Mitigation:** ${risk.mitigation}`} className="markdown-quiet text-sm" />
          </Item>
        ))}
      </Section>
      <Section section="open_questions" {...commentable}>
        {doc.open_questions.length === 0 && <EmptyNote>No open questions.</EmptyNote>}
        {doc.open_questions.map((question) => (
          <Item
            key={question.id}
            section="open_questions"
            id={question.id}
            title={question.question}
            meta={
              <>
                {question.owner !== undefined && <span className="text-muted-foreground">owner {question.owner}</span>}
                {question.blocks.length > 0 && (
                  <span className="flex items-center gap-1 text-muted-foreground">
                    blocks <Ids ids={question.blocks} />
                  </span>
                )}
              </>
            }
            {...commentable}
          >
            {question.default !== undefined && <Prose text={`**Until answered:** ${question.default}`} className="markdown-quiet text-sm" />}
          </Item>
        ))}
      </Section>
      {doc.traceability.length > 0 && (
        <Section section="traceability" {...commentable}>
          <Table>
            <TableBody>
              {doc.traceability.map((trace, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <Chip tone="idle">{trace.source}</Chip>
                  </TableCell>
                  <TableCell className="text-sm">{trace.ref}</TableCell>
                  <TableCell>
                    <span className="flex flex-wrap gap-1">
                      <Ids ids={trace.addressed_by} />
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}
    </div>
  )
}

function IssueList({ issues }: { readonly issues: ArchitectureViewResponse['issues'] }) {
  if (issues.length === 0) return <EmptyNote>No issues.</EmptyNote>
  return (
    <Card className="gap-1 px-4 py-3" data-issues>
      <Hint className="text-xs">
        What <code className="font-mono">vinta-ai-maestro architecture validate</code> reports. The agent fixes these before it can
        finish.
      </Hint>
      <ul className="flex flex-col gap-1 text-sm">
        {issues.map((issue, i) => (
          <li key={i}>
            <code className="font-mono text-xs">{issue.path === '' ? '/' : issue.path}</code> {issue.message}
          </li>
        ))}
      </ul>
    </Card>
  )
}
