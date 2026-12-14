import { PieceTreeTextBufferBuilder } from 'monaco-editor/editor/common/model/pieceTreeTextBuffer/pieceTreeTextBufferBuilder.js'
import { Range } from 'monaco-editor/editor/common/core/range.js'
import type { editor } from 'monaco-editor'
import type { TextSelection } from '../../../src/renderer/src/editor/text-ops'

/**
 * Builds a realistic 10,000-line T-SQL script (< 250,000 chars, inside the `AUTO_FORMAT_MAX_CHARS` gate):
 * 1,000 batches × 10 lines each with casing/spacing drift vs. realistic Calm Pro formatted output.
 */
export function buildRealistic10kFixture(): {
  readonly unformatted: string
  readonly formatted: string
  readonly lineCount: number
} {
  const unformattedBlocks: string[] = []
  const formattedBlocks: string[] = []
  const batchCount = 1_000
  for (let i = 0; i < batchCount; i++) {
    unformattedBlocks.push([
      `-- Batch ${i}`,
      'select',
      `    o.OrderId,`,
      `    o.CustomerId,`,
      `    o.TotalAmount`,
      `from dbo.Orders as o`,
      `where o.Status = 'Open'`,
      `    and o.OrderId > ${i};`,
      'go',
      ''
    ].join('\n'))
    formattedBlocks.push([
      `-- Batch ${i}`,
      'SELECT',
      `    o.OrderId,`,
      `    o.CustomerId,`,
      `    o.TotalAmount`,
      `FROM dbo.Orders AS o`,
      `WHERE o.Status = 'Open'`,
      `    AND o.OrderId > ${i};`,
      'GO',
      ''
    ].join('\n'))
  }
  const unformatted = unformattedBlocks.join('\n')
  const formatted = formattedBlocks.join('\n')
  return {
    unformatted,
    formatted,
    lineCount: unformatted.split('\n').length
  }
}

/**
 * Creates a real Monaco PieceTree-backed model paired with a mounted editor stub that runs
 * `executeEdits`, `pushUndoStop`, and `setSelections` identically to the production Monaco editor.
 */
export function createMountedBenchEditor(initial: string) {
  const builder = new PieceTreeTextBufferBuilder()
  builder.acceptChunk(initial)
  const buffer = builder.finish(true).create(1).textBuffer
  let altVersion = 1
  let selections: TextSelection[] = [
    { selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }
  ]

  const applyEditsToBuffer = (
    edits: readonly { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]
  ) => {
    buffer.applyEdits(
      edits.map(e => ({
        range: new Range(e.range.startLineNumber, e.range.startColumn, e.range.endLineNumber, e.range.endColumn),
        text: e.text
      })),
      false,
      true
    )
    altVersion++
  }

  const model = {
    isDisposed: () => false,
    getLanguageId: () => 'sql',
    getAlternativeVersionId: () => altVersion,
    getOptions: () => ({ indentSize: 4, insertSpaces: true }),
    getEOL: () => '\n',
    getLineCount: () => buffer.getLineCount(),
    getLineContent: (lineNumber: number) => buffer.getLineContent(lineNumber),
    getValue: () => buffer.getLinesContent().join('\n'),
    getValueLength: () => buffer.getValueLengthInRange(
      new Range(1, 1, buffer.getLineCount(), buffer.getLineContent(buffer.getLineCount()).length + 1)
    ),
    pushStackElement: () => {},
    pushEditOperations: (_before: unknown, edits: readonly { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
      applyEditsToBuffer(edits)
      return null
    }
  } as unknown as editor.ITextModel

  const mountedEditor = {
    getModel: () => model,
    getRawOptions: () => ({ readOnly: false }),
    getSelection: () => {
      const first = selections[0]!
      return {
        ...first,
        isEmpty: () =>
          first.selectionStartLineNumber === first.positionLineNumber
          && first.selectionStartColumn === first.positionColumn
      }
    },
    getSelections: () => selections,
    setSelections: (next: readonly TextSelection[]) => {
      selections = next.length > 0 ? [...next] : selections
    },
    pushUndoStop: () => {},
    executeEdits: (_source: string, edits: readonly { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
      applyEditsToBuffer(edits)
      return true
    }
  } as unknown as editor.IStandaloneCodeEditor

  const editLine = (lineNumber: number, nextLineText: string) => {
    const curLen = buffer.getLineContent(lineNumber).length
    applyEditsToBuffer([{ range: { startLineNumber: lineNumber, startColumn: 1, endLineNumber: lineNumber, endColumn: curLen + 1 }, text: nextLineText }])
  }

  return { model, editor: mountedEditor, editLine }
}
