import type { editor } from 'monaco-editor'
import type { SqlFormatDialect, SqlFormatProfile } from '../../../shared/formatting'
import { revealBy } from '../kit/document-frame'
import { formatScopeLabel, type ActiveTabProfileResolution } from '../services/sql-formatting'

export type PickerDefaultScope = 'connection' | 'dialect' | 'global'

export interface FormatProfilePickerItem {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly extendsId?: string
  readonly builtIn?: boolean
  readonly isActive: boolean
}

export interface FormatProfileWidgetOptions {
  readonly resolution: ActiveTabProfileResolution
  readonly profiles: readonly SqlFormatProfile[]
  readonly hasSelection: boolean
  readonly onFormat: (profileId: string) => void
  readonly onSetDefault: (profileId: string, scope: PickerDefaultScope) => void
  readonly onFolderDefaultBlocked?: () => void
  readonly onOpenStudio: () => void
  readonly onClose?: () => void
}

/**
 * Caret-anchored IntelliSense-style SQL Format Profile Picker (`Ctrl+K F` / `⌘K F`).
 * - Anchors directly at the editor caret via Monaco's `IContentWidget` (`BELOW`, `ABOVE`).
 * - Pre-selects the currently resolved profile for the active tab and shows which scope resolved it.
 * - Keyboard navigation: ArrowUp/ArrowDown/Home/End, Enter (format), Shift+Enter (set default at scope),
 *   Tab (cycle target scope: Connection → Dialect → Global), Escape (close & restore editor focus).
 * - Uses element `onkeydown` (never a raw window keyboard listener) to uphold `tests/keyboard-lint.test.ts`.
 */
export class FormatProfileWidget implements editor.IContentWidget {
  private static readonly ID = 'varia.formatProfilePicker'
  private static nextInstanceSeq = 0
  readonly allowEditorOverflow = true
  readonly suppressMouseDown = true

  private readonly optionIdPrefix: string
  private readonly domNode: HTMLDivElement
  private readonly listNode: HTMLDivElement
  private readonly scopeButtons: Partial<Record<PickerDefaultScope, HTMLButtonElement>> = {}
  private readonly items: FormatProfilePickerItem[]
  private selectedIndex: number
  private targetScope: PickerDefaultScope
  private readonly availableScopes: PickerDefaultScope[]
  private readonly position: { readonly lineNumber: number; readonly column: number }
  private visible = false
  private listViewport?: { width: number; height: number }
  private disposed = false
  private blurSub?: { dispose(): void }
  private modelSub?: { dispose(): void }
  private disposeSub?: { dispose(): void }
  private widgetBlurSub?: { dispose(): void }
  private editorKeySub?: { dispose(): void }
  private outsidePointerHandler?: (event: PointerEvent) => void

