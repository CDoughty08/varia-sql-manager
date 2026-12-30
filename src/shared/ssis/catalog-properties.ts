// Catalog Properties (SSISDB › Properties): the catalog's properties as rows by section, the draft its fields edit, what Apply
// sends (catalog.configure_catalog once per changed property, in a safe order), its Script, its commands and why it is read-only.
// The property list itself is src/shared/ssis/catalog.ts `catalogPropertySpecs`. Erasable TypeScript (no enums): Node tests run it.
import {
  catalogDatabase, catalogPropertySections, catalogPropertySpecs, catalogPropertyValueChars, loggingLevels, type CatalogPropertySection, type CatalogPropertySpec
} from './catalog.ts'
import type { SsisCatalogModel } from './schema.ts'

/** The document's subtitle ("Catalog Properties") and its tab's name ("Catalog Properties - SQL01"), naming the server as Operations does. */
export const catalogPropertiesTitle = 'Catalog Properties'
export const catalogPropertiesTabName = (server: string): string => `${catalogPropertiesTitle} - ${server}`

const specByName: ReadonlyMap<string, CatalogPropertySpec> = new Map(catalogPropertySpecs.map(spec => [spec.name, spec]))
export const catalogPropertySpec = (name: string): CatalogPropertySpec | undefined => specByName.get(name)

/** The logging levels the server-wide default may name (Custom, 100, is what a customized level sets, so it is not offered by itself). */
export const serverLoggingLevels = loggingLevels.filter(level => level.code !== 100)
/** The logging level list's value for a customized level. */
export const customizedLevelChoice = (name: string): string => `custom:${name}`

const canonicalInteger = (value: string): number | undefined => /^(0|[1-9][0-9]{0,8})$/.test(value) ? Number(value) : undefined

/** Whether configure_catalog takes this value for this property, in the one spelling Varia sends (SsisCatalogProperty.Accepts in C#). */
export function catalogPropertyAccepts(name: string, value: string): boolean {
  const spec = specByName.get(name)
  if (!spec?.writable || value.length > catalogPropertyValueChars) return false
  const editor = spec.editor, number = canonicalInteger(value)
  switch (editor.kind) {
    case 'boolean': return value === 'TRUE' || value === 'FALSE'
    case 'integer': return number !== undefined && number >= editor.min && number <= editor.max
    case 'choice': return number !== undefined && editor.choices.some(choice => choice.code === number)
    case 'loggingLevel': return number !== undefined && loggingLevels.some(level => level.code === number)
    // eslint-disable-next-line no-control-regex
    case 'customizedLevel': return value.length > 0 && value.length <= 128 && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
    default: return false
  }
}

/** One row: a catalogue property the catalog has, or one it has that the catalogue does not name (read-only, under General). */
export interface CatalogPropertyRow { readonly name: string; readonly value: string; readonly spec?: CatalogPropertySpec }
/** The rows each section shows, in the catalogue's order; a section with none (Execution before SQL Server 2017) is left out. */
export function catalogPropertyRows(model: Pick<SsisCatalogModel, 'properties'>): readonly { readonly section: CatalogPropertySection; readonly title: string; readonly rows: readonly CatalogPropertyRow[] }[] {
  const values = new Map((model.properties ?? []).map(item => [item.name, item.value]))
  const known = catalogPropertySpecs.filter(spec => !spec.hidden && values.has(spec.name)).map(spec => ({ name: spec.name, value: values.get(spec.name)!, spec }))
  const other = (model.properties ?? []).filter(item => !specByName.has(item.name)).map(item => ({ name: item.name, value: item.value }))
  return catalogPropertySections.map(section => ({
    section: section.id, title: section.title,
    rows: [...known.filter(row => row.spec.section === section.id), ...section.id === 'general' ? other : []] as readonly CatalogPropertyRow[]
  })).filter(group => group.rows.length > 0)
}

/** A read-only row's words: a choice's label, True or False, or the value as the catalog keeps it. */
export function catalogPropertyText(row: CatalogPropertyRow, customized?: string): string {
  const editor = row.spec?.editor
  if (!editor) return row.value
  if (editor.kind === 'boolean') return row.value.toUpperCase() === 'TRUE' ? 'True' : row.value.toUpperCase() === 'FALSE' ? 'False' : row.value
  if (editor.kind === 'choice') return editor.choices.find(choice => String(choice.code) === row.value)?.label ?? row.value
  if (editor.kind === 'loggingLevel') return row.value === '100' && customized ? customized : loggingLevels.find(level => String(level.code) === row.value)?.label ?? row.value
  return row.value
}

/** The draft: each writable property the catalog has, as its value in configure_catalog's spelling (an integer as typed). */
export type CatalogDraft = Readonly<Record<string, string>>
export function initialCatalogDraft(model: Pick<SsisCatalogModel, 'properties'>): CatalogDraft {
  const draft: Record<string, string> = {}
  for (const item of model.properties ?? []) {
    const spec = specByName.get(item.name)
    if (spec?.writable) draft[item.name] = spec.editor.kind === 'boolean' ? item.value.toUpperCase() : item.value
  }
  return draft
}

