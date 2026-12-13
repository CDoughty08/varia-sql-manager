import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { Platform } from '../../../shared/commands/keybindings'
import type { ProviderId } from '../../../shared/providers'
import type { ResolveStatementResult, StatementRange } from '../../../shared/statement-scope'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { KeyDownEvent } from '../core/keybindings'
import { documentProvider, isQueryDocument } from '../documents'
import type { DocumentService } from '../services/documents'
import type { ConnectionService } from '../services/connections'

export const statementPreviewPrimaryClass = 'varia-statement-preview-primary'
export const statementPreviewPreambleClass = 'varia-statement-preview-preamble'
export const statementExecFlashClass = 'varia-statement-exec-flash'
export const statementExecFlashPreambleClass = 'varia-statement-exec-flash-preamble'

export interface StatementPreviewState {
  readonly tabId: string
  readonly resolved: ResolveStatementResult
  readonly summary: string
  readonly pill: string
  readonly tooltip: string
}

export type StatementPreviewSnapshot = ReadonlyMap<string, StatementPreviewState>

export type StatementExecutionChoice =
  | { readonly kind: 'selection' }
  | { readonly kind: 'statement'; readonly resolved: ResolveStatementResult }
  | { readonly kind: 'empty' }

type PreviewEditor = Pick<
  Monaco.editor.IStandaloneCodeEditor,
  | 'getModel'
  | 'getPosition'
  | 'getSelection'
  | 'hasTextFocus'
  | 'onKeyDown'
  | 'onKeyUp'
  | 'onDidBlurEditorWidget'
  | 'onMouseDown'
  | 'onMouseMove'
  | 'onDidScrollChange'
  | 'onDidChangeCursorPosition'
  | 'onDidChangeModelContent'
  | 'onDidChangeModel'
> & {
  createDecorationsCollection?: Monaco.editor.IStandaloneCodeEditor['createDecorationsCollection']
  deltaDecorations?: Monaco.editor.IStandaloneCodeEditor['deltaDecorations']
}

export interface StatementPreviewDeps {
  readonly platform: Platform
  readonly api: Partial<Pick<VariaApi, 'resolveStatement'>>
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'editorOf' | 'subscribe'> & Partial<Pick<DocumentService, 'boundEditor'>>
  readonly connections?: Pick<ConnectionService, 'isLive'>
  readonly settings: { get<K extends SettingKey>(key: K): SettingValue<K> }
  readonly modalOpen?: () => boolean
  readonly menuOpen?: () => boolean
  readonly quickInputOpen?: () => boolean
  readonly isSqlWorkspace?: () => boolean
  readonly queryBarHasFocus?: () => boolean
  readonly onPreviewChange?: (tabId: string, resolved: ResolveStatementResult | undefined) => void
  readonly flashDurationMs?: number
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void
}

interface CacheEntry {
  readonly key: string
  readonly result: ResolveStatementResult
}

interface DecorationHandle {
  clear(): void
}

/** True when the event carries the statement-at-caret preview modifier chord: Ctrl+Shift (Win/Linux) or ⌘⇧ (macOS). */
export function isStatementPreviewModifier(
  event: { readonly ctrlKey: boolean; readonly shiftKey: boolean; readonly altKey: boolean; readonly metaKey: boolean },
  platform: Platform
): boolean {
  return platform === 'darwin'
    ? event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey
    : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
}

function isPreviewModifierKey(key: string, platform: Platform): boolean {
  return key === 'Shift' || (platform === 'darwin' ? key === 'Meta' : key === 'Control')
}

