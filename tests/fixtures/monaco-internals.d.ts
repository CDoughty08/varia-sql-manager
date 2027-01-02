// Monaco modules tests import below its public API, which ships no types for them: only what the tests use.
declare module 'monaco-editor/editor/contrib/snippet/browser/snippetParser.js' {
  export class Marker { toString(): string }
  export class Placeholder extends Marker { readonly index: number; readonly isFinalTabstop: boolean }
  export class Variable extends Marker { readonly name: string }
  export class TextmateSnippet extends Marker { readonly placeholders: Placeholder[]; readonly children: Marker[] }
  export class SnippetParser { parse(value: string, insertFinalTabstop?: boolean, enforceFinalTabstop?: boolean): TextmateSnippet }
}
declare module 'monaco-editor/editor/common/services/editorBaseApi.js' {
  export const KeyMod: { readonly CtrlCmd: number; readonly Shift: number; readonly Alt: number; readonly WinCtrl: number }
}
declare module 'monaco-editor/editor/common/standalone/standaloneEnums.js' {
  export const KeyCode: Readonly<Record<string, number>>
}
declare module 'monaco-editor/base/common/uri.js' {
  export const URI: typeof import('monaco-editor/editor/editor.api.js').Uri
}

declare module 'monaco-editor/base/common/keyCodes.js' {
  export function KeyChord(firstPart: number, secondPart: number): number
}
declare module 'monaco-editor/editor/common/core/range.js' {
  export class Range {
    constructor(startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number)
    readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber: number; readonly endColumn: number
  }
}
declare module 'monaco-editor/editor/common/model/pieceTreeTextBuffer/pieceTreeTextBufferBuilder.js' {
  import type { Range } from 'monaco-editor/editor/common/core/range.js'
  export interface PieceTreeTextBuffer {
    getLineCount(): number
    getLineContent(lineNumber: number): string
    getValueInRange(range: Range): string
    getValueLengthInRange(range: Range): number
    getLinesContent(): string[]
    applyEdits(operations: { range: Range; text: string }[], recordTrimAutoWhitespace: boolean, computeUndoEdits: boolean): { reverseEdits: { range: Range }[] | null }
  }
  export class PieceTreeTextBufferBuilder {
    acceptChunk(chunk: string): void
    finish(normalizeEOL?: boolean): { create(defaultEOL: number): { textBuffer: PieceTreeTextBuffer } }
  }
}
declare module 'monaco-editor/editor/common/core/wordHelper.js' {
  export const DEFAULT_WORD_REGEXP: RegExp
  export function getWordAtText(column: number, wordDefinition: RegExp, text: string, textOffset: number): { word: string; startColumn: number; endColumn: number } | null
}
declare module 'monaco-editor/editor/common/diff/linesDiffComputers.js' {
  import type { Range } from 'monaco-editor/editor/common/core/range.js'
  interface Lines { readonly startLineNumber: number; readonly endLineNumberExclusive: number }
  interface LinesDiffComputer {
    computeDiff(original: readonly string[], modified: readonly string[], options: { ignoreTrimWhitespace: boolean; maxComputationTimeMs: number; computeMoves: boolean }):
      { readonly changes: readonly { readonly original: Lines; readonly modified: Lines; readonly innerChanges?: readonly { readonly originalRange: Range & { delta(lines: number): Range } }[] }[] }
  }
  export const linesDiffComputers: { getDefault(): LinesDiffComputer }
}
declare module 'monaco-editor/editor/common/tokens/lineTokens.js' {
  export class LineTokens { static createFromTextAndMetadata(data: readonly { text: string; metadata: number }[], decoder: undefined): LineTokens }
}
declare module 'monaco-editor/editor/common/viewModel/inlineDecorations.js' {
  import type { Range } from 'monaco-editor/editor/common/core/range.js'
  export class InlineDecoration { constructor(range: Range, inlineClassName: string, type: number) }
}
declare module 'monaco-editor/editor/browser/widget/diffEditor/components/diffEditorViewZones/renderLines.js' {
  import type { LineTokens } from 'monaco-editor/editor/common/tokens/lineTokens.js'
  import type { InlineDecoration } from 'monaco-editor/editor/common/viewModel/inlineDecorations.js'
  export class LineSource { constructor(lineTokens: readonly LineTokens[]) }
  export class RenderOptions {
    constructor(tabSize: number, fontInfo: object, disableMonospaceOptimizations: boolean, typicalHalfwidthCharacterWidth: number, scrollBeyondLastColumn: number, lineHeight: number, lineDecorationsWidth: number,
      stopRenderingLineAfter: number, renderWhitespace: string, renderControlCharacters: boolean, fontLigatures: string, verticalScrollbarSize: number)
  }
  export function renderLines(source: LineSource, options: RenderOptions, decorations: readonly InlineDecoration[], domNode: HTMLElement): void
}
