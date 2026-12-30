import { vi } from 'vitest'
import type { editor, IPosition, IRange, ISelection } from 'monaco-editor'
import { DEFAULT_WORD_REGEXP, getWordAtText } from 'monaco-editor/editor/common/core/wordHelper.js'
import type { ApiResult, SqlFile, VariaApi } from '../../src/shared/contracts'
import { DocumentService, type DocumentOptions } from '../../src/renderer/src/services/documents'
import { EventBus } from '../../src/renderer/src/core/events'

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

// Unit-test model contract; Electron smoke tests exercise real Monaco history.
export class TestModel {
  disposed = false
  private listeners = new Set<() => void>()
  private disposeListeners = new Set<() => void>()
  private history: { value: string; alternative: number }[]
  readonly options: Record<string, unknown> = {}
  eol: '\n' | '\r\n' = '\n'
  private index = 0
  private version = 1
  /** pushEOL and pushEditOperations join one undo step until pushStackElement closes it, as in Monaco. */
  private open = false
  constructor(value: string, readonly uri: string, public language = 'sql') { this.history = [{ value, alternative: 1 }]; if (value.includes('\r\n')) this.eol = '\r\n' }
  getLanguageId(): string { return this.language }
  getValue(): string { return this.history[this.index].value }
  getValueLength(): number { return this.getValue().length }
  getVersionId(): number { return this.version }
  getAlternativeVersionId(): number { return this.history[this.index].alternative }
  private offset(line: number, column: number): number {
    const lines = this.getValue().split('\n')
    return lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0) + column - 1
  }
  getValueInRange(range: IRange): string {
    return this.getValue().slice(this.offset(range.startLineNumber, range.startColumn), this.offset(range.endLineNumber, range.endColumn))
  }
  getLineCount(): number { return this.getValue().split('\n').length }
  getLineContent(line: number): string { return this.getValue().split('\n')[line - 1] }
  getValueLengthInRange(range: IRange): number { return this.getValueInRange(range).length }
  /** The indentation DocumentService set, as Monaco's resolved options. */
  getOptions() { return { tabSize: 4, indentSize: 4, insertSpaces: false, ...this.options } }
  getLineMaxColumn(line: number): number { return this.getValue().split('\n')[line - 1].length + 1 }
  /**
   * Monaco's getWordAtPosition for SQL, which has no word pattern of its own, so the default one: the position is clamped
   * to the line, and the word must touch the position asked for, so a word that ends there counts.
   */
  getWordAtPosition({ lineNumber, column }: IPosition): { word: string; startColumn: number; endColumn: number } | null {
    const line = this.getLineContent(lineNumber)
    const word = getWordAtText(Math.min(Math.max(column, 1), line.length + 1), DEFAULT_WORD_REGEXP, line, 0)
    return word && word.startColumn <= column && column <= word.endColumn ? word : null
  }
  /** Monaco's applyEdits: a new version, but no undo stop. */
  applyEdits(edits: { range: IRange; text: string }[]): void {
    let value = this.getValue()
    for (const { range, text } of edits) value = value.slice(0, this.offset(range.startLineNumber, range.startColumn)) + text + value.slice(this.offset(range.endLineNumber, range.endColumn))
    this.history[this.index] = { value, alternative: ++this.version }
    this.emit()
  }
  onDidChangeContent(listener: () => void) { this.listeners.add(listener); return { dispose: () => { this.listeners.delete(listener) } } }
  onWillDispose(listener: () => void) { this.disposeListeners.add(listener); return { dispose: () => { this.disposeListeners.delete(listener) } } }
  pushStackElement(): void { this.open = false }
  /** Monaco's pushEOL: an undoable change of every line ending. */
  pushEOL(sequence: 0 | 1): void {
    const eol = sequence === 1 ? '\r\n' : '\n'
    if (eol === this.eol) return
    this.eol = eol
    this.step(this.getValue().replace(/\r?\n/g, eol))
  }
  /** Monaco's pushEditOperations: undoable edits, joined with the open undo step. */
  pushEditOperations(_selections: unknown, edits: { range: IRange; text: string }[]): null {
    let value = this.getValue()
    for (const { range, text } of edits) value = value.slice(0, this.offset(range.startLineNumber, range.startColumn)) + text + value.slice(this.offset(range.endLineNumber, range.endColumn))
    this.step(value)
    return null
  }
  getOffsetAt({ lineNumber, column }: IPosition): number { return this.offset(lineNumber, column) }
  getPositionAt(offset: number): { lineNumber: number; column: number } {
    const before = this.getValue().slice(0, offset).split('\n')
    return { lineNumber: before.length, column: before.at(-1)!.length + 1 }
  }
  private step(value: string): void {
    if (this.open) this.history[this.index] = { value, alternative: ++this.version }
    else { this.history = this.history.slice(0, this.index + 1); this.history.push({ value, alternative: ++this.version }); this.index++; this.open = true }
    this.emit()
  }
  getEOL(): string { return this.eol }
  /** Monaco's setEOL: the text takes the new line ending, and the version changes, without an undo stop. */
  setEOL(sequence: 0 | 1): void {
    const eol = sequence === 1 ? '\r\n' : '\n'
    if (eol === this.eol) return
    this.eol = eol
    this.history[this.index] = { value: this.getValue().replace(/\r?\n/g, eol), alternative: ++this.version }
    this.emit()
  }
  updateOptions(options: Record<string, unknown>): void { Object.assign(this.options, options) }
  /** Monaco's setValue: the new text with its own line ending, and nothing to undo. */
  setValue(value: string): void {
    this.eol = value.includes('\r\n') ? '\r\n' : '\n'
    this.history = [{ value, alternative: ++this.version }]
    this.index = 0
    this.open = false
    this.emit()
  }
  edit(value: string): void {
    this.history = this.history.slice(0, this.index + 1)
    this.history.push({ value, alternative: ++this.version })
    this.index++
    this.emit()
  }
  undo(): void { if (this.index) { this.index--; this.version++; this.emit() } }
  redo(): void { if (this.index < this.history.length - 1) { this.index++; this.version++; this.emit() } }
  private emit(): void { this.listeners.forEach(listener => listener()) }
  dispose(): void {
    for (const listener of [...this.disposeListeners]) listener()
    this.disposeListeners.clear()
    this.disposed = true
    this.listeners.clear()
  }
  isDisposed(): boolean { return this.disposed }
  asModel(): editor.ITextModel { return this as unknown as editor.ITextModel }
}

