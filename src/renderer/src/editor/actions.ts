import type { editor } from 'monaco-editor'
import { focusQueryPrompt, focusWindowOf, waitingQueryOf } from '../core/focus'
import type { DocumentService } from '../services/documents'

/**
 * The query editor, focused, for a command to act on, or undefined when no editor or document is bound. Menus restore
 * focus before running a command, so focusing again is cheap, and it puts the caret back for a palette run. An editor
 * that waits behind its query's own prompt (safety, Run Mode or cost) is left alone until the prompt is answered: the command goes to the prompt.
 */
export function focusedEditor(documents: Pick<DocumentService, 'boundEditor'>): editor.IStandaloneCodeEditor | undefined {
  const target = documents.boundEditor
  if (!target?.getModel() || promptHolds(target)) return undefined
  focusWindowOf(target.getContainerDomNode?.())
  target.focus()
  return target
}

/** Whether `target` waits behind its query's own prompt; if so, the prompt takes focus in its place. */
export function promptHolds(target: { getContainerDomNode?(): HTMLElement } | null | undefined): boolean {
  const waiting = waitingQueryOf(target?.getContainerDomNode?.())
  if (waiting) focusQueryPrompt(waiting)
  return !!waiting
}

/** Runs a Monaco action in the query editor, as its key would. */
export function triggerEditorAction(documents: Pick<DocumentService, 'boundEditor'>, action: string): void {
  focusedEditor(documents)?.trigger('menu', action, null)
}
