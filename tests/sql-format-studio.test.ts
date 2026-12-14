// @vitest-environment happy-dom
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  buildAttributedDiff,
  BUILT_IN_FORMAT_PROFILES,
  defaultEnabledStyleClasses,
  defaultScopedDefaults,
  defaultSqlFormatStyleOptions,
  ESSENTIAL_FORMAT_RULES,
  evaluateRuleEnablement,
  FORMAT_RULE_UI_BY_KEY,
  FORMAT_RULES,
  FORMAT_RULES_BY_KEY,
  formattingReportBadgeCount,
  isRuleModifiedFromBase,
  previewLinesMatchingRule,
  resetRuleAgainstBase,
  resolveProfile,
  toggleRuleDialectSplit,
  type FormatSqlResult,
  type SplitValueCache,
  type SqlFormatProfile,
  type SqlFormatStyleOptions
} from '../src/shared/formatting'
import { defaultSettings } from '../src/shared/settings/catalog'
import { sqlFormattingSettings, sqlFormatBehaviorFromSettings } from '../src/shared/settings/sql-formatting'
import { FormatProfileWidget } from '../src/renderer/src/editor/FormatProfileWidget'
import {
  clampSelectionsToText,
  SqlFormattingService,
  type ActiveTabProfileResolution,
  type SqlFormattingApi
} from '../src/renderer/src/services/sql-formatting'
import SqlFormattingPreview from '../src/renderer/src/settings/SqlFormattingPreview'
import SqlFormattingStudio from '../src/renderer/src/settings/SqlFormattingStudio'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import {
  advancePastLeadingSemicolonsAndWhitespace,
  isMonotonicStatementStart,
  queryContribution
} from '../src/renderer/src/contributions/query'
import { googleSqlLanguageId } from '../src/renderer/src/languages/googlesql'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { QueryDocument } from '../src/renderer/src/documents'
import type { editor } from 'monaco-editor'

