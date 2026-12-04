import { kindSpecs } from '../../../shared/explorer/catalog.ts'
import { displayText, insertTextFor, type ObjectRef } from '../../../shared/explorer/refs.ts'
import { isSearchOnlyKind, searchHitLabel, type ObjectSearchHit, type SearchOnlyKind } from '../../../shared/explorer/search.ts'
import type { IconId } from '../../../shared/icons.ts'
import type { SsisDescribeView } from '../../../shared/ssis/catalog.ts'
import type { Platform } from '../../../shared/commands/keybindings'
import { onUnexpectedError } from '../core/errors'
import type { Workbench } from '../core/workbench'
import { selectionContextOf } from '../explorer/ExplorerService'
import type { SearchHitTarget } from '../menus/targets'

export interface HitKindDisplay {
  readonly title: string
  readonly icon: IconId
  readonly subtypeIcons?: Readonly<Record<string, IconId>>
}

const searchOnlyKindSpecs: { readonly [K in SearchOnlyKind]: HitKindDisplay } = {
  agentJobStep: {
    title: 'Job Step',
    icon: 'step-other',
    subtypeIcons: { TSQL: 'step-tsql', PowerShell: 'step-powershell', CmdExec: 'step-cmdexec', SSIS: 'ssis-package', ANALYSISCOMMAND: 'step-analysis', ANALYSISQUERY: 'step-analysis' }
  },
  agentSchedule: { title: 'Schedule', icon: 'agent-schedule' },
  agentCategory: { title: 'Category', icon: 'tag' },
  ssisParameter: { title: 'SSIS Parameter', icon: 'symbol-parameter' },
  ssisEnvironmentVariable: { title: 'Environment Variable', icon: 'symbol-variable' }
}

/** A hit's kind as this build's catalogue has it; a kind it does not know (a newer backend's) shows as a plain object. */
export function hitKindSpec(kind: string): HitKindDisplay {
  if (Object.hasOwn(kindSpecs, kind)) return kindSpecs[kind as keyof typeof kindSpecs]
  if (isSearchOnlyKind(kind)) return searchOnlyKindSpecs[kind]
  return unknownKindSpec
}
const unknownKindSpec: HitKindDisplay = { title: 'Object', icon: 'file' }
/** The icon Object Explorer draws the hit's node with. */
export function hitIcon(hit: Pick<ObjectSearchHit, 'object' | 'subtype'>): IconId {
  const spec = hitKindSpec(hit.object.kind)
  if (!hit.subtype || !spec.subtypeIcons) return spec.icon
  if (Object.hasOwn(spec.subtypeIcons, hit.subtype)) return spec.subtypeIcons[hit.subtype]!
  if (hit.object.kind === 'agentJobStep') {
    const lower = hit.subtype.toLowerCase()
    for (const [key, icon] of Object.entries(spec.subtypeIcons)) if (key.toLowerCase() === lower) return icon
  }
  return spec.icon
}

/** Valid catalog subtype for `kind` (never passes a status marker like `'disabled'` as a catalog subtype). */
export function catalogSubtypeOf(kind: string, subtype: string | undefined): Parameters<Workbench['explorer']['objectNode']>[3] {
  if (!subtype || !Object.hasOwn(kindSpecs, kind)) return undefined
  const allowed = kindSpecs[kind as keyof typeof kindSpecs].subtypes as readonly string[] | undefined
  return allowed?.includes(subtype) ? subtype as Parameters<Workbench['explorer']['objectNode']>[3] : undefined
}

/**
 * A hit's context menu target: the object as a menu node on the search's server, and its selection keys, which its menu's Object
 * Explorer commands (Select Top N Rows, Modify, Script as) read instead of the tree's selection.
 */
