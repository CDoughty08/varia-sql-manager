// Lays what a task, constraint or component editor changed over the item as it is now. An editor hands back a whole copy
// of the item it opened on, and the Properties pane and the canvas may have changed that item since.
import type { SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import {
  localXmlName,
  parseExecuteSqlConfigResult,
  parseForEachLoopConfigResult,
  parseScriptTaskConfigResult,
  parseXmlElement,
  serializeExecuteSqlConfig,
  serializeForEachLoopConfig,
  serializeScriptTaskConfig,
  serializeXmlElement,
  type ScriptTaskConfig,
  type XmlChildContent,
  type XmlElementNode
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import { withComponentRefId } from '../canvas/DataFlowGraph'

export interface SsisEditorChange<T> {
  /** The item the editor opened on. */
  readonly base: T
  /** What the editor would have handed back without an edit: it writes some settings in its own form. */
  readonly opened: T
  /** What it hands back now. */
  readonly updated: T
}

type Rec = Readonly<Record<string, unknown>>
const isRecord = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Deep equality, for which a key without a value is no key. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => same(item, b[index]))
  if (!isRecord(a) || !isRecord(b)) return false
  return Object.keys({ ...a, ...b }).every(key => same(a[key], b[key]))
}

/** A side that did not change gives way to the other; where both changed the same setting, the editor's counts. */
function merge(base: unknown, opened: unknown, updated: unknown, live: unknown): unknown {
  if (updated === opened) return live
  if (same(live, base)) return updated
  if (same(updated, opened) || same(updated, live)) return live
  if (Array.isArray(updated) && Array.isArray(live)) return mergeLists(base, opened, updated, live)
  if (isRecord(updated) && isRecord(live)) return mergeRecords(isRecord(base) ? base : {}, isRecord(opened) ? opened : {}, updated, live)
  return updated
}

/** A column's type and its sizes only make sense together. */
const columnType = ['dataType', 'length', 'precision', 'scale', 'codePage', 'formattedType']

function mergeRecords(base: Rec, opened: Rec, updated: Rec, live: Rec): Rec {
  // An attribute may be written with a prefix on one side and without it on the other.
  const local = (key: string) => localXmlName(key).toLowerCase()
  const records = [base, opened, updated, live]
  const byLocalName = records.every(record => new Set(Object.keys(record).map(local)).size === Object.keys(record).length)
  const [b, o, u, l] = records.map(record => new Map(Object.entries(record).map(([key, value]) => [byLocalName ? local(key) : key, { key, value }])))
  const typed = columnType.map(key => byLocalName ? key.toLowerCase() : key)
  const typeEdited = typed.some(key => !same(u!.get(key)?.value, o!.get(key)?.value))
  const result: Record<string, unknown> = {}
  for (const name of new Set([...l!.keys(), ...u!.keys()])) {
    const theirs = l!.get(name), ours = u!.get(name)
    const value = typeEdited && typed.includes(name) ? ours?.value : merge(b!.get(name)?.value, o!.get(name)?.value, ours?.value, theirs?.value)
    if (value !== undefined) result[(theirs && (!ours || value === theirs.value) ? theirs : ours)!.key] = value
  }
  return result
}

/** The items by what identifies them, or nothing when that does not tell them all apart. */
function keyed(list: unknown): Map<string, unknown> | undefined {
  const items = new Map<string, unknown>()
  for (const item of Array.isArray(list) ? list : []) {
    const id = isRecord(item) ? item.id || item.refId || item.lineageId || item.name : undefined
    if (typeof id !== 'string' || items.has(id.toLowerCase())) return undefined
    items.set(id.toLowerCase(), item)
  }
  return items
}

/** Whether the form opened with the base's items. It may add properties the item lacks, and those are the same ones everywhere by their name. */
function sameItems(base: ReadonlyMap<string, unknown>, opened: ReadonlyMap<string, unknown>): boolean {
  return [...base.keys()].every(key => opened.has(key))
    && [...opened].every(([key, item]) => base.has(key) || (isRecord(item) && !item.id && !item.refId && !item.lineageId))
}

