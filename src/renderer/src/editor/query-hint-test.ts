import { makeHintSettings, hintPrefix } from '../../../shared/settings/query-hints'
import { valueSchema } from '../../../shared/settings/schema'
import type { Workbench } from '../core/workbench'
import type { QueryHintAppearance, QueryHintLabel } from './query-hint-layout'
import { renderQueryHints, type QueryHintView } from './query-hint-renderer'

// Smoke supplies labels and positions. No SQL, provider, command, or fixture is registered with the workbench.
export function queryHintTestHook(workbench: Workbench) {
  const { monaco, documents, connections, panes, workspace, editorGroups, quickInput, editorPeek } = workbench
  const { rows } = makeHintSettings(['outputType', 'viewResults'])
  const controls = rows.filter(row => !row.id && row.def.page === `${hintPrefix}.appearance`).map(row => row.def)
  const appearance = (options: Partial<QueryHintAppearance>) => Object.fromEntries(controls.map(def => {
    const key = def.key.slice(def.key.lastIndexOf('.') + 1) as keyof QueryHintAppearance
    const parsed = valueSchema(def).safeParse(options[key])
    return [key, parsed.success ? parsed.data : key === 'align' ? true : def.default]
  })) as Omit<QueryHintAppearance, 'overrides'>
  let active: { id: string, view: QueryHintView } | undefined
  const dispose = () => { active?.view.dispose(); active = undefined }
  return {
    dispose,
    inspect: () => active?.view.inspect() ?? false,
    mount(items: readonly QueryHintLabel[], options: Partial<QueryHintAppearance> = {}, id = documents.getSnapshot().activeId) {
      dispose()
      const editor = documents.editorOf(id), model = editor?.getModel()
      const context = model && documents.languageContext(model)
      if (!editor || !model || !context || context.suspended) return false
      const page = editor.getContainerDomNode().ownerDocument
      const group = editorGroups.groupOf(id)
      const target = documents.get(id)?.targetId
      const connection = () => context.connectionId ? connections.get(context.connectionId) : undefined
      const binding = () => {
        const handle = connection()
        return handle && connections.isLive(handle.id) ? connections.bindingRevision(handle) : undefined
      }
      const revision = binding()
      const suspension = workbench.queryHints.suspendFixture(model)
      const view = renderQueryHints(monaco, editor, quickInput, {
        current() {
          const shown = editorGroups.groupOf(id), now = documents.languageContext(model)
          return shown?.id === group?.id && shown?.active === id && !shown.hidden
            && (page !== document || (panes.getSnapshot().editor && !workspace.sqlHidden.hidden()))
            && documents.editorOf(id) === editor && documents.get(id)?.targetId === target && binding() === revision
            && now?.documentId === context.documentId && !now.suspended && now.provider === context.provider
            && now.connectionId === context.connectionId && now.database === context.database
        },
        subscribe(listener) {
          const stops = [documents, connections, panes, workspace, editorGroups].map(service => service.subscribe(listener))
          return () => {
            for (const stop of stops) stop()
            active = undefined
            suspension.dispose()
          }
        },
        cancelHover: () => editorPeek.cancelHover()
      }, items, appearance(options))
      if (!view) { suspension.dispose(); return false }
      active = { id, view }
      return true
    },
    snapshot(id = documents.getSnapshot().activeId) {
      const editor = documents.editorOf(id), model = editor?.getModel()
      if (!editor || !model) return null
      return {
        text: model.getValue(), version: model.getVersionId(), selections: editor.getSelections(),
        scrollTop: editor.getScrollTop(), scrollLeft: editor.getScrollLeft(),
        hoverDelay: editor.getOption(monaco.editor.EditorOption.hover).delay,
        inlayHints: !!editor.getContribution('editor.contrib.InlayHints'), codeLens: !!editor.getContribution('css.editor.codeLens'),
        rendered: active?.id === id ? active.view.rendered : 0
      }
    }
  }
}
