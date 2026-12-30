// Strict zod schemas for SSIS Catalog requests, and the shapes of their answers. Main validates every request with them
// before the backend re-checks it against its embedded catalogue (Ssis/ssis-catalog.json).
import { z } from 'zod'
import { limits as wireLimits } from '../ipc/wire/protocol.ts'
import type { ObjectRef } from '../explorer/refs.ts'
import { objectRefSchema } from '../explorer/schema.ts'
import {
  catalogPropertyValueChars, describeTargets, describeViews, loggingLevels, messageTypes, operationKinds, operationStatuses, ssisActions, ssisEnvironmentVariableDataTypes, ssisEnvironmentVariableProperties, ssisLimits, ssisParameterDataTypes, writableCatalogProperties, type OperationKind, type SsisActionVerb, type SsisDescribeView, type SsisEnvironmentVariableDataType, type SsisEnvironmentVariableProperty, type SsisErrorCode, type SsisFeature, type SsisParameterDataType
} from './catalog.ts'
import type { ActionStep } from '../actions/schema.ts'
import { catalogPropertyAccepts } from './catalog-properties.ts'

export interface SsisDescribeRequest { readonly connectionId: string; readonly requestId: string; readonly view: SsisDescribeView; readonly target: ObjectRef }
export interface SsisCancelRequest { readonly requestIds: readonly string[] }

export const ssisDescribeSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid(), view: z.enum(describeViews), target: objectRefSchema }).strict()
  .superRefine((request, context) => {
    if (request.target.kind !== describeTargets[request.view]) context.addIssue({ code: 'custom', path: ['target'], message: `The ${request.view} view describes a ${describeTargets[request.view]}.` })
  }) satisfies z.ZodType<SsisDescribeRequest>

/** Stop Operation: the operation's id (`catalog.operations.operation_id`, a bigint; ids past 2^53 - 1 cannot cross JSON exactly). */
export interface SsisStopOperation {
  readonly verb: 'stopOperation'
  readonly operationId: number
  /** A run-specific stop must still name exactly this execution in the catalog. */
  readonly expectedExecution?: { readonly folder: string; readonly project: string; readonly package: string }
}
/** Create Catalog: the master key's encryption password (a secret: the request is sensitive, and nothing stores or logs it),
 *  whether the user agreed to enable CLR integration (needed only when it is off), and whether `sp_ssis_startup` runs at
 *  SQL Server startup (SSMS's "Enable automatic execution of Integration Services stored procedure at SQL Server startup"). */
export interface SsisCreateCatalog { readonly verb: 'createCatalog'; readonly password: string; readonly enableClr: boolean; readonly startupProcedure: boolean }
/** Configure Catalog: the catalog properties to set, in the order catalog.configure_catalog sets them (catalogPropertyChanges), each a
 *  writable property named once with a value its editor takes (catalogPropertyAccepts). It always carries the catalog describe's revision. */
export interface SsisConfigureCatalog { readonly verb: 'configureCatalog'; readonly properties: readonly { readonly name: string; readonly value: string }[] }
/** Add Reference: the project (its folder and name) and the environment it references. `type` 'R' (relative) references the
 *  environment of that name in the project's own folder, which `environmentFolder` must then be; 'A' (absolute) names the folder. */