function mergeLists(base: unknown, opened: unknown, updated: readonly unknown[], live: readonly unknown[]): readonly unknown[] {
  const b = keyed(base), o = keyed(opened), u = keyed(updated), l = keyed(live)
  if (!b || !o || !u || !l || !sameItems(b, o)) return updated
  const reordered = !same([...o.keys()], [...u.keys()])
  const result: unknown[] = []
  for (const key of new Set(reordered ? [...u.keys(), ...l.keys()] : [...l.keys(), ...u.keys()])) {
    // Removed on one side, it stays away unless the other side changed it; the editor's own removal stands.
    if (!u.has(key) && o.has(key)) continue
    const value = merge(b.get(key), o.get(key), u.get(key), l.get(key))
    if (value !== undefined) result.push(value)
  }
  return result
}

/** Elements of one name are told apart by their order, which only works while there are as many of them everywhere. */
function mergeNodes(base: XmlElementNode | undefined, opened: XmlElementNode | undefined, updated: XmlElementNode, live: XmlElementNode): XmlElementNode {
  if (same(live, base)) return updated
  if (opened && same(updated, opened)) return live
  const group = (node?: XmlElementNode) => {
    const groups = new Map<string, XmlElementNode[]>()
    for (const child of node?.children ?? []) groups.set(localXmlName(child.name), [...groups.get(localXmlName(child.name)) ?? [], child])
    return groups
  }
  const [b, o, u, l] = [base, opened, updated, live].map(group)
  const merged = new Map<string, XmlElementNode[]>()
  for (const name of new Set([...u!.keys(), ...l!.keys()])) {
    const ours = u!.get(name) ?? [], theirs = l!.get(name) ?? [], was = o!.get(name) ?? [], first = b!.get(name) ?? []
    merged.set(name, ours.length === theirs.length && [0, ours.length].includes(was.length)
      ? ours.map((child, index) => mergeNodes(first[index], was[index], child, theirs[index]!))
      : [...merge(first, was, ours, theirs) as readonly XmlElementNode[]])
  }
  const children = [...updated.children, ...live.children].flatMap(child => merged.get(localXmlName(child.name))?.splice(0, 1) ?? [])
  // Comments stay where the item has them now.
  const skeleton = live.content ?? updated.content
  const rest = [...children]
  const content: XmlChildContent[] = skeleton?.flatMap((part): XmlChildContent[] => {
    if (part.kind !== 'element') return [part]
    const element = rest.shift()
    return element ? [{ kind: 'element', element }] : []
  }) ?? []
  return {
    name: updated.name,
    attributes: mergeRecords(base?.attributes ?? {}, opened?.attributes ?? {}, updated.attributes, live.attributes) as Readonly<Record<string, string>>,
    children,
    text: merge(base?.text, opened?.text, updated.text, live.text) as string,
    ...(skeleton ? { content: [...content, ...rest.map((element): XmlChildContent => ({ kind: 'element', element }))] } : {})
  }
}

function mergeXml(change: SsisEditorChange<string | undefined>, live: string | undefined, canonical: (xml: string) => string): string | undefined {
  const { base, opened, updated } = change
  if (updated === opened) return live
  if (live === base || !updated || !live) return updated
  try {
    const read = (xml: string | undefined) => xml ? parseXmlElement(canonical(xml)) ?? undefined : undefined
    const ours = read(updated), theirs = read(live)
    return ours && theirs ? canonical(serializeXmlElement(mergeNodes(read(base), read(opened), ours, theirs))) : updated
  } catch {
    return updated
  }
}

const taskData = (kind: SsisExecutableDto['kind']) => (xml: string): string =>
  kind === 'ExecuteSql' ? serializeExecuteSqlConfig(parseExecuteSqlConfigResult(xml).config)
    : kind === 'ScriptTask' ? serializeScriptTaskConfig(parseScriptTaskConfigResult(xml).config, xml)
      : xml
const loopData = (xml: string): string => serializeForEachLoopConfig(parseForEachLoopConfigResult(xml).config)

