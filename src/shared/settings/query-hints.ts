import { bothProviders, providerIds, type ProviderId } from '../providers'
import { queryHintCatalog, type QueryHintId } from '../query-hints/catalog'
import { choice, hintControls, range, toggle } from './query-hint-controls'
import type { SettingDef, SettingPage } from './types'

export const hintPrefix = 'textEditor.queryHints'
const modes = { off: 'Off', onDemand: 'On demand', smart: 'Smart', statement: 'Current statement', always: 'Always' }
const overrides = { inherit: 'Inherit', ...modes }
export type HintMode = keyof typeof overrides
const scopes = { all: 'All eligible sites', statement: 'Current statement' }
const density = { compact: 'Compact', full: 'Full' }
const general = {
  enabled: toggle('Enable query hints'),
  defaultMode: choice('Default visibility', modes, 'smart'),
  typingPause: range('Typing pause', 100, 5000, 500, 'ms'),
  hold: choice('Hold to reveal', { none: 'Use the command only', altShift: 'Alt + Shift', ctrlAlt: 'Ctrl + Alt' }, 'none'),
  maxItems: range('Maximum analysis items', 100, 2000, 2000),
  localInference: toggle('Use local type inference'),
  describedSchema: toggle('Use SQL Server described schemas'),
  estimatedSchema: toggle('Use BigQuery dry-run schemas'),
  resultSchema: toggle('Use exact result metadata')
}
const appearance = {
  inlineDensity: choice('Inline density', density, 'compact'),
  statementDensity: choice('Statement density', density, 'compact'),
  compactNames: toggle('Use short names'),
  brackets: toggle('Show brackets'),
  align: toggle('Align consecutive projections', false),
  maxGap: range('Maximum alignment gap', 1, 80, 20, 'columns'),
  labels: range('Maximum labels per line', 1, 12, 3),
  maxWidth: range('Maximum hint width', 40, 800, 280, 'px'),
  fontSize: range('Hint font size', 11, 32, 11, 'px'),
  opacity: range('Text opacity', 60, 100, 85, '%'),
  hover: toggle('Show details on hover'),
  hideCaret: toggle('Hide on the caret line', false),
  hideEditing: toggle('Hide while editing'),
  icons: toggle('Show action icons'),
  actionCap: range('Actions per statement row', 1, 12, 4),
  objectSite: choice('Object information', { statement: 'Statement row', source: 'FROM or JOIN line' }, 'statement')
}
const common = {
  mode: choice('Visibility', overrides, 'inherit'),
  scope: choice('Limit to', { ...scopes, selection: 'Selection' }, 'all'),
  detail: choice('Label detail', { brief: 'Brief', detailed: 'Detailed' }, 'brief'),
  priority: range('Display priority', 0, 100, 50)
}
const runScope = choice('Limit to', scopes, 'all')
const pages = {
  general: 'General', inline: 'Inline', statement: 'Statements', trace: 'Tracing', appearance: 'Appearance',
  sqlserver: 'SQL Server overrides', bigquery: 'BigQuery overrides'
}

type HintSpec = typeof queryHintCatalog
const dependencies = {
  describedSchema: ['describeSchema'], estimatedSchema: ['estimateDetails'], resultSchema: ['viewResults'],
  objectSite: ['objectKind', 'objectColumns', 'objectIndexes', 'objectPeek']
} as const satisfies Record<string, readonly QueryHintId[]>
const statementOptions = ['statementDensity', 'icons', 'actionCap'] as const
const inlineOptions = ['inlineDensity', 'brackets', 'align', 'maxGap', 'labels'] as const
type StatementId = { [K in QueryHintId]: HintSpec[K]['surface'] extends 'statement' ? K : never }[QueryHintId]
type RequiredBy<K> = K extends keyof typeof dependencies ? (typeof dependencies)[K][number]
  : K extends typeof statementOptions[number] ? StatementId
  : K extends typeof inlineOptions[number] ? Exclude<QueryHintId, StatementId> : QueryHintId
type Active<T, I> = { [K in keyof T as Extract<I, RequiredBy<K>> extends never ? never : K]: T[K] }
type Control = ReturnType<typeof choice | typeof toggle | typeof range>
type Definition<Key extends string, T> = Key extends string ? T & { readonly key: Key, readonly page: string, readonly description: string } : never
type Group<Prefix extends string, T> = {
  [K in keyof T & string]: Definition<`${Prefix}.${K}`, T[K]>
}[keyof T & string]
type PerId<I extends QueryHintId> = {
  [K in I]: Group<`${typeof hintPrefix}.${K}`, (typeof hintControls)[K] & (K extends 'run' ? Omit<typeof common, 'scope'> & { scope: typeof runScope } : typeof common)>
    | Definition<`${typeof hintPrefix}.${K}.${HintSpec[K]['providers'][number]}.mode`, typeof common.mode>
}[I]
type HintDefinition<I extends QueryHintId> = Group<typeof hintPrefix, Active<typeof general, I>>
  | Group<`${typeof hintPrefix}.appearance`, Active<typeof appearance, I>> | PerId<I>
