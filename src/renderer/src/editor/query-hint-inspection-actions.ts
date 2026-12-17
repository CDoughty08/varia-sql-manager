import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { ProviderId } from '../../../shared/providers'
import type { Workbench } from '../core/workbench'
import { definitionNode, indexObjectNode } from '../languages/definition'
import type { InspectionAction } from './query-hint-inspection'
import { short } from './query-hint-projections'

type Span = { start: number, end: number }
type WindowServices = Pick<Workbench, 'quickInput' | 'editorPeek' | 'sqlLanguage'>
interface InspectionTarget {
  editor: editor.IStandaloneCodeEditor
  model: editor.ITextModel
  provider: ProviderId
  current(): boolean
  picker(session?: number): void
}

function inspectColumn(column: Extract<InspectionAction, { kind: 'schema' }>['columns'][number], types: boolean, inferred: boolean) {
  const name = column.name && 'value' in column.name ? column.name.value : 'Unnamed column'
  const label = `${column.ordinal}. ${short(name, 480)}`
  const type = column.type
  if (!types || !type || !('value' in type) || !inferred && type.evidence === 'inferred') return label
  const { base, capacity, precision, scale } = type.value
  const facets = capacity ? [capacity.size] : [precision, scale].filter(n => n !== undefined)
  const suffix = facets.length ? `(${facets.join(', ')})` : ''
  return `${short(label, 240)} · ${short(base, 220)}${suffix}`
}

/** Use the hot catalog's exact identity. Looking the text up again could bind to a different
 * schema or temporary object, particularly after a USE or with a session default dataset. */
function peekNode(action: Extract<InspectionAction, { kind: 'peek' }>, target: InspectionTarget, connectionId: string) {
  const { object, span } = action.source
  if (!object) return
  const { kind, path: [database, schema, name] } = object
  if (target.provider === 'bigquery') {
    const bq = kind === 'table' ? 'bqTable' : kind === 'view' ? 'bqView' : kind === 'routine' ? 'bqRoutine' : undefined
    if (bq) return indexObjectNode({ connectionId, kind: bq, project: database, dataset: schema, name })
  } else if (target.provider === 'sqlserver' && kind !== 'routine') {
    const position = (offset: number) => {
      const { lineNumber, column } = target.model.getPositionAt(offset)
      return { line: lineNumber - 1, character: column - 1 }
    }
    return definitionNode({ connectionId, definition: { database, schema, name, kind,
      range: { start: position(span.start), end: position(span.end) } } })
  }
}

export async function activateInspection(
  action: InspectionAction, target: InspectionTarget, { quickInput, sqlLanguage, editorPeek }: WindowServices
) {
  const { editor, model, current } = target
  if (!current()) return
  if (action.kind === 'peek') {
    const context = sqlLanguage.hintBinding(model)?.context
    if (!context?.connectionId || context.providerId !== target.provider) return
    const node = peekNode(action, target, context.connectionId)
    if (!node || !current()) return
    const position = model.getPositionAt(action.source.span.start)
    // Inspect Query Hints and the statement row may name a source outside the viewport.
    editor.revealPositionInCenterIfOutsideViewport(position)
    if (!current()) return
    await editorPeek.run('card', { editor, model, position }, 'keyboard', current, node)
    return
  }
  const location = ({ start }: Span) => {
    const { lineNumber, column } = model.getPositionAt(start)
    return `Line ${lineNumber}, column ${column}`
  }
  const title = `${action.kind === 'schema' ? 'Schema' : 'References'} · ${short(action.name, 128)}`
  const items = action.kind === 'schema'
    ? action.columns.map(col => ({ id: String(col.id), label: inspectColumn(col, action.types, action.inferred),
      description: location(col.span), span: col.span }))
    : action.sources.map(site => ({ id: String(site.id), label: `${site.usage === 'write' ? 'Write' : 'Read'} · ${location(site.span)}`,
      description: short(action.name, 192), span: site.span }))
  if (!items.length || !current()) return
  quickInput.show({
    purpose: 'queryHints', ariaLabel: title, title, placeholder: 'Filter by name or position',
    noun: action.kind === 'schema' ? 'columns' : 'references', matchOnDescription: true, sort: 'none', items,
    onDidAccept: ({ span }) => {
      if (!current()) return
      const start = model.getPositionAt(span.start), end = model.getPositionAt(span.end)
      const range = { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }
      editor.focus()
      if (!current()) return
      editor.setSelection(range)
      if (editor.getModel() === model) editor.revealRangeInCenterIfOutsideViewport(range)
    },
    onDidHide: () => target.picker()
  })
  target.picker(quickInput.getSnapshot().session)
}
