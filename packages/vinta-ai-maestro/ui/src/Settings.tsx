/**
 * `#/settings`: the project's `.vinta-ai-workflows.yaml` (§18.6).
 *
 * Two tabs over one file. **Form** is drawn from the bundled schema the daemon
 * hands over with the file, so a field added to the schema appears here
 * without a change to this page; **YAML** is the file's text. Each tab saves
 * on its own — the form sends the paths it changed, the YAML tab the whole
 * text — and while one has unsaved changes the other is read-only, so there is
 * never a question of which of two drafts a save meant.
 *
 * Every save is checked whole by the daemon and refused on a stale read; the
 * inline errors come from `POST /api/settings/check` as you type, which runs
 * the same validation without writing. A refusal reloads nothing the person
 * typed except on `stale`, where what they typed was written against a file
 * that no longer exists, and the page reloads the one that does.
 *
 * The fields the bootstrap owns are shown read-only with the skill that
 * changes them. The YAML tab can still change them, with a warning naming it.
 *
 * Under the file, the Devices section (§25, `Devices.tsx`): the phones and
 * tablets paired with this `ui`. It is not part of the file and saves nothing
 * there, so it is drawn whatever state the file is in.
 */
import { useCallback, useEffect, useMemo, useRef, useState, createContext, useContext, type ReactNode } from 'react'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderTitle,
} from 'vinta-design-system/layout'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Button } from 'vinta-design-system/ui/button'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { Textarea } from 'vinta-design-system/ui/textarea'
import { cn } from 'vinta-design-system/lib/utils'
import type { Issue, SettingsChangeRequest, SettingsEdit, SettingsResponse } from '../../src/daemon/schemas.ts'
import { DevicesSection } from './Devices.tsx'
import type { DevicesClient } from './devices-client.ts'
import { EmptyNote, Panel } from './Panel.tsx'
import { Segmented } from './Segmented.tsx'
import { SettingsRefused, type SettingsClient } from './settings-client.ts'
import {
  applyEdit,
  emptyValueOf,
  entrySchemaOf,
  formatPath,
  getIn,
  isRecord,
  keyAllowed,
  keyPatternOf,
  kindOf,
  propertiesOf,
  pushEdit,
  requiredOf,
  schemaForKey,
  type Path,
  type SchemaNode,
} from './settings-model.ts'

type Tab = 'form' | 'yaml'
type SetEdit = Extract<SettingsEdit, { readonly op: 'set' }>

type Load =
  | { readonly status: 'loading' }
  | { readonly status: 'missing' }
  | { readonly status: 'failed'; readonly code: string }
  | { readonly status: 'ready'; readonly data: SettingsResponse }

/** How long typing pauses before the draft is checked. */
const CHECK_DELAY_MS = 400

