import { bothProviders, providerIds, type ProviderId } from '../providers'
import { queryHintCatalog, queryHintSample, type QueryHintId } from '../query-hints/catalog'
import { choice, hintControls, range, toggle } from './query-hint-controls'
import type { SettingDef, SettingPage } from './types'

export const hintPrefix = 'textEditor.queryHints'
const modes = { off: 'Off', onDemand: 'On demand', smart: 'Smart', statement: 'Current statement', always: 'Always' }
export const hintModeLabels = { inherit: 'Inherit', ...modes }
export type HintMode = keyof typeof hintModeLabels
const scopes = { all: 'All eligible sites', statement: 'Current statement' }
const density = { compact: 'Compact', full: 'Full' }
const general = {
  enabled: toggle('Enable query hints'),
  defaultMode: choice('Default visibility', modes, 'smart'),
  typingPause: range('Typing pause', 100, 5000, 500, 'ms'),
  hold: choice('Hold to reveal', { none: 'Use the command only', altShift: 'Alt + Shift', ctrlAlt: 'Ctrl + Alt' }, 'none'),
  maxItems: range('Maximum items to display', 100, 2000, 2000),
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
  opacity: range('Text opacity', 70, 100, 85, '%'),
  hover: toggle('Show details on hover'),
  hideCaret: toggle('Hide on the caret line', false),
  hideEditing: toggle('Hide while editing'),
  icons: toggle('Show action icons'),
  actionCap: range('Actions per statement row', 1, 12, 4),
  objectSite: choice('Object information', { statement: 'Statement row', source: 'FROM or JOIN line' }, 'statement')
}
const common = {
  mode: choice('Visibility', hintModeLabels, 'inherit'),
  scope: choice('Limit to', { ...scopes, selection: 'Selection' }, 'all'),
  detail: choice('Label detail', { brief: 'Brief', detailed: 'Detailed' }, 'brief'),
  priority: range('Display priority', 0, 100, 50)
}
const runScope = choice('Limit to', scopes, 'all')
const pages = {
  general: 'General', inline: 'Inline', statement: 'Statements', trace: 'Tracing', appearance: 'Appearance',
  sqlserver: 'SQL Server overrides', bigquery: 'BigQuery overrides'
}

const pageDescriptions: Partial<Record<keyof typeof pages, string>> = {
  general: 'Show information alongside SQL without changing the query. Hints use local analysis and available metadata.',
  statement: 'Inspect local declarations and indexed objects. A reference list opens at the original source range.',
  inline: 'Choose what to show beside each expression. Complex expressions can have unknown types and receive no label.',
  appearance: 'Adjust label spacing, readability and visibility while you work.',
  sqlserver: 'Override visibility for SQL Server. Inherit follows each hint setting, then the general default.',
  bigquery: 'Override visibility for BigQuery. Inherit follows each hint setting, then the general default.'
}

const help: Record<string, string> = {
  enabled: 'Turn query hints on or off for all editors. Turning them off keeps your preferences.',
  defaultMode: 'Smart picks useful sites for each hint. On demand waits for Show hints now or the hold gesture.',
  typingPause: 'Wait this long after typing before refreshing hints.',
  hold: 'Temporarily reveal eligible hints while holding these keys. Show hints now also works without a gesture.',
  maxItems: 'Hide hints when the local analysis contains more items than this limit. Also cap the number of visible labels.',
  localInference: 'Infer types, conversions and narrowing risks locally from the SQL and metadata already available to the editor.',
  inlineDensity: 'Choose how much space inline labels use.',
  statementDensity: 'Use compact rows or include more context in statement labels.',
  icons: 'Add an icon to actions on statement rows.',
  actionCap: 'Move excess labels to the statement row’s overflow menu.',
  objectSite: 'Place indexed object facts on the statement’s first line or the line containing each reference.',
  countDetail: 'Include available names or explain which items were counted when inspecting a hint.',
  countBy: 'Count distinct statements or individual references. The list always includes each original reference.',
  firstOnly: 'Show only the first eligible mention of each object in a statement.',
  compactNames: 'Shorten names in labels where possible.',
  brackets: 'Enclose labels in square brackets, such as [tinyint].',
  align: 'Line up labels on consecutive projections where space allows.',
  maxGap: 'Skip alignment when the gap would be wider than this many columns.',
  labels: 'Show the highest priority labels first. Additional labels are available through overflow.',
  maxWidth: 'Limit the width of each label in pixels.',
  fontSize: 'Choose the size of inline labels independently of the SQL text.',
  opacity: 'Adjust label opacity while preserving readable contrast.',
  hover: 'Show details when the pointer rests on a hint.',
  hideCaret: 'Keep the line containing the text cursor clear of hints.',
  hideEditing: 'Temporarily hide hints during edits.',
  'viewPlan.mode': 'Open a retained SQL Server plan or check the matching BigQuery job for execution stages. Check plan reads job metadata on demand. Some jobs have no stages.',
  'viewPlan.showJobId': 'Include the BigQuery job ID in the plan link independently of the View job label.',
  mode: 'Inherit uses the general visibility setting unless a provider overrides it.',
  scope: 'Narrow the eligible sites. Selection shows nothing when there is no selection.',
  'run.scope': 'Show Run on all eligible statements or only the current one. Clear any selection to use Run.',
  priority: 'Higher values take precedence when labels compete for space.',
  detail: 'Choose a brief or detailed label.',
  columnOnly: 'Show only conversions on a column, skipping literals, parameters and computed expressions.',
  'implicitConversion.widening': 'Include type changes that preserve the source range.',
  'implicitConversion.lossy': 'Include changes that can lose information or reject a value.',
  'narrowing.precision': 'Include smaller integer ranges or potential precision loss in floating-point conversions.',
  'narrowing.scale': 'Include destinations that keep fewer fractional digits.',
  'narrowing.width': 'Include shorter text and binary destinations. Unknown sizes never prove overflow.',
  'narrowing.encoding': 'Include text conversions where a change of encoding can affect the value.',
  'narrowing.explicitCasts': 'Include narrowing caused by a written cast in a supported expression.',
  'narrowing.certain': 'Include literals proven to exceed a destination width.',
  'narrowing.potential': 'Include type-level risks where individual values could still fit.',
  'narrowing.units': 'Identify bytes, UTF-16 code units and GoogleSQL characters in narrowing hints.',
  'outputType.direct': 'Include direct column references where the type is known.',
  'outputType.casts': 'Include explicit casts with a known target type.',
  'outputType.literals': 'Include literals where the dialect determines their type.',
  'outputType.numericFacets': 'Show numeric precision and scale when known.',
  'outputType.length': 'Include known lengths, such as varchar(64).',
  'outputType.casing': 'Use the dialect’s type names or force uppercase or lowercase.',
  'outputType.depth': 'Choose how many levels of GoogleSQL ARRAY and STRUCT types to show. Zero shows only the outer type.',
  'insertTarget.implicit': 'Use declared table order only when every writable target is known.',
  'relationship.multiplicity': 'Mark a referenced key as unique only when a usable unique index covers all matched columns.',
  'relationship.unenforced': 'Include declared-only keys and unenforced BigQuery constraints.',
  'partialKey.predicate': 'Show a read-only preview of missing comparisons in the hint details.',
  'partialKey.declared': 'Include declared-only keys and unenforced BigQuery constraints.',
  'argument.literalsOnly': 'Show parameter names only beside literal values.',
  'nullability.states': 'Choose Changed only for columns made nullable by a join, or Both states to include known non-nullable results.',
  'nullability.style': 'Use words or a compact symbol to indicate nullability.',
  'ordinal.orderBy': 'Identify the projected column referenced by a position in ORDER BY.',
  'ordinal.groupBy': 'Identify positional references in GoogleSQL GROUP BY. SQL Server does not use these positions.',
  'ordinal.expression': 'Choose the source expression or prefer its alias when available.',
  'ordinal.maxLength': 'Limit how much of the source expression appears in a label.'
}

