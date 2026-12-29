import { createContext } from 'react'
import type { DockviewApi } from 'dockview-react'
import { windowGroupId } from '../../../shared/editor-groups'
import { focusQueryPrompt, focusWindowOf } from '../core/focus'
import type { Disposable } from '../core/types'
import { isQueryDocument } from '../documents'
import type { Workbench } from '../core/workbench'
import { createQueryEditor, type QueryEditorInstance } from '../editor/create-editor'
import type { EditorStatusService } from '../services/editor-status'
import { bindServerDrop } from './ServerDropLayer'
import type { TabPaneRuntimeInfo } from './tab-document-host'

/** One editor group's Monaco editor and the element it lives in, which moves into the text document the group shows. */
interface GroupEditor {
  readonly element: HTMLDivElement
  readonly editor: QueryEditorInstance
  shows: string
  dispose(): void
}

interface SqlPaneState {
  readonly key: string
  readonly windowId?: string
  readonly api: DockviewApi
  readonly root: HTMLElement
  readonly parking: HTMLDivElement
  readonly editors: Map<string, GroupEditor>
  readonly localStatus?: EditorStatusService
  localStatusBinding?: { editor: QueryEditorInstance['instance']; binding: { dispose(): void } }
}

export interface Area {
  /** Shows document `id` in group `group`'s editor, in `slot`. */
  mount(group: string, slot: HTMLElement, id: string): void
  /** `slot` no longer shows group `group`'s editor (its document is hidden, or moved). */
  unmount(group: string, slot: HTMLElement): void
  /** Rebinds the status bar's caret tracker after a secondary editor binds, unbinds, or takes focus. */
  syncStatus(): void
}

export const AreaContext = createContext<Area | null>(null)

const paneKey = (windowId: string | undefined) => windowId || 'main'
const statusEditor = (editor: QueryEditorInstance['instance'] | undefined) =>
  editor?.getContainerDomNode?.()?.closest('.editor-container[hidden]') ? undefined : editor

/**
 * Owns SQL Workbench's per-group Monaco `QueryEditorInstance` pool across Main Window and OS query popouts,
 * caret status bar tracking, SQL-specific `.plan-canvas` focus routing, and Object Explorer server drop bindings.
 */
export class SqlEditorHost {
  private readonly panes = new Map<string, SqlPaneState>()
  private globalStatus?: { editor: QueryEditorInstance['instance']; binding: { dispose(): void } }
  private textFocusSub?: Disposable
  private disposed = false

  constructor(
    private readonly workbench: Workbench,
    private readonly isFocusInArea: (windowId: string | undefined) => boolean
  ) {}

  attach(): void {
    this.disposed = false
    if (!this.textFocusSub) {
      this.textFocusSub = this.workbench.documents.useTextFocus(id => this.focusText(id))
    }
  }

  onPaneMounted(info: TabPaneRuntimeInfo): Disposable {
    this.attach()
    this.onPaneUnmounted(info.windowId)
    const state: SqlPaneState = {
      key: info.key,
      windowId: info.windowId,
      api: info.api,
      root: info.root,
      parking: info.root.ownerDocument.createElement('div'),
      editors: new Map(),
      localStatus: info.localStatus
    }
    this.panes.set(info.key, state)
    const serverDrop = bindServerDrop(info.root, this.workbench.serverDrop, {
      insertHeld: event => this.workbench.gestures.matches('explorer.dropServerName', event),
      addHeld: event => this.workbench.gestures.matches('explorer.dropServersAdd', event),
      activateGroupOf: element => info.api.groups.find(group => group.element.contains(element))?.api.setActive(),
      openInGroupOf: (element, run) => {
        const group = info.api.groups.find(item => item.element.contains(element))
        if (!group) { run(); return }
        group.api.setActive()
        this.workbench.editorGroups.withTargetGroup(windowGroupId(info.windowId, group.id), run)
        focusWindowOf(info.root)
      },
      reportError: error => this.workbench.commands.reportError(error instanceof Error ? error.message : 'The query could not move to that server.')
    }, info.key)
    return serverDrop
  }

