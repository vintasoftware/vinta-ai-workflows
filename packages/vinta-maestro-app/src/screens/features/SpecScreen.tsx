/**
 * The spec a `create-spec` session wrote (`/features/spec/[id]`, the session's id), as Markdown,
 * and what it leads to (SPEC §21.3, §22.1, §23.1): **Generate plan**, and **Prototype** /
 * **Architecture** where the project has them. Each starts a session from the phone with the spec
 * session's harness and model. A spec has no approval of its own, and once its session is done it
 * takes no more messages, so changing it is done on the computer.
 */
import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useState } from 'react'
import { StyleSheet, Switch, View } from 'react-native'

import type { CreateSessionRequest } from '../../../../vinta-ai-maestro/src/authoring/wire.ts'
import { useDaemonMutation, useDaemonQuery } from '@/api/query'
import { useTheme } from '@/theme'
import { Button } from '@/ui/controls'
import { EmptyState, ErrorState, Screen, Sheet, useReadOnly } from '@/ui/layout'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { Markdown } from '@/ui/markdown'
import { Text } from '@/ui/text'
import { Notice } from '@/ui/feedback'

import { useSession } from './SessionDetail'
import { FINAL, codeOf, isForbidden, refusalText, sessionHref, specOf, type AuthoringRecord } from './model'
import { Field, useAuthoringIndex } from './parts'

type Next = 'plan' | 'architecture' | 'prototype'

const NEXT: Readonly<Record<Next, { readonly skill: CreateSessionRequest['skill']; readonly title: string; readonly start: string; readonly notes: string; readonly placeholder: string; readonly about: string }>> = {
  plan: {
    skill: 'plan-feature',
    title: 'Generate the plan',
    start: 'Start plan-feature',
    notes: 'Notes for the planner (optional)',
    placeholder: 'Ship behind a flag; keep the migration separate.',
    about: 'An agent runs plan-feature on this spec, interviews you on the decisions a plan adds, and then answers the plan’s review.',
  },
  architecture: {
    skill: 'plan-architecture',
    title: 'Plan the architecture',
    start: 'Start plan-architecture',
    notes: 'Notes for the architect (optional)',
    placeholder: 'Keep it inside the orders app if we can.',
    about: 'An agent runs plan-architecture on this spec, interviews you on the structural decisions and draws them as diagrams. You review the architecture, and the plan follows it.',
  },
  prototype: {
    skill: 'build-prototype',
    title: 'Build a prototype',
    start: 'Start build-prototype',
    notes: 'Notes for the prototype (optional)',
    placeholder: 'Phone first; show the empty and error states.',
    about: 'An agent runs build-prototype on this spec, asks what the spec leaves open, and builds clickable screens. You click through them on the computer and tell the agent what to change.',
  },
}

export default function SpecScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const detail = useSession(id)
  const session = detail.data?.session
  const path = session === undefined ? undefined : specOf(session)
  const text = useDaemonQuery(['authoring', id, 'artifact', path], (c) => c.authoring.artifact(id, path as string), { enabled: path !== undefined })
  const index = useAuthoringIndex()
  const readOnly = useReadOnly()
  const [open, setOpen] = useState<Next | null>(null)

  const refresh = () => Promise.all([detail.refetch(), text.refetch(), index.refetch()])
  const head = <Stack.Screen options={{ title: 'Spec' }} />

  if (detail.isPending) {
    return (
      <Screen>
        {head}
        <SkeletonRows count={6} />
      </Screen>
    )
  }
  if (session === undefined) {
    return (
      <Screen onRefresh={refresh}>
        {head}
        {codeOf(detail.error) === 'unknown_session' ? (
          <EmptyState icon="spec" title="No such session" body="It may have been purged on the computer." />
        ) : (
          <ErrorState title="Couldn’t read the spec" body={refusalText(detail.error)} onRetry={() => void detail.refetch()} />
        )}
      </Screen>
    )
  }
  if (path === undefined) {
    return (
      <Screen onRefresh={refresh}>
        {head}
        <EmptyState
          icon="spec"
          title={session.skill === 'create-spec' ? 'The spec isn’t written yet' : 'This session writes no spec'}
          body={session.skill === 'create-spec' ? 'The agent writes it when the interview is done. It shows up here then.' : undefined}
          action={<Button title="Open the session" variant="outline" onPress={() => router.replace(sessionHref(id))} />}
        />
      </Screen>
    )
  }

  const sessions = index.data?.sessions ?? []
  // §22.7, §23.1: what this spec already has, offered to the plan by default.
  const prototype =
    sessions
      .filter((other) => other.skill === 'build-prototype' && other.origin === session.id && other.approved_at !== null && other.prototype !== null)
      .sort((a, b) => (b.approved_at ?? '').localeCompare(a.approved_at ?? ''))[0]?.prototype ?? null
  const architecture =
    sessions
      .filter((other) => other.skill === 'plan-architecture' && other.origin === session.id && other.status === 'done' && other.review !== null && other.reason === null)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.review ?? null
  const canArchitect = index.data?.skills['plan-architecture'] === true
  const canPrototype = index.data?.prototyping.enabled === true && index.data.prototyping.missing === null

  return (
    <Screen
      onRefresh={refresh}
      footer={
        <>
          <Button title="Generate plan" icon="plan" size="lg" disabled={readOnly} onPress={() => setOpen('plan')} />
          {(canPrototype || canArchitect) && (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {canPrototype && <Button title="Prototype" icon="prototype" variant="outline" flex disabled={readOnly} onPress={() => setOpen('prototype')} />}
              {canArchitect && <Button title="Architecture" icon="architecture" variant="outline" flex disabled={readOnly} onPress={() => setOpen('architecture')} />}
            </View>
          )}
        </>
      }
    >
      {head}
      <View style={{ gap: 4 }}>
        <Text variant="mono" color="muted" numberOfLines={2} selectable>
          {path}
        </Text>
        {FINAL.has(session.status) && (
          <Text variant="footnote" color="muted">
            The spec session has ended, so it takes no more messages. Edit the spec on the computer.
          </Text>
        )}
      </View>
      {text.isPending ? (
        <SkeletonRows count={6} />
      ) : text.data === undefined ? (
        <ErrorState title="Couldn’t read the spec" body={refusalText(text.error)} onRetry={() => void text.refetch()} />
      ) : (
        <Markdown source={text.data} variant="body" />
      )}
      {open !== null && (
        <StartSheet key={open} kind={open} session={session} spec={path} prototype={prototype} architecture={architecture} onClose={() => setOpen(null)} />
      )}
    </Screen>
  )
}

