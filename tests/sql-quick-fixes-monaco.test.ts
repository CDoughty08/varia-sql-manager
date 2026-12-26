// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'
import { stylesheetRules } from './fixtures/css-rules'
import { applySingleUndoEdit, computeMinimalTextEdit, SqlQuickFixService, quickFixExpandStarConfirmCommand } from '../src/renderer/src/editor/sql-quick-fixes'

let monaco: LoadedMonaco['monaco']

beforeAll(async () => {
  monaco = (await loadMonaco()).monaco
}, 120_000)

it('routes a local wildcard through the registered command and undoes it as one model operation', async () => {
  const sql = 'SELECT x.* FROM (SELECT 1 AS [Order], 2 AS qty) AS x'
  const host = document.createElement('div')
  document.body.append(host)
  const model = monaco.editor.createModel(sql, 'sql')
  const editor = monaco.editor.create(host, { model, dimension: { width: 720, height: 240 }, minimap: { enabled: false } })
  const service = new SqlQuickFixService({
    monaco, api: {},
    documents: {
      get: () => undefined, getModel: () => model,
      languageContext: () => ({ documentId: 'doc', provider: 'sqlserver', database: 'db' })
    },
    connections: { get: () => undefined, isLive: () => false, subscribe: () => () => {} }
  })
  try {
    const result = await service.provideCodeActions(model, new monaco.Range(1, 8, 1, 11), {} as never,
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) })
    const command = result.actions[0].command!
    expect(command.id).toBe(quickFixExpandStarConfirmCommand)
    editor.trigger('keyboard', command.id, command.arguments![0])
    await vi.waitFor(() => expect(model.getValue()).toBe('SELECT x.[Order], x.qty FROM (SELECT 1 AS [Order], 2 AS qty) AS x'))
    await model.undo()
    expect(model.getValue()).toBe(sql)
    expect(model.canUndo()).toBe(false)
    result.dispose()
  } finally {
    service.dispose()
    editor.dispose()
    model.dispose()
    host.remove()
  }
})

it('heads the problem panel with its count alone, never the model\'s internal address', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const model = monaco.editor.createModel('SELECT nope', 'sql', monaco.Uri.parse('varia:///83f9d74a-9cb6-4215-a90b-642ad9253e0b'))
  const editor = monaco.editor.create(host, { model, dimension: { width: 720, height: 240 }, minimap: { enabled: false } })
  try {
    monaco.editor.setModelMarkers(model, 'test', [{ severity: monaco.MarkerSeverity.Error, message: 'Invalid column name.', startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 12 }])
    await editor.getAction('editor.action.marker.next')!.run()
    await vi.waitFor(() => expect(host.querySelector('.peekview-title .dirname')?.textContent).toContain('1 of 1'))
    const hides = stylesheetRules().find(rule => rule.selector.endsWith('.peekview-title .filename') && rule.declarations.some(item => item.property === 'display' && item.value === 'none'))!
    // The style names Monaco's own parts: they still hold the address, and only in this panel.
    expect([...host.querySelectorAll(hides.selector)].map(part => part.textContent)).toEqual(['83f9d74a-9cb6-4215-a90b-642ad9253e0b'])
  } finally {
    editor.dispose()
    model.dispose()
    host.remove()
  }
})