export function SettingsView({
  settings,
  devices,
}: {
  readonly settings: SettingsClient
  /** §25's paired devices. Absent, the section is not drawn. */
  readonly devices?: DevicesClient
}) {
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [tab, setTab] = useState<Tab>('form')
  const [value, setValue] = useState<unknown>(null)
  const [edits, setEdits] = useState<SettingsEdit[]>([])
  const [draft, setDraft] = useState('')
  const [issues, setIssues] = useState<readonly Issue[]>([])
  const [bootstrapChanged, setBootstrapChanged] = useState<readonly string[]>([])
  const [notice, setNotice] = useState<{ readonly tone: 'ok' | 'error'; readonly text: ReactNode } | null>(null)
  const [saving, setSaving] = useState(false)
  const checkRun = useRef(0)

  const reset = useCallback((data: SettingsResponse) => {
    setLoad({ status: 'ready', data })
    setValue(data.value)
    setEdits([])
    setDraft(data.text)
    setIssues(data.issues)
    setBootstrapChanged([])
    if (!data.parses) setTab('yaml')
  }, [])

  const reload = useCallback(async () => {
    try {
      reset(await settings.read())
    } catch (error) {
      if (error instanceof SettingsRefused && error.code === 'not_bootstrapped') setLoad({ status: 'missing' })
      else setLoad({ status: 'failed', code: error instanceof SettingsRefused ? error.code : 'unreachable' })
    }
  }, [settings, reset])

  useEffect(() => {
    void reload()
  }, [reload])

  const data = load.status === 'ready' ? load.data : null
  const formDirty = edits.length > 0
  const yamlDirty = data !== null && draft !== data.text
  const change: SettingsChangeRequest | null =
    data === null
      ? null
      : tab === 'form' && formDirty
        ? { hash: data.hash, edits }
        : tab === 'yaml' && yamlDirty
          ? { hash: data.hash, text: draft }
          : null

  // The inline errors: the daemon's own check of the draft, debounced.
  useEffect(() => {
    if (data === null) return
    if (change === null) {
      setIssues(data.issues)
      setBootstrapChanged([])
      return
    }
    const run = ++checkRun.current
    const timer = setTimeout(() => {
      settings.check(change).then(
        (result) => {
          if (run !== checkRun.current) return
          setIssues(result.issues)
          setBootstrapChanged(result.bootstrapChanged)
        },
        (error: unknown) => {
          if (run !== checkRun.current) return
          if (error instanceof SettingsRefused && error.code === 'stale') {
            setNotice({ tone: 'error', text: staleText(false) })
          }
        },
      )
    }, CHECK_DELAY_MS)
    return () => clearTimeout(timer)
    // `change` is rebuilt every render; what it is made of is the dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, tab, edits, draft, settings])

  async function save(): Promise<void> {
    if (change === null) return
    setSaving(true)
    setNotice(null)
    try {
      const saved = await settings.save(change)
      reset(saved.settings)
      setNotice({
        tone: 'ok',
        text:
          saved.bootstrapChanged.length === 0 ? (
            'Saved.'
          ) : (
            <>
              Saved. This changed {listOf(saved.bootstrapChanged)}: re-run{' '}
              <code>{saved.settings.bootstrapSkill}</code> so <code>ai-tools/</code> matches.
            </>
          ),
      })
    } catch (error) {
      if (error instanceof SettingsRefused && error.code === 'stale') {
        await reload()
        setNotice({ tone: 'error', text: staleText(true) })
      } else if (error instanceof SettingsRefused && error.issues.length > 0) {
        setIssues(error.issues)
        setNotice({ tone: 'error', text: 'Not saved: the file would not be valid. See the issues below.' })
      } else {
        setNotice({
          tone: 'error',
          text: `Not saved (${error instanceof SettingsRefused ? error.code : 'unreachable'}).`,
        })
      }
    } finally {
      setSaving(false)
    }
  }

  function discard(): void {
    if (data !== null) reset(data)
    setNotice(null)
  }

  const onSet = useCallback((path: Path, next: unknown) => {
    const edit: SettingsEdit = { op: 'set', path: [...path], value: next as SetEdit['value'] }
    setNotice(null)
    setEdits((current) => pushEdit(current, edit))
    setValue((current: unknown) => applyEdit(current, edit))
  }, [])
  const onDelete = useCallback((path: Path) => {
    const edit: SettingsEdit = { op: 'delete', path: [...path] }
    setNotice(null)
    setEdits((current) => pushEdit(current, edit))
    setValue((current: unknown) => applyEdit(current, edit))
  }, [])

  const issuesByPath = useMemo(() => {
    const map = new Map<string, Issue[]>()
    for (const issue of issues) map.set(issue.path, [...(map.get(issue.path) ?? []), issue])
    return map
  }, [issues])

  return (
    <section className="settings-view flex flex-col gap-5" data-view="settings">
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>Settings</PageHeaderTitle>
          <PageHeaderMeta>
            <code>{data?.file ?? '.vinta-ai-workflows.yaml'}</code>
          </PageHeaderMeta>
        </PageHeaderHeading>
        {data !== null && (
          <PageHeaderActions>
            <Button variant="outline" size="sm" disabled={change === null || saving} onClick={discard}>
              Discard
            </Button>
            <Button size="sm" disabled={change === null || saving} onClick={() => void save()} data-action="save">
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </PageHeaderActions>
        )}
      </PageHeader>

      {load.status === 'loading' && <EmptyNote>Reading the configuration…</EmptyNote>}
      {load.status === 'failed' && (
        <Alert variant="destructive">
          <AlertTitle>Could not read the configuration</AlertTitle>
          <AlertDescription>The daemon refused the read ({load.code}).</AlertDescription>
        </Alert>
      )}
      {load.status === 'missing' && (
        <Alert data-settings="missing">
          <AlertTitle>This project has not been bootstrapped</AlertTitle>
          <AlertDescription>
            <p>
              There is no <code>.vinta-ai-workflows.yaml</code> at the root of this checkout. Run the bootstrap (
              <code>vinta-bootstrap-ai-tools</code>) in your agent to create it — it interviews you and installs the
              skills the file describes. This page does not write a starting file, because one it made up would read
              as the bootstrap's output.
            </p>
          </AlertDescription>
        </Alert>
      )}

      {data !== null && (
        <>
          <Alert data-settings="live-run-note">
            <AlertTitle>Saving here does not reach a running plan</AlertTitle>
            <AlertDescription>
              <p>
                A run reads this file from its plan branch (<code>plan/&lt;workflow&gt;/base</code>), not from this
                checkout. A change reaches a running plan once it is committed and merged there. This page never
                commits.
              </p>
            </AlertDescription>
          </Alert>

          {notice !== null && (
            <Alert variant={notice.tone === 'error' ? 'destructive' : 'default'} data-settings="notice">
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}

          <Segmented<Tab>
            label="Edit as"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'form', label: 'Form', count: formDirty ? edits.length : 0, tone: 'attention' },
              { value: 'yaml', label: 'YAML', ...(yamlDirty ? { count: 1, tone: 'attention' as const } : {}) },
            ]}
          />

          {issues.length > 0 && <IssueList issues={issues} />}

          {tab === 'form' ? (
            !data.parses ? (
              <Alert variant="destructive" data-settings="unparseable">
                <AlertTitle>The file is not valid YAML</AlertTitle>
                <AlertDescription>
                  The form cannot draw a file it cannot read, and never rewrites one. Fix it in the YAML tab.
                </AlertDescription>
              </Alert>
            ) : yamlDirty ? (
              <EmptyNote>The YAML tab has unsaved changes. Save or discard them to use the form.</EmptyNote>
            ) : (
              <FormContext.Provider value={{ issues: issuesByPath, onSet, onDelete, skill: data.bootstrapSkill }}>
                <SettingsForm schema={data.schema} value={value} owned={data.bootstrapOwned} />
              </FormContext.Provider>
            )
          ) : (
            <YamlTab
              draft={draft}
              onChange={(text) => {
                setNotice(null)
                setDraft(text)
              }}
              locked={formDirty}
              bootstrapChanged={bootstrapChanged}
              skill={data.bootstrapSkill}
            />
          )}
        </>
      )}

      {devices !== undefined && <DevicesSection devices={devices} />}
    </section>
  )
}

