// The SSIS Catalog (SSISDB): its code tables, the views ssis.describe reads, the kinds each view describes, error codes and
// limits. It is the only declaration of SSIS semantics: main's zod schemas, docs/integration-services.md and the backend
// read it, the backend embedding ssisCatalogJson() as Ssis/ssis-catalog.json (a vitest file snapshot keeps that copy in
// sync). The tree's SSIS kinds and folders are Object Explorer's (src/shared/explorer/catalog.ts). Erasable TypeScript (no
// enums), so Node's type stripping can load it too.
import type { FolderId, NodeKind } from '../explorer/catalog.ts'
import type { IconId } from '../icons.ts'

/** SSMS fixes the catalog's name; only the backend's internal test option points it at a fake catalog. */
export const catalogDatabase = 'SSISDB'

export interface CodeLabel { readonly code: number; readonly label: string }

/** catalog.operations.operation_type, with SSMS's names for them. */
export const operationTypes: readonly CodeLabel[] = [
  { code: 1, label: 'Integration Services initialization' },
  { code: 2, label: 'Operation cleanup' },
  { code: 3, label: 'Project version cleanup' },
  { code: 101, label: 'Deploy project' },
  { code: 102, label: 'Export project' },
  { code: 106, label: 'Restore project' },
  { code: 200, label: 'Create and start execution' },
  { code: 202, label: 'Stop operation' },
  { code: 300, label: 'Validate project' },
  { code: 301, label: 'Validate package' },
  { code: 1000, label: 'Configure catalog' }
]
/** A row's tone in the Operations grid (one of the live grid's tones, src/shared/live/catalog.ts liveTones). */
export type OperationTone = 'error' | 'warning' | 'muted'
/**
 * catalog.operations.status, with the tone an Operations row takes: none for one that is running, pending, succeeded or
 * completed. The grid's running tone is the accent's hue, as its selection is, so open rows toned with it read as selected.
 */
export const operationStatuses: readonly (CodeLabel & { readonly tone?: OperationTone })[] = [
  { code: 1, label: 'Created', tone: 'muted' },
  { code: 2, label: 'Running' },
  { code: 3, label: 'Canceled', tone: 'muted' },
  { code: 4, label: 'Failed', tone: 'error' },
  { code: 5, label: 'Pending' },
  { code: 6, label: 'Ended unexpectedly', tone: 'error' },
  { code: 7, label: 'Succeeded' },
  { code: 8, label: 'Stopping', tone: 'warning' },
  { code: 9, label: 'Completed' }
]
/** Statuses an operation can still leave, and those it cannot. */
export const openStatuses = [1, 2, 5, 8] as const
export const finalStatuses = [3, 4, 6, 7, 9] as const

export type MessageTone = 'error' | 'warning' | 'info' | 'muted'
/**
 * catalog.operation_messages.message_type: its label, the SSIS event that logs it (the Integration Services document's event
 * chips, named as SSIS names them), and the tone a log row takes. -1 (Unknown) also holds every type this list does not name,
 * so the type filter leaves no message out.
 */
export const messageTypes: readonly (CodeLabel & { readonly event: string; readonly tone: MessageTone })[] = [
  { code: -1, label: 'Unknown', event: 'Unknown', tone: 'info' },
  { code: 10, label: 'Pre-validate', event: 'PreValidate', tone: 'info' },
  { code: 20, label: 'Post-validate', event: 'PostValidate', tone: 'info' },
  { code: 30, label: 'Pre-execute', event: 'PreExecute', tone: 'info' },
  { code: 40, label: 'Post-execute', event: 'PostExecute', tone: 'info' },
  { code: 50, label: 'Status change', event: 'StatusChange', tone: 'info' },
  { code: 60, label: 'Progress', event: 'Progress', tone: 'muted' },
  { code: 70, label: 'Information', event: 'Information', tone: 'info' },
  { code: 80, label: 'Variable value changed', event: 'VariableValueChanged', tone: 'info' },
  { code: 90, label: 'Diagnostic', event: 'Diagnostic', tone: 'muted' },
  { code: 100, label: 'Query cancel', event: 'QueryCancel', tone: 'info' },
  { code: 110, label: 'Warning', event: 'Warning', tone: 'warning' },
  { code: 120, label: 'Error', event: 'Error', tone: 'error' },
  { code: 130, label: 'Task failed', event: 'TaskFailed', tone: 'error' },
  { code: 140, label: 'Diagnostic (extended)', event: 'DiagnosticEx', tone: 'info' },
  { code: 200, label: 'Custom', event: 'Custom', tone: 'info' },
  { code: 400, label: 'Non-diagnostic', event: 'NonDiagnostic', tone: 'info' }
]
/** The message types' order in the event chips: the order a run logs them (validate, execute, its messages, then post-execute),
 *  then the rarer ones. Every messageTypes code appears once. */
export const messageTypeOrder: readonly number[] = [10, 20, 30, 60, 70, 110, 120, 130, 40, 50, 80, 100, 90, 140, 200, 400, -1]
/** The Problems preset: warnings, errors and failed tasks. */
export const problemMessageTypes: readonly number[] = [110, 120, 130]
/** The message types the package step counts as a run's errors and its warnings. */
export const runCountTypes = { errors: [120], warnings: [110] } as const
/** catalog.executions.status of a run that succeeded: the usual durations are the median of these runs. */
export const succeededStatus = 7
/** The type a message's code files under: its own when the catalogue names it, else -1 (Unknown). */
export const messageTypeOf = (code: number): number => messageTypes.some(type => type.code === code) ? code : -1

/** catalog.operation_messages.message_source_type. */
export const messageSourceTypes: readonly CodeLabel[] = [
  { code: 10, label: 'Entry APIs' },
  { code: 20, label: 'External process' },
  { code: 30, label: 'Package' },
  { code: 40, label: 'Control flow task' },
  { code: 50, label: 'Control flow container' },
  { code: 60, label: 'Data flow task' }
]
/** catalog.executable_statistics.execution_result. */
export const executableResults: readonly CodeLabel[] = [
  { code: 0, label: 'Success' },
  { code: 1, label: 'Failure' },
  { code: 2, label: 'Completion' },
  { code: 3, label: 'Canceled' }
]
/** The LOGGING_LEVEL system parameter and the catalog's SERVER_LOGGING_LEVEL; `since` is the first band that has it. */
export const loggingLevels: readonly (CodeLabel & { readonly since?: number })[] = [
  { code: 0, label: 'None' },
  { code: 1, label: 'Basic' },
  { code: 2, label: 'Performance' },
  { code: 3, label: 'Verbose' },
  { code: 4, label: 'Runtime lineage', since: 13 },
  { code: 100, label: 'Custom', since: 13 }
]
/**
 * The catalog's properties (`catalog.catalog_properties`) as Catalog Properties shows them, in order: the section each sits in,
 * SSMS's name for it, what it does, and how it is edited. `writable` ones change through `catalog.configure_catalog` (the
 * configureCatalog verb), with the ranges that procedure enforces; the others are shown as they are (`locked` says why
 * SSMS greys them too). SERVER_CUSTOMIZED_LOGGING_LEVEL has no row of its own: the logging level's list offers the catalog's
 * customized levels, and choosing one sets it (the catalog then sets SERVER_LOGGING_LEVEL to 100 itself). A property a server
 * has that this list does not name shows read-only under General; one it does not have (DEFAULT_EXECUTION_MODE before 2017)
 * shows no row.
 */