/** The logging level list's value for a draft: a level's code, or a customized level's choice when the level is Custom (100). */
export function loggingLevelChoice(draft: CatalogDraft): string {
  const level = draft.SERVER_LOGGING_LEVEL ?? '', custom = draft.SERVER_CUSTOMIZED_LOGGING_LEVEL ?? ''
  return level === '100' && custom ? customizedLevelChoice(custom) : level
}
/** The draft after choosing from the logging level list: a level sets SERVER_LOGGING_LEVEL; a customized level sets both. */
export function chooseLoggingLevel(draft: CatalogDraft, choice: string): CatalogDraft {
  return choice.startsWith('custom:') ? { ...draft, SERVER_LOGGING_LEVEL: '100', SERVER_CUSTOMIZED_LOGGING_LEVEL: choice.slice('custom:'.length) } : { ...draft, SERVER_LOGGING_LEVEL: choice }
}

/** What is wrong with a draft's values, by property: integers out of range (configure_catalog's own bounds), or not whole numbers.
 *  With `base` (the read's draft), only values the user changed: one the catalog already holds is not the user's to fix. */
export function catalogDraftProblems(draft: CatalogDraft, base?: CatalogDraft): Readonly<Record<string, string>> {
  const problems: Record<string, string> = {}
  for (const [name, value] of Object.entries(draft)) {
    const editor = specByName.get(name)?.editor
    if (editor?.kind !== 'integer' || (base && base[name] === value)) continue
    const number = /^\s*\d+\s*$/.test(value) ? Number(value) : undefined
    if (number === undefined || number < editor.min || number > editor.max) problems[name] = `Enter a whole number from ${editor.min.toLocaleString('en-US')} to ${editor.max.toLocaleString('en-US')}${editor.unit ? ` ${editor.unit}` : ''}.`
  }
  return problems
}

/** A changed property, as Apply sends it and its Script shows it. */
export interface CatalogPropertyChange { readonly name: string; readonly value: string }
/**
 * What Apply sends: every writable property whose draft differs from the model, integers in their canonical spelling, in the catalogue's
 * order. The logging level is one change: a customized level sets SERVER_CUSTOMIZED_LOGGING_LEVEL alone (configure_catalog then sets the
 * level to 100, and refuses 100 before a customized level is set), Custom again over the same customized level sets the level alone.
 */