export interface SsisAddReference { readonly verb: 'addReference'; readonly folder: string; readonly project: string; readonly type: 'R' | 'A'; readonly environmentFolder: string; readonly environment: string }
/** Remove Reference: the reference's id (`catalog.environment_references.reference_id`) and the project it must belong to. */
export interface SsisRemoveReference { readonly verb: 'removeReference'; readonly folder: string; readonly project: string; readonly referenceId: number }
/** One runtime parameter override for Execute Package (project 20 or package 30). Sensitive values are never logged. */
export interface SsisExecuteParameter {
  readonly objectType: 20 | 30
  readonly name: string
  readonly dataType: string
  readonly value: string
  readonly sensitive?: boolean
}
/** One property override for Execute Package (catalog.set_execution_property_override_value). */
export interface SsisPropertyOverride {
  readonly path: string
  readonly value: string
  readonly sensitive: boolean
}
/** Execute Package: create, configure and start an asynchronous SSISDB package execution. */
export interface SsisExecutePackage {
  readonly verb: 'executePackage'
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly referenceId?: number
  readonly use32bit: boolean
  readonly runInScaleOut?: boolean
  readonly useAnyWorker?: boolean
  readonly retryCount?: number
  readonly loggingLevel?: number
  readonly customizedLoggingLevel?: string
  readonly dumpOnError?: boolean
  readonly dumpOnEvent?: boolean
  readonly dumpEventCode?: string
  readonly parameters: readonly SsisExecuteParameter[]
  readonly propertyOverrides: readonly SsisPropertyOverride[]
}
/** Create Folder: catalog.create_folder. */
export interface SsisCreateFolder { readonly verb: 'createFolder'; readonly folder: string }
/** Create Environment: catalog.create_environment. */
export interface SsisCreateEnvironment { readonly verb: 'createEnvironment'; readonly folder: string; readonly environment: string; readonly description?: string }
/** Delete Environment: catalog.delete_environment. */
export interface SsisDeleteEnvironment { readonly verb: 'deleteEnvironment'; readonly folder: string; readonly environment: string }
/** Create Environment Variable: catalog.create_environment_variable. Sensitive values are zeroed on the wire and never logged. */
export interface SsisCreateEnvironmentVariable {
  readonly verb: 'createEnvironmentVariable'
  readonly folder: string
  readonly environment: string
  readonly variableName: string
  readonly dataType: SsisEnvironmentVariableDataType
  readonly sensitive: boolean
  readonly value: string
  readonly description?: string
}
/** Set Environment Variable Value: catalog.set_environment_variable_value. */
export interface SsisSetEnvironmentVariableValue {
  readonly verb: 'setEnvironmentVariableValue'
  readonly folder: string
  readonly environment: string
  readonly variableName: string
  readonly dataType: SsisEnvironmentVariableDataType
  readonly value: string
  readonly sensitive?: boolean
}
/** Set Environment Variable Property: catalog.set_environment_variable_property ('Description' only). */
export interface SsisSetEnvironmentVariableProperty {
  readonly verb: 'setEnvironmentVariableProperty'
  readonly folder: string
  readonly environment: string
  readonly variableName: string
  readonly propertyName: SsisEnvironmentVariableProperty
  readonly propertyValue: string
}
/** Set Environment Variable Protection: catalog.set_environment_variable_protection (@sensitive bit). */
export interface SsisSetEnvironmentVariableProtection {
  readonly verb: 'setEnvironmentVariableProtection'
  readonly folder: string
  readonly environment: string
  readonly variableName: string
  readonly sensitive: boolean
}
/** Delete Environment Variable: catalog.delete_environment_variable. */
export interface SsisDeleteEnvironmentVariable {
  readonly verb: 'deleteEnvironmentVariable'
  readonly folder: string
  readonly environment: string
  readonly variableName: string
}
/** One variable copied by Clone Environment. */
export interface SsisCloneEnvironmentVariable {
  readonly name: string
  readonly dataType: SsisEnvironmentVariableDataType
  readonly sensitive: boolean
  readonly value: string
  readonly description?: string
}
/** Clone Environment: creates a target environment and copies selected variables one step at a time (no outer transaction). */
export interface SsisCloneEnvironment {
  readonly verb: 'cloneEnvironment'
  readonly targetFolder: string
  readonly targetEnvironment: string
  readonly description?: string
  readonly variables: readonly SsisCloneEnvironmentVariable[]
}
const utf8Encoder = new TextEncoder()
const utf8Length = (text: string | undefined): number => text ? utf8Encoder.encode(text).byteLength : 0
/** Safe client-side ceiling for a single cloneEnvironment RPC request body (leaving framing headroom under the 4 MiB wire limit). */
export const cloneEnvironmentMaxPayloadBytes = wireLimits.requestBody - 65_536
/** Estimates the UTF-8 wire-encoded byte size of a cloneEnvironment request so the editor can warn before hitting TOO_LARGE. */
export function estimateCloneEnvironmentBytes(action: Pick<SsisCloneEnvironment, 'targetFolder' | 'targetEnvironment' | 'description' | 'variables'>): number {
  // Base RPC request envelope (method, connectionId, requestId, action keys, msgpack headers).
  let total = 256 + utf8Length(action.targetFolder) + utf8Length(action.targetEnvironment) + utf8Length(action.description)
  for (const variable of action.variables) {
    // Per-variable map keys + string headers (~80 bytes) plus exact UTF-8 payload bytes.
    total += 80 + utf8Length(variable.name) + utf8Length(variable.dataType) + utf8Length(variable.value) + utf8Length(variable.description)
  }
  return total
}
/** Set Object Parameter Value: binds a project (20) or package (30) parameter to a literal ('V') or referenced variable ('R'). */
export interface SsisSetObjectParameterValue {
  readonly verb: 'setObjectParameterValue'
  readonly objectType: 20 | 30
  readonly folder: string
  readonly project: string
  readonly package?: string
  readonly parameterName: string
  readonly dataType: SsisParameterDataType
  readonly valueType: 'V' | 'R'
  readonly value: string
  readonly sensitive?: boolean
}
/** Clear Object Parameter Value: resets a project (20) or package (30) parameter back to its design default. */
export interface SsisClearObjectParameterValue {
  readonly verb: 'clearObjectParameterValue'
  readonly objectType: 20 | 30
  readonly folder: string
  readonly project: string
  readonly package?: string
  readonly parameterName: string
}
/** What ssis.execute runs, by verb (src/shared/ssis/catalog.ts `ssisActions`). */
export type SsisAction =
  | SsisStopOperation
  | SsisCreateCatalog
  | SsisConfigureCatalog
  | SsisAddReference
  | SsisRemoveReference
  | SsisExecutePackage
  | SsisCreateFolder
  | SsisCreateEnvironment
  | SsisDeleteEnvironment
  | SsisCreateEnvironmentVariable
  | SsisSetEnvironmentVariableValue
  | SsisSetEnvironmentVariableProperty
  | SsisSetEnvironmentVariableProtection
  | SsisDeleteEnvironmentVariable
  | SsisCloneEnvironment
  | SsisSetObjectParameterValue
  | SsisClearObjectParameterValue
/** `revision` is a describe's, for a verb that changes what a document showed (`ssisActions[verb].revision`); others refuse it. */
export interface SsisExecuteRequest { readonly connectionId: string; readonly requestId: string; readonly action: SsisAction; readonly revision?: string }