describe('SqlQuickFixService real Monaco model UTF-16 surrogate pair safety (PR #1001 MF6)', () => {
  it('never splits emoji surrogate pairs on SELECT [🍕] FROM dbo.T AS [🍔]', () => {
    const initial = 'SELECT [🍕] FROM dbo.T AS [🍔]'
    const target = 'SELECT [🍕] FROM dbo.T [🍔]'
    const model = monaco.editor.createModel(initial, 'sql')
    try {
      const edit = computeMinimalTextEdit(model, initial, target)
      expect(edit).toBeDefined()
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), edit!)).toBe('applied')
      expect(model.getValue()).toBe(target)

      // Also verify an adjacent emoji swap sharing the high surrogate 0xD83C (🍕 -> 🍔)
      const swapFrom = 'SELECT [🍕] FROM dbo.T AS [🍔]'
      const swapTo = 'SELECT [🍔] FROM dbo.T AS [🍔]'
      model.setValue(swapFrom)
      const swapEdit = computeMinimalTextEdit(model, swapFrom, swapTo)
      expect(swapEdit).toBeDefined()
      expect(swapEdit!.text).toBe('🍔')
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), swapEdit!)).toBe('applied')
      expect(model.getValue()).toBe(swapTo)
    } finally {
      model.dispose()
    }
  })

  it('never splits CJK Extension B surrogate pairs on SELECT 𠀀 FROM dbo.T 𠀁', () => {
    const initial = 'SELECT 𠀀 FROM dbo.T 𠀁'
    const target = 'SELECT 𠀀 FROM dbo.T AS 𠀁'
    const model = monaco.editor.createModel(initial, 'sql')
    try {
      const edit = computeMinimalTextEdit(model, initial, target)
      expect(edit).toBeDefined()
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), edit!)).toBe('applied')
      expect(model.getValue()).toBe(target)

      // Adjacent CJK Ext-B substitution sharing high surrogate 0xD840 (𠀀 -> 𠀁)
      const swapFrom = 'SELECT 𠀀 FROM dbo.T 𠀁'
      const swapTo = 'SELECT 𠀁 FROM dbo.T 𠀁'
      model.setValue(swapFrom)
      const swapEdit = computeMinimalTextEdit(model, swapFrom, swapTo)
      expect(swapEdit).toBeDefined()
      expect(swapEdit!.text).toBe('𠀁')
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), swapEdit!)).toBe('applied')
      expect(model.getValue()).toBe(swapTo)
    } finally {
      model.dispose()
    }
  })

  it('PR1001 R2 SF7: exercises suffix-extension loop on Qualify repros ([🍕]->[🍔].[🍕], 𠀀->𠀁.𠀀) and CRLF boundaries', () => {
    const model = monaco.editor.createModel('SELECT [🍕] FROM dbo.T AS [🍔]', 'sql')
    try {
      // 1. Qualify repro: prefix matches through high surrogate 0xD83C and origEnd lands on low surrogate 0xDF55 of 🍕
      const qEmojiOrig = 'SELECT [🍕] FROM dbo.T AS [🍔]'
      const qEmojiNext = 'SELECT [🍔].[🍕] FROM dbo.T AS [🍔]'
      model.setValue(qEmojiOrig)
      const qEmojiEdit = computeMinimalTextEdit(model, qEmojiOrig, qEmojiNext)!
      expect(qEmojiEdit).toBeDefined()
      // Edit text must contain intact surrogate pairs (no unpaired high/low surrogates)
      expect(qEmojiEdit.text).toBe('🍔].[🍕')
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), qEmojiEdit)).toBe('applied')
      expect(model.getValue()).toBe(qEmojiNext)

      // 2. Qualify repro: CJK Ext-B (𠀀 = D840 DC00, 𠀁 = D840 DC01)
      const qCjkOrig = 'SELECT 𠀀 FROM T 𠀁'
      const qCjkNext = 'SELECT 𠀁.𠀀 FROM T 𠀁'
      model.setValue(qCjkOrig)
      const qCjkEdit = computeMinimalTextEdit(model, qCjkOrig, qCjkNext)!
      expect(qCjkEdit).toBeDefined()
      expect(qCjkEdit.text).toBe('𠀁.𠀀')
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), qCjkEdit)).toBe('applied')
      expect(model.getValue()).toBe(qCjkNext)

      // 3. Genuine CRLF-boundary case: origEnd/nextEnd lands between \r and \n and must extend to preserve CRLF pair
      model.setEOL(monaco.editor.EndOfLineSequence.CRLF)
      const crlfOrig = 'SELECT 1\r\nSELECT 2'
      const crlfNext = 'SELECT 1\r\n\r\nSELECT 2'
      model.setValue(crlfOrig)
      const crlfInsertEdit = computeMinimalTextEdit(model, crlfOrig, crlfNext)!
      expect(crlfInsertEdit).toBeDefined()
      expect(applySingleUndoEdit(monaco, model, model.getVersionId(), crlfInsertEdit)).toBe('applied')
      expect(model.getValue()).toBe(crlfNext)

      // CRLF -> LF boundary: suffix matches \n while preceding char is \r, exercising splitsCrlf extension loop
      const crlfToLfOrig = 'SELECT 1\r\nSELECT 2'
      const crlfToLfNext = 'SELECT 1\nSELECT 2'
      const crlfToLfEdit = computeMinimalTextEdit(model, crlfToLfOrig, crlfToLfNext)!
      expect(crlfToLfEdit).toBeDefined()
      expect(crlfToLfEdit.text).toBe('\n')
      expect(crlfToLfEdit.range.startLineNumber).toBe(1)
      expect(crlfToLfEdit.range.endLineNumber).toBe(2)
      expect(crlfToLfEdit.range.endColumn).toBe(1)

      // LF -> CRLF boundary: nextEnd lands on \n preceded by \r in nextText, exercising nextAt splitsCrlf branch
      const lfToCrlfEdit = computeMinimalTextEdit(model, crlfToLfNext, crlfToLfOrig)!
      expect(lfToCrlfEdit).toBeDefined()
      expect(lfToCrlfEdit.text).toBe('\r\n')
    } finally {
      model.dispose()
    }
  })
})
