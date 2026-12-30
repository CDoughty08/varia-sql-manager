import type { editor } from 'monaco-editor'
import type { LineEnding } from '../../../shared/contracts'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/**
 * The caret as Visual Studio's status bar shows it: `line`; `column`, the display column with tabs expanded; and
 * `character`, the 1-based UTF-16 index Monaco calls the column. Only numbers and the line ending: no query text.
 */
export interface EditorSelection { readonly uri: string; readonly startLine: number; readonly endLine: number; readonly length?: number }
export interface EditorStatus { readonly line: number; readonly column: number; readonly character: number; readonly eol: LineEnding; readonly cursors?: number; readonly documentLength?: number; readonly selection?: EditorSelection }
export type EditorStatusSnapshot = EditorStatus | null

/**
 * The 1-based display column before UTF-16 index `column` (1-based) of `lineText`: a tab moves to the next multiple of
 * `tabSize`, and a surrogate pair is one character.
 */
export function displayColumn(lineText: string, column: number, tabSize: number): number {
  const end = Math.min(Math.max(column - 1, 0), lineText.length), size = Math.max(1, Math.floor(tabSize))
  let visible = 0
  for (let index = 0; index < end; index++) {
    const code = lineText.charCodeAt(index)
    if (code === 9) visible += size - visible % size
    else {
      visible++
      // The low half of a pair is not a column of its own.
      if ((code & 0xfc00) === 0xd800 && index + 1 < end && (lineText.charCodeAt(index + 1) & 0xfc00) === 0xdc00) index++
    }
  }
  return visible + 1
}

type StatusEditor = Pick<editor.ICodeEditor, 'getModel' | 'getPosition' | 'onDidChangeCursorPosition' | 'onDidChangeModel' | 'onDidChangeModelContent' | 'onDidChangeModelOptions' | 'getSelection' | 'getSelections' | 'onDidChangeCursorSelection'>
const same = (a: EditorStatusSnapshot, b: EditorStatusSnapshot) => a === b || (!!a && !!b && a.line === b.line && a.column === b.column && a.character === b.character && a.eol === b.eol && a.cursors === b.cursors && a.documentLength === b.documentLength && a.selection?.uri === b.selection?.uri && a.selection?.startLine === b.selection?.startLine && a.selection?.endLine === b.selection?.endLine && a.selection?.length === b.selection?.length)

/** The lines `instance` has selected, for its model; undefined with only a caret. A selection that ends before a line leaves it out. */
function selectedLines(instance: Pick<StatusEditor, 'getModel' | 'getSelection'>): EditorSelection | undefined {
  const model = instance.getModel(), selected = instance.getSelection()
  if (!model || !selected || selected.isEmpty()) return undefined
  return { uri: model.uri.toString(), startLine: selected.startLineNumber,
    endLine: selected.endLineNumber > selected.startLineNumber && selected.endColumn === 1 ? selected.endLineNumber - 1 : selected.endLineNumber }
}

/**
 * Ln, Col, Ch and the line ending of the bound editor's caret, for the IDE status bar. Typing moves the caret on every
 * key, so the snapshot is computed and published at most once per animation frame.
 */
export class EditorStatusService extends SnapshotStore<EditorStatusSnapshot> implements Disposable {
  private editor?: StatusEditor
  private scheduled = false
  private cancelFrame?: () => void
  private disposed = false
  constructor(private readonly frame: (callback: () => void) => (() => void) | void = callback => {
    const id = requestAnimationFrame(() => callback())
    return () => cancelAnimationFrame(id)
  }) { super(null) }

  bindEditor(instance: StatusEditor): Disposable {
    this.editor = instance
    const changed = () => this.schedule()
    const subscriptions = [instance.onDidChangeCursorPosition(changed), instance.onDidChangeCursorSelection(changed), instance.onDidChangeModel(changed), instance.onDidChangeModelContent(changed), instance.onDidChangeModelOptions(changed)]
    this.schedule()
    return { dispose: () => {
      subscriptions.forEach(subscription => subscription.dispose())
      if (this.editor !== instance) return
      this.editor = undefined
      this.schedule()
    } }
  }
  private schedule(): void {
    if (this.scheduled || this.disposed) return
    this.scheduled = true
    const cancel = this.frame(() => {
      this.scheduled = false
      this.cancelFrame = undefined
      if (this.disposed) return
      const next = this.read()
      if (!same(next, this.getSnapshot())) this.publish(next)
    })
    if (this.scheduled && typeof cancel === 'function') this.cancelFrame = cancel
  }
  private read(): EditorStatusSnapshot {
    const model = this.editor?.getModel(), position = this.editor?.getPosition()
    if (!model || !position) return null
    const column = displayColumn(model.getLineContent(position.lineNumber), position.column, model.getOptions().tabSize)
    const documentLength = typeof model.getValueLength === 'function' ? model.getValueLength() : undefined
    const cursors = this.editor?.getSelections?.()?.length ?? 1
    const selected = this.editor?.getSelection()
    const selectionLength = selected && !selected.isEmpty() && typeof model.getValueLengthInRange === 'function' ? model.getValueLengthInRange(selected) : undefined
    const lines = this.editor && selectedLines(this.editor)
    const selection = lines && { ...lines, ...selectionLength !== undefined ? { length: selectionLength } : {} }
    return { line: position.lineNumber, column, character: position.column, eol: model.getEOL() === '\r\n' ? 'crlf' : 'lf',
      ...cursors > 1 ? { cursors } : {}, ...documentLength !== undefined ? { documentLength } : {}, ...selection ? { selection } : {} }
  }
  dispose(): void {
    this.disposed = true
    this.scheduled = false
    this.cancelFrame?.()
    this.cancelFrame = undefined
    this.editor = undefined
    this.clearListeners()
  }
}

/**
 * The selected lines of every query editor on screen, by model address: a split's inactive query runs its selection too, so
 * its bar says so. Published at most once per animation frame, and only when some range changed.
 */
export class EditorSelectionService extends SnapshotStore<ReadonlyMap<string, EditorSelection>> implements Disposable {
  private readonly editors = new Set<StatusEditor>()
  private scheduled = false
  private disposed = false
  constructor(private readonly frame: (callback: () => void) => unknown) { super(new Map()) }

  bindEditor(instance: StatusEditor): Disposable {
    this.editors.add(instance)
    const changed = () => this.schedule()
    const subscriptions = [instance.onDidChangeCursorSelection(changed), instance.onDidChangeModel(changed)]
    this.schedule()
    return { dispose: () => {
      subscriptions.forEach(subscription => subscription.dispose())
      if (this.editors.delete(instance)) this.schedule()
    } }
  }
  private schedule(): void {
    if (this.scheduled || this.disposed) return
    this.scheduled = true
    this.frame(() => {
      this.scheduled = false
      if (this.disposed) return
      const next = new Map<string, EditorSelection>(), shown = this.getSnapshot()
      for (const instance of this.editors) {
        const lines = selectedLines(instance)
        if (lines) next.set(lines.uri, lines)
      }
      if (next.size === shown.size && [...next].every(([uri, lines]) => shown.get(uri)?.startLine === lines.startLine && shown.get(uri)?.endLine === lines.endLine)) return
      this.publish(next)
    })
  }
  dispose(): void {
    this.disposed = true
    this.editors.clear()
    this.clearListeners()
  }
}
