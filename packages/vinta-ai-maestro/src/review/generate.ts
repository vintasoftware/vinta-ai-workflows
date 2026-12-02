/**
 * Writes the two review schemas at the repo root from the zod schemas in
 * `document.ts`: `plan-review.v1.schema.json` and
 * `architecture-review.v1.schema.json`.
 *
 *   node --experimental-strip-types src/review/generate.ts            write them
 *   node --experimental-strip-types src/review/generate.ts --check    fail if either drifted
 *
 * The schemas live at the repo root because the documents they describe are
 * read by agents running `plan-feature` and `plan-architecture`, shipped
 * skills, and `schemas/` is where this repo documents skill-facing payloads.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serializeArchitectureReviewSchema, serializePlanReviewSchema } from './schema.ts'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const OUTPUTS: readonly (readonly [string, string])[] = [
  [join(REPO_ROOT, 'schemas', 'plan-review.v1.schema.json'), serializePlanReviewSchema()],
  [join(REPO_ROOT, 'schemas', 'architecture-review.v1.schema.json'), serializeArchitectureReviewSchema()],
]

if (process.argv.includes('--check')) {
  for (const [out, serialized] of OUTPUTS) {
    let committed: string | null = null
    try {
      committed = readFileSync(out, 'utf8')
    } catch {
      console.error(`missing ${out} — run \`node --experimental-strip-types src/review/generate.ts\``)
      process.exit(1)
    }
    if (committed !== serialized) {
      console.error(`${out} is out of date with src/review/document.ts — regenerate it`)
      process.exit(1)
    }
  }
  console.log('schema up to date')
} else {
  for (const [out, serialized] of OUTPUTS) {
    writeFileSync(out, serialized)
    console.log(`wrote ${out}`)
  }
}
