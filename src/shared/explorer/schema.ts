// Strict zod schemas for Object Explorer requests. Main validates every request with them before the backend re-checks
// it against the catalogue and the server's profile.
import { z } from 'zod'
import { maxIdentifierLength } from '../sql/identifiers.ts'
import {
  childParentKinds, dateFilterOps, explorerLimits, filterProperties, folderFilterFor, folderIds, folderOwnerKinds, folderSpecs, kindSpecs, maxNameOf, nodeKinds, nodeSubtypes,
  parentKinds, queryIds, schemaGroupList, scopeFields, textFilterOps, type FilterProperty, type KindSpec, type NodeKind, type RefField
} from './catalog.ts'
import type { ExplorerCancelParams, ExplorerChildrenParams, ExplorerFilter, ExplorerNodeRef, ObjectRef } from './refs.ts'
import { isPeekKind, peekHas, peekLimits, peekSpecs, type PeekDefinitionParams, type PeekParams } from './peek.ts'
import { dependencyDirections, isDependencyKind, type DependenciesParams } from './dependencies.ts'
import { isBigQueryFieldPath, isBigQueryName, type BigQueryNameKind } from '../bigquery/names.ts'

// zod's max() counts code points, while sysname holds 128 UTF-16 code units.
const utf16 = (max: number) => z.string().min(1).refine(value => value.length <= max, `At most ${max} UTF-16 code units.`)
/** An identifier as the server stores it: 1–128 UTF-16 code units, used verbatim (`' '` is a legal name), never U+0000. */
export const ident = utf16(maxIdentifierLength).refine(value => !value.includes('\u0000'), 'A name cannot contain U+0000.')

/** A ref's own name, up to the longest any kind allows; `objectRefProblems` applies the kind's bound. */
const refName = utf16(explorerLimits.maxName).refine(value => !value.includes('\u0000'), 'A name cannot contain U+0000.')

/** The catalogue's kinds; tests pass a variant to check mechanisms no shipped kind uses yet. */
export type KindSpecs = { readonly [K in NodeKind]: KindSpec }

const parentRefSchema = z.object({ kind: z.enum(parentKinds), schema: ident, name: ident }).strict()
/** The rule a BigQuery kind's own name follows ('path' for a column's field path); SQL Server kinds have none here. */
const bigQueryNameOf: Partial<Record<NodeKind, BigQueryNameKind | 'path'>> = {
  bqProject: 'project', bqDataset: 'dataset', bqTable: 'table', bqView: 'table', bqMaterializedView: 'table', bqExternalTable: 'table', bqRoutine: 'routine', bqModel: 'model',
  bqColumn: 'path'
}
const bigQueryProblems = (ref: ObjectRef): string[] => {
  const rule = bigQueryNameOf[ref.kind]
  const problems: string[] = []
  if (rule && ref.name !== undefined && !(rule === 'path' ? isBigQueryFieldPath(ref.name) : isBigQueryName(rule, ref.name))) problems.push(`This is not a BigQuery ${rule === 'path' ? 'column' : rule} name.`)
  if (ref.project !== undefined && !isBigQueryName('project', ref.project)) problems.push('This is not a Google Cloud project id.')
  if (ref.dataset !== undefined && !isBigQueryName('dataset', ref.dataset)) problems.push('This is not a BigQuery dataset name.')
  if (ref.table !== undefined && !isBigQueryName('table', ref.table)) problems.push('This is not a BigQuery table name.')
  return problems
}
/** Problems with a ref's shape: the fields its kind's scope requires or forbids, the kind's name bound, and a child's parent kind. */
export function objectRefProblems(ref: ObjectRef, specs: KindSpecs = kindSpecs): string[] {
  if (!Object.hasOwn(specs, ref.kind)) return ['Unknown kind.']
  const spec = specs[ref.kind]
  const { required, forbidden } = scopeFields[spec.scope]
  const has = (field: RefField) => ref[field] !== undefined
  const problems = [
    ...required.filter(field => !has(field)).map(field => `A ${ref.kind} needs a ${field}.`),
    ...forbidden.filter(has).map(field => `A ${ref.kind} has no ${field}.`)
  ]
  if (ref.name !== undefined && ref.name.length > maxNameOf(spec)) problems.push(`A ${ref.kind} name has at most ${maxNameOf(spec)} UTF-16 code units.`)
  if (ref.parent && !childParentKinds(ref.kind).includes(ref.parent.kind)) problems.push(`A ${ref.kind} cannot belong to a ${ref.parent.kind}.`)
  return [...problems, ...bigQueryProblems(ref)]
}
export const objectRefSchema = z.object({
  kind: z.enum(nodeKinds), database: ident.optional(), schema: ident.optional(), name: refName.optional(), parent: parentRefSchema.optional(),
  ssisFolder: ident.optional(), ssisProject: ident.optional(),
  project: z.string().min(1).max(128).optional(), dataset: z.string().min(1).max(1024).optional(), table: z.string().min(1).max(1024).optional()
}).strict().superRefine((ref, context) => { for (const message of objectRefProblems(ref)) context.addIssue({ code: 'custom', message }) }) satisfies z.ZodType<ObjectRef>
export const nodeRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('object'), object: objectRefSchema }).strict(),
  z.object({ type: z.literal('folder'), owner: objectRefSchema, folder: z.enum(folderIds) }).strict()
]).superRefine((ref, context) => {
  if (ref.type === 'folder' && !folderOwnerKinds(ref.folder).includes(ref.owner.kind)) context.addIssue({ code: 'custom', path: ['folder'], message: `A ${ref.owner.kind} has no ${ref.folder} folder.` })
}) satisfies z.ZodType<ExplorerNodeRef>

