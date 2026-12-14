// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from 'vitest'
import { loadMonaco, type LoadedMonaco } from './fixtures/monaco-runtime'
import { applySingleUndoEdit, computeMinimalTextEdit } from '../src/renderer/src/editor/sql-quick-fixes'

let monaco: LoadedMonaco['monaco']

beforeAll(async () => {
  monaco = (await loadMonaco()).monaco
}, 30_000)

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
})