function toMonacoRange(range: StatementRange, model: Monaco.editor.ITextModel): {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
  readonly isWholeLine: boolean
} {
  const lineCount = Math.max(1, model.getLineCount())
  const startLineNumber = Math.max(1, Math.min(range.startLine, lineCount))
  const endLineNumber = Math.max(startLineNumber, Math.min(range.endLine, lineCount))
  const startMax = model.getLineMaxColumn(startLineNumber)
  const endMax = model.getLineMaxColumn(endLineNumber)
  const startColumn = Math.max(1, Math.min(range.startColumn, startMax))
  const endColumn = Math.max(startLineNumber === endLineNumber ? startColumn : 1, Math.min(range.endColumn, endMax))
  const singleLinePartial = startLineNumber === endLineNumber && (startColumn > 1 || endColumn < endMax)
  return { startLineNumber, startColumn, endLineNumber, endColumn, isWholeLine: !singleLinePartial }
}

function applyDecorations(editor: PreviewEditor, items: Monaco.editor.IModelDeltaDecoration[]): DecorationHandle {
  if (typeof editor.createDecorationsCollection === 'function') {
    const collection = editor.createDecorationsCollection(items)
    return { clear: () => collection.clear() }
  }
  const delta = editor.deltaDecorations
  if (typeof delta === 'function') {
    let ids = delta.call(editor, [], items)
    return {
      clear: () => {
        if (ids.length) ids = delta.call(editor, ids, [])
      }
    }
  }
  return { clear: () => {} }
}

function buildDecorations(
  resolved: ResolveStatementResult,
  model: Monaco.editor.ITextModel,
  primaryClass: string,
  preambleClass: string
): Monaco.editor.IModelDeltaDecoration[] {
  const items: Monaco.editor.IModelDeltaDecoration[] = []
  for (const pre of resolved.preambleRanges) {
    const r = toMonacoRange(pre, model)
    items.push({
      range: { startLineNumber: r.startLineNumber, startColumn: r.startColumn, endLineNumber: r.endLineNumber, endColumn: r.endColumn },
      options: { className: preambleClass, isWholeLine: r.isWholeLine }
    })
  }
  if (resolved.primaryRange) {
    const r = toMonacoRange(resolved.primaryRange, model)
    items.push({
      range: { startLineNumber: r.startLineNumber, startColumn: r.startColumn, endLineNumber: r.endLineNumber, endColumn: r.endColumn },
      options: { className: primaryClass, isWholeLine: r.isWholeLine }
    })
  }
  return items
}

function buildPreviewState(tabId: string, resolved: ResolveStatementResult): StatementPreviewState {
  const pill = `Statement · ${resolved.summary}`
  const tooltip = resolved.notes.length
    ? `Execute Current Statement: ${resolved.summary} — ${resolved.notes.join(' ')}`
    : `Execute Current Statement: ${resolved.summary}`
  return { tabId, resolved, summary: resolved.summary, pill, tooltip }
}

/**
 * Manages the Ctrl+Shift (⌘⇧ on macOS) statement-at-caret preview decorations, zero-shift QueryBar pill snapshot,
 * BigQuery dry-run preview notifications, and brief execution flash.
 * Receives key/blur signals strictly from KeybindingService and Monaco's editor.onKeyDown/onKeyUp (never raw DOM key listeners).
 */
export class StatementPreviewService extends SnapshotStore<StatementPreviewSnapshot> implements Disposable {
  private disposed = false
  private armed = false
  private activeTabId?: string
  private activeKey?: string
  private lastKeyDownEvent?: object
  private requestSeq = 0
  private previewHandle?: DecorationHandle
  private flashHandle?: DecorationHandle
  private flashTimer?: ReturnType<typeof setTimeout>
  private readonly cache = new Map<string, CacheEntry>()
  private readonly boundEditors = new Set<PreviewEditor>()
  private readonly disposables: Disposable[] = []