type HintSpec = typeof queryHintCatalog
const dependencies = {
  actionCap: ['starAction', 'starPreview', ...Object.keys(queryHintCatalog).filter(id => queryHintCatalog[id as QueryHintId].surface === 'statement') as StatementId[]],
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
    const option = key.split('.').at(-1)!
    const guidance = provider ? pageDescriptions[provider] : (id && help[`${id}.${option}`]) || help[option]
    const sample = id === 'viewPlan' && option === 'showJobId' ? queryHintSample(id, 'bigquery') + ' · job_123'
      : id === 'outputType' && option === 'depth' ? '[ARRAY<STRUCT<INT64>>]' : id && queryHintSample(id, provider)
    const description = `${guidance ?? label + ' in the query editor.'}${sample ? ' The editor can show ' + sample + '.' : ''}`
    const group = provider ? 'Visibility overrides' : hint?.label
    const title = provider ? `${pages[provider]} · ${label}` : undefined
    const def = { ...control, key, page: `${hintPrefix}.${page}`, group, label, title, description, keywords: ['CodeLens', 'inlay', id ?? page, key] }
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
      settingsPages.push({ id, title, parent: hintPrefix, providers, layout: 'form', description: pageDescriptions[name as keyof typeof pages] })
    }
  }
  // The loops above materialize the literal-key union used by the central settings catalogue.
  const definitions = rows.map(row => row.def) as unknown as readonly Exclude<HintDefinition<I>, { key: Excluded }>[]
  const defaults = Object.fromEntries(rows.map(row => [row.def.key, row.def.default])) as HintOverrides
  return { rows: rows as readonly HintRow[], definitions, pages: settingsPages, defaults }
}

export const activeHintIds = ['outputType', 'nullability', 'ordinal', 'insertTarget', 'setMapping', 'trace', 'lineage',
  'starCount', 'starPreview', 'starAction', 'argument', 'relationship', 'partialKey', 'implicitConversion', 'narrowing',
  'cteColumns', 'cteReferences', 'cteSchema', 'tempColumns', 'tempReads', 'tempWrites', 'tempSchema',
  'objectKind', 'objectColumns', 'objectIndexes', 'objectPeek', 'describeSchema', 'scanBytes', 'scanCost', 'estimateDetails',
  'run', 'lastRun', 'duration', 'rowCount', 'viewResults', 'viewHistory', 'viewPlan', 'viewJob', 'ctePreview'] as const
export type ActiveHintId = typeof activeHintIds[number]
export const activeHintSettings = makeHintSettings(activeHintIds, [
  'textEditor.queryHints.describeSchema.scope',
  'textEditor.queryHints.viewPlan.children',
  'textEditor.queryHints.appearance.hideEditing',
  'textEditor.queryHints.trace.priority'
])

export function supportsActiveHint(id: ActiveHintId, provider: ProviderId) {
  return supportsHint(id, provider) && Object.hasOwn(activeHintSettings.defaults, hintModeKey(id, provider))
}
export type ActiveHintKey = typeof activeHintSettings.definitions[number]['key']