const operationId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
/** A folder, project or environment name (sysname, UTF-16 code units as C# counts them); no NUL, which SQL Server would cut at. */
const catalogName = z.string().min(1).refine(value => value.length <= ssisLimits.name, `At most ${ssisLimits.name} UTF-16 code units.`).refine(value => !value.includes('\0'), 'A name cannot contain a NUL character.')
/** Whether text is well-formed UTF-16 (every surrogate in a pair). The wire encodes UTF-8, which turns a lone surrogate into
 *  U+FFFD, so a password holding one would create a master key whose password is not the one typed. */
export const wellFormed = (value: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
// UTF-16 code units, as C# counts them (zod's max() counts code points). A NUL would end the password early in some client
// libraries; SQL Server's own policy decides the rest.
const catalogPassword = z.string().min(1).refine(value => value.length <= ssisLimits.catalogPassword, `At most ${ssisLimits.catalogPassword} UTF-16 code units.`).refine(value => !value.includes('\0'), 'The password cannot contain a NUL character.')
  .refine(wellFormed, 'The password holds a broken character (half of a surrogate pair).')
const boundedText = (max: number) => z.string().refine(value => value.length <= max, `At most ${max} UTF-16 code units.`).refine(value => !value.includes('\0'), 'Text cannot contain a NUL character.').refine(wellFormed, 'Text holds a broken character (half of a surrogate pair).')
const loggingLevelCodes = loggingLevels.map(level => level.code)
const ssisExecuteParameterSchema = z.object({
  objectType: z.union([z.literal(20), z.literal(30)]),
  name: catalogName.refine(wellFormed, 'Invalid parameter name.'),
  dataType: z.enum(ssisParameterDataTypes),
  value: boundedText(ssisLimits.value),
  sensitive: z.boolean().optional()
}).strict() satisfies z.ZodType<SsisExecuteParameter>
const ssisPropertyOverrideSchema = z.object({
  path: z.string().min(1).max(ssisLimits.propertyPath).refine(value => !value.includes('\0') && wellFormed(value), 'Invalid property path.'),
  value: boundedText(ssisLimits.value),
  sensitive: z.boolean()
}).strict() satisfies z.ZodType<SsisPropertyOverride>
const ssisExecutePackageSchema = z.object({
  verb: z.literal('executePackage'),
  folder: catalogName,
  project: catalogName,
  package: z.string().min(1).max(ssisLimits.packageName).refine(value => !value.includes('\0'), 'A package name cannot contain a NUL character.'),
  referenceId: operationId.optional(),
  use32bit: z.boolean(),
  runInScaleOut: z.boolean().optional(),
  useAnyWorker: z.boolean().optional(),
  retryCount: z.number().int().min(0).max(100).optional(),
  loggingLevel: z.number().int().refine(code => loggingLevelCodes.includes(code), 'Unknown logging level.').optional(),
  customizedLoggingLevel: catalogName.optional(),
  dumpOnError: z.boolean().optional(),
  dumpOnEvent: z.boolean().optional(),
  dumpEventCode: z.string().min(1).max(256).refine(value => !value.includes('\0') && wellFormed(value), 'Invalid dump event code.').optional(),
  parameters: z.array(ssisExecuteParameterSchema).max(ssisLimits.executeParameters),
  propertyOverrides: z.array(ssisPropertyOverrideSchema).max(ssisLimits.executePropertyOverrides)
}).strict().superRefine((value, ctx) => {
  if (value.runInScaleOut && value.useAnyWorker === false) {
    ctx.addIssue({ code: 'custom', path: ['useAnyWorker'], message: 'useAnyWorker must be true when no specific Scale Out workers are assigned.' })
  }
  if (value.loggingLevel === 100 && !value.customizedLoggingLevel) ctx.addIssue({ code: 'custom', path: ['customizedLoggingLevel'], message: 'Select a customized logging level.' })
  if (value.loggingLevel !== 100 && value.customizedLoggingLevel !== undefined) ctx.addIssue({ code: 'custom', path: ['customizedLoggingLevel'], message: 'Customized logging level applies only when logging level is Custom (100).' })
  const seenParams = new Set<string>()
  for (const param of value.parameters) {
    const key = `${param.objectType}:${param.name.toLowerCase()}`
    if (seenParams.has(key)) { ctx.addIssue({ code: 'custom', path: ['parameters'], message: `Duplicate parameter override: ${param.name}.` }); break }
    seenParams.add(key)
  }
}) satisfies z.ZodType<SsisExecutePackage>
const optionalDescription = boundedText(ssisLimits.description).optional()
const packageNameField = z.string().min(1).refine(value => value.length <= ssisLimits.packageName, `At most ${ssisLimits.packageName} UTF-16 code units.`).refine(value => !value.includes('\0'), 'A package name cannot contain a NUL character.')
const ssisCloneVariableSchema = z.object({
  name: catalogName.refine(wellFormed, 'Invalid variable name.'),
  dataType: z.enum(ssisEnvironmentVariableDataTypes),
  sensitive: z.boolean(),
  value: boundedText(ssisLimits.value),
  description: optionalDescription
}).strict() satisfies z.ZodType<SsisCloneEnvironmentVariable>
const ssisCloneEnvironmentSchema = z.object({
  verb: z.literal('cloneEnvironment'),
  targetFolder: catalogName,
  targetEnvironment: catalogName,
  description: optionalDescription,
  variables: z.array(ssisCloneVariableSchema).max(ssisLimits.cloneVariables)
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>()
  for (const variable of value.variables) {
    const key = variable.name.toLowerCase()
    if (seen.has(key)) { ctx.addIssue({ code: 'custom', path: ['variables'], message: `Duplicate variable: ${variable.name}.` }); break }
    seen.add(key)
  }
}) satisfies z.ZodType<SsisCloneEnvironment>
const ssisSetEnvironmentVariablePropertySchema = z.object({
  verb: z.literal('setEnvironmentVariableProperty'),
  folder: catalogName,
  environment: catalogName,
  variableName: catalogName.refine(wellFormed, 'Invalid variable name.'),
  propertyName: z.enum(ssisEnvironmentVariableProperties),
  propertyValue: boundedText(ssisLimits.description)
}).strict() satisfies z.ZodType<SsisSetEnvironmentVariableProperty>
const ssisSetEnvironmentVariableProtectionSchema = z.object({
  verb: z.literal('setEnvironmentVariableProtection'),
  folder: catalogName,
  environment: catalogName,
  variableName: catalogName.refine(wellFormed, 'Invalid variable name.'),
  sensitive: z.boolean()
}).strict() satisfies z.ZodType<SsisSetEnvironmentVariableProtection>
const ssisSetObjectParameterValueSchema = z.object({
  verb: z.literal('setObjectParameterValue'),
  objectType: z.union([z.literal(20), z.literal(30)]),
  folder: catalogName,
  project: catalogName,
  package: packageNameField.optional(),
  parameterName: catalogName.refine(wellFormed, 'Invalid parameter name.'),
  dataType: z.enum(ssisParameterDataTypes),
  valueType: z.enum(['V', 'R']),
  value: boundedText(ssisLimits.value),
  sensitive: z.boolean().optional()
}).strict().superRefine((value, ctx) => {
  if (value.objectType === 30 && value.package === undefined) {
    ctx.addIssue({ code: 'custom', path: ['package'], message: 'Package parameter binding requires a package name.' })
  }
  if (value.objectType === 20 && value.package !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['package'], message: 'Project parameter binding takes no package name.' })
  }
  if (value.valueType === 'R' && (value.value.length === 0 || value.value.length > ssisLimits.name)) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Referenced environment variable name must be 1 to 128 characters.' })
  }
}) satisfies z.ZodType<SsisSetObjectParameterValue>
const ssisClearObjectParameterValueSchema = z.object({
  verb: z.literal('clearObjectParameterValue'),
  objectType: z.union([z.literal(20), z.literal(30)]),
  folder: catalogName,
  project: catalogName,
  package: packageNameField.optional(),
  parameterName: catalogName.refine(wellFormed, 'Invalid parameter name.')
}).strict().superRefine((value, ctx) => {
  if (value.objectType === 30 && value.package === undefined) {
    ctx.addIssue({ code: 'custom', path: ['package'], message: 'Clearing a package parameter requires a package name.' })
  }
  if (value.objectType === 20 && value.package !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['package'], message: 'Clearing a project parameter takes no package name.' })
  }
}) satisfies z.ZodType<SsisClearObjectParameterValue>
export const ssisActionSchema = z.discriminatedUnion('verb', [
  z.object({
    verb: z.literal('stopOperation'), operationId,
    expectedExecution: z.object({
      folder: catalogName.refine(wellFormed), project: catalogName.refine(wellFormed), package: packageNameField.refine(wellFormed)
    }).strict().optional()
  }).strict(),
  z.object({ verb: z.literal('createCatalog'), password: catalogPassword, enableClr: z.boolean(), startupProcedure: z.boolean() }).strict(),
  z.object({
    verb: z.literal('configureCatalog'),
    properties: z.array(z.object({ name: z.enum(writableCatalogProperties as [string, ...string[]]), value: z.string().max(catalogPropertyValueChars) }).strict()
      .refine(item => catalogPropertyAccepts(item.name, item.value), 'A value this property does not take.'))
      .min(1).max(writableCatalogProperties.length).refine(items => new Set(items.map(item => item.name)).size === items.length, 'Each property may be named once.')
  }).strict(),
  z.object({ verb: z.literal('addReference'), folder: catalogName, project: catalogName, type: z.enum(['R', 'A']), environmentFolder: catalogName, environment: catalogName }).strict()
    .refine(action => action.type === 'A' || action.environmentFolder === action.folder, { path: ['environmentFolder'], message: 'A relative reference is to an environment in the project\'s own folder.' }),
  z.object({ verb: z.literal('removeReference'), folder: catalogName, project: catalogName, referenceId: operationId }).strict(),
  ssisExecutePackageSchema,
  z.object({ verb: z.literal('createFolder'), folder: catalogName }).strict(),
  z.object({ verb: z.literal('createEnvironment'), folder: catalogName, environment: catalogName, description: optionalDescription }).strict(),
  z.object({ verb: z.literal('deleteEnvironment'), folder: catalogName, environment: catalogName }).strict(),
  z.object({
    verb: z.literal('createEnvironmentVariable'),
    folder: catalogName,
    environment: catalogName,
    variableName: catalogName.refine(wellFormed, 'Invalid variable name.'),
    dataType: z.enum(ssisEnvironmentVariableDataTypes),
    sensitive: z.boolean(),
    value: boundedText(ssisLimits.value),
    description: optionalDescription
  }).strict(),
  z.object({
    verb: z.literal('setEnvironmentVariableValue'),
    folder: catalogName,
    environment: catalogName,
    variableName: catalogName.refine(wellFormed, 'Invalid variable name.'),
    dataType: z.enum(ssisEnvironmentVariableDataTypes),
    value: boundedText(ssisLimits.value),
    sensitive: z.boolean().optional()
  }).strict(),
  ssisSetEnvironmentVariablePropertySchema,
  ssisSetEnvironmentVariableProtectionSchema,
  z.object({
    verb: z.literal('deleteEnvironmentVariable'),
    folder: catalogName,
    environment: catalogName,
    variableName: catalogName.refine(wellFormed, 'Invalid variable name.')
  }).strict(),
  ssisCloneEnvironmentSchema,
  ssisSetObjectParameterValueSchema,
  ssisClearObjectParameterValueSchema
]) satisfies z.ZodType<SsisAction>
export const ssisExecuteSchema = z.object({
  connectionId: z.uuid(), requestId: z.uuid(), action: ssisActionSchema, revision: z.string().length(ssisLimits.revision).regex(/^[0-9a-f]+$/).optional()
}).strict().superRefine((request, context) => {
  const verb: SsisActionVerb = request.action.verb
  if (request.revision !== undefined && !ssisActions[verb].revision) context.addIssue({ code: 'custom', path: ['revision'], message: `${ssisActions[verb].title} takes no revision.` })
  if (request.revision === undefined && verb === 'configureCatalog') context.addIssue({ code: 'custom', path: ['revision'], message: 'Configure Catalog needs the catalog describe\'s revision.' })
}) satisfies z.ZodType<SsisExecuteRequest>