  constructor(private readonly deps: StatementPreviewDeps) {
    super(new Map())
    const unsubDocs = deps.documents.subscribe(() => {
      if (this.disposed) return
      const activeId = deps.documents.getSnapshot().activeId
      if (this.activeTabId && this.activeTabId !== activeId) {
        this.clear()
      }
      // Prune stale cache entries for closed documents.
      const open = new Set(deps.documents.getSnapshot().documents.map(d => d.id))
      for (const id of [...this.cache.keys()]) {
        if (!open.has(id)) this.cache.delete(id)
      }
    })
    this.disposables.push({ dispose: unsubDocs })

    if (typeof document !== 'undefined') {
      const onVisibility = () => { if (document.hidden) this.clear() }
      document.addEventListener('visibilitychange', onVisibility)
      this.disposables.push({ dispose: () => document.removeEventListener('visibilitychange', onVisibility) })
    }
  }

  /** Whether Ctrl+Shift / ⌘⇧ preview is currently armed. */
  get isArmed(): boolean { return this.armed }

  /** Called from KeybindingService's keyDown hook (never a standalone DOM keydown listener). */
  handleKeyDown(event: Pick<KeyDownEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'> & { readonly repeat?: boolean }): void {
    if (this.disposed) return
    if (event === this.lastKeyDownEvent) return
    this.lastKeyDownEvent = event
    if (this.deps.modalOpen?.() || this.deps.menuOpen?.() || this.deps.quickInputOpen?.()) {
      this.clear()
      return
    }
    if (isStatementPreviewModifier(event, this.deps.platform)) {
      if (event.repeat && this.armed) return
      if (isPreviewModifierKey(event.key, this.deps.platform)) {
        this.armActive()
      }
      return
    }
    if (this.armed) this.clear()
  }

  /** Called from KeybindingService's keyUp hook (never a standalone DOM keyup listener). */
  handleKeyUp(event: Pick<KeyDownEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>): void {
    if (this.disposed || !this.armed) return
    if (!isStatementPreviewModifier(event, this.deps.platform) || isPreviewModifierKey(event.key, this.deps.platform)) {
      this.clear()
    }
  }

  /** Clears armed state, Monaco preview decorations, QueryBar pill preview, and BigQuery preview state. */
  clear(): void {
    this.armed = false
    this.activeKey = undefined
    this.requestSeq++
    this.clearPreviewDecorations()
    const prevTab = this.activeTabId
    this.activeTabId = undefined
    if (this.getSnapshot().size > 0) {
      this.publish(new Map())
    }
    if (prevTab) {
      this.deps.onPreviewChange?.(prevTab, undefined)
    }
  }

  /** Binds Monaco's own editor events so popout windows, mouse actions, wheel scrolling, and swallowed keyups clear cleanly. */
  bindEditor(editor: PreviewEditor): Disposable {
    if (this.disposed) return { dispose: () => {} }
    this.boundEditors.add(editor)
    const subs: Disposable[] = [
      editor.onKeyDown(event => {
        const be = event.browserEvent
        if (!be) return
        if (be === this.lastKeyDownEvent) return
        this.lastKeyDownEvent = be
        if (this.deps.modalOpen?.() || this.deps.menuOpen?.() || this.deps.quickInputOpen?.()) {
          this.clear()
          return
        }
        if (isStatementPreviewModifier(be, this.deps.platform)) {
          if (be.repeat && this.armed) return
          if (isPreviewModifierKey(be.key, this.deps.platform)) this.armActive()
        } else if (this.armed) {
          this.clear()
        }
      }),
      editor.onKeyUp(event => {
        if (!this.armed) return
        const be = event.browserEvent
        if (!be || !isStatementPreviewModifier(be, this.deps.platform) || isPreviewModifierKey(be.key, this.deps.platform)) {
          this.clear()
        }
      }),
      editor.onDidBlurEditorWidget(() => { if (this.armed) this.clear() }),
      editor.onMouseDown(() => { if (this.armed) this.clear() }),
      editor.onDidScrollChange(() => { if (this.armed) this.clear() }),
      editor.onMouseMove(event => {
        if (!this.armed) return
        const be = event.event?.browserEvent
        if (!be || !isStatementPreviewModifier(be, this.deps.platform)) {
          this.clear()
        }
      }),
      editor.onDidChangeCursorPosition(() => {
        if (this.armed) this.armActive()
      }),
      editor.onDidChangeModelContent(() => {
        this.clearFlash()
        if (this.armed) this.clear()
      }),
      editor.onDidChangeModel(() => {
        this.clearFlash()
        if (this.armed) this.clear()
      })
    ]
    return {
      dispose: () => {
        this.boundEditors.delete(editor)
        for (const sub of subs) sub.dispose()
      }
    }
  }

