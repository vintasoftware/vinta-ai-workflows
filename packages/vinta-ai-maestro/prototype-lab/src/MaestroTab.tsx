/**
 * The Maestro tab (SPEC §22.4): the conversation with the agent building this
 * prototype, in the viewer's own side panel.
 *
 * A message carries references to what the person is looking at. The ones on
 * stage — the screen, the picked component and comment, the frame — come
 * along unless dismissed; **Add** pins them so a message can point at several
 * screens; `@` offers the screens, the anchors on this screen and the
 * comments. The agent's replies are markdown, and their `prototype:` links
 * move the viewer.
 */
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Markdown, type PanelTabProps, type PrototypeLabApi } from 'vinta-prototype-lab'

import { createClient, type MaestroClient, MaestroRefused } from './client.ts'
import type { TabConfig } from './config.ts'
import { followLink, linkFor, linkTextParts, missingTarget, parsePrototypeLink, unnestLinks } from './links.ts'
import {
  type ChatEntry,
  MAX_MESSAGE_CHARS,
  MAX_REFERENCES,
  PACKAGE_NAME,
  type PrototypeReference,
  type PrototypeView,
  type SessionStatus,
} from './protocol.ts'
import {
  describeReference,
  type Mention,
  matchMentions,
  mentionCandidates,
  mergeReferences,
  referenceKey,
  stageReferences,
} from './references.ts'

type Tone = 'active' | 'attention' | 'ok' | 'error' | 'idle'

const STATUS: Readonly<Record<SessionStatus, { readonly tone: Tone; readonly label: string }>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'The agent is working' },
  awaiting_answers: { tone: 'attention', label: 'Waiting for interview answers in maestro' },
  awaiting_review: { tone: 'attention', label: 'In review' },
  awaiting_feedback: { tone: 'ok', label: 'Waiting for you' },
  interrupted: { tone: 'attention', label: 'Interrupted. Retry it from the session in maestro' },
  stalled: { tone: 'attention', label: 'Stalled. Retry it from the session in maestro' },
  done: { tone: 'ok', label: 'Approved. This session is done' },
  failed: { tone: 'error', label: 'Failed. See the session in maestro' },
  cancelled: { tone: 'idle', label: 'Discarded' },
}

const CLOSED: ReadonlySet<SessionStatus> = new Set(['done', 'failed', 'cancelled'])

/** The tab prototype-lab mounts, for the configuration the project's tabs module read. */
export function maestroTab(config: TabConfig | null): (props: PanelTabProps) => ReactElement {
  return function MaestroTab({ api }: PanelTabProps) {
    if (config === null) return <Outside />
    return <ConnectedTab api={api} config={config} />
  }
}

function Outside() {
  return (
    <div className="mpl" data-maestro="outside">
      <p className="mpl-note">
        This viewer was not started by maestro, so there is no agent to talk to here. Start a
        prototype session from a finished spec in maestro's <strong>New feature</strong> page, then
        use its <strong>Open prototype</strong> link.
      </p>
    </div>
  )
}

export interface ConnectedTabProps {
  readonly api: PrototypeLabApi
  readonly config: TabConfig
  /** Injected for tests. */
  readonly client?: MaestroClient
}

