import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { Workbench } from '../core/workbench'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument } from '../documents'
import { triggerEditorAction } from '../editor/actions'
import { definitionMessages } from '../languages/definition'
import { googleSqlLanguageId } from '../languages/googlesql'
import { registerPeekCardEscape, type DefinitionMode } from '../languages/EditorPeekService'
import { registerSuggestEnter } from '../languages/suggest-enter'

/** SQL Server's language, and BigQuery's, whose names resolve through the Search Objects index (EditorPeekService). */
const definitionLanguages: ReadonlySet<string> = new Set(['sql', googleSqlLanguageId])

type LanguageWorkbench = Pick<Workbench, 'commands' | 'documents' | 'connections'> & {
  readonly sqlLanguage: Pick<Workbench['sqlLanguage'], 'refreshCache'>
  readonly indexCompletion?: Pick<Workbench['indexCompletion'], 'refreshCache'>
  readonly monaco?: { readonly editor: Pick<typeof Monaco.editor, 'getEditors'> & Partial<Pick<typeof Monaco.editor, 'registerCommand' | 'addKeybindingRules'>> }
  readonly editorPeek?: Pick<Workbench['editorPeek'], 'run' | 'closeCard'>
}

/**
 * Refresh metadata for the chosen query while keeping its execution session and unsaved SQL; Go To Definition (F12), Peek
 * Definition (Alt+F12) and Open Definition in Peek Tab for the SQL editor that has focus: a query tab's, or Peek's read-only
 * one (`EditorPeekService` has the rules). Escape in a query editor closes Peek's card, or drops its own Alt+F12 lookup.
 */
export function languagesContribution({ commands, documents, connections, sqlLanguage, indexCompletion, monaco, editorPeek }: LanguageWorkbench): Disposable {
  const target = (id?: string) => documents.get(id ?? documents.getSnapshot().activeId)
  const refresh = commands.register('edit.refreshIntelliSense', {
    when: args => {
      const document = target(args?.tabId)
      if (!document || !isQueryDocument(document)) return false
      if (document.multiMode) {
        const model = documents.activeModel?.(document.id) ?? documents.getModel(document.id)
        const langContext = model && documents.languageContext?.(model, id => connections.isLive(id))
        if (!langContext?.connectionId || langContext.suspended || !connections.isLive(langContext.connectionId)) return false
        return langContext.provider === 'sqlserver' || (langContext.provider === 'bigquery' && !!indexCompletion)
      }
      return !!document.connectionId && connections.isLive(document.connectionId)
    },
    unavailable: args => {
      const document = target(args?.tabId)
      if (document && isQueryDocument(document)) {
        const model = documents.activeModel?.(document.id) ?? documents.getModel(document.id)
        if (model && documents.languageContext?.(model, id => connections.isLive(id))?.suspended) {
          return 'Switch to Split view for per-dialect IntelliSense and syntax checking.'
        }
      }
      return 'Connect this query before refreshing its IntelliSense cache.'
    },
    run: async args => {
      const document = target(args?.tabId)
      if (!document) return
      if (document.multiMode) {
        const model = documents.activeModel?.(document.id) ?? documents.getModel(document.id)
        const langContext = model && documents.languageContext?.(model, id => connections.isLive(id))
        if (langContext?.provider === 'bigquery') {
          if (indexCompletion) await indexCompletion.refreshCache(document.id)
          return
        }
        await sqlLanguage.refreshCache(document.id)
        return
      }
      if (documentProvider(document) === 'bigquery') {
        if (indexCompletion) await indexCompletion.refreshCache(document.id)
        return
      }
      await sqlLanguage.refreshCache(document.id)
    }
  })
  const next = commands.register('edit.nextSqlIssue', { run: () => triggerEditorAction(documents, 'editor.action.marker.next') })
  const previous = commands.register('edit.previousSqlIssue', { run: () => triggerEditorAction(documents, 'editor.action.marker.prev') })
  // The editor with focus (its text, or its find widget), whichever window and view it is in: Monaco tracks every instance.
  // The editor's menu needs nothing more: MenuService runs a chosen command once focus is back where the menu took it from.
  const focused = () => {
    const editor = monaco?.editor.getEditors?.().find(editor => editor.hasWidgetFocus())
    const model = editor?.getModel(), position = editor?.getPosition()
    if (!editor || !model || !position || !definitionLanguages.has(model.getLanguageId())) return undefined
    // A GoogleSQL name resolves on its query tab's connection (including the secondary pane of a Cross-Engine Split tab);
    // BigQuery Properties' read-only Definition editor has none.
    if (model.getLanguageId() === googleSqlLanguageId && !documents.getSnapshot().documents.some(document =>
      documents.ownsModel ? documents.ownsModel(document.id, model) : documents.getModel(document.id) === model
    )) return undefined
    return { editor, model, position }
  }
  const definition = (mode: DefinitionMode) => async () => { const place = focused(); if (place && editorPeek) await editorPeek.run(mode, place) }
  const registrations = [
    commands.register('edit.goToDefinition', { when: () => !!focused(), unavailable: () => definitionMessages.unavailable, run: definition('script') }),
    commands.register('edit.peekDefinition', { when: () => !!focused(), unavailable: () => definitionMessages.unavailable, run: definition('card') }),
    commands.register('edit.openPeekTab', { when: () => !!focused(), unavailable: () => definitionMessages.unavailable, run: definition('tab') })
  ]
  const editorApi = monaco?.editor
  if (editorPeek && editorApi?.registerCommand && editorApi.addKeybindingRules) {
    registrations.push(registerPeekCardEscape({ editor: { registerCommand: editorApi.registerCommand, addKeybindingRules: editorApi.addKeybindingRules, getEditors: editorApi.getEditors } }, editorPeek))
  }
  if (editorApi?.registerCommand && editorApi.addKeybindingRules) {
    registrations.push(registerSuggestEnter({ editor: { registerCommand: editorApi.registerCommand, addKeybindingRules: editorApi.addKeybindingRules, getEditors: editorApi.getEditors } }))
  }
  return { dispose: () => { refresh.dispose(); next.dispose(); previous.dispose(); for (const registration of registrations) registration.dispose() } }
}