function staleText(reloaded: boolean): ReactNode {
  return reloaded
    ? 'Not saved: the file changed since this page read it (an agent or an editor wrote it). It has been reloaded — make your change again.'
    : 'The file changed since this page read it. Discard to reload it before saving.'
}

function listOf(keys: readonly string[]): ReactNode {
  return keys.map((key, index) => (
    <span key={key}>
      {index > 0 && ', '}
      <code>{key}</code>
    </span>
  ))
}

function IssueList({ issues }: { readonly issues: readonly Issue[] }) {
  return (
    <Panel title="Issues" description="Each refuses a save. Paths into the file and the rule each breaks." data-settings="issues">
      <ul className="flex flex-col gap-1 text-sm">
        {issues.map((issue, index) => (
          <li key={`${issue.path}-${issue.code}-${index}`} data-issue={issue.path}>
            <code className="font-mono">{issue.path === '' ? '(file)' : issue.path}</code>{' '}
            <span className="text-muted-foreground">{issue.message}</span>{' '}
            <span className="font-mono text-xs text-muted-foreground">{issue.code}</span>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

// ---------------------------------------------------------------------------
// The YAML tab
// ---------------------------------------------------------------------------

function YamlTab({
  draft,
  onChange,
  locked,
  bootstrapChanged,
  skill,
}: {
  readonly draft: string
  readonly onChange: (text: string) => void
  readonly locked: boolean
  readonly bootstrapChanged: readonly string[]
  readonly skill: string
}) {
  return (
    <div className="flex flex-col gap-3" data-settings="yaml">
      {locked && <EmptyNote>The form has unsaved changes. Save or discard them to edit the text.</EmptyNote>}
      {bootstrapChanged.length > 0 && (
        <Alert data-settings="bootstrap-warning">
          <AlertTitle>This changes fields the bootstrap owns</AlertTitle>
          <AlertDescription>
            <p>
              {listOf(bootstrapChanged)} decide what is installed in <code>ai-tools/</code>. After saving, re-run{' '}
              <code>{skill}</code>, or the file will describe tools this project does not have.
            </p>
          </AlertDescription>
        </Alert>
      )}
      <Textarea
        aria-label="The file as YAML"
        className="min-h-[60vh] font-mono text-xs"
        spellCheck={false}
        value={draft}
        readOnly={locked}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// The generated form
// ---------------------------------------------------------------------------

interface FormContextValue {
  readonly issues: ReadonlyMap<string, readonly Issue[]>
  readonly onSet: (path: Path, value: unknown) => void
  readonly onDelete: (path: Path) => void
  readonly skill: string
}

const FormContext = createContext<FormContextValue | null>(null)

function useForm(): FormContextValue {
  const context = useContext(FormContext)
  if (context === null) throw new Error('settings form rendered outside its context')
  return context
}

function SettingsForm({
  schema,
  value,
  owned,
}: {
  readonly schema: SchemaNode
  readonly value: unknown
  readonly owned: readonly string[]
}) {
  const { skill } = useForm()
  const required = requiredOf(schema)
  const fields = propertiesOf(schema)
  const editable = fields.filter(([key]) => !owned.includes(key))
  const ownedFields = fields.filter(([key]) => owned.includes(key))
  return (
    <div className="flex flex-col gap-4" data-settings="form">
      {editable.map(([key, sub]) => {
        const fieldValue = getIn(value, [key])
        const isObject = kindOf(sub, fieldValue) === 'object'
        return (
          <Panel
            key={key}
            title={<code className="font-mono">{key}</code>}
            description={typeof sub['description'] === 'string' ? <Prose text={sub['description']} clamp /> : undefined}
            data-section={key}
          >
            {isObject ? (
              <ObjectFields schema={sub} path={[key]} value={fieldValue} readOnly={false} />
            ) : (
              <SchemaField schema={sub} path={[key]} value={fieldValue} required={required.includes(key)} readOnly={false} />
            )}
          </Panel>
        )
      })}
      {ownedFields.length > 0 && (
        <Panel
          title="Installed by the bootstrap"
          description={
            <>
              Read-only here. These decide what is installed in <code>ai-tools/</code>; change them by re-running{' '}
              <code>{skill}</code>.
            </>
          }
          data-section="bootstrap-owned"
        >
          <div className="flex flex-col gap-4">
            {ownedFields.map(([key, sub]) => (
              <SchemaField
                key={key}
                schema={sub}
                path={[key]}
                value={getIn(value, [key])}
                required={required.includes(key)}
                readOnly
                hideDescription
              />
            ))}
          </div>
        </Panel>
      )}
    </div>
  )
}

/** An object's named fields, then its map entries (with add and remove). */
function ObjectFields({
  schema,
  path,
  value,
  readOnly,
}: {
  readonly schema: SchemaNode
  readonly path: Path
  readonly value: unknown
  readonly readOnly: boolean
}) {
  const required = requiredOf(schema)
  const fields = propertiesOf(schema)
  const named = new Set(fields.map(([key]) => key))
  const record = isRecord(value) ? value : {}
  const extras = Object.keys(record).filter((key) => !named.has(key))
  const takesEntries = entrySchemaOf(schema) !== null
  const { issues } = useForm()
  const own = issues.get(formatPath(path)) ?? []
  return (
    <div className="flex flex-col gap-4" data-object={formatPath(path)}>
      {own.length > 0 && <FieldError errors={own.map((issue) => ({ message: issue.message }))} />}
      {fields.map(([key, sub]) => (
        <SchemaField
          key={key}
          schema={sub}
          path={[...path, key]}
          value={record[key]}
          required={required.includes(key)}
          readOnly={readOnly}
        />
      ))}
      {extras.map((key) => (
        <SchemaField
          key={`entry:${key}`}
          schema={schemaForKey(schema, key) ?? {}}
          path={[...path, key]}
          value={record[key]}
          required={false}
          readOnly={readOnly}
          entry
        />
      ))}
      {takesEntries && !readOnly && <AddEntry schema={schema} path={path} existing={Object.keys(record)} />}
    </div>
  )
}

function AddEntry({
  schema,
  path,
  existing,
}: {
  readonly schema: SchemaNode
  readonly path: Path
  readonly existing: readonly string[]
}) {
  const { onSet } = useForm()
  const [key, setKey] = useState('')
  const pattern = keyPatternOf(schema)
  const trimmed = key.trim()
  const taken = existing.includes(trimmed)
  const allowed = trimmed !== '' && !taken && keyAllowed(schema, trimmed)
  const where = formatPath(path)
  function add(): void {
    if (!allowed) return
    const entry = schemaForKey(schema, trimmed) ?? {}
    onSet([...path, trimmed], emptyValueOf(entry))
    setKey('')
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-add-entry={where}>
      <Input
        aria-label={`New key in ${where}`}
        placeholder="new key"
        className="h-8 w-56 font-mono text-xs"
        value={key}
        onChange={(event) => setKey(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') add()
        }}
      />
      <Button variant="outline" size="sm" disabled={!allowed} onClick={add}>
        <PlusIcon /> Add
      </Button>
      {trimmed !== '' && !allowed && (
        <span className="text-xs text-muted-foreground">
          {taken ? 'Already there.' : pattern === null ? 'Not a key this map takes.' : `Keys match ${pattern}.`}
        </span>
      )}
    </div>
  )
}

/**
 * One node of the schema at one path: a nested section for an object, a
 * control for anything else. `entry` is a map's own key, which the person
 * added and may remove.
 */
function SchemaField({
  schema,
  path,
  value,
  required,
  readOnly,
  entry = false,
  hideDescription = false,
}: {
  readonly schema: SchemaNode
  readonly path: Path
  readonly value: unknown
  readonly required: boolean
  readonly readOnly: boolean
  readonly entry?: boolean
  readonly hideDescription?: boolean
}) {
  const { issues, onDelete, skill } = useForm()
  const kind = kindOf(schema, value)
  const where = formatPath(path)
  const key = String(path[path.length - 1])
  const description = typeof schema['description'] === 'string' && !hideDescription ? schema['description'] : null
  const own = issues.get(where) ?? []
  const remove =
    entry && !readOnly ? (
      <Button variant="ghost" size="sm" aria-label={`Remove ${where}`} onClick={() => onDelete(path)}>
        <Trash2Icon />
      </Button>
    ) : null

  if (kind === 'object') {
    return (
      <details
        className="rounded-md border px-3 py-2 [&[open]>summary]:mb-3"
        open={value !== undefined || path.length <= 1}
        data-path={where}
        {...(readOnly ? { 'data-readonly': '' } : {})}
      >
        <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <code className="font-mono">{key}</code>
          {value === undefined && <span className="text-xs font-normal text-muted-foreground">not set</span>}
          <span className="ml-auto">{remove}</span>
        </summary>
        {description !== null && (
          <FieldDescription className="mb-3">
            <Prose text={description} clamp />
          </FieldDescription>
        )}
        <ObjectFields schema={schema} path={path} value={value} readOnly={readOnly} />
      </details>
    )
  }

  const id = `setting-${where.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  return (
    <Field data-path={where} data-kind={kind} {...(readOnly ? { 'data-readonly': '' } : {})} data-invalid={own.length > 0}>
      <div className="flex items-center gap-2">
        <FieldLabel htmlFor={id} className="font-mono text-xs">
          {key}
          {required && <span className="text-muted-foreground">*</span>}
        </FieldLabel>
        {readOnly && (
          <span className="text-xs text-muted-foreground" data-owner={skill}>
            changed by <code>{skill}</code>
          </span>
        )}
        <span className="ml-auto">{remove}</span>
      </div>
      <Control id={id} kind={kind} schema={schema} path={path} value={value} required={required} readOnly={readOnly} />
      {description !== null && (
        <FieldDescription>
          <Prose text={description} clamp />
        </FieldDescription>
      )}
      {own.length > 0 && <FieldError errors={own.map((issue) => ({ message: issue.message }))} />}
    </Field>
  )
}

function Control({
  id,
  kind,
  schema,
  path,
  value,
  required,
  readOnly,
}: {
  readonly id: string
  readonly kind: ReturnType<typeof kindOf>
  readonly schema: SchemaNode
  readonly path: Path
  readonly value: unknown
  readonly required: boolean
  readonly readOnly: boolean
}) {
  const { onSet, onDelete } = useForm()
  const clear = (): void => (required ? onSet(path, emptyValueOf(schema)) : onDelete(path))

  switch (kind) {
    case 'enum': {
      const options = (schema['enum'] as unknown[]).map(String)
      const current = value === undefined ? '' : String(value)
      return (
        <NativeSelect
          id={id}
          size="sm"
          disabled={readOnly}
          value={current}
          onChange={(event) => {
            const picked = event.currentTarget.value
            if (picked === '') clear()
            else onSet(path, (schema['enum'] as unknown[]).find((option) => String(option) === picked) ?? picked)
          }}
        >
          {!required || value === undefined ? <NativeSelectOption value="">— not set —</NativeSelectOption> : null}
          {current !== '' && !options.includes(current) && (
            <NativeSelectOption value={current}>{current} (not allowed)</NativeSelectOption>
          )}
          {options.map((option) => (
            <NativeSelectOption key={option} value={option}>
              {option}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )
    }
    case 'boolean': {
      const fallback = typeof schema['default'] === 'boolean' ? schema['default'] : false
      const checked = typeof value === 'boolean' ? value : fallback
      return (
        <div className="flex items-center gap-2">
          <Checkbox
            id={id}
            disabled={readOnly}
            checked={checked}
            onCheckedChange={(next) => onSet(path, next === true)}
          />
          <span className="text-xs text-muted-foreground">
            {value === undefined ? `not set (${String(fallback)})` : String(value)}
          </span>
          {value !== undefined && !required && !readOnly && (
            <Button variant="ghost" size="sm" aria-label={`Unset ${formatPath(path)}`} onClick={() => onDelete(path)}>
              <XIcon />
            </Button>
          )}
        </div>
      )
    }
    case 'number':
      return <NumberInput id={id} schema={schema} path={path} value={value} readOnly={readOnly} onClear={clear} />
    case 'string':
      return (
        <Input
          id={id}
          className="h-8 font-mono text-xs"
          disabled={readOnly}
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={typeof schema['default'] === 'string' ? schema['default'] : undefined}
          onChange={(event) => {
            const next = event.currentTarget.value
            if (next === '' && !required) onDelete(path)
            else onSet(path, next)
          }}
        />
      )
    case 'list':
      return <ListEditor id={id} schema={schema} path={path} value={value} required={required} readOnly={readOnly} />
    case 'enum-list': {
      const options = ((schema['items'] as SchemaNode)['enum'] as unknown[]).map(String)
      const picked = Array.isArray(value) ? value.map(String) : []
      return (
        <div id={id} className="flex flex-wrap gap-3">
          {options.map((option) => (
            <label key={option} className="flex items-center gap-1.5 text-xs">
              <Checkbox
                disabled={readOnly}
                checked={picked.includes(option)}
                aria-label={option}
                onCheckedChange={(next) => {
                  const list = next === true ? [...picked, option] : picked.filter((item) => item !== option)
                  if (list.length === 0 && !required) onDelete(path)
                  else onSet(path, list)
                }}
              />
              <code className="font-mono">{option}</code>
            </label>
          ))}
        </div>
      )
    }
    default:
      return <YamlField id={id} path={path} value={value} required={required} readOnly={readOnly} />
  }
}

function NumberInput({
  id,
  schema,
  path,
  value,
  readOnly,
  onClear,
}: {
  readonly id: string
  readonly schema: SchemaNode
  readonly path: Path
  readonly value: unknown
  readonly readOnly: boolean
  readonly onClear: () => void
}) {
  const { onSet } = useForm()
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => setText(value === undefined ? '' : String(value)), [value])
  const integer = schema['type'] === 'integer'
  return (
    <Input
      id={id}
      type="number"
      inputMode={integer ? 'numeric' : 'decimal'}
      step={integer ? 1 : 'any'}
      className="h-8 w-40 font-mono text-xs"
      disabled={readOnly}
      value={text}
      placeholder={typeof schema['default'] === 'number' ? String(schema['default']) : undefined}
      onChange={(event) => {
        const next = event.currentTarget.value
        setText(next)
        if (next.trim() === '') return onClear()
        const parsed = Number(next)
        if (Number.isFinite(parsed) && (!integer || Number.isInteger(parsed))) onSet(path, parsed)
      }}
    />
  )
}

function ListEditor({
  id,
  schema,
  path,
  value,
  required,
  readOnly,
}: {
  readonly id: string
  readonly schema: SchemaNode
  readonly path: Path
  readonly value: unknown
  readonly required: boolean
  readonly readOnly: boolean
}) {
  const { onSet, onDelete } = useForm()
  const items = Array.isArray(value) ? value : []
  const itemSchema = (schema['items'] ?? {}) as SchemaNode
  const numeric = itemSchema['type'] === 'integer' || itemSchema['type'] === 'number'
  const where = formatPath(path)
  function write(next: unknown[]): void {
    if (next.length === 0 && !required) onDelete(path)
    else onSet(path, next)
  }
  return (
    <div id={id} className="flex flex-col gap-1.5" data-list={where}>
      {items.map((item, index) => (
        // Rows are positions in the list; a key per position is what they are.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <div key={index} className="flex items-center gap-1.5">
          <Input
            aria-label={`${where}[${index}]`}
            className="h-8 font-mono text-xs"
            disabled={readOnly}
            value={item === null || item === undefined ? '' : String(item)}
            onChange={(event) => {
              const raw = event.currentTarget.value
              const next = [...items]
              next[index] = numeric && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
              write(next)
            }}
          />
          {!readOnly && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Remove ${where}[${index}]`}
              onClick={() => write(items.filter((_, other) => other !== index))}
            >
              <XIcon />
            </Button>
          )}
        </div>
      ))}
      {!readOnly && (
        <Button variant="outline" size="sm" className="w-fit" onClick={() => write([...items, numeric ? 0 : ''])}>
          <PlusIcon /> Add item
        </Button>
      )}
      {readOnly && items.length === 0 && <span className="text-xs text-muted-foreground">empty</span>}
    </div>
  )
}