  onPaneUnmounted(windowId: string | undefined): void {
    const key = paneKey(windowId)
    const state = this.panes.get(key)
    if (!state) return
    this.panes.delete(key)
    state.localStatusBinding?.binding.dispose()
    state.localStatusBinding = undefined
    for (const editor of state.editors.values()) {
      if (this.globalStatus?.editor === editor.editor.instance) {
        this.globalStatus.binding.dispose()
        this.globalStatus = undefined
      }
      editor.dispose()
    }
    state.editors.clear()
  }

  onGroupRemoved(windowId: string | undefined, group: string): void {
    const state = this.panes.get(paneKey(windowId))
    if (state) this.dropEditor(state, group)
  }

  prunePane(windowId: string | undefined, api: DockviewApi): void {
    const state = this.panes.get(paneKey(windowId))
    if (!state) return
    for (const group of [...state.editors.keys()]) {
      if (!api.groups.some(item => item.id === group)) this.dropEditor(state, group)
    }
  }

  /** Each window's Ln and Col follow the editor that window shows: the main one's does not follow a query window's. */
  followStatus(): void {
    const { documents } = this.workbench, { activeId } = documents.getSnapshot()
    const elsewhere = !!activeId && [...this.panes.values()].some(pane => !!pane.windowId && !!pane.api.getPanel(activeId))
    const globalEditor = statusEditor(elsewhere ? documents.editorOf(this.panes.get(paneKey(undefined))?.api.activePanel?.id ?? '') : documents.boundEditor)
    if (this.globalStatus?.editor !== globalEditor) {
      this.globalStatus?.binding.dispose()
      this.globalStatus = globalEditor ? { editor: globalEditor, binding: this.workbench.editorStatus.bindEditor(globalEditor) } : undefined
    }
    for (const pane of this.panes.values()) {
      if (!pane.localStatus) continue
      const activeId = pane.api.activePanel?.id ?? ''
      const localEditor = activeId ? statusEditor(documents.editorOf(activeId)) : undefined
      if (pane.localStatusBinding?.editor === localEditor) continue
      pane.localStatusBinding?.binding.dispose()
      pane.localStatusBinding = localEditor ? { editor: localEditor, binding: pane.localStatus.bindEditor(localEditor) } : undefined
    }
  }

  mount(windowId: string | undefined, group: string, slot: HTMLElement, id: string): void {
    const pane = this.panes.get(paneKey(windowId))
    if (this.disposed || !pane) return
    let editor = pane.editors.get(group)
    if (!editor) {
      const element = slot.ownerDocument.createElement('div')
      element.className = 'editor-host'
      slot.append(element)
      const created = createQueryEditor(this.workbench, element)
      const activate = () => {
        const shows = pane.editors.get(group)?.shows
        if (!shows) return
        this.workbench.documents.setActivePane(shows, 'primary')
        if (!pane.api.getPanel(shows)?.api.isActive) pane.api.getPanel(shows)?.api.setActive()
        if (this.workbench.documents.getSnapshot().activeId !== shows) this.workbench.documents.activate(shows)
        this.followStatus()
      }
      const focus = created.instance.onDidFocusEditorWidget(activate)
      element.addEventListener('focusin', activate)
      editor = {
        element,
        editor: created,
        shows: '',
        dispose: () => {
          focus.dispose()
          element.removeEventListener('focusin', activate)
          this.workbench.documents.releaseEditor(created.instance)
          created.dispose()
          element.remove()
        }
      }
      pane.editors.set(group, editor)
    }
    for (const [other, value] of pane.editors) if (other !== group && value.element.parentElement === slot) this.dropEditor(pane, other)
    const doc = pane.root.ownerDocument
    const active = doc.activeElement
    const keep = editor.editor.contains(active) || ((!active || active === doc.body) && this.isFocusInArea(windowId) && doc.hasFocus())
    const moved = editor.element.parentElement !== slot
    if (moved) slot.append(editor.element)
    editor.editor.setVisible(true)
    // Measured on every mount, moved or not: a panel mounts once before its chrome is rendered back and again after
    // (docs/architecture.md, "A shown tab's editor finds its slot at its final size"). Drawn in the next frame: drawing here too would add to the task that shows the tab.
    editor.editor.instance.layout?.(undefined, true)
    editor.shows = id
    this.workbench.documents.showIn(editor.editor.instance, id)
    if (keep && this.workbench.documents.getSnapshot().activeId === id && !editor.editor.contains(doc.activeElement)) this.workbench.documents.focusActive()
    this.followStatus()
  }