export const catalogPropertySections = [
  { id: 'general', title: 'General' },
  { id: 'log', title: 'Operation Log' },
  { id: 'versions', title: 'Project Versions' },
  { id: 'execution', title: 'Execution' }
] as const
export type CatalogPropertySection = typeof catalogPropertySections[number]['id']
export type CatalogPropertyEditor =
  | { readonly kind: 'text' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'integer'; readonly min: number; readonly max: number; readonly unit?: string }
  | { readonly kind: 'choice'; readonly choices: readonly CodeLabel[] }
  | { readonly kind: 'loggingLevel' }
  | { readonly kind: 'customizedLevel' }
export interface CatalogPropertySpec {
  readonly name: string
  readonly label: string
  readonly section: CatalogPropertySection
  readonly description: string
  readonly editor: CatalogPropertyEditor
  readonly writable: boolean
  readonly locked?: string
  /** Folded into another row (the customized logging level, into the logging level's list). */
  readonly hidden?: true
}
const singleUser = 'Changes only with SSISDB in single-user mode.'
export const catalogPropertySpecs: readonly CatalogPropertySpec[] = [
  { name: 'ENCRYPTION_ALGORITHM', label: 'Encryption Algorithm Name', section: 'general', writable: false, locked: singleUser, editor: { kind: 'text' },
    description: 'The algorithm that encrypts sensitive parameter and variable values in the catalog.' },
  { name: 'SERVER_OPERATION_ENCRYPTION_LEVEL', label: 'Operation Encryption Level', section: 'general', writable: false, locked: singleUser,
    editor: { kind: 'choice', choices: [{ code: 1, label: 'Per execution' }, { code: 2, label: 'Per project' }] },
    description: 'Whether the catalog makes an encryption key and certificate for each execution, or one per project.' },
  { name: 'SCHEMA_VERSION', label: 'Schema Version', section: 'general', writable: false, editor: { kind: 'text' }, description: 'The version of the catalog\'s database schema.' },
  { name: 'SCHEMA_BUILD', label: 'Schema Build', section: 'general', writable: false, editor: { kind: 'text' }, description: 'The build of SQL Server that created or last upgraded the catalog.' },
  { name: 'OPERATION_CLEANUP_ENABLED', label: 'Clean logs periodically', section: 'log', writable: true, editor: { kind: 'boolean' },
    description: 'The SSIS Server Maintenance Job deletes operation records older than the retention period.' },
  { name: 'RETENTION_WINDOW', label: 'Retention Period (days)', section: 'log', writable: true, editor: { kind: 'integer', min: 1, max: 3_650, unit: 'days' },
    description: 'How many days of operation history (executions, validations and their messages) the catalog keeps. A shorter period keeps SSISDB smaller.' },
  { name: 'SERVER_LOGGING_LEVEL', label: 'Server-Wide Default Logging Level', section: 'log', writable: true, editor: { kind: 'loggingLevel' },
    description: 'The logging level an execution uses when it does not set LOGGING_LEVEL: one of the catalog\'s levels, or one of its customized logging levels.' },
  { name: 'SERVER_CUSTOMIZED_LOGGING_LEVEL', label: 'Customized Logging Level', section: 'log', writable: true, hidden: true, editor: { kind: 'customizedLevel' },
    description: 'The customized logging level executions use by default.' },
  { name: 'VERSION_CLEANUP_ENABLED', label: 'Periodically remove old versions', section: 'versions', writable: true, editor: { kind: 'boolean' },
    description: 'The SSIS Server Maintenance Job keeps only the newest versions of each project.' },
  { name: 'MAX_PROJECT_VERSIONS', label: 'Maximum Number of Versions per Project', section: 'versions', writable: true, editor: { kind: 'integer', min: 1, max: 9_999 },
    description: 'How many versions of each project the catalog keeps when it removes old versions.' },
  { name: 'DEFAULT_EXECUTION_MODE', label: 'Server-Wide Default Execution Mode', section: 'execution', writable: true,
    editor: { kind: 'choice', choices: [{ code: 0, label: 'Server' }, { code: 1, label: 'Scale Out' }] },
    description: 'Where executions run unless they say otherwise: on this server, or on Scale Out Workers.' }
]
/** The properties configureCatalog may set: catalog.configure_catalog's own list, less the two that need single-user mode. */
export const writableCatalogProperties = catalogPropertySpecs.filter(spec => spec.writable).map(spec => spec.name)
/** configure_catalog's own bound: its parameters are nvarchar(255). */
export const catalogPropertyValueChars = 255

/** catalog.object_parameters.object_type (and execution parameters' 50). */
export const parameterObjectTypes: readonly CodeLabel[] = [
  { code: 20, label: 'Project' },
  { code: 30, label: 'Package' },
  { code: 50, label: 'System' }
]
/** The system parameters an execution may set. CALLER_INFO is the catalog's own, and SYNCHRONIZED is absent by design: a
 *  synchronous execution would hold the request until the package ends, so no request can carry it. */
export const systemParameters = ['LOGGING_LEVEL', 'CUSTOMIZED_LOGGING_LEVEL', 'DUMP_ON_ERROR', 'DUMP_ON_EVENT', 'DUMP_EVENT_CODE'] as const
/** catalog.explicit_object_permissions.object_type: what a permission is granted on. */
export const securableTypes: readonly CodeLabel[] = [
  { code: 1, label: 'Folder' },
  { code: 2, label: 'Project' },
  { code: 3, label: 'Environment' },
  { code: 4, label: 'Operation' }
]
/** catalog.grant_permission's permission types, with the securable types each applies to (Learn). */
export const permissionTypes: readonly (CodeLabel & { readonly on: readonly number[] })[] = [
  { code: 1, label: 'READ', on: [1, 2, 3, 4] },
  { code: 2, label: 'MODIFY', on: [1, 2, 3, 4] },
  { code: 3, label: 'EXECUTE', on: [2] },
  { code: 4, label: 'MANAGE_PERMISSIONS', on: [1, 2, 3, 4] },
  { code: 100, label: 'CREATE_OBJECTS', on: [1] },
  { code: 101, label: 'READ_OBJECTS', on: [1] },
  { code: 102, label: 'MODIFY_OBJECTS', on: [1] },
  { code: 103, label: 'EXECUTE_OBJECTS', on: [1] },
  { code: 104, label: 'MANAGE_OBJECT_PERMISSIONS', on: [1] }
]
/** catalog.environment_references.reference_type: a reference to an environment in the project's own folder, or in a named one. */
export const referenceTypes = [{ code: 'R', label: 'Relative' }, { code: 'A', label: 'Absolute' }] as const
/** catalog.object_parameters.value_type: a literal value, or an environment variable's. */
export const valueTypes = [{ code: 'V', label: 'Literal' }, { code: 'R', label: 'Environment variable' }] as const

