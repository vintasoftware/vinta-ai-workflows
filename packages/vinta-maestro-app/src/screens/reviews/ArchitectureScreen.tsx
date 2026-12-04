/**
 * Reviewing an architecture on the phone (SPEC §23), the same way as a plan: the document by
 * section, comments anchored to a section or to one of its items, the conversation, the approval.
 *
 * The document is maestro's own Markdown rendering of the `.architecture.json` (`render.ts`, the
 * file a reader on the code host sees), cut at its headings. Diagrams are Mermaid source with a
 * "Diagram" label; they are drawn on the computer. The route's `id` is the architecture id.
 */
import { Stack, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo } from 'react'
import { View } from 'react-native'

import { ARCHITECTURE_SECTIONS, SECTION_TITLES, itemsOf, type Architecture, type ArchitectureSection } from '../../../../vinta-ai-maestro/src/architecture/document.ts'
import { renderArchitecture } from '../../../../vinta-ai-maestro/src/architecture/render.ts'
import type { ArchitectureAnchor } from '../../../../vinta-ai-maestro/src/review/document.ts'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { Badge } from '@/ui/controls'
import { EmptyState, ErrorState, Screen } from '@/ui/layout'
import { SkeletonRows } from '@/ui/lists'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'
import { architectureAnchorKey, architectureAnchorLabel, isForbidden, isMissing, refusalText, runReviewAction, splitMarkdown, type ReviewAction } from './model'
import { IssueList, ReviewWorkspace, type DocSection } from './parts'

const POLL_MS = 4_000
const WHOLE: ArchitectureAnchor = { kind: 'architecture' }
const BY_TITLE = new Map<string, ArchitectureSection>(ARCHITECTURE_SECTIONS.map((s) => [SECTION_TITLES[s], s]))