export function catalogPropertyChanges(model: Pick<SsisCatalogModel, 'properties'>, draft: CatalogDraft): readonly CatalogPropertyChange[] {
  const base = initialCatalogDraft(model), changes: CatalogPropertyChange[] = []
  const canonical = (name: string, value: string) => specByName.get(name)?.editor.kind === 'integer' && /^\s*\d+\s*$/.test(value) ? String(Number(value)) : value
  for (const spec of catalogPropertySpecs) {
    if (spec.name === 'SERVER_LOGGING_LEVEL') changes.push(...levelChanges(base, draft))
    if (!spec.writable || !(spec.name in base) || spec.editor.kind === 'loggingLevel' || spec.editor.kind === 'customizedLevel') continue
    const value = canonical(spec.name, draft[spec.name] ?? base[spec.name])
    if (value !== base[spec.name]) changes.push({ name: spec.name, value })
  }
  return changes
}
function levelChanges(base: CatalogDraft, draft: CatalogDraft): CatalogPropertyChange[] {
  if (!('SERVER_LOGGING_LEVEL' in base) || loggingLevelChoice(base) === loggingLevelChoice(draft)) return []
  const level = draft.SERVER_LOGGING_LEVEL, custom = draft.SERVER_CUSTOMIZED_LOGGING_LEVEL ?? ''
  if (level === '100' && custom && custom !== (base.SERVER_CUSTOMIZED_LOGGING_LEVEL ?? '')) return [{ name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', value: custom }]
  return level === undefined || level === base.SERVER_LOGGING_LEVEL ? [] : [{ name: 'SERVER_LOGGING_LEVEL', value: level }]
}

/** A fresh read's draft with changes laid on it again: the edits a CONFLICT, Stop or failure left unapplied, over what the catalog holds now
 *  (a change the catalog already has is then no change). */
export function rebaseCatalogDraft(model: Pick<SsisCatalogModel, 'properties'>, changes: readonly CatalogPropertyChange[]): CatalogDraft {
  let draft = initialCatalogDraft(model)
  for (const change of changes) {
    if (change.name === 'SERVER_CUSTOMIZED_LOGGING_LEVEL') draft = chooseLoggingLevel(draft, customizedLevelChoice(change.value))
    else if (change.name in draft) draft = { ...draft, [change.name]: change.value }
  }
  return draft
}

/** The step a change is in Apply's result: "Set Retention Period (days) to 90". */
export function catalogChangeSummary(change: CatalogPropertyChange): string {
  const spec = specByName.get(change.name)
  if (!spec) return change.name
  if (spec.editor.kind === 'customizedLevel') return `Set ${specByName.get('SERVER_LOGGING_LEVEL')!.label} to ${change.value}`
  return `Set ${spec.label} to ${catalogPropertyText({ name: change.name, value: change.value, spec })}`
}

const literal = (text: string) => `N'${text.replace(/'/g, "''")}'`
/** The Script drawer: the calls Apply makes, as a query can run them. */
export function catalogPropertiesScript(changes: readonly CatalogPropertyChange[]): string {
  if (!changes.length) return ''
  return [
    `-- Each call is its own Configure catalog operation in ${catalogDatabase}.`,
    ...changes.map(change => `EXEC [${catalogDatabase}].[catalog].[configure_catalog] @property_name = ${literal(change.name)}, @property_value = ${literal(change.value)};`),
    ''
  ].join('\n')
}

/** Why the properties cannot change here, or undefined when they can: a login that is not ssis_admin or sysadmin cannot read them either,
 *  and a box server's SSISDB refuses configure_catalog to SQL Server logins (27123), as it does every write. */
export const catalogPropertiesText = {
  notAdmin: 'Only members of ssis_admin or sysadmin can read or change the catalog\'s properties.',
  windowsAuth: (server: string) => `SSISDB changes its properties only for Windows logins. Connect to ${server} again with Windows authentication to change them.`,
  applied: 'The changes were applied.',
  stale: 'What the catalog holds now may differ from what is shown. Refresh to read it again; your changes are kept.',
  fixFirst: 'Fix the values marked in red before scripting.',
  truncated: 'The catalog has more properties than Varia reads; they cannot be changed here.',
  maintenance: 'Clean logs periodically and Periodically remove old versions run in the SSIS Server Maintenance Job (SQL Server Agent), daily at midnight by default.'
} as const
export function catalogReadOnlyReason(model: Pick<SsisCatalogModel, 'profile' | 'properties' | 'truncated'>, server: string): string | undefined {
  if (!model.profile.roles.admin || !model.properties) return catalogPropertiesText.notAdmin
  if (model.profile.auth === 'sql' && !model.profile.cloud) return catalogPropertiesText.windowsAuth(server)
  if (model.truncated) return catalogPropertiesText.truncated
  return undefined
}

/** The commands: Properties on the SSISDB node, and the document's Refresh, Discard Changes and Apply (the palette offers them too). */
export type CatalogPropertiesCommandId = 'ssis.catalogProperties' | 'ssisCatalogProperties.apply' | 'ssisCatalogProperties.discard' | 'ssisCatalogProperties.refresh' | 'ssisCatalogProperties.stop'
export interface CatalogPropertiesCommandEntry {
  readonly title: string
  readonly category: 'Integration Services'
  readonly icon: 'settings-gear' | 'check' | 'discard' | 'refresh' | 'debug-stop'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly menus?: readonly { readonly menu: 'explorer.context'; readonly group: string; readonly order: number; readonly title: string; readonly mnemonic: string; readonly when: string }[]
}
const inDocument = 'backendReady && activeDocumentIsSsisCatalog'
export function catalogPropertiesCommandEntries(): { readonly [K in CatalogPropertiesCommandId]: CatalogPropertiesCommandEntry } {
  return {
    // Its access key is R: All Operations already has P on this menu (BigQuery's Properties does the same).
    'ssis.catalogProperties': {
      title: catalogPropertiesTitle, category: 'Integration Services', icon: 'settings-gear', keywords: ['ssis', 'ssisdb', 'catalog', 'properties', 'retention', 'versions', 'logging', 'configure'],
      precondition: "backendReady && explorerSelectionKind == 'ssisCatalog'", unavailableHint: 'Select SSISDB under Integration Services Catalogs in Object Explorer.',
      menus: [{ menu: 'explorer.context', group: '9_properties', order: 1, title: 'Properties', mnemonic: 'r', when: "explorerNode == 'ssisCatalog' && !explorerServerLost" }]
    },
    'ssisCatalogProperties.apply': {
      title: 'Apply Catalog Properties', category: 'Integration Services', icon: 'check', keywords: ['ssis', 'ssisdb', 'save', 'ok', 'configure', 'retention'],
      precondition: inDocument, unavailableHint: 'Change a catalog property first.'
    },
    'ssisCatalogProperties.discard': {
      title: 'Discard Catalog Property Changes', category: 'Integration Services', icon: 'discard', keywords: ['ssis', 'ssisdb', 'revert', 'undo'],
      precondition: inDocument, unavailableHint: 'There are no changes to discard.'
    },
    'ssisCatalogProperties.refresh': {
      title: 'Refresh Catalog Properties', category: 'Integration Services', icon: 'refresh', keywords: ['ssis', 'ssisdb', 'reload', 'read'],
      precondition: inDocument, unavailableHint: 'Apply or discard the changes first, on a connected server.'
    },
    // No backendReady: Stop must work while the backend is busy with the Apply it stops.
    'ssisCatalogProperties.stop': {
      title: 'Stop Applying Catalog Properties', category: 'Integration Services', icon: 'debug-stop', keywords: ['ssis', 'ssisdb', 'cancel', 'apply'],
      precondition: 'activeDocumentIsSsisCatalog', unavailableHint: 'The changes are not being applied.'
    }
  }
}