/** What the catalog lets a feature probe find (SsisProfile.Features): each is a catalog view, view column or module the
 *  backend looks up through sys.objects and sys.columns in SSISDB, never a metadata function. */
export const ssisFeatures = ['customizedLoggingLevels', 'scaleOut', 'eventMessageGuid', 'executedCount', 'operationLogSize', 'checkSchemaVersion'] as const
export type SsisFeature = typeof ssisFeatures[number]
export const ssisFeatureSources: { readonly [F in SsisFeature]: string } = {
  customizedLoggingLevels: 'catalog.customized_logging_levels',
  scaleOut: 'catalog.worker_agents',
  eventMessageGuid: 'catalog.event_messages.event_message_guid',
  executedCount: 'catalog.executions.executed_count',
  operationLogSize: 'catalog.get_operation_log_size',
  checkSchemaVersion: 'catalog.check_schema_version'
}

/** What ssis.describe reads, and the tree kind each view describes. Later views (configure, permissions, …) append. */
export const describeViews = [
  'catalog',
  'folder',
  'project',
  'package',
  'packageExecute',
  'environment',
  'packages'
] as const
export type SsisDescribeView = typeof describeViews[number]
export const describeTargets: { readonly [V in SsisDescribeView]: NodeKind } = {
  catalog: 'ssisCatalog', folder: 'ssisFolder', project: 'ssisProject', package: 'ssisPackage', packageExecute: 'ssisPackage', environment: 'ssisEnvironment', packages: 'ssisCatalog'
}

/** SSIS parameter data types accepted by SSISDB (internal.data_type_mapping). */
export const ssisParameterDataTypes = [
  'Boolean', 'Byte', 'SByte', 'Int16', 'Int32', 'Int64', 'UInt32', 'UInt64', 'Single', 'Double', 'Decimal', 'DateTime', 'String'
] as const
export type SsisParameterDataType = typeof ssisParameterDataTypes[number]
/** SSIS environment variable data types accepted by catalog.create_environment_variable (SSISDB excludes SByte). */
export const ssisEnvironmentVariableDataTypes = [
  'Boolean', 'Byte', 'Int16', 'Int32', 'Int64', 'UInt32', 'UInt64', 'Single', 'Double', 'Decimal', 'DateTime', 'String'
] as const
export type SsisEnvironmentVariableDataType = typeof ssisEnvironmentVariableDataTypes[number]
/** Environment variable properties accepted by catalog.set_environment_variable_property (only Description; sensitivity uses set_environment_variable_protection). */
export const ssisEnvironmentVariableProperties = ['Description'] as const
export type SsisEnvironmentVariableProperty = typeof ssisEnvironmentVariableProperties[number]

/** `validation_status` of a project, package or reference: the catalog writes 'N' when it deploys one (the fake catalog's
 *  procedures do as the real ones). Other codes are shown as the catalog stores them until a real catalog records them. */
export const validationStatuses: readonly { readonly code: string; readonly label: string }[] = [
  { code: 'N', label: 'Not validated' }
]

/**
 * The documents SSIS verbs open: one per tree kind they describe, a non-modal tab named as SSMS names the dialog
 * ("Folder Properties - Finance"), read with `view`. Each document kind is the node kind it shows.
 */
export const ssisDocumentKinds = ['ssisFolder', 'ssisProject', 'ssisPackage', 'ssisEnvironment'] as const
export type SsisDocumentKind = typeof ssisDocumentKinds[number]
export type SsisPropertiesView = Exclude<SsisDescribeView, 'catalog'>
export interface SsisDocumentSpec {
  readonly title: string
  readonly view: SsisPropertiesView
  /** The tab's icon: the tree kind's own. */
  readonly icon: IconId
  /** What the object is, as a sentence names it ("the folder"). */
  readonly noun: string
  /** Its sections, in order; the list beside them names them. */
  readonly sections: readonly { readonly id: string; readonly title: string }[]
}
const general = { id: 'general', title: 'General' }, parameterSection = { id: 'parameters', title: 'Parameters' }
export const ssisDocumentSpecs: { readonly [K in SsisDocumentKind]: SsisDocumentSpec } = {
  ssisFolder: { title: 'Folder Properties', view: 'folder', icon: 'folder-library', noun: 'folder', sections: [general] },
  ssisProject: {
    title: 'Project Properties', view: 'project', icon: 'project', noun: 'project',
    sections: [general, { id: 'packages', title: 'Packages' }, parameterSection, { id: 'references', title: 'References' }]
  },
  ssisPackage: { title: 'Package Properties', view: 'package', icon: 'package', noun: 'package', sections: [general, parameterSection] },
  ssisEnvironment: { title: 'Environment Properties', view: 'environment', icon: 'symbol-variable', noun: 'environment', sections: [general, { id: 'variables', title: 'Variables' }] }
}
export const isSsisDocumentKind = (kind: unknown): kind is SsisDocumentKind => typeof kind === 'string' && (ssisDocumentKinds as readonly string[]).includes(kind)
/** The tab's name, as SSMS titles the dialog: "Package Properties - Daily.dtsx". */
export const ssisDocumentName = (kind: SsisDocumentKind, name: string): string => `${ssisDocumentSpecs[kind].title} - ${name}`

/**
 * SSIS verbs (D-ssis 3.1): what Object Explorer's SSIS nodes offer, one command each. `document` verbs open a document,
 * `confirm` ones ask first and `inline` ones edit the tree row; `writes` marks those that change the catalog (none yet).
 * `defaultAction` is what Enter and a double-click on the node do, as in SSMS. Later verbs (Active Operations, Execute,
 * Configure, …) append, with their gates.
 */
