/**
 * `vinta-ai-maestro review` — the agent's half of a plan review (§19).
 *
 * A person reviews a plan on the review page: reads it, walks its graph, reads
 * the prompts each phase will send, comments, and chats. The agent that wrote
 * the plan is on the other end of that chat, and these are the three things it
 * does there:
 *
 *   review open <workflow.json>    serve the page and print its URL
 *   review wait <workflow.json>    block until the person says something
 *   review reply <workflow.json>   answer, in the chat or on a comment thread
 *
 * `wait` and `reply` never talk to a daemon. They read and write the review
 * file (`ai-plans/<feature>/<id>.review.json`) under the same lock the page's daemon
 * uses, so they work whichever process is serving the page — or none, for an
 * agent answering comments somebody committed yesterday. That is also what
 * makes this harness-agnostic: any agent that can run a shell command can sit
 * in this loop, and none needs a tool of its own for it.
 *
 * `wait` exits after `--timeout` seconds with `{"kind":"timeout"}` rather than
 * blocking for ever, because the agents running it have a ceiling on how long
 * one command may take. The loop around it is the agent's: wait, act, reply,
 * wait again — until the person approves the plan.
 *
 * The same three commands review an architecture (§23): given an
 * `<id>.architecture.json` instead of a workflow, they use the
 * `<id>.architecture-review.json` beside it and the architecture's page.
 *
 * A plan has one listener. While a maestro-hosted session is its reviewer
 * (§21.4), `wait` is refused `hosted_listener`: two listeners would split the
 * person's messages between them. `--take-over` ends that session and listens
 * here instead.
 */
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { takeOverReview } from '../authoring/record.ts'
import {
  addReply,
  deliver,
  idField,
  repoRelative,
  postMessage,
  ReviewRefusal,
  setCommentStatus,
  storeForDocument,
  undelivered,
  type AnyReview,
  type AnySubject,
  type ReviewStore,
} from '../review/index.ts'
import { FAILED, OK, USAGE, type Io } from './io.ts'
import { serveCommand, type ServeDeps } from './serve.ts'
import { liveUis } from './ui-record.ts'

export const REVIEW_USAGE = `usage: vinta-ai-maestro review open  <document> [--repo <dir>] [--host <host>] [--port <n>]
       vinta-ai-maestro review wait  <document> [--repo <dir>] [--timeout <seconds>] [--take-over]
       vinta-ai-maestro review reply <document> --message <text|-> [--comment <id> [--resolve]]
                                     [--as <name>] [--repo <dir>]

  <document> is a plan's <id>.workflow.json or an architecture's
  <id>.architecture.json. The agent's side of a plan review (or an
  architecture's: the same loop, with "architecture_id" for "workflow_id"). A person reads the plan on the review
  page — its graph, each phase's prompts and gates — comments on it and chats
  with the agent that wrote it. The agent answers through these commands.

  open   Serve the browser UI, as \`ui\` does, and print the URL of this plan's
         review page. Runs until interrupted; start it in the background.
  wait   Block until the person sends something, then print it as one JSON
         object on stdout and mark it delivered:
           {"kind": "messages" | "approved" | "timeout", "workflow_id",
            "review_path", "status", "messages": [{"id", "body",
            "comments": [{"id", "where", "anchor", "quote", "body", "replies"}]}]}
         "approved" means the person approved the plan: stop waiting.
         "timeout" means nothing arrived: run wait again.
         --timeout defaults to 110 seconds, under a two-minute command limit.
         Refused (hosted_listener) while a maestro-hosted session reviews
         this plan; --take-over ends that session and listens here.
  reply  Answer. Without --comment the text goes to the chat; with it, onto
         that comment's thread, and --resolve also marks the thread resolved.
         --message - reads the text from stdin. --as names the agent
         (claude-code, codex, …) in the conversation.

  --repo <dir>   The project. Defaults to the current directory. The review
                 itself is the file beside the document: <id>.review.json,
                 or <id>.architecture-review.json for an architecture.`

const DEFAULT_TIMEOUT_S = 110
const POLL_MS = 500
const HEARTBEAT_MS = 3_000

export interface ReviewDeps {
  /** Passed through to `serve` by `review open`. */
  readonly serve?: ServeDeps
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly stdin?: () => Promise<string>
}

export async function reviewCommand(
  argv: readonly string[],
  io: Io,
  deps: ReviewDeps = {},
): Promise<number> {
  const [sub, ...rest] = argv
  switch (sub) {
    case 'open':
      return await openCommand(rest, io, deps)
    case 'wait':
      return await waitCommand(rest, io, deps)
    case 'reply':
      return await replyCommand(rest, io, deps)
    default:
      io.err(REVIEW_USAGE)
      return USAGE
  }
}

interface Target {
  readonly repoDir: string
  readonly id: string
  readonly path: string
  readonly subject: AnySubject
  readonly store: ReviewStore<AnyReview>
}

/** The document named on the command line, and the review store beside it. */
function targetOf(path: string, repo: string | undefined, io: Io): Target | null {
  const file = resolve(path)
  const repoDir = resolve(repo ?? process.cwd())
  const found = storeForDocument(file, join(repoDir, '.vinta-ai-maestro'))
  if (found === null) {
    io.err(`vinta-ai-maestro: ${path} is not a <id>.workflow.json or <id>.architecture.json file`)
    return null
  }
  return { repoDir, id: found.id, path, subject: found.subject, store: found.store }
}