export function ConnectedTab({ api, config, client: injected }: ConnectedTabProps) {
  const client = useMemo(() => injected ?? createClient(config), [injected, config])
  const [view, setView] = useState<PrototypeView | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(
    () =>
      client.follow(
        (next) => {
          setView(next)
          setProblem(null)
        },
        (error) => setProblem(error instanceof MaestroRefused ? error.code : 'unreachable'),
      ),
    [client],
  )

  if (problem === 'protocol_mismatch') {
    return (
      <div className="mpl" data-maestro="mismatch">
        <p className="mpl-note" data-tone="error">
          This tab and the running maestro speak different versions. Update{' '}
          <code>{PACKAGE_NAME}</code> in this project’s devDependencies to the maestro release you run,
          then restart the prototype server from maestro.
        </p>
      </div>
    )
  }
  if (view === null) {
    return (
      <div className="mpl" data-maestro="loading">
        <p className="mpl-status">
          {problem === null
            ? 'Connecting to maestro…'
            : 'Cannot reach maestro. Is its ui still running?'}
        </p>
      </div>
    )
  }

  const closed = CLOSED.has(view.status) || view.approved_at !== null
  const status = STATUS[view.status] ?? { tone: 'idle' as const, label: view.status }
  return (
    <div className="mpl" data-maestro="connected" data-status={view.status}>
      <p className="mpl-status" data-field="status">
        <span className="mpl-dot" data-tone={status.tone} aria-hidden="true" />
        <span>
          {view.approved_at !== null && !CLOSED.has(view.status)
            ? 'Approved. The agent is closing the session'
            : status.label}
        </span>
        {view.queued > 0 && (
          <span data-field="queued">
            · {view.queued} message{view.queued === 1 ? '' : 's'} queued
          </span>
        )}
      </p>
      {problem !== null && (
        <p className="mpl-note" data-tone="error" data-field="problem">
          {problem === 'unreachable'
            ? 'Lost touch with maestro; retrying.'
            : `Maestro refused: ${problem}`}
        </p>
      )}
      <Conversation api={api} chat={view.chat} />
      {!closed && (
        <Composer api={api} client={client} onSent={(entry) => setView(appended(view, entry))} />
      )}
      {!closed && view.status !== 'awaiting_answers' && (
        <Approve client={client} onProblem={setProblem} />
      )}
    </div>
  )
}

/** The view with a message the daemon just accepted, before the stream says so. */
function appended(view: PrototypeView, entry: ChatEntry): PrototypeView {
  if (view.chat.some((existing) => existing.id === entry.id)) return view
  return { ...view, chat: [...view.chat, entry], queued: view.queued + 1 }
}

function Conversation({
  api,
  chat,
}: {
  readonly api: PrototypeLabApi
  readonly chat: readonly ChatEntry[]
}) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (chat.length > 0) end.current?.scrollIntoView?.({ block: 'end' })
  }, [chat.length])
  if (chat.length === 0) {
    return (
      <p className="mpl-hint">
        No messages yet. Point at something on the screen and tell the agent what to change.
      </p>
    )
  }
  return (
    <div className="mpl-chat" data-field="chat">
      {chat.map((entry) => (
        <div key={entry.id} className="mpl-entry" data-from={entry.from} data-entry={entry.id}>
          <div className="mpl-who">{entry.from === 'agent' ? 'Agent' : 'You'}</div>
          {entry.from === 'agent' ? (
            <Reply api={api} text={entry.text} />
          ) : (
            <>
              <div className="mpl-text">{entry.text}</div>
              {entry.references.length > 0 && (
                <div className="mpl-chips">
                  {entry.references.map((reference) => (
                    <button
                      key={referenceKey(reference)}
                      type="button"
                      className="mpl-chip"
                      data-reference={reference.type}
                      title="Show it"
                      onClick={() => follow(api, linkFor(reference))}
                    >
                      <span className="mpl-chip-label">{describeReference(reference)}</span>
                    </button>
                  ))}
                </div>
              )}
              {entry.problems.length > 0 && (
                <div className="mpl-hint">
                  Sent with {entry.problems.length} problem{entry.problems.length === 1 ? '' : 's'}{' '}
                  from the Problems tab
                </div>
              )}
            </>
          )}
        </div>
      ))}
      <div ref={end} />
    </div>
  )
}

function follow(api: PrototypeLabApi, link: ReturnType<typeof linkFor>): void {
  if (!followLink(api, link))
    api.showToast(`Not in the prototype: ${missingTarget(api, link) ?? 'unknown target'}`)
}

/**
 * Renders the emphasis in a link's text, which `Markdown` leaves as markers.
 *
 * Done on the DOM because `Markdown` is prototype-lab's and gives a link's
 * text as one string. That is also what makes it safe beside React: a host
 * element with a string child is updated by setting its `textContent`, which
 * replaces what this put there, and the effect runs again after every render.
 */
function emphasize(anchor: HTMLAnchorElement): void {
  if (anchor.childElementCount > 0) return
  const parts = linkTextParts(anchor.textContent ?? '')
  if (parts.every((part) => part.kind === 'text')) return
  anchor.replaceChildren(
    ...parts.map((part) => {
      if (part.kind === 'text') return document.createTextNode(part.text)
      const element = document.createElement(part.kind)
      element.textContent = part.text
      return element
    }),
  )
}