/** What the Create Catalog dialog reads before it opens (`ssis.catalogSetup`). */
export interface SsisCatalogSetupRequest { readonly connectionId: string; readonly requestId: string }
export const ssisCatalogSetupSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid() }).strict() satisfies z.ZodType<SsisCatalogSetupRequest>

/**
 * The ssis.operations live source's args (src/shared/live/catalog.ts): the Operations view's filters. Kinds and statuses keep
 * the operations of any of theirs; folder, project and package match an execution's names exactly, or from their start with
 * `prefix`; caller matches the caller's name exactly; windowHours keeps the operations created in the last hours (24 by
 * default) and limit the newest of them (1,000 by default). An absent member does not filter.
 */
export interface SsisOperationsArgs {
  readonly kinds?: OperationKind[]
  readonly statuses?: number[]
  readonly folder?: string
  readonly project?: string
  readonly package?: string
  readonly prefix?: boolean
  readonly caller?: string
  readonly windowHours?: number
  readonly limit?: number
}
const distinct = (items: readonly unknown[]) => new Set(items).size === items.length
export const ssisOperationsArgsSchema = z.object({
  kinds: z.array(z.enum(operationKinds)).min(1).max(operationKinds.length).refine(distinct, 'Each kind may be named once.').optional(),
  statuses: z.array(z.number().int().refine(code => operationStatuses.some(status => status.code === code), 'Unknown operation status.')).min(1).max(operationStatuses.length)
    .refine(distinct, 'Each status may be named once.').optional(),
  folder: z.string().min(1).max(ssisLimits.name).optional(),
  project: z.string().min(1).max(ssisLimits.name).optional(),
  package: z.string().min(1).max(ssisLimits.packageName).optional(),
  prefix: z.boolean().optional(),
  caller: z.string().min(1).max(ssisLimits.name).optional(),
  windowHours: z.number().int().min(1).max(ssisLimits.operationsWindowHours).optional(),
  limit: z.number().int().min(1).max(ssisLimits.operationsRows).optional()
}).strict() satisfies z.ZodType<SsisOperationsArgs>