  constructor(
    private readonly codeEditor: editor.IStandaloneCodeEditor,
    private readonly options: FormatProfileWidgetOptions
  ) {
    const pos = codeEditor.getPosition() ?? { lineNumber: 1, column: 1 }
    this.position = { lineNumber: pos.lineNumber, column: pos.column }
    this.optionIdPrefix = `format-profile-opt-${++FormatProfileWidget.nextInstanceSeq}-`

    this.availableScopes = options.resolution.connectionKey
      ? ['connection', 'dialect', 'global']
      : ['dialect', 'global']
    this.targetScope = this.availableScopes[0]

    const list: FormatProfilePickerItem[] = []
    if (options.resolution.source === 'folder' && options.resolution.folderResolution?.inlineConfig) {
      list.push({
        id: options.resolution.profileId,
        name: options.resolution.profileName,
        description: `Folder config (${options.resolution.folderResolution.folderName ?? '.varia-format.json'})`,
        extendsId: options.resolution.folderResolution.inlineConfig.extends,
        isActive: true
      })
    }
    for (const profile of options.profiles) {
      list.push({
        id: profile.id,
        name: profile.name,
        description: profile.description,
        extendsId: profile.extends,
        builtIn: profile.builtIn,
        isActive: profile.id === options.resolution.profileId
      })
    }
    this.items = list
    const activeIdx = this.items.findIndex(item => item.isActive)
    this.selectedIndex = activeIdx >= 0 ? activeIdx : 0

    const doc = codeEditor.getContainerDomNode()?.ownerDocument ?? document
    this.domNode = doc.createElement('div')
    // Monaco sets display:block on its host. Keep the flex column and its shrinking list inside it.
    const panel = doc.createElement('div')
    panel.className = 'format-profile-widget'
    this.domNode.setAttribute('role', 'dialog')
    this.domNode.setAttribute('aria-label', 'Format SQL with Profile')
    this.domNode.setAttribute('data-format-profile-widget', 'true')

    // Header showing active resolution & scope
    const header = doc.createElement('div')
    header.className = 'format-profile-widget-head'

    const titleWrap = doc.createElement('div')
    titleWrap.className = 'format-profile-widget-title-wrap'

    const title = doc.createElement('span')
    title.className = 'format-profile-widget-title'
    title.textContent = options.hasSelection ? 'Format Selection With Profile' : 'Format With Profile'

    const scopeNote = doc.createElement('span')
    scopeNote.className = 'format-profile-widget-resolved'
    scopeNote.textContent = `Resolved via ${formatScopeLabel(
      options.resolution.source,
      options.resolution.dialect,
      options.resolution.folderResolution?.folderName
    )}`

    scopeNote.title = scopeNote.textContent
    titleWrap.append(title, scopeNote)
    header.append(titleWrap)

    // Scope selector strip for Shift+Enter
    const scopeRow = doc.createElement('div')
    scopeRow.className = 'format-profile-widget-scopes'
    scopeRow.setAttribute('role', 'group')
    scopeRow.setAttribute('aria-label', 'Target default scope for Shift+Enter')

    const scopeCaption = doc.createElement('span')
    scopeCaption.className = 'format-profile-widget-scope-caption'
    scopeCaption.textContent = 'Default scope:'
    scopeRow.append(scopeCaption)

    for (const scope of this.availableScopes) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'chip format-profile-widget-scope-btn'
      btn.textContent = this.scopeLabel(scope, options.resolution.dialect)
      btn.onclick = event => {
        event.preventDefault()
        event.stopPropagation()
        this.setScope(scope)
        this.listNode.focus({ preventScroll: true })
      }
      this.scopeButtons[scope] = btn
      scopeRow.append(btn)
    }

    // Listbox of profiles
    this.listNode = doc.createElement('div')
    this.listNode.className = 'format-profile-widget-list'
    this.listNode.setAttribute('role', 'listbox')
    this.listNode.setAttribute('aria-label', 'SQL formatting profiles')
    this.listNode.tabIndex = -1

    // Footer hints + Open Formatter Studio action
    const footer = doc.createElement('div')
    footer.className = 'format-profile-widget-footer'

    const hint = doc.createElement('span')
    hint.className = 'format-profile-widget-hint'
    hint.textContent = 'Enter Format · Shift+Enter Default · Tab Scope · Esc Close'

    const studioBtn = doc.createElement('button')
    studioBtn.type = 'button'
    studioBtn.className = 'format-profile-widget-studio-link'
    studioBtn.textContent = 'Studio… (S)'
    studioBtn.title = 'Open Formatter Studio (S)'
    studioBtn.setAttribute('aria-keyshortcuts', 'S')
    studioBtn.onclick = event => {
      event.preventDefault()
      event.stopPropagation()
      this.openStudio()
    }
    footer.append(hint, studioBtn)

    panel.append(header, scopeRow, this.listNode, footer)
    this.domNode.append(panel)

    this.domNode.onkeydown = event => this.handleKeyDown(event)
    this.renderList()
    this.syncScopeButtons()