/** An agent's reply: prototype-lab's own markdown, with `prototype:` links that move the viewer. */
function Reply({ api, text }: { readonly api: PrototypeLabApi; readonly text: string }) {
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    for (const anchor of box.current?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? []) {
      emphasize(anchor)
      const href = anchor.getAttribute('href') ?? ''
      const link = parsePrototypeLink(href)
      if (link === null) {
        if (/^https?:/.test(href)) {
          anchor.target = '_blank'
          anchor.rel = 'noreferrer noopener'
        }
        continue
      }
      const missing = missingTarget(api, link)
      if (missing === null) {
        anchor.removeAttribute('data-missing')
        anchor.title = 'Show it'
      } else {
        anchor.setAttribute('data-missing', '')
        anchor.title = `Not in the prototype: ${missing}`
      }
    }
  })

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const anchor = (event.target as Element).closest?.('a[href]')
    const href = anchor?.getAttribute('href') ?? ''
    if (/^https?:/.test(href)) return
    // Anything else is either ours or something that should not navigate the viewer away.
    event.preventDefault()
    const link = parsePrototypeLink(href)
    if (link !== null) follow(api, link)
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the links inside are the controls; this only routes their clicks.
    <div ref={box} className="mpl-reply" onClick={onClick}>
      <Markdown source={unnestLinks(text)} />
    </div>
  )
}