describe('SQL Formatter Studio catalog, enablement, split cache, reset & Caret Picker', () => {
  it('exposes exactly 12 Essentials rules and UI metadata + Before/After snippets for every rule', () => {
    expect(ESSENTIAL_FORMAT_RULES).toHaveLength(12)
    for (const meta of FORMAT_RULES) {
      const ui = FORMAT_RULE_UI_BY_KEY[meta.key]
      expect(ui, meta.key).toBeDefined()
      expect(ui.label.length, meta.key).toBeGreaterThan(2)
      expect(ui.beforeSnippet.length, meta.key).toBeGreaterThan(0)
      expect(ui.afterSnippet.length, meta.key).toBeGreaterThan(0)
    }
    // Engine Behavior settings are 10 explicit settings outside profiles.
    expect(sqlFormattingSettings).toHaveLength(10)
    const defaults = Object.fromEntries(sqlFormattingSettings.map(s => [s.key, s.default]))
    expect(sqlFormatBehaviorFromSettings(defaults)).toEqual({
      parseFailurePolicy: 'skipStatement',
      verifyFormattingOutput: true,
      lintOnlyMode: false,
      confirmRewriteDiff: false,
      formatOnSave: false,
      formatOnPaste: false,
      formatOnExecute: false,
      trimTrailingWhitespace: true,
      insertFinalNewline: true,
      lineEndings: 'preserve'
    })
  })

  it('evaluates all explicit dialect-aware UI enablement dependencies and scope pills', () => {
    const base = defaultSqlFormatStyleOptions
    const classes = defaultEnabledStyleClasses

    // 1. alignOnEquals: active under nlBeforeOn === 'on' OR River
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.alignOnEquals, base, classes, 'all').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.alignOnEquals, { ...base, nlBeforeOn: 'on' }, classes, 'all').enabled).toBe(true)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.alignOnEquals, { ...base, clauseAlign: 'river' }, classes, 'all').enabled).toBe(true)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.alignOnEquals, { ...base, clauseAlign: 'riverIndent' }, classes, 'all').enabled).toBe(true)

    // 2. colAliasAs: disabled on T-SQL under colAliasStyle === 'equalsLeft' (BQ remains active with BQ only pill!)
    const eqLeft: SqlFormatStyleOptions = { ...base, colAliasStyle: 'equalsLeft' }
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.colAliasAs, eqLeft, classes, 'tsql').enabled).toBe(false)
    const eqLeftAll = evaluateRuleEnablement(FORMAT_RULES_BY_KEY.colAliasAs, eqLeft, classes, 'all')
    expect(eqLeftAll.enabled).toBe(true)
    expect(eqLeftAll.scopePill).toBe('BQ only')

    // 3. indentJoin, indentBool, nlAfterSelect disabled under River
    const river: SqlFormatStyleOptions = { ...base, clauseAlign: 'river' }
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.indentJoin, river, classes, 'all').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.indentBool, river, classes, 'all').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.nlAfterSelect, river, classes, 'all').enabled).toBe(false)

    // 4. bracketSchema / bracketTableCol / bracketAlias active under sqlBrackets === 'always'
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketSchema, base, classes, 'all').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketTableCol, base, classes, 'all').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketAlias, base, classes, 'all').enabled).toBe(false)
    const alwaysBr: SqlFormatStyleOptions = { ...base, sqlBrackets: 'always' }
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketSchema, alwaysBr, classes, 'all').enabled).toBe(true)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketTableCol, alwaysBr, classes, 'all').enabled).toBe(true)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.bracketAlias, alwaysBr, classes, 'all').enabled).toBe(true)

    // 5. whereAnchor sub-options: enabled whenever ANY applicable dialect has an anchor enabled, with T-SQL only / BQ only pills when split!
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.anchorSpacing, base, classes, 'all').enabled).toBe(false)
    const bqOnlyAnchor: SqlFormatStyleOptions = { ...base, whereAnchor: { tsql: 'preserve', bq: 'TRUE' } }
    const bqSub = evaluateRuleEnablement(FORMAT_RULES_BY_KEY.anchorSpacing, bqOnlyAnchor, classes, 'all')
    expect(bqSub.enabled).toBe(true)
    expect(bqSub.scopePill).toBe('BQ only')

    const tsqlOnlyAnchor: SqlFormatStyleOptions = { ...base, whereAnchor: { tsql: '1=1', bq: 'preserve' } }
    const tsqlSub = evaluateRuleEnablement(FORMAT_RULES_BY_KEY.whereAnchorScope, tsqlOnlyAnchor, classes, 'all')
    expect(tsqlSub.enabled).toBe(true)
    expect(tsqlSub.scopePill).toBe('T-SQL only')

    // Unsplit whereAnchor: 'TRUE' is BQ-only (no-op on T-SQL)
    const trueAnchor: SqlFormatStyleOptions = { ...base, whereAnchor: 'TRUE' }
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.whereAnchorOrPolicy, trueAnchor, classes, 'tsql').enabled).toBe(false)
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.whereAnchorOrPolicy, trueAnchor, classes, 'all').scopePill).toBe('BQ only')

    // Layout master class OFF disables layout-dependent rules
    expect(evaluateRuleEnablement(FORMAT_RULES_BY_KEY.colLayout, base, { ...classes, layout: false }, 'all').enabled).toBe(false)
  })

  it('caches per-profile T|BQ split values so collapsing and re-expanding preserves the BQ value', () => {
    const cache: SplitValueCache = new Map()
    // Start split with different tsql & bq values
    const collapsed = toggleRuleDialectSplit('custom-1', 'indentSize', { tsql: 4, bq: 2 }, cache)
    expect(collapsed).toBe(4)
    // Re-expand -> restores cached BQ value (2), even if user tweaked unified value to 3!
    const expanded = toggleRuleDialectSplit('custom-1', 'indentSize', 3, cache)
    expect(expanded).toEqual({ tsql: 3, bq: 2 })
    // Separate profile has its own independent cache
    const otherExpanded = toggleRuleDialectSplit('custom-2', 'indentSize', 4, cache)
    expect(otherExpanded).toEqual({ tsql: 4, bq: 4 })
  })

  it('compares modified state and resets individual rules against the profile own extends base', () => {
    const child: SqlFormatProfile = {
      id: 'my-river',
      name: 'My River',
      baseVersion: 1,
      extends: 'river',
      overrides: { indentSize: 2 }
    }
    const all = [...BUILT_IN_FORMAT_PROFILES, child]
    const resolved = resolveProfile(child.id, all)
    // clauseAlign='river' comes from `extends: 'river'` -> NOT modified relative to own base!
    expect(isRuleModifiedFromBase(child, 'clauseAlign', resolved.options.clauseAlign, all)).toBe(false)
    // indentSize=2 differs from river's base (4) -> IS modified!
    expect(isRuleModifiedFromBase(child, 'indentSize', resolved.options.indentSize, all)).toBe(true)

    const reset = resetRuleAgainstBase(child, 'indentSize', all)
    expect(reset.overrides.indentSize).toBeUndefined()
    expect(resolveProfile(reset.id, [...BUILT_IN_FORMAT_PROFILES, reset]).options.indentSize).toBe(4)
  })

  it('produces diff rule attribution, hover preview line matches, and report badge count', () => {
    const source = "select o.Id from dbo.Orders o where o.Status != 'Void'"
    const formatted = "SELECT\n    o.Id\nFROM dbo.Orders AS o\nWHERE 1 = 1\n    AND o.Status <> 'Void';"
    const diff = buildAttributedDiff(source, formatted, { ...defaultSqlFormatStyleOptions, whereAnchor: '1=1' }, 'tsql')
    const whereLine = diff.find(d => d.kind === 'added' && d.text.includes('WHERE 1 = 1'))
    expect(whereLine?.attributedRules).toContain('whereAnchor')
    const neqLine = diff.find(d => d.kind === 'added' && d.text.includes('<>'))
    expect(neqLine?.attributedRules).toContain('inequalityOp')
    expect(neqLine?.attributedRules).toContain('semicolons')

    const matched = previewLinesMatchingRule(formatted, 'whereAnchor')
    expect(matched.has(4)).toBe(true)

    expect(formattingReportBadgeCount({
      verified: false,
      idempotent: true,
      changed: false,
      wouldChange: false,
      lintOnly: false,
      aborted: true,
      abortReason: 'Token mismatch',
      linesOverWidth: 2,
      changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
      inactiveRules: [{ rule: 'qualifyColumns', reason: 'requiresMetadata' }],
      conflicts: [],
      skippedSpans: [],
      ambiguousColumns: [],
      directivesSeen: [],
      sentinelsMasked: 0
    })).toBe(4)
  })

  it('FormatProfileWidget anchors at caret, pre-selects active profile, and handles Arrow/Tab/Enter/Shift+Enter', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const addContentWidget = vi.fn()
    const removeContentWidget = vi.fn()
    const focus = vi.fn()
    const fakeEditor = {
      getPosition: () => ({ lineNumber: 5, column: 12 }),
      getContainerDomNode: () => container,
      addContentWidget,
      removeContentWidget,
      focus,
      onDidChangeCursorPosition: () => ({ dispose: () => {} })
    } as unknown as editor.IStandaloneCodeEditor

    const resolution: ActiveTabProfileResolution = {
      dialect: 'tsql',
      profileId: 'river',
      profileName: 'SQL River',
      source: 'connection',
      resolved: resolveProfile('river', BUILT_IN_FORMAT_PROFILES),
      connectionKey: 'sql:prod-01',
      folderResolution: null
    }

    const onFormat = vi.fn()
    const onSetDefault = vi.fn()
    const onOpenStudio = vi.fn()
    const widget = new FormatProfileWidget(fakeEditor, {
      resolution,
      profiles: BUILT_IN_FORMAT_PROFILES,
      hasSelection: false,
      onFormat,
      onSetDefault,
      onOpenStudio
    })

    expect(addContentWidget).toHaveBeenCalledWith(widget)
    expect(widget.getPosition()?.position).toEqual({ lineNumber: 5, column: 12 })
    // Pre-selects resolved profile ('river') and displays resolution scope
    expect(widget.getSelectedProfileId()).toBe('river')
    expect(widget.getDomNode().textContent).toContain('Connection default')

    // ArrowDown moves to 'compact', Tab cycles scope from connection -> dialect
    widget.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(widget.getSelectedProfileId()).toBe('compact')
    expect(widget.getTargetScope()).toBe('connection')
    widget.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(widget.getTargetScope()).toBe('dialect')

    // Shift+Enter sets default at chosen scope ('dialect')
    widget.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    expect(onSetDefault).toHaveBeenCalledWith('compact', 'dialect')
    expect(removeContentWidget).toHaveBeenCalledWith(widget)

    // New widget: plain Enter formats with selected profile
    const widget2 = new FormatProfileWidget(fakeEditor, {
      resolution,
      profiles: BUILT_IN_FORMAT_PROFILES,
      hasSelection: false,
      onFormat,
      onSetDefault,
      onOpenStudio
    })
    widget2.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onFormat).toHaveBeenCalledWith('river')
    container.remove()
  })

  it('FormatProfileWidget disposes on model change, editor dispose, widget blur, and S Studio shortcut (M4)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const resolution: ActiveTabProfileResolution = {
      dialect: 'tsql',
      profileId: 'varia-calm',
      profileName: 'Calm Pro',
      source: 'global',
      resolved: resolveProfile('varia-calm', BUILT_IN_FORMAT_PROFILES),
      connectionKey: null,
      folderResolution: null
    }

    const createEditorMock = () => {
      let onModel: (() => void) | undefined
      let onDispose: (() => void) | undefined
      let onBlur: (() => void) | undefined
      const removeContentWidget = vi.fn()
      const fakeEditor = {
        getPosition: () => ({ lineNumber: 1, column: 1 }),
        getContainerDomNode: () => container,
        addContentWidget: vi.fn(),
        removeContentWidget,
        focus: vi.fn(),
        onDidChangeCursorPosition: () => ({ dispose: () => {} }),
        onDidChangeModel: (cb: () => void) => { onModel = cb; return { dispose: () => {} } },
        onDidDispose: (cb: () => void) => { onDispose = cb; return { dispose: () => {} } },
        onDidBlurEditorWidget: (cb: () => void) => { onBlur = cb; return { dispose: () => {} } }
      } as unknown as editor.IStandaloneCodeEditor
      return { fakeEditor, removeContentWidget, triggerModel: () => onModel?.(), triggerDispose: () => onDispose?.(), triggerBlur: () => onBlur?.() }
    }

    // 1. Disposes on onDidChangeModel
    const m1 = createEditorMock()
    const w1 = new FormatProfileWidget(m1.fakeEditor, {
      resolution, profiles: BUILT_IN_FORMAT_PROFILES, hasSelection: false,
      onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio: vi.fn()
    })
    m1.triggerModel()
    expect(m1.removeContentWidget).toHaveBeenCalledWith(w1)

    // 2. Disposes on onDidDispose
    const m2 = createEditorMock()
    const w2 = new FormatProfileWidget(m2.fakeEditor, {
      resolution, profiles: BUILT_IN_FORMAT_PROFILES, hasSelection: false,
      onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio: vi.fn()
    })
    m2.triggerDispose()
    expect(m2.removeContentWidget).toHaveBeenCalledWith(w2)

    // 3. Disposes on onDidBlurEditorWidget when focus is outside widget
    const m3 = createEditorMock()
    const w3 = new FormatProfileWidget(m3.fakeEditor, {
      resolution, profiles: BUILT_IN_FORMAT_PROFILES, hasSelection: false,
      onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio: vi.fn()
    })
    document.body.focus()
    m3.triggerBlur()
    await Promise.resolve()
    expect(m3.removeContentWidget).toHaveBeenCalledWith(w3)

    // 4. Pressing 's' opens Formatter Studio and disposes
    const m4 = createEditorMock()
    const onOpenStudio = vi.fn()
    const w4 = new FormatProfileWidget(m4.fakeEditor, {
      resolution, profiles: BUILT_IN_FORMAT_PROFILES, hasSelection: false,
      onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio
    })
    w4.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }))
    expect(onOpenStudio).toHaveBeenCalledTimes(1)
    expect(m4.removeContentWidget).toHaveBeenCalledWith(w4)
    container.remove()
  })

  it('buildAttributedDiff respects enabledClasses.casing and attributes opSpacing, bqTypeAliases, bqStringQuotes, forceBeginEnd (L2)', () => {
    // Casing class OFF: must NOT attribute kwCase!
    const noCaseDiff = buildAttributedDiff(
      'select a=1',
      'select a = 1',
      defaultSqlFormatStyleOptions,
      'tsql',
      undefined,
      { ...defaultEnabledStyleClasses, casing: false }
    )
    const addedNoCase = noCaseDiff.find(d => d.kind === 'added')
    expect(addedNoCase?.attributedRules).not.toContain('kwCase')
    expect(addedNoCase?.attributedRules).toContain('opSpacing')

    // BigQuery type aliases & string quotes
    const bqDiff = buildAttributedDiff(
      'SELECT CAST(x AS INTEGER), "hello"',
      "SELECT CAST(x AS INT64), 'hello'",
      { ...defaultSqlFormatStyleOptions, bqTypeAliases: 'canonical', bqStringQuotes: 'single' },
      'bigquery',
      undefined,
      defaultEnabledStyleClasses
    )
    const addedBq = bqDiff.find(d => d.kind === 'added')
    expect(addedBq?.attributedRules).toContain('bqTypeAliases')
    expect(addedBq?.attributedRules).toContain('bqStringQuotes')

    // T-SQL forceBeginEnd
    const beginDiff = buildAttributedDiff(
      'IF @x = 1 RETURN;',
      'IF @x = 1\nBEGIN\n    RETURN;\nEND;',
      { ...defaultSqlFormatStyleOptions, forceBeginEnd: 'on' },
      'tsql',
      undefined,
      defaultEnabledStyleClasses
    )
    expect(beginDiff.some(d => d.kind === 'added' && d.attributedRules.includes('forceBeginEnd'))).toBe(true)
  })
})