    // The caret can be several screens away after scrolling without moving the cursor.
    this.codeEditor.revealPositionInCenterIfOutsideViewport?.(this.position, 1 /* Immediate */)
    this.codeEditor.addContentWidget(this)
    this.blurSub = this.codeEditor.onDidChangeCursorPosition?.(() => {
      // Keep open while keyboard-navigating inside widget; only close if editor cursor moves externally.
      if (doc.activeElement && !this.domNode.contains(doc.activeElement)) this.dispose()
    })
    this.modelSub = this.codeEditor.onDidChangeModel?.(() => {
      this.dispose()
    })
    this.disposeSub = this.codeEditor.onDidDispose?.(() => {
      this.dispose()
    })
    this.widgetBlurSub = this.codeEditor.onDidBlurEditorWidget?.(() => {
      queueMicrotask(() => {
        if (this.disposed) return
        if (!doc.activeElement || !this.domNode.contains(doc.activeElement)) this.dispose()
      })
    })
    this.editorKeySub = this.codeEditor.onKeyDown?.(monacoEvent => {
      if (this.disposed || !this.visible) return
      const browserEvent = monacoEvent.browserEvent
      const key = browserEvent?.key
      const isStudioShortcut = (key === 's' || key === 'S') && !browserEvent.ctrlKey && !browserEvent.metaKey && !browserEvent.altKey
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End' || key === 'Tab' || key === 'Enter' || key === 'Escape' || isStudioShortcut) {
        monacoEvent.preventDefault()
        monacoEvent.stopPropagation()
        this.handleKeyDown(browserEvent)
      }
    })

    this.outsidePointerHandler = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || this.domNode.contains(target)) return
      const restore = this.domNode.contains(doc.activeElement)
      this.dispose()
      // A press that takes focus itself moves it on from here. One that takes none (the blank status bar) leaves it in the query.
      if (restore) this.codeEditor.focus()
    }
    doc.addEventListener('pointerdown', this.outsidePointerHandler, true)
  }

  // Monaco can attach the widget hidden. Reveal once it has a visible position and measured rows.
  afterRender(position: editor.ContentWidgetPositionPreference | null): void {
    if (this.disposed) return
    if (position === null) {
      if (!this.visible) return
      this.visible = false
      this.listViewport = undefined
      // Never remove a widget while Monaco is iterating its render list.
      queueMicrotask(() => {
        if (this.visible || this.disposed) return
        const restore = this.domNode.contains(this.domNode.ownerDocument.activeElement)
        this.dispose()
        if (restore) this.codeEditor.focus()
      })
      return
    }
    // Monaco can reposition a visible widget after a resize or scroll. Only take focus on first show.
    this.clampToViewport()
    if (!this.visible) {
      this.visible = true
      this.listNode.focus({ preventScroll: true })
    }
    // Preserve manual scrolling on ordinary editor repaints. Recheck the selected row when the list resizes.
    const { clientWidth: width, clientHeight: height } = this.listNode
    if (this.listViewport?.width !== width || this.listViewport.height !== height) {
      this.listViewport = { width, height }
      this.revealSelection()
    }
  }

  private clampToViewport(): void {
    const win = this.domNode.ownerDocument.defaultView
    if (!win || typeof this.domNode.getBoundingClientRect !== 'function') return
    this.domNode.style.transform = ''
    const rect = this.domNode.getBoundingClientRect()
    if (!rect || (rect.width === 0 && rect.height === 0)) return
    const margin = 12
    const vw = win.innerWidth
    const vh = win.innerHeight
    let dx = 0
    let dy = 0
    if (vw > 0) {
      if (rect.right > vw - margin) dx = (vw - margin) - rect.right
      if (rect.left + dx < margin) dx = margin - rect.left
    }
    if (vh > 0) {
      if (rect.bottom > vh - margin) dy = (vh - margin) - rect.bottom
      if (rect.top + dy < margin) dy = margin - rect.top
    }
    if (dx !== 0 || dy !== 0) {
      this.domNode.style.transform = `translate(${Math.round(dx)}px, ${Math.round(dy)}px)`
    }
  }

  private openStudio(): void {
    this.dispose()
    this.options.onOpenStudio()
  }

  private scopeLabel(scope: PickerDefaultScope, dialect: SqlFormatDialect): string {
    if (scope === 'connection') return dialect === 'bigquery' ? 'Project' : 'Connection'
    if (scope === 'dialect') return dialect === 'bigquery' ? 'BigQuery' : 'T-SQL'
    return 'Global'
  }

  private setScope(scope: PickerDefaultScope): void {
    this.targetScope = scope
    this.syncScopeButtons()
  }

  private syncScopeButtons(): void {
    for (const scope of this.availableScopes) {
      const btn = this.scopeButtons[scope]
      if (btn) btn.setAttribute('aria-pressed', String(scope === this.targetScope))
    }
  }

  private renderList(): void {
    const doc = this.domNode.ownerDocument
    this.listNode.replaceChildren()
    this.items.forEach((item, index) => {
      const row = doc.createElement('div')
      row.id = `${this.optionIdPrefix}${index}`
      row.className = 'format-profile-widget-item' + (index === this.selectedIndex ? ' is-selected' : '')
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(index === this.selectedIndex))
      row.setAttribute('data-profile-id', item.id)

      const top = doc.createElement('div')
      top.className = 'format-profile-widget-item-top'

      const name = doc.createElement('span')
      name.className = 'format-profile-widget-item-name'
      name.title = item.name
      name.textContent = item.name
      top.append(name)

      if (item.isActive) {
        const badge = doc.createElement('span')
        badge.className = 'format-profile-widget-badge is-active'
        badge.textContent = 'Active'
        top.append(badge)
      } else if (item.extendsId) {
        const badge = doc.createElement('span')
        badge.className = 'format-profile-widget-badge'
        badge.textContent = `extends ${this.options.profiles.find(profile => profile.id === item.extendsId)?.name ?? item.extendsId}`
        badge.title = badge.textContent
        top.append(badge)
      }

      row.append(top)

      if (item.description) {
        const desc = doc.createElement('span')
        desc.className = 'format-profile-widget-item-desc'
        desc.textContent = item.description
        desc.title = item.description
        row.append(desc)
      }

      row.onmousemove = event => {
        // Opening the picker or scrolling with the keyboard can move a new row under a stationary pointer.
        if ((!event.movementX && !event.movementY) || this.selectedIndex === index) return
        this.selectedIndex = index
        this.syncSelection(false)
      }
      row.onclick = event => {
        event.preventDefault()
        event.stopPropagation()
        this.selectedIndex = index
        if (event.shiftKey) this.acceptSetDefault()
        else this.acceptFormat()
      }

      this.listNode.append(row)
    })
    this.syncActiveDescendant()
  }

  private syncActiveDescendant(): void {
    const activeId = this.items.length > 0 ? `${this.optionIdPrefix}${this.selectedIndex}` : ''
    if (activeId) {
      this.listNode.setAttribute('aria-activedescendant', activeId)
    } else {
      this.listNode.removeAttribute('aria-activedescendant')
    }
  }

  private revealSelection(): void {
    const option = this.listNode.children[this.selectedIndex]
    if (!option) return
    const box = option.getBoundingClientRect()
    const top = this.listNode.getBoundingClientRect().top + this.listNode.clientTop
    this.listNode.scrollTop += revealBy(box.top, box.bottom, top, top + this.listNode.clientHeight)
  }

  private syncSelection(reveal = true): void {
    const children = this.listNode.children
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as HTMLElement
      const selected = i === this.selectedIndex
      child.classList.toggle('is-selected', selected)
      child.setAttribute('aria-selected', String(selected))
    }
    this.syncActiveDescendant()
    if (reveal) this.revealSelection()
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.disposed || !this.visible) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      this.selectedIndex = (this.selectedIndex + 1) % this.items.length
      this.syncSelection()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      this.selectedIndex = (this.selectedIndex - 1 + this.items.length) % this.items.length
      this.syncSelection()
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      this.selectedIndex = 0
      this.syncSelection()
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      this.selectedIndex = Math.max(0, this.items.length - 1)
      this.syncSelection()
    } else if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      const idx = this.availableScopes.indexOf(this.targetScope)
      this.setScope(this.availableScopes[(idx + 1) % this.availableScopes.length])
    } else if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (event.shiftKey) this.acceptSetDefault()
      else this.acceptFormat()
    } else if ((event.key === 's' || event.key === 'S') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      event.stopPropagation()
      this.openStudio()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      this.dispose()
      this.codeEditor.focus()
    }
  }

  private acceptFormat(): void {
    const chosen = this.items[this.selectedIndex]
    this.dispose()
    this.codeEditor.focus()
    if (chosen) this.options.onFormat(chosen.id)
  }

  private acceptSetDefault(): void {
    const chosen = this.items[this.selectedIndex]
    const scope = this.targetScope
    this.dispose()
    this.codeEditor.focus()
    if (!chosen) return
    if (chosen.id === '__folder-varia-format__') {
      this.options.onFolderDefaultBlocked?.()
      return
    }
    this.options.onSetDefault(chosen.id, scope)
  }

  getId(): string { return FormatProfileWidget.ID }
  getDomNode(): HTMLElement { return this.domNode }

  getPosition(): editor.IContentWidgetPosition | null {
    if (this.disposed) return null
    return {
      position: this.position,
      preference: [2 /* BELOW */, 1 /* ABOVE */]
    }
  }

  getSelectedProfileId(): string | undefined {
    return this.items[this.selectedIndex]?.id
  }

  getTargetScope(): PickerDefaultScope {
    return this.targetScope
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.blurSub?.dispose()
    this.modelSub?.dispose()
    this.disposeSub?.dispose()
    this.widgetBlurSub?.dispose()
    this.editorKeySub?.dispose()
    if (this.outsidePointerHandler) {
      this.domNode.ownerDocument.removeEventListener('pointerdown', this.outsidePointerHandler, true)
    }
    this.codeEditor.removeContentWidget(this)
    this.options.onClose?.()
  }
}
