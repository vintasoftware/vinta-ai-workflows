/**
 * Builds `schemas/architecture.v1.schema.json` from the zod schema in
 * `document.ts`. Pure, so the drift check in `tests/architecture.test.ts`, the
 * generator CLI and `vinta-ai-maestro architecture schema` share one source.
 */
import { z } from 'zod'
import { ARCHITECTURE_SCHEMA_URL, ArchitectureSchema } from './document.ts'

export function buildArchitectureSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(ArchitectureSchema, { target: 'draft-2020-12', io: 'input' })
  const { $schema: _schema, description, ...body } = generated as Record<string, unknown>
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: ARCHITECTURE_SCHEMA_URL,
    title: 'vinta-ai-workflows feature architecture',
    description:
      `${String(description)} Lives at \`ai-plans/<feature>/<feature>.architecture.json\` in a target ` +
      'project, beside the spec, and is committed with it. Written by the `plan-architecture` skill, ' +
      'rendered to `<date>-<FEATURE>_ARCHITECTURE.md` by `vinta-ai-maestro architecture render`, and ' +
      'read by `plan-feature`. GENERATED from packages/vinta-ai-maestro/src/architecture/document.ts — ' +
      'edit there, not here. See schemas/README.md for versioning rules.',
    ...body,
  }
}

/** The exact bytes the committed schema file must contain. */
export function serializeArchitectureSchema(): string {
  return `${JSON.stringify(buildArchitectureSchema(), null, 2)}\n`
}