type Def = HintDefinition<QueryHintId>
type Value<T> = T extends { type: 'enum', values: readonly { value: infer V }[] } ? V : T extends { type: 'integer' } ? number : boolean
export type HintValues = { readonly [D in Def as D['key']]: Value<D> }
export type HintKey = keyof HintValues
export type HintOverrides = Partial<HintValues>

export function supportsHint(id: QueryHintId, provider: ProviderId): boolean {
  return (queryHintCatalog[id].providers as readonly ProviderId[]).includes(provider)
}
export function hintModeKey(id: QueryHintId, provider?: ProviderId): Extract<HintKey, `${string}.mode`> {
  if (provider && !supportsHint(id, provider)) throw new Error('Unsupported hint provider.')
  return (provider ? `${hintPrefix}.${id}.${provider}.mode` : `${hintPrefix}.${id}.mode`) as Extract<HintKey, `${string}.mode`>
}

export interface HintRow {
  readonly def: SettingDef
  readonly id?: QueryHintId
  readonly provider?: ProviderId
}

/** A caller supplies the working features. Nothing is registered just by defining a future hint. */
export function makeHintSettings<const I extends QueryHintId, const Excluded extends HintKey = never>(
  ids: readonly I[], withheld: readonly Excluded[] = []
) {
  const rows: HintRow[] = []
  const excluded = new Set<string>(withheld)
  const add = (page: keyof typeof pages, key: string, control: Control, id?: QueryHintId, provider?: ProviderId) => {
    if (excluded.has(key)) return
    const hint = id && queryHintCatalog[id]
    const label = hint ? `${hint.label} · ${control.label}` : control.label
    const description = hint ? `${label}. The editor can show ${hint.sample}.` : `${label} in the query editor.`
    const title = provider ? `${pages[provider]} · ${label}` : undefined
    const def = { ...control, key, page: `${hintPrefix}.${page}`, label, title, description, keywords: ['CodeLens', 'inlay', id ?? page] }
    rows.push({ def, id, provider })
  }
  const active = (key: string) => {
    if (Object.hasOwn(dependencies, key)) {
      const required: readonly QueryHintId[] = dependencies[key as keyof typeof dependencies]
      return ids.some(id => required.includes(id))
    }
    if (statementOptions.some(option => option === key)) return ids.some(id => queryHintCatalog[id].surface === 'statement')
    if (inlineOptions.some(option => option === key)) return ids.some(id => queryHintCatalog[id].surface === 'inline')
    return ids.length > 0
  }
  for (const [key, control] of Object.entries(general)) if (active(key)) add('general', `${hintPrefix}.${key}`, control)
  for (const [key, control] of Object.entries(appearance)) if (active(key)) add('appearance', `${hintPrefix}.appearance.${key}`, control)
  for (const id of new Set(ids)) {
    const hint = queryHintCatalog[id]
    const page = id === 'trace' ? 'trace' : hint.surface
    const controls = {
      ...common, ...hintControls[id], mode: { ...common.mode, default: hint.defaultMode },
      scope: id === 'run' ? runScope : common.scope
    }
    for (const [key, control] of Object.entries(controls)) add(page, `${hintPrefix}.${id}.${key}`, control, id)
    for (const provider of providerIds) {
      if (supportsHint(id, provider)) add(provider, hintModeKey(id, provider), common.mode, id, provider)
    }
  }
  const settingsPages: SettingPage[] = ids.length ? [{ id: hintPrefix, title: 'Query Hints', parent: 'textEditor', providers: bothProviders }] : []
  for (const [name, title] of Object.entries(pages)) {
    const id = `${hintPrefix}.${name}`
    if (rows.some(row => row.def.page === id)) {
      const providers = name === 'bigquery' || name === 'sqlserver' ? [name] as const : bothProviders
      settingsPages.push({ id, title, parent: hintPrefix, providers, layout: 'form' })
    }
  }
  // The loops above materialize the literal-key union used by the central settings catalogue.
  const definitions = rows.map(row => row.def) as unknown as readonly Exclude<HintDefinition<I>, { key: Excluded }>[]
  const defaults = Object.fromEntries(rows.map(row => [row.def.key, row.def.default])) as HintOverrides
  return { rows: rows as readonly HintRow[], definitions, pages: settingsPages, defaults }
}