export class TestEditor {
  model: editor.ITextModel | null = null
  selection: (IRange & ISelection & { isEmpty?(): boolean }) | null = null
  viewState: editor.ICodeEditorViewState | null = null
  readonly options: Record<string, unknown>[] = []
  focused = 0
  position?: { lineNumber: number; column: number }
  revealedLine?: number
  setPosition(position: { lineNumber: number; column: number }): void { this.position = position }
  revealLineInCenter(line: number): void { this.revealedLine = line }
  textFocus = false
  focus(): void { this.focused++; this.textFocus = true }
  hasTextFocus(): boolean { return this.textFocus }
  updateOptions(options: Record<string, unknown>): void { this.options.push(options) }
  getModel(): editor.ITextModel | null { return this.model }
  getTopForLineNumber(line: number): number { return 16 + (line - 1) * 20 }
  /** Like Monaco, keeps the text focus from one model to the next and loses it with none. */
  setModel(model: editor.ITextModel | null): void { this.model = model; this.selection = null; this.viewState = null; if (!model) this.textFocus = false }
  getSelection() {
    const selection = this.selection
    return selection && { ...selection, isEmpty: () => selection.startLineNumber === selection.endLineNumber && selection.startColumn === selection.endColumn }
  }
  saveViewState(): editor.ICodeEditorViewState | null { return this.viewState }
  restoreViewState(state: editor.ICodeEditorViewState): void { this.viewState = state }
  asEditor(): editor.IStandaloneCodeEditor { return this as unknown as editor.IStandaloneCodeEditor }
}

/** `options` stands for the settings DocumentService applies (indentation, bracket matching). */
export function documentFixture(options: DocumentOptions = {}) {
  const events = new EventBus(), models = new Map<string, TestModel>()
  const api = {
    saveSqlFile: vi.fn<VariaApi['saveSqlFile']>(async () => ({ ok: true, value: { id: 'file-id', name: 'saved.sql', path: 'C:/saved.sql', encoding: 'utf8', readOnly: false } })),
    closeQuerySession: vi.fn<VariaApi['closeQuerySession']>(async () => ({ ok: true, value: { closed: true } }))
  }
  const frames: (() => void)[] = []
  const documents = new DocumentService((text, uri, language) => {
    const model = new TestModel(text, uri, language); models.set(uri, model); return model.asModel()
  }, api, events, callback => { frames.push(callback) }, { setLanguage: (model, language) => { (model as unknown as TestModel).language = language }, ...options })
  const model = (id: string) => models.get(`varia-sql://query/${id}`)!
  /** Runs the callbacks waiting for the next animation frame. */
  const frame = () => { for (const callback of frames.splice(0)) callback() }
  return { documents, events, api, model, models, frames, frame }
}
export type SaveResponse = ApiResult<SqlFile | null>