function createFakeModel(initial: string, languageId = 'sql') {
  let value = initial
  let version = 1
  let disposed = false
  const pushEditOperations = vi.fn((_before, edits: { text: string }[]) => {
    if (edits.length > 0) {
      value = edits[0].text
      version += 1
    }
    return null
  })
  const pushStackElement = vi.fn()
  const model = {
    getValue: () => value,
    setValue: (next: string) => { value = next; version += 1 },
    getVersionId: () => version,
    getAlternativeVersionId: () => version,
    isDisposed: () => disposed,
    dispose: () => { disposed = true },
    getLanguageId: () => languageId,
    getOptions: () => ({ indentSize: 4, insertSpaces: true }),
    getFullModelRange: () => {
      const lines = value.split('\n')
      return { startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: (lines[lines.length - 1]?.length ?? 0) + 1 }
    },
    pushEditOperations,
    pushStackElement
  }
  return { model: model as unknown as editor.ITextModel, pushEditOperations, pushStackElement, setValue: (v: string) => { value = v; version += 1 }, markDisposed: () => { disposed = true } }
}

function createFakeCodeEditor(
  initialModel: editor.ITextModel,
  opts: { readOnly?: boolean; optionReadOnly?: boolean; selection?: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } } = {}
) {
  let currentModel: editor.ITextModel | null = initialModel
  let pasteListener: ((e: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } }) => void) | undefined
  const executeEdits = vi.fn((_source: string, edits: { text: string }[]) => {
    if (currentModel && edits.length > 0) {
      currentModel.pushEditOperations([], edits as never, () => null)
    }
    return true
  })
  const pushUndoStop = vi.fn()
  const setSelections = vi.fn()
  let currentSelection = opts.selection
    ? { ...opts.selection, isEmpty: () => opts.selection!.startLineNumber === opts.selection!.endLineNumber && opts.selection!.startColumn === opts.selection!.endColumn }
    : { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1, isEmpty: () => true }
  const ed = {
    getModel: () => currentModel,
    setModel: (next: editor.ITextModel | null) => { currentModel = next },
    getRawOptions: () => ({ readOnly: opts.readOnly ?? false }),
    getOption: (id: number) => id === 94 ? (opts.optionReadOnly ?? false) : undefined,
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    getSelection: () => currentSelection,
    getSelections: () => [{ selectionStartLineNumber: 5, selectionStartColumn: 40, positionLineNumber: 5, positionColumn: 40 }],
    executeEdits,
    pushUndoStop,
    setSelections,
    onDidPaste: (cb: typeof pasteListener) => { pasteListener = cb; return { dispose: () => { pasteListener = undefined } } }
  }
  return {
    editor: ed as unknown as editor.IStandaloneCodeEditor,
    setModel: (next: editor.ITextModel | null) => { currentModel = next },
    setSelection: (sel: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => {
      currentSelection = { ...sel, isEmpty: () => sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn }
    },
    executeEdits,
    setSelections,
    triggerPaste: (range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => pasteListener?.({ range })
  }
}

function makeFormatResult(formattedSql: string, overrides: Partial<FormatSqlResult> = {}): FormatSqlResult {
  const report = {
    verified: true,
    idempotent: true,
    changed: true,
    wouldChange: true,
    lintOnly: false,
    aborted: false,
    linesOverWidth: 0,
    changedTokensByClass: { layout: 1, casing: 1, normalize: 0, rewrite: 0 },
    inactiveRules: [],
    conflicts: [],
    skippedSpans: [],
    ambiguousColumns: [],
    directivesSeen: [],
    sentinelsMasked: 0,
    ...(overrides.report ?? {})
  }
  return {
    dialect: 'sqlserver',
    formattedSql,
    changed: true,
    wouldChange: true,
    aborted: false,
    ...overrides,
    report
  }
}

function makeSettings(overrides: Record<string, unknown> = {}) {
  const values = { ...defaultSettings, ...overrides }
  return { getSnapshot: () => ({ values, revision: 1, loaded: true }) }
}

describe('SqlFormattingService guards, hooks, Rewrite confirmation & selection clamping (C1, H2, H3, M3, L3, L4)', () => {
  it('guards against cross-tab model switches at every post-await boundary (C1)', async () => {
    const m1 = createFakeModel('select 1')
    const m2 = createFakeModel('select 2')
    const ed = createFakeCodeEditor(m1.model)

    // 1. Model switches during formatSql await -> neither model is mutated
    let resolveFormat!: (val: { ok: true; value: FormatSqlResult }) => void
    const formatPromise = new Promise<{ ok: true; value: FormatSqlResult }>(r => { resolveFormat = r })
    const api: SqlFormattingApi = {
      formattingProfiles: {
        listState: async () => ({ ok: true, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })
      } as unknown as SqlFormattingApi['formattingProfiles'],
      formatSql: vi.fn(() => formatPromise)
    }
    const svc = new SqlFormattingService(api, makeSettings())
    const runP = svc.formatDocument(ed.editor, { id: 'tab-1', name: 'Q1', dirty: false, savedVersionId: null, database: 'master' })
    await Promise.resolve()
    await Promise.resolve()
    ed.setModel(m2.model)
    resolveFormat({ ok: true, value: makeFormatResult('SELECT 1;') })
    expect(await runP).toBe(false)
    expect(m1.model.getValue()).toBe('select 1')
    expect(m2.model.getValue()).toBe('select 2')
    expect(ed.executeEdits).not.toHaveBeenCalled()

    // 2. Model switches during resolveStatement await in formatStatementAtCaret -> aborts before formatSql
    const m3 = createFakeModel('select 3')
    const m4 = createFakeModel('select 4')
    const ed2 = createFakeCodeEditor(m3.model)
    let resolveStmt!: (val: { ok: true; value: { primaryRange: { startLine: number; startColumn: number; endLine: number; endColumn: number } } }) => void
    const stmtPromise = new Promise<{ ok: true; value: { primaryRange: { startLine: number; startColumn: number; endLine: number; endColumn: number } } }>(r => { resolveStmt = r })
    const formatSpy = vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 3;') }))
    const svc2 = new SqlFormattingService({
      ...api,
      formatSql: formatSpy,
      resolveStatement: vi.fn(() => stmtPromise) as unknown as SqlFormattingApi['resolveStatement']
    }, makeSettings())
    const stmtRunP = svc2.formatStatementAtCaret(ed2.editor, { id: 'tab-3', name: 'Q3', dirty: false, savedVersionId: null, database: 'master' })
    ed2.setModel(m4.model)
    resolveStmt({ ok: true, value: { primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 8 } } })
    expect(await stmtRunP).toBe(false)
    expect(formatSpy).not.toHaveBeenCalled()
  })

  it('refuses to format read-only editors via rawOptions or EditorOption.readOnly (H3)', async () => {
    const m = createFakeModel('select 1')
    const formatSpy = vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') }))
    const svc = new SqlFormattingService({ formatSql: formatSpy }, makeSettings(), undefined, undefined, undefined, 94)

    const roRaw = createFakeCodeEditor(m.model, { readOnly: true })
    expect(await svc.formatDocument(roRaw.editor, undefined)).toBe(false)
    expect(formatSpy).not.toHaveBeenCalled()

    const roOpt = createFakeCodeEditor(m.model, { optionReadOnly: true })
    expect(await svc.formatDocument(roOpt.editor, undefined)).toBe(false)
    expect(formatSpy).not.toHaveBeenCalled()
  })

  it('formats unmounted background tabs during formatOnSave directly on model without touching active editor (H2)', async () => {
    const bgModel = createFakeModel('select 1')
    const activeModel = createFakeModel('select active')
    const activeEditor = createFakeCodeEditor(activeModel.model)
    const api: SqlFormattingApi = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') }))
    }
    const svc = new SqlFormattingService(api, makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true }))
    const bgDoc: QueryDocument = { id: 'bg-tab', name: 'BG.sql', dirty: true, savedVersionId: null, database: 'master' }

    // Even if a mismatched editor is passed, service ignores it and edits bgModel directly!
    await svc.maybeFormatOnSave(bgDoc, bgModel.model, activeEditor.editor)
    expect(bgModel.model.getValue()).toBe('SELECT 1;')
    expect(bgModel.pushEditOperations).toHaveBeenCalledTimes(1)
    expect(activeModel.model.getValue()).toBe('select active')
    expect(activeEditor.executeEdits).not.toHaveBeenCalled()
  })

  it('handles formatOnPaste, formatOnExecute, lintOnlyMode, hard-abort, and selection clamping (H2, L3)', async () => {
    const notifications = { notify: vi.fn() }
    const m = createFakeModel('select a\nfrom dbo.T\nwhere a = 1\nand b = 2\nand c = 3')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'q1', name: 'Q1', dirty: false, savedVersionId: null, database: 'master' }

    // 1. lintOnlyMode: notifies without mutating model
    const lintSvc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT a FROM dbo.T;') })) },
      makeSettings({ 'textEditor.sqlFormatting.lintOnlyMode': true }),
      notifications
    )
    expect(await lintSvc.formatDocument(ed.editor, doc)).toBe(false)
    expect(ed.executeEdits).not.toHaveBeenCalled()
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info' }))

    // 2. Hard abort: preserves source untouched and notifies error
    notifications.notify.mockClear()
    const abortSvc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('BROKEN', { aborted: true, abortReason: 'Token mismatch' }) })) },
      makeSettings(),
      notifications
    )
    expect(await abortSvc.formatDocument(ed.editor, doc)).toBe(false)
    expect(ed.executeEdits).not.toHaveBeenCalled()
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }))

    // 3. Normal format clamps out-of-bounds selections (line 5 col 40 -> line 1 col 21)
    const okSvc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT a FROM dbo.T;') })) },
      makeSettings({ 'textEditor.sqlFormatting.formatOnPaste': true, 'textEditor.sqlFormatting.formatOnExecute': true }),
      notifications
    )
    expect(await okSvc.formatDocument(ed.editor, doc)).toBe(true)
    expect(ed.setSelections).toHaveBeenCalledWith([{
      selectionStartLineNumber: 1,
      selectionStartColumn: 21,
      positionLineNumber: 1,
      positionColumn: 21
    }])
    expect(clampSelectionsToText(
      [{ selectionStartLineNumber: 10, selectionStartColumn: 99, positionLineNumber: 10, positionColumn: 99 }],
      'SELECT 1;\nSELECT 2;'
    )).toEqual([{ selectionStartLineNumber: 2, selectionStartColumn: 10, positionLineNumber: 2, positionColumn: 10 }])

    // 4. formatOnExecute skips multiMode tabs, formats single-server tabs
    const mExec = createFakeModel('select 9')
    const edExec = createFakeCodeEditor(mExec.model)
    const multiDoc: QueryDocument = { ...doc, multiMode: 'same' }
    expect(await okSvc.maybeFormatOnExecute(multiDoc, mExec.model, edExec.editor)).toBe(false)
    expect(await okSvc.maybeFormatOnExecute(doc, mExec.model, edExec.editor)).toBe(true)
    expect(mExec.model.getValue()).toBe('SELECT a FROM dbo.T;')

    // 5. bindEditor triggers formatOnPaste for the editor's own model
    const mPaste = createFakeModel('select 42')
    const edPaste = createFakeCodeEditor(mPaste.model)
    const pasteBinding = okSvc.bindEditor(edPaste.editor, model => model === mPaste.model ? doc : undefined)
    edPaste.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 10 })
    await new Promise(r => setTimeout(r, 10))
    expect(mPaste.model.getValue()).toBe('SELECT a FROM dbo.T;')
    pasteBinding.dispose()
  })

  it('confirmRewriteDiff shows diff hunk preview, respects accept/cancel, and fails closed without quickInput (M3)', async () => {
    const rewriteResult = makeFormatResult("SELECT o.Id\nFROM dbo.Orders AS o\nWHERE 1 = 1\n    AND o.Status = 'Open';", {
      report: {
        verified: true,
        idempotent: true,
        changed: true,
        wouldChange: true,
        lintOnly: false,
        aborted: false,
        linesOverWidth: 0,
        changedTokensByClass: { layout: 1, casing: 1, normalize: 0, rewrite: 2 },
        inactiveRules: [],
        conflicts: [],
        skippedSpans: [],
        ambiguousColumns: [],
        directivesSeen: [],
        sentinelsMasked: 0
      }
    })
    const doc: QueryDocument = { id: 'rw', name: 'RW.sql', dirty: false, savedVersionId: null, database: 'master' }
    const settings = makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true })

    // 1. Fail closed when quickInput is unavailable
    const notifications = { notify: vi.fn() }
    const mFail = createFakeModel("select o.Id from dbo.Orders o where o.Status = 'Open'")
    const edFail = createFakeCodeEditor(mFail.model)
    const svcNoUi = new SqlFormattingService({ formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })) }, settings, notifications, undefined)
    expect(await svcNoUi.formatDocument(edFail.editor, doc)).toBe(false)
    expect(edFail.executeEdits).not.toHaveBeenCalled()
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warning' }))

    // 2. Cancel keeps source unchanged and exposes diff hunk preview items
    const pickCancel = vi.fn(async (opts: { items: readonly { id: string; label: string }[] }) => {
      expect(opts.items.some(i => i.id.startsWith('preview-') && i.label.includes('WHERE 1 = 1'))).toBe(true)
      return { id: 'cancel', label: 'Cancel' }
    })
    const mCancel = createFakeModel("select o.Id from dbo.Orders o where o.Status = 'Open'")
    const edCancel = createFakeCodeEditor(mCancel.model)
    const svcCancel = new SqlFormattingService({ formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })) }, settings, notifications, { pick: pickCancel as never })
    expect(await svcCancel.formatDocument(edCancel.editor, doc)).toBe(false)
    expect(edCancel.executeEdits).not.toHaveBeenCalled()

    // 3. Accept applies formatting
    const pickApply = vi.fn(async () => ({ id: 'apply', label: 'Apply' }))
    const mApply = createFakeModel("select o.Id from dbo.Orders o where o.Status = 'Open'")
    const edApply = createFakeCodeEditor(mApply.model)
    const svcApply = new SqlFormattingService({ formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })) }, settings, notifications, { pick: pickApply as never })
    expect(await svcApply.formatDocument(edApply.editor, doc)).toBe(true)
    expect(mApply.model.getValue()).toContain('WHERE 1 = 1')
  })
})

