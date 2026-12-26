import type { RendererRole } from '../../../shared/commands/catalog'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { anyPopoutWindowName, dialogWindowKind } from '../../../shared/popouts'
import { isElement, pendingFocusedWindow } from '../core/focus'
import { focusOnChrome } from '../core/keep-focus'
import { modalOpen } from '../core/modal'
import { mainDocument, windows } from '../core/windows'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { promptHolds } from '../editor/actions'
import { inputOf, isEditableText, selectsOwnText, type InputTarget } from '../menus/targets'
import { getSsisCanvasController } from '../ssis-studio/canvas/canvas-registry'
import { focusedOutput } from './output-target'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
/** In a text field's menu, what the field allows (as Windows edit controls: nothing to copy from a password field); elsewhere, always. */
const field = (allowed: (input: InputTarget) => boolean) => (args?: CommandArgs) => { const input = inputOf(args); return !input || allowed(input) }

const selectable = (element: Element): boolean => getComputedStyle(element).userSelect === 'text'

/**
 * The read-only text the keyboard is in (release notes, a message, a definition): all of the selectable text around the
 * focused element, or the focused pane that holds some. None in a list, a tree or a grid, nor in a pane that also has
 * fields or an editor, whose placeholders and line numbers the selection would run over.
 */
export function readOnlyText(focused: Element): Element | undefined {
  if (focused.closest('.monaco-editor, [role="tree"], [role="treegrid"], [role="grid"], [role="listbox"]')) return undefined
  let text: Element | undefined
  for (let element: Element | null = focused; element && (!text || selectable(element)); element = element.parentElement) if (selectable(element)) text = element
  if (!text && [...focused.querySelectorAll('*')].some(selectable)) text = focused
  return text?.querySelector('input, textarea, [contenteditable="true"], .monaco-editor') ? undefined : text
}

/**
 * Edit › Cut, Copy, Paste, Delete, and Select All from custom menus. They run after focus is back where the menu was
 * opened, so Electron's roles act on that element: Chromium sends cut, copy, and paste to the query editor's
 * EditContext like any field, and copy to the results grid, which copies its cells. Delete and Select All have no such
 * path into the editor, so they run its own commands; Select All in Query Output selects only that view, in a pane of
 * read-only text that text, and with the focus on nothing or on a bar around the query, the active query.
 */