async function openCommand(argv: readonly string[], io: Io, deps: ReviewDeps): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { repo: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' } },
      allowPositionals: true,
    })
  } catch {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  const path = parsed.positionals[0]
  if (path === undefined || parsed.positionals.length > 1) {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  const target = targetOf(path, parsed.values.repo, io)
  if (target === null) return USAGE

  // A project has one `ui` (`claimUi`), and the page is one of its routes. So
  // when one is up, the review is already served: the person opens the route
  // there, under the URL they already hold, and nothing new is started.
  const fragment = target.subject.fragment(target.id)
  const serving = liveUis(target.repoDir)[0]
  if (serving !== undefined) {
    io.out(
      `vinta-ai-maestro: the ui already running for this project (pid ${serving.pid}) serves this review. ` +
        `Tell the person to open ${fragment} in that maestro page: the URL it printed, with this route in place ` +
        'of its #/… part. No new URL is printed, because that ui holds the token.',
    )
    return OK
  }

  const forwarded = ['--repo', target.repoDir]
  if (parsed.values.host !== undefined) forwarded.push('--host', parsed.values.host)
  if (parsed.values.port !== undefined) forwarded.push('--port', parsed.values.port)
  return await serveCommand(forwarded, io, { ...deps.serve, fragment })
}

async function waitCommand(argv: readonly string[], io: Io, deps: ReviewDeps): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { repo: { type: 'string' }, timeout: { type: 'string' }, 'take-over': { type: 'boolean' } },
      allowPositionals: true,
    })
  } catch {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  const path = parsed.positionals[0]
  if (path === undefined || parsed.positionals.length > 1) {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  const timeoutS = parsed.values.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(parsed.values.timeout)
  if (!Number.isFinite(timeoutS) || timeoutS < 0 || timeoutS > 24 * 3600) {
    io.err('vinta-ai-maestro: --timeout must be a number of seconds')
    return USAGE
  }
  const target = targetOf(path, parsed.values.repo, io)
  if (target === null) return USAGE

  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const { store } = target

  const hosted = store.hosted()
  if (hosted !== null) {
    if (parsed.values['take-over'] !== true) {
      io.err(
        `vinta-ai-maestro: hosted_listener — maestro session ${hosted.session} is this ${target.subject.noun}'s reviewer. ` +
          'Answer on the review page, or pass --take-over to end that session and listen here.',
      )
      return FAILED
    }
    const at = new Date(now()).toISOString()
    takeOverReview(join(target.repoDir, '.vinta-ai-maestro'), hosted.session, at)
    store.release(hosted.session, at)
    io.err(`vinta-ai-maestro: took the review over from maestro session ${hosted.session}`)
  }
  const since = new Date(now()).toISOString()
  const deadline = now() + timeoutS * 1000
  let lastBeat = Number.NEGATIVE_INFINITY

  try {
    for (;;) {
      if (now() - lastBeat >= HEARTBEAT_MS) {
        store.heartbeat(since, new Date(now()).toISOString())
        lastBeat = now()
      }
      const current = store.read()
      if (!current.ok) {
        io.err(`vinta-ai-maestro: ${store.path} is not a valid review — fix or remove it`)
        return FAILED
      }
      if (undelivered(current.review).length > 0) {
        const handed = deliver(
          store,
          { id: target.id, reviewPath: repoRelative(target.repoDir, store.path), subject: target.subject },
          new Date(now()).toISOString(),
        )
        if (handed !== null) {
          io.out(JSON.stringify(handed))
          return OK
        }
      }
      if (now() >= deadline) {
        io.out(
          JSON.stringify({
            kind: 'timeout',
            ...idField({ id: target.id, reviewPath: '', subject: target.subject }),
            review_path: repoRelative(target.repoDir, store.path),
            status: current.review.status,
            messages: [],
          }),
        )
        return OK
      }
      await sleep(POLL_MS)
    }
  } catch (error) {
    if (error instanceof ReviewRefusal) {
      io.err(`vinta-ai-maestro: the review could not be updated (${error.code})`)
      return FAILED
    }
    throw error
  } finally {
    store.leave(new Date(now()).toISOString())
  }
}

async function replyCommand(argv: readonly string[], io: Io, deps: ReviewDeps): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string' },
        message: { type: 'string', short: 'm' },
        comment: { type: 'string' },
        resolve: { type: 'boolean' },
        as: { type: 'string' },
      },
      allowPositionals: true,
    })
  } catch {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  const path = parsed.positionals[0]
  const raw = parsed.values.message
  if (path === undefined || parsed.positionals.length > 1 || raw === undefined) {
    io.err(REVIEW_USAGE)
    return USAGE
  }
  if (parsed.values.resolve === true && parsed.values.comment === undefined) {
    io.err('vinta-ai-maestro: --resolve needs --comment <id>')
    return USAGE
  }
  const target = targetOf(path, parsed.values.repo, io)
  if (target === null) return USAGE

  const body = raw === '-' ? await (deps.stdin ?? readStdin)() : raw
  if (body.trim() === '') {
    io.err('vinta-ai-maestro: --message is empty')
    return USAGE
  }
  const author = {
    kind: 'agent' as const,
    ...(parsed.values.as === undefined ? {} : { name: parsed.values.as }),
  }
  const now = new Date((deps.now ?? Date.now)()).toISOString()
  const commentId = parsed.values.comment

  try {
    target.store.update((review) => {
      if (commentId === undefined) return postMessage(review, { body, author }, now)
      const replied = addReply(review, commentId, { body, author }, now)
      return parsed.values.resolve === true ? setCommentStatus(replied, commentId, 'resolved', now) : replied
    })
  } catch (error) {
    if (error instanceof ReviewRefusal) {
      io.err(`vinta-ai-maestro: the reply was not recorded (${error.code})`)
      return FAILED
    }
    throw error
  }
  io.out(commentId === undefined ? 'replied in the conversation' : `replied on ${commentId}`)
  return OK
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}