export const ssisVerbs = [
  'folderProperties',
  'projectProperties',
  'packageProperties',
  'environmentProperties'
] as const
export type SsisVerb = typeof ssisVerbs[number]
export type SsisVerbClass = 'document' | 'confirm' | 'inline'
export type SsisCommandId = 'ssis.folderProperties' | 'ssis.projectProperties' | 'ssis.packageProperties' | 'ssis.environmentProperties' | 'ssis.refreshProperties' | 'ssis.addReference' | 'ssis.removeReference' | 'ssis.editVariableValue' | 'ssis.editVariableProperty' | 'ssis.deleteVariable' | 'ssis.newFolder' | 'ssis.newEnvironment' | 'ssis.cloneEnvironment' | 'ssis.editParameterBinding'
export interface SsisVerbSpec {
  /** The palette's title; menus show `menuTitle`. */
  readonly title: string
  readonly menuTitle: string
  readonly mnemonic: string
  readonly group: string
  readonly order: number
  /** The tree kinds that offer it. */
  readonly kinds: readonly NodeKind[]
  readonly class: SsisVerbClass
  readonly document?: SsisDocumentKind
  readonly writes: boolean
  readonly defaultAction?: true
  readonly command: SsisCommandId
}
// The access key is Object Explorer's Properties (P), which these nodes do not offer.
const properties = (kind: SsisDocumentKind, extra: Partial<SsisVerbSpec> = {}): Omit<SsisVerbSpec, 'command'> => ({
  title: ssisDocumentSpecs[kind].title, menuTitle: 'Properties', mnemonic: 'p', group: '9_properties', order: 1, kinds: [kind], class: 'document', document: kind, writes: false, ...extra
})
export const ssisVerbSpecs: { readonly [V in SsisVerb]: SsisVerbSpec } = {
  folderProperties: { ...properties('ssisFolder'), command: 'ssis.folderProperties' },
  projectProperties: { ...properties('ssisProject'), command: 'ssis.projectProperties' },
  // SSMS opens a package's and an environment's properties on a double-click (U3 section 1).
  packageProperties: { ...properties('ssisPackage', { defaultAction: true }), command: 'ssis.packageProperties' },
  environmentProperties: { ...properties('ssisEnvironment', { defaultAction: true }), command: 'ssis.environmentProperties' }
}
/** '' = not offered; 'disabled' = shown greyed (for a later gate, such as Windows authentication); 'enabled'. */
export type SsisVerbState = '' | 'disabled' | 'enabled'
/** Each verb's state for a node kind. */
export function ssisVerbMenuState(kind: NodeKind | 'folder' | undefined): Readonly<Record<SsisVerb, SsisVerbState>> {
  return Object.fromEntries(ssisVerbs.map(verb => [verb, kind !== undefined && kind !== 'folder' && ssisVerbSpecs[verb].kinds.includes(kind) ? 'enabled' : ''])) as Record<SsisVerb, SsisVerbState>
}
/** The verb Enter and a double-click run on a node of this kind, if any. */
export function ssisDefaultVerb(kind: NodeKind | 'folder' | undefined): SsisVerb | undefined {
  return kind === undefined || kind === 'folder' ? undefined : ssisVerbs.find(verb => ssisVerbSpecs[verb].defaultAction && ssisVerbSpecs[verb].kinds.includes(kind))
}
const pascal = <S extends string>(text: S) => (text.charAt(0).toUpperCase() + text.slice(1)) as Capitalize<S>
export type SsisVerbContextKey = `ssisVerb${Capitalize<SsisVerb>}`
export const ssisVerbContextKey = (verb: SsisVerb): SsisVerbContextKey => `ssisVerb${pascal(verb)}`
export type SsisVerbContextValues = { readonly [K in SsisVerbContextKey]: SsisVerbState }
/** The state context keys a selection publishes: `ssisVerb<Verb>`. */
export const ssisVerbContextValues = (state: Readonly<Record<SsisVerb, SsisVerbState>>): SsisVerbContextValues =>
  Object.fromEntries(ssisVerbs.map(verb => [ssisVerbContextKey(verb), state[verb]])) as SsisVerbContextValues