/**
 * One execution's run page (ssis.execution): `executionId` is `catalog.executions.execution_id`; `types` keeps the messages of those
 * message types (every type when absent; -1, Unknown, also keeps the types the catalogue does not name), and `source` the messages
 * one task logged (`message_source_name`, the task timeline's filter). The counts always cover every message of the execution.
 */
export interface SsisExecutionRequest {
  readonly connectionId: string
  readonly requestId: string
  readonly executionId: number
  /** Read only the committed overview to check an uncertain start. Message filters do not apply. */
  readonly verifyStart?: boolean
  readonly types?: readonly number[]
  readonly source?: string
  /** Lean read mode: omits event_messages, 30-run history and usual-duration medians (for Execution Compare & SSIS Studio deep links). */
  readonly summaryOnly?: boolean
}
const messageTypeCodes = messageTypes.map(type => type.code) as [number, ...number[]]
export const ssisExecutionSchema = z.object({
  connectionId: z.uuid(), requestId: z.uuid(), executionId: operationId,
  verifyStart: z.boolean().optional(),
  types: z.array(z.number().int().refine(code => messageTypeCodes.includes(code), 'Unknown message type.')).min(1).max(messageTypeCodes.length)
    .refine(distinct, 'Each type may be named once.').optional(),
  source: z.string().min(1).max(ssisLimits.executionMessageChars).optional(),
  summaryOnly: z.boolean().optional()
}).strict().superRefine((request, ctx) => {
  if (request.summaryOnly && (request.types !== undefined || request.source !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['summaryOnly'], message: 'summaryOnly cannot be combined with types or source.' })
  }
  if (request.verifyStart && (request.summaryOnly || request.types !== undefined || request.source !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['verifyStart'], message: 'Checking a start does not accept message filters or a summary read.' })
  }
}) satisfies z.ZodType<SsisExecutionRequest>

