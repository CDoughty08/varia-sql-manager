// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import {
  buildAttributedDiff,
  BUILT_IN_FORMAT_PROFILES,
  defaultEnabledStyleClasses,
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
  type SplitValueCache,
  type SqlFormatProfile,
  type SqlFormatStyleOptions
} from '../src/shared/formatting'
import { sqlFormattingSettings, sqlFormatBehaviorFromSettings } from '../src/shared/settings/sql-formatting'
import { FormatProfileWidget } from '../src/renderer/src/editor/FormatProfileWidget'
import type { ActiveTabProfileResolution } from '../src/renderer/src/services/sql-formatting'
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
})