/**
 * The fallback for a subtree the form cannot draw faithfully: that subtree
 * alone, as YAML, applied when the box loses focus and only if it parses.
 */
function YamlField({
  id,
  path,
  value,
  required,
  readOnly,
}: {
  readonly id: string
  readonly path: Path
  readonly value: unknown
  readonly required: boolean
  readonly readOnly: boolean
}) {
  const { onSet, onDelete } = useForm()
  const shown = value === undefined ? '' : stringifyYaml(value, { lineWidth: 0 }).trimEnd()
  const [text, setText] = useState(shown)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setText(shown), [shown])
  if (readOnly) {
    return (
      <pre id={id} className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs" data-yaml-field>
        {shown === '' ? '—' : shown}
      </pre>
    )
  }
  return (
    <div className="flex flex-col gap-1" data-yaml-field>
      <Textarea
        id={id}
        className="min-h-20 font-mono text-xs"
        spellCheck={false}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        onBlur={() => {
          if (text === shown) return
          if (text.trim() === '') {
            setError(null)
            return required ? setError('Required.') : onDelete(path)
          }
          try {
            const parsed: unknown = parseYaml(text)
            setError(null)
            onSet(path, parsed)
          } catch {
            setError('Not valid YAML — not applied.')
          }
        }}
      />
      <span className="text-xs text-muted-foreground">Edited as YAML: the form does not draw this part.</span>
      {error !== null && <FieldError>{error}</FieldError>}
    </div>
  )
}

/** A schema description: prose with `code` spans, clamped until clicked. */
function Prose({ text, clamp = false }: { readonly text: string; readonly clamp?: boolean }) {
  const [open, setOpen] = useState(false)
  const parts = text.split('`')
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: expanding a description is a convenience, not a control
    <span
      className={cn('block', clamp && !open && 'line-clamp-2 cursor-pointer')}
      onClick={() => setOpen(true)}
    >
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed split of a fixed string
          <code key={index} className="font-mono text-[0.92em]">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </span>
  )
}
