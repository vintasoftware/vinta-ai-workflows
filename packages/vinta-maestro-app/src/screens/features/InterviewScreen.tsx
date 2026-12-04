/**
 * A session's interview (`/features/interview/[id]`, the session's id; SPEC §20, §21.2): the open
 * round to answer on the phone, or a submitted one to read back. Follows the server's state as the
 * page's `HostedInterview` does: the round on screen is the one picked, else the open one, else
 * the latest, and a new round opening replaces a picked old one.
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState, type ReactNode } from 'react'
import { ScrollView } from 'react-native'

import { useDaemonQuery } from '@/api/query'
import { Button, Chip } from '@/ui/controls'
import { EmptyState, ErrorState, Screen } from '@/ui/layout'
import { SkeletonRows } from '@/ui/lists'

import { RoundForm } from './interview-form'
import { codeOf, refusalText, sessionHref } from './model'

const STATE_POLL_MS = 3_000

export default function InterviewScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const state = useDaemonQuery(['authoring', id, 'interview', 'state'], (c) => c.authoring.interview(id).state(), { refetchInterval: STATE_POLL_MS })
  // The round the person went back to, and which round was open when they did.
  const [pinned, setPinned] = useState<{ readonly round: number; readonly since: number | null } | null>(null)
  const current = state.data?.current ?? null
  useEffect(() => {
    if (pinned === null || current === null || current === pinned.since || current === pinned.round) return
    setPinned(null)
  }, [current, pinned])

  const target = pinned?.round ?? current ?? state.data?.latest ?? null
  const summary = state.data?.rounds.find((r) => r.round === target)
  const readable = target !== null && summary !== undefined && summary.error === null
  // Re-read the round when it changes hands (answered, or fixed by the agent), not on every poll.
  const round = useDaemonQuery(['authoring', id, 'interview', 'round', target, summary?.answered ?? false], (c) => c.authoring.interview(id).round(target as number), { enabled: readable })
  const answers = useDaemonQuery(['authoring', id, 'interview', 'answers', target], (c) => c.authoring.interview(id).answers(target as number), {
    enabled: readable && summary?.answered === true,
  })
  const refresh = () => Promise.all([state.refetch(), round.refetch(), answers.refetch()])
  const back = <Button title="Back to the session" variant="outline" onPress={() => router.replace(sessionHref(id))} />

  const shell = (body: ReactNode) => (
    <Screen onRefresh={refresh}>
      <Stack.Screen options={{ title: 'Interview' }} />
      {body}
    </Screen>
  )

  if (state.isPending) return shell(<SkeletonRows count={5} />)
  if (state.data === undefined) {
    return shell(
      codeOf(state.error) === 'unknown_session' ? (
        <EmptyState icon="interview" title="No such session" body="It may have been purged on the computer." />
      ) : (
        <ErrorState title="Couldn’t reach the interview" body={refusalText(state.error)} onRetry={() => void state.refetch()} />
      ),
    )
  }
  if (target === null) {
    return shell(<EmptyState icon="interview" title="Waiting for the first round" body="The agent is preparing the interview. This screen updates on its own." action={back} />)
  }
  if (summary !== undefined && summary.error !== null) {
    return shell(
      <EmptyState
        icon="error"
        title={`Round ${target} can’t be shown`}
        body={`${summary.error === 'invalid_json' ? 'The round file is not valid JSON.' : 'The round file does not match the interview-round schema.'} Message the agent to fix it; this screen refreshes on its own.`}
        action={back}
      />,
    )
  }
  if (round.isPending || (summary?.answered === true && answers.isPending)) return shell(<SkeletonRows count={5} />)
  if (round.data === undefined) {
    return shell(<ErrorState title={`Couldn’t load round ${target}`} body={refusalText(round.error)} onRetry={() => void round.refetch()} />)
  }

  const rounds = state.data.rounds
  const picker =
    rounds.length > 1 ? (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {rounds.map((r) => (
          <Chip
            key={r.round}
            label={`Round ${r.round}${r.answered ? ' · submitted' : r.error !== null ? ' · invalid' : r.round === current ? ' · open' : ''}`}
            selected={r.round === target}
            onPress={() => setPinned({ round: r.round, since: current })}
          />
        ))}
      </ScrollView>
    ) : null

  return (
    <RoundForm
        key={`${round.data.interview.slug}:${round.data.round}:${summary?.answered === true ? 'submitted' : 'open'}`}
        sessionId={id}
        round={round.data}
        answered={summary?.answered === true}
        submitted={answers.data ?? null}
        current={current}
        picker={picker}
        onRefresh={refresh}
        onOpenRound={(n) => setPinned({ round: n, since: current })}
      />
  )
}