function StartSheet({
  kind,
  session,
  spec,
  prototype,
  architecture,
  onClose,
}: {
  readonly kind: Next
  readonly session: AuthoringRecord
  readonly spec: string
  readonly prototype: string | null
  readonly architecture: string | null
  readonly onClose: () => void
}) {
  const next = NEXT[kind]
  const readOnly = useReadOnly()
  const [notes, setNotes] = useState('')
  const [withPrototype, setWithPrototype] = useState(true)
  const [withArchitecture, setWithArchitecture] = useState(true)
  const [failure, setFailure] = useState<{ readonly text: string; readonly forbidden: boolean } | null>(null)
  const create = useDaemonMutation((c, request: CreateSessionRequest) => c.authoring.create(request), [['authoring']])
  const offersPrototype = kind !== 'prototype' && prototype !== null
  const offersArchitecture = kind === 'plan' && architecture !== null

  const start = async () => {
    setFailure(null)
    try {
      const started = await create.mutateAsync({
        skill: next.skill,
        harness: session.harness,
        model: session.model,
        effort: session.effort,
        prompt: notes,
        spec,
        ...(offersPrototype && withPrototype ? { prototype: prototype as string } : {}),
        ...(offersArchitecture && withArchitecture ? { architecture: architecture as string } : {}),
        origin: session.id,
      })
      onClose()
      router.push(sessionHref(started.id))
    } catch (error) {
      setFailure({ text: refusalText(error), forbidden: isForbidden(error) })
    }
  }

  return (
    <Sheet
      visible
      title={next.title}
      onClose={onClose}
      footer={<Button title={create.isPending ? 'Starting…' : next.start} icon="sparkles" size="lg" disabled={readOnly || create.isPending} loading={create.isPending} onPress={() => void start()} />}
    >
      <Text variant="subhead" color="muted">
        {next.about}
      </Text>
      <Group title="Who works it" footer="The spec session’s choice. Pick another on the computer.">
        <Row title="Harness" trailing={<Text variant="subhead" color="muted">{session.harness}</Text>} />
        <Row title="Model" trailing={<Text variant="subhead" color="muted">{session.model}</Text>} />
        <Row title="Effort" trailing={<Text variant="subhead" color="muted">{session.effort ?? 'default'}</Text>} />
      </Group>
      <Group title="Inputs">
        <Row title="Spec" subtitle={spec} />
        {offersPrototype && <Toggle title="Approved prototype" subtitle={prototype as string} value={withPrototype} onChange={setWithPrototype} />}
        {offersArchitecture && <Toggle title="Approved architecture" subtitle={architecture as string} value={withArchitecture} onChange={setWithArchitecture} />}
      </Group>
      <View style={{ gap: 6 }}>
        <Text variant="footnote" color="muted">
          {next.notes}
        </Text>
        <Field label={next.notes} placeholder={next.placeholder} value={notes} onChangeText={setNotes} multiline editable={!readOnly} />
      </View>
      {failure !== null && (
        <Notice tone="error" icon={failure.forbidden ? 'computer' : 'error'} title={failure.forbidden ? 'Use the computer' : 'Not started'}>
          {failure.text}
        </Notice>
      )}
    </Sheet>
  )
}

function Toggle({ title, subtitle, value, onChange }: { readonly title: string; readonly subtitle: string; readonly value: boolean; readonly onChange: (value: boolean) => void }) {
  const { colors } = useTheme()
  return (
    <View style={styles.toggle}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="subhead" weight="600">
          {title}
        </Text>
        <Text variant="footnote" color="muted" numberOfLines={2}>
          {subtitle}
        </Text>
      </View>
      <Switch value={value} onValueChange={onChange} accessibilityLabel={`Use the ${title.toLowerCase()}`} trackColor={{ true: colors.primary, false: colors.muted }} />
    </View>
  )
}

const styles = StyleSheet.create({
  toggle: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
})
