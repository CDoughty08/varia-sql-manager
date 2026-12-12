import type { RendererRole } from '../../../shared/commands/catalog'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { anyPopoutWindowName, dialogWindowKind } from '../../../shared/popouts'
import { isElement, pendingFocusedWindow } from '../core/focus'
import { mainDocument, windows } from '../core/windows'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { inputOf, type InputTarget } from '../menus/targets'
import { getSsisCanvasController } from '../ssis-studio/canvas/canvas-registry'
import { focusedOutput } from './output-target'

const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
/** In a text field's menu, what the field allows (as Windows edit controls: nothing to copy from a password field); elsewhere, always. */
const field = (allowed: (input: InputTarget) => boolean) => (args?: CommandArgs) => { const input = inputOf(args); return !input || allowed(input) }

/**
 * Edit › Cut, Copy, Paste, Delete, and Select All from custom menus. They run after focus is back where the menu was
 * opened, so Electron's roles act on that element: Chromium sends cut, copy, and paste to the query editor's
 * EditContext like any field, and copy to the results grid, which copies its cells. Delete and Select All have no such
 * path into the editor, so they run its own commands; Select All in Query Output selects only that view.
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
    const inTextControl = isElement(activeElement)
      && (activeElement.matches('input, textarea') || activeElement.isContentEditable)
      && !activeElement.closest('.monaco-editor')
    if (inTextControl) {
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
    // Never fall through to Chromium's page-wide Delete/Select All on SSIS Studio window chrome (Main or SSIS popout).
    const main = mainDocument()
    const surfaceWorkspace = activeDoc?.defaultView
      ? (activeDoc === main ? workspace?.active : windows.workspaceOf(activeDoc.defaultView))
      : workspace?.active
    if (surfaceWorkspace && surfaceWorkspace !== 'sql') return
    await role(fallback)(args)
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