/** A command catalogue entry, in the shape of `CommandDescriptor`. */
export interface SsisCommandEntry {
  readonly palette?: false
  readonly title: string
  readonly category: 'Integration Services'
  readonly icon: 'settings-gear' | 'refresh' | 'add' | 'trash' | 'folder-library' | 'copy' | 'edit'
  readonly keywords: readonly string[]
  readonly precondition: string
  readonly unavailableHint: string
  readonly keybindings?: readonly { readonly key: string; readonly when: string }[]
  readonly menus?: readonly { readonly menu: 'explorer.context' | 'output.context'; readonly group: string; readonly order: number; readonly title: string; readonly mnemonic: string; readonly when: string }[]
}
const nodeIs = (kinds: readonly NodeKind[]) => kinds.length === 1 ? `explorerNode == '${kinds[0]}'` : `(${kinds.map(kind => `explorerNode == '${kind}'`).join(' || ')})`
/** The SSIS commands: one per verb, and Refresh for the properties documents (F5 there, as in Object Explorer). */
export function ssisCommandEntries(): { readonly [K in SsisCommandId]: SsisCommandEntry } {
  const verbs = Object.fromEntries(ssisVerbs.map(verb => {
    const spec = ssisVerbSpecs[verb], key = ssisVerbContextKey(verb), noun = spec.document ? ssisDocumentSpecs[spec.document].noun : 'object'
    const entry: SsisCommandEntry = {
      title: spec.title, category: 'Integration Services', icon: 'settings-gear', keywords: ['ssis', 'properties', 'catalog', noun], precondition: `backendReady && ${key} == 'enabled'`,
      unavailableHint: `Select an SSIS Catalog ${noun} in Object Explorer.`,
      // The keys describe the selection, which a node's menu has just selected; naming the node's kind too keeps the item off
      // the empty area's menu, and says it never shows beside Object Explorer's own Properties (same access key).
      menus: [{ menu: 'explorer.context', group: spec.group, order: spec.order, title: spec.menuTitle, mnemonic: spec.mnemonic, when: `${nodeIs(spec.kinds)} && ${key} != ''` }]
    }
    return [spec.command, entry]
  }))
  // The document's own F5, as Refresh is in Object Explorer; a query's F5 (editorFocus, or its query bar's) still executes, and
  // an Activity Monitor's F5 (activityMonitorFocus) is its Refresh Now: focus in a monitor means no SSIS document is active.
  const refresh: SsisCommandEntry = {
    title: 'Refresh Properties', category: 'Integration Services', icon: 'refresh', keywords: ['ssis', 'reload', 'catalog'], precondition: 'backendReady && activeDocumentIsSsis',
    unavailableHint: 'Open the properties of an SSIS Catalog object first.', keybindings: [{ key: 'f5', when: "activeDocumentIsSsis && activePanel != 'explorer' && !editorFocus && !queryBarFocus && !activityMonitorFocus && !peekFocus && !peekTabFocus" }]
  }
  // Project Properties' References (inline in the document, as SSMS's Configure › References): Add opens the section's Add panel,
  // Remove asks in the section about the selected reference. The list's menu offers both (its rows are 'ssisReference').
  const onReferences = "outputView == 'live' && outputLiveRows == 'ssisReference'"
  const addReference: SsisCommandEntry = {
    title: 'Add Reference', category: 'Integration Services', icon: 'add', keywords: ['ssis', 'environment', 'reference', 'project', 'configure'], precondition: 'backendReady && activeDocumentIsSsis',
    unavailableHint: 'Open the properties of an SSIS Catalog project first.', menus: [{ menu: 'output.context', group: '0_reference', order: 1, title: 'Add Reference…', mnemonic: 'f', when: onReferences }]
  }
  const removeReference: SsisCommandEntry = {
    title: 'Remove Reference', category: 'Integration Services', icon: 'trash', keywords: ['ssis', 'environment', 'reference', 'project', 'delete', 'configure'], precondition: 'backendReady && activeDocumentIsSsis',
    unavailableHint: 'Select a reference in Project Properties › References first.', menus: [{ menu: 'output.context', group: '0_reference', order: 2, title: 'Remove Reference…', mnemonic: 'm', when: onReferences }]
  }
  // A variable command belongs to the row the menu opened on, even within a selection of several rows.
  const variableCommand = (title: string, icon: SsisCommandEntry['icon'], order: number, mnemonic: string): SsisCommandEntry => ({
    title, category: 'Integration Services', icon, palette: false, keywords: ['ssis', 'environment', 'variable'],
    precondition: 'backendReady && activeDocumentIsSsis', unavailableHint: 'Choose a writable variable in Environment Properties first.',
    menus: [{ menu: 'output.context', group: '0_variable', order, title, mnemonic, when: "outputView == 'live' && outputLiveRows == 'ssisVariable'" }]
  })
  const newFolder: SsisCommandEntry = {
    title: 'New Folder…', category: 'Integration Services', icon: 'folder-library', keywords: ['ssis', 'ssisdb', 'catalog', 'folder', 'create', 'new'],
    precondition: 'backendReady && hasConnection',
    unavailableHint: 'Select SSISDB or an SSIS Catalog folder in Object Explorer, or open Catalog/Folder Properties first.',
    menus: [{ menu: 'explorer.context', group: '0_new', order: 1, title: 'New Folder…', mnemonic: 'n', when: "(explorerNode == 'ssisCatalog' || explorerNode == 'ssisFolder') && !explorerServerLost" }]
  }
  const newEnvironment: SsisCommandEntry = {
    title: 'New Environment…', category: 'Integration Services', icon: 'add', keywords: ['ssis', 'ssisdb', 'catalog', 'environment', 'create', 'new'],
    precondition: 'backendReady && hasConnection',
    unavailableHint: 'Select an SSIS Catalog folder or Environments node in Object Explorer, or open Folder Properties first.',
    menus: [{ menu: 'explorer.context', group: '0_new', order: 2, title: 'New Environment…', mnemonic: 'e', when: "(explorerNode == 'ssisFolder' || (explorerNode == 'folder' && explorerFolder == 'ssisEnvironments')) && !explorerServerLost" }]
  }
  const cloneEnvironment: SsisCommandEntry = {
    title: 'Clone Environment…', category: 'Integration Services', icon: 'copy', keywords: ['ssis', 'ssisdb', 'catalog', 'environment', 'clone', 'copy', 'duplicate'],
    precondition: 'backendReady && hasConnection',
    unavailableHint: 'Select an SSIS Catalog environment in Object Explorer, or open Environment Properties first.',
    menus: [{ menu: 'explorer.context', group: '1_environment', order: 1, title: 'Clone Environment…', mnemonic: 'o', when: "explorerNode == 'ssisEnvironment' && !explorerServerLost" }]
  }
  const editParameterBinding: SsisCommandEntry = {
    title: 'Edit Parameter Binding…', category: 'Integration Services', icon: 'edit', keywords: ['ssis', 'ssisdb', 'catalog', 'parameter', 'binding', 'variable', 'configure'],
    precondition: 'backendReady && hasConnection',
    unavailableHint: 'Select an SSIS Catalog project or package in Object Explorer, or open Project/Package Properties first.',
    menus: [{ menu: 'explorer.context', group: '2_parameters', order: 1, title: 'Edit Parameter Binding…', mnemonic: 'b', when: "(explorerNode == 'ssisProject' || explorerNode == 'ssisPackage') && !explorerServerLost" }]
  }
  return {
    ...verbs,
    'ssis.refreshProperties': refresh,
    'ssis.addReference': addReference,
    'ssis.removeReference': removeReference,
    'ssis.editVariableValue': variableCommand('Edit Value…', 'edit', 1, 'u'),
    'ssis.editVariableProperty': variableCommand('Edit Property…', 'settings-gear', 2, 'p'),
    'ssis.deleteVariable': variableCommand('Delete Variable…', 'trash', 3, 'l'),
    'ssis.newFolder': newFolder,
    'ssis.newEnvironment': newEnvironment,
    'ssis.cloneEnvironment': cloneEnvironment,
    'ssis.editParameterBinding': editParameterBinding
  } as { readonly [K in SsisCommandId]: SsisCommandEntry }
}
/** What ssis.execute does (D-ssis 4.4), by verb: its title, the steps it runs in order (reported back as done, failed,
 *  cancelled or skipped), the only catalog procedures its statements may call (SsisSql's write lint), whether it takes a
 *  describe's `revision` (a write that changes what a document showed compares it first), whether SSISDB refuses it to a
 *  SQL Server login on a box server (S0, docs/integration-services.md 14.7: error 27123), which the backend answers
 *  WINDOWS_AUTH_REQUIRED before it connects, and where it runs: `catalog` verbs in the catalog's database, one statement
 *  per step, `server` verbs (Create Catalog) in master from their own templates and lint (SsisCreateSql). Later verbs
 *  (execute, validate, configure, …) append. */
