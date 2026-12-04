/**
 * The tab's mirror of maestro's wire must stay maestro's: what this side
 * builds is parsed here with maestro's own schemas, from its source in this
 * workspace, so the two packages change together.
 */
import { describe, expect, it } from 'vitest'

import {
  PROTOCOL_HEADER as MAESTRO_HEADER,
  PROTOTYPE_PROTOCOL as MAESTRO_PROTOCOL,
  PrototypeMessageRequestSchema,
  PrototypeViewSchema,
  TAB_IMPORT as MAESTRO_TAB_IMPORT,
  TAB_PACKAGE,
} from '../../vinta-ai-maestro/src/authoring/prototype-wire.ts'
import { MAX_MESSAGE_CHARS as MAESTRO_MAX_MESSAGE } from '../../vinta-ai-maestro/src/authoring/wire.ts'
import {
  MAX_MESSAGE_CHARS,
  PACKAGE_NAME,
  PROTOCOL_HEADER,
  PROTOTYPE_PROTOCOL,
  TAB_IMPORT,
} from '../src/protocol.ts'
import { mentionCandidates, stageReferences } from '../src/references.ts'
import { fakeApi } from './fake-api.ts'

describe('the protocol matches maestro’s', () => {
  it('shares its version, header, package name and limits', () => {
    expect(PROTOTYPE_PROTOCOL).toBe(MAESTRO_PROTOCOL)
    expect(PROTOCOL_HEADER).toBe(MAESTRO_HEADER)
    expect(PACKAGE_NAME).toBe(TAB_PACKAGE)
    expect(TAB_IMPORT).toBe(MAESTRO_TAB_IMPORT)
    expect(MAX_MESSAGE_CHARS).toBe(MAESTRO_MAX_MESSAGE)
  })

  it('sends references maestro accepts as they are', () => {
    const api = fakeApi({
      component: 'order-card/CardContent/Button~1',
      selectedNoteId: 'filter-placement',
      viewport: 'tablet',
      deviceFrame: { width: 820, height: 1180 },
      zoom: 0.75,
    })
    const references = [
      ...stageReferences(api),
      ...mentionCandidates(api).map((mention) => mention.reference),
    ]
    const parsed = PrototypeMessageRequestSchema.safeParse({
      text: 'Move it',
      references,
      problems: ['x'],
    })
    expect(parsed.success && parsed.data.references).toEqual(references)
  })

  it('reads the view maestro serves', () => {
    const served = PrototypeViewSchema.parse({
      session: 'proto-20261130-abcdef',
      status: 'awaiting_feedback',
      prototype: 'prototypes/order-tags',
      slug: 'order-tags',
      approved_at: null,
      server: null,
      chat: [
        {
          id: 'm-1',
          from: 'agent',
          text: 'Hi',
          references: [],
          problems: [],
          at: '2026-11-30T00:00:00.000Z',
        },
      ],
      queued: 0,
    })
    expect(Object.keys(served).sort()).toEqual(
      ['approved_at', 'chat', 'prototype', 'queued', 'server', 'session', 'slug', 'status'].sort(),
    )
  })
})