  /** Briefly flashes the executed statement and preamble ranges in Monaco using var(--varia-motion-move). */
  flashExecuted(tabId: string, resolved: ResolveStatementResult): void {
    if (this.disposed || !resolved.found) return
    this.clearFlash()
    const editor = this.editorFor(tabId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(tabId)
    if (!editor || !model || model.isDisposed()) return
    const items = buildDecorations(resolved, model, statementExecFlashClass, statementExecFlashPreambleClass)
    if (!items.length) return
    this.flashHandle = applyDecorations(editor, items)
    const schedule = this.deps.schedule ?? ((cb, ms) => setTimeout(cb, ms))
    const duration = this.deps.flashDurationMs ?? 220
    this.flashTimer = schedule(() => {
      this.flashTimer = undefined
      this.clearFlash()
    }, duration)
  }

  /** Resolves what `query.executeStatementAtCaret` should execute for `tabId`, honoring `withSelection` and `includeBatchSetPreamble`. */
  async resolveForExecution(tabId: string): Promise<StatementExecutionChoice> {
    if (this.disposed) return { kind: 'empty' }
    const doc = this.deps.documents.get(tabId)
    if (!doc || !isQueryDocument(doc) || doc.multiMode) return { kind: 'empty' }
    const editor = this.editorFor(tabId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(tabId)
    if (!model || model.isDisposed()) return { kind: 'empty' }
    const sql = model.getValue()
    if (!sql.trim()) return { kind: 'empty' }

    const withSelection = this.deps.settings.get('queryExecution.statementAtCaret.withSelection')
    const selection = editor?.getSelection()
    if (selection && !selection.isEmpty() && withSelection === 'runSelection') {
      return { kind: 'selection' }
    }

    const position = editor?.getPosition() ?? { lineNumber: 1, column: 1 }
    const resolved = await this.resolveAt(tabId, model, position.lineNumber, position.column)
    if (!resolved || !resolved.found || !resolved.effectiveSql.trim()) return { kind: 'empty' }
    return { kind: 'statement', resolved }
  }

  private editorFor(tabId: string): PreviewEditor | undefined {
    return (this.deps.documents.editorOf(tabId) as PreviewEditor | undefined)
      ?? (this.deps.documents.getSnapshot().activeId === tabId ? (this.deps.documents.boundEditor as PreviewEditor | undefined) : undefined)
  }

  private armActive(): void {
    if (this.deps.modalOpen?.() || this.deps.menuOpen?.() || this.deps.quickInputOpen?.()) { this.clear(); return }
    if (this.deps.isSqlWorkspace && !this.deps.isSqlWorkspace()) { this.clear(); return }
    const activeId = this.deps.documents.getSnapshot().activeId
    if (!activeId) { this.clear(); return }
    const doc = this.deps.documents.get(activeId)
    if (!doc || !isQueryDocument(doc) || doc.multiMode) { this.clear(); return }
    const editor = this.editorFor(activeId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(activeId)
    if (!editor || !model || model.isDisposed()) { this.clear(); return }

    // Arm strictly when focus is in the SQL editor or its QueryBar (never Explorer, Results Grid, Quick Input, or SSIS Studio).
    if (!editor.hasTextFocus() && !this.deps.queryBarHasFocus?.()) {
      if (this.armed) this.clear()
      return
    }

    const withSelection = this.deps.settings.get('queryExecution.statementAtCaret.withSelection')
    const selection = editor.getSelection()
    if (selection && !selection.isEmpty() && withSelection === 'runSelection') {
      // Selection mode runs the selected text; leave QueryBar's selection pill untouched.
      this.clear()
      return
    }

    const sql = model.getValue()
    if (!sql.trim()) { this.clear(); return }

    const position = editor.getPosition() ?? { lineNumber: 1, column: 1 }
    const dialect: ProviderId = documentProvider(doc) === 'bigquery' ? 'bigquery' : 'sqlserver'
    const includeBatchSetPreamble = this.deps.settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble')
    const requestKey = `${activeId}:${model.getVersionId()}:${position.lineNumber}:${position.column}:${dialect}:${includeBatchSetPreamble}`

    // Deduplicate identical in-flight or active preview requests (guards against OS key repeat and dual-hook firing).
    if (this.armed && this.activeTabId === activeId && this.activeKey === requestKey) {
      return
    }

    this.armed = true
    this.activeTabId = activeId
    this.activeKey = requestKey
    const seq = ++this.requestSeq

    void this.resolveAt(activeId, model, position.lineNumber, position.column).then(resolved => {
      if (this.disposed || !this.armed || this.requestSeq !== seq || this.activeTabId !== activeId) return
      if (!resolved || !resolved.found || model.isDisposed()) {
        this.clearPreviewDecorations()
        if (this.getSnapshot().size > 0) this.publish(new Map())
        this.deps.onPreviewChange?.(activeId, undefined)
        return
      }
      this.clearPreviewDecorations()
      const decorations = buildDecorations(resolved, model, statementPreviewPrimaryClass, statementPreviewPreambleClass)
      if (decorations.length) this.previewHandle = applyDecorations(editor, decorations)
      const next = new Map<string, StatementPreviewState>()
      next.set(activeId, buildPreviewState(activeId, resolved))
      this.publish(next)
      this.deps.onPreviewChange?.(activeId, resolved)
    })
  }

  private async resolveAt(
    tabId: string,
    model: Monaco.editor.ITextModel,
    line: number,
    column: number
  ): Promise<ResolveStatementResult | undefined> {
    const resolveStatement = this.deps.api.resolveStatement
    if (!resolveStatement) return undefined
    const doc = this.deps.documents.get(tabId)
    if (!doc || !isQueryDocument(doc)) return undefined
    const dialect: ProviderId = documentProvider(doc) === 'bigquery' ? 'bigquery' : 'sqlserver'
    const includeBatchSetPreamble = this.deps.settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble')
    const version = model.getVersionId()
    const key = `${version}:${line}:${column}:${dialect}:${includeBatchSetPreamble}`
    const cached = this.cache.get(tabId)
    if (cached && cached.key === key) return cached.result

    const sql = model.getValue()
    const liveConnectionId = doc.connectionId && this.deps.connections?.isLive(doc.connectionId) ? doc.connectionId : undefined
    let response: ApiResult<ResolveStatementResult>
    try {
      response = await resolveStatement({
        sql,
        line,
        column,
        dialect,
        ...liveConnectionId ? { connectionId: liveConnectionId } : {},
        includeBatchSetPreamble
      })
    } catch {
      return undefined
    }
    if (!response.ok) return undefined
    this.cache.set(tabId, { key, result: response.value })
    return response.value
  }

  private clearPreviewDecorations(): void {
    this.previewHandle?.clear()
    this.previewHandle = undefined
  }

  private clearFlash(): void {
    if (this.flashTimer !== undefined) {
      const cancel = this.deps.cancelSchedule ?? (h => clearTimeout(h))
      cancel(this.flashTimer)
      this.flashTimer = undefined
    }
    this.flashHandle?.clear()
    this.flashHandle = undefined
  }

  dispose(): void {
    this.disposed = true
    this.clear()
    this.clearFlash()
    this.cache.clear()
    this.boundEditors.clear()
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
    this.clearListeners()
  }
}
