import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { languageLimits } from '../../../shared/language-service'
import { isQueryDocument } from '../documents'
import type { DocumentService } from '../services/documents'
import type { EditorOptions } from '../services/editor-options'

export interface WordContext {
  readonly model: Monaco.editor.ITextModel
  readonly position: Monaco.Position
  readonly text: string
  readonly documents: DocumentService
  readonly wordBasedSuggestions?: () => EditorOptions['wordBasedSuggestions']
}

const maxWords = 100, maxWordLength = 128

/**
 * Monaco stops at the first provider group with results, even when none match the prefix.
 * Add plain words to the SQL provider's own list after ranking it, before marking it for Smart Enter.
 */
export function appendDocumentWords(monaco: typeof Monaco, suggestions: Monaco.languages.CompletionItem[], context: WordContext): void {
  const mode = context.wordBasedSuggestions?.()
  if (!mode || mode === 'off') return
  const { model, position, text, documents } = context
  const word = model.getWordAtPosition(position)
  if (!word || word.startColumn === position.column || word.word.length > maxWordLength || !documents.languageContext(model)) return
  const prefix = word.word.slice(0, position.column - word.startColumn).toLowerCase()
  const insert = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: position.column }
  const range = { insert, replace: { ...insert, endColumn: word.endColumn } }
  // Monaco scores case and prefix before sortText. A plain word such as "selected" would
  // outrank SELECT for "sel". Both providers recheck as the prefix grows, including cache hits.
  const seen = new Set([word.word.toLowerCase()])
  for (const suggestion of suggestions) {
    const label = typeof suggestion.label === 'string' ? suggestion.label : suggestion.label.label
    const name = label.replace(/^[["`]|[\]"`]$/g, '').toLowerCase()
    const filter = suggestion.filterText?.toLowerCase()
    if (name.startsWith(prefix) || filter?.startsWith(prefix)) return
    seen.add(name)
    if (filter) seen.add(filter)
  }
  let count = 0
  const collect = (source: string) => {
    const words = /[\p{L}\p{M}\p{N}_]+/gu
    for (let match; (match = words.exec(source));) {
      const candidate = match[0]
      if (candidate.length <= prefix.length || candidate.length > maxWordLength) continue
      const key = candidate.toLowerCase()
      if (!key.startsWith(prefix) || seen.has(key) || !/[\p{L}_]/u.test(candidate)) continue
      seen.add(key)
      suggestions.push({ label: candidate, kind: monaco.languages.CompletionItemKind.Text, insertText: candidate, sortText: 'z:' + key, range })
      if (++count >= maxWords) break
    }
  }
  collect(text)
  if (mode !== 'matchingDocuments' || count >= maxWords) return

  // Share one extra language-service document's budget across other queries. Only read complete models,
  // never a truncated identifier, a non-query editor or a combined Cross-Engine file.
  let remaining = languageLimits.documentCharacters
  const language = model.getLanguageId()
  for (const tab of documents.getSnapshot().documents) {
    if (!isQueryDocument(tab) || tab.crossView === 'file') continue
    const other = tab.multiMode === 'cross' && language !== 'sql' ? documents.getSecondaryModel(tab.id) : documents.getModel(tab.id)
    if (!other || other === model || other.isDisposed() || other.getLanguageId() !== language || other.getValueLength() > remaining) continue
    const source = other.getValue()
    remaining -= source.length
    collect(source)
    if (!remaining || count >= maxWords) break
  }
}