export function searchHitTarget(explorer: Pick<Workbench['explorer'], 'objectNode'>, connectionId: string, searchId: string, index: number, hit: ObjectSearchHit, pane: boolean): SearchHitTarget {
  const subtype = catalogSubtypeOf(hit.object.kind, hit.subtype)
  const status = hit.subtype === 'disabled' ? 'disabled' as const : undefined
  const node = explorer.objectNode(connectionId, hit.object as unknown as ObjectRef, hit.label, subtype, status)
  return { kind: 'searchHit', searchId, index, hit, pane, node, state: selectionContextOf(node, { insertable: insertTextFor(node.ref) !== undefined }) }
}

/**
 * Reveal in Object Explorer for a Search Objects hit: Object Explorer shows at once and follows the seek as it expands and pages
 * its way to the object. From the tab (`pane` false) Object Explorer is shown without taking focus, so the arrows go on walking
 * the hits; its own search already shows the tree.
 */
export function revealHit({ commands, objectSearch, explorer }: Pick<Workbench, 'commands' | 'objectSearch' | 'explorer'>, connectionId: string, hit: ObjectSearchHit, pane: boolean): void {
  if (!pane) void commands.execute('window.explorer', { keepFocus: true }, 'toolbar')
  void objectSearch.reveal(explorer, connectionId, hit).then(outcome => { if (!outcome.ok && !outcome.cancelled) commands.reportError(outcome.message) }, onUnexpectedError)
}

/** The SSIS Properties document target for an SSIS hit (the object itself, or the parent package/project/environment for parameters and variables). */
export function ssisDocumentTargetOf(hit: ObjectSearchHit): { readonly view: SsisDescribeView; readonly ref: ObjectRef; readonly label: string; readonly subtype?: string } | undefined {
  const { object } = hit
  if (object.kind === 'ssisFolder' && object.name !== undefined) return { view: 'folder', ref: { kind: 'ssisFolder', name: object.name }, label: object.name }
  if (object.kind === 'ssisProject' && object.ssisFolder !== undefined && object.name !== undefined)
    return { view: 'project', ref: { kind: 'ssisProject', ssisFolder: object.ssisFolder, name: object.name }, label: object.name }
  if (object.kind === 'ssisPackage' && object.ssisFolder !== undefined && object.ssisProject !== undefined && object.name !== undefined)
    return { view: 'package', ref: { kind: 'ssisPackage', ssisFolder: object.ssisFolder, ssisProject: object.ssisProject, name: object.name }, label: object.name, ...hit.subtype ? { subtype: hit.subtype } : {} }
  if (object.kind === 'ssisEnvironment' && object.ssisFolder !== undefined && object.name !== undefined)
    return { view: 'environment', ref: { kind: 'ssisEnvironment', ssisFolder: object.ssisFolder, name: object.name }, label: object.name }
  if (object.kind === 'ssisParameter' && object.ssisFolder !== undefined && object.ssisProject !== undefined) {
    if (object.schema !== undefined)
      return { view: 'package', ref: { kind: 'ssisPackage', ssisFolder: object.ssisFolder, ssisProject: object.ssisProject, name: object.schema }, label: object.schema }
    return { view: 'project', ref: { kind: 'ssisProject', ssisFolder: object.ssisFolder, name: object.ssisProject }, label: object.ssisProject }
  }
  if (object.kind === 'ssisEnvironmentVariable' && object.ssisFolder !== undefined && object.schema !== undefined)
    return { view: 'environment', ref: { kind: 'ssisEnvironment', ssisFolder: object.ssisFolder, name: object.schema }, label: object.schema }
  return undefined
}

type OpenHitWorkbench = Pick<Workbench, 'commands' | 'objectSearch' | 'explorer'>
  & Partial<Pick<Workbench, 'jobDocuments' | 'schedules' | 'alertDocuments' | 'operatorDocuments' | 'proxyDocuments' | 'ssisProperties'>>

/**
 * Primary action when double-clicking or pressing Enter on a Search Objects hit (or accepting in Ctrl+Q Quick Search):
 * SQL Server Agent and SSIS Catalog hits open their dedicated document (Job, Job Steps, Schedules, Alert, Operator, Proxy,
 * or SSIS Properties); database and BigQuery objects reveal in Object Explorer. In Object Explorer's inline search (`pane`),
 * tree objects still reveal in the tree while schedule hits open Schedules directly.
 */