function Composer({
  api,
  client,
  onSent,
}: {
  readonly api: PrototypeLabApi
  readonly client: MaestroClient
  readonly onSent: (entry: ChatEntry) => void
}) {
  const [text, setText] = useState('')
  const [pinned, setPinned] = useState<PrototypeReference[]>([])
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [mention, setMention] = useState<{ readonly query: string; readonly at: number } | null>(
    null,
  )
  const [highlight, setHighlight] = useState(0)
  const box = useRef<HTMLTextAreaElement>(null)
  // Where the caret sat after the space a picked mention left, until the next edit.
  const spaced = useRef<number | null>(null)

  const pinnedKeys = useMemo(() => new Set(pinned.map(referenceKey)), [pinned])
  const stage = stageReferences(api).filter(
    (reference) =>
      !dismissed.has(referenceKey(reference)) && !pinnedKeys.has(referenceKey(reference)),
  )
  const references = mergeReferences(pinned, stage).slice(0, MAX_REFERENCES)
  const matches = useMemo(
    () => (mention === null ? [] : matchMentions(mentionCandidates(api), mention.query)),
    [api, mention],
  )

  const readMention = (value: string, caret: number): void => {
    const found = /(^|\s)@([\w.~/-]*)$/.exec(value.slice(0, caret))
    setMention(
      found === null ? null : { query: found[2] ?? '', at: caret - (found[2]?.length ?? 0) - 1 },
    )
    setHighlight(0)
  }

  const choose = (picked: Mention): void => {
    if (mention === null) return
    // Replace exactly the `@query` that was matched, wherever the caret is now,
    // and leave one space after it: the one already there, or a new one.
    const end = mention.at + 1 + mention.query.length
    const rest = text.slice(end)
    const next = `${text.slice(0, mention.at)}@${picked.token}${/^\s/.test(rest) ? '' : ' '}${rest}`
    const at = mention.at + picked.token.length + 2
    setText(next)
    setPinned((current) => mergeReferences(current, [picked.reference]))
    setMention(null)
    spaced.current = at
    requestAnimationFrame(() => place(at))
  }

  const place = (at: number): void => {
    box.current?.focus()
    box.current?.setSelectionRange(at, at)
  }

  const onChange = (value: string, caret: number): void => {
    const after = spaced.current
    spaced.current = null
    // A space typed (or pasted) straight after a picked mention is the one it
    // already has: whatever went in at that spot loses one leading space.
    const head = text.slice(0, after ?? 0)
    const tail = text.slice(after ?? 0)
    const inserted =
      after !== null && value.length > text.length && value.startsWith(head) && value.endsWith(tail)
        ? value.slice(after, value.length - tail.length)
        : ''
    if (after !== null && inserted.startsWith(' ')) {
      const next = `${head}${inserted.slice(1)}${tail}`
      const at = caret - 1
      setText(next)
      readMention(next, at)
      requestAnimationFrame(() => place(at))
      return
    }
    setText(value)
    readMention(value, caret)
  }

  const send = useCallback(async (): Promise<void> => {
    const body = text.trim()
    if (body === '' || sending) return
    setSending(true)
    setFailure(null)
    try {
      const entry = await client.send({
        text: body,
        references,
        problems: api.prototype.issues.slice(0, 50),
      })
      onSent(entry)
      setText('')
      setPinned([])
      setDismissed(new Set())
    } catch (error) {
      setFailure(error instanceof MaestroRefused ? error.code : 'unreachable')
    } finally {
      setSending(false)
    }
  }, [api, client, onSent, references, sending, text])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (matches.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setHighlight((current) => (current + step + matches.length) % matches.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = matches[highlight]
        if (picked !== undefined) choose(picked)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMention(null)
        return
      }
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void send()
    }
    // The viewer's own single-key shortcuts must not fire while typing here.
    event.stopPropagation()
  }

  return (
    <form
      className="mpl-composer"
      data-field="composer"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      {references.length > 0 && (
        <div className="mpl-chips" data-field="references">
          {references.map((reference) => {
            const key = referenceKey(reference)
            const onStage = !pinnedKeys.has(key)
            return (
              <span
                key={key}
                className="mpl-chip"
                data-reference={reference.type}
                {...(onStage ? { 'data-stage': '' } : {})}
              >
                <span className="mpl-chip-label" title={onStage ? 'On stage now' : 'Added'}>
                  {describeReference(reference)}
                </span>
                <button
                  type="button"
                  className="mpl-chip-remove"
                  aria-label={`Leave out ${describeReference(reference)}`}
                  onClick={() => {
                    if (onStage) setDismissed((current) => new Set([...current, key]))
                    else
                      setPinned((current) =>
                        current.filter((candidate) => referenceKey(candidate) !== key),
                      )
                  }}
                >
                  ×
                </button>
              </span>
            )
          })}
        </div>
      )}
      {matches.length > 0 && (
        <div className="mpl-mentions" role="listbox" aria-label="Mention" data-field="mentions">
          {matches.map((candidate, index) => (
            <button
              key={`${candidate.kind}:${candidate.token}`}
              type="button"
              role="option"
              aria-selected={index === highlight}
              className="mpl-mention"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(candidate)}
            >
              <span className="mpl-mention-kind">{candidate.kind}</span>
              <span>{candidate.label}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={box}
        className="mpl-textarea"
        data-field="message"
        aria-label="Message to the agent"
        placeholder="What should change? Type @ to point at a screen, an element or a comment."
        value={text}
        maxLength={MAX_MESSAGE_CHARS}
        onChange={(event) => onChange(event.target.value, event.target.selectionStart)}
        onKeyDown={onKeyDown}
      />
      {failure !== null && (
        <p className="mpl-note" data-tone="error">
          Not sent: {failure === 'unreachable' ? 'maestro did not answer' : failure}
        </p>
      )}
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-action="add-reference"
          title="Keep what is on stage in this message, then go and pick something else"
          disabled={stage.length === 0}
          onClick={() => setPinned((current) => mergeReferences(current, stage))}
        >
          Add
        </button>
        <span className="mpl-spacer" />
        <span className="mpl-hint">⌘/Ctrl + Enter</span>
        <button
          type="submit"
          className="mpl-button"
          data-variant="primary"
          data-action="send"
          disabled={sending || text.trim() === ''}
        >
          Send
        </button>
      </div>
    </form>
  )
}

function Approve({
  client,
  onProblem,
}: {
  readonly client: MaestroClient
  readonly onProblem: (code: string) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!confirming) {
    return (
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-action="approve"
          onClick={() => setConfirming(true)}
        >
          Approve prototype
        </button>
      </div>
    )
  }
  return (
    <div className="mpl-note" data-field="confirm-approve">
      <p>
        The agent marks the prototype agreed and the session ends. Further changes then start a new
        session.
      </p>
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-variant="primary"
          data-action="confirm-approve"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await client.approve()
            } catch (error) {
              onProblem(error instanceof MaestroRefused ? error.code : 'unreachable')
            } finally {
              setBusy(false)
              setConfirming(false)
            }
          }}
        >
          Approve
        </button>
        <button type="button" className="mpl-button" onClick={() => setConfirming(false)}>
          Cancel
        </button>
      </div>
    </div>
  )
}