export function editContribution(
  { commands, documents, menuTargets, monaco, workspace }: Pick<Workbench, 'commands' | 'documents' | 'menuTargets'> & {
    readonly monaco?: Pick<Workbench['monaco'], 'editor'>
    readonly workspace?: Pick<Workbench['workspace'], 'active'>
  },
  api: Pick<VariaApi, 'runRole'>
): Disposable {
  const editorForArgs = (args?: CommandArgs) => {
    if (args?.target?.kind !== 'editor') return undefined
    return documents.editorOf?.(args.target.tabId) ?? documents.boundEditor
  }
  const targetWindowOf = (args?: CommandArgs): string | undefined => {
    const input = inputOf(args)
    const view = input?.element.ownerDocument?.defaultView
      ?? editorForArgs(args)?.getContainerDomNode?.()?.ownerDocument?.defaultView
      ?? pendingFocusedWindow()
      ?? windows.active()
    if (!view) return undefined
    if (typeof window !== 'undefined' && view === window) return 'main'
    return typeof view.name === 'string' && (anyPopoutWindowName(view.name) || !!dialogWindowKind(view.name)) ? view.name : undefined
  }
  const selectActiveQuery = (doc: Document) => {
    const editor = modalOpen() ? undefined : documents.editorOf(documents.getSnapshot().activeId)
    const container = editor?.getContainerDomNode()
    if (!editor || container?.ownerDocument !== doc || !container.checkVisibility() || promptHolds(editor)) return
    editor.focus()
    editor.trigger('menu', 'editor.action.selectAll', null)
  }
  const role = (name: RendererRole) => async (args?: CommandArgs) => {
    const targetWindow = targetWindowOf(args)
    unwrap(await (targetWindow ? api.runRole(name, undefined, targetWindow) : api.runRole(name)))
  }
  const inEditor = (action: string, fallback: RendererRole) => async (args?: CommandArgs) => {
    if (inputOf(args)) { await role(fallback)(args); return }
    const targeted = editorForArgs(args)
    if (targeted) { targeted.focus(); targeted.trigger('menu', action, null); return }
    const activeDoc = pendingFocusedWindow()?.document ?? windows.activeDocument()
    const activeElement = activeDoc?.activeElement ?? null
    const candidates = [...(documents.activeEditors?.() ?? []), ...(documents.boundEditor ? [documents.boundEditor] : [])]
    const ownsTextInput = (instance: { hasTextFocus(): boolean; getContainerDomNode?(): HTMLElement }) => {
      const container = instance.getContainerDomNode?.()
      if (activeDoc && container?.ownerDocument && container.ownerDocument !== activeDoc) return false
      if (instance.hasTextFocus()) return true
      // When Main's menubar opened over a popout editor, OS blur cleared Monaco's FocusTracker while activeElement stayed on its edit input.
      return !!container && !!activeElement && container.contains(activeElement)
        && typeof (activeElement as Element).matches === 'function'
        && (activeElement as Element).matches('.native-edit-context, .inputarea')
    }
    const editor = candidates.find(ownsTextInput)
    if (editor) {
      if (!editor.hasTextFocus()) editor.focus()
      editor.trigger('menu', action, null)
      return
    }
    const otherMonaco = monaco?.editor?.getEditors?.().find(instance => {
      const container = instance.getDomNode?.() ?? instance.getContainerDomNode?.()
      if (activeDoc && container?.ownerDocument && container.ownerDocument !== activeDoc) return false
      if (instance.hasTextFocus?.()) return true
      return !!container && !!activeElement && container.contains(activeElement)
        && typeof (activeElement as Element).matches === 'function'
        && (activeElement as Element).matches('.native-edit-context, .inputarea')
    })
    if (otherMonaco) {
      if (!otherMonaco.hasTextFocus?.()) otherMonaco.focus()
      otherMonaco.trigger('menu', action, null)
      return
    }
    if (isElement(activeElement) && isEditableText(activeElement) && !activeElement.closest('.monaco-editor')) {
      await role(fallback)(args)
      return
    }
    if (isElement(activeElement) && activeElement.closest('[data-ssis-canvas="true"], [data-ssis-designer="canvas"]')) {
      const ssisCanvas = getSsisCanvasController()
      if (ssisCanvas) {
        if (fallback === 'delete') ssisCanvas.deleteSelection()
        else if (fallback === 'selectAll') ssisCanvas.selectAll()
        return
      }
    }
    const text = fallback === 'selectAll' && isElement(activeElement) && !focusOnChrome(activeElement) ? readOnlyText(activeElement) : undefined
    if (text) { text.ownerDocument.getSelection()?.selectAllChildren(text); return }
    // Never fall through to Chromium's page-wide Delete/Select All: it would highlight labels across the window.
    const main = mainDocument()
    const surfaceWorkspace = activeDoc?.defaultView
      ? (activeDoc === main ? workspace?.active : windows.workspaceOf(activeDoc.defaultView))
      : workspace?.active
    if (surfaceWorkspace && surfaceWorkspace !== 'sql') return
    if (!activeDoc || selectsOwnText(activeElement)) { await role(fallback)(args); return }
    if (fallback === 'selectAll' && focusOnChrome(activeElement)) selectActiveQuery(activeDoc)
  }
  const registrations = [
    commands.register('edit.cut', { when: field(input => !input.readOnly && !input.secret && input.hasSelection), run: role('cut') }),
    commands.register('edit.copy', { when: field(input => !input.secret && input.hasSelection), run: role('copy') }),
    commands.register('edit.paste', { when: field(input => !input.readOnly), run: role('paste') }),
    commands.register('edit.delete', { when: field(input => !input.readOnly && input.hasSelection), run: inEditor('deleteRight', 'delete') }),
    commands.register('edit.selectAll', {
      when: field(input => !input.empty),
      run: async args => {
        const output = inputOf(args) ? undefined : focusedOutput(menuTargets)
        if (output) await commands.run('output.selectAll', { target: output })
        else await inEditor('editor.action.selectAll', 'selectAll')(args)
      }
    })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