export interface SsisActionSpec {
  readonly title: string
  readonly steps: readonly string[]
  readonly procedures: readonly string[]
  readonly revision: boolean
  readonly windowsAuthOnBox: boolean
  readonly scope: 'catalog' | 'server'
}
export const ssisActions = {
  /** catalog.stop_operation: an execution or validation that runs stops after its current work (Stopping, then Canceled). */
  stopOperation: { title: 'Stop Operation', steps: ['Stop the operation'], procedures: ['stop_operation'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** SSMS 22's Create Catalog (Catalog.Create): CLR when the user agreed to it, the restore of the Integration Services catalog
   *  backup, the master key, the ISSERVER assembly's trust and `sp_ssis_startup`, and the maintenance job. The catalog's own
   *  procedures do not exist yet, so it calls none; SQL Server logins that are sysadmin may run it, as in SSMS. */
  /** catalog.configure_catalog, once per changed property in the request's order: each call is its own Configure catalog
   *  operation. The revision is the catalog describe's, so a property another session changed since is not overwritten. */
  configureCatalog: {
    title: 'Configure Catalog', procedures: ['configure_catalog'], revision: true, windowsAuthOnBox: true, scope: 'catalog',
    steps: catalogPropertySpecs.filter(spec => spec.writable).map(spec => `Set ${spec.label}`)
  },
  createCatalog: {
    title: 'Create Catalog', procedures: [], revision: false, windowsAuthOnBox: false, scope: 'server',
    steps: ['Enable CLR integration', 'Restore the catalog database', 'Create the master key', 'Register the Integration Services assembly and startup procedure', 'Create the maintenance job']
  },
  /** Project Properties › References › Add reference (SSMS's Configure › References › Add): catalog.create_environment_reference.
   *  A reference picked from the project's own folder is relative ('R': the environment of that name in whatever folder the
   *  project is in), one picked from a named folder absolute ('A'). */
  addReference: { title: 'Add Reference', steps: ['Add the environment reference'], procedures: ['create_environment_reference'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Project Properties › References › Remove: catalog.delete_environment_reference. Parameters bound to its variables keep
   *  their binding (SSISDB does not unbind them). */
  removeReference: { title: 'Remove Reference', steps: ['Remove the environment reference'], procedures: ['delete_environment_reference'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** SSMS's Execute Package: create an execution, set overridden parameters and system options, set property overrides, and start it
   *  asynchronously so Varia can stream live progress and Stop Operation remains immediate. */
  executePackage: {
    title: 'Execute Package',
    steps: ['Create the execution', 'Set parameter values', 'Set property overrides', 'Start the execution'],
    procedures: ['create_execution', 'set_execution_parameter_value', 'set_execution_property_override_value', 'start_execution'],
    revision: false,
    windowsAuthOnBox: true,
    scope: 'catalog'
  },
  /** Create a new folder in SSISDB: catalog.create_folder. */
  createFolder: { title: 'Create Folder', steps: ['Create the folder'], procedures: ['create_folder'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Create a new environment in an SSISDB folder: catalog.create_environment. */
  createEnvironment: { title: 'Create Environment', steps: ['Create the environment'], procedures: ['create_environment'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Delete an environment from an SSISDB folder: catalog.delete_environment. */
  deleteEnvironment: { title: 'Delete Environment', steps: ['Delete the environment'], procedures: ['delete_environment'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Create a typed variable inside an SSISDB environment: catalog.create_environment_variable. */
  createEnvironmentVariable: { title: 'Create Environment Variable', steps: ['Create the environment variable'], procedures: ['create_environment_variable'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Update the typed value of an SSISDB environment variable: catalog.set_environment_variable_value. */
  setEnvironmentVariableValue: { title: 'Set Environment Variable Value', steps: ['Set the environment variable value'], procedures: ['set_environment_variable_value'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Update Description property of an SSISDB environment variable: catalog.set_environment_variable_property. */
  setEnvironmentVariableProperty: { title: 'Set Environment Variable Property', steps: ['Set the environment variable property'], procedures: ['set_environment_variable_property'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Update sensitivity protection of an SSISDB environment variable: catalog.set_environment_variable_protection. */
  setEnvironmentVariableProtection: { title: 'Set Environment Variable Protection', steps: ['Set the environment variable protection'], procedures: ['set_environment_variable_protection'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Delete a variable from an SSISDB environment: catalog.delete_environment_variable. */
  deleteEnvironmentVariable: { title: 'Delete Environment Variable', steps: ['Delete the environment variable'], procedures: ['delete_environment_variable'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Clone an SSISDB environment into a target folder/environment and copy variables step-by-step (no outer transaction). */
  cloneEnvironment: {
    title: 'Clone Environment',
    steps: ['Create the environment', 'Create environment variables'],
    procedures: ['create_environment', 'create_environment_variable'],
    revision: false,
    windowsAuthOnBox: true,
    scope: 'catalog'
  },
  /** Bind a project (20) or package (30) parameter to a literal value ('V') or referenced environment variable ('R'). */
  setObjectParameterValue: { title: 'Set Parameter Value', steps: ['Set the parameter value'], procedures: ['set_object_parameter_value'], revision: false, windowsAuthOnBox: true, scope: 'catalog' },
  /** Clear a project (20) or package (30) parameter override/binding back to its design default. */
  clearObjectParameterValue: { title: 'Clear Parameter Value', steps: ['Clear the parameter value'], procedures: ['clear_object_parameter_value'], revision: false, windowsAuthOnBox: true, scope: 'catalog' }
} as const satisfies { readonly [verb: string]: SsisActionSpec }
export type SsisActionVerb = keyof typeof ssisActions
export const ssisActionVerbs = Object.keys(ssisActions) as SsisActionVerb[]
/** catalog.operations.operation_type values Stop Operation applies to: executions and validations. */
export const stoppableOperationTypes = [200, 300, 301] as const

/** What Create Catalog restores and trusts, as SSMS 22 finds them: the files Integration Services installs in its
 *  `<DTSPath>Binn` folder (the registry's `SSISSetupDTSPath` for the server's version, read on the server), the catalog
 *  backup by the first band that names it so, and the step a failure after the restore adds to remove what was created.
 *  SSMS 22's Catalog.Create passes the one literal `SSISDBBackup.bak` to CatalogHelper.GetCatalogBackupPath for every
 *  version, and SQL Server 2016 to 2025 install that name (`SSISDB.bak` is no file Integration Services installs). */
export const createCatalog = {
  backupFiles: [{ since: 13, file: 'SSISDBBackup.bak' }],
  assemblyFile: 'Microsoft.SqlServer.IntegrationServices.Server.dll',
  cleanupStep: 'Remove the incomplete catalog'
} as const
/** The catalog backup's file name on a server of this band. */
export const catalogBackupFile = (band: number): string => createCatalog.backupFiles.find(item => band >= item.since)?.file ?? createCatalog.backupFiles[createCatalog.backupFiles.length - 1].file

/**
 * What the tree's live probe (`ssis.catalogProbe` in src/shared/live/catalog.ts) fingerprints: one catalog view each, sent
 * as two status values, `<id>Count` (its rows) and `<id>Checksum` (a checksum of the columns the tree and its documents
 * show), and what Object Explorer reloads when one changes: rows of these kinds, or these folders. References, parameters
 * and catalog properties show in no tree row; documents that show them read the same fingerprints.
 */
export interface CatalogFingerprint {
  readonly id: string
  readonly view: string
  readonly reloads: { readonly kinds?: readonly NodeKind[]; readonly folders?: readonly FolderId[] }
}
export const catalogFingerprints: readonly CatalogFingerprint[] = [
  { id: 'folders', view: 'catalog.folders', reloads: { kinds: ['ssisCatalog'] } },
  { id: 'projects', view: 'catalog.projects', reloads: { folders: ['ssisProjects'] } },
  { id: 'packages', view: 'catalog.packages', reloads: { folders: ['ssisPackages'] } },
  { id: 'environments', view: 'catalog.environments', reloads: { folders: ['ssisEnvironments'] } },
  // An environment's row shows its variable count.
  { id: 'variables', view: 'catalog.environment_variables', reloads: { folders: ['ssisEnvironments'] } },
  { id: 'references', view: 'catalog.environment_references', reloads: {} },
  { id: 'parameters', view: 'catalog.object_parameters', reloads: {} },
  { id: 'properties', view: 'catalog.catalog_properties', reloads: {} }
]
/** A tree view of the catalog that ended for now (no room for it on the server or in the window, the backend restarted it)
 *  opens again after `first` ms, doubling to `max` while it keeps ending before a sample. */
export const catalogProbeRetryMs = { first: 2_000, max: 60_000 } as const
/**
 * Why a tree view of the catalog ends for good, which no retry fixes: the login's access or sign-in, a catalog that lacks
 * a view or column the probe reads (NOT_SUPPORTED), a request refused as malformed, or a workbench that closed.
 */
export const catalogProbeFinalCodes = ['PERMISSION_DENIED', 'LOGIN_FAILED', 'NOT_SUPPORTED', 'INVALID_PARAMS', 'PORT_CLOSED'] as const
/** The status values of `ssis.catalogProbe`, in order: each fingerprint's count, then its checksum. */
export const catalogFingerprintStatus: readonly string[] = catalogFingerprints.flatMap(fingerprint => [fingerprint.id + 'Count', fingerprint.id + 'Checksum'])

/**
 * The Operations view's kind filter (D-ssis 6.2): the operation types each kind holds. `other` is every type the others do
 * not name, known to the catalogue or not, so no operation falls outside every kind.
 */
export const operationKinds = ['execution', 'validation', 'deploy', 'other'] as const
export type OperationKind = typeof operationKinds[number]
export const operationKindSpecs: { readonly [K in OperationKind]: { readonly label: string; readonly types: readonly number[] } } = {
  execution: { label: 'Executions', types: [200] },
  validation: { label: 'Validations', types: [300, 301] },
  deploy: { label: 'Deployments', types: [101] },
  other: { label: 'Other', types: [] }
}
/** The operation types a kind other than `other` names: what `other` leaves out. */
export const groupedOperationTypes: readonly number[] = operationKinds.flatMap(kind => operationKindSpecs[kind].types)
/**
 * The Operations view's tiles (D-ssis 6.2), one per series of the `ssis.operations.list` probe: the statuses each counts,
 * over every operation the login may see whatever the filters, and for a final status only those created in the last
 * `lastHours`. A tile is also a filter: pressed, it shows those statuses (in that window).
 */
export interface OperationTile { readonly series: string; readonly label: string; readonly statuses: readonly number[]; readonly lastHours?: number }
export const operationTiles: readonly OperationTile[] = [
  { series: 'running', label: 'Running', statuses: [2] },
  { series: 'pending', label: 'Pending', statuses: [5] },
  { series: 'failed24h', label: 'Failed', statuses: [4, 6], lastHours: 24 },
  { series: 'succeeded24h', label: 'Succeeded', statuses: [7, 9], lastHours: 24 },
  { series: 'canceled24h', label: 'Canceled', statuses: [3], lastHours: 24 }
]

/** SSIS failures as values (D-ssis 5.2), and whether retrying can help. */
export const ssisErrorRetryable = {
  CATALOG_MISSING: false,
  /** The connection's engine has no SSIS Catalog (src/shared/providers.ts): an error response, before the catalog is read. */
  UNSUPPORTED_PROVIDER: false,
  NO_DB_ACCESS: false,
  /** The catalog's database exists but is offline, restoring, recovering or single-user in use: it can come back. */
  DATABASE_UNAVAILABLE: true,
  BLOCKED: true,
  TIMEOUT: true,
  PERMISSION_DENIED: false,
  NOT_FOUND: false,
  NOT_SUPPORTED: false,
  /** Execute Package was refused at validation or at a request or connection gate, before any SQL was sent. */
  INVALID_PARAMS: false,
  BUSY: true,
  CONNECTION_LOST: true,
  AUTH_KERBEROS: true,
  AUTH_UNSUPPORTED: false,
  AUTH_ENTRA: false,
  AUTH_IDENTITY: false,
  /** A box server's SSISDB changes nothing for a SQL Server login (27123): reconnect with Windows authentication. */
  WINDOWS_AUTH_REQUIRED: false,
  /** Stop Operation on an operation that has ended or is already stopping: nothing to do, shown as information. */
  ALREADY_FINAL: false,
  /** Stop Operation on an execution that was created and never started: it never runs, so there is nothing to stop. */
  NOT_STARTED: false,
  /** Stop Operation on an execution that is pending, not running yet: it can be stopped once it runs. */
  NOT_RUNNING: true,
  /** Varia's Stop ended a write's request before it changed anything, or at the step the reply names (for Stop Operation, the
   *  catalog may then list its own Stop operation as Running until SQL Server restarts). */
  CANCELLED: true,
  /** A write whose `revision` no longer matches what it would change (another session changed it since it was read). */
  CONFLICT: false,
  /** Create Catalog on a server whose catalog database already exists: SSMS supports one catalog. */
  CATALOG_EXISTS: false,
  /** Create Catalog when CLR integration is off and the request did not agree to enable it. */
  CLR_REQUIRED: false,
  /** Create Catalog would enable CLR while other sp_configure changes wait for a RECONFIGURE, which would apply them too. */
  CONFIGURATION_PENDING: false,
  /** Add Reference to an environment the project already references the same way (relative, or absolute to that folder). */
  ALREADY_REFERENCED: false,
  /** A folder, environment, or environment variable with that name already exists in the catalog. */
  ALREADY_EXISTS: false,
  /** An unexpected internal error while running an SSIS action step. */
  BACKEND_ERROR: false,
  SQL_ERROR: true
} as const
export type SsisErrorCode = keyof typeof ssisErrorRetryable
export const ssisErrorCodes = Object.keys(ssisErrorRetryable) as SsisErrorCode[]

/** Bounds of the SSIS read path, in zod, C# and docs/integration-services.md. */
export const ssisLimits = {
  /** Folder, project and environment names, and parameter and variable names: sysname. */
  name: 128,
  /** catalog.packages.name is nvarchar(260). */
  packageName: 260,
  description: 1_024,
  /** A parameter, variable or catalog property value, as text. */
  value: 4_000,
  /** Rows one describe list holds (packages, parameters, references, variables, properties, and a project's environments,
   *  bindings and binding variables); more set `truncated`. */
  rows: 2_048,
  /** Packages the packages view (the Agent SSIS step's picker) lists across the whole catalog; more set `truncated`. */
  packageIndexRows: 5_000,
  /** A describe answer's estimated size; rows past it set `truncated`, well inside the 16 MiB response limit. */
  describeBytes: 4_000_000,
  revision: 64,
  messageChars: 2_048,
  describeMs: 40_000,
  gateWaitMs: 30_000,
  readPerConnection: 2,
  readTotal: 4,
  registered: 256,
  cancelIds: 64,
  tombstones: 64,
  tombstoneMs: 60_000,
  /** The tree's and describe's lock timeout; the profile's role checks use the live reads' 1 s (owner decision 4). */
  readLockTimeoutMs: 5_000,
  profileLockTimeoutMs: 1_000,
  /** ssis.execute: writes at once per connection and in all, on the actions connection (" - Integration Services Actions"). */
  writePerConnection: 1,
  writeTotal: 2,
  registeredWrites: 64,
  /** A write's preflight reads at READ COMMITTED with this LOCK_TIMEOUT, within this budget (TIMEOUT). The write itself waits
   *  for locks as SSMS does (LOCK_TIMEOUT -1) until Stop. */
  preflightLockTimeoutMs: 10_000,
  preflightMs: 25_000,
  /** How long a stopped write's reply waits for SQL Server to end its statement, then answers CANCELLED (outcome unknown). */
  stopGraceMs: 10_000,
  /** How long a backend that is shutting down (stdin ended: a quit, a closed window, a reload or Restart Backend) waits for a
   *  Create Catalog past its restore to finish or remove what it created; main's grace for that generation is longer. A Stop or
   *  a disconnect waits as long past stopGraceMs, then answers that the outcome is not known yet. */
  createDrainMs: 120_000,
  /** How long Create Catalog's restore runs on after a Stop, a disconnect or a shutdown before SQL Server is asked to end it too
   *  (then the removal drops the database it left restoring): a restore waiting on a lock must not hold the dialog for ever. */
  restoreStopMs: 30_000,
  /** Create Catalog's encryption password, in UTF-16 code units; the server's password policy applies too. */
  catalogPassword: 128,
  /** A path Create Catalog reads on the server (the catalog backup, the assembly, the database files). */
  serverPath: 1_024,
  /** The Operations view (the ssis.operations live source): the most operations its window holds, how many it holds unless
   *  told otherwise, the open ones one tick reads again, the longest window in hours (a year, the catalog's longest
   *  retention), how often it counts the last 24 hours by status, and how often its counts read every operation again rather than
   *  from their watermarks, and its window from scratch rather than above its settled id (an operation the login was just
   *  allowed to read, or one whose commit outlasted the settle window, sits below them). */
  operationsRows: 10_000,
  operationsDefaultRows: 1_000,
  operationsRefresh: 256,
  operationsWindowHours: 8_760,
  operationsDefaultWindowHours: 24,
  operationsCountMs: 30_000,
  operationsRebaseMs: 300_000,
  /** The run page (ssis.execution): the newest messages one read holds (of the types asked for; more set `truncated`), and the
   *  characters of one message, path or parameter value it keeps (a longer one ends in "…"). */
  executionMessages: 5_000,
  executionMessageChars: 4_000,
  /** The run page's task timeline: the executables one read holds (more set `truncated`). */
  executionTasks: 1_000,
  /** The run page's parameters used. */
  executionParameters: 1_000,
  /** The runs a run page's run history shows: this run and the package's runs before it. The usual durations are the median
   *  of the package's last succeeded runs before this one, as many, read up to executionMessages task rows. */
  executionRuns: 30,
  /** The package step (ssis.packageRuns): the newest runs of one package it lists (more set `truncated`). */
  packageRuns: 1_000,
  /** Maximum parameter overrides in one Execute Package request. */
  executeParameters: 256,
  /** Maximum property overrides in one Execute Package request. */
  executePropertyOverrides: 128,
  /** Maximum UTF-16 code units in an Execute Package property override path. */
  propertyPath: 1_024,
  /** Maximum data flow component rows read from catalog.execution_data_statistics for one run. */
  executionDataFlows: 1_000,
  /** Maximum active SSIS executions watched by the status bar at once per connection. */
  watchedExecutions: 3,
  /** Maximum package status rows returned by the Object Explorer live status probe. */
  explorerPackages: 2_000,
  /** Maximum variables copied in a single Clone Environment request. */
  cloneVariables: 512
} as const
/** The package page's run history choices (Settings › integrationServices.runHistoryRuns, and the chart's Runs control): the
 *  newest this many runs, or every run the page read. */
export const ssisRunHistoryCounts = ['20', '50', '100', 'all'] as const
export type SsisRunHistoryCount = typeof ssisRunHistoryCounts[number]

// Compact sorted-key JSON, as in explorerCatalogJson(), so each entry diffs as one line.
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, sortKeys(item)]))
  : value
const line = (value: unknown) => JSON.stringify(sortKeys(value))
const block = (items: readonly unknown[]) => '[\n' + items.map(item => '    ' + line(item)).join(',\n') + '\n  ]'

/** The catalogue as the backend embeds it, keys sorted, so C# holds no SSIS codes, views or bounds of its own. */
export function ssisCatalogJson(): string {
  return [
    '{',
    `  "actions": ${block(ssisActionVerbs.map(verb => ({ verb, ...ssisActions[verb] })))},`,
    `  "catalogDatabase": ${line(catalogDatabase)},`,
    `  "catalogProperties": ${block(catalogPropertySpecs)},`,
    `  "createCatalog": ${line(createCatalog)},`,
    `  "errors": ${block(ssisErrorCodes.map(code => ({ code, retryable: ssisErrorRetryable[code] })))},`,
    `  "features": ${line(ssisFeatures)},`,
    `  "finalStatuses": ${line(finalStatuses)},`,
    `  "limits": ${line(ssisLimits)},`,
    `  "loggingLevels": ${line(loggingLevels)},`,
    `  "messageSourceTypes": ${line(messageSourceTypes)},`,
    `  "messageTypes": ${line(messageTypes)},`,
    `  "openStatuses": ${line(openStatuses)},`,
    `  "operationKinds": ${line(operationKinds.map(kind => ({ kind, ...operationKindSpecs[kind] })))},`,
    `  "operationStatuses": ${line(operationStatuses)},`,
    `  "operationTiles": ${line(operationTiles)},`,
    `  "operationTypes": ${line(operationTypes)},`,
    `  "parameterObjectTypes": ${line(parameterObjectTypes)},`,
    `  "runCountTypes": ${line(runCountTypes)},`,
    `  "stoppableOperationTypes": ${line(stoppableOperationTypes)},`,
    `  "succeededStatus": ${line(succeededStatus)},`,
    `  "version": 1,`,
    `  "views": ${block(describeViews.map(view => ({ view, kind: describeTargets[view] })))}`,
    '}',
    ''
  ].join('\n')
}