/** The rendered document cut into sections, each `###` item anchored by the id its heading carries. */
function sectionsOf(doc: Architecture): { readonly preamble: string; readonly sections: DocSection<ArchitectureAnchor>[] } {
  const markdown = renderArchitecture(doc)
    .split('\n')
    .filter((line) => !line.startsWith('<!--'))
    .join('\n')
  const { preamble, sections } = splitMarkdown(markdown, 3)
  const known = new Set(itemsOf(doc).map((item) => item.id))
  const out: DocSection<ArchitectureAnchor>[] = []
  let section: ArchitectureSection | null = null
  for (const s of sections) {
    const body = s.markdown.split('\n').slice(1).join('\n').trim()
    if (s.depth <= 2) {
      section = BY_TITLE.get(s.title) ?? null
      out.push({ key: s.id, title: s.title, depth: s.depth, body, anchor: section === null ? WHOLE : { kind: 'section', section } })
      continue
    }
    const id = /\(`([^`]+)`/.exec(s.title)?.[1] ?? /^([A-Za-z0-9][A-Za-z0-9_-]*)\.\s/.exec(s.title)?.[1]
    const anchor: ArchitectureAnchor =
      section === null ? WHOLE : id !== undefined && known.has(id) ? { kind: 'item', section, id } : { kind: 'section', section }
    out.push({ key: s.id, title: s.title, depth: s.depth, body, anchor })
  }
  // The document's own title is the screen's; the status line under it stays.
  return { preamble: preamble.replace(/^#\s+.*$/m, '').trim(), sections: out }
}

export default function ArchitectureScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const view = useDaemonQuery(['architectures', id, 'view'], (c) => c.architectures.view(id), { enabled: id !== '' })
  const review = useDaemonQuery(['architectures', id, 'review'], (c) => c.architectures.review(id), { enabled: id !== '', refetchInterval: POLL_MS })
  const mutation = useDaemonMutation((c, action: ReviewAction<ArchitectureAnchor>) => runReviewAction(c.architectures, id, action), [['architectures', id, 'review'], ['architectures']])

  const reviewStamp = review.data?.stamp
  const viewStamp = view.data?.stamp
  const refetchView = view.refetch
  useEffect(() => {
    if (reviewStamp !== undefined && viewStamp !== undefined && reviewStamp !== viewStamp) void refetchView()
  }, [reviewStamp, viewStamp, refetchView])

  const doc = view.data?.architecture ?? null
  const rendered = useMemo(() => (doc === null ? null : sectionsOf(doc)), [doc])
  const sections = rendered?.sections ?? []

  const title = doc?.title ?? id
  const header = <Stack.Screen options={{ title: title === '' ? 'Architecture' : title }} />

  if (view.data === undefined) {
    if (view.isError) {
      return (
        <Screen>
          {header}
          {isForbidden(view.error) ? (
            <EmptyState icon="computer" title="Use the computer" body="This device isn’t allowed to open this architecture. Review it on maestro’s page." />
          ) : isMissing(view.error) ? (
            <EmptyState icon="architecture" title="This architecture isn’t there any more" body="It may have been moved or deleted from the plans folder." />
          ) : (
            <ErrorState title="Couldn’t load the architecture" body={refusalText(view.error, 'architecture')} onRetry={() => void view.refetch()} />
          )}
        </Screen>
      )
    }
    return (
      <Screen>
        {header}
        <SkeletonRows count={6} />
      </Screen>
    )
  }

  const data = view.data
  const intro = (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Badge tone={data.valid ? 'ok' : 'error'} label={data.valid ? 'Valid' : `${data.issues.length} issue${data.issues.length === 1 ? '' : 's'}`} />
        {doc !== null && <Badge tone={doc.status === 'agreed' ? 'ok' : 'idle'} label={doc.status === 'agreed' ? 'Agreed' : 'Draft'} />}
        {doc !== null && <Badge tone="idle" label={`${doc.components.length} components · ${doc.decisions.length} decisions`} />}
      </View>
      <Text variant="mono" color="muted" selectable numberOfLines={2}>
        {data.path}
      </Text>
      <IssueList tone="error" title="The architecture has issues" issues={data.issues} />
      {doc !== null && !data.fresh && (
        <Text variant="footnote" color="muted">
          The Markdown beside it is out of date. The agent renders it again before it finishes.
        </Text>
      )}
      {doc === null && <EmptyState icon="architecture" title="The document doesn’t parse" body="The issues above say where. The agent has been told; its next turn fixes them." />}
      {rendered !== null && rendered.preamble !== '' && <Markdown source={rendered.preamble} variant="subhead" />}
    </View>
  )

  const label = (anchor: ArchitectureAnchor) => {
    if (anchor.kind === 'item' && doc !== null) {
      const heading = sections.find((s) => s.anchor.kind === 'item' && s.anchor.id === anchor.id)?.title
      if (heading !== undefined) return `${SECTION_TITLES[anchor.section]} · ${heading.replace(/`/g, '')}`
    }
    if (anchor.kind === 'diagram') {
      const diagram = doc?.diagrams.find((d) => d.id === anchor.id)
      if (diagram !== undefined) return `Diagram · ${diagram.title}`
    }
    return architectureAnchorLabel(anchor, SECTION_TITLES)
  }

  const sectionOf = (anchor: ArchitectureAnchor): string | null => {
    const key = architectureAnchorKey(anchor)
    const exact = sections.find((s) => architectureAnchorKey(s.anchor) === key)
    if (exact !== undefined) return exact.key
    if (anchor.kind === 'item') return sections.find((s) => s.anchor.kind === 'section' && s.anchor.section === anchor.section)?.key ?? null
    if (anchor.kind === 'diagram') return sections.find((s) => s.body.includes(`(\`${anchor.id}\`)`))?.key ?? null
    return null
  }

  return (
    <>
      {header}
      {review.isError && review.data === undefined ? (
        <Screen onRefresh={() => Promise.all([view.refetch(), review.refetch()])}>
          {intro}
          <ErrorState title="Couldn’t load the review" body={refusalText(review.error, 'architecture')} onRetry={() => void review.refetch()} />
        </Screen>
      ) : (
        <ReviewWorkspace<ArchitectureAnchor>
          noun="architecture"
          intro={intro}
          sections={sections}
          whole={WHOLE}
          review={review.data?.review ?? null}
          presence={review.data?.presence ?? null}
          documentPath={data.path}
          anchorKey={architectureAnchorKey}
          label={label}
          sectionOf={sectionOf}
          run={(action) => mutation.mutateAsync(action)}
          onRefresh={() => Promise.all([view.refetch(), review.refetch()])}
          approveBody="The agent sets the document’s status to agreed and renders the Markdown again. Generate plan then starts from it, and the plan must cover every new or changed component."
        />
      )}
    </>
  )
}
