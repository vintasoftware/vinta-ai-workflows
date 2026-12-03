/**
 * Who works a hosted authoring session (§21.1): the harness, model and effort.
 *
 * One set of fields for every place that starts a session — New feature,
 * Generate plan, and Host an agent here — and one remembered choice per
 * browser, so the person picks once.
 */
import { Field, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { EFFORT_LEVELS, HARNESS_IDS, type Effort } from '../../src/types.ts'

export type Harness = (typeof HARNESS_IDS)[number]

export interface Choice {
  readonly harness: Harness
  readonly model: string
  readonly effort: Effort | null
}

/** A convenience, never state: a blocked or cleared storage starts the form blank. */
const CHOICE_KEY = 'vinta-ai-maestro.authoring.choice'

const MODEL_PLACEHOLDER: Readonly<Record<Harness, string>> = {
  'claude-code': 'claude-opus-5-5',
  codex: 'gpt-6.1-terra',
  opencode: 'provider/model',
}

export function rememberedChoice(): Choice {
  const fallback: Choice = { harness: 'claude-code', model: '', effort: null }
  try {
    const raw = localStorage.getItem(CHOICE_KEY)
    if (raw === null) return fallback
    const parsed = JSON.parse(raw) as Partial<Choice>
    return {
      harness: (HARNESS_IDS as readonly string[]).includes(parsed.harness ?? '') ? (parsed.harness as Harness) : 'claude-code',
      model: typeof parsed.model === 'string' ? parsed.model : '',
      effort: (EFFORT_LEVELS as readonly string[]).includes(parsed.effort ?? '') ? (parsed.effort as Effort) : null,
    }
  } catch {
    return fallback
  }
}

export function remember(choice: Choice): void {
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify(choice))
  } catch {
    // Private windows and blocked storage: the form simply starts blank next time.
  }
}

export const choiceReady = (choice: Choice): boolean => choice.model.trim() !== ''

export function AgentChoiceFields({
  choice,
  onChange,
  idPrefix,
  className = 'grid gap-4 sm:grid-cols-3',
}: {
  readonly choice: Choice
  readonly onChange: (choice: Choice) => void
  /** Distinguishes the labels' targets when two forms share a page. */
  readonly idPrefix: string
  readonly className?: string
}) {
  return (
    <div className={className}>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-harness`}>Harness</FieldLabel>
        <NativeSelect
          id={`${idPrefix}-harness`}
          data-field="harness"
          value={choice.harness}
          onChange={(event) => onChange({ ...choice, harness: event.target.value as Harness })}
        >
          {HARNESS_IDS.map((id) => (
            <NativeSelectOption key={id} value={id}>
              {id}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-model`}>Model</FieldLabel>
        <Input
          id={`${idPrefix}-model`}
          data-field="model"
          placeholder={MODEL_PLACEHOLDER[choice.harness]}
          value={choice.model}
          onChange={(event) => onChange({ ...choice, model: event.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-effort`}>Effort</FieldLabel>
        <NativeSelect
          id={`${idPrefix}-effort`}
          data-field="effort"
          value={choice.effort ?? ''}
          onChange={(event) =>
            onChange({ ...choice, effort: event.target.value === '' ? null : (event.target.value as Effort) })
          }
        >
          <NativeSelectOption value="">Harness default</NativeSelectOption>
          {EFFORT_LEVELS.map((level) => (
            <NativeSelectOption key={level} value={level}>
              {level}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
    </div>
  )
}