const textFilterSchema = z.object({ op: z.enum(textFilterOps), value: utf16(maxIdentifierLength) }).strict()
// SQL Server's datetime range, so every filter date converts on any server.
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(value + 'T00:00:00Z')
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value) && value >= '1753-01-01' && value <= '9999-12-31'
}, 'Enter a date from 1753-01-01 to 9999-12-31.')
const dateFilterSchema = z.object({ op: z.enum(dateFilterOps), value: date, value2: date.optional() }).strict().superRefine((filter, context) => {
  const range = filter.op === 'between' || filter.op === 'notBetween'
  if (range !== (filter.value2 !== undefined)) context.addIssue({ code: 'custom', path: ['value2'], message: range ? 'Enter the second date.' : 'Only a range has a second date.' })
  else if (filter.value2 !== undefined && filter.value2 < filter.value) context.addIssue({ code: 'custom', path: ['value2'], message: 'The second date cannot be before the first.' })
})
export const explorerFilterSchema = z.object({ name: textFilterSchema.optional(), schema: textFilterSchema.optional(), owner: textFilterSchema.optional(), created: dateFilterSchema.optional(), category: textFilterSchema.optional() })
  .strict().refine(filter => filterProperties.some(property => filter[property] !== undefined), 'A filter needs at least one property.') satisfies z.ZodType<ExplorerFilter>

const cursorPattern = new RegExp(`^v1\\.(${queryIds.join('|')})\\.[A-Za-z0-9_-]{1,1600}$`)
export const explorerChildrenParamsSchema = z.object({
  connectionId: z.uuid(), requestId: z.uuid(), node: nodeRefSchema, subtype: z.enum(nodeSubtypes).optional(),
  cursor: z.string().max(explorerLimits.cursorLength).regex(cursorPattern).optional(), pageSize: z.number().int().min(1).max(explorerLimits.pageSize).optional(),
  filter: explorerFilterSchema.optional(), groupBySchema: z.literal(true).optional()
}).strict().superRefine((params, context) => {
  for (const [path, message] of childrenParamsProblems(params)) context.addIssue({ code: 'custom', path: [path], message })
}) satisfies z.ZodType<ExplorerChildrenParams>

/**
 * What a children request may carry for its node: a subtype of the object's kind, a cursor of the query the node lists (a
 * folder's, a kind's whose rows follow its static folders, or a grouped database's schemas), a filter of the folder's
 * properties (below a schema row, not Schema), and Group by Schema only for a database and its folders.
 */
export function childrenParamsProblems(params: ExplorerChildrenParams, specs: KindSpecs = kindSpecs): [path: string, message: string][] {
  const problems: [string, string][] = []
  const { node } = params
  if (params.subtype !== undefined && (node.type !== 'object' || !specs[node.object.kind].subtypes?.includes(params.subtype))) problems.push(['subtype', 'This node has no such subtype.'])
  const folder = node.type === 'folder' ? folderSpecs[node.folder] : undefined
  const owner = node.type === 'folder' ? node.owner : node.object
  if (params.groupBySchema && (owner.kind !== 'database' || (folder && folder.owner !== 'database'))) problems.push(['groupBySchema', 'Only a database and its folders group by schema.'])
  const list = node.type === 'folder' ? folder?.list : params.groupBySchema ? schemaGroupList : specs[node.object.kind].list
  if (params.cursor !== undefined && (!list || params.cursor.split('.')[1] !== list)) problems.push(['cursor', 'The cursor is not for this node.'])
  if (params.filter) {
    const allowed: readonly FilterProperty[] = folder ? folderFilterFor(folder.id, owner.kind) : []
    for (const property of filterProperties) if (params.filter[property] !== undefined && !allowed.includes(property)) problems.push(['filter', `This folder cannot be filtered by ${property}.`])
  }
  return problems
}

export const explorerCancelParamsSchema = z.object({
  requestIds: z.array(z.uuid()).min(1).max(explorerLimits.cancelBatch).refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict() satisfies z.ZodType<ExplorerCancelParams>

/** Peek reads the kinds the catalogue describes (peekKinds). */
export const peekParamsSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema }).strict()
  .refine(params => isPeekKind(params.target.kind), { path: ['target', 'kind'], message: 'Peek does not describe this kind of object.' }) satisfies z.ZodType<PeekParams>
/** Peek's Dependencies tab, for the kinds whose card has it (peekSpecs' `tabs`). */
export const peekDependenciesParamsSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema }).strict()
  .refine(params => isPeekKind(params.target.kind) && peekHas(params.target.kind, 'dependencies'), { path: ['target', 'kind'], message: 'Peek lists no dependencies of this kind of object.' }) satisfies z.ZodType<PeekParams>
/** A later page of a module's text: a kind whose definition is its module's, from past the first page to below the longest text Peek reads. */
export const peekDefinitionParamsSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema,
  offset: z.number().int().min(1).max(peekLimits.definitionMaxChars - 1) }).strict()
  .refine(params => isPeekKind(params.target.kind) && peekSpecs[params.target.kind].definition === 'module', { path: ['target', 'kind'], message: 'Peek reads no module text of this kind of object.' }) satisfies z.ZodType<PeekDefinitionParams>
/** One level of View Dependencies' tree: a kind whose Peek has the Dependencies tab, and one of the two directions. */
export const dependenciesParamsSchema = z.object({ connectionId: z.uuid(), requestId: z.uuid(), target: objectRefSchema, direction: z.enum(dependencyDirections) }).strict()
  .refine(params => isDependencyKind(params.target.kind), { path: ['target', 'kind'], message: 'View Dependencies does not list this kind of object.' }) satisfies z.ZodType<DependenciesParams>