  unmount(windowId: string | undefined, group: string, slot: HTMLElement): void {
    const pane = this.panes.get(paneKey(windowId))
    const editor = pane?.editors.get(group)
    if (pane && editor && editor.element.parentElement === slot) {
      editor.editor.setVisible(false)
      pane.parking.append(editor.element)
    }
  }

  private dropEditor(pane: SqlPaneState, group: string): void {
    const editor = pane.editors.get(group)
    if (!editor) return
    pane.editors.delete(group)
    if (this.globalStatus?.editor === editor.editor.instance) { this.globalStatus.binding.dispose(); this.globalStatus = undefined }
    if (pane.localStatusBinding?.editor === editor.editor.instance) { pane.localStatusBinding.binding.dispose(); pane.localStatusBinding = undefined }
    editor.dispose()
    this.followStatus()
  }

  /** SQL-specific focus routing: focuses an execution plan's `.plan-canvas` or a deadlock graph's
   *  selected node when shown, else its Monaco editor. False while a graph is still being read (`DocumentService.focusWaiting`). */
  focusText(id: string): boolean {
    const doc = this.workbench.documents.get(id), editor = this.workbench.documents.editorOf(id), element = editor?.getContainerDomNode()
    const view = element?.closest('.document-view')
    const graph = isQueryDocument(doc) ? undefined : view?.querySelector<HTMLElement>('.plan-canvas')
    if (graph?.checkVisibility()) { focusWindowOf(graph); graph.focus(); return true }
    if (doc?.kind === 'xdl' && view && !element?.checkVisibility()) {
      // A file with no graph shows why, with a button to its XML.
      const target = [
        '.deadlock-viewer [role="listbox"] [role="option"][tabindex="0"]',
        '.deadlock-viewer button:not(:disabled)'
      ].map(selector => view.querySelector<HTMLElement>(selector)).find(node => node?.checkVisibility())
      if (target) { focusWindowOf(target); target.focus(); return true }
    }
    if (doc?.kind === 'sqlplan' && view && !element?.checkVisibility()) {
      const target = [
        '.plan-sql-view pre[tabindex="0"]',
        '.plan-sql-view button:not(:disabled)'
      ].map(selector => view.querySelector<HTMLElement>(selector)).find(node => node?.checkVisibility())
      if (target) { focusWindowOf(target); target.focus(); return true }
    }
    if (!editor || !element?.checkVisibility()) return false
    // A query waiting at its own prompt (cost, safety or Run Mode): the editor behind it is inert, so the prompt takes focus.
    if (focusQueryPrompt(element.closest('.query-split-host'))) return true
    // One that asks but is not drawn yet (its tab just came into view) takes focus as it is drawn.
    const { costPrompts, safetyPrompts, multiExecutePrompts } = this.workbench
    for (const prompts of [costPrompts, safetyPrompts, multiExecutePrompts]) prompts?.requestFocus?.(id)
    focusWindowOf(element)
    editor.focus()
    return true
  }

  dispose(): void {
    this.disposed = true
    this.textFocusSub?.dispose()
    this.textFocusSub = undefined
    for (const key of [...this.panes.keys()]) this.onPaneUnmounted(key === 'main' ? undefined : key)
    this.globalStatus?.binding.dispose()
    this.globalStatus = undefined
  }
}