/** Args for the `ssis.execution` live source: follows one running execution's overview, live tasks, data flows and messages. */
export interface SsisExecutionLiveArgs {
  readonly executionId: number
  readonly types?: readonly number[]
  readonly source?: string
}
export const ssisExecutionLiveArgsSchema = z.object({
  executionId: operationId,
  types: z.array(z.number().int().refine(code => messageTypeCodes.includes(code), 'Unknown message type.')).min(1).max(messageTypeCodes.length)
    .refine(distinct, 'Each type may be named once.').optional(),
  source: z.string().min(1).max(ssisLimits.executionMessageChars).optional()
}).strict() satisfies z.ZodType<SsisExecutionLiveArgs>

/** Args for the `ssis.watched` live source: up to `ssisLimits.watchedExecutions` execution ids watched by the status bar. */
export interface SsisWatchedLiveArgs {
  readonly watch: readonly number[]
}
export const ssisWatchedLiveArgsSchema = z.object({
  watch: z.array(operationId).min(1).max(ssisLimits.watchedExecutions).refine(distinct, 'Each execution may be watched once.')
}).strict() satisfies z.ZodType<SsisWatchedLiveArgs>

/** One package's runs, newest first (ssis.packageRuns: the Integration Services document's package step). */
export interface SsisPackageRunsRequest { readonly connectionId: string; readonly requestId: string; readonly folder: string; readonly project: string; readonly package: string }
export const ssisPackageRunsSchema = z.object({
  connectionId: z.uuid(), requestId: z.uuid(),
  folder: z.string().min(1).max(ssisLimits.name), project: z.string().min(1).max(ssisLimits.name), package: z.string().min(1).max(ssisLimits.packageName)
}).strict() satisfies z.ZodType<SsisPackageRunsRequest>

