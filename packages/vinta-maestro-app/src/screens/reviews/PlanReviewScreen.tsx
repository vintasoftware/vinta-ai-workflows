/**
 * Reviewing a plan on the phone (SPEC §19): the plan's Markdown cut at its headings, comments
 * anchored to a section, the conversation with the agent that wrote it, and the approval. The web
 * page's graph, gates and schedule stay on the computer; the Markdown is the contract being approved.
 *
 * The route's `id` is the plan's workflow id. The review is polled; the plan itself is re-read only
 * when the review's stamp of its files moves, which is how an edit the agent makes shows up.
 */
import { Stack, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo } from 'react'
import { View } from 'react-native'

import type { Anchor } from '../../../../vinta-ai-maestro/src/review/document.ts'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { Badge } from '@/ui/controls'
import { EmptyState, ErrorState, Screen } from '@/ui/layout'
import { SkeletonRows } from '@/ui/lists'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'
import { isForbidden, isMissing, planAnchorKey, planAnchorLabel, refusalText, runReviewAction, splitMarkdown, type ReviewAction } from './model'
import { IssueList, ReviewWorkspace, type DocSection } from './parts'

const POLL_MS = 4_000
const WHOLE: Anchor = { kind: 'plan' }

export default function PlanReviewScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const view = useDaemonQuery(['plans', id, 'view'], (c) => c.plans.view(id), { enabled: id !== '' })
  const review = useDaemonQuery(['plans', id, 'review'], (c) => c.plans.review(id), { enabled: id !== '', refetchInterval: POLL_MS })
  const mutation = useDaemonMutation((c, action: ReviewAction<Anchor>) => runReviewAction(c.plans, id, action), [['plans', id, 'review'], ['plans']])

  const reviewStamp = review.data?.stamp
  const viewStamp = view.data?.stamp
  const refetchView = view.refetch
  useEffect(() => {
    if (reviewStamp !== undefined && viewStamp !== undefined && reviewStamp !== viewStamp) void refetchView()
  }, [reviewStamp, viewStamp, refetchView])

  const split = useMemo(() => (view.data?.plan == null ? null : splitMarkdown(view.data.plan.markdown, 3)), [view.data?.plan])
  const sections = useMemo<DocSection<Anchor>[]>(
    () =>
      (split?.sections ?? []).map((s) => ({
        key: s.id,
        title: s.title,
        depth: s.depth,
        body: s.markdown.split('\n').slice(1).join('\n').trim(),
        anchor: { kind: 'section', section: s.id, heading: s.title },
      })),
    [split],
  )

  const title = view.data?.plan?.title ?? id
  const header = <Stack.Screen options={{ title: title === '' ? 'Plan' : title }} />

  if (view.data === undefined) {
    if (view.isError) {
      return (
        <Screen>
          {header}
          {isForbidden(view.error) ? (
            <EmptyState icon="computer" title="Use the computer" body="This device isn’t allowed to open this plan. Review it on maestro’s page." />
          ) : isMissing(view.error) ? (
            <EmptyState icon="plan" title="This plan isn’t there any more" body="It may have been moved or deleted from the plans folder." />
          ) : (
            <ErrorState title="Couldn’t load the plan" body={refusalText(view.error, 'plan')} onRetry={() => void view.refetch()} />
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
  const workflow = data.workflow
  const waves = Object.values(data.waves)
  const waveCount = waves.length === 0 ? 0 : Math.max(...waves)
  const documentPath = (review.data?.path ?? `${id}.review.json`).replace(/\.review\.json$/, '.workflow.json')

  const intro = (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Badge tone={!data.valid ? 'error' : data.warnings.length > 0 ? 'attention' : 'ok'} label={!data.valid ? `${data.issues.length} issue${data.issues.length === 1 ? '' : 's'}` : data.warnings.length > 0 ? `Valid · ${data.warnings.length} warning${data.warnings.length === 1 ? '' : 's'}` : 'Valid'} />
        {workflow !== null && <Badge tone="idle" label={`${workflow.nodes.length} phases · ${waveCount} ${waveCount === 1 ? 'wave' : 'waves'}`} />}
        {review.data?.review.status === 'approved' && <Badge tone="ok" label="Approved" />}
      </View>
      {data.plan !== null && (
        <Text variant="mono" color="muted" selectable numberOfLines={2}>
          {data.plan.ref}
        </Text>
      )}
      <IssueList tone="error" title="The plan has issues" issues={data.issues} />
      <IssueList tone="attention" title="Worth reading before it runs" issues={data.warnings} />
      {data.plan === null && <EmptyState icon="plan" title="No plan document" body="The workflow names no plan Markdown this screen can show. Its graph and gates are on maestro’s page." />}
      {split !== null && split.preamble !== '' && <Markdown source={split.preamble} />}
    </View>
  )

  return (
    <>
      {header}
      {review.isError && review.data === undefined ? (
        <Screen onRefresh={() => Promise.all([view.refetch(), review.refetch()])}>
          {intro}
          <ErrorState title="Couldn’t load the review" body={refusalText(review.error, 'plan')} onRetry={() => void review.refetch()} />
        </Screen>
      ) : (
        <ReviewWorkspace<Anchor>
          noun="plan"
          intro={intro}
          sections={sections}
          whole={WHOLE}
          review={review.data?.review ?? null}
          presence={review.data?.presence ?? null}
          documentPath={documentPath}
          anchorKey={planAnchorKey}
          label={planAnchorLabel}
          sectionOf={(anchor) => (anchor.kind === 'section' && sections.some((s) => s.key === anchor.section) ? anchor.section : null)}
          run={(action) => mutation.mutateAsync(action)}
          onRefresh={() => Promise.all([view.refetch(), review.refetch()])}
          approveBody="Approving tells the agent the review is done. Writing after approving reopens it. The plan is then ready to run from maestro’s page."
        />
      )}
    </>
  )
}