export function openHit(workbench: OpenHitWorkbench, connectionId: string, hit: ObjectSearchHit, pane: boolean): void {
  const { object } = hit
  const report = (error: unknown, fallback: string) => workbench.commands.reportError(error instanceof Error ? error.message : fallback)
  if (object.kind === 'agentSchedule' && object.name !== undefined && workbench.schedules) {
    try { workbench.schedules.open(connectionId, false, object.name) } catch (error) { report(error, 'Schedules could not be opened.') }
    return
  }
  if (!pane) {
    if (object.kind === 'agentJob' && object.name !== undefined && workbench.jobDocuments) {
      try { workbench.jobDocuments.openJob(connectionId, object.name) } catch (error) { report(error, 'The job could not be opened.') }
      return
    }
    if (object.kind === 'agentJobStep' && object.schema !== undefined && object.name !== undefined && workbench.jobDocuments) {
      try { workbench.jobDocuments.openJob(connectionId, object.schema, 'steps', object.name) } catch (error) { report(error, 'The job could not be opened.') }
      return
    }
    if (object.kind === 'agentAlert' && object.name !== undefined && workbench.alertDocuments) {
      try { workbench.alertDocuments.open(connectionId, { kind: 'agentAlert', name: object.name }) } catch (error) { report(error, 'The alert could not be opened.') }
      return
    }
    if (object.kind === 'agentOperator' && object.name !== undefined && workbench.operatorDocuments) {
      try { workbench.operatorDocuments.open(connectionId, { kind: 'agentOperator', name: object.name }) } catch (error) { report(error, 'The operator could not be opened.') }
      return
    }
    if (object.kind === 'agentProxy' && object.name !== undefined && workbench.proxyDocuments) {
      try { workbench.proxyDocuments.openProxy(connectionId, object.name) } catch (error) { report(error, 'The proxy could not be opened.') }
      return
    }
    const ssisTarget = ssisDocumentTargetOf(hit)
    if (ssisTarget && workbench.ssisProperties) {
      try {
        const node = workbench.explorer.objectNode(connectionId, ssisTarget.ref, ssisTarget.label, ssisTarget.subtype as Parameters<Workbench['explorer']['objectNode']>[3])
        workbench.ssisProperties.open({ ...node, id: 0 })
      } catch (error) { report(error, 'SSIS properties could not be opened.') }
      return
    }
  }
  revealHit(workbench, connectionId, hit, pane)
}

/** Row tooltip describing the double-click / Enter action for a hit. */
export function hitOpenTitle(hit: ObjectSearchHit, pane: boolean): string {
  const label = displayText(searchHitLabel(hit).text)
  const { kind } = hit.object
  if (kind === 'agentSchedule') return `Open in Schedules: ${label}`
  if (!pane) {
    if (kind === 'agentJob') return `Open Job: ${label}`
    if (kind === 'agentJobStep') return `Open Step in Job: ${label}`
    if (kind === 'agentAlert') return `Open Alert: ${label}`
    if (kind === 'agentOperator') return `Open Operator: ${label}`
    if (kind === 'agentProxy') return `Open Proxy: ${label}`
    if (kind.startsWith('ssis')) return `Open Properties: ${label}`
  }
  return `Reveal in Object Explorer: ${label}`
}

/** The clipboard's Copy key on `platform`: ⌘C on macOS, where Ctrl+C is not Copy, and Ctrl+C elsewhere. A layout without
 * Latin letters (Cyrillic, Greek) names the key by its position, as KeybindingService reads a chord. */
export function isCopyKey(event: { readonly key: string; readonly code?: string; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly altKey: boolean; readonly shiftKey: boolean }, platform: Platform): boolean {
  const mac = platform === 'darwin'
  const c = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === 'c' : event.code === 'KeyC'
  return c && !event.altKey && !event.shiftKey && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
}