export const ssisCancelSchema = z.object({
  requestIds: z.array(z.uuid()).min(1).max(ssisLimits.cancelIds).refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict() satisfies z.ZodType<SsisCancelRequest>

export interface SsisError { readonly code: SsisErrorCode; readonly message: string; readonly retryable: boolean }

/** How a connection reaches the catalog (D-ssis 4.1). `auth` is how it signed in: SQL Server authentication, Windows
 *  (Kerberos off Windows), or Microsoft Entra ID; on SQL Server, SSISDB starts nothing for SQL Server logins (error 27123). */
export interface SsisProfileView {
  readonly band: number
  readonly cloud: boolean
  readonly hostPlatform: 'Windows' | 'Linux'
  readonly auth: 'sql' | 'integrated' | 'entra'
  /** SSISDB reads committed rows only when READ_COMMITTED_SNAPSHOT is on; otherwise reads run READ UNCOMMITTED. */
  readonly rcsi: boolean
  readonly features: { readonly [F in SsisFeature]: boolean }
  /** `ssisAdmin` and `ssisLogreader` are read only for logins that are not sysadmin (a sysadmin's IS_MEMBER is not evaluated, so
   *  both are false for one): gate on `admin` (sysadmin or ssis_admin) for what ssis_admin may do. */
  readonly roles: { readonly sysadmin: boolean; readonly admin: boolean; readonly ssisAdmin: boolean; readonly ssisLogreader: boolean }
}
/** Times are datetimeoffset in ISO 8601 with their offset, as the catalog stores them (never converted to datetime). */
export interface SsisCatalogModel {
  readonly view: 'catalog'
  readonly name: string
  readonly profile: SsisProfileView
  /** The folders this login may read. */
  readonly folders: number
  /** catalog_properties, read only for ssis_admin and sysadmin (others: absent). */
  readonly properties?: readonly { readonly name: string; readonly value: string }[]
  readonly truncated: boolean
  /** catalog.customized_logging_levels' names, read with the properties (absent without them, or on a catalog without customized levels). */
  readonly customizedLevels?: readonly string[]
}
export interface SsisFolderModel {
  readonly view: 'folder'
  readonly id: number
  readonly name: string
  readonly description?: string
  readonly createdBy: string
  readonly created: string
  readonly projects: number
  readonly environments: number
}
/** A project's or package's parameter. Values are text; a sensitive one never has a value here. */
export interface SsisParameter {
  readonly name: string
  readonly dataType: string
  readonly required: boolean
  readonly sensitive: boolean
  readonly description?: string
  readonly designDefault?: string
  readonly value?: string
  /** 'V' a literal, 'R' an environment variable named by `variable`. */
  readonly valueType: 'V' | 'R'
  readonly valueSet: boolean
  readonly variable?: string
}
export interface SsisProjectModel {
  readonly view: 'project'
  readonly id: number
  readonly folder: string
  readonly name: string
  readonly description?: string
  readonly formatVersion?: number
  readonly deployedBy: string
  readonly deployed: string
  readonly created: string
  readonly versionLsn: number
  readonly validationStatus: string
  readonly validated?: string
  readonly packages: readonly { readonly name: string; readonly entryPoint: boolean; readonly description?: string; readonly version: string }[]
  readonly parameters: readonly SsisParameter[]
  readonly references: readonly { readonly id: number; readonly type: 'R' | 'A'; readonly folder?: string; readonly environment: string; readonly validationStatus: string }[]
  /** Every environment this login may read, in any folder, with its variable count: what Add reference offers. */
  readonly environments: readonly SsisEnvironmentChoice[]
  /** The project's and its packages' parameters bound to an environment variable (value type 'R'): `object` is the package's name,
   *  absent for a project parameter. */
  readonly bindings: readonly SsisBinding[]
  /** Which environments hold a variable named as one of `bindings`' variables: what a reference supplies. */
  readonly bindingVariables: readonly { readonly folder: string; readonly environment: string; readonly variable: string }[]
  readonly truncated: boolean
}
export interface SsisEnvironmentChoice { readonly folder: string; readonly name: string; readonly variables: number }
export interface SsisBinding { readonly object?: string; readonly parameter: string; readonly variable: string }
export interface SsisPackageModel {
  readonly view: 'package'
  readonly id: number
  readonly folder: string
  readonly project: string
  readonly name: string
  readonly description?: string
  readonly formatVersion: number
  readonly version: string
  readonly versionComments?: string
  readonly entryPoint: boolean
  readonly validationStatus: string
  readonly validated?: string
  readonly parameters: readonly SsisParameter[]
  readonly truncated: boolean
}
export interface SsisEnvironmentModel {
  readonly view: 'environment'
  readonly id: number
  readonly folder: string
  readonly name: string
  readonly description?: string
  readonly createdBy: string
  readonly created: string
  /** A sensitive variable's value is never read (the catalog returns NULL for it too). */
  readonly variables: readonly { readonly name: string; readonly type: string; readonly description?: string; readonly sensitive: boolean; readonly value?: string }[]
  readonly truncated: boolean
}
export interface SsisEnvironmentVariablePreview {
  readonly environmentFolder: string
  readonly environment: string
  readonly name: string
  readonly type: string
  readonly sensitive: boolean
  /** The backend withheld the value because a sensitive parameter uses the variable, which is not sensitive itself. */
  readonly masked: boolean
  readonly value?: string
}
export interface SsisCustomizedLoggingLevel {
  readonly name: string
  readonly description?: string
}
export interface SsisPackageExecuteModel {
  readonly view: 'packageExecute'
  readonly id: number
  readonly folder: string
  readonly project: string
  readonly name: string
  readonly description?: string
  readonly entryPoint: boolean
  readonly auth: 'sql' | 'integrated' | 'entra'
  readonly cloud: boolean
  readonly scaleOutSupported: boolean
  readonly scaleOutWorkers?: number
  readonly defaultLoggingLevel?: number
  readonly projectParameters: readonly SsisParameter[]
  readonly packageParameters: readonly SsisParameter[]
  readonly references: readonly { readonly id: number; readonly type: 'R' | 'A'; readonly folder?: string; readonly environment: string; readonly validationStatus: string }[]
  readonly environmentVariables: readonly SsisEnvironmentVariablePreview[]
  readonly customizedLoggingLevels: readonly SsisCustomizedLoggingLevel[]
  readonly truncated: boolean
}
/** One package in the packages view, by where it lives. */
export interface SsisPackageIndexRow { readonly folder: string; readonly project: string; readonly name: string; readonly entryPoint: boolean }
/** Every package the login may read across the catalog, in path order (the Agent SSIS step's picker). It has no revision. */
export interface SsisPackagesModel {
  readonly view: 'packages'
  readonly packages: readonly SsisPackageIndexRow[]
  readonly truncated: boolean
}
export type SsisModel = SsisCatalogModel | SsisFolderModel | SsisProjectModel | SsisPackageModel | SsisPackageExecuteModel | SsisEnvironmentModel | SsisPackagesModel
/** One describe: the model and its `revision` (a hash of what a later write depends on), or `error`. */
export interface SsisDescribeResult {
  readonly model?: SsisModel
  readonly revision?: string
  readonly elapsedMs: number
  readonly error?: SsisError
}
/** One execution (`catalog.executions`), as the execution messages view's header and General show it. Times keep their offset;
 *  `now` is the server's clock when it was read, so a running execution's duration needs no local clock. */
export interface SsisExecutionOverview {
  readonly id: number
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly environmentFolder?: string
  readonly environment?: string
  readonly executedAs: string
  readonly caller: string
  readonly use32bit: boolean
  /** catalog.operations.status's codes (operationStatuses). */
  readonly status: number
  readonly created?: string
  readonly started?: string
  readonly ended?: string
  readonly stoppedBy?: string
  readonly server?: string
  readonly machine?: string
  readonly now: string
}
/** One message (`catalog.event_messages`); the event columns are absent for an operation-only message, and `message` is at most
 *  ssisLimits.executionMessageChars characters, the last an ellipsis when it was cut. */
export interface SsisExecutionMessage {
  readonly id?: number
  readonly time: string
  /** catalog.operation_messages.message_type (messageTypes). */
  readonly type: number
  readonly sourceType?: number
  readonly source?: string
  readonly package?: string
  readonly event?: string
  readonly path?: string
  readonly code?: number
  readonly message: string
}
/** One executable of the run (`catalog.executables`, with its `catalog.executable_statistics` rows summed): the task timeline. A task
 *  the run never reached has no times. `usualMs` is the median duration in the package's earlier succeeded runs (the run history's). */
export interface SsisExecutionTask {
  /** `package_path`, such as `\Package\Load facts`; its depth places the task under its container. */
  readonly path: string
  readonly name: string
  readonly started?: string
  readonly ended?: string
  /** The executable's statistics rows summed: a task in a loop runs more than once. */
  readonly durationMs?: number
  readonly runs: number
  /** One of its runs failed (`execution_result` 1). */
  readonly failed: boolean
  /** True while the executable has logged PreExecute/Progress and not yet PostExecute or statistics. */
  readonly running?: boolean
  /** Latest progress percentage (0-100) reported by Progress events, if any. */
  readonly percentComplete?: number
  readonly usualMs?: number
  /** Stable DTSID / executable GUID from `catalog.executables.executable_guid` (nvarchar(38)). */
  readonly executableGuid?: string
}
/** Aggregated row count per data flow path (`catalog.execution_data_statistics`). */
export interface SsisExecutionDataFlow {
  readonly task: string
  readonly path: string
  readonly sourceComponent: string
  readonly destinationComponent: string
  readonly rowsSent: number
  readonly buffers: number
}
/** One parameter value the run used (`catalog.execution_parameter_values`); a sensitive parameter's value is never read. */
export interface SsisExecutionParameter {
  /** 20 project, 30 package, 50 execution (system) parameters (parameterObjectTypes). */
  readonly objectType: number
  readonly name: string
  readonly dataType: string
  readonly value?: string
  readonly sensitive: boolean
  readonly required: boolean
  readonly valueSet: boolean
  readonly runtimeOverride: boolean
}
/** One run of a package: the run history's bar, or the package step's row. */
export interface SsisPackageRun {
  readonly id: number
  readonly status: number
  readonly created?: string
  readonly started?: string
  readonly ended?: string
  readonly caller?: string
  readonly errors?: number
  readonly warnings?: number
}
export interface SsisExecutionModel {
  readonly overview: SsisExecutionOverview
  /** Every message of the execution by type, whatever `types` kept. */
  readonly counts: readonly { readonly type: number; readonly count: number }[]
  /** The types the messages were read for (absent: every type). */
  readonly types?: readonly number[]
  /** The task the messages were read for (absent: every source). */
  readonly source?: string
  /** The newest messages of those types, newest first. */
  readonly messages: readonly SsisExecutionMessage[]
  /** More messages of those types than one read holds (ssisLimits.executionMessages, or the answer's size): the oldest are left out. */
  readonly truncated: boolean
  /** The executables in the order they started (those that never ran last, by path). */
  readonly tasks: readonly SsisExecutionTask[]
  readonly tasksTruncated: boolean
  readonly parameters: readonly SsisExecutionParameter[]
  /** This run and the package's runs before it, newest first (ssisLimits.executionRuns). */
  readonly runs: readonly SsisPackageRun[]
  /** The package's next run after this one, for Newer run. */
  readonly newer?: number
  /** The execution's earliest error message across all messages, regardless of message filters or truncation. */
  readonly firstError?: SsisExecutionMessage
  /** Data flow row counts (`catalog.execution_data_statistics`). */
  readonly dataFlows?: readonly SsisExecutionDataFlow[]
}
export interface SsisPackageRunsModel {
  readonly folder: string
  readonly project: string
  readonly package: string
  /** Newest first, with each run's error and warning counts. */
  readonly runs: readonly SsisPackageRun[]
  readonly truncated: boolean
  readonly now: string
}
/** `model` (no runs is an empty list: the catalog keeps none, or this login may read none), or `error`: the catalog's failures. */
export interface SsisPackageRunsResult {
  readonly model?: SsisPackageRunsModel
  readonly elapsedMs: number
  readonly error?: SsisError
}
/** `model`, or `error`: NOT_FOUND for an execution the catalog no longer has (its retention cleanup removed it) or this login may
 *  not read, CATALOG_MISSING without SSISDB, PERMISSION_DENIED or NO_DB_ACCESS without access. */
export interface SsisExecutionResult {
  readonly model?: SsisExecutionModel
  /** Only for verifyStart. A Created row or a missing start time cannot confirm a launch. */
  readonly verification?: SsisExecutionOverview
  readonly elapsedMs: number
  readonly error?: SsisError
}
/** What Create Catalog will do on this server, as its dialog shows it. */
export interface SsisCatalogSetup {
  /** The catalog's database: SSISDB (SSMS fixes the name). */
  readonly catalog: string
  /** `clr enabled` is in use. When it is not, the dialog asks before Create Catalog enables it. */
  readonly clrEnabled: boolean
  /** SSMS's default for the startup procedure: the server's `scan for startup procs` setting. */
  readonly startupDefault: boolean
  /** The Integration Services catalog backup Create Catalog restores, on the server. */
  readonly backupFile: string
  /** Where the catalog's files go: the master database's folder, as SSMS puts them. */
  readonly dataFile: string
  readonly logFile: string
}
/** `setup`, or `error` when Create Catalog cannot run here (`NOT_SUPPORTED`, `PERMISSION_DENIED` without sysadmin,
 *  `CATALOG_EXISTS`, or a read's failure). */
export interface SsisCatalogSetupResult {
  readonly setup?: SsisCatalogSetup
  readonly elapsedMs: number
  readonly error?: SsisError
}
/** One ssis.execute: the steps it ran in order (done, failed, cancelled or skipped; a refusal before any step has none), or
 *  `error`. ALREADY_FINAL and NOT_STARTED are information (Stop Operation found nothing running), not failures. */
export interface SsisExecuteResult {
  readonly steps: readonly ActionStep[]
  readonly elapsedMs: number
  /** Only for executePackage. Missing or inconsistent evidence leaves the launch unconfirmed. */
  readonly startDisposition?: 'notStarted' | 'started' | 'unknown'
  /** A returned start command on an intact connection. Only a subsequent committed Created read can clear this uncertainty. */
  readonly startSettled?: boolean
  /** Created execution id for `executePackage`. */
  readonly executionId?: number
  readonly error?: SsisError
}