describe('SqlFormattingPreview & SqlFormattingStudio UI invariants (H1, M1, M5, L2, L4)', () => {
  it('SqlFormattingPreview disables Apply on canned sample, enables on currentEditor, and blocks Apply+Copy on abort (H1)', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const onApply = vi.fn()
    let nextResult = makeFormatResult('SELECT 1;')
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: nextResult })),
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }
    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select 1',
          onApplyToEditor: onApply
        }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })

      // Canned sample: Apply MUST be disabled!
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy')) as HTMLButtonElement
      expect(applyBtn).toBeDefined()
      expect(applyBtn.disabled).toBe(true)
      expect(copyBtn.disabled).toBe(false)

      // Switch preview source to Current Editor SQL -> Apply becomes enabled!
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      expect(applyBtn.disabled).toBe(false)

      // Backend returns verification abort -> BOTH Apply and Copy are disabled!
      nextResult = makeFormatResult('select 1', { aborted: true, abortReason: 'Verification failed' })
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: { ...defaultSqlFormatStyleOptions, indentSize: 2 },
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select 1',
          onApplyToEditor: onApply
        }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      expect(applyBtn.disabled).toBe(true)
      expect(copyBtn.disabled).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SqlFormattingStudio enforces per-dialect split disablement, auto-clone split cache migration, and safe profile import (M1, M5)', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    let customProfiles: SqlFormatProfile[] = [
      {
        id: 'split-anchor-test',
        name: 'Split Anchor Test',
        baseVersion: 1,
        extends: 'varia-calm',
        overrides: {
          whereAnchor: { tsql: '1=1', bq: 'preserve' },
          anchorSpacing: { tsql: 'spaced', bq: 'compact' }
        }
      }
    ]
    const savedProfiles: SqlFormatProfile[] = []
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') })),
      formattingProfiles: {
        listState: vi.fn(async () => ({
          ok: true as const,
          value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles, defaults: { ...defaultScopedDefaults, global: 'split-anchor-test' } }
        })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null })),
        saveProfile: vi.fn(async (profile: SqlFormatProfile) => {
          savedProfiles.push(profile)
          customProfiles = customProfiles.some(p => p.id === profile.id)
            ? customProfiles.map(p => p.id === profile.id ? profile : p)
            : [...customProfiles, profile]
          return { ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles, defaults: defaultScopedDefaults } }
        }),
        importProfile: vi.fn(async () => ({
          ok: true as const,
          value: {
            id: 'split-anchor-test', // collides with existing custom profile!
            name: 'Split Anchor Test',
            baseVersion: 1,
            extends: 'non-existent-base', // missing base!
            overrides: { indentSize: 2 }
          }
        }))
      }
    }
    try {
      await act(async () => {
        root.render(createElement(SqlFormattingStudio, { draft: defaultSettings }))
      })
      await act(async () => { await Promise.resolve() })

      // 1. Initial load selected active scoped profile ('split-anchor-test') instead of staying stuck on varia-calm (M5.5)
      const profileSelect = host.querySelector('#sql-fmt-profile-select') as HTMLSelectElement
      expect(profileSelect.value).toBe('split-anchor-test')

      // Switch to Show All so anchorSpacing is visible
      const showAllBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Show All')) as HTMLButtonElement
      await act(async () => { showAllBtn.click() })

      // Per-dialect split disablement (M5.1): whereAnchor is T-SQL-only, so anchorSpacing's T-SQL control is enabled and BQ control is disabled!
      const tsqlControl = host.querySelector('select[aria-label="Anchor spacing (T-SQL)"]') as HTMLSelectElement
      const bqControl = host.querySelector('select[aria-label="Anchor spacing (BigQuery)"]') as HTMLSelectElement
      expect(tsqlControl.disabled).toBe(false)
      expect(bqControl.disabled).toBe(true)

      // 2. Import colliding custom profile with missing extends -> generates unique ID and falls back to varia-calm without overwriting (M1)
      const importBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Import…') as HTMLButtonElement
      await act(async () => { importBtn.click() })
      await act(async () => { await Promise.resolve() })
      const imported = savedProfiles[savedProfiles.length - 1]
      expect(imported).toBeDefined()
      expect(imported.id).not.toBe('split-anchor-test')
      expect(imported.extends).toBe('varia-calm')
      expect(customProfiles.some(p => p.id === 'split-anchor-test')).toBe(true)

      // 3. Auto-cloning built-in profile migrates T|BQ split cache (M5.2)
      // Built-in 'bigquery-standard' has indentSize split as { tsql: 4, bq: 2 }.
      // Collapse T|BQ -> auto-clones & migrates cached bq=2 to the clone -> tweak unified to 3 -> re-expand restores { tsql: 3, bq: 2 }!
      await act(async () => {
        profileSelect.value = 'bigquery-standard'
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const indentRow = host.querySelector('[data-rule="indentSize"]') as HTMLElement
      const splitBtn = indentRow.querySelector('.sql-fmt-split-btn') as HTMLButtonElement
      expect(splitBtn.getAttribute('aria-pressed')).toBe('true')
      // Collapse split on built-in -> auto-clones with unified indentSize: 4 and migrates cached bq=2
      await act(async () => { splitBtn.click() })
      await act(async () => { await Promise.resolve() })
      // Change unified value to 3 so re-expanding proves bq=2 came from the migrated split cache (not duplicated from tsql=3)
      const unifiedInput = (host.querySelector('[data-rule="indentSize"]') as HTMLElement).querySelector('input[type="number"]') as HTMLInputElement
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(unifiedInput, '3')
        unifiedInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { await Promise.resolve() })
      // Re-expand split on the newly cloned custom profile -> restores { tsql: 3, bq: 2 } from migrated cache!
      const splitBtnAfter = (host.querySelector('[data-rule="indentSize"]') as HTMLElement).querySelector('.sql-fmt-split-btn') as HTMLButtonElement
      expect(splitBtnAfter.getAttribute('aria-pressed')).toBe('false')
      await act(async () => { splitBtnAfter.click() })
      await act(async () => { await Promise.resolve() })
      const reExpanded = savedProfiles[savedProfiles.length - 1]
      expect(reExpanded.overrides.indentSize).toEqual({ tsql: 3, bq: 2 })
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('C-R2-1: formatOnExecute never shifts caret/selection into a preceding DELETE statement', async () => {
    const twoStmtSql = 'delete from dbo.Orders where OrderId = 1;\nselect * from dbo.Orders;'
    const m = createFakeModel(twoStmtSql)
    // Case A: User selected Line 2 (`select * from dbo.Orders;`) and pressed F5 (query.execute)
    const edSel = createFakeCodeEditor(m.model, {
      selection: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 26 }
    })
    const formatSpy = vi.fn(async (req: { sql: string; range?: { startLine: number; startColumn: number; endLine: number; endColumn: number } }) => {
      // Simulate formatting: if whole doc were formatted, line 1 DELETE expands to 2 lines pushing SELECT to line 3!
      // If only range (line 2) is formatted, line 1 stays untouched and line 2 becomes formatted SELECT!
      if (req.range && req.range.startLine === 2) {
        return {
          ok: true as const,
          value: makeFormatResult('delete from dbo.Orders where OrderId = 1;\nSELECT *\nFROM dbo.Orders;')
        }
      }
      return {
        ok: true as const,
        value: makeFormatResult('DELETE FROM dbo.Orders\nWHERE OrderId = 1;\nSELECT *\nFROM dbo.Orders;')
      }
    })
    const settings = makeSettings({ 'textEditor.sqlFormatting.formatOnExecute': true })
    const sqlFormatting = new SqlFormattingService({ formatSql: formatSpy }, settings)

    const handlers = new Map<string, (args?: unknown) => unknown>()
    const executedCalls: unknown[][] = []
    const tab: QueryDocument = { id: 'tab-1', name: 'Orders.sql', dirty: false, savedVersionId: null, database: 'master', connectionId: 'conn-1' }
    let currentEditor = edSel.editor

    const resolveStatement = vi.fn(async (req: { sql: string; line: number; column: number }) => {
      const lines = req.sql.split('\n')
      // Line 2 onward is the SELECT statement
      const stmtText = lines.slice(req.line - 1).join('\n')
      return {
        ok: true as const,
        value: {
          dialect: 'sqlserver' as const,
          effectiveSql: stmtText,
          summary: `L${req.line}`,
          fallbackToBatch: false,
          notes: [],
          lineMap: [],
          primaryRange: { startLine: req.line, startColumn: 1, endLine: lines.length, endColumn: (lines[lines.length - 1]?.length ?? 0) + 1 }
        }
      }
    })

    const statementPreview = {
      clear: vi.fn(),
      flashExecuted: vi.fn(),
      resolveForExecution: vi.fn(async () => ({
        kind: 'statement' as const,
        status: () => 'current' as const,
        resolved: {
          dialect: 'sqlserver' as const,
          effectiveSql: 'select * from dbo.Orders;',
          summary: 'L2',
          fallbackToBatch: false,
          notes: [],
          lineMap: [],
          primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 26 }
        }
      }))
    }

    const contrib = queryContribution({
      commands: { register: (id: string, def: { run: (args?: unknown) => unknown }) => { handlers.set(id, def.run); return { dispose: () => {} } } } as unknown as Workbench['commands'],
      queries: {
        isRunning: () => false,
        canExecute: () => true,
        executionVersion: () => 1,
        execute: vi.fn((...args: unknown[]) => { executedCalls.push(args) })
      } as unknown as Workbench['queries'],
      documents: {
        active: tab,
        get: (id: string) => id === tab.id ? tab : undefined,
        getModel: (id: string) => id === tab.id ? m.model : undefined,
        editorOf: (id: string) => id === tab.id ? currentEditor : undefined,
        getSnapshot: () => ({ documents: [tab], activeId: tab.id, busy: false })
      } as unknown as Workbench['documents'],
      connections: {
        isLive: () => true,
        get: () => ({ id: 'conn-1', server: 'srv', providerId: 'sqlserver' }),
        connectionTargets: { get: () => undefined }
      } as unknown as Workbench['connections'],
      targets: {} as unknown as Workbench['targets'],
      quickInput: {} as unknown as Workbench['quickInput'],
      events: { emit: vi.fn() } as unknown as Workbench['events'],
      backend: { getSnapshot: () => ({ state: { status: 'ready' } }) } as unknown as Workbench['backend'],
      settings: settings as unknown as Workbench['settings'],
      statementPreview: statementPreview as unknown as Workbench['statementPreview'],
      sqlFormatting
    }, {
      databases: vi.fn(async () => ({ ok: true as const, value: [] })),
      resolveStatement: resolveStatement as unknown as NonNullable<Parameters<typeof queryContribution>[1]['resolveStatement']>
    })

    // 1. query.execute with non-empty selection on Line 2 -> skips formatting completely!
    await handlers.get('query.execute')!()
    expect(formatSpy).not.toHaveBeenCalled()
    expect(m.model.getValue()).toBe(twoStmtSql)
    expect(executedCalls).toHaveLength(1)

    // 2. query.executeStatementAtCaret with caret on Line 2 (empty selection) -> formats ONLY range Line 2, NEVER touches or executes Line 1 DELETE!
    const edCaret = createFakeCodeEditor(m.model)
    currentEditor = edCaret.editor
    executedCalls.length = 0
    await handlers.get('query.executeStatementAtCaret')!()
    expect(formatSpy).toHaveBeenCalledTimes(1)
    expect(formatSpy.mock.calls[0][0].range).toEqual({ startLine: 2, startColumn: 1, endLine: 2, endColumn: 26 })
    // Executed SQL must be ONLY the formatted SELECT, NEVER containing DELETE!
    expect(executedCalls).toHaveLength(1)
    const executedOverride = executedCalls[0][3] as { sql: string; startLine: number }
    expect(executedOverride.sql).toBe('SELECT *\nFROM dbo.Orders;')
    expect(executedOverride.sql.toLowerCase()).not.toContain('delete')
    expect(executedOverride.startLine).toBe(2)

    // 3. query.executeStatementAtCaret when choice.kind === 'selection' -> skips formatting completely!
    formatSpy.mockClear()
    statementPreview.resolveForExecution.mockResolvedValueOnce({
      kind: 'selection' as const,
      status: () => 'current' as const
    } as never)
    await handlers.get('query.executeStatementAtCaret')!()
    expect(formatSpy).not.toHaveBeenCalled()
    contrib.dispose()
  })

  it('H-R2-1: SqlFormattingPreview blocks Apply while pending/stale/error after switching to Current Editor, and Studio disables Apply on non-SQL & Cross-Engine file tabs', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const onApply = vi.fn()
    let pendingResolve: ((res: { ok: true; value: FormatSqlResult } | { ok: false; error: string }) => void) | undefined
    const formatMock = vi.fn((req: { sql: string }) => {
      if (req.sql === 'select my_live_editor_col') {
        return new Promise<{ ok: true; value: FormatSqlResult } | { ok: false; error: string }>(r => { pendingResolve = r })
      }
      return Promise.resolve({ ok: true as const, value: makeFormatResult('SELECT CANNED_SAMPLE;') })
    })
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: formatMock,
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }
    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select my_live_editor_col',
          onApplyToEditor: onApply
        }))
      })
      // Wait for initial canned sample format to settle
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })

      // Switch to Current Editor SQL -> immediately while debounce/request is pending, Apply MUST remain disabled (stale sample cannot be applied!)
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL source"]') as HTMLSelectElement
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(applyBtn.disabled).toBe(true)

      // Advance past debounce so request is in-flight; still disabled!
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      expect(applyBtn.disabled).toBe(true)

      // Backend returns error -> Apply stays disabled!
      await act(async () => { pendingResolve?.({ ok: false, error: 'Backend restarting' }); await Promise.resolve() })
      expect(applyBtn.disabled).toBe(true)

      // Trigger fresh request that succeeds for currentEditorSql -> Apply enables and passes ONLY the formatted editor SQL!
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: { ...defaultSqlFormatStyleOptions, indentSize: 2 },
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select my_live_editor_col',
          onApplyToEditor: onApply
        }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      await act(async () => { pendingResolve?.({ ok: true, value: makeFormatResult('SELECT my_live_editor_col;') }); await Promise.resolve() })
      expect(applyBtn.disabled).toBe(false)
      await act(async () => { applyBtn.click() })
      expect(onApply).toHaveBeenCalledWith('SELECT my_live_editor_col;')

      // Studio hides Apply & disables Current Editor SQL for non-SQL (`kind: 'xml'`) and Cross-Engine canonical file tabs
      const xmlModel = createFakeModel('<root />', 'xml')
      const xmlDoc: QueryDocument = { id: 'xml-1', name: 'Value.xml', kind: 'xml', dirty: false, savedVersionId: null, database: '' }
      const fakeWbXml = {
        documents: { active: xmlDoc, getModel: () => xmlModel.model },
        connections: { get: () => undefined }
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWbXml, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Apply')).toBe(false)
      expect((host.querySelector('option[value="currentEditor"]') as HTMLOptionElement).disabled).toBe(true)

      const crossFileDoc: QueryDocument = { id: 'cross-1', name: 'Cross.sql', multiMode: 'cross', crossView: 'file', dirty: false, savedVersionId: null, database: '' }
      const crossModel = createFakeModel('--@tsql\nSELECT 1;\n--@bigquery\nSELECT 2;', 'sql')
      const fakeWbCross = {
        documents: { active: crossFileDoc, getModel: () => crossModel.model },
        connections: { get: () => undefined }
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWbCross, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Apply')).toBe(false)
      expect((host.querySelector('option[value="currentEditor"]') as HTMLOptionElement).disabled).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('M-R2-1 & M-R2-2: Enter in Studio inputs does not bubble to OptionsDialog form, and blurring kwCaseOverrides without edits does not auto-clone built-in', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const saveProfileSpy = vi.fn(async (profile: SqlFormatProfile) => ({
      ok: true as const,
      value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [profile], defaults: defaultScopedDefaults }
    }))
    const formEnterSpy = vi.fn()
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') })),
      formattingProfiles: {
        listState: vi.fn(async () => ({
          ok: true as const,
          value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults }
        })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null })),
        saveProfile: saveProfileSpy
      }
    }
    try {
      await act(async () => {
        root.render(createElement('form', {
          onKeyDown: (e: React.KeyboardEvent<HTMLFormElement>) => {
            if (!e.defaultPrevented && e.key === 'Enter') formEnterSpy()
          }
        }, createElement(SqlFormattingStudio, { draft: defaultSettings })))
      })
      await act(async () => { await Promise.resolve() })

      // Switch to Show All so kwCaseOverrides is rendered
      const showAllBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Show All')) as HTMLButtonElement
      await act(async () => { showAllBtn.click() })

      // 1. M-R2-2 & L-R3-1: Focus and blur kwCaseOverrides on built-in 'varia-calm' via real focus/blur (React onBlur) -> MUST NOT auto-clone!
      const kwInput = host.querySelector('[data-rule="kwCaseOverrides"] input') as HTMLInputElement
      expect(kwInput).toBeTruthy()
      await act(async () => {
        kwInput.focus()
        kwInput.blur()
      })
      await act(async () => { await Promise.resolve() })
      expect(saveProfileSpy).not.toHaveBeenCalled()

      // Whitespace-only edit + blur still parses to {} (unchanged) -> MUST NOT invoke saveProfileSpy!
      await act(async () => {
        kwInput.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(kwInput, '   ')
        kwInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { kwInput.blur() })
      await act(async () => { await Promise.resolve() })
      expect(saveProfileSpy).not.toHaveBeenCalled()

      // 2. M-R2-1: Pressing Enter in Filter rules, integer input, and kwCaseOverrides never reaches parent <form> commit!
      const searchInput = host.querySelector('input[aria-label="Search formatting rules"]') as HTMLInputElement
      const intInput = (host.querySelector('[data-rule="indentSize"]') as HTMLElement).querySelector('input[type="number"]') as HTMLInputElement
      for (const el of [searchInput, intInput, kwInput]) {
        await act(async () => {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
      }
      expect(formEnterSpy).not.toHaveBeenCalled()

      // 3. L-R3-1 companion assertion: typing a real override (`as=lower`) and blurring DOES invoke saveProfileSpy!
      await act(async () => {
        kwInput.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(kwInput, 'as=lower')
        kwInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { kwInput.blur() })
      await act(async () => { await Promise.resolve() })
      expect(saveProfileSpy).toHaveBeenCalledTimes(1)
      expect(saveProfileSpy.mock.calls[0][0].overrides.kwCaseOverrides).toEqual({ as: 'lower' })
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('L-R2-1: formatOnSave and formatOnPaste skip non-SQL models, missing docs, and Cross-Engine canonical file views', async () => {
    const formatSpy = vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') }))
    const svc = new SqlFormattingService(
      { formatSql: formatSpy },
      makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true, 'textEditor.sqlFormatting.formatOnPaste': true })
    )

    // 1. Cross-Engine canonical file view skipped by formatOnSave
    const crossDoc: QueryDocument = { id: 'cf', name: 'Cross.sql', multiMode: 'cross', crossView: 'file', dirty: true, savedVersionId: null, database: '' }
    const sqlModel = createFakeModel('select 1', 'sql')
    await svc.maybeFormatOnSave(crossDoc, sqlModel.model)
    expect(formatSpy).not.toHaveBeenCalled()

    // 2. Non-SQL language model skipped by formatOnSave even if doc.kind is omitted
    const xmlModel = createFakeModel('<a/>', 'xml')
    const plainDoc: QueryDocument = { id: 'p', name: 'Q.sql', dirty: true, savedVersionId: null, database: '' }
    await svc.maybeFormatOnSave(plainDoc, xmlModel.model)
    expect(formatSpy).not.toHaveBeenCalled()

    // 3. formatOnPaste skips when docForModel returns undefined, Cross-Engine file view, or non-SQL language
    const edNoDoc = createFakeCodeEditor(sqlModel.model)
    const b1 = svc.bindEditor(edNoDoc.editor, () => undefined)
    edNoDoc.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 8 })
    await new Promise(r => setTimeout(r, 10))
    expect(formatSpy).not.toHaveBeenCalled()
    b1.dispose()

    const edCross = createFakeCodeEditor(sqlModel.model)
    const b2 = svc.bindEditor(edCross.editor, () => crossDoc)
    edCross.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 8 })
    await new Promise(r => setTimeout(r, 10))
    expect(formatSpy).not.toHaveBeenCalled()
    b2.dispose()

    const edXml = createFakeCodeEditor(xmlModel.model)
    const b3 = svc.bindEditor(edXml.editor, () => plainDoc)
    edXml.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 })
    await new Promise(r => setTimeout(r, 10))
    expect(formatSpy).not.toHaveBeenCalled()
    b3.dispose()
  })

  it('C-R3-1 & H-R3-1: executeStatementAtCaret skips leading ; on ;WITH, enforces monotonic-start, and guards staleness/target-identity across awaits', async () => {
    expect(advancePastLeadingSemicolonsAndWhitespace('DELETE FROM dbo.T;\n;WITH cte AS (SELECT 1)\nSELECT * FROM cte;', 2, 1))
      .toEqual({ line: 2, column: 2 })
    expect(isMonotonicStatementStart({ startLine: 2, startColumn: 2 }, { startLine: 2, startColumn: 1 })).toBe(true)
    expect(isMonotonicStatementStart({ startLine: 1, startColumn: 1 }, { startLine: 2, startColumn: 1 })).toBe(false)

    const initialSql = 'DELETE FROM dbo.Orders WHERE OrderId = 1;\nWITH cte AS (SELECT 1 AS a)\nSELECT * FROM cte'
    const formattedWithSemi = 'DELETE FROM dbo.Orders WHERE OrderId = 1;\n;WITH cte AS (\n    SELECT 1 AS a\n)\nSELECT *\nFROM cte;'
    const m = createFakeModel(initialSql)
    const ed = createFakeCodeEditor(m.model)
    const notifications = { notify: vi.fn() }
    const executedCalls: unknown[][] = []
    let tab: QueryDocument = { id: 'tab-cte', name: 'Cte.sql', dirty: false, savedVersionId: null, database: 'master', connectionId: 'conn-1', targetId: 't-1' }
    let activeTabId = tab.id
    let currentExecVersion = 1
    let currentChoiceStatus: 'current' | 'stale' | 'superseded' = 'current'
    let holdFormat = false
    let formatCalledResolve: (() => void) | undefined
    let formatDeferred: ((res: { ok: true; value: FormatSqlResult }) => void) | undefined
    let holdResolve = false
    let resolveCalledResolve: (() => void) | undefined
    let resolveDeferred: ((res: { ok: true; value: unknown }) => void) | undefined

    const formatSql = vi.fn(() => {
      if (holdFormat) {
        return new Promise<{ ok: true; value: FormatSqlResult }>(r => {
          formatDeferred = r
          formatCalledResolve?.()
        })
      }
      return Promise.resolve({ ok: true as const, value: makeFormatResult(formattedWithSemi) })
    })
    const settings = makeSettings({ 'textEditor.sqlFormatting.formatOnExecute': true })
    const sqlFormatting = new SqlFormattingService({ formatSql }, settings)

    // StatementScopeResolver-faithful mock: column 1 on `;WITH` sits on `;` so it resolves BACKWARDS to Line 1 DELETE!
    const resolveStatement = vi.fn(async (req: { sql: string; line: number; column: number }) => {
      if (holdResolve) {
        return new Promise(r => {
          resolveDeferred = r
          resolveCalledResolve?.()
        }) as Promise<{ ok: true; value: unknown }>
      }
      const lines = req.sql.split('\n')
      const ch = lines[req.line - 1]?.[req.column - 1]
      if (req.line === 2 && ch === ';') {
        return {
          ok: true as const,
          value: {
            dialect: 'sqlserver' as const,
            effectiveSql: lines[0],
            summary: 'L1 DELETE',
            fallbackToBatch: false,
            notes: [],
            lineMap: [],
            primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: lines[0].length + 1 }
          }
        }
      }
      return {
        ok: true as const,
        value: {
          dialect: 'sqlserver' as const,
          effectiveSql: lines.slice(1).join('\n').replace(/^;/, ''),
          summary: 'L2-L6 CTE',
          fallbackToBatch: false,
          notes: [],
          lineMap: [],
          primaryRange: { startLine: 2, startColumn: 2, endLine: lines.length, endColumn: (lines[lines.length - 1]?.length ?? 0) + 1 }
        }
      }
    })

    const handlers = new Map<string, (args?: unknown) => unknown>()
    const statementPreview = {
      clear: vi.fn(),
      flashExecuted: vi.fn(),
      resolveForExecution: vi.fn(async () => ({
        kind: 'statement' as const,
        status: () => currentChoiceStatus,
        resolved: {
          dialect: 'sqlserver' as const,
          effectiveSql: 'WITH cte AS (SELECT 1 AS a)\nSELECT * FROM cte',
          summary: 'L2-L3 CTE',
          fallbackToBatch: false,
          notes: [],
          lineMap: [],
          primaryRange: { startLine: 2, startColumn: 1, endLine: 3, endColumn: 18 }
        }
      }))
    }
    const contrib = queryContribution({
      commands: { register: (id: string, def: { run: (args?: unknown) => unknown }) => { handlers.set(id, def.run); return { dispose: () => {} } } } as unknown as Workbench['commands'],
      queries: {
        isRunning: () => false,
        canExecute: () => true,
        executionVersion: () => currentExecVersion,
        execute: vi.fn((...args: unknown[]) => { executedCalls.push(args) })
      } as unknown as Workbench['queries'],
      documents: {
        get active() { return tab },
        get: (id: string) => id === tab.id ? tab : undefined,
        getModel: (id: string) => id === tab.id ? m.model : undefined,
        editorOf: (id: string) => id === tab.id ? ed.editor : undefined,
        getSnapshot: () => ({ documents: [tab], activeId: activeTabId, busy: false })
      } as unknown as Workbench['documents'],
      connections: {
        isLive: () => true,
        get: () => ({ id: 'conn-1', server: 'srv', providerId: 'sqlserver' }),
        connectionTargets: { get: () => undefined }
      } as unknown as Workbench['connections'],
      targets: {} as unknown as Workbench['targets'],
      quickInput: {} as unknown as Workbench['quickInput'],
      events: { emit: vi.fn() } as unknown as Workbench['events'],
      backend: { getSnapshot: () => ({ state: { status: 'ready' } }) } as unknown as Workbench['backend'],
      settings: settings as unknown as Workbench['settings'],
      notifications: notifications as unknown as Workbench['notifications'],
      statementPreview: statementPreview as unknown as Workbench['statementPreview'],
      sqlFormatting
    }, {
      databases: vi.fn(async () => ({ ok: true as const, value: [] })),
      resolveStatement: resolveStatement as unknown as NonNullable<Parameters<typeof queryContribution>[1]['resolveStatement']>
    })

    // 1. ;WITH insertion: probe skips leading `;` -> calls resolveStatement at (2, 2), executes ONLY CTE, NEVER DELETE!
    await handlers.get('query.executeStatementAtCaret')!()
    expect(resolveStatement).toHaveBeenCalledWith(expect.objectContaining({ line: 2, column: 2 }))
    expect(executedCalls).toHaveLength(1)
    const ranSql = (executedCalls[0][3] as { sql: string }).sql
    expect(ranSql).toContain('WITH cte AS')
    expect(ranSql.toLowerCase()).not.toContain('delete')

    // 2. Hard monotonic-start guard: if resolveStatement ever returned a range starting on Line 1, cancel with warning!
    m.setValue(initialSql)
    executedCalls.length = 0
    notifications.notify.mockClear()
    resolveStatement.mockResolvedValueOnce({
      ok: true as const,
      value: {
        dialect: 'sqlserver' as const,
        effectiveSql: 'DELETE FROM dbo.Orders WHERE OrderId = 1;',
        summary: 'L1 DELETE',
        fallbackToBatch: false,
        notes: [],
        lineMap: [],
        primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 42 }
      }
    })
    await handlers.get('query.executeStatementAtCaret')!()
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warning' }))

    // 3. H-R3-1: Target database changes while formatOnExecute is in flight -> cancels cleanly, never executes!
    m.setValue(initialSql)
    executedCalls.length = 0
    notifications.notify.mockClear()
    holdFormat = true
    const waitFormatCalled = new Promise<void>(r => { formatCalledResolve = r })
    const runTargetSwap = handlers.get('query.executeStatementAtCaret')!() as Promise<void>
    await waitFormatCalled
    tab = { ...tab, database: 'prod_db' }
    holdFormat = false
    formatDeferred!({ ok: true, value: makeFormatResult(formattedWithSemi) })
    await runTargetSwap
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info' }))

    // 4. H-R3-1: User edits model while post-format resolveStatement is in flight -> cancels cleanly, never executes!
    m.setValue(initialSql)
    executedCalls.length = 0
    notifications.notify.mockClear()
    holdResolve = true
    const waitResolveCalled = new Promise<void>(r => { resolveCalledResolve = r })
    const runPostEdit = handlers.get('query.executeStatementAtCaret')!() as Promise<void>
    await waitResolveCalled
    m.setValue('SELECT 999;')
    holdResolve = false
    resolveDeferred!({
      ok: true,
      value: {
        dialect: 'sqlserver',
        effectiveSql: 'WITH cte AS (SELECT 1)',
        summary: 'L2',
        fallbackToBatch: false,
        notes: [],
        lineMap: [],
        primaryRange: { startLine: 2, startColumn: 2, endLine: 5, endColumn: 10 }
      }
    })
    await runPostEdit
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info' }))

    // 5. H-R3-1: When !formatted (no changes), choice.status() flipping to 'stale' during formatOnExecute cancels instead of executing stale SQL!
    m.setValue(initialSql)
    executedCalls.length = 0
    notifications.notify.mockClear()
    currentChoiceStatus = 'current'
    formatSql.mockImplementationOnce(async () => {
      currentChoiceStatus = 'stale'
      return { ok: true as const, value: makeFormatResult(initialSql, { changed: false }) }
    })
    await handlers.get('query.executeStatementAtCaret')!()
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info' }))

    // 6. H-R4-1: choice.status() flips to 'superseded' while post-format api.resolveStatement is in flight -> silent cancel (no execution, no toast)!
    m.setValue(initialSql)
    executedCalls.length = 0
    notifications.notify.mockClear()
    currentChoiceStatus = 'current'
    holdResolve = true
    const waitSupersededResolve = new Promise<void>(r => { resolveCalledResolve = r })
    const runSuperseded = handlers.get('query.executeStatementAtCaret')!() as Promise<void>
    await waitSupersededResolve
    currentChoiceStatus = 'superseded'
    holdResolve = false
    resolveDeferred!({
      ok: true,
      value: {
        dialect: 'sqlserver',
        effectiveSql: 'WITH cte AS (SELECT 1)',
        summary: 'L2',
        fallbackToBatch: false,
        notes: [],
        lineMap: [],
        primaryRange: { startLine: 2, startColumn: 2, endLine: 5, endColumn: 10 }
      }
    })
    await runSuperseded
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).not.toHaveBeenCalled()

    // 7. H-R4-2: query.execute cancels without executing when database changes OR executionVersion advances while maybeFormatOnExecute is in flight!
    m.setValue('select 1;')
    executedCalls.length = 0
    notifications.notify.mockClear()
    holdFormat = true
    const waitExecDbSwap = new Promise<void>(r => { formatCalledResolve = r })
    const runExecDbSwap = handlers.get('query.execute')!() as Promise<void>
    await waitExecDbSwap
    tab = { ...tab, database: 'billing_prod' }
    holdFormat = false
    formatDeferred!({ ok: true, value: makeFormatResult('SELECT 1;') })
    await runExecDbSwap
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'info' }))

    m.setValue('select 2;')
    executedCalls.length = 0
    notifications.notify.mockClear()
    holdFormat = true
    const waitExecVerBump = new Promise<void>(r => { formatCalledResolve = r })
    const runExecVerBump = handlers.get('query.execute')!() as Promise<void>
    await waitExecVerBump
    currentExecVersion += 1
    holdFormat = false
    formatDeferred!({ ok: true, value: makeFormatResult('SELECT 2;') })
    await runExecVerBump
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).not.toHaveBeenCalled()
    contrib.dispose()
  })

  it('H-R3-2: SqlFormattingPreview disables Apply and Copy synchronously when options change before useEffect settles', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const onApply = vi.fn()
    let holdNext = false
    let releaseNext: ((res: { ok: true; value: FormatSqlResult }) => void) | undefined
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn((req: { sql: string }) => {
        if (holdNext) {
          return new Promise<{ ok: true; value: FormatSqlResult }>(r => { releaseNext = r })
        }
        return Promise.resolve({ ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) })
      }),
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }
    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select 1',
          onApplyToEditor: onApply
        }))
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })

      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy')) as HTMLButtonElement
      expect(applyBtn.disabled).toBe(false)
      expect(copyBtn.disabled).toBe(false)

      // Now hold next formatSql and change options.kwCase -> Apply and Copy MUST disable immediately on re-render!
      holdNext = true
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          onDialectChange: vi.fn(),
          options: { ...defaultSqlFormatStyleOptions, kwCase: 'lower' },
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          currentEditorSql: 'select 1',
          onApplyToEditor: onApply
        }))
      })
      expect(applyBtn.disabled).toBe(true)
      expect(copyBtn.disabled).toBe(true)

      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      await act(async () => { releaseNext?.({ ok: true, value: makeFormatResult('select 1;') }); await Promise.resolve() })
      expect(applyBtn.disabled).toBe(false)
      expect(copyBtn.disabled).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('M-R3-1: SqlFormattingStudio uses documents.activeModel for Cross-Engine Split secondary BigQuery panes', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const tsqlModel = createFakeModel('select tsql_only', 'sql')
    const bqModel = createFakeModel('select bq_secondary_pane', googleSqlLanguageId)
    const bqEditor = createFakeCodeEditor(bqModel.model)
    const crossSplitDoc: QueryDocument = {
      id: 'cross-split-1',
      name: 'CrossSplit.sql',
      multiMode: 'cross',
      crossView: 'split',
      activePane: 'secondary',
      dirty: false,
      savedVersionId: null,
      database: ''
    }
    const fakeWb = {
      documents: {
        active: crossSplitDoc,
        getModel: () => tsqlModel.model,
        activeModel: () => bqModel.model,
        editorOf: () => bqEditor.editor
      },
      connections: { get: () => undefined }
    } as unknown as Workbench
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT bq_secondary_pane;') })),
      formattingProfiles: {
        listState: vi.fn(async () => ({
          ok: true as const,
          value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults }
        })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      await act(async () => { await Promise.resolve() })
      // Active resolution label reflects BigQuery (from activeModel's googleSqlLanguageId, NOT getModel's tsql!)
      expect(host.querySelector('.sql-fmt-scope-active')?.textContent).toContain('Active (BQ)')

      // Switch preview source to Current Editor SQL and Apply -> edits secondary BigQuery model, NOT primary T-SQL model!
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 180)) })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply') as HTMLButtonElement
      expect(applyBtn.disabled).toBe(false)
      await act(async () => { applyBtn.click() })
      expect(bqModel.model.getValue()).toBe('SELECT bq_secondary_pane;')
      expect(tsqlModel.model.getValue()).toBe('select tsql_only')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('L-R3-2: maybeFormatOnExecute aborts mutation if user selects text while formatSql is in flight', async () => {
    const m = createFakeModel('select 1;\nselect 2;')
    const ed = createFakeCodeEditor(m.model)
    let resolveFmt!: (val: { ok: true; value: FormatSqlResult }) => void
    let notifyFmtCalled!: () => void
    const fmtCalled = new Promise<void>(r => { notifyFmtCalled = r })
    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(() => new Promise<{ ok: true; value: FormatSqlResult }>(r => {
          resolveFmt = r
          notifyFmtCalled()
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.formatOnExecute': true })
    )
    const doc: QueryDocument = { id: 'race-sel', name: 'Race.sql', dirty: false, savedVersionId: null, database: 'master' }
    const p = svc.maybeFormatOnExecute(doc, m.model, ed.editor)
    await fmtCalled
    // User drags a selection before formatSql finishes!
    ed.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 10 })
    resolveFmt({ ok: true, value: makeFormatResult('SELECT 1;\nSELECT 2;') })
    expect(await p).toBe(false)
    expect(ed.executeEdits).not.toHaveBeenCalled()
    expect(m.model.getValue()).toBe('select 1;\nselect 2;')
  })
})