export function mergeExecutableEdit(live: SsisExecutableDto, change: SsisEditorChange<SsisExecutableDto>): SsisExecutableDto {
  const { base, opened, updated } = change
  const xml = (key: 'objectDataXml' | 'forEachXml', canonical: (xml: string) => string) => {
    const value = mergeXml({ base: base[key], opened: opened[key], updated: updated[key] }, live[key], canonical)
    return key in updated || value !== undefined ? { [key]: value } : {}
  }
  return { ...merge(base, opened, updated, live) as SsisExecutableDto, ...xml('objectDataXml', taskData(live.kind)), ...xml('forEachXml', loopData) }
}

export function mergeConstraintEdit(live: SsisPrecedenceConstraintDto, { base, opened, updated }: SsisEditorChange<SsisPrecedenceConstraintDto>): SsisPrecedenceConstraintDto {
  return merge(base, opened, updated, live) as SsisPrecedenceConstraintDto
}

export function mergeComponentEdit(live: SsisDataFlowComponentDto, change: SsisEditorChange<SsisDataFlowComponentDto>): SsisDataFlowComponentDto {
  // A rename on the canvas gave the inputs, outputs and columns other ids, by which they are matched here.
  const now = (component: SsisDataFlowComponentDto) => withComponentRefId(component, live.refId)
  return merge(now(change.base), now(change.opened), now(change.updated), live) as SsisDataFlowComponentDto
}

export const taskScriptProject = (task: SsisExecutableDto): string => parseScriptTaskConfigResult(task.objectDataXml).config.projectName
const componentProperty = (component: SsisDataFlowComponentDto, name: string) => component.properties?.find(property => property.name.toLowerCase() === name.toLowerCase())
export const componentScriptProject = (component: SsisDataFlowComponentDto): string => componentProperty(component, 'VSTAProjectName')?.value?.trim() ?? ''

/**
 * Linking a shared script writes one thing into the item: a script project without variables, if it had none. Everything else that differs
 * between the item in the file before and after the link was saved by the user meanwhile, and Undo has to take that back.
 */
export function takeLinkedTaskProject(live: SsisExecutableDto, before: SsisExecutableDto, linked: SsisExecutableDto): SsisExecutableDto {
  if (taskScriptProject(before) || taskScriptProject(live) || !taskScriptProject(linked)) return live
  const [mine, was, project] = [live, before, linked].map(task => parseScriptTaskConfigResult(task.objectDataXml).config) as [ScriptTaskConfig, ScriptTaskConfig, ScriptTaskConfig]
  const variables = (key: 'readOnlyVariables' | 'readWriteVariables') => same(mine[key], was[key]) ? [] : mine[key]
  const extra = mine.extraObjectDataChildren ?? project.extraObjectDataChildren
  return {
    ...live,
    objectDataXml: serializeScriptTaskConfig({
      ...project, readOnlyVariables: variables('readOnlyVariables'), readWriteVariables: variables('readWriteVariables'), ...(extra ? { extraObjectDataChildren: extra } : {})
    })
  }
}

const linkedProperties = ['SourceCode', 'BinaryCode', 'VSTAProjectName', 'ScriptLanguage', 'BreakpointCollection', 'UserComponentTypeName', 'ReadOnlyVariables', 'ReadWriteVariables'].map(name => name.toLowerCase())

export function takeLinkedComponentProject(live: SsisDataFlowComponentDto, before: SsisDataFlowComponentDto, linked: SsisDataFlowComponentDto): SsisDataFlowComponentDto {
  if (componentScriptProject(before) || componentScriptProject(live) || !componentScriptProject(linked)) return live
  const written = (linked.properties ?? []).filter(property => linkedProperties.includes(property.name.toLowerCase())).map(property => {
    if (!property.name.toLowerCase().endsWith('variables')) return property
    const mine = componentProperty(live, property.name)
    return mine && !same(mine.value, componentProperty(before, property.name)?.value) ? mine : { ...property, value: '' }
  })
  const names = new Set(written.map(property => property.name.toLowerCase()))
  return { ...live, properties: [...(live.properties ?? []).filter(property => !names.has(property.name.toLowerCase())), ...written] }
}
