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
  type SqlFormatProfilesState,
  type SqlFormatStyleOptions
} from '../src/shared/formatting'
import { defaultSettings } from '../src/shared/settings/catalog'
import { sqlFormattingSettings, sqlFormatBehaviorFromSettings } from '../src/shared/settings/sql-formatting'
import { FormatProfileWidget } from '../src/renderer/src/editor/FormatProfileWidget'
import {
  AUTO_FORMAT_MAX_CHARS,
  clampSelectionsToText,
  describeSkippedFallbackSpans,
  mapSkippedSpansThroughFormat,
  MAX_SCOPED_LAST_REPORTS,
  revealFormattedDocumentLine,
  selectRewriteConfirmationHunks,
  SqlFormattingService,
  skippedSpansOnShownLines,
  type ActiveTabProfileResolution,
  type SqlFormattingApi
} from '../src/renderer/src/services/sql-formatting'
import { computeMinimalTextEdit, offsetToPositionInText, positionToOffsetInText } from '../src/renderer/src/editor/text-ops'
import { editingContribution } from '../src/renderer/src/contributions/editing'
import SqlFormattingPreview, { capPreviewSql, PREVIEW_MAX_CHARS, PREVIEW_MAX_LINES, readCappedModelSql } from '../src/renderer/src/settings/SqlFormattingPreview'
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
import { NotificationService } from '../src/renderer/src/core/notifications'
import type { editor } from 'monaco-editor'
import * as monacoApi from 'monaco-editor/editor/editor.api.js'
import { stylesheetRules } from './fixtures/css-rules'
import { cpuNow } from './fixtures/cpu-clock'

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
    widget.afterRender(2)
    expect(widget.getPosition()?.position).toEqual({ lineNumber: 5, column: 12 })
    // Pre-selects resolved profile ('river') and displays resolution scope
    expect(widget.getSelectedProfileId()).toBe('river')
    expect(widget.getDomNode().textContent).toContain('Connection default')
    expect(widget.getDomNode().querySelector('[title="Resolved via Connection default"]')).toBeTruthy()

    // WAI-ARIA listbox focus & aria-activedescendant lives exclusively on role="listbox" (not role="dialog")
    const listbox = widget.getDomNode().querySelector('[role="listbox"]') as HTMLElement
    expect(listbox).toBeTruthy()
    expect(listbox.tabIndex).toBe(-1)
    expect(listbox.getAttribute('aria-activedescendant')).toBeTruthy()
    expect(widget.getDomNode().getAttribute('aria-activedescendant')).toBeNull()

    // ArrowDown moves to 'compact', Tab cycles scope from connection -> dialect
    widget.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(widget.getSelectedProfileId()).toBe('compact')
    expect(widget.getTargetScope()).toBe('connection')
    const selectedOpt = listbox.querySelector('[aria-selected="true"]') as HTMLElement
    expect(listbox.getAttribute('aria-activedescendant')).toBe(selectedOpt.id)
    expect(widget.getDomNode().getAttribute('aria-activedescendant')).toBeNull()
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
    widget2.afterRender(2)
    widget2.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onFormat).toHaveBeenCalledWith('river')
    container.remove()
  })

  it('reveals the active profile on the first visible render and keeps keyboard navigation in the list', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const fakeEditor = {
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getContainerDomNode: () => container,
      revealPositionInCenterIfOutsideViewport: vi.fn(),
      addContentWidget: (widget: FormatProfileWidget) => container.append(widget.getDomNode()),
      removeContentWidget: (widget: FormatProfileWidget) => widget.getDomNode().remove(),
      focus: vi.fn()
    } as unknown as editor.IStandaloneCodeEditor
    const profiles = BUILT_IN_FORMAT_PROFILES
    const active = profiles.at(-1)!
    const onFormat = vi.fn(), onSetDefault = vi.fn()
    const widget = new FormatProfileWidget(fakeEditor, {
      resolution: {
        dialect: 'bigquery', profileId: active.id, profileName: active.name, source: 'global',
        resolved: resolveProfile(active.id, profiles), connectionKey: null, folderResolution: null
      },
      profiles, hasSelection: false, onFormat, onSetDefault, onOpenStudio: vi.fn()
    })
    try {
      const list = widget.getDomNode().querySelector<HTMLElement>('[role="listbox"]')!
      const rows = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'))
      // Two visible rows. The list sits below a header, and only its own scroll offset should change.
      let height = 80
      Object.defineProperty(list, 'clientHeight', { get: () => height })
      list.getBoundingClientRect = () => new DOMRect(0, 100, 300, height)
      rows.forEach((row, i) => {
        row.getBoundingClientRect = () => new DOMRect(0, 100 + 40 * i - list.scrollTop, 300, 40)
      })
      const press = (key: string) => list.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      const end = 40 * rows.length - 80
      expect(fakeEditor.revealPositionInCenterIfOutsideViewport).toHaveBeenCalledWith({ lineNumber: 1, column: 1 }, 1)
      widget.afterRender(null)
      press('Enter')
      expect(onFormat).not.toHaveBeenCalled()
      expect(list.scrollTop).toBe(0)
      widget.afterRender(2)
      expect(document.activeElement).toBe(list)
      expect(list.scrollTop).toBe(end)
      expect(list.getAttribute('aria-activedescendant')).toBe(rows.at(-1)!.id)
      list.scrollTop = 0
      widget.afterRender(2)
      expect(list.scrollTop).toBe(0)
      height = 60
      widget.afterRender(2)
      expect(list.scrollTop).toBe(end + 20)
      height = 80
      list.scrollTop = 0
      widget.afterRender(2)
      expect(list.scrollTop).toBe(end)
      list.scrollTop = 0
      press('End')
      expect(list.scrollTop).toBe(end)
      rows.at(-2)!.dispatchEvent(new MouseEvent('mouseenter'))
      rows.at(-2)!.dispatchEvent(new MouseEvent('mousemove'))
      expect(widget.getSelectedProfileId()).toBe(active.id)
      press('ArrowDown')
      expect(list.scrollTop).toBe(0)
      expect(list.getAttribute('aria-activedescendant')).toBe(rows[0].id)
      press('ArrowUp')
      expect(list.scrollTop).toBe(end)
      press('Home')
      expect(list.scrollTop).toBe(0)
      rows[1].dispatchEvent(new MouseEvent('mousemove', { movementY: 3 }))
      expect(widget.getSelectedProfileId()).toBe(profiles[1].id)
      widget.afterRender(null)
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
      expect(onSetDefault).not.toHaveBeenCalled()
      await Promise.resolve()
      expect(widget.getPosition()).toBeNull()
      expect(fakeEditor.focus).toHaveBeenCalledOnce()
    } finally {
      widget.dispose()
      container.remove()
    }
  })

  it('FormatProfileWidget names the base profile, shows two lines of a description and one focus outline', () => {
    const container = document.createElement('div')
    const fakeEditor = { getPosition: () => null, getContainerDomNode: () => container, addContentWidget: vi.fn(), removeContentWidget: vi.fn(), focus: vi.fn() }
    const custom = { ...BUILT_IN_FORMAT_PROFILES[0]!, id: 'own', name: 'Own', builtIn: false, extends: 'gone' }
    const widget = new FormatProfileWidget(fakeEditor as unknown as editor.IStandaloneCodeEditor, {
      resolution: { dialect: 'tsql', profileId: 'varia-calm', profileName: 'Varia Calm Pro', source: 'global', resolved: resolveProfile('varia-calm', BUILT_IN_FORMAT_PROFILES), connectionKey: null, folderResolution: null },
      profiles: [...BUILT_IN_FORMAT_PROFILES, custom], hasSelection: false, onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio: vi.fn()
    })
    const row = (id: string) => widget.getDomNode().querySelector<HTMLElement>(`[data-profile-id="${id}"]`)!
    const base = BUILT_IN_FORMAT_PROFILES.find(profile => profile.id === 'varia-calm')!
    const child = BUILT_IN_FORMAT_PROFILES.find(profile => profile.extends === 'varia-calm' && profile.description)!
    expect(row(child.id).querySelector('.format-profile-widget-badge')!.textContent).toBe(`extends ${base.name}`)
    // A base that is no longer there has only its id.
    expect(row('own').querySelector('.format-profile-widget-badge')!.textContent).toBe('extends gone')
    expect(row(child.id).querySelector<HTMLElement>('.format-profile-widget-item-desc')!.title).toBe(child.description)
    expect(widget.getDomNode().querySelector('.format-profile-widget-hint')!.textContent).toMatch(/ · Esc Close$/)
    const styles = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.selector === selector && !rule.at.length).flatMap(rule => rule.declarations).map(item => [item.property, item.value]))
    expect(styles('.format-profile-widget-item-desc')).toMatchObject({ '-webkit-line-clamp': '2', display: '-webkit-box' })
    expect(styles('.format-profile-widget-item-desc')).not.toHaveProperty('white-space')
    // Monaco outlines focused tabindex elements with three classes' weight.
    expect(styles('.monaco-editor .format-profile-widget .format-profile-widget-list:focus')).toEqual({ outline: 'none' })
    widget.dispose()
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
    w4.afterRender(2)
    w4.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }))
    expect(onOpenStudio).toHaveBeenCalledTimes(1)
    expect(m4.removeContentWidget).toHaveBeenCalledWith(w4)

    // 5. A press outside closes it, and gives the keyboard it held back to the editor, as Escape does
    const elsewhere = document.body.appendChild(document.createElement('button'))
    for (const held of [true, false]) {
      const m5 = createEditorMock()
      const w5 = new FormatProfileWidget(m5.fakeEditor, {
        resolution, profiles: BUILT_IN_FORMAT_PROFILES, hasSelection: false,
        onFormat: vi.fn(), onSetDefault: vi.fn(), onOpenStudio: vi.fn()
      })
      container.append(w5.getDomNode())
      w5.afterRender(2)
      if (!held) elsewhere.focus()
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      expect(m5.removeContentWidget).toHaveBeenCalledWith(w5)
      expect(m5.fakeEditor.focus).toHaveBeenCalledTimes(held ? 1 : 0)
      w5.getDomNode().remove()
    }
    elsewhere.remove()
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

function createFakeModel(initial: string, languageId = 'sql', initialEol: '\n' | '\r\n' = '\n') {
  let value = initial
  let eol: '\n' | '\r\n' = initialEol
  let version = 1
  let disposed = false
  const contentListeners = new Set<() => void>()
  const bookmarks: number[] = []
  const notifyChange = () => {
    for (const cb of contentListeners) cb()
  }
  const applyRangeEdit = (range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }, text: string) => {
    const startOff = positionToOffsetInText(value, range.startLineNumber, range.startColumn)
    const endOff = positionToOffsetInText(value, range.endLineNumber, range.endColumn)
    const oldLines = range.endLineNumber - range.startLineNumber
    const newLines = (text.match(/\r\n|\r|\n/g) ?? []).length
    const lineDelta = newLines - oldLines
    for (let i = 0; i < bookmarks.length; i++) {
      const bm = bookmarks[i]!
      if (bm > range.endLineNumber) bookmarks[i] = bm + lineDelta
      else if (bm >= range.startLineNumber && bm <= range.endLineNumber) {
        bookmarks[i] = range.startLineNumber + Math.min(newLines, bm - range.startLineNumber)
      }
    }
    value = value.slice(0, startOff) + text + value.slice(endOff)
    version += 1
    notifyChange()
  }
  const pushEditOperations = vi.fn((_before, edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
    for (let i = edits.length - 1; i >= 0; i--) {
      applyRangeEdit(edits[i]!.range, edits[i]!.text)
    }
    return null
  })
  const pushStackElement = vi.fn()
  const pushEOL = vi.fn((seq: number) => {
    const nextEol: '\n' | '\r\n' = seq === 1 ? '\r\n' : '\n'
    if (nextEol !== eol) {
      eol = nextEol
      value = value.replace(/\r\n|\r|\n/g, eol)
      version += 1
      notifyChange()
    }
  })
  const setEOL = vi.fn((seq: number) => pushEOL(seq))
  const model = {
    getValue: () => value,
    getValueLength: () => value.length,
    getLineCount: () => value.split(/\r\n|\r|\n/).length,
    setValue: (next: string) => { value = next; version += 1; notifyChange() },
    getEOL: () => eol,
    pushEOL,
    setEOL,
    getPositionAt: (offset: number) => offsetToPositionInText(value, offset),
    getOffsetAt: (pos: { lineNumber: number; column: number }) => positionToOffsetInText(value, pos.lineNumber, pos.column),
    getVersionId: () => version,
    getAlternativeVersionId: () => version,
    isDisposed: () => disposed,
    dispose: () => { disposed = true },
    getLanguageId: () => languageId,
    getOptions: () => ({ indentSize: 4, insertSpaces: true }),
    getFullModelRange: () => {
      const end = offsetToPositionInText(value, value.length)
      return { startLineNumber: 1, startColumn: 1, endLineNumber: end.lineNumber, endColumn: end.column }
    },
    onDidChangeContent: (cb: () => void) => {
      contentListeners.add(cb)
      return { dispose: () => { contentListeners.delete(cb) } }
    },
    pushEditOperations,
    pushStackElement
  }
  return {
    model: model as unknown as editor.ITextModel,
    pushEditOperations,
    pushStackElement,
    pushEOL,
    setEOL,
    addBookmark: (line: number) => { bookmarks.push(line) },
    getBookmarks: () => [...bookmarks],
    setValue: (v: string) => { value = v; version += 1; notifyChange() },
    markDisposed: () => { disposed = true }
  }
}

function createFakeCodeEditor(
  initialModel: editor.ITextModel,
  opts: {
    readOnly?: boolean
    optionReadOnly?: boolean
    selection?: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
    position?: { lineNumber: number; column: number }
    selections?: { selectionStartLineNumber: number; selectionStartColumn: number; positionLineNumber: number; positionColumn: number }[]
  } = {}
) {
  let currentModel: editor.ITextModel | null = initialModel
  let pasteListener: ((e: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } }) => void) | undefined
  let widgets: editor.IContentWidget[] = []
  const executeEdits = vi.fn((_source: string, edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[]) => {
    if (currentModel && edits.length > 0) {
      currentModel.pushEditOperations([], edits as never, () => null)
    }
    return true
  })
  const pushUndoStop = vi.fn()
  let currentSelections = opts.selections ?? [{ selectionStartLineNumber: 5, selectionStartColumn: 40, positionLineNumber: 5, positionColumn: 40 }]
  const setSelections = vi.fn((next: typeof currentSelections) => { currentSelections = next })
  let currentSelection = opts.selection
    ? { ...opts.selection, isEmpty: () => opts.selection!.startLineNumber === opts.selection!.endLineNumber && opts.selection!.startColumn === opts.selection!.endColumn }
    : { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1, isEmpty: () => true }
  const container = document.createElement('div')
  const ed = {
    getModel: () => currentModel,
    setModel: (next: editor.ITextModel | null) => { currentModel = next },
    getRawOptions: () => ({ readOnly: opts.readOnly ?? false }),
    getOption: (id: number) => id === 94 ? (opts.optionReadOnly ?? false) : undefined,
    getPosition: () => opts.position ?? { lineNumber: currentSelection.startLineNumber, column: currentSelection.startColumn },
    getSelection: () => currentSelection,
    getSelections: () => currentSelections,
    getContainerDomNode: () => container,
    focus: vi.fn(),
    addContentWidget: vi.fn((w: editor.IContentWidget) => { widgets.push(w); container.appendChild(w.getDomNode()); w.afterRender?.(2, null) }),
    removeContentWidget: vi.fn((w: editor.IContentWidget) => { widgets = widgets.filter(x => x !== w); w.getDomNode().remove() }),
    executeEdits,
    pushUndoStop,
    setSelections,
    setPosition: vi.fn(),
    revealLineInCenter: vi.fn(),
    onDidPaste: (cb: typeof pasteListener) => { pasteListener = cb; return { dispose: () => { pasteListener = undefined } } }
  }
  return {
    editor: ed as unknown as editor.IStandaloneCodeEditor,
    container,
    getWidgets: () => [...widgets],
    setModel: (next: editor.ITextModel | null) => { currentModel = next },
    setSelection: (sel: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => {
      currentSelection = { ...sel, isEmpty: () => sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn }
    },
    setSelectionsValue: (next: typeof currentSelections) => { currentSelections = next },
    executeEdits,
    pushUndoStop,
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

    // 1. MF2: lintOnlyMode mocks real backend shape (`formattedSql: source, changed: false, wouldChange: true`) and reports exact token count + negative clean case
    const sourceText = m.model.getValue()
    const lintSvc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(sourceText, {
            changed: false,
            wouldChange: true,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: true,
              lintOnly: true,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 9, casing: 3, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.lintOnlyMode': true }),
      notifications
    )
    expect(await lintSvc.formatDocument(ed.editor, doc)).toBe(false)
    expect(ed.executeEdits).not.toHaveBeenCalled()
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('would change 12 token(s)')
    }))

    // Negative lint-only case: `wouldChange: false` and no EOL change -> "no formatting issues found"
    notifications.notify.mockClear()
    const lintCleanSvc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(sourceText, {
            changed: false,
            wouldChange: false,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: false,
              lintOnly: true,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.lintOnlyMode': true }),
      notifications
    )
    expect(await lintCleanSvc.formatDocument(ed.editor, doc)).toBe(false)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('no formatting issues found')
    }))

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
    expect(await okSvc.maybeFormatOnExecute(multiDoc, mExec.model, edExec.editor)).toBe('unchanged')
    expect(await okSvc.maybeFormatOnExecute(doc, mExec.model, edExec.editor)).toBe('applied')
    expect(mExec.model.getValue()).toBe('SELECT a FROM dbo.T;')

    // 5. bindEditor triggers formatOnPaste for the editor's own model and passes exact paste range
    const formatPasteSpy = vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT a FROM dbo.T;') }))
    const pasteSvc = new SqlFormattingService(
      { formatSql: formatPasteSpy },
      makeSettings({ 'textEditor.sqlFormatting.formatOnPaste': true }),
      notifications
    )
    const mPaste = createFakeModel('select 42')
    const edPaste = createFakeCodeEditor(mPaste.model)
    const pasteBinding = pasteSvc.bindEditor(edPaste.editor, model => model === mPaste.model ? doc : undefined)
    edPaste.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 10 })
    await vi.waitFor(() => {
      expect(mPaste.model.getValue()).toBe('SELECT a FROM dbo.T;')
    })
    expect(formatPasteSpy).toHaveBeenCalledWith(expect.objectContaining({
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 }
    }))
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
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy')) as HTMLButtonElement
      await vi.waitFor(() => {
        expect(copyBtn.disabled).toBe(false)
      })

      expect(copyBtn.querySelector('.visually-hidden')?.textContent).toBe('Copy')
      expect(copyBtn.title).toBe('Copy Formatted SQL')
      // Canned sample: Apply MUST be disabled!
      expect(applyBtn).toBeDefined()
      expect(applyBtn.disabled).toBe(true)

      // Switch preview source to Current Editor SQL -> Apply becomes enabled!
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        expect(applyBtn.disabled).toBe(false)
      })

      expect(sourceSelect.title).toBe('Current Editor SQL')

      // Backend returns verification abort -> BOTH Apply and Copy are disabled!
      nextResult = makeFormatResult('select 1', { aborted: true, abortReason: 'Verification failed' })
      const abortedPreview = {
        dialect: 'tsql' as const,
        onDialectChange: vi.fn(),
        options: { ...defaultSqlFormatStyleOptions, indentSize: 2 },
        enabledClasses: defaultEnabledStyleClasses,
        behavior: sqlFormatBehaviorFromSettings(defaultSettings),
        baseVersion: 1,
        profileName: 'Calm Pro',
        hoveredRule: null,
        currentEditorSql: 'select 1'
      }
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, { ...abortedPreview, onApplyToEditor: onApply }))
      })
      await vi.waitFor(() => {
        expect(host.querySelector('.sql-fmt-preview-status')?.getAttribute('data-tone')).toBe('error')
      })
      expect(applyBtn.disabled).toBe(true)
      expect(copyBtn.disabled).toBe(true)
      expect(host.textContent).toContain('“Apply to Query” and Copy are disabled.')
      expect(applyBtn.title).toContain('“Apply to Query” is disabled')
      await act(async () => { root.render(createElement(SqlFormattingPreview, abortedPreview)) })
      expect(host.textContent).toContain('Copy is disabled.')
      expect(host.textContent).not.toContain('Apply to Query')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('leaves a four-pixel gap between the modified dot and its formatting rule label', () => {
    const styles = (selector: string) => Object.fromEntries(stylesheetRules().filter(rule => rule.selector === selector && !rule.at.length).flatMap(rule => rule.declarations).map(item => [item.property, item.value]))
    const offset = styles('.sql-fmt-rule-title-row > .options-row-dot')['inset-inline-start']
    expect(-parseFloat(offset) - parseFloat(styles('.options-row-dot').width)).toBe(4)
  })

  it('calls the rules of a report what the page calls them', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const prevVaria = window.varia
    const report = { ...makeFormatResult('').report, conflicts: [{ rule: 'maxLineWidth', message: 'Too narrow.' }], inactiveRules: [{ rule: 'anchorSpacing', reason: 'disabledByDependency' as const }] }
    ;(window as unknown as { varia: unknown }).varia = { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;', { report }) })) }
    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'tsql', onDialectChange: vi.fn(), options: defaultSqlFormatStyleOptions, enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings), baseVersion: 1, profileName: 'Calm Pro', hoveredRule: null
        }))
      })
      const trigger = host.querySelector<HTMLButtonElement>('[data-sql-fmt-report-trigger="true"]')!
      await vi.waitFor(() => { expect(trigger.textContent).toBe('2') })
      expect(trigger.getAttribute('aria-label')).toBe('Formatting Report · 2 issues')
      expect(trigger.title).toBe('Formatting Report · 2 issues')
      await act(async () => { trigger.click() })
      expect([...document.querySelectorAll('.sql-fmt-report-list li')].map(item => item.textContent)).toEqual(['Max Line Width: Too narrow.', 'Anchor Spacing · disabledByDependency'])
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it.each([
    ['names the profile', { profileId: 'mine' }, true],
    ['has rules of its own on top of the profile', { inlineConfig: { name: 'Repo', extends: 'mine', baseVersion: 1, overrides: { indentSize: 2 } } }, true],
    ['has rules of its own on top of another profile', { inlineConfig: { name: 'Repo', extends: 'varia-calm', baseVersion: 1, overrides: { indentSize: 2 } } }, false],
    ['is not trusted', { trusted: false, profileId: 'mine' }, false]
  ] as const)('counts a profile as in use when the active file\'s trusted folder formats with it: the folder %s', async (_, folder, used) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const prevVaria = window.varia
    const mine: SqlFormatProfile = { id: 'mine', name: 'Mine', baseVersion: 1, extends: 'varia-calm', overrides: {} }
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [mine], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: { found: true, trusted: true, configDir: 'C:\\repo', configPath: 'C:\\repo\\.varia-format.json', folderName: 'repo', ...folder } }))
      }
    }
    try {
      await act(async () => { root.render(createElement(SqlFormattingStudio, { draft: defaultSettings })) })
      const select = host.querySelector<HTMLSelectElement>('#sql-fmt-profile-select')!
      await vi.waitFor(() => { expect([...select.options].map(option => option.value)).toContain('mine') })
      await act(async () => { select.value = 'mine'; select.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(select.value).toBe('mine')
      expect([...host.querySelectorAll('.sql-fmt-meta-pill')].some(pill => pill.textContent === 'Not in use')).toBe(!used)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('keeps the old base when a stale choice would close a cycle through a pending profile', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const previous = window.varia
    const profile = (id: string, base = 'varia-calm'): SqlFormatProfile => ({ id, name: id, extends: base, baseVersion: 1, overrides: {} })
    let customProfiles = [profile('alpha'), profile('beta'), profile('gamma', 'beta'), profile('other'), profile('broken', 'missing')]
    const state = () => ({ ok: true, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles, defaults: { ...defaultScopedDefaults, global: 'beta' } } })
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const saveProfile = vi.fn(async (saved: SqlFormatProfile) => {
      await pending
      customProfiles = customProfiles.map(p => p.id === saved.id ? saved : p)
      return state()
    })
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: async () => ({ ok: true, value: makeFormatResult('SELECT 1;') }),
      formattingProfiles: { listState: async () => state(), saveProfile }
    }
    const choose = (select: HTMLSelectElement, id: string) => act(async () => {
      select.value = id
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    try {
      await act(async () => { root.render(createElement(SqlFormattingStudio, { draft: defaultSettings })) })
      const selected = host.querySelector<HTMLSelectElement>('#sql-fmt-profile-select')!
      const base = host.querySelector<HTMLSelectElement>('#sql-fmt-extends-select')!
      expect(selected.value).toBe('beta')
      await choose(base, 'alpha')
      await choose(selected, 'alpha')
      const choices = [...base.options].map(option => option.value)
      expect(choices).toContain('other')
      for (const id of ['alpha', 'beta', 'gamma', 'broken']) expect(choices).not.toContain(id)
      // Simulate a choice from before the first change. The save path must reject it independently.
      const stale = document.createElement('option')
      stale.value = 'beta'
      base.append(stale)
      await choose(base, 'beta')
      expect(host.querySelector('.sql-fmt-feedback-text [role="alert"]')?.textContent).toContain('Circular')
      expect(base.value).toBe('varia-calm')
      await act(async () => { finish() })
      expect(saveProfile).toHaveBeenCalledTimes(1)
      expect(base.value).toBe('varia-calm')
      await choose(selected, 'broken')
      expect(host.textContent).toContain('Invalid base profile')
      await choose(base, 'other')
      expect(saveProfile).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'broken', extends: 'other' }))
      expect(base.value).toBe('other')
    } finally {
      finish()
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = previous
    }
  })

  it.each(['varia-calm', 'mine'])('queues a keyword edit and an immediate split on the same %s profile (UI-656)', async global => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const previous = window.varia
    let customProfiles: SqlFormatProfile[] = [{ id: 'mine', name: 'Mine', baseVersion: 1, extends: 'varia-calm', overrides: {} }]
    const state = () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles, defaults: { ...defaultScopedDefaults, global } } })
    const saved: SqlFormatProfile[] = []
    let rejectNext = false
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: async () => ({ ok: true, value: makeFormatResult('SELECT 1;') }),
      formattingProfiles: {
        listState: async () => state(),
        saveProfile: async (profile: SqlFormatProfile) => {
          saved.push(profile)
          if (saved.length === 1) await pending
          if (rejectNext) {
            rejectNext = false
            throw new Error('Could not write the profile.')
          }
          customProfiles = [...customProfiles.filter(item => item.id !== profile.id), profile]
          return state()
        }
      }
    }
    try {
      await act(async () => { root.render(createElement(SqlFormattingStudio, { draft: defaultSettings })) })
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Show All'))!.click() })
      const keywords = host.querySelector<HTMLInputElement>('[data-rule="kwCaseOverrides"] input')!
      const enter = async (raw: string) => act(async () => {
        keywords.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keywords, raw)
        keywords.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await enter('in=Upper, frm:lower')
      await act(async () => {
        keywords.blur()
        host.querySelector<HTMLButtonElement>('[data-rule="indentSize"] .sql-fmt-split-btn')!.click()
      })
      expect(saved).toHaveLength(1)
      await act(async () => { finish() })
      expect(saved).toHaveLength(2)
      expect(saved[1].id).toBe(saved[0].id)
      expect(saved[1].overrides).toMatchObject({ kwCaseOverrides: { in: 'upper' }, indentSize: { tsql: expect.any(Number), bq: expect.any(Number) } })

      const feedback = () => host.querySelector('.sql-fmt-feedback-text')!.textContent
      expect(feedback()).toContain('frm:lower')
      await enter('IN=Upper, As=CaPItalize, frm:lower, order=bad, a=upper=b')
      await act(async () => { keywords.blur() })
      expect(saved.at(-1)?.overrides.kwCaseOverrides).toEqual({ in: 'upper', as: 'capitalize' })
      expect(feedback()).toContain('frm:lower')
      expect(feedback()).toContain('order=bad')
      expect(feedback()).toContain('a=upper=b')
      await enter('frm:lower')
      await act(async () => { keywords.blur() })
      expect(feedback()).toContain('frm:lower')
      expect(saved).toHaveLength(3)
      expect(keywords.value).toContain('in=upper')

      // Two controls on the same rule can update before either change has rendered.
      const commaPositions = host.querySelectorAll<HTMLSelectElement>('[data-rule="commaPosContexts"] select')
      await act(async () => {
        commaPositions[0].value = 'leading'
        commaPositions[0].dispatchEvent(new Event('change', { bubbles: true }))
        commaPositions[1].value = 'trailing'
        commaPositions[1].dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(saved.at(-1)?.overrides.commaPosContexts).toMatchObject({ select: 'leading', inList: 'trailing' })
      const sides = host.querySelectorAll<HTMLInputElement>('[data-rule="indentSize"] input')
      await act(async () => {
        sides.forEach((input, i) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(5 + i))
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      })
      expect(saved.at(-1)?.overrides.indentSize).toEqual({ tsql: 5, bq: 6 })

      rejectNext = true
      await enter('from=lower')
      await act(async () => { keywords.blur() })
      expect(feedback()).toContain('Could not write')
      expect(keywords.value).toContain('in=upper')
      await enter('')
      await act(async () => { keywords.blur() })
      expect(feedback()).toContain('Saved profile')
      expect(saved.at(-1)?.overrides.kwCaseOverrides).toBeUndefined()
      expect(saved.at(-1)?.overrides.indentSize).toEqual({ tsql: 5, bq: 6 })
    } finally {
      finish()
      act(() => root.unmount())
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = previous
    }
  })

  it('refreshes the active profile after leaving Options and loads the newest edit on return (UI-656)', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const previous = window.varia
    let custom: SqlFormatProfile = { id: 'mine', name: 'Mine', baseVersion: 1, extends: 'varia-calm', overrides: {} }
    const state = () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [custom], defaults: { ...defaultScopedDefaults, global: 'mine' } } })
    const refresh = vi.fn()
    const workbench = { documents: {}, connections: { get: () => undefined }, sqlFormatting: { refresh } } as unknown as Workbench
    const show = () => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) })) })
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: async () => ({ ok: true, value: makeFormatResult('SELECT 1;') }),
      formattingProfiles: {
        listState: async () => state(),
        saveProfile: async (profile: SqlFormatProfile) => {
          await pending
          custom = profile
          return state()
        }
      }
    }
    try {
      await show()
      await act(async () => { host.querySelector<HTMLButtonElement>('[data-rule="indentSize"] .sql-fmt-split-btn')!.click() })
      await act(async () => { root.render(null) })
      await show()
      await act(async () => { finish() })
      expect(refresh).toHaveBeenCalledOnce()
      expect(host.querySelectorAll('[data-rule="indentSize"] input')).toHaveLength(2)
    } finally {
      finish()
      act(() => root.unmount())
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = previous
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
      const tsqlControl = host.querySelector('select[aria-label="Anchor Spacing (T-SQL)"]') as HTMLSelectElement
      const bqControl = host.querySelector('select[aria-label="Anchor Spacing (BigQuery)"]') as HTMLSelectElement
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
      expect(imported.name).toBe('Split Anchor Test (2)')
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

      // 4. Editing the same built-in again makes a second copy with a name of its own, and says no scope uses it yet.
      const pills = () => [...host.querySelectorAll('.sql-fmt-meta-pill')].map(pill => pill.textContent)
      const pick = (id: string) => act(async () => {
        profileSelect.value = id
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(pills()).toContain('Not in use')
      await pick('bigquery-standard')
      await act(async () => { (host.querySelector('[data-rule="indentSize"] .sql-fmt-split-btn') as HTMLButtonElement).click() })
      expect(savedProfiles.at(-1)!.name).toBe(reExpanded.name.replace('(Custom)', '(Custom 2)'))
      await act(async () => { ([...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Duplicate') as HTMLButtonElement).click() })
      await pick(reExpanded.id)
      await act(async () => { ([...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Duplicate') as HTMLButtonElement).click() })
      await pick(reExpanded.id)
      await act(async () => { ([...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Duplicate') as HTMLButtonElement).click() })
      expect(savedProfiles.at(-1)!.name).toBe(reExpanded.name + ' Copy 2')
      const names = customProfiles.map(profile => profile.name)
      expect(new Set(names).size).toBe(names.length)
      await pick('varia-calm')
      expect(pills()).not.toContain('Not in use')

      // 5. A number the rule cannot take is saved as the nearest one it can, and an emptied field keeps its number: both say so.
      await pick(reExpanded.id)
      const feedback = () => host.querySelector('.sql-fmt-feedback-text')?.textContent
      const type = (text: string) => act(async () => {
        const field = host.querySelector<HTMLInputElement>('input[aria-label="Max Line Width"]')!
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
        field.dispatchEvent(new Event('input', { bubbles: true }))
        field.blur()
      })
      await type('9999')
      expect(savedProfiles.at(-1)!.overrides.maxLineWidth).toBe(240)
      expect(feedback()).toBe('Max Line Width takes a whole number from 40 to 240. It is now 240.')
      await type('120')
      expect(feedback()).toMatch(/^Saved profile/)
      await type('')
      expect(feedback()).toBe('Max Line Width takes a whole number from 40 to 240. It stays at 120.')

      // A failure is said as one, on the same line; the next thing done takes it away.
      const importButton = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Import…') as HTMLButtonElement
      const refused = 'This file is not a Varia formatting profile. Nothing was changed.'
      ;(window as unknown as { varia: { formattingProfiles: { importProfile: { mockResolvedValueOnce(value: unknown): void } } } }).varia.formattingProfiles.importProfile.mockResolvedValueOnce({ ok: false, error: refused })
      await act(async () => { importButton.click() })
      const line = host.querySelector('.sql-fmt-feedback-text')!
      expect(line.getAttribute('data-tone')).toBe('error')
      expect(line.querySelector('[role="alert"]')?.textContent).toBe(refused)
      expect(line.querySelector('[role="alert"] [data-icon="error"]')).not.toBeNull()
      expect(line.querySelector('[role="status"]')?.textContent).toBe('')
      await type('110')
      expect(line.getAttribute('data-tone')).toBeNull()
      expect(line.querySelector('[role="alert"]')).toBeNull()
      expect(line.querySelector('[role="status"]')?.textContent).toMatch(/^Saved profile/)
      // So does moving on to another profile, and a new try that is then canceled.
      const api = (window as unknown as { varia: { formattingProfiles: { importProfile: { mockResolvedValueOnce(value: unknown): void }; exportProfile: unknown } } }).varia.formattingProfiles
      const refuse = async () => {
        api.importProfile.mockResolvedValueOnce({ ok: false, error: refused })
        await act(async () => { importButton.click() })
        expect(line.querySelector('[role="alert"]')?.textContent).toBe(refused)
      }
      await refuse()
      await pick('varia-calm')
      expect(line.getAttribute('data-tone')).toBeNull()
      expect(line.textContent).not.toContain(refused)
      await refuse()
      api.importProfile.mockResolvedValueOnce({ ok: true, value: null })
      await act(async () => { importButton.click() })
      expect(line.querySelector('[role="alert"]')).toBeNull()
      await refuse()
      api.exportProfile = vi.fn(async () => ({ ok: true, value: false }))
      await act(async () => { ([...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Export…') as HTMLButtonElement).click() })
      expect(api.exportProfile).toHaveBeenCalled()
      expect(line.querySelector('[role="alert"]')).toBeNull()
      await pick(reExpanded.id)

      // 6. The rule classes belong to the profile card as switches, apart from the filters.
      const classes = [...host.querySelectorAll<HTMLInputElement>('[aria-label="Formatting profile bar"] [role="switch"]')]
      expect(classes.map(item => item.labels![0].textContent)).toEqual(['Layout [L]', 'Casing [C]', 'Normalize [N]', 'Rewrite [R]'])
      expect(host.querySelector('.sql-fmt-toolbar [role="switch"]')).toBeNull()
      await act(async () => { classes[1].click() })
      expect(savedProfiles.at(-1)!.enabledClasses).toMatchObject({ casing: false })
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('keeps the focus on the page when a rule\'s Reset or a default\'s button takes itself away', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    let customProfiles: SqlFormatProfile[] = [{ id: 'mine', name: 'Mine', baseVersion: 1, extends: 'varia-calm', overrides: { maxLineWidth: 77, indentSize: 3 } }]
    let defaults = { ...defaultScopedDefaults, global: 'mine' } as typeof defaultScopedDefaults
    const state = () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles, defaults } })
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;') })),
      formattingProfiles: {
        listState: async () => state(),
        saveProfile: async (profile: SqlFormatProfile) => { customProfiles = [...customProfiles.filter(item => item.id !== profile.id), profile]; return state() },
        setScopedDefault: async (request: { scope: string; dialect?: 'tsql' | 'bigquery'; profileId: string | null }) => {
          defaults = request.scope === 'global' ? { ...defaults, global: request.profileId } : { ...defaults, dialect: { ...defaults.dialect, [request.dialect!]: request.profileId } }
          return state()
        }
      }
    }
    const named = <T extends HTMLElement>(name: string) => host.querySelector<T>(`[aria-label="${name}"]`)!
    const button = (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim().startsWith(text))!
    const press = async (target: HTMLElement) => { await act(async () => { target.focus() }); await act(async () => { target.click() }); return document.activeElement }
    try {
      await act(async () => { root.render(createElement(SqlFormattingStudio, { draft: defaultSettings })) })
      await act(async () => {})
      // Among the modified rules the row goes with its button.
      expect(button('Mod ').textContent).toBe('Mod 2')
      await act(async () => { button('Mod ').click() })
      expect(button('Mod ').querySelector('[data-icon="check"]')).not.toBeNull()
      const rules = () => [...host.querySelectorAll<HTMLElement>('[data-rule]')]
      expect(rules()).toHaveLength(2)
      const kept = rules()[1]
      expect((await press(rules()[0].querySelector<HTMLElement>('[aria-label^="Reset "]')!))?.closest('[data-rule]')).toBe(kept)
      expect(rules()).toEqual([kept])
      expect(await press(kept.querySelector<HTMLElement>('[aria-label^="Reset "]')!)).toBe(button('Mod '))
      await act(async () => { button('Mod ').click() })

      expect(await press(named('Clear Global Default'))).toBe(named('Global Default Formatting Profile'))
      const profile = host.querySelector<HTMLSelectElement>('#sql-fmt-profile-select')!
      await act(async () => { profile.value = 'varia-calm'; profile.dispatchEvent(new Event('change', { bubbles: true })) })
      const list = host.querySelector<HTMLSelectElement>('[data-rule] select:not(:disabled)')!
      await act(async () => { list.value = [...list.options].find(option => !option.selected)!.value; list.dispatchEvent(new Event('change', { bubbles: true })) })
      const promote = button('Set as T-SQL Default')
      expect(await press(promote)).toBe(named('T-SQL Default Formatting Profile'))
      expect(promote.isConnected).toBe(false)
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
        subscribe: () => () => {},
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
      await vi.waitFor(() => {
        expect(formatMock).toHaveBeenCalledTimes(1)
      })

      // Switch to Current Editor SQL -> immediately while debounce/request is pending, Apply MUST remain disabled (stale sample cannot be applied!)
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(applyBtn.disabled).toBe(true)

      // Wait until the currentEditor request is in-flight; still disabled!
      await vi.waitFor(() => {
        expect(pendingResolve).toBeDefined()
      })
      expect(applyBtn.disabled).toBe(true)

      // Backend returns error -> Apply stays disabled!
      const rejectFirst = pendingResolve!
      pendingResolve = undefined
      await act(async () => { rejectFirst({ ok: false, error: 'Backend restarting' }); await Promise.resolve() })
      expect(applyBtn.disabled).toBe(true)

      // Trigger retry button to recover when backend comes back!
      const retryBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry') as HTMLButtonElement
      expect(retryBtn).toBeDefined()
      await act(async () => { retryBtn.click() })
      await vi.waitFor(() => {
        expect(pendingResolve).toBeDefined()
      })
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
      expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Apply to Query')).toBe(false)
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
      expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Apply to Query')).toBe(false)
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

      const tiers = [...host.querySelectorAll('button')].map(button => button.textContent).filter(text => /^(Essentials|Show All) /.test(text ?? ''))
      expect(tiers).toEqual(['Essentials 12', expect.stringMatching(/^Show All \d+$/)])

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
      const searchInput = host.querySelector('input[aria-label="Search Formatting Rules"]') as HTMLInputElement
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
    await Promise.resolve()
    expect(formatSpy).not.toHaveBeenCalled()
    b1.dispose()

    const edCross = createFakeCodeEditor(sqlModel.model)
    const b2 = svc.bindEditor(edCross.editor, () => crossDoc)
    edCross.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 8 })
    await Promise.resolve()
    expect(formatSpy).not.toHaveBeenCalled()
    b2.dispose()

    const edXml = createFakeCodeEditor(xmlModel.model)
    const b3 = svc.bindEditor(edXml.editor, () => plainDoc)
    edXml.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 })
    await Promise.resolve()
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
        subscribe: () => () => {},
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
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy')) as HTMLButtonElement
      await vi.waitFor(() => {
        expect(applyBtn.disabled).toBe(false)
        expect(copyBtn.disabled).toBe(false)
      })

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

      await vi.waitFor(() => {
        expect(releaseNext).toBeDefined()
      })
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
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => {
        expect(applyBtn.disabled).toBe(false)
      })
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
    expect(await p).toBe('stale')
    expect(ed.executeEdits).not.toHaveBeenCalled()
    expect(m.model.getValue()).toBe('select 1;\nselect 2;')
  })
})

describe('PR #1000 review regressions (Must Fix 1–5, Should Fix 1–13, Nits 1–5)', () => {
  it('MF-1: formatOnExecute, formatOnPaste, and formatOnSave never apply or execute unconfirmed Rewrite edits when confirmRewriteDiff is ON', async () => {
    const rewriteReport = {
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
    const formatSpy = vi.fn(async (_req: { enabledClasses?: { rewrite: boolean } }) => ({
      ok: true as const,
      value: makeFormatResult('SELECT a FROM dbo.T WHERE 1 = 1 AND a = 1;', { report: rewriteReport })
    }))
    const notifications = { notify: vi.fn() }
    const settings = makeSettings({
      'textEditor.sqlFormatting.confirmRewriteDiff': true,
      'textEditor.sqlFormatting.formatOnExecute': true,
      'textEditor.sqlFormatting.formatOnPaste': true,
      'textEditor.sqlFormatting.formatOnSave': true
    })
    const svc = new SqlFormattingService({ formatSql: formatSpy }, settings, notifications)
    const doc: QueryDocument = { id: 'rw-auto', name: 'Auto.sql', dirty: true, savedVersionId: null, database: 'master' }

    // 1. formatOnExecute disables rewrite in request AND refuses mutation if backend still reports rewrite > 0
    const mExec = createFakeModel('select a from dbo.T where a = 1;')
    const edExec = createFakeCodeEditor(mExec.model)
    expect(await svc.maybeFormatOnExecute(doc, mExec.model, edExec.editor)).toBe('unchanged')
    expect(formatSpy.mock.calls[0][0].enabledClasses?.rewrite).toBe(false)
    expect(mExec.model.getValue()).toBe('select a from dbo.T where a = 1;')
    expect(edExec.executeEdits).not.toHaveBeenCalled()

    // 2. formatOnPaste disables rewrite in request AND refuses mutation if backend still reports rewrite > 0
    formatSpy.mockClear()
    const mPaste = createFakeModel('select a from dbo.T where a = 1;')
    const edPaste = createFakeCodeEditor(mPaste.model)
    const sub = svc.bindEditor(edPaste.editor, () => doc)
    edPaste.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 33 })
    await vi.waitFor(() => {
      expect(formatSpy).toHaveBeenCalledTimes(1)
    })
    expect(formatSpy.mock.calls[0][0].enabledClasses?.rewrite).toBe(false)
    expect(mPaste.model.getValue()).toBe('select a from dbo.T where a = 1;')
    expect(edPaste.executeEdits).not.toHaveBeenCalled()
    sub.dispose()

    // 3. formatOnSave disables rewrite in request AND refuses mutation if backend still reports rewrite > 0
    formatSpy.mockClear()
    const mSave = createFakeModel('select a from dbo.T where a = 1;')
    await svc.maybeFormatOnSave(doc, mSave.model)
    expect(formatSpy).toHaveBeenCalledTimes(1)
    expect(formatSpy.mock.calls[0][0].enabledClasses?.rewrite).toBe(false)
    expect(mSave.model.getValue()).toBe('select a from dbo.T where a = 1;')
  })

  it('MF-2: minimal edit preserves bookmarks below line 10 on a 300-line script (line 250 -> 254) and maps paste caret to end of pasted block', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `SELECT ${i + 1} AS row_${i + 1};`)
    lines[9] = 'select a, b from dbo.Orders where a = 1;'
    const before = lines.join('\n')

    const formattedLines = [...lines]
    formattedLines.splice(9, 1,
      'SELECT',
      '    a,',
      '    b',
      'FROM dbo.Orders',
      'WHERE a = 1;'
    )
    const after = formattedLines.join('\n')

    // Case A: Format Selection on line 10 -> bookmark on line 250 shifts by +4 lines to line 254 (exact statement!)
    const m = createFakeModel(before)
    m.addBookmark(250)
    expect(m.model.getValue().split('\n')[249]).toBe('SELECT 250 AS row_250;')
    const ed = createFakeCodeEditor(m.model, {
      selection: { startLineNumber: 10, startColumn: 1, endLineNumber: 10, endColumn: lines[9].length + 1 },
      selections: [{ selectionStartLineNumber: 10, selectionStartColumn: 1, positionLineNumber: 10, positionColumn: lines[9].length + 1 }]
    })
    const svc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult(after) })) },
      makeSettings({ 'textEditor.sqlFormatting.formatOnPaste': true })
    )
    const doc: QueryDocument = { id: 'bm-doc', name: 'BM.sql', dirty: false, savedVersionId: null, database: 'master' }
    expect(await svc.formatSelection(ed.editor, doc)).toBe(true)
    // Minimal edit MUST NOT touch lines 1-9 or lines 11-300!
    const editArg = ed.executeEdits.mock.calls[0][1][0]
    expect(editArg.range.startLineNumber).toBe(10)
    expect(editArg.range.endLineNumber).toBe(10)
    expect(m.getBookmarks()).toEqual([254])
    expect(m.model.getValue().split('\n')[253]).toBe('SELECT 250 AS row_250;')

    // Case B: Format on Paste on line 10 -> bookmark moves 250 -> 254 AND caret lands at end of pasted block (line 14 col 13)!
    const mPaste = createFakeModel(before)
    mPaste.addBookmark(250)
    const edPaste = createFakeCodeEditor(mPaste.model, {
      selections: [{ selectionStartLineNumber: 10, selectionStartColumn: 20, positionLineNumber: 10, positionColumn: 20 }]
    })
    const sub = svc.bindEditor(edPaste.editor, () => doc)
    edPaste.triggerPaste({ startLineNumber: 10, startColumn: 1, endLineNumber: 10, endColumn: lines[9].length + 1 })
    await vi.waitFor(() => {
      expect(mPaste.getBookmarks()).toEqual([254])
    })
    expect(edPaste.setSelections).toHaveBeenCalledWith([{
      selectionStartLineNumber: 14,
      selectionStartColumn: 13,
      positionLineNumber: 14,
      positionColumn: 13
    }])
    sub.dispose()
  })

  it('MF-5 & SF-13: editingContribution wires formatDocument, formatSelection, formatStatementAtCaret (with range), and formatWithProfile (picker + Shift+Enter + aria-activedescendant)', async () => {
    const m = createFakeModel('select 1;\nselect 2;')
    const ed = createFakeCodeEditor(m.model, {
      selection: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 10 },
      position: { lineNumber: 2, column: 3 }
    })
    const doc: QueryDocument = { id: 'ed-1', name: 'Edit.sql', dirty: false, savedVersionId: null, database: 'master', connectionId: 'conn-1' }
    const formatSpy = vi.fn(async (req: { sql: string; range?: { startLine: number; startColumn: number; endLine: number; endColumn: number } }) => ({ ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) }))
    const resolveStmtSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        dialect: 'sqlserver' as const,
        found: true,
        effectiveSql: 'select 2;',
        summary: 'L2',
        fallbackToBatch: false,
        notes: [],
        lineMap: [],
        primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 10 }
      }
    }))
    const setDefaultSpy = vi.fn(async () => ({
      ok: true as const,
      value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: { ...defaultScopedDefaults, connections: { 'sql:srv': 'river' } } }
    }))
    const notifications = { notify: vi.fn() }
    const sqlFormatting = new SqlFormattingService(
      {
        formatSql: formatSpy,
        resolveStatement: resolveStmtSpy as unknown as SqlFormattingApi['resolveStatement'],
        formattingProfiles: {
          listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
          setScopedDefault: setDefaultSpy,
          resolveFolderConfig: vi.fn(async () => ({
            ok: true as const,
            value: {
              found: true,
              trusted: true,
              configDir: 'C:\\repo',
              configPath: 'C:\\repo\\.varia-format.json',
              folderName: 'repo',
              inlineConfig: { name: 'Repo Style', extends: 'varia-calm', baseVersion: 1, overrides: { indentSize: 2 } }
            }
          }))
        } as unknown as SqlFormattingApi['formattingProfiles']
      },
      makeSettings(),
      notifications,
      undefined,
      id => id === 'conn-1' ? { id: 'conn-1', server: 'srv', providerId: 'sqlserver' } as never : undefined
    )

    const handlers = new Map<string, () => Promise<void> | void>()
    const contrib = editingContribution({
      commands: {
        register: (id: string, def: { run: () => Promise<void> | void }) => { handlers.set(id, def.run); return { dispose: () => {} } },
        reportWarning: vi.fn()
      } as unknown as Workbench['commands'],
      documents: {
        active: doc,
        boundEditor: ed.editor,
        getSnapshot: () => ({ documents: [doc], activeId: doc.id, busy: false }),
        getModel: () => m.model
      } as unknown as Workbench['documents'],
      editorOptions: { toggleWhitespace: vi.fn(), toggleLineNumbers: vi.fn() } as unknown as Workbench['editorOptions'],
      bookmarks: { toggle: vi.fn(), go: vi.fn(), clear: vi.fn() } as unknown as Workbench['bookmarks'],
      editorDialogs: { openGoToLine: vi.fn() } as unknown as Workbench['editorDialogs'],
      quickInput: { show: vi.fn() } as unknown as Workbench['quickInput'],
      platform: 'win32',
      keybindings: { subscribe: () => () => {}, getRules: () => [], getSnapshot: () => ({ rules: [] }) } as unknown as Workbench['keybindings'],
      sqlFormatting,
      settings: { openDialog: vi.fn() } as unknown as Workbench['settings'],
      notifications: notifications as unknown as Workbench['notifications']
    }, {
      editor: {
        registerCommand: vi.fn(() => ({ dispose: () => {} })),
        addKeybindingRules: vi.fn(() => ({ dispose: () => {} })),
        addEditorAction: vi.fn(() => ({ dispose: () => {} }))
      },
      KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4, WinCtrl: 8 },
      KeyCode: {}
    } as never)

    // 1. edit.formatDocument (no range)
    await handlers.get('edit.formatDocument')!()
    expect(formatSpy).toHaveBeenCalledTimes(1)
    expect(formatSpy.mock.calls[0][0].range).toBeUndefined()

    // 2. edit.formatSelection (passes exact selection range)
    m.setValue('select 1;\nselect 2;')
    formatSpy.mockClear()
    await handlers.get('edit.formatSelection')!()
    expect(formatSpy).toHaveBeenCalledTimes(1)
    expect(formatSpy.mock.calls[0][0].range).toEqual({ startLine: 2, startColumn: 1, endLine: 2, endColumn: 10 })

    // 3. edit.formatStatementAtCaret (resolves statement and passes exact primaryRange!)
    m.setValue('select 1;\nselect 2;')
    formatSpy.mockClear()
    await handlers.get('edit.formatStatementAtCaret')!()
    expect(resolveStmtSpy).toHaveBeenCalledWith(expect.objectContaining({ line: 2, column: 3 }))
    expect(formatSpy).toHaveBeenCalledTimes(1)
    expect(formatSpy.mock.calls[0][0].range).toEqual({ startLine: 2, startColumn: 1, endLine: 2, endColumn: 10 })

    // 4. edit.formatWithProfile opens picker with stable option IDs & aria-activedescendant, Shift+Enter on folder row notifies, Shift+Enter on profile calls setScopedDefault!
    const docWithFile: QueryDocument = { ...doc, file: { id: '11111111-1111-4111-8111-111111111111', path: 'C:\\repo\\q.sql', name: 'q.sql', encoding: 'utf8', readOnly: false } }
    Object.assign(doc, docWithFile)
    await handlers.get('edit.formatWithProfile')!()
    const widget = ed.getWidgets()[0]
    expect(widget).toBeDefined()
    const listbox = widget.getDomNode().querySelector('[role="listbox"]') as HTMLElement
    const options = [...listbox.querySelectorAll('[role="option"]')] as HTMLElement[]
    expect(options[0].id).toMatch(/^format-profile-opt-/)
    expect(listbox.getAttribute('aria-activedescendant')).toBe(options[0].id)

    // Shift+Enter on synthetic folder-config row emits subtle feedback toast
    notifications.notify.mockClear()
    widget.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('.varia-format.json')
    }))
    expect(setDefaultSpy).not.toHaveBeenCalled()

    // Re-open picker, ArrowDown to 'varia-calm', verify aria-activedescendant updates, Shift+Enter saves scoped default!
    await handlers.get('edit.formatWithProfile')!()
    const widget2 = ed.getWidgets()[0]
    const listbox2 = widget2.getDomNode().querySelector('[role="listbox"]') as HTMLElement
    const options2 = [...listbox2.querySelectorAll('[role="option"]')] as HTMLElement[]
    widget2.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(listbox2.getAttribute('aria-activedescendant')).toBe(options2[1].id)
    widget2.getDomNode().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    await vi.waitFor(() => {
      expect(setDefaultSpy).toHaveBeenCalledWith({ scope: 'connection', connectionKey: 'sql:srv', profileId: 'varia-calm' })
    })
    contrib.dispose()
  })

  it('SF-2, SF-3, SF-4, SF-5, SF-7 & Nit-4: lineEndings EOL, parseError skippedSpans notice, rewrite-only diff confirm, 401-line Myers diff, auto-format size gate, and read-only toast', async () => {
    const notifications = { notify: vi.fn() }
    const openStudioSpy = vi.fn()
    const doc: QueryDocument = { id: 'q-sf', name: 'SF.sql', dirty: false, savedVersionId: null, database: 'master' }

    // 1. SF-2: lineEndings='crlf' applies pushEOL(1), and repeated run reaches "Already formatted" without pushing another undo stop!
    const mEol = createFakeModel('SELECT 1;\nSELECT 2;', 'sql', '\n')
    const edEol = createFakeCodeEditor(mEol.model)
    const svcEol = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult('SELECT 1;\nSELECT 2;') })) },
      makeSettings({ 'textEditor.sqlFormatting.lineEndings': 'crlf' }),
      notifications
    )
    expect(await svcEol.formatDocument(edEol.editor, doc)).toBe(true)
    expect(mEol.pushEOL).toHaveBeenCalledWith(1)
    expect(mEol.model.getEOL()).toBe('\r\n')
    const undoCallsAfterFirst = edEol.pushUndoStop.mock.calls.length

    notifications.notify.mockClear()
    expect(await svcEol.formatDocument(edEol.editor, doc)).toBe(false)
    expect(edEol.pushUndoStop.mock.calls.length).toBe(undoCallsAfterFirst)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Already formatted') }))

    // 2. SF-3: unchanged SQL with parseError skippedSpans warns instead of saying "Already formatted" and offers Open Formatter Studio action
    notifications.notify.mockClear()
    const mParseErr = createFakeModel('SELECT FROM ;')
    const edParseErr = createFakeCodeEditor(mParseErr.model)
    const svcParseErr = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult('SELECT FROM ;', {
            changed: false,
            wouldChange: false,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: false,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [{ kind: 'parseError', startLine: 1, endLine: 1, reason: 'Incorrect syntax near FROM' }],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings(),
      notifications,
      undefined,
      undefined,
      undefined,
      openStudioSpy
    )
    expect(await svcParseErr.formatDocument(edParseErr.editor, doc)).toBe(false)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'warning',
      message: expect.stringContaining('Skipped 1 statement the formatter could not parse')
    }))
    const action = notifications.notify.mock.calls[0][0].actions?.find((a: { label: string }) => a.label === 'Open Formatter Studio')
    expect(action?.label).toBe('Open Formatter Studio')
    action?.run()
    expect(openStudioSpy).toHaveBeenCalledTimes(1)

    // 3. SF-4: Rewrite confirmation filters to rewrite-attributed hunks even after 6+ casing changes and summarizes remaining changes
    const src7 = Array.from({ length: 8 }, (_, i) => `select col_${i} from dbo.T${i};`).join('\n') + '\nselect id from dbo.Orders where status = 1;'
    const fmt7 = Array.from({ length: 8 }, (_, i) => `SELECT col_${i} FROM dbo.T${i};`).join('\n') + '\nSELECT id FROM dbo.Orders\nWHERE 1 = 1\n    AND status = 1;'
    const mRw = createFakeModel(src7)
    const edRw = createFakeCodeEditor(mRw.model)
    const pickSpy = vi.fn(async (_opts: { items: readonly { id: string; label: string }[] }) => ({ id: 'cancel', label: 'Cancel' }))
    const svcRw = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(fmt7, {
            report: {
              verified: true,
              idempotent: true,
              changed: true,
              wouldChange: true,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 2, casing: 16, normalize: 0, rewrite: 1 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        })),
        formattingProfiles: {
          listState: vi.fn(async () => ({
            ok: true as const,
            value: {
              builtInProfiles: BUILT_IN_FORMAT_PROFILES,
              customProfiles: [{ id: 'rw-anchor', name: 'RW Anchor', baseVersion: 1, extends: 'varia-calm', overrides: { whereAnchor: '1=1' } }],
              defaults: { global: 'rw-anchor', dialect: { tsql: null, bigquery: null }, connections: {} }
            }
          }))
        } as unknown as SqlFormattingApi['formattingProfiles']
      },
      makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }),
      notifications,
      { pick: pickSpy as never }
    )
    expect(await svcRw.formatDocument(edRw.editor, doc)).toBe(false)
    const pickItems = pickSpy.mock.calls[0][0].items
    expect(pickItems.some(item => item.id.startsWith('preview-') && item.label.includes('WHERE 1 = 1'))).toBe(true)
    expect(pickItems.some(item => item.id === 'preview-summary' && item.label.includes('other formatting change'))).toBe(true)

    // 4. SF-5: 401-line inserted-header Myers diff returns 1 changed entry (NOT 803!)
    const base401 = Array.from({ length: 401 }, (_, i) => `SELECT ${i + 1};`).join('\n')
    const inserted401 = '-- Header comment\n' + base401
    const diff401 = buildAttributedDiff(base401, inserted401, defaultSqlFormatStyleOptions, 'tsql')
    const changed401 = diff401.filter(d => d.kind !== 'same')
    expect(changed401).toHaveLength(1)
    expect(changed401[0].kind).toBe('added')
    expect(changed401[0].text).toBe('-- Header comment')
    expect(diff401.filter(d => d.kind === 'same')).toHaveLength(401)

    // 5. SF-7: Automatic triggers skip silently above AUTO_FORMAT_MAX_CHARS (250,000)
    const hugeSql = 'select 1;\n'.repeat(Math.ceil((AUTO_FORMAT_MAX_CHARS + 500) / 10))
    const mHuge = createFakeModel(hugeSql)
    const edHuge = createFakeCodeEditor(mHuge.model)
    const hugeSpy = vi.fn(async () => ({ ok: true as const, value: makeFormatResult(hugeSql) }))
    const svcHuge = new SqlFormattingService(
      { formatSql: hugeSpy },
      makeSettings({
        'textEditor.sqlFormatting.formatOnSave': true,
        'textEditor.sqlFormatting.formatOnPaste': true,
        'textEditor.sqlFormatting.formatOnExecute': true
      }),
      notifications
    )
    await svcHuge.maybeFormatOnSave(doc, mHuge.model, edHuge.editor)
    expect(await svcHuge.maybeFormatOnExecute(doc, mHuge.model, edHuge.editor)).toBe('unchanged')
    const hugePaste = svcHuge.bindEditor(edHuge.editor, () => doc)
    edHuge.triggerPaste({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 10 })
    await Promise.resolve()
    hugePaste.dispose()
    expect(hugeSpy).not.toHaveBeenCalled()

    // 6. Nit-4: Manual format on read-only editor emits subtle info toast
    notifications.notify.mockClear()
    const roEd = createFakeCodeEditor(createFakeModel('select 1').model, { readOnly: true })
    expect(await svcHuge.formatDocument(roEd.editor, doc)).toBe(false)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('read-only')
    }))
  })

  it('MF-3, SF-1, SF-11, SF-13, Nits 2–3 & Perf-2: Studio Folder Trust UI, dialect-locked Apply via formatDocument, live model text, Switch a11y, focus preview, delete confirm, and 500-line preview cap', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const notifications = { notify: vi.fn() }
    const bqModel = createFakeModel('select 1', googleSqlLanguageId)
    const bqEditor = createFakeCodeEditor(bqModel.model)
    const formatDocumentSpy = vi.fn(async () => true)
    const doc: QueryDocument = {
      id: 'bq-studio',
      name: 'BQ.sql',
      dirty: false,
      savedVersionId: null,
      database: '',
      file: { id: '55555555-5555-4555-8555-555555555555', path: 'C:\\repo\\sub\\BQ.sql', name: 'BQ.sql', encoding: 'utf8', readOnly: false }
    }
    const trustFolderSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        found: true,
        trusted: true,
        configDir: 'C:\\repo',
        configPath: 'C:\\repo\\.varia-format.json',
        folderName: 'repo',
        isAncestorDir: true,
        ignoredReason: 'invalid' as const,
        error: 'Bad JSON in .varia-format.json.'
      }
    }))
    const revokeSpy = vi.fn(async () => ({ ok: false as const, error: 'Revoke disk failure' }))
    const deleteSpy = vi.fn(async () => ({
      ok: true as const,
      value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults }
    }))
    const formatSqlSpy = vi.fn(async (req: { sql: string; dialect: string }) => ({ ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) }))
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: formatSqlSpy,
      formattingProfiles: {
        listState: vi.fn(async () => ({
          ok: true as const,
          value: {
            builtInProfiles: BUILT_IN_FORMAT_PROFILES,
            customProfiles: [{ id: 'my-custom', name: 'My Custom', baseVersion: 1, extends: 'varia-calm', overrides: { indentSize: 2 } }],
            defaults: { global: 'my-custom', dialect: { tsql: null, bigquery: null }, connections: {} }
          }
        })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [{ canonicalRoot: 'C:\\trusted-a', trustedAt: '2026-01-01T00:00:00.000Z' }, { canonicalRoot: 'C:\\trusted-b', trustedAt: '2026-01-02T00:00:00.000Z' }] })),
        resolveFolderConfig: vi.fn(async () => ({
          ok: true as const,
          value: {
            found: true,
            trusted: false,
            configDir: 'C:\\repo',
            configPath: 'C:\\repo\\.varia-format.json',
            folderName: 'repo',
            isAncestorDir: true,
            ignoredReason: 'untrusted' as const
          }
        })),
        trustFolder: trustFolderSpy,
        revokeFolderTrust: revokeSpy,
        deleteProfile: deleteSpy,
        saveProfile: vi.fn(async (p: SqlFormatProfile) => ({
          ok: true as const,
          value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [p], defaults: defaultScopedDefaults }
        }))
      }
    }
    const fakeWb = {
      documents: {
        active: doc,
        getModel: () => bqModel.model,
        activeModel: () => bqModel.model,
        editorOf: () => bqEditor.editor
      },
      connections: { get: () => undefined },
      notifications,
      sqlFormatting: { formatDocument: formatDocumentSpy, refresh: vi.fn(async () => {}) }
    } as unknown as Workbench

    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      await vi.waitFor(() => {
        expect((host.querySelector('#sql-fmt-profile-select') as HTMLSelectElement).value).toBe('my-custom')
      })

      // 1. SF-11: Saved immediately indicator + Delete confirmation popover (does NOT delete on first click!)
      expect(host.textContent).toContain('Saved immediately')
      const deleteTrigger = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Delete') as HTMLButtonElement
      await act(async () => { deleteTrigger.click() })
      expect(deleteSpy).not.toHaveBeenCalled()
      const confirmDelete = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Confirm Delete') as HTMLButtonElement
      expect(confirmDelete).toBeDefined()
      await act(async () => { confirmDelete.click() })
      await vi.waitFor(() => {
        expect(deleteSpy).toHaveBeenCalledWith({ profileId: 'my-custom' })
      })

      // 2. SF-13: Every boolean rule Switch has an accessible name (aria-label), and focusing a rule row shows its mini-snippet
      const showAllBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Show All')) as HTMLButtonElement
      await act(async () => { showAllBtn.click() })
      const switches = [...host.querySelectorAll('input[role="switch"]')] as HTMLInputElement[]
      expect(switches.length).toBeGreaterThan(0)
      for (const sw of switches) {
        expect((sw.getAttribute('aria-label') ?? sw.labels?.[0]?.textContent ?? '').trim()).not.toBe('')
      }
      const ruleRow = host.querySelector('[data-rule="nlAfterSelect"]') as HTMLElement
      await act(async () => { ruleRow.dispatchEvent(new FocusEvent('focusin', { bubbles: true })) })
      expect(host.querySelector('.sql-fmt-hover-head strong')?.textContent).toBe('Newline after SELECT')

      // 3. MF-3 & Nit-3: Folder Trust popover displays full configDir + configPath + ancestor note, passes expectedConfigDir, renders trusted-but-invalid error, and surfaces failed Revoke via toast!
      const trustTrigger = host.querySelector('button[title="Manage Trusted SQL Formatting Folders"]') as HTMLButtonElement
      await act(async () => { trustTrigger.click() })
      const popover = document.querySelector('[aria-label="SQL Folder Trust"]') as HTMLElement
      expect(popover.textContent).toContain('C:\\repo')
      expect(popover.textContent).toContain('C:\\repo\\.varia-format.json')
      expect(popover.textContent).toContain('parent folder')
      const trustBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Trust Folder') as HTMLButtonElement
      const heading = popover.querySelector('[data-autofocus]')
      expect(document.activeElement).toBe(heading)
      await act(async () => { trustBtn.focus(); trustBtn.click() })
      expect(document.activeElement).toBe(heading)
      await vi.waitFor(() => {
        expect(trustFolderSpy).toHaveBeenCalledWith('55555555-5555-4555-8555-555555555555', 'C:\\repo')
      })
      // Trusted-but-invalid error is rendered clearly inside the popover AND Trust button is gone!
      expect(popover.textContent).toContain('invalid')
      expect(popover.textContent).toContain('Bad JSON in .varia-format.json.')
      expect([...popover.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Trust Folder')).toBe(false)

      // Failed Revoke notifies via NotificationService toast!
      notifications.notify.mockClear()
      const revokeBtn = [...popover.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Revoke') as HTMLButtonElement
      await act(async () => { revokeBtn.click() })
      await vi.waitFor(() => {
        expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error', message: 'Revoke disk failure' }))
      })

      // What was done and what could not be read after it are said together, once, as a failure; never the plain success over it.
      const api = (window as unknown as { varia: { formattingProfiles: Record<'resolveFolderConfig' | 'listTrustedFolders', { mockResolvedValueOnce(value: unknown): void }> } }).varia.formattingProfiles
      const line = host.querySelector('.sql-fmt-feedback-text')!
      const press = (label: string) => act(async () => { ([...popover.querySelectorAll('button')].find(b => b.textContent?.trim() === label) as HTMLButtonElement).click() })
      const failedWith = (message: string) => {
        expect(line.getAttribute('data-tone')).toBe('error')
        expect(line.querySelector('[role="alert"]')?.textContent).toBe(message)
        expect(notifications.notify.mock.calls.map(([notice]) => notice.message)).toEqual([message])
        notifications.notify.mockClear()
      }
      notifications.notify.mockClear()
      revokeSpy.mockResolvedValue({ ok: true, value: true } as never)
      await press('Revoke')
      expect(line.querySelector('[role="status"]')?.textContent).toBe('Revoked SQL folder trust.')
      expect(notifications.notify).not.toHaveBeenCalled()
      trustFolderSpy.mockResolvedValueOnce({ ok: true, value: { found: true, trusted: true, configDir: 'C:\\repo' } } as never)
      api.listTrustedFolders.mockResolvedValueOnce({ ok: false, error: 'The list is locked.' })
      await press('Trust Folder')
      failedWith('Trusted folder "C:\\repo" for .varia-format.json, but the list of trusted folders could not be refreshed: The list is locked.')
      api.resolveFolderConfig.mockResolvedValueOnce({ ok: false, error: 'The folder is offline.' })
      await press('Revoke')
      failedWith('Revoked SQL folder trust, but the active file\'s folder could not be checked again: The folder is offline.')

      // 4. SF-1, Nit-2 & Perf-2: Live editor edit updates Current Editor SQL preview (capped at PREVIEW_MAX_LINES), locks dialect to BigQuery, and Apply delegates to sqlFormatting.formatDocument!
      const huge2k = Array.from({ length: 2000 }, (_, i) => `select col_${i} from t;`).join('\n')
      await act(async () => { bqModel.setValue(huge2k) })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      // Try switching dialect filter to T-SQL while on currentEditor -> preview MUST stay locked to BigQuery!
      const dialectSelect = host.querySelector('select[aria-label="Filter Rules by Dialect"]') as HTMLSelectElement
      await act(async () => {
        dialectSelect.value = 'tsql'
        dialectSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => {
        expect(applyBtn.disabled).toBe(false)
      })
      expect(host.querySelectorAll('.sql-fmt-code-line')).toHaveLength(PREVIEW_MAX_LINES)
      expect(host.querySelector('[data-preview-truncated="true"]')).toBeTruthy()
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Copy') as HTMLButtonElement
      expect(copyBtn.title).toBe(`Copy Formatted Preview (first ${PREVIEW_MAX_LINES} lines)`)
      const lastFmtReq = formatSqlSpy.mock.calls.at(-1)?.[0]
      expect(lastFmtReq?.dialect).toBe('bigquery')

      await act(async () => { applyBtn.click() })
      expect(formatDocumentSpy).toHaveBeenCalledWith(bqEditor.editor, doc, expect.objectContaining({
        overrideProfileId: 'varia-calm',
        skipLintOnly: true,
        overrideBehavior: expect.objectContaining({ lintOnlyMode: false })
      }))
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('computeMinimalTextEdit never splits CRLF in next and buildAttributedDiff normalizes bare CR line endings', () => {
    // When `current` has LF and `next` has CRLF sharing trailing `\nb`, suffix trim must back out of `next`'s `\r\n`!
    const edit = computeMinimalTextEdit('SELECT 1\nFROM t', 'SELECT 1\r\nFROM t')
    expect(edit).not.toBeNull()
    expect(edit!.text.endsWith('\r')).toBe(false)
    expect('SELECT 1\nFROM t'.slice(0, edit!.startOffset) + edit!.text + 'SELECT 1\nFROM t'.slice(edit!.endOffset)).toBe('SELECT 1\r\nFROM t')

    // Bare `\r` line endings split cleanly into separate lines in buildAttributedDiff
    const diff = buildAttributedDiff('select 1\rselect 2', 'SELECT 1\rSELECT 2', defaultSqlFormatStyleOptions, 'tsql')
    const added = diff.filter(d => d.kind === 'added')
    expect(added.map(d => d.text)).toEqual(['SELECT 1', 'SELECT 2'])
  })
})

describe('PR #1000 Round 2 code review regressions (MF2–3, SF1–9, Nits 2 & 4)', () => {
  it('MF3: F5 with Format on execute cancels execution with toast when user edits buffer or makes a selection while formatSql is in flight', async () => {
    const m = createFakeModel('select * from dbo.Orders;')
    const ed = createFakeCodeEditor(m.model)
    let tab: QueryDocument = { id: 'f5-race', name: 'F5.sql', dirty: false, savedVersionId: null, database: 'master', connectionId: 'conn-1' }
    let formatResolve!: (val: { ok: true; value: FormatSqlResult }) => void
    let formatCalledResolve!: () => void
    const executedCalls: string[] = []
    const notifications = { notify: vi.fn() }
    const sqlFormatting = new SqlFormattingService(
      {
        formatSql: vi.fn(() => new Promise<{ ok: true; value: FormatSqlResult }>(r => {
          formatResolve = r
          formatCalledResolve()
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.formatOnExecute': true }),
      notifications
    )
    const handlers = new Map<string, () => unknown>()
    const contrib = queryContribution(
      {
        commands: { register: (id: string, spec: { run: () => unknown }) => { handlers.set(id, spec.run); return { dispose: () => {} } } } as unknown as Workbench['commands'],
        queries: {
          subscribe: () => () => {},
          canExecute: () => true,
          isRunning: () => false,
          executionVersion: () => 1,
          execute: vi.fn(async () => { executedCalls.push(m.model.getValue()) })
        } as unknown as Workbench['queries'],
        documents: {
          active: tab,
          get: (id: string) => id === tab.id ? tab : undefined,
          getModel: () => m.model,
          editorOf: () => ed.editor,
          getSnapshot: () => ({ documents: [tab], activeId: tab.id, busy: false })
        } as unknown as Workbench['documents'],
        connections: { isLive: () => true, connectionTargets: { get: () => undefined } } as unknown as Workbench['connections'],
        targets: {} as unknown as Workbench['targets'],
        quickInput: {} as unknown as Workbench['quickInput'],
        events: { emit: vi.fn() } as unknown as Workbench['events'],
        backend: { getSnapshot: () => ({ state: { status: 'ready' } }) } as unknown as Workbench['backend'],
        settings: makeSettings({ 'textEditor.sqlFormatting.formatOnExecute': true }) as unknown as Workbench['settings'],
        notifications: notifications as unknown as Workbench['notifications'],
        sqlFormatting
      },
      { databases: vi.fn(async () => ({ ok: true as const, value: [] })) }
    )

    // Case 1: User types a dangerous statement while formatSql is pending -> MUST cancel and NEVER execute!
    const waitFmt1 = new Promise<void>(r => { formatCalledResolve = r })
    const f5Run1 = handlers.get('query.execute')!() as Promise<void>
    await waitFmt1
    m.setValue('select * from dbo.Orders;\ndelete from dbo.Orders')
    formatResolve({ ok: true, value: makeFormatResult('SELECT * FROM dbo.Orders;') })
    await f5Run1
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('Review the query and run it again')
    }))

    // Case 2: User drags a selection while formatSql is pending -> MUST cancel and NEVER execute!
    notifications.notify.mockClear()
    m.setValue('select 1;\nselect 2;')
    const waitFmt2 = new Promise<void>(r => { formatCalledResolve = r })
    const f5Run2 = handlers.get('query.execute')!() as Promise<void>
    await waitFmt2
    ed.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 10 })
    formatResolve({ ok: true, value: makeFormatResult('SELECT 1;\nSELECT 2;') })
    await f5Run2
    expect(executedCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'info',
      message: expect.stringContaining('Review the query and run it again')
    }))
    contrib.dispose()
  })

  it('SF1: Format Document uses per-hunk minimal edits in real Monaco (line 1 + line 10 expansion + final newline keeps bookmark on line 254)', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `SELECT ${i + 1} AS row_${i + 1};`)
    lines[0] = 'select 1 AS row_1;'
    lines[9] = 'select a, b from dbo.Orders where a = 1;'
    const before = lines.join('\n')

    const afterLines = [...lines]
    afterLines[0] = 'SELECT 1 AS row_1;'
    afterLines.splice(9, 1,
      'SELECT',
      '    a,',
      '    b',
      'FROM dbo.Orders',
      'WHERE a = 1;'
    )
    const after = `${afterLines.join('\n')}\n`

    const realModel = monacoApi.editor.createModel(before, 'sql')
    try {
      const [bookmarkId] = realModel.deltaDecorations([], [{
        range: { startLineNumber: 250, startColumn: 1, endLineNumber: 250, endColumn: 1 },
        options: { isWholeLine: true, glyphMarginClassName: 'varia-bookmark-glyph' }
      }])
      expect(realModel.getLineContent(250)).toBe('SELECT 250 AS row_250;')

      let recordedEdits: readonly { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[] = []
      let currentSelections = [{ selectionStartLineNumber: 250, selectionStartColumn: 1, positionLineNumber: 250, positionColumn: 1 }]
      const realEditor = {
        getModel: () => realModel,
        getSelections: () => currentSelections,
        setSelections: (s: typeof currentSelections) => { currentSelections = [...s] },
        pushUndoStop: () => { realModel.pushStackElement(); return true },
        executeEdits: (_source: string, edits: typeof recordedEdits) => {
          recordedEdits = edits
          realModel.pushEditOperations([], edits.map(e => ({ range: e.range, text: e.text })), () => null)
          return true
        }
      } as unknown as editor.IStandaloneCodeEditor

      const svc = new SqlFormattingService(
        { formatSql: vi.fn(async () => ({ ok: true as const, value: makeFormatResult(after) })) },
        makeSettings()
      )
      const doc: QueryDocument = { id: 'real-monaco-bm', name: 'RealBM.sql', dirty: false, savedVersionId: null, database: 'master' }
      expect(await svc.formatDocument(realEditor, doc)).toBe(true)

      expect(realModel.getValue()).toBe(after)
      // Must emit 3 small hunk edits (NOT a 6,389-char whole-buffer replace!)
      expect(recordedEdits).toHaveLength(3)
      const totalInsertedChars = recordedEdits.reduce((sum, e) => sum + e.text.length, 0)
      expect(totalInsertedChars).toBeLessThan(150)

      // Real Monaco bookmark decoration on line 250 MUST land on line 254 (not 253)!
      const bmRange = realModel.getDecorationRange(bookmarkId!)
      expect(bmRange?.startLineNumber).toBe(254)
      expect(realModel.getLineContent(254)).toBe('SELECT 250 AS row_250;')
    } finally {
      realModel.dispose()
    }
  })

  it('SF2: unsupportedConstruct fallback span does not say "Already formatted", includes lines/reason, and surfaces lastReport in Studio', async () => {
    const source = 'select a\nfrom t\n-- note\njoin u on t.id = u.id\n'
    const notifications = { notify: vi.fn() }
    const openStudio = vi.fn()
    const m = createFakeModel(source, googleSqlLanguageId)
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'bq-fallback', name: 'BQ.sql', dirty: false, savedVersionId: null, database: '' }

    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(source, {
            dialect: 'bigquery',
            changed: false,
            wouldChange: false,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: false,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [{ kind: 'unsupportedConstruct', startLine: 1, endLine: 4, reason: 'Inter-clause comment fell back to verbatim.' }],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings(),
      notifications,
      undefined,
      undefined,
      undefined,
      openStudio
    )

    expect(await svc.formatDocument(ed.editor, doc)).toBe(false)
    expect(notifications.notify).toHaveBeenCalledTimes(1)
    const toastArg = notifications.notify.mock.calls[0]![0]
    expect(toastArg.severity).toBe('warning')
    expect(toastArg.message).not.toContain('Already formatted')
    expect(toastArg.message).toContain('statement the formatter could not lay out safely')
    expect(toastArg.message).toContain('lines 1–4')
    expect(toastArg.message).toContain('Inter-clause comment fell back to verbatim.')
    expect(svc.getSnapshot().lastReport?.skippedSpans).toHaveLength(1)

    // Mounting Studio surfaces the last run's skipped span in the Studio status strip and Formatting Report popover!
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model, editorOf: () => ed.editor },
        connections: { get: () => undefined },
        sqlFormatting: svc,
        notifications
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      const statusText = host.querySelector('.sql-fmt-feedback-strip')?.textContent ?? ''
      expect(statusText).toContain('statement the formatter could not lay out safely')
      expect(statusText).toContain('lines 1–4')

      // While preview source is T-SQL Sample, last editor run skipped spans must NOT pollute the preview badge or popover (SF4)!
      const reportBtn = host.querySelector('[data-sql-fmt-report-trigger="true"]') as HTMLButtonElement
      expect(reportBtn.textContent).toBe('')
      expect(reportBtn.title).toBe('Formatting Report')
      expect(reportBtn.getAttribute('aria-label')).toBe('Formatting Report')

      // Switch preview source to Current Editor SQL -> now last editor run skipped spans ARE counted and surfaced in popover!
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(reportBtn.textContent).toBe('1')
      expect(reportBtn.title).toBe('Formatting Report · 1 issue')
      expect(reportBtn.getAttribute('aria-label')).toBe('Formatting Report · 1 issue')
      await act(async () => { reportBtn.click() })
      expect(document.querySelector('[data-last-run-report="true"]')?.textContent).toContain('unsupportedConstruct')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SF3: Studio preview sends editorIndentSize, editorInsertSpaces, and connectionId; Apply uses draft behavior with lintOnlyMode: false and reports outcome in Studio status strip', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const m = createFakeModel('select a from t;')
    m.model.getOptions = () => ({ indentSize: 2, insertSpaces: false }) as ReturnType<editor.ITextModel['getOptions']>
    const ed = createFakeCodeEditor(m.model)
    const connId = '11111111-1111-4111-8111-111111111111'
    const doc: QueryDocument = { id: 'sf3-doc', name: 'SF3.sql', dirty: false, savedVersionId: null, database: 'master', connectionId: connId }

    const formatSqlSpy = vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) }))
    // Saved settings have lintOnlyMode = true, lineEndings = 'preserve', insertFinalNewline = true!
    const savedSettings = makeSettings({
      'textEditor.sqlFormatting.lintOnlyMode': true,
      'textEditor.sqlFormatting.lineEndings': 'preserve',
      'textEditor.sqlFormatting.insertFinalNewline': true
    })
    const svc = new SqlFormattingService({ formatSql: formatSqlSpy }, savedSettings, { notify: vi.fn() })

    // Draft in Options window edited lineEndings -> 'crlf' and insertFinalNewline -> false (not saved yet!)
    const draftWithEdits = {
      ...defaultSettings,
      'textEditor.sqlFormatting.lintOnlyMode': true,
      'textEditor.sqlFormatting.lineEndings': 'crlf' as const,
      'textEditor.sqlFormatting.insertFinalNewline': false
    }

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: formatSqlSpy,
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model, editorOf: () => ed.editor },
        connections: { get: (id: string) => id === connId ? { id: connId, providerId: 'sqlserver', server: 'srv1' } : undefined },
        sqlFormatting: svc,
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: draftWithEdits }) }))
      })

      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })

      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => {
        expect(applyBtn.disabled).toBe(false)
      })

      // Preview request for Current Editor SQL MUST include editorIndentSize, editorInsertSpaces, and connectionId!
      const previewCall = formatSqlSpy.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(previewCall.connectionId).toBe(connId)
      expect(previewCall.editorIndentSize).toBe(2)
      expect(previewCall.editorInsertSpaces).toBe(false)

      // Click Apply -> MUST run with draft behavior (`lineEndings: 'crlf'`, `insertFinalNewline: false`) AND `lintOnlyMode: false` (NOT saved lintOnlyMode: true!)
      formatSqlSpy.mockClear()
      await act(async () => { applyBtn.click() })
      expect(formatSqlSpy).toHaveBeenCalledTimes(1)
      const applyCall = formatSqlSpy.mock.calls[0]![0] as { behavior?: Record<string, unknown> }
      expect(applyCall.behavior?.lintOnlyMode).toBe(false)
      expect(applyCall.behavior?.lineEndings).toBe('crlf')
      expect(applyCall.behavior?.insertFinalNewline).toBe(false)
      expect(m.model.getValue()).toBe('SELECT A FROM T;')
      expect(host.querySelector('.sql-fmt-feedback-strip')?.textContent).toContain('Applied "Varia Calm Pro"')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SF4: preview caps 930K one-liner at 32 KB, skips redundant calls on edits past cap, keeps Apply enabled on truncated abort, and cancels superseded requests', async () => {
    // 1. Character cap on 930K-char one-line script
    const oneLiner = `SELECT ${'a, '.repeat(310_000)}1;`
    expect(oneLiner.length).toBeGreaterThan(900_000)
    const cappedOneLiner = capPreviewSql(oneLiner)
    expect(cappedOneLiner.truncated).toBe(true)
    expect(cappedOneLiner.truncatedByChars).toBe(true)
    expect(cappedOneLiner.text.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const lines600 = Array.from({ length: 600 }, (_, i) => `select col_${i} from t;`)
    const sql600 = lines600.join('\n')

    const cancelSpy = vi.fn(async () => ({ cancelled: 1 }))
    let holdFirst = false
    const formatSpy = vi.fn((req: { sql: string; requestId?: string }) => {
      if (holdFirst) {
        holdFirst = false
        return new Promise<{ ok: true; value: FormatSqlResult }>(() => {})
      }
      return Promise.resolve({
        ok: true as const,
        value: makeFormatResult(req.sql, { aborted: true, abortReason: 'Unexpected end of file' })
      })
    })
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: formatSpy,
      languageCancel: cancelSpy,
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }

    // SF5: Drive with a real Monaco model via `activeEditorModel` (testing real `onDidChangeContent` -> `readCappedModelSql` -> snapshot dedupe)!
    const realModel = monacoApi.editor.createModel(sql600, 'sql')
    try {
      const renderPreview = (onResult = vi.fn()) =>
        createElement(SqlFormattingPreview, {
          dialect: 'tsql',
          activeEditorDialect: 'tsql',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          activeEditorModel: realModel,
          onApplyToEditor: vi.fn(),
          onResultChange: onResult
        })

      await act(async () => { root.render(renderPreview()) })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => {
        expect(formatSpy).toHaveBeenCalled()
        // Even though the truncated 500-line slice returned `aborted: true`, Apply MUST remain enabled because Apply formats the full document!
        expect(applyBtn.disabled).toBe(false)
      })
      expect(host.textContent).toContain('“Apply to Query” formats the whole query.')
      expect(applyBtn.title).toContain('“Apply to Query” formats the whole query.')
      const callsAfterInitial = formatSpy.mock.calls.length

      // Edit line 600 (past 500-line cap) directly on the real Monaco model AND re-render with a fresh onResultChange closure -> 0 additional formatSql calls!
      await act(async () => {
        realModel.applyEdits([{
          range: { startLineNumber: 600, startColumn: 1, endLineNumber: 600, endColumn: realModel.getLineMaxColumn(600) },
          text: 'select edited_line_600 from t;'
        }])
        root.render(renderPreview(vi.fn()))
      })
      await new Promise(r => setTimeout(r, 340))
      expect(formatSpy).toHaveBeenCalledTimes(callsAfterInitial)

      // Open Formatting Report (portaled to document.body) -> explicitly labels report as covering previewed slice only
      const reportBtn = host.querySelector('[data-sql-fmt-report-trigger="true"]') as HTMLButtonElement
      await act(async () => { reportBtn.click() })
      expect(document.querySelector('[data-report-truncated-slice="true"]')?.textContent).toContain('previewed slice only')

      // Superseded in-flight request via live model edit triggers languageCancel with the previous requestId!
      holdFirst = true
      await act(async () => {
        realModel.setValue(oneLiner)
      })
      await vi.waitFor(() => {
        expect(formatSpy.mock.calls.length).toBeGreaterThan(callsAfterInitial)
      })
      const firstInFlightId = formatSpy.mock.calls.at(-1)?.[0]?.requestId
      expect(firstInFlightId).toBeTruthy()
      await act(async () => {
        realModel.setValue('select 1;')
      })
      await vi.waitFor(() => {
        expect(cancelSpy).toHaveBeenCalledWith([firstInFlightId])
      })
    } finally {
      await act(async () => { root.unmount() })
      realModel.dispose()
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SF5 & Nit 4: Rewrite attribution highlights qualifyDefaultSchema after 6 casing-only lines and pairs multi-line blocks by position', async () => {
    const before = [
      'select 1;',
      'select 2;',
      'select 3;',
      'select 4;',
      'select 5;',
      'select 6;',
      'select a from t;'
    ].join('\n')
    const after = [
      'SELECT 1;',
      'SELECT 2;',
      'SELECT 3;',
      'SELECT 4;',
      'SELECT 5;',
      'SELECT 6;',
      'SELECT a FROM dbo.t;'
    ].join('\n')

    const opts: SqlFormatStyleOptions = {
      ...defaultSqlFormatStyleOptions,
      qualifyDefaultSchema: 'connectionDefault',
      qualifyColumns: 'qualify',
      autoGenAliases: 'initials',
      whereAnchor: '1=1'
    }

    const pickCalls: Array<{ items: readonly { id: string; label: string }[] }> = []
    const pickSpy = vi.fn(async (opts: { items: readonly { id: string; label: string }[] }) => {
      pickCalls.push(opts)
      return { id: 'cancel', label: 'Cancel' }
    })
    const customProfile: SqlFormatProfile = {
      id: 'rw-schema',
      name: 'Schema Rewrite',
      baseVersion: 1,
      extends: 'varia-calm',
      overrides: { qualifyDefaultSchema: 'connectionDefault' }
    }
    const m = createFakeModel(before)
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'sf5-doc', name: 'SF5.sql', dirty: false, savedVersionId: null, database: 'master' }
    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(after, {
            report: {
              verified: true,
              idempotent: true,
              changed: true,
              wouldChange: true,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 7, normalize: 0, rewrite: 1 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        })),
        formattingProfiles: {
          listState: vi.fn(async () => ({
            ok: true as const,
            value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [customProfile], defaults: { ...defaultScopedDefaults, global: 'rw-schema' } }
          }))
        } as unknown as SqlFormattingApi['formattingProfiles']
      },
      makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }),
      { notify: vi.fn() },
      { pick: pickSpy as unknown as Workbench['quickInput']['pick'] }
    )

    expect(await svc.formatDocument(ed.editor, doc)).toBe(false)
    expect(pickSpy).toHaveBeenCalledTimes(1)
    const previewLabels = pickCalls[0]!.items
      .filter(i => i.id.startsWith('preview-'))
      .map(i => i.label)
    // Must show the `dbo.t` Rewrite hunk and its paired removed line, NOT the 6 casing-only lines!
    expect(previewLabels.some(l => l.includes('dbo.t'))).toBe(true)
    expect(previewLabels.some(l => l.includes('select a from t;'))).toBe(true)
    expect(previewLabels.some(l => l.includes('SELECT 1;'))).toBe(false)
    expect(previewLabels.some(l => l.includes('12 other formatting changes'))).toBe(true)

    // Verify qualifyColumns, autoGenAliases, and same-line whereAnchor attribution
    const multiRewriteDiff = buildAttributedDiff(
      'select a from Orders where x = 1;',
      'SELECT o.a FROM dbo.Orders AS o WHERE 1 = 1 AND o.x = 1;',
      opts,
      'tsql',
      undefined,
      defaultEnabledStyleClasses
    )
    const addedLine = multiRewriteDiff.find(d => d.kind === 'added')!
    expect(addedLine.attributedRules).toContain('qualifyDefaultSchema')
    expect(addedLine.attributedRules).toContain('qualifyColumns')
    expect(addedLine.attributedRules).toContain('autoGenAliases')
    expect(addedLine.attributedRules).toContain('whereAnchor')

    // Nit 4: multi-line block `[-r1, -r2, +a1(kwCase), +a2(rewrite)]` pairs `-r2` with `+a2`!
    const paired = selectRewriteConfirmationHunks([
      { kind: 'removed', oldLine: 1, text: 'select 1;', attributedRules: [] },
      { kind: 'removed', oldLine: 2, text: 'select a from t;', attributedRules: [] },
      { kind: 'added', newLine: 1, text: 'SELECT 1;', attributedRules: ['kwCase'] },
      { kind: 'added', newLine: 2, text: 'SELECT a FROM dbo.t;', attributedRules: ['qualifyDefaultSchema'] }
    ])
    expect(paired.selectedHunks.map(h => `${h.kind}:${h.text}`)).toEqual([
      'removed:select a from t;',
      'added:SELECT a FROM dbo.t;'
    ])
    expect(paired.otherFormattingChanges).toBe(2)

    // Audit Finding 3 (Medium): removeExisting must NOT tag unrelated SELECT/FROM lines with whereAnchor
    const removeAnchorDiff = buildAttributedDiff(
      'select a\nfrom t\nwhere 1 = 1\n  and x = 1;',
      'SELECT a\nFROM t\nWHERE x = 1;',
      { ...defaultSqlFormatStyleOptions, whereAnchor: 'removeExisting' },
      'tsql',
      undefined,
      defaultEnabledStyleClasses
    )
    const addedSelect = removeAnchorDiff.find(d => d.kind === 'added' && d.text === 'SELECT a')!
    const addedFrom = removeAnchorDiff.find(d => d.kind === 'added' && d.text === 'FROM t')!
    const addedWhere = removeAnchorDiff.find(d => d.kind === 'added' && d.text === 'WHERE x = 1;')!
    expect(addedSelect.attributedRules).not.toContain('whereAnchor')
    expect(addedFrom.attributedRules).not.toContain('whereAnchor')
    expect(addedWhere.attributedRules).toContain('whereAnchor')

    // Audit Finding 4 (Low): lint-only 0-token wouldChange reports "whitespace/formatting" vs "line endings"
    const lintNotif = { notify: vi.fn() }
    const mLintWs = createFakeModel('SELECT 1;')
    const edLintWs = createFakeCodeEditor(mLintWs.model)
    const lintWsSvc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult('SELECT 1;', {
            changed: false,
            wouldChange: true,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: true,
              lintOnly: true,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.lintOnlyMode': true }),
      lintNotif
    )
    await lintWsSvc.formatDocument(edLintWs.editor, doc)
    expect(lintNotif.notify).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('would change whitespace/formatting.')
    }))

    lintNotif.notify.mockClear()
    const lintEolSvc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult('SELECT 1;', {
            changed: false,
            wouldChange: false,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: false,
              lintOnly: true,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.lintOnlyMode': true, 'textEditor.sqlFormatting.lineEndings': 'crlf' }),
      lintNotif
    )
    await lintEolSvc.formatDocument(edLintWs.editor, doc)
    expect(lintNotif.notify).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('would change line endings.')
    }))
  })

  it('SF6: Detect Style scans pasted Custom SQL rather than the active editor when Custom SQL preview source is selected', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    // Active editor uses UPPERCASE + 4-space indent
    const editorModel = createFakeModel('SELECT\n    a,\n    b\nFROM dbo.Orders\nWHERE a = 1;')
    const doc: QueryDocument = { id: 'sf6-doc', name: 'Editor.sql', dirty: false, savedVersionId: null, database: 'master' }
    const savedProfiles: SqlFormatProfile[] = []
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: savedProfiles, defaults: defaultScopedDefaults } })),
        saveProfile: vi.fn(async (p: SqlFormatProfile) => {
          savedProfiles.push(p)
          return { ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [...savedProfiles], defaults: defaultScopedDefaults } }
        }),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => editorModel.model },
        connections: { get: () => undefined },
        notifications: { notify: vi.fn() }
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })

      // Switch preview source to Custom SQL and paste lowercase + 2-space indented SQL!
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'custom'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const textarea = host.querySelector('textarea[aria-label="Custom SQL Input for Live Preview"]') as HTMLTextAreaElement
      const customLowerSql = 'select\n  a\n  ,b\nfrom dbo.orders\nwhere a = 1\n  and b = 2;'
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(textarea, customLowerSql)
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      })

      const detectBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Detect Style')) as HTMLButtonElement
      await act(async () => { detectBtn.click() })

      const detected = savedProfiles.at(-1)
      expect(detected).toBeDefined()
      // Must detect lowercase keywords & 2-space indent from the pasted Custom SQL, NOT uppercase/4-space from editorModel!
      const kwOverride = detected!.overrides.kwCase as { tsql?: string } | string
      expect(typeof kwOverride === 'string' ? kwOverride : kwOverride?.tsql).toBe('lower')
      const indentOverride = detected!.overrides.indentSize as { tsql?: number } | number
      expect(typeof indentOverride === 'number' ? indentOverride : indentOverride?.tsql).toBe(2)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SF7: typing in active editor while viewing a Canned Sample causes 0 Studio re-renders and 0 getValue() calls', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const m = createFakeModel('select 1;')
    const getValueSpy = vi.spyOn(m.model, 'getValue')
    const onDidChangeSpy = vi.spyOn(m.model, 'onDidChangeContent')
    const doc: QueryDocument = { id: 'sf7-doc', name: 'SF7.sql', dirty: false, savedVersionId: null, database: 'master' }
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model },
        connections: { get: () => undefined },
        notifications: { notify: vi.fn() }
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      // The sample's preview arrives after a debounce and renders once more, reading the editor: on a slow machine that fell among the edits.
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Copy')) as HTMLButtonElement
      await vi.waitFor(() => {
        expect(copyBtn.disabled).toBe(false)
      }, { timeout: 10_000 })
      await act(async () => {})
      // Default preview source is T-SQL Sample: model.onDidChangeContent MUST NOT be subscribed and getValue() MUST NOT be called!
      getValueSpy.mockClear()
      expect(onDidChangeSpy).not.toHaveBeenCalled()
      for (let i = 0; i < 10; i++) {
        await act(async () => { m.setValue(`select ${i};`) })
      }
      expect(getValueSpy).not.toHaveBeenCalled()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('SF9 & Nit 2: Studio follows DocumentService tab switches for folder resolution + Apply target, and renders neutral info when !found + unsafePath', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const doc1: QueryDocument = { id: 'tab-1', name: 'One.sql', dirty: false, savedVersionId: null, database: 'master', file: { id: '11111111-1111-4111-8111-111111111111', path: 'C:\\temp\\One.sql', name: 'One.sql', encoding: 'utf8', readOnly: false } }
    const doc2: QueryDocument = { id: 'tab-2', name: 'Two.sql', dirty: false, savedVersionId: null, database: 'master', file: { id: '22222222-2222-4222-8222-222222222222', path: 'C:\\repo\\Two.sql', name: 'Two.sql', encoding: 'utf8', readOnly: false } }
    const m1 = createFakeModel('select 1;')
    const m2 = createFakeModel('select 2;')
    const ed1 = createFakeCodeEditor(m1.model)
    const ed2 = createFakeCodeEditor(m2.model)

    let snap = { documents: [doc1, doc2], activeId: doc1.id, busy: false }
    const listeners = new Set<() => void>()
    const switchTab = (nextId: string) => {
      snap = { ...snap, activeId: nextId }
      for (const l of listeners) l()
    }

    const resolveFolderSpy = vi.fn(async (fileId?: string) => {
      if (fileId === doc1.file!.id) {
        return { ok: true as const, value: { found: false, trusted: false, ignoredReason: 'unsafePath' as const, error: 'Temporary directory refused.' } }
      }
      return { ok: true as const, value: { found: true, trusted: false, ignoredReason: 'untrusted' as const, configDir: 'C:\\repo', configPath: 'C:\\repo\\.varia-format.json' } }
    })
    const formatDocumentDetailedSpy = vi.fn(async () => ({ status: 'applied' as const, message: 'Applied to Tab 2.' }))

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: resolveFolderSpy
      }
    }
    try {
      const fakeWb = {
        documents: {
          get active() { return snap.documents.find(d => d.id === snap.activeId) },
          getSnapshot: () => snap,
          subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
          getModel: (id: string) => id === doc1.id ? m1.model : m2.model,
          editorOf: (id: string) => id === doc1.id ? ed1.editor : ed2.editor
        },
        connections: { get: () => undefined },
        sqlFormatting: { refresh: vi.fn(async () => {}), formatDocumentDetailed: formatDocumentDetailedSpy },
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      await vi.waitFor(() => {
        expect(resolveFolderSpy).toHaveBeenCalledWith(doc1.file!.id)
      })

      // Nit 2: On doc1 (`found: false`, `ignoredReason: 'unsafePath'`), popover MUST NOT say "Folder config ignored" and MUST show neutral location status!
      const trustBtn = host.querySelector('button[title="Manage Trusted SQL Formatting Folders"]') as HTMLButtonElement
      await act(async () => { trustBtn.click() })
      expect(document.querySelector('.sql-fmt-trust-issue')).toBeNull()
      expect(document.querySelector('[data-location-status="unsafePath"]')?.textContent).toContain('Temporary directory refused')

      // SF9: Switch active tab to doc2 while Options is open -> folder resolution re-runs for doc2 and Apply targets doc2!
      await act(async () => { switchTab(doc2.id) })
      await vi.waitFor(() => {
        expect(resolveFolderSpy).toHaveBeenCalledWith(doc2.file!.id)
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => { expect(applyBtn.disabled).toBe(false) })
      await act(async () => { applyBtn.click() })
      expect(formatDocumentDetailedSpy).toHaveBeenCalledWith(ed2.editor, doc2, expect.objectContaining({ overrideProfileId: 'varia-calm' }))

      // An Apply that failed is said as a failure; one that applied, or that the user canceled, is not.
      const line = host.querySelector('.sql-fmt-feedback-text')!
      expect([line.getAttribute('data-tone'), line.textContent]).toEqual([null, 'Applied to Tab 2.'])
      for (const [status, tone] of [['error', 'error'], ['aborted', 'error'], ['stale', 'error'], ['cancelled', null]] as const) {
        const message = `The run ended ${status}.`
        formatDocumentDetailedSpy.mockResolvedValueOnce({ status, message } as never)
        await act(async () => { applyBtn.click() })
        expect([line.getAttribute('data-tone'), line.textContent], status).toEqual([tone, message])
      }
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Round 3 MF2: buildAttributedDiff scales linearly on 1-line SELECT formatted to thousands of lines', () => {
    const buildFixture = (colCount: number) => {
      const cols = Array.from({ length: colCount }, (_, i) => `c${i}`)
      return {
        source: `select ${cols.join(', ')} from t;`,
        formatted: `SELECT\n${cols.map((c, idx) => `    ${c}${idx < cols.length - 1 ? ',' : ''}`).join('\n')}\nFROM dbo.t;`
      }
    }
    const small = buildFixture(1_000)
    const large = buildFixture(8_000)
    expect(large.source.length).toBeGreaterThan(45_000)
    const opts: SqlFormatStyleOptions = {
      ...defaultSqlFormatStyleOptions,
      qualifyDefaultSchema: 'connectionDefault'
    }
    const allClasses = { layout: true, casing: true, normalize: true, rewrite: true }

    // Warm up JIT on both sizes before interleaved timing pairs so CI jitter cannot skew the ratio
    buildAttributedDiff(small.source, small.formatted, opts, 'tsql', undefined, allClasses)
    buildAttributedDiff(large.source, large.formatted, opts, 'tsql', undefined, allClasses)

    const smallTimes: number[] = []
    const largeTimes: number[] = []
    let lastLargeDiff: ReturnType<typeof buildAttributedDiff> = []
    for (let i = 0; i < 5; i++) {
      const tSmall = cpuNow()
      buildAttributedDiff(small.source, small.formatted, opts, 'tsql', undefined, allClasses)
      smallTimes.push(cpuNow() - tSmall)

      const tLarge = cpuNow()
      lastLargeDiff = buildAttributedDiff(large.source, large.formatted, opts, 'tsql', undefined, allClasses)
      largeTimes.push(cpuNow() - tLarge)
    }
    smallTimes.sort((a, b) => a - b)
    largeTimes.sort((a, b) => a - b)
    const smallMs = smallTimes[2]!
    const largeMs = largeTimes[2]!
    expect(lastLargeDiff.length).toBe(8_000 + 3)
    expect(lastLargeDiff.at(-1)?.attributedRules).toContain('qualifyDefaultSchema')
    // Sharp linear-vs-quadratic check (8x input -> < 16x time, vs ~64x for quadratic) plus generous 1,000 ms
    // absolute ceiling at 8,000 columns (~50K chars); the tighter bench gate (`attributeDiff30kOneLineMs: 100ms`)
    // lives in tests/bench/formatting-studio.bench.ts.
    expect(largeMs).toBeLessThan(Math.max(smallMs * 16, 80))
    expect(largeMs).toBeLessThan(1_000)

    const previewCapped = buildAttributedDiff(large.source, large.formatted, opts, 'tsql', undefined, allClasses, {
      maxRows: PREVIEW_MAX_LINES + 1
    })
    expect(previewCapped).toHaveLength(PREVIEW_MAX_LINES + 1)

    const confirmDiff = buildAttributedDiff(large.source, large.formatted, opts, 'tsql', undefined, allClasses, {
      rewriteOnly: true, maxAttributedLines: 25_000
    })
    const hunks = selectRewriteConfirmationHunks(confirmDiff)
    expect(hunks.hasAttributedRewrite).toBe(true)
    expect(hunks.selectedHunks.some(h => h.text.includes('dbo.t'))).toBe(true)
  })

  it('Round 3 SF1: Studio preview and Apply send identical editorRulerColumn when ruler is off (0) and when set (88)', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const m = createFakeModel('select a, b from t;')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'sf1-ruler-doc', name: 'Ruler.sql', dirty: false, savedVersionId: null, database: 'master' }
    const previewRulers: Array<number | undefined> = []
    const applyRulers: Array<number | undefined> = []

    const rulerProfile: SqlFormatProfile = {
      id: 'custom-editor-ruler',
      name: 'Editor Ruler Profile',
      description: 'Tests maxLineWidthMode: editorRuler with 120-col fallback',
      baseVersion: 1,
      extends: 'compact',
      overrides: {
        maxLineWidthMode: 'editorRuler',
        maxLineWidth: 120
      }
    }
    const formatApi = vi.fn(async (req: { sql: string; editorRulerColumn?: number }) => {
      applyRulers.push(req.editorRulerColumn)
      return { ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) }
    })
    const svc = new SqlFormattingService(
      {
        formatSql: formatApi,
        formattingProfiles: {
          listState: vi.fn(async () => ({
            ok: true as const,
            value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [rulerProfile], defaults: defaultScopedDefaults }
          }))
        } as unknown as SqlFormattingApi['formattingProfiles']
      },
      makeSettings({ 'textEditor.monaco.rulerColumn': 0 }),
      { notify: vi.fn() }
    )
    await svc.ensureLoaded()

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string; editorRulerColumn?: number }) => {
        previewRulers.push(req.editorRulerColumn)
        return { ok: true as const, value: makeFormatResult(req.sql.toUpperCase()) }
      }),
      formattingProfiles: {
        listState: vi.fn(async () => ({
          ok: true as const,
          value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [rulerProfile], defaults: defaultScopedDefaults }
        })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }

    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model, editorOf: () => ed.editor },
        connections: { get: () => undefined },
        sqlFormatting: svc,
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      // 1. Ruler off (0) + profile with `maxLineWidthMode: 'editorRuler'`, `maxLineWidth: 120`
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fakeWb,
          children: createElement(SqlFormattingStudio, { draft: { ...defaultSettings, 'textEditor.monaco.rulerColumn': 0 } })
        }))
      })
      const profileSelect = host.querySelector('.sql-fmt-profile-select') as HTMLSelectElement
      await vi.waitFor(() => {
        expect([...profileSelect.options].some(o => o.value === 'custom-editor-ruler')).toBe(true)
      })
      await act(async () => {
        profileSelect.value = 'custom-editor-ruler'
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => {
        expect(previewRulers.length).toBeGreaterThan(0)
        expect(applyBtn.disabled).toBe(false)
      })
      // Preview must NOT fabricate 100 when ruler is 0!
      expect(previewRulers.at(-1)).toBeUndefined()
      expect(host.querySelector('.sql-fmt-preview-status-text')?.textContent).toContain('120 cols (profile default — editor ruler off)')
      await act(async () => { applyBtn.click() })
      expect(applyRulers.at(-1)).toBeUndefined()
      expect(previewRulers.at(-1)).toBe(applyRulers.at(-1))

      // 2. Draft ruler set to 88 -> BOTH preview and Apply send `editorRulerColumn: 88`!
      m.model.setValue('select x, y from t;')
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fakeWb,
          children: createElement(SqlFormattingStudio, { draft: { ...defaultSettings, 'textEditor.monaco.rulerColumn': 88 } })
        }))
      })
      await vi.waitFor(() => {
        expect(previewRulers.at(-1)).toBe(88)
        expect(applyBtn.disabled).toBe(false)
      })
      expect(host.querySelector('.sql-fmt-preview-status-text')?.textContent).toContain('Ruler 88 cols (editor)')
      await act(async () => { applyBtn.click() })
      expect(applyRulers.at(-1)).toBe(88)
      expect(previewRulers.at(-1)).toBe(applyRulers.at(-1))
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Round 3 SF2: Apply in Studio with confirmRewriteDiff opens confirmation inside Studio DOM (not main-window quickInput)', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const m = createFakeModel('select a from t;')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'sf2-modal-doc', name: 'Modal.sql', dirty: false, savedVersionId: null, database: 'master' }
    const mainQuickInputPick = vi.fn(async () => ({ id: 'apply', label: 'Apply' }))
    const rewriteFormatted = 'SELECT a\nFROM dbo.t;\n'
    const rewriteResult = makeFormatResult(rewriteFormatted, {
      report: {
        verified: true,
        idempotent: true,
        changed: true,
        wouldChange: true,
        lintOnly: false,
        aborted: false,
        linesOverWidth: 0,
        changedTokensByClass: { layout: 1, casing: 2, normalize: 0, rewrite: 1 },
        inactiveRules: [],
        conflicts: [],
        skippedSpans: [],
        ambiguousColumns: [],
        directivesSeen: [],
        sentinelsMasked: 0
      }
    })
    const svc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })) },
      makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }),
      { notify: vi.fn() },
      { pick: mainQuickInputPick as unknown as Workbench['quickInput']['pick'] }
    )
    await svc.ensureLoaded()

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }

    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model, editorOf: () => ed.editor },
        connections: { get: () => undefined },
        sqlFormatting: svc,
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fakeWb,
          children: createElement(SqlFormattingStudio, { draft: { ...defaultSettings, 'textEditor.sqlFormatting.confirmRewriteDiff': true } })
        }))
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => { expect(applyBtn.disabled).toBe(false) })

      // 1. Click Apply -> Studio modal renders inside Studio DOM, main-window quickInput.pick NOT called!
      await act(async () => { applyBtn.click() })
      const modal = host.querySelector('[data-studio-rewrite-confirm="true"]') as HTMLElement | null
      expect(modal).not.toBeNull()
      expect(modal?.querySelector('[role="dialog"]')).not.toBeNull()
      expect(mainQuickInputPick).not.toHaveBeenCalled()

      // Cancel keeps source unchanged
      const cancelBtn = [...modal!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Cancel') as HTMLButtonElement
      await act(async () => { cancelBtn.click() })
      expect(host.querySelector('[data-studio-rewrite-confirm="true"]')).toBeNull()
      expect(m.model.getValue()).toBe('select a from t;')

      // 2. Click Apply again -> confirm inside Studio modal -> applies to editor!
      await act(async () => { applyBtn.click() })
      const modal2 = host.querySelector('[data-studio-rewrite-confirm="true"]') as HTMLElement
      const confirmBtn = [...modal2.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply Rewrite Changes') as HTMLButtonElement
      await act(async () => { confirmBtn.click() })
      expect(host.querySelector('[data-studio-rewrite-confirm="true"]')).toBeNull()
      expect(mainQuickInputPick).not.toHaveBeenCalled()
      expect(m.model.getValue()).toBe(rewriteFormatted)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Round 3 SF4: background Save All skipped span on Tab B does not pollute Tab A, Canned Sample, or Custom SQL preview badge/tone', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const mA = createFakeModel('SELECT 1;')
    const edA = createFakeCodeEditor(mA.model)
    const docA: QueryDocument = { id: 'tab-a', name: 'TabA.sql', dirty: false, savedVersionId: null, database: 'master' }
    const mB = createFakeModel('select broken from')
    const docB: QueryDocument = { id: 'tab-b', name: 'TabB.sql', dirty: true, savedVersionId: null, database: 'master' }

    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async (req: { sql: string }) => ({
          ok: true as const,
          value: makeFormatResult(req.sql, {
            changed: false,
            wouldChange: false,
            report: {
              verified: true,
              idempotent: true,
              changed: false,
              wouldChange: false,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 0, normalize: 0, rewrite: 0 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [{ kind: 'parseError', startLine: 1, endLine: 1, reason: 'Syntax error in Tab B' }],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true }),
      { notify: vi.fn() }
    )
    await svc.ensureLoaded()
    // Background Save All on Tab B produces a parseError skipped span on docB!
    await svc.maybeFormatOnSave(docB, mB.model)
    expect(svc.getSnapshot().lastReportMeta?.docId).toBe('tab-b')
    expect(svc.getSnapshot().lastReport?.skippedSpans).toHaveLength(1)

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }

    try {
      const fakeWb = {
        documents: { active: docA, getModel: (id: string) => id === 'tab-a' ? mA.model : mB.model, editorOf: () => edA.editor },
        connections: { get: () => undefined },
        sqlFormatting: svc,
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      const reportBtn = host.querySelector('[data-sql-fmt-report-trigger="true"]') as HTMLButtonElement
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement

      // Check T-SQL Sample, Custom SQL, and Tab A Current Editor SQL -> ALL stay at Report, with no issues!
      for (const mode of ['tsqlSample', 'custom', 'currentEditor'] as const) {
        await act(async () => {
          sourceSelect.value = mode
          sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await vi.waitFor(() => {
          expect(reportBtn.textContent).toBe('')
          expect(reportBtn.title).toBe('Formatting Report')
        })
        expect(host.querySelector('.sql-fmt-feedback-strip')?.textContent ?? '').not.toContain('Syntax error in Tab B')
      }
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Round 3 SF5: readCappedModelSql enforces 500-line cap, 32 KB char cap, CRLF endings, and surrogate-safe cut', () => {
    // (a) 500-line cap
    const mLines = monacoApi.editor.createModel(Array.from({ length: 650 }, (_, i) => `SELECT ${i};`).join('\n'), 'sql')
    try {
      const snap = readCappedModelSql(mLines)
      expect(snap.truncated).toBe(true)
      expect(snap.truncatedByLines).toBe(true)
      expect(snap.totalLines).toBe(650)
      expect(snap.text.split('\n')).toHaveLength(PREVIEW_MAX_LINES)
    } finally {
      mLines.dispose()
    }

    // (b) 32 KB char cap
    const mChars = monacoApi.editor.createModel(`SELECT '${'a'.repeat(40_000)}';`, 'sql')
    try {
      const snap = readCappedModelSql(mChars)
      expect(snap.truncated).toBe(true)
      expect(snap.truncatedByChars).toBe(true)
      expect(snap.text.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS)
    } finally {
      mChars.dispose()
    }

    // (c) CRLF line endings preserved accurately
    const mCrlf = monacoApi.editor.createModel('SELECT 1;\r\nSELECT 2;\r\nSELECT 3;', 'sql')
    try {
      mCrlf.setEOL(monacoApi.editor.EndOfLineSequence.CRLF)
      const snap = readCappedModelSql(mCrlf)
      expect(snap.truncated).toBe(false)
      expect(snap.text).toBe('SELECT 1;\r\nSELECT 2;\r\nSELECT 3;')
      expect(snap.totalLines).toBe(3)
    } finally {
      mCrlf.dispose()
    }

    // (d) Surrogate pair (😀 = \uD83D\uDE00) straddling the exact 32 KB cut boundary is never split!
    const prefix = 'a'.repeat(PREVIEW_MAX_CHARS - 1)
    const mSurrogate = monacoApi.editor.createModel(`${prefix}😀tail`, 'sql')
    try {
      const snap = readCappedModelSql(mSurrogate)
      expect(snap.truncated).toBe(true)
      expect(snap.truncatedByChars).toBe(true)
      expect(snap.text.length).toBe(PREVIEW_MAX_CHARS - 1)
      const lastCode = snap.text.charCodeAt(snap.text.length - 1)
      expect(lastCode & 0xfc00).not.toBe(0xd800)
    } finally {
      mSurrogate.dispose()
    }

    // (e) Truncated CRLF cut landing directly between `\r` and `\n` never emits a trailing lone `\r`!
    const mCrlfCut = monacoApi.editor.createModel('SELECT 1;\r\nSELECT 2;\r\nSELECT 3;', 'sql')
    try {
      mCrlfCut.setEOL(monacoApi.editor.EndOfLineSequence.CRLF)
      // Line 1 is 9 chars ('SELECT 1;'), followed by '\r\n' at indices 9 and 10 -> maxChars=10 lands between '\r' and '\n'!
      const snap = readCappedModelSql(mCrlfCut, PREVIEW_MAX_LINES, 10)
      expect(snap.truncated).toBe(true)
      expect(snap.truncatedByChars).toBe(true)
      expect(snap.text).toBe('SELECT 1;')
      expect(snap.text.endsWith('\r')).toBe(false)
    } finally {
      mCrlfCut.dispose()
    }
  })

  it('Round 3 Cert #3: Studio Rewrite modal traps Escape inside modal, restores focus on close, and resolves false on unmount', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const m = createFakeModel('select a from t;')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'cert3-modal', name: 'Cert3.sql', dirty: false, savedVersionId: null, database: 'master' }
    const rewriteResult = makeFormatResult('SELECT a\nFROM dbo.t;\n', {
      report: {
        verified: true,
        idempotent: true,
        changed: true,
        wouldChange: true,
        lintOnly: false,
        aborted: false,
        linesOverWidth: 0,
        changedTokensByClass: { layout: 1, casing: 2, normalize: 0, rewrite: 1 },
        inactiveRules: [],
        conflicts: [],
        skippedSpans: [],
        ambiguousColumns: [],
        directivesSeen: [],
        sentinelsMasked: 0
      }
    })
    let lastOutcomePromise: Promise<{ status: string }> | undefined
    const svc = new SqlFormattingService(
      { formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })) },
      makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }),
      { notify: vi.fn() }
    )
    await svc.ensureLoaded()
    const origFormatDetailed = svc.formatDocumentDetailed.bind(svc)
    vi.spyOn(svc, 'formatDocumentDetailed').mockImplementation((...args) => {
      const p = origFormatDetailed(...args)
      lastOutcomePromise = p
      return p
    })

    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async () => ({ ok: true as const, value: rewriteResult })),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: { builtInProfiles: BUILT_IN_FORMAT_PROFILES, customProfiles: [], defaults: defaultScopedDefaults } })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }

    const parentEscapeSpy = vi.fn()
    const onParentKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') parentEscapeSpy() }
    document.addEventListener('keydown', onParentKeyDown)

    try {
      const fakeWb = {
        documents: { active: doc, getModel: () => m.model, editorOf: () => ed.editor },
        connections: { get: () => undefined },
        sqlFormatting: svc,
        notifications: { notify: vi.fn() }
      } as unknown as Workbench

      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: fakeWb,
          children: createElement(SqlFormattingStudio, { draft: { ...defaultSettings, 'textEditor.sqlFormatting.confirmRewriteDiff': true } })
        }))
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      await vi.waitFor(() => { expect(applyBtn.disabled).toBe(false) })

      // 1. Focus Apply, open modal -> Escape on document/backdrop cancels ONLY modal, parent listener never fires, focus restores to Apply!
      applyBtn.focus()
      expect(document.activeElement).toBe(applyBtn)
      await act(async () => { applyBtn.click() })
      const modalBackdrop = host.querySelector('[data-studio-rewrite-confirm="true"]') as HTMLElement
      expect(modalBackdrop).not.toBeNull()
      await act(async () => {
        modalBackdrop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(host.querySelector('[data-studio-rewrite-confirm="true"]')).toBeNull()
      expect(parentEscapeSpy).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(applyBtn)
      expect((await lastOutcomePromise)?.status).toBe('cancelled')

      // 2. Open modal and unmount Studio -> pending confirmRewrite Promise resolves false (cancelled, never hangs!)
      await act(async () => { applyBtn.click() })
      expect(host.querySelector('[data-studio-rewrite-confirm="true"]')).not.toBeNull()
      await act(async () => { root.unmount() })
      expect((await lastOutcomePromise)?.status).toBe('cancelled')
    } finally {
      document.removeEventListener('keydown', onParentKeyDown)
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Round 3 Cert #4 & #5: lastReportsByDocId bounds to 64 LRU entries with clearDocumentReport, and unattributed Rewrite overflow says "changed lines"', async () => {
    const pickCalls: Array<{ items: ReadonlyArray<{ id: string; label: string }> }> = []
    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async (req: { sql: string }) => ({
          ok: true as const,
          value: makeFormatResult(req.sql.toUpperCase(), {
            report: {
              verified: true,
              idempotent: true,
              changed: true,
              wouldChange: true,
              lintOnly: false,
              aborted: false,
              linesOverWidth: 0,
              changedTokensByClass: { layout: 0, casing: 8, normalize: 0, rewrite: 1 },
              inactiveRules: [],
              conflicts: [],
              skippedSpans: [],
              ambiguousColumns: [],
              directivesSeen: [],
              sentinelsMasked: 0
            }
          })
        }))
      },
      makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }),
      { notify: vi.fn() },
      {
        pick: vi.fn(async (opts: { items: ReadonlyArray<{ id: string; label: string }> }) => {
          pickCalls.push(opts)
          return { id: 'cancel', label: 'Cancel' }
        }) as unknown as Workbench['quickInput']['pick']
      }
    )
    await svc.ensureLoaded()

    // #5: 8 changed casing-only lines where backend reported rewrite: 1 but line attribution found 0 Rewrite rules
    // -> fallback overflow label must say "more changed lines", NOT "more rewrite lines"!
    const multiLine = Array.from({ length: 8 }, (_, i) => `select ${i};`).join('\n')
    const mMulti = createFakeModel(multiLine)
    const edMulti = createFakeCodeEditor(mMulti.model)
    const docMulti: QueryDocument = { id: 'doc-overflow', name: 'Overflow.sql', dirty: false, savedVersionId: null, database: 'master' }
    await svc.formatDocument(edMulti.editor, docMulti)
    const summaryItem = pickCalls[0]?.items.find(item => item.id === 'preview-summary')
    expect(summaryItem?.label).toContain('more changed line')
    expect(summaryItem?.label).not.toContain('more rewrite line')

    // #4: Format 70 distinct documents -> lastReportsByDocId stays capped at MAX_SCOPED_LAST_REPORTS (64) LRU
    const svcLru = new SqlFormattingService(
      {
        formatSql: vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) }))
      },
      makeSettings(),
      { notify: vi.fn() }
    )
    await svcLru.ensureLoaded()
    for (let i = 0; i < MAX_SCOPED_LAST_REPORTS + 6; i++) {
      const m = createFakeModel(`SELECT ${i};`)
      const ed = createFakeCodeEditor(m.model)
      await svcLru.formatDocument(ed.editor, { id: `lru-${i}`, name: `Doc${i}.sql`, dirty: false, savedVersionId: null, database: 'master' })
    }
    const keys = Object.keys(svcLru.getSnapshot().lastReportsByDocId ?? {})
    expect(keys).toHaveLength(MAX_SCOPED_LAST_REPORTS)
    expect(keys).not.toContain('lru-0')
    expect(keys).not.toContain('lru-5')
    expect(keys).toContain('lru-6')
    expect(keys).toContain(`lru-${MAX_SCOPED_LAST_REPORTS + 5}`)

    // clearDocumentReport removes the entry and clears top-level lastReport when matching
    const lastId = `lru-${MAX_SCOPED_LAST_REPORTS + 5}`
    svcLru.clearDocumentReport(lastId)
    expect(Object.keys(svcLru.getSnapshot().lastReportsByDocId ?? {})).not.toContain(lastId)
    expect(svcLru.getSnapshot().lastReport).toBeUndefined()
    expect(svcLru.getSnapshot().lastReportMeta).toBeUndefined()
  })

  it('Round 3 Nit 1: selectRewriteConfirmationHunks preserves original block order [-L3, -L4, +L3]', () => {
    const res = selectRewriteConfirmationHunks([
      { kind: 'removed', oldLine: 3, text: 'select a from t;', attributedRules: [] },
      { kind: 'removed', oldLine: 4, text: 'where 1 = 1', attributedRules: ['whereAnchor'] },
      { kind: 'added', newLine: 3, text: 'SELECT a FROM dbo.t;', attributedRules: ['qualifyDefaultSchema'] }
    ])
    expect(res.selectedHunks.map(h => `${h.kind === 'removed' ? '-' : '+'}L${h.oldLine ?? h.newLine}`)).toEqual([
      '-L3',
      '-L4',
      '+L3'
    ])
  })

  it('Round 3 Nit 4: Current Editor SQL on an empty editor shows "Active editor is empty" instead of T-SQL canned sample', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const emptyModel = monacoApi.editor.createModel('   \n  ', 'sql')
    const formatSpy = vi.fn(async (req: { sql: string }) => ({ ok: true as const, value: makeFormatResult(req.sql) }))
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: formatSpy,
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }

    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'bigquery',
          activeEditorDialect: 'bigquery',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          activeEditorModel: emptyModel,
          onApplyToEditor: vi.fn()
        }))
      })
      const callsBeforeSwitch = formatSpy.mock.calls.length
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await new Promise(r => setTimeout(r, 200))
      expect(formatSpy).toHaveBeenCalledTimes(callsBeforeSwitch)
      expect(host.querySelector('[data-empty-current-editor="true"]')?.textContent).toContain('Active editor is empty')
      expect(host.querySelector('.sql-fmt-preview-status-text')?.textContent).toBe('Active editor is empty')
      const report = host.querySelector('[data-sql-fmt-report-trigger="true"]')!
      expect(report.getAttribute('aria-label')).toBe('Formatting Report')
      expect(report.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('info')
      expect(host.textContent).not.toContain('dbo.Orders')
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply to Query') as HTMLButtonElement
      const copyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Copy') as HTMLButtonElement
      expect(applyBtn.disabled).toBe(true)
      expect(copyBtn.disabled).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      emptyModel.dispose()
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Merge audit H2 & M1: formatStatementAtCaret passes mode:format + connectionId + refuses fallbackToBatch/!found with notes, and runFormat + Studio preview forward sanitized database', async () => {
    const resolveCalls: Record<string, unknown>[] = []
    const formatCalls: Record<string, unknown>[] = []
    const notifications = { notify: vi.fn() }
    const connId = '11111111-1111-4111-8111-111111111111'

    let resolveNext: {
      found: boolean
      primaryRange?: { startLine: number; startColumn: number; endLine: number; endColumn: number; kind: string }
      fallbackToBatch?: boolean
      notes: string[]
    } = {
      found: true,
      primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'SELECT' },
      fallbackToBatch: true,
      notes: ['Syntax error prevented statement isolation.']
    }

    const svc = new SqlFormattingService(
      {
        resolveStatement: vi.fn(async (req: Record<string, unknown>) => {
          resolveCalls.push(req)
          return {
            ok: true as const,
            value: {
              dialect: (req.dialect as 'sqlserver' | 'bigquery') ?? 'sqlserver',
              found: resolveNext.found,
              ...resolveNext.primaryRange ? { primaryRange: resolveNext.primaryRange } : {},
              preambleRanges: [],
              effectiveSql: String(req.sql ?? ''),
              lineMap: [],
              summary: '',
              notes: resolveNext.notes,
              fallbackToBatch: resolveNext.fallbackToBatch
            }
          }
        }) as never,
        formatSql: vi.fn(async (req: Record<string, unknown>) => {
          formatCalls.push(req)
          return { ok: true as const, value: makeFormatResult(String(req.sql ?? '').toUpperCase()) }
        }) as never
      },
      makeSettings(),
      notifications as never,
      undefined,
      id => id === connId ? ({ id, server: 'srv', database: 'AppData', serverVersion: '16', generation: 1, providerId: 'sqlserver' } as never) : undefined
    )

    const m = createFakeModel('select 1 from dbo.T')
    const ed = createFakeCodeEditor(m.model)
    const sqlDoc: QueryDocument = { id: 'doc-sql', name: 'Q1.sql', dirty: false, savedVersionId: null, connectionId: connId, database: 'SalesDb' }

    // 1. Refuses fallbackToBatch: true, forwards mode: 'format' and connectionId, and surfaces notes
    expect(await svc.formatStatementAtCaret(ed.editor, sqlDoc)).toBe(false)
    expect(resolveCalls).toHaveLength(1)
    expect(resolveCalls[0]).toMatchObject({ mode: 'format', connectionId: connId, dialect: 'sqlserver', includeBatchSetPreamble: false })
    expect(formatCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'warning',
      message: 'Syntax error prevented statement isolation.'
    }))

    // 2. Refuses found: false even if a primaryRange were present, surfacing notes
    notifications.notify.mockClear()
    resolveNext = {
      found: false,
      primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'SELECT' },
      fallbackToBatch: false,
      notes: ['No executable statement on comment line.']
    }
    expect(await svc.formatStatementAtCaret(ed.editor, sqlDoc)).toBe(false)
    expect(formatCalls).toHaveLength(0)
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'warning',
      message: 'No executable statement on comment line.'
    }))

    // 3. Succeeds when found && !fallbackToBatch and forwards sanitized database in language.formatSql
    resolveNext = {
      found: true,
      primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, kind: 'SELECT' },
      fallbackToBatch: false,
      notes: []
    }
    expect(await svc.formatStatementAtCaret(ed.editor, sqlDoc)).toBe(true)
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0]).toMatchObject({ connectionId: connId, database: 'SalesDb' })

    // 4. Omits invalid BigQuery placeholder `<no default dataset>` while forwarding valid dataset names
    formatCalls.length = 0
    const bqModel = createFakeModel('select 1 from orders', googleSqlLanguageId)
    const bqEd = createFakeCodeEditor(bqModel.model)
    await svc.formatDocument(bqEd.editor, { id: 'bq-1', name: 'BQ.sql', dirty: false, savedVersionId: null, connectionId: connId, database: '<no default dataset>' })
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0].database).toBeUndefined()

    formatCalls.length = 0
    const bqModel2 = createFakeModel('select 1 from orders', googleSqlLanguageId)
    const bqEd2 = createFakeCodeEditor(bqModel2.model)
    await svc.formatDocument(bqEd2.editor, { id: 'bq-2', name: 'BQ2.sql', dirty: false, savedVersionId: null, connectionId: connId, database: 'analytics_ds' })
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0].database).toBe('analytics_ds')
    svc.dispose()

    // 5. SqlFormattingPreview forwards sanitized activeEditorDatabase in Current Editor SQL mode (and omits invalid placeholder)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const previewCalls: Record<string, unknown>[] = []
    const previewModel = monacoApi.editor.createModel('select id from orders', googleSqlLanguageId)
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: Record<string, unknown>) => {
        previewCalls.push(req)
        return { ok: true as const, value: makeFormatResult(String(req.sql ?? '').toUpperCase()) }
      }),
      writeClipboardText: vi.fn(async () => ({ ok: true as const, value: undefined }))
    }

    try {
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'bigquery',
          activeEditorDialect: 'bigquery',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          activeEditorModel: previewModel,
          activeEditorConnectionId: connId,
          activeEditorDatabase: 'analytics_ds',
          onApplyToEditor: vi.fn()
        }))
      })
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        expect(previewCalls.some(c => c.sql === 'select id from orders' && c.database === 'analytics_ds')).toBe(true)
      })

      previewCalls.length = 0
      await act(async () => {
        root.render(createElement(SqlFormattingPreview, {
          dialect: 'bigquery',
          activeEditorDialect: 'bigquery',
          onDialectChange: vi.fn(),
          options: defaultSqlFormatStyleOptions,
          enabledClasses: defaultEnabledStyleClasses,
          behavior: sqlFormatBehaviorFromSettings(defaultSettings),
          baseVersion: 1,
          profileName: 'Calm Pro',
          hoveredRule: null,
          activeEditorModel: previewModel,
          activeEditorConnectionId: connId,
          activeEditorDatabase: '<no default dataset>',
          onApplyToEditor: vi.fn()
        }))
      })
      await vi.waitFor(() => {
        expect(previewCalls.some(c => c.sql === 'select id from orders' && c.database === undefined)).toBe(true)
      })
    } finally {
      await act(async () => { root.unmount() })
      previewModel.dispose()
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
    }
  })

  it('Merge audit R2 M1 & M2: lost connection keeps scoped profile & dialect while omitting connectionId/database from RPCs, and formatRangeDetailed resolves overrideConnectionId scoped defaults', async () => {
    const lostConnId = '22222222-2222-4222-8222-222222222222'
    const liveBqConnId = '33333333-3333-4333-8333-333333333333'
    const resolveCalls: Record<string, unknown>[] = []
    const formatCalls: Record<string, unknown>[] = []

    const customProfile: SqlFormatProfile = {
      id: 'team-bq-profile',
      name: 'Team BQ Style',
      baseVersion: 1,
      extends: 'varia-calm',
      overrides: { kwCase: 'lower' }
    }
    const lostProfile: SqlFormatProfile = {
      id: 'lost-conn-profile',
      name: 'Lost Conn Style',
      baseVersion: 1,
      extends: 'varia-calm',
      overrides: { indentSize: 2 }
    }

    const profilesState: SqlFormatProfilesState = {
      builtInProfiles: BUILT_IN_FORMAT_PROFILES,
      customProfiles: [customProfile, lostProfile],
      defaults: {
        global: 'varia-calm',
        dialect: { tsql: null, bigquery: null },
        connections: {
          'bq:lost-proj': 'lost-conn-profile',
          'bq:live-proj': 'team-bq-profile'
        }
      }
    }

    const connectionsMap = new Map<string, Record<string, unknown>>([
      [lostConnId, { id: lostConnId, server: 'lost-proj', database: 'ds_lost', serverVersion: 'BigQuery', generation: 1, providerId: 'bigquery', lost: true }],
      [liveBqConnId, { id: liveBqConnId, server: 'live-proj', database: 'ds_live', serverVersion: 'BigQuery', generation: 1, providerId: 'bigquery', lost: false }]
    ])

    const svc = new SqlFormattingService(
      {
        formattingProfiles: {
          listState: vi.fn(async () => ({ ok: true as const, value: profilesState }))
        } as never,
        resolveStatement: vi.fn(async (req: Record<string, unknown>) => {
          resolveCalls.push(req)
          return {
            ok: true as const,
            value: {
              dialect: (req.dialect as 'sqlserver' | 'bigquery') ?? 'bigquery',
              found: true,
              primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: String(req.sql ?? '').length + 1, kind: 'SELECT' },
              preambleRanges: [],
              effectiveSql: String(req.sql ?? ''),
              lineMap: [],
              summary: 'L1',
              notes: [],
              fallbackToBatch: false
            }
          }
        }) as never,
        formatSql: vi.fn(async (req: Record<string, unknown>) => {
          formatCalls.push(req)
          return { ok: true as const, value: makeFormatResult(String(req.sql ?? '').toUpperCase()) }
        }) as never
      },
      makeSettings(),
      { notify: vi.fn() } as never,
      undefined,
      id => (id ? connectionsMap.get(id) as never : undefined)
    )

    // 1. Lost connection: formatDocument & formatStatementAtCaret STILL resolve the connection's scoped profile & BigQuery dialect,
    //    but omit connectionId and database from language.formatSql and language.resolveStatement so backend never throws NOT_CONNECTED.
    const lostModel = createFakeModel('select 1 from orders', 'sql')
    const lostEd = createFakeCodeEditor(lostModel.model)
    const lostDoc: QueryDocument = { id: 'doc-lost', name: 'Lost.sql', dirty: false, savedVersionId: null, connectionId: lostConnId, database: 'ds_lost' }
    expect(await svc.formatDocument(lostEd.editor, lostDoc)).toBe(true)
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0].dialect).toBe('bigquery')
    expect(formatCalls[0].profileName).toBe('Lost Conn Style')
    expect(formatCalls[0].connectionId).toBeUndefined()
    expect(formatCalls[0].database).toBeUndefined()

    lostModel.setValue('select 2 from orders')
    formatCalls.length = 0
    resolveCalls.length = 0
    expect(await svc.formatStatementAtCaret(lostEd.editor, lostDoc)).toBe(true)
    expect(resolveCalls).toHaveLength(1)
    expect(resolveCalls[0].dialect).toBe('bigquery')
    expect(resolveCalls[0].connectionId).toBeUndefined()
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0].profileName).toBe('Lost Conn Style')
    expect(formatCalls[0].connectionId).toBeUndefined()
    expect(formatCalls[0].database).toBeUndefined()

    // 2. overrideConnectionId in formatRangeDetailed resolves Connection / BigQuery Project scoped default even when doc is undefined (e.g. Peek / Cross-Engine)!
    formatCalls.length = 0
    const peekModel = createFakeModel('select id from orders', googleSqlLanguageId)
    const peekEd = createFakeCodeEditor(peekModel.model)
    const outcome = await svc.formatRangeDetailed(
      peekEd.editor,
      peekModel.model,
      undefined,
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 22 },
      { overrideConnectionId: liveBqConnId, overrideDatabase: 'ds_live' }
    )
    expect(outcome.status).toBe('applied')
    expect(formatCalls).toHaveLength(1)
    expect(formatCalls[0].profileName).toBe('Team BQ Style')
    expect(formatCalls[0].dialect).toBe('bigquery')
    expect(formatCalls[0].connectionId).toBe(liveBqConnId)
    expect(formatCalls[0].database).toBe('ds_live')

    // 3. SqlFormattingStudio with a lost connection still resolves the connection's scoped profile & BigQuery dialect,
    //    while omitting connectionId & database from Current Editor SQL preview formatSql calls.
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const studioPreviewCalls: Record<string, unknown>[] = []
    const studioModel = createFakeModel('select a from orders', googleSqlLanguageId)
    const prevVaria = window.varia
    ;(window as unknown as { varia: unknown }).varia = {
      formatSql: vi.fn(async (req: Record<string, unknown>) => {
        studioPreviewCalls.push(req)
        return { ok: true as const, value: makeFormatResult(String(req.sql ?? '').toUpperCase()) }
      }),
      formattingProfiles: {
        listState: vi.fn(async () => ({ ok: true as const, value: profilesState })),
        listTrustedFolders: vi.fn(async () => ({ ok: true as const, value: [] })),
        resolveFolderConfig: vi.fn(async () => ({ ok: true as const, value: null }))
      }
    }
    const fakeWb = {
      documents: { active: lostDoc, getModel: () => studioModel.model, activeModel: () => studioModel.model },
      connections: { get: (id: string) => connectionsMap.get(id) },
      sqlFormatting: svc,
      notifications: { notify: vi.fn() }
    } as unknown as Workbench

    try {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fakeWb, children: createElement(SqlFormattingStudio, { draft: defaultSettings }) }))
      })
      await vi.waitFor(() => {
        expect((host.querySelector('#sql-fmt-profile-select') as HTMLSelectElement).value).toBe('lost-conn-profile')
      })
      studioPreviewCalls.length = 0
      const sourceSelect = host.querySelector('select[aria-label="Preview SQL Source"]') as HTMLSelectElement
      await act(async () => {
        sourceSelect.value = 'currentEditor'
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        expect(studioPreviewCalls.some(c => c.sql === 'select a from orders')).toBe(true)
      })
      const call = studioPreviewCalls.find(c => c.sql === 'select a from orders')!
      expect(call.dialect).toBe('bigquery')
      expect(call.connectionId).toBeUndefined()
      expect(call.database).toBeUndefined()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia: unknown }).varia = prevVaria
      svc.dispose()
    }
  })
})

describe('SqlFormattingService notices', () => {
  it('UI-662 explains a partial statement instead of calling the selection formatted', async () => {
    const { notifications, formatSql, svc, shown } = setup()
    const sql = 'select a,b from t where a=1'
    const ed = createFakeCodeEditor(createFakeModel(sql).model)
    ed.setSelection({ startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 11 })
    try {
      const result = makeFormatResult(sql)
      result.report.conflicts.push({ rule: 'partialStatementRange', message: 'Selection does not cover complete statements.' })
      formatSql.mockResolvedValueOnce({ ok: true, value: result })
      expect(await svc.formatSelection(ed.editor, undefined)).toBe(false)
      expect(shown()).toEqual([expect.stringMatching(/complete statements.*Format Statement at Caret/)])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  // A large script's skipped statements are reported by line, and the lines move as the script is formatted or edited:
  // each run's outcome replaces the last one's for that editor, and a clean run takes a stale warning away. A run that
  // changes the text reports where the printer put the statement (formattedStartLine), as the backend does for a kept one.
  const spanResult = (formattedSql: string, startLine: number, changed: boolean) => makeFormatResult(formattedSql, {
    changed,
    report: {
      verified: true, idempotent: true, changed, wouldChange: changed, lintOnly: false, aborted: false, linesOverWidth: 0,
      changedTokensByClass: { layout: changed ? 1 : 0, casing: 0, normalize: 0, rewrite: 0 }, inactiveRules: [], conflicts: [],
      skippedSpans: [{ kind: 'parseError', startLine, endLine: startLine + 12, reason: 'Unsupported syntax', ...changed ? { formattedStartLine: startLine, formattedEndLine: startLine + 12 } : {} }],
      ambiguousColumns: [], directivesSeen: [], sentinelsMasked: 0
    }
  })
  const setup = (settings: Record<string, unknown> = {}) => {
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    const svc = new SqlFormattingService({ formatSql } as unknown as SqlFormattingApi, makeSettings(settings), notifications, undefined, undefined, undefined, () => {})
    const shown = () => notifications.getSnapshot().visible.map(toast => toast.message)
    return { notifications, formatSql, svc, shown }
  }

  it('keeps one formatter notice per editor, the latest run\'s', async () => {
    const { notifications, formatSql, svc, shown } = setup()
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const other = createFakeCodeEditor(createFakeModel('select 2').model)
    try {
      // The first run formats and skips a statement; running again on the result reports it at its new lines.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1', 40, true) })
      expect(await svc.formatDocument(ed.editor, undefined)).toBe(true)
      expect(shown()).toEqual([expect.stringMatching(/^Formatted SQL \(Skipped 1 .*lines 40–52/)])
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1', 38, false) })
      expect(await svc.formatDocument(ed.editor, undefined)).toBe(false)
      expect(shown()).toEqual([expect.stringMatching(/lines 38–50.*source left unchanged\.$/)])
      // Another editor's notice is its own.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 2', 3, false) })
      await svc.formatDocument(other.editor, undefined)
      expect(shown()).toHaveLength(2)
      // A clean run on the first editor takes its stale warning away and leaves the other's.
      m.setValue('select 1 -- edited')
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1 -- edited') })
      expect(await svc.formatDocument(ed.editor, undefined)).toBe(true)
      expect(shown()).toEqual([expect.stringMatching(/lines 3–15/)])
      // A failed run learned nothing about skipped statements and left the text alone: the warning stays beside the error.
      formatSql.mockResolvedValueOnce({ ok: false, error: 'The formatter is restarting.' })
      await svc.formatDocument(other.editor, undefined)
      expect(shown()).toEqual([expect.stringMatching(/lines 3–15/), 'The formatter is restarting.'])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('leaves the editor\'s warnings as they are when a run is refused or fails, and keeps them in step when it cannot ask about Rewrite', async () => {
    const { notifications, formatSql, svc } = setup()
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const unkeyed = () => notifications.getSnapshot().visible.filter(toast => toast.key === undefined).map(toast => toast.message)
    const text = Array.from({ length: 60 }, (_, index) => `select ${index}`).join('\n')
    const m = createFakeModel(text)
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'refused-notice', name: 'Refused.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      // A whole-document warning and a range warning beside it.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult(text, 40, false) })
      await svc.formatDocument(ed.editor, doc)
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 })
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult(text, 3, false) })
      await svc.formatSelection(ed.editor, doc)
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      const warnings = [expect.stringMatching(/lines 40–52/), expect.stringMatching(/lines 3–15/)]
      expect(keyed()).toEqual(warnings)
      // The tab locked read-only: Format Document and Format Statement at Caret are refused, and the text is as the warnings say.
      const locked = createFakeCodeEditor(m.model, { readOnly: true })
      expect((await svc.formatDocumentDetailed(locked.editor, doc)).status).toBe('cancelled')
      expect(await svc.formatStatementAtCaret(locked.editor, doc)).toBe(false)
      expect(formatSql).toHaveBeenCalledTimes(2)
      expect(keyed()).toEqual(warnings)
      expect(unkeyed()).toEqual(['Cannot format a read-only editor.'])
      // A backend error and an aborted run learned nothing either.
      formatSql.mockResolvedValueOnce({ ok: false, error: 'The formatter is restarting.' })
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('error')
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult(text, { aborted: true, abortReason: 'Formatting output does not parse.' }) })
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('aborted')
      expect(keyed()).toEqual(warnings)
      // Go to statement still lands on the warning's statement.
      const goTo = notifications.getSnapshot().visible.find(toast => /lines 40–52/.test(toast.message))!.actions!.find(action => action.label === 'Go to statement')!
      goTo.run()
      expect(ed.editor.revealLineInCenter).toHaveBeenLastCalledWith(40)
    } finally {
      svc.dispose()
      notifications.dispose()
    }

    // A formatter that has become unavailable refuses the run the same way.
    const quiet = new NotificationService()
    const api: { formatSql?: ReturnType<typeof vi.fn> } = { formatSql: vi.fn(async () => ({ ok: true, value: spanResult('select 2', 7, false) })) }
    const unavailable = new SqlFormattingService(api as unknown as SqlFormattingApi, makeSettings(), quiet, undefined, undefined, undefined, () => {})
    try {
      const other = createFakeCodeEditor(createFakeModel('select 2').model)
      await unavailable.formatDocument(other.editor, undefined)
      delete api.formatSql
      expect(await unavailable.formatDocument(other.editor, undefined)).toBe(false)
      expect(quiet.getSnapshot().visible.map(toast => toast.message)).toEqual([expect.stringMatching(/lines 7–19/), 'SQL formatting is unavailable.'])
    } finally {
      unavailable.dispose()
      quiet.dispose()
    }

    // Without a Rewrite prompt the run fails closed, but it completed: its report updates the warning, as a cancelled prompt does.
    const rewriting = (result: ReturnType<typeof makeFormatResult>) => ({ ok: true, value: { ...result, report: { ...result.report, changedTokensByClass: { layout: 1, casing: 0, normalize: 0, rewrite: 1 } } } })
    const noUi = setup({ 'textEditor.sqlFormatting.confirmRewriteDiff': true })
    const shown = noUi.shown
    const n = createFakeModel('select 1')
    const nEd = createFakeCodeEditor(n.model)
    try {
      noUi.formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await noUi.svc.formatDocument(nEd.editor, undefined)
      noUi.formatSql.mockResolvedValueOnce(rewriting(spanResult('SELECT 1', 43, true)))
      expect((await noUi.svc.formatDocumentDetailed(nEd.editor, undefined)).status).toBe('cancelled')
      expect(n.model.getValue()).toBe('select 1')
      expect(shown()).toEqual([expect.stringMatching(/lines 43–55.*source left unchanged\.$/), 'SQL formatting canceled: Rewrite confirmation UI is unavailable.'])
      // The statement fixed: the run found nothing to skip, so the warning goes.
      noUi.formatSql.mockResolvedValueOnce(rewriting(makeFormatResult('SELECT 1')))
      expect((await noUi.svc.formatDocumentDetailed(nEd.editor, undefined)).status).toBe('cancelled')
      expect(shown()).toEqual(['SQL formatting canceled: Rewrite confirmation UI is unavailable.'])
    } finally {
      noUi.svc.dispose()
      noUi.notifications.dispose()
    }
  })

  it('updates or removes a stale warning on a silent format-on-save run, and never raises a new one', async () => {
    const { notifications, formatSql, svc, shown } = setup({ 'textEditor.sqlFormatting.formatOnSave': true })
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'save-notice', name: 'Save.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      expect(shown()).toEqual([expect.stringMatching(/lines 40–52/)])
      // Three lines inserted above it: the save-time run leaves the text alone, and the warning follows the lines.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 43, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(shown()).toEqual([expect.stringMatching(/lines 43–55/)])
      const id = notifications.getSnapshot().visible[0].id
      // The same outcome again: the toast stays as it is, not read out again.
      const announced = notifications.getSnapshot().announcement?.id
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 43, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(notifications.getSnapshot().visible.map(toast => toast.id)).toEqual([id])
      expect(notifications.getSnapshot().announcement?.id).toBe(announced)
      // The statement fixed: a clean save removes the warning.
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('select 1') })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(shown()).toEqual([])
      // With no warning on screen, a save that skips a statement stays silent.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 43, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(shown()).toEqual([])
      // A warning the user dismissed does not come back on the next save either.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      notifications.dismiss(notifications.getSnapshot().visible[0].id)
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 41, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(shown()).toEqual([])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('rewrites the warning when a silent save names the same statements but reports a different outcome', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'save-outcome-notice', name: 'SaveOutcome.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52.*source left unchanged\.$/)])
      const id = notifications.getSnapshot().visible[0].id
      // SQL added below the skipped statement: the save formats it, so the warning no longer says the source was left alone.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1', 40, true) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(m.model.getValue()).toBe('SELECT 1')
      expect(keyed()).toEqual([expect.stringMatching(/^Formatted SQL \(Skipped 1 .*lines 40–52/)])
      expect(notifications.getSnapshot().visible[0].id).toBe(id)
      // The same outcome on the next save leaves it as it is, not read out again.
      const announced = notifications.getSnapshot().announcement?.id
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1;', 40, true) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(notifications.getSnapshot().announcement?.id).toBe(announced)
      // A save that leaves the text alone says so again.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1;', 40, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52.*source left unchanged\.$/)])
      expect(notifications.getSnapshot().visible.map(toast => toast.id)).toEqual([id])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('never lets a range run remove or rewrite the editor\'s whole-document warning, and shows a manual one\'s own beside it', async () => {
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    let resolveNext: { found: boolean; notes: string[] } = { found: false, notes: [] }
    const resolveStatement = vi.fn(async () => ({
      ok: true as const,
      value: {
        dialect: 'sqlserver' as const, found: resolveNext.found, preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: resolveNext.notes, fallbackToBatch: false,
        ...resolveNext.found ? { primaryRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 9 } } : {}
      }
    }))
    const svc = new SqlFormattingService({ formatSql, resolveStatement } as unknown as SqlFormattingApi,
      makeSettings({ 'textEditor.sqlFormatting.formatOnPaste': true, 'textEditor.sqlFormatting.formatOnExecute': true }), notifications, undefined, undefined, undefined, () => {})
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const selection = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 }
    const ed = createFakeCodeEditor(m.model, { selection })
    const doc: QueryDocument = { id: 'range-notice', name: 'Range.sql', dirty: true, savedVersionId: null, database: 'master' }
    const binding = svc.bindEditor(ed.editor, () => doc)
    const clean = (sql: string) => ({ ok: true, value: makeFormatResult(sql) })
    // A statement at line 3 skipped, and nothing else in the range changed.
    const ownSpan = () => ({ ok: true, value: spanResult(m.model.getValue(), 3, false) })
    try {
      // Format Document reports the statement it skipped at lines 40-52.
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatSelection(ed.editor, doc)
      expect(formatSql).toHaveBeenLastCalledWith(expect.not.objectContaining({ range: expect.anything() }))
      const warning = [expect.stringMatching(/lines 40–52.*source left unchanged\.$/)]
      expect(keyed()).toEqual(warning)
      ed.setSelection(selection)
      // A clean Format Selection leaves it as it is.
      formatSql.mockResolvedValueOnce(clean('SELECT 1'))
      expect(await svc.formatSelection(ed.editor, doc)).toBe(true)
      expect(formatSql).toHaveBeenLastCalledWith(expect.objectContaining({ range: expect.anything() }))
      expect(keyed()).toEqual(warning)
      // One that skips a statement typed since, at line 3, says so beside it: the older warning cannot name that statement.
      formatSql.mockResolvedValueOnce(ownSpan())
      expect(await svc.formatSelection(ed.editor, doc)).toBe(false)
      const own = expect.stringMatching(/lines 3–15.*source left unchanged\.$/)
      expect(keyed()).toEqual([...warning, own])
      // So does one that also formats the rest of the selection, in the same place.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select  1', 3, true) })
      expect(await svc.formatSelection(ed.editor, doc)).toBe(true)
      expect(keyed()).toEqual([...warning, expect.stringMatching(/^Formatted SQL \(Skipped 1 .*lines 3–15/)])
      // Format Statement at Caret: a clean run, a run with its own span, and no statement at the caret.
      resolveNext = { found: true, notes: [] }
      formatSql.mockResolvedValueOnce(clean('SELECT 1;'))
      expect(await svc.formatStatementAtCaret(ed.editor, doc)).toBe(true)
      formatSql.mockResolvedValueOnce(ownSpan())
      await svc.formatStatementAtCaret(ed.editor, doc)
      expect(keyed()).toEqual([...warning, own])
      resolveNext = { found: false, notes: [] }
      await svc.formatStatementAtCaret(ed.editor, doc)
      expect(keyed()).toEqual([...warning, own])
      expect(notifications.getSnapshot().visible.map(toast => toast.message)).toContain('No statement found at caret.')
      // The range run's warning goes by itself; the whole-document one stays.
      notifications.dismiss(notifications.getSnapshot().visible.find(toast => toast.key?.endsWith(':range'))!.id)
      expect(keyed()).toEqual(warning)
      // Format on paste and format on execute for the caret statement, clean and with a span of their own.
      formatSql.mockResolvedValueOnce(clean('SELECT 2;'))
      ed.triggerPaste(selection)
      await vi.waitFor(() => expect(m.model.getValue()).toBe('SELECT 2;'))
      formatSql.mockResolvedValueOnce(ownSpan())
      const calls = formatSql.mock.calls.length
      ed.triggerPaste(selection)
      await vi.waitFor(() => expect(formatSql).toHaveBeenCalledTimes(calls + 1))
      formatSql.mockResolvedValueOnce(clean('SELECT 3;'))
      expect(await svc.maybeFormatOnExecute(doc, m.model, ed.editor, selection)).toBe('applied')
      formatSql.mockResolvedValueOnce(ownSpan())
      await svc.maybeFormatOnExecute(doc, m.model, ed.editor, selection)
      expect(keyed()).toEqual(warning)
      // Only a whole-document run takes it away, with a range run's warning beside it.
      formatSql.mockResolvedValueOnce(ownSpan())
      await svc.formatSelection(ed.editor, doc)
      expect(keyed()).toEqual([...warning, own])
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      formatSql.mockResolvedValueOnce(clean('SELECT 4;'))
      await svc.formatDocument(ed.editor, doc)
      expect(keyed()).toEqual([])
    } finally {
      binding.dispose()
      svc.dispose()
      notifications.dispose()
    }
  })

  it('takes the ordinary path for a save with confirmRewriteDiff on: Rewrite rules are off, so nothing is skipped for them', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true, 'textEditor.sqlFormatting.confirmRewriteDiff': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'rewrite-off-save', name: 'RewriteOff.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
      // A formatter that honours the request reports no Rewrite changes, so the save formats and its report moves the warning.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1', 43, true) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(formatSql.mock.calls[1][0].enabledClasses?.rewrite).toBe(false)
      expect(m.model.getValue()).toBe('SELECT 1')
      expect(keyed()).toEqual([expect.stringMatching(/lines 43–55/)])
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(notifications.getSnapshot().visible).toEqual([])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('keeps the warning in step with the report when the Rewrite safeguard skips a save', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true, 'textEditor.sqlFormatting.confirmRewriteDiff': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const rewriteSkip = 'Skipped automatic SQL formatting: unconfirmed Rewrite changes require manual Format Document.'
    // The save would rewrite: it is skipped and the text stays, but its report still lists the statements it cannot format.
    const rewriting = (startLine?: number) => {
      const result = startLine === undefined ? makeFormatResult('SELECT 1') : spanResult('SELECT 1', startLine, true)
      return { ok: true, value: { ...result, report: { ...result.report, changedTokensByClass: { layout: 1, casing: 0, normalize: 0, rewrite: 1 } } } }
    }
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'rewrite-save-notice', name: 'Rewrite.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
      const id = notifications.getSnapshot().visible[0].id
      // The save asks for Rewrite rules off; only a formatter that reports Rewrite changes anyway reaches the safeguard.
      // The same statements skipped: the warning stays as it is, beside the notice that the save did not format.
      formatSql.mockResolvedValueOnce(rewriting(40))
      expect(await svc.maybeFormatOnSave(doc, m.model, ed.editor)).toBeUndefined()
      expect(formatSql.mock.calls[1][0].enabledClasses?.rewrite).toBe(false)
      expect(m.model.getValue()).toBe('select 1')
      expect(notifications.getSnapshot().visible.map(toast => [toast.id === id, toast.message])).toEqual([
        [true, expect.stringMatching(/lines 40–52/)],
        [false, rewriteSkip]
      ])
      // They moved: the warning follows them.
      formatSql.mockResolvedValueOnce(rewriting(43))
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed()).toEqual([expect.stringMatching(/lines 43–55.*source left unchanged\.$/)])
      // None left: the warning goes.
      formatSql.mockResolvedValueOnce(rewriting())
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed()).toEqual([])
      expect(notifications.getSnapshot().visible.map(toast => [toast.message, toast.count])).toEqual([[rewriteSkip, 3]])
      // An automatic run that fails learns nothing about skipped statements, so the warning stays.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      formatSql.mockResolvedValueOnce({ ok: false, error: 'The formatter is restarting.' })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('keeps the warning in step with the report when a Format Document is cancelled at the Rewrite prompt', async () => {
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    let answer: 'apply' | 'cancel' = 'cancel'
    let whilePrompt: (() => void) | undefined
    const pick = vi.fn(async () => {
      whilePrompt?.()
      return { id: answer, label: answer }
    })
    const svc = new SqlFormattingService({ formatSql } as unknown as SqlFormattingApi, makeSettings({ 'textEditor.sqlFormatting.confirmRewriteDiff': true }), notifications, { pick: pick as never }, undefined, undefined, () => {})
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    // The run would rewrite, so it asks first; its report lists the statements it cannot format, at the lines it found them.
    const rewriting = (startLine?: number) => {
      const result = startLine === undefined ? makeFormatResult('SELECT 1') : spanResult('SELECT 1', startLine, true)
      return { ok: true, value: { ...result, report: { ...result.report, changedTokensByClass: { layout: 1, casing: 0, normalize: 0, rewrite: 1 } } } }
    }
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'rewrite-cancel-notice', name: 'RewriteCancel.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
      // Lines inserted above the statement: cancelled, the warning names where it is now, and the text stays.
      formatSql.mockResolvedValueOnce(rewriting(43))
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('cancelled')
      expect(pick).toHaveBeenCalledTimes(1)
      expect(m.model.getValue()).toBe('select 1')
      expect(keyed()).toEqual([expect.stringMatching(/lines 43–55.*source left unchanged\.$/)])
      // The statement fixed: cancelled, the run still found nothing to skip, so the warning goes.
      formatSql.mockResolvedValueOnce(rewriting())
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('cancelled')
      expect(keyed()).toEqual([])
      // The Studio's own prompt (confirmRewrite) cancels the same way.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      formatSql.mockResolvedValueOnce(rewriting())
      const confirmRewrite = vi.fn(async () => false)
      expect((await svc.formatDocumentDetailed(ed.editor, doc, { confirmRewrite })).status).toBe('cancelled')
      expect(confirmRewrite).toHaveBeenCalledTimes(1)
      expect(keyed()).toEqual([])
      // With no warning on screen, a cancelled run that skips a statement raises none.
      formatSql.mockResolvedValueOnce(rewriting(40))
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('cancelled')
      expect(keyed()).toEqual([])
      // Edits made while the prompt was open moved the lines again: the warning keeps what it had, not the run's old lines.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      whilePrompt = () => m.setValue('-- edited\nselect 1')
      formatSql.mockResolvedValueOnce(rewriting(43))
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('cancelled')
      expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
      whilePrompt = undefined
      // Applied, the warning names the formatted lines as before.
      answer = 'apply'
      formatSql.mockResolvedValueOnce(rewriting(45))
      expect((await svc.formatDocumentDetailed(ed.editor, doc)).status).toBe('applied')
      expect(keyed()).toEqual([expect.stringMatching(/^Formatted SQL \(Skipped 1 .*lines 45–57/)])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('puts the editor\'s warning back as it was when a save prompt is cancelled and the save\'s format is undone', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => [toast.key, toast.message])
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    // Undo on the model, as Monaco's TextModel does: the rollback's first choice.
    let undoTo = ''
    Object.assign(m.model, { undo: () => m.setValue(undoTo) })
    const doc: QueryDocument = { id: 'rollback-notice', name: 'Rollback.sql', dirty: true, savedVersionId: null, database: 'master' }
    const saveThenCancel = async (value: unknown) => {
      undoTo = m.model.getValue()
      formatSql.mockResolvedValueOnce(value)
      const rollback = await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(rollback).toBeTypeOf('function')
      return rollback!
    }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
      await svc.formatDocument(ed.editor, doc)
      const before = keyed()
      expect(before).toEqual([[expect.any(String), expect.stringMatching(/lines 40–52.*source left unchanged\.$/)]])
      const id = notifications.getSnapshot().visible[0].id
      // The save formats and its report moves the warning to the new layout; the cancelled prompt undoes both.
      let rollback = await saveThenCancel({ ok: true, value: spanResult('SELECT 1', 43, true) })
      expect(keyed()).toEqual([[before[0][0], expect.stringMatching(/^Formatted SQL \(Skipped 1 .*lines 43–55/)]])
      rollback()
      expect(m.model.getValue()).toBe('select 1')
      expect(keyed()).toEqual(before)
      expect(notifications.getSnapshot().visible[0].id).toBe(id)
      // A save that skips nothing removes the warning; undoing it brings the warning back.
      rollback = await saveThenCancel({ ok: true, value: makeFormatResult('SELECT 1') })
      expect(keyed()).toEqual([])
      rollback()
      expect(keyed()).toEqual(before)
      // A warning dismissed after the save stays gone.
      rollback = await saveThenCancel({ ok: true, value: spanResult('SELECT 1', 43, true) })
      notifications.dismiss(notifications.getSnapshot().visible[0].id)
      rollback()
      expect(keyed()).toEqual([])
      // A range run's warning that the save's whole-document report replaced comes back in its place.
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 })
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 3, false) })
      await svc.formatSelection(ed.editor, doc)
      const range = keyed()
      expect(range).toEqual([[expect.stringMatching(/:range$/), expect.stringMatching(/lines 3–15/)]])
      rollback = await saveThenCancel({ ok: true, value: spanResult('SELECT 1', 5, true) })
      expect(keyed()).toEqual([[expect.not.stringMatching(/:range$/), expect.stringMatching(/lines 5–17/)]])
      rollback()
      expect(keyed()).toEqual(range)
      // An edit since the save keeps the format, and so the warning that describes it.
      rollback = await saveThenCancel({ ok: true, value: spanResult('SELECT 1', 5, true) })
      m.setValue('SELECT 1 -- edited')
      rollback()
      expect(keyed()).toEqual([[expect.not.stringMatching(/:range$/), expect.stringMatching(/lines 5–17/)]])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('lets a save\'s whole-document report take the place of a range run\'s warning', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model, { selection: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 } })
    const doc: QueryDocument = { id: 'range-save-notice', name: 'RangeSave.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 3, false) })
      await svc.formatSelection(ed.editor, doc)
      expect(keyed()).toEqual([expect.stringMatching(/lines 3–15/)])
      // The save's report names every skipped statement, so it updates the warning on screen rather than adding one.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 5, false) })
      await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed()).toEqual([expect.stringMatching(/lines 5–17/)])
      expect(notifications.getSnapshot().visible.map(toast => toast.key)).toEqual([expect.not.stringMatching(/:range$/)])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('lets a Format Selection add a warning when the editor shows none, and keeps it until a whole-document run', async () => {
    const { notifications, formatSql, svc } = setup()
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model, { selection: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 } })
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 3, false) })
      await svc.formatSelection(ed.editor, undefined)
      expect(keyed()).toEqual([expect.stringMatching(/lines 3–15/)])
      // A clean selection elsewhere does not mean that statement was fixed.
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      expect(await svc.formatSelection(ed.editor, undefined)).toBe(true)
      expect(keyed()).toEqual([expect.stringMatching(/lines 3–15/)])
      // A whole-document run's report replaces it: it names every skipped statement.
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('SELECT 1', 20, false) })
      await svc.formatDocument(ed.editor, undefined)
      expect(keyed()).toEqual([expect.stringMatching(/lines 20–32/)])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('counts the same formatter error from several editors up on one toast', async () => {
    const { notifications, formatSql, svc } = setup()
    try {
      formatSql.mockResolvedValue({ ok: false, error: 'The formatter is restarting.' })
      for (let index = 0; index < 4; index++) await svc.formatDocument(createFakeCodeEditor(createFakeModel(`select ${index}`).model).editor, undefined)
      const readOnly = new SqlFormattingService({} as unknown as SqlFormattingApi, makeSettings(), notifications)
      for (let index = 0; index < 2; index++) await readOnly.formatDocument(createFakeCodeEditor(createFakeModel(`select ${index}`).model).editor, undefined)
      readOnly.dispose()
      expect(notifications.getSnapshot().visible.map(toast => [toast.message, toast.count])).toEqual([
        ['The formatter is restarting.', 4],
        ['SQL formatting is unavailable.', 2]
      ])
      expect(notifications.getSnapshot().queued).toBe(0)
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('keeps one formatter failure per editor: its next failure replaces it and its next whole-script run removes it', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnExecute': true })
    const errors = () => notifications.getSnapshot().visible.filter(toast => toast.severity === 'error').map(toast => [toast.message, toast.count])
    const aborted = (size: string) => ({ ok: true, value: makeFormatResult('select 1', { aborted: true, abortReason: `Formatted SQL (${size} characters) exceeds maximum output length.` }) })
    const first = createFakeModel('select 1')
    const second = createFakeModel('select 2')
    const ed = createFakeCodeEditor(first.model)
    const other = createFakeCodeEditor(second.model)
    const doc: QueryDocument = { id: 'failure-a', name: 'A.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      // The abort reason names a size that changes as the script is edited: each run's failure takes the last one's place.
      formatSql.mockResolvedValueOnce(aborted('1,234,567'))
      await svc.formatDocument(ed.editor, doc)
      formatSql.mockResolvedValueOnce(aborted('1,240,002'))
      await svc.formatDocument(ed.editor, doc)
      expect(errors()).toEqual([[expect.stringContaining('1,240,002'), undefined]])
      // So does format on execute's, run after run, and a backend error after it.
      formatSql.mockResolvedValueOnce(aborted('1,250,000'))
      await svc.maybeFormatOnExecute(doc, first.model, ed.editor)
      formatSql.mockResolvedValueOnce(aborted('1,260,000'))
      await svc.maybeFormatOnExecute(doc, first.model, ed.editor)
      expect(errors()).toEqual([[expect.stringContaining('1,260,000'), undefined]])
      // The same failure from another editor counts up on one toast; it stays while either editor still has it.
      formatSql.mockResolvedValueOnce({ ok: false, error: 'The formatter is restarting.' })
      await svc.formatDocument(other.editor, undefined)
      formatSql.mockResolvedValueOnce({ ok: false, error: 'The formatter is restarting.' })
      await svc.formatDocument(ed.editor, doc)
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
      // A range run that completes says nothing about the script, so the failure stays.
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 })
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      await svc.formatSelection(ed.editor, doc)
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1;') })
      await svc.formatDocument(ed.editor, doc)
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
      // The other editor's whole-script run completes, a format on execute included: nobody has the failure now.
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 2') })
      await svc.maybeFormatOnExecute({ ...doc, id: 'failure-b' }, second.model, other.editor)
      expect(errors()).toEqual([])
      // A failure the user dismissed stays gone; the editor's next one is shown as usual.
      formatSql.mockResolvedValueOnce(aborted('9'))
      await svc.formatDocument(ed.editor, doc)
      notifications.dismiss(notifications.getSnapshot().visible[0]!.id)
      formatSql.mockResolvedValueOnce(aborted('10'))
      await svc.formatDocument(ed.editor, doc)
      expect(errors()).toEqual([[expect.stringContaining('(10 characters)'), undefined]])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('lets a failure several editors share go once the rest complete, after one of them closes or its model goes away', async () => {
    const { notifications, formatSql, svc } = setup()
    const errors = () => notifications.getSnapshot().visible.filter(toast => toast.severity === 'error').map(toast => [toast.message, toast.count])
    // Monaco models tell their watchers when they go away (a Cross-Engine Split pane leaving split view disposes its model).
    const watched = (text: string, id: string) => {
      const m = createFakeModel(text)
      const record = m.model as unknown as Record<string, unknown>
      const listeners = new Set<() => void>()
      record.onWillDispose = (cb: () => void) => { listeners.add(cb); return { dispose: () => { listeners.delete(cb) } } }
      const dispose = record.dispose as () => void
      record.dispose = () => { for (const cb of [...listeners]) cb(); dispose() }
      const doc: QueryDocument = { id, name: `${id}.sql`, dirty: true, savedVersionId: null, database: 'master' }
      return { model: m.model, listeners, editor: createFakeCodeEditor(m.model).editor, doc }
    }
    const restarting = { ok: false, error: 'The formatter is restarting.' }
    const failBoth = async (...editors: ReturnType<typeof watched>[]) => {
      for (const e of editors) {
        formatSql.mockResolvedValueOnce(restarting)
        await svc.formatDocument(e.editor, e.doc)
      }
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
    }
    try {
      // A's model goes away while it shares B's failure: B's next completed run is the last word, and the failure goes.
      const a = watched('select 1', 'shared-a')
      const b = watched('select 2', 'shared-b')
      await failBoth(a, b)
      expect(a.listeners.size).toBe(1)
      a.model.dispose()
      expect(a.listeners.size).toBe(0)
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 2') })
      await svc.formatDocument(b.editor, b.doc)
      expect(errors()).toEqual([])
      expect(b.listeners.size).toBe(0)
      // Closing a query releases its failure the same way, and the failure goes with the last query that had it.
      const c = watched('select 3', 'shared-c')
      const d = watched('select 4', 'shared-d')
      await failBoth(c, d)
      svc.clearDocumentReport(c.doc.id)
      expect(c.listeners.size).toBe(0)
      expect(errors()).toEqual([['The formatter is restarting.', 2]])
      svc.clearDocumentReport(d.doc.id)
      expect(errors()).toEqual([])
      expect(d.listeners.size).toBe(0)
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('keeps a shared failure\'s owners however many other editors fail, with one entry per editor', async () => {
    const { notifications, formatSql, svc } = setup()
    const shared = () => notifications.getSnapshot().visible.filter(toast => toast.message === unavailable).map(toast => toast.count)
    const tracked = () => (svc as unknown as { failureOwners: Map<number, Set<string>> }).failureOwners
    const a = createFakeCodeEditor(createFakeModel('select 1').model)
    const b = createFakeCodeEditor(createFakeModel('select 2').model)
    const others = Array.from({ length: 70 }, (_, index) => createFakeCodeEditor(createFakeModel(`select ${index + 3}`).model))
    const unavailable = 'SQL formatting is unavailable.'
    try {
      formatSql.mockResolvedValueOnce({ ok: false, error: unavailable })
      await svc.formatDocument(a.editor, undefined)
      formatSql.mockResolvedValueOnce({ ok: false, error: unavailable })
      await svc.formatDocument(b.editor, undefined)
      // Each other editor fails with an abort reason of its own, again and again (a size that changes as it is edited):
      // every editor keeps one entry, its latest, so the shared failure's entry is never pushed out by newer ones.
      for (let round = 0; round < 3; round++) {
        for (const [index, other] of others.entries()) {
          formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('select', { aborted: true, abortReason: `Formatted SQL (${1_000_001 + index * 10 + round} characters) exceeds maximum output length.` }) })
          await svc.formatDocument(other.editor, undefined)
        }
      }
      expect(tracked().size).toBe(1 + others.length)
      expect(shared()).toEqual([2])
      // A's completed whole-script run leaves the failure B still has as its latest; B's takes it away.
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      await svc.formatDocument(a.editor, undefined)
      expect(shared()).toEqual([2])
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 2') })
      await svc.formatDocument(b.editor, undefined)
      expect(shared()).toEqual([])
      for (const other of others) {
        formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 3') })
        await svc.formatDocument(other.editor, undefined)
      }
      expect(notifications.getSnapshot().visible.filter(toast => toast.severity === 'error')).toEqual([])
      expect(tracked().size).toBe(0)
      // A dismissed failure's entry goes with its last owner too.
      formatSql.mockResolvedValueOnce({ ok: false, error: unavailable })
      await svc.formatDocument(a.editor, undefined)
      notifications.dismiss(notifications.getSnapshot().visible[0]!.id)
      expect(tracked().size).toBe(1)
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      await svc.formatDocument(a.editor, undefined)
      expect(tracked().size).toBe(0)
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('never folds a formatter failure into another source\'s notice with the same sentence, or takes that notice down', async () => {
    const { notifications, formatSql, svc } = setup()
    const errors = () => notifications.getSnapshot().visible.filter(toast => toast.severity === 'error').map(toast => [toast.message, toast.count, toast.group])
    const down = 'The SQL backend is not running.'
    const a = createFakeCodeEditor(createFakeModel('select 1').model)
    const doc: QueryDocument = { id: 'fold-a', name: 'A.sql', dirty: true, savedVersionId: null, database: 'master' }
    try {
      // Set Default (or any other caller) fails while the backend is down, then a Format Document fails the same way.
      const other = notifications.notify({ severity: 'error', message: down })
      formatSql.mockResolvedValueOnce({ ok: false, error: down })
      await svc.formatDocument(a.editor, doc)
      // The other way round too: another source's repeat counts up on its own notice, not on the formatter's.
      notifications.notify({ severity: 'error', message: down })
      expect(errors()).toEqual([[down, 2, undefined], [down, undefined, 'sql-formatting.failure']])
      // The backend is back: the editor's next whole-script run completes and takes down only its own failure.
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('SELECT 1') })
      await svc.formatDocument(a.editor, doc)
      expect(errors()).toEqual([[down, 2, undefined]])
      expect(notifications.getSnapshot().visible.find(toast => toast.severity === 'error')?.id).toBe(other)
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('leaves a warning dismissed or cleared while a save\'s format was running gone when the save prompt is cancelled', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnSave': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const m = createFakeModel('select 1')
    const ed = createFakeCodeEditor(m.model)
    let undoTo = ''
    Object.assign(m.model, { undo: () => m.setValue(undoTo) })
    const doc: QueryDocument = { id: 'dismissed-in-flight', name: 'InFlight.sql', dirty: true, savedVersionId: null, database: 'master' }
    const takeDown: [string, () => void][] = [
      ['Dismiss', () => notifications.dismiss(notifications.getSnapshot().visible[0]!.id)],
      ['Clear All', () => notifications.clear()]
    ]
    try {
      for (const [, takeItDown] of takeDown) {
        formatSql.mockResolvedValueOnce({ ok: true, value: spanResult('select 1', 40, false) })
        await svc.formatDocument(ed.editor, doc)
        expect(keyed()).toEqual([expect.stringMatching(/lines 40–52/)])
        // The save asks the formatter; the warning is taken down before the answer comes back.
        undoTo = m.model.getValue()
        let answer!: (value: unknown) => void
        formatSql.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
        const asked = formatSql.mock.calls.length + 1
        const saving = svc.maybeFormatOnSave(doc, m.model, ed.editor)
        await vi.waitFor(() => expect(formatSql).toHaveBeenCalledTimes(asked))
        takeItDown()
        expect(keyed()).toEqual([])
        // The format applies and raises nothing, as a save never does; the cancelled prompt undoes it, and the warning stays gone.
        answer({ ok: true, value: spanResult('SELECT 1', 43, true) })
        const rollback = await saving
        expect(rollback).toBeTypeOf('function')
        expect(keyed()).toEqual([])
        rollback!()
        expect(m.model.getValue()).toBe('select 1')
        expect(keyed()).toEqual([])
      }
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('takes a range run\'s warning away when a clean range run covers every statement it named, where they are now', async () => {
    const { notifications, formatSql, svc } = setup({ 'textEditor.sqlFormatting.formatOnPaste': true })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined).map(toast => toast.message)
    const source = Array.from({ length: 40 }, (_, i) => `select ${i + 1};`).join('\n')
    const m = createFakeModel(source)
    // Monaco's decorations follow edits: here, a test moves them by hand.
    const record = m.model as unknown as Record<string, unknown>
    const marks = new Map<string, { start: number; end: number }>()
    let nextMark = 0
    record.deltaDecorations = vi.fn((old: string[], next: { range: { startLineNumber: number; endLineNumber: number } }[]) => {
      for (const id of old) marks.delete(id)
      return next.map(d => { const id = `r${++nextMark}`; marks.set(id, { start: d.range.startLineNumber, end: d.range.endLineNumber }); return id })
    })
    record.getDecorationRange = (id: string) => {
      const mark = marks.get(id)
      return mark ? { startLineNumber: mark.start, startColumn: 1, endLineNumber: mark.end, endColumn: 1 } : null
    }
    const shiftMarks = (lines: number) => { for (const mark of marks.values()) { mark.start += lines; mark.end += lines } }
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'range-clean', name: 'RangeClean.sql', dirty: true, savedVersionId: null, database: 'master' }
    const binding = svc.bindEditor(ed.editor, () => doc)
    const select = (startLineNumber: number, endLineNumber: number) => ed.setSelection({ startLineNumber, startColumn: 1, endLineNumber, endColumn: 9 })
    const skipping = (...lines: number[]) => ({ ok: true, value: makeFormatResult(m.model.getValue(), {
      changed: false,
      report: { skippedSpans: lines.map(line => ({ kind: 'parseError', startLine: line, endLine: line, reason: 'Unsupported syntax' })) } as unknown as FormatSqlResult['report']
    }) })
    const clean = () => ({ ok: true, value: makeFormatResult(m.model.getValue(), { changed: false }) })
    try {
      // Format Document warns about line 30, and Format Selection over lines 10-20 about lines 12 and 18.
      formatSql.mockResolvedValueOnce(skipping(30))
      await svc.formatDocument(ed.editor, doc)
      select(10, 20)
      formatSql.mockResolvedValueOnce(skipping(12, 18))
      await svc.formatSelection(ed.editor, doc)
      const documentWarning = expect.stringMatching(/line 30:/)
      expect(keyed()).toEqual([documentWarning, expect.stringMatching(/lines 12, 18;/)])
      // A clean run that covers only one of them, or none, leaves the range warning: the other may still be skipped.
      select(10, 15)
      formatSql.mockResolvedValueOnce(clean())
      await svc.formatSelection(ed.editor, doc)
      select(1, 5)
      formatSql.mockResolvedValueOnce(clean())
      await svc.formatSelection(ed.editor, doc)
      expect(keyed()).toEqual([documentWarning, expect.stringMatching(/lines 12, 18;/)])
      // Three lines typed above them: lines 10-20 no longer cover both statements, lines 13-23 do.
      shiftMarks(3)
      select(10, 20)
      formatSql.mockResolvedValueOnce(clean())
      await svc.formatSelection(ed.editor, doc)
      expect(keyed()).toHaveLength(2)
      select(13, 23)
      formatSql.mockResolvedValueOnce(clean())
      await svc.formatSelection(ed.editor, doc)
      // The range warning is gone; the whole-document one stays, as a range run never takes it.
      expect(keyed()).toEqual([documentWarning])
      expect([...marks.values()]).toHaveLength(1)
      // A paste formatted clean over the statement a newer range warning names takes it too, and one that skips leaves it.
      select(5, 8)
      formatSql.mockResolvedValueOnce(skipping(6))
      await svc.formatSelection(ed.editor, doc)
      expect(keyed()).toEqual([documentWarning, expect.stringMatching(/line 6:/)])
      formatSql.mockResolvedValueOnce(skipping(6))
      ed.triggerPaste({ startLineNumber: 5, startColumn: 1, endLineNumber: 8, endColumn: 9 })
      await vi.waitFor(() => expect(formatSql).toHaveBeenCalledTimes(8))
      expect(keyed()).toEqual([documentWarning, expect.stringMatching(/line 6:/)])
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult(m.model.getValue().replace('select 6;', 'SELECT 6;')) })
      ed.triggerPaste({ startLineNumber: 5, startColumn: 1, endLineNumber: 8, endColumn: 9 })
      await vi.waitFor(() => expect(keyed()).toEqual([documentWarning]))
    } finally {
      binding.dispose()
      svc.dispose()
      notifications.dispose()
    }
  })

  it('keeps Go to statement on a warning that a Save All updates for a query no longer in its editor', async () => {
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    const reveal = vi.fn()
    const svc = new SqlFormattingService({ formatSql } as unknown as SqlFormattingApi, makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true }), notifications, undefined, undefined, undefined, () => {}, reveal)
    const source = Array.from({ length: 60 }, (_, i) => `select ${i + 1};`).join('\n')
    const a = createFakeModel(source)
    const b = createFakeModel('select 2;')
    const ed = createFakeCodeEditor(a.model)
    const docA: QueryDocument = { id: 'save-all-a', name: 'A.sql', dirty: true, savedVersionId: null, database: 'master' }
    const warning = () => {
      const toast = notifications.getSnapshot().visible.find(item => item.key !== undefined)!
      return { message: toast.message, labels: toast.actions?.map(action => action.label), goTo: toast.actions?.find(action => action.label === 'Go to statement') }
    }
    try {
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult(source, 40, false) })
      await svc.formatDocument(ed.editor, docA)
      expect(warning().labels).toEqual(['Go to statement', 'Open Formatter Studio'])
      // Query B takes the group's editor, and Save All formats A off screen: its statement has moved to line 43.
      ed.setModel(b.model)
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult(source, 43, false) })
      await svc.maybeFormatOnSave(docA, a.model, ed.editor)
      expect(warning().message).toMatch(/lines 43–55.*source left unchanged\.$/)
      expect(warning().labels).toEqual(['Go to statement', 'Open Formatter Studio'])
      warning().goTo!.run()
      expect(reveal).toHaveBeenLastCalledWith('save-all-a', a.model, 43)
      // A save that formats A off screen rewrites the warning, still with Go to statement.
      formatSql.mockResolvedValueOnce({ ok: true, value: spanResult(source.toUpperCase(), 45, true) })
      await svc.maybeFormatOnSave(docA, a.model, ed.editor)
      expect(a.model.getValue()).toBe(source.toUpperCase())
      expect(warning().message).toMatch(/^Formatted SQL \(Skipped 1 .*lines 45–57/)
      warning().goTo!.run()
      expect(reveal).toHaveBeenLastCalledWith('save-all-a', a.model, 45)
      // Back in the editor, Go to statement moves the caret there.
      ed.setModel(a.model)
      warning().goTo!.run()
      expect((ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }).setPosition).toHaveBeenLastCalledWith({ lineNumber: 45, column: 1 })
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })
})

describe('Skipped spans name the lines the user sees (large GoogleSQL scripts)', () => {
  type Span = FormatSqlResult['report']['skippedSpans'][number]
  const span = (startLine: number, endLine: number, reason = 'Unsupported statement.'): Span => ({ kind: 'parseError', startLine, endLine, reason })

  it('lists every span up to three, sorted, then a count, with the first one\'s reason', () => {
    expect(describeSkippedFallbackSpans([span(4, 6, 'A')])).toBe('Skipped 1 statement the formatter could not parse (lines 4–6: A)')
    expect(describeSkippedFallbackSpans([span(40, 40, 'B'), span(4, 6, 'A')])).toBe('Skipped 2 statements the formatter could not parse (lines 4–6, 40; first at line 4: A)')
    expect(describeSkippedFallbackSpans([span(9, 9), span(1, 2, 'First'), span(5, 5), span(30, 31), span(12, 12)]))
      .toBe('Skipped 5 statements the formatter could not parse (lines 1–2, 5, 9 and 2 more; first at line 1: First)')
    expect(describeSkippedFallbackSpans([{ ...span(3, 3, 'C'), kind: 'unsupportedConstruct' }, span(8, 8)])).toBe('Skipped 2 statements (lines 3, 8; first at line 3: C)')
  })

  it('never says a statement was kept as written: T-SQL re-cases and re-indents the ones it falls back on', () => {
    for (const kind of ['parseError', 'unsupportedConstruct', 'commentFallback'] as const) {
      for (const spans of [[{ ...span(3, 3, 'C'), kind }], [{ ...span(3, 3, 'C'), kind }, { ...span(8, 8, 'D'), kind }]]) {
        expect(describeSkippedFallbackSpans(spans)).not.toMatch(/as written|unchanged|untouched/)
      }
    }
    expect(describeSkippedFallbackSpans([{ ...span(3, 3, 'C'), kind: 'commentFallback' }])).toBe('Skipped 1 statement the formatter could not lay out around a comment (line 3: C)')
  })

  it('moves source lines to the formatted text\'s lines', () => {
    const before = 'select a, b, c from t where x = 1 and y = 2;\nCREATE SEARCH INDEX i ON t (ALL COLUMNS);\nselect 1;\n'
    const after = 'SELECT\n    a,\n    b,\n    c\nFROM t\nWHERE x = 1\n    AND y = 2;\n\nCREATE SEARCH INDEX i ON t (ALL COLUMNS);\n\nSELECT 1;\n'
    expect(mapSkippedSpansThroughFormat(before, after, [span(2, 2)])).toEqual([span(9, 9)])
    const multiBefore = 'select 1;\nPIVOT_LIKE x\n  y\n  z;\n'
    const multiAfter = 'SELECT\n    1;\n\nPIVOT_LIKE x\n  y\n  z;\n'
    expect(mapSkippedSpansThroughFormat(multiBefore, multiAfter, [span(2, 4)])).toEqual([span(4, 6)])
    expect(mapSkippedSpansThroughFormat(before, before, [span(2, 2)])).toEqual([span(2, 2)])
  })

  it('uses the backend\'s formatted lines where the diff cannot place a statement (re-indented, trimmed, or sharing a line)', () => {
    // The formatter re-indents the kept statement inside BEGIN...END, so its line is in a changed hunk: diff mapping would
    // land on the `b` column line (4). The backend reports where it placed the statement.
    const blockBefore = 'BEGIN\n  select a, b from t;\n  CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);\n  select c from u;\nEND;\n'
    const blockAfter = 'BEGIN\n    SELECT\n        a,\n        b\n    FROM t;\n    CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);\n    SELECT\n        c\n    FROM u;\nEND;\n'
    expect(mapSkippedSpansThroughFormat(blockBefore, blockAfter, [{ ...span(3, 3), formattedStartLine: 6, formattedEndLine: 6 }])).toEqual([span(6, 6)])
    const oneLineBefore = 'select a, b from t; CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS); select c, d from u;\n'
    const oneLineAfter = 'SELECT\n    a,\n    b\nFROM t;\n\nCREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);\n\nSELECT\n    c,\n    d\nFROM u;\n'
    expect(mapSkippedSpansThroughFormat(oneLineBefore, oneLineAfter, [{ ...span(1, 1), formattedStartLine: 6, formattedEndLine: 6 }])).toEqual([span(6, 6)])
    // A span without formatted lines (a `-- fmt: off` region) still maps through the diff, in its place among the others.
    const mixed = mapSkippedSpansThroughFormat(
      'select 1;\nKEEP x;\nselect 2;\n',
      'SELECT\n    1;\n\nKEEP x;\n\nSELECT\n    2;\n',
      [{ ...span(3, 3), formattedStartLine: 6, formattedEndLine: 7 }, span(2, 2)])
    expect(mixed).toEqual([span(6, 7), span(4, 4)])
  })

  it('moves a T-SQL parse error\'s line inside its kept batch with the span', () => {
    const before = 'select a,b from t\nGO\nselect a,\n  b,\n  c\nfrom t\nwhere x = 1\n  and y = 2\n  and z fromm 3\nGO\n'
    const after = 'SELECT\n    a,\n    b\nFROM t;\n\nGO\n\nselect a,\n  b,\n  c\nfrom t\nwhere x = 1\n  and y = 2\n  and z fromm 3\n\nGO\n'
    const [moved] = mapSkippedSpansThroughFormat(before, after, [span(3, 10, 'Line 9, column 9: Incorrect syntax near \'fromm\'.')])
    expect(moved!.startLine).toBe(8)
    expect(moved!.reason).toBe('Line 14, column 9: Incorrect syntax near \'fromm\'.')
    expect(after.split('\n')[13]).toBe('  and z fromm 3')
    // Placed by the backend, unmoved, or naming a line outside its span.
    expect(mapSkippedSpansThroughFormat(before, after, [{ ...span(3, 10, 'Line 4, column 3: X.'), formattedStartLine: 8, formattedEndLine: 15 }])[0]!.reason).toBe('Line 9, column 3: X.')
    expect(mapSkippedSpansThroughFormat(before, before, [span(3, 10, 'Line 9, column 9: X.')])[0]!.reason).toBe('Line 9, column 9: X.')
    expect(mapSkippedSpansThroughFormat(before, after, [{ ...span(3, 10, 'Line 12, column 1: X.'), formattedStartLine: 8, formattedEndLine: 15 }])[0]!.reason).toBe('X.')
  })

  it('Formatter Studio\'s preview report names the lines of the preview it sits beside', () => {
    const statements = Array.from({ length: 60 }, (_, i) => `select a, b from ds.t${i};`)
    const source = [...statements, 'SELECT * FROM GRAPH_TABLE (g MATCH (n) RETURN n.id);'].join('\r\n') + '\r\n'
    const formatted = [...statements.map((_, i) => `SELECT\n    a,\n    b\nFROM ds.t${i};\n`), 'SELECT * FROM GRAPH_TABLE (g MATCH (n) RETURN n.id);'].join('\n') + '\n'
    expect(formatted.split('\n').indexOf('SELECT * FROM GRAPH_TABLE (g MATCH (n) RETURN n.id);') + 1).toBe(301)
    const placed = { ...span(61, 61), formattedStartLine: 301, formattedEndLine: 301 }
    expect(skippedSpansOnShownLines(source, formatted, [placed], false)).toEqual([span(301, 301)])
    // A span without formatted lines maps through the diff, across a line-ending change.
    expect(skippedSpansOnShownLines('select 1;\r\nKEEP x;\r\n', 'SELECT\n    1;\n\nKEEP x;\n', [span(2, 2)], false)).toEqual([span(4, 4)])
    // An aborted run shows the source, so the report keeps source lines.
    expect(skippedSpansOnShownLines(source, source, [placed], true)).toEqual([span(61, 61)])
  })

  it('a long script\'s warning after Format Document names the formatted lines, replaces the last warning, and goes to the line', async () => {
    const statements = Array.from({ length: 60 }, (_, i) => `select col_a, col_b from ds.t${i} where id = ${i};`)
    const source = [...statements, 'CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);', 'select 1;'].join('\n') + '\n'
    const formatted = [
      ...statements.map((_, i) => `SELECT\n    col_a,\n    col_b\nFROM ds.t${i}\nWHERE id = ${i};\n`),
      'CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);\n',
      'SELECT 1;'
    ].join('\n') + '\n'
    const formattedLine = formatted.split('\n').indexOf('CREATE SEARCH INDEX i ON ds.t (ALL COLUMNS);') + 1
    expect(formattedLine).toBe(361)
    const notifications = { notify: vi.fn() }
    const m = createFakeModel(source, googleSqlLanguageId)
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'bq-long', name: 'Long.sql', dirty: false, savedVersionId: null, database: '' }
    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(formatted, {
            dialect: 'bigquery',
            report: { skippedSpans: [span(61, 61, 'Unexpected keyword or identifier in CREATE statement.')] } as unknown as FormatSqlResult['report']
          })
        }))
      },
      makeSettings(),
      notifications,
      undefined,
      undefined,
      undefined,
      vi.fn()
    )

    expect(await svc.formatDocument(ed.editor, doc)).toBe(true)
    expect(m.model.getValue()).toBe(formatted)
    const toast = notifications.notify.mock.calls.at(-1)![0]
    expect(toast.severity).toBe('warning')
    expect(toast.message).toContain(`line ${formattedLine}:`)
    expect(toast.message).not.toContain('line 61')
    expect(toast.key).toMatch(/^sql-formatting\.skipped:bq-long:/)
    expect(svc.getSnapshot().lastReport?.skippedSpans[0]).toMatchObject({ startLine: formattedLine, endLine: formattedLine })
    const goTo = toast.actions.find((a: { label: string }) => a.label === 'Go to statement')
    expect(goTo).toBeDefined()
    goTo.run()
    const fakeEditor = ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn>; revealLineInCenter: ReturnType<typeof vi.fn> }
    expect(fakeEditor.setPosition).toHaveBeenCalledWith({ lineNumber: formattedLine, column: 1 })
    expect(fakeEditor.revealLineInCenter).toHaveBeenCalledWith(formattedLine)
  })

  it('Go to statement shows its document when another tab of the group took the editor', async () => {
    const source = 'select a, b from t;\nKEEP x;\nselect 1;\n'
    const formatted = 'SELECT\n    a,\n    b\nFROM t;\n\nKEEP x;\n\nSELECT 1;\n'
    const notifications = { notify: vi.fn() }
    const m = createFakeModel(source, googleSqlLanguageId)
    const other = createFakeModel('select 2;\n', googleSqlLanguageId)
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'bq-a', name: 'A.sql', dirty: false, savedVersionId: null, database: '' }
    const reveal = vi.fn()
    const svc = new SqlFormattingService(
      {
        formatSql: vi.fn(async () => ({
          ok: true as const,
          value: makeFormatResult(formatted, {
            dialect: 'bigquery',
            report: { skippedSpans: [{ ...span(2, 2), formattedStartLine: 6, formattedEndLine: 6 }] } as unknown as FormatSqlResult['report']
          })
        }))
      },
      makeSettings(),
      notifications,
      undefined,
      undefined,
      undefined,
      undefined,
      reveal
    )

    expect(await svc.formatDocument(ed.editor, doc)).toBe(true)
    const goTo = notifications.notify.mock.calls.at(-1)![0].actions.find((a: { label: string }) => a.label === 'Go to statement')
    ed.setModel(other.model) // query B now shows in the group's editor
    goTo.run()
    expect(reveal).toHaveBeenCalledWith('bq-a', m.model, 6)
    const fakeEditor = ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }
    expect(fakeEditor.setPosition).not.toHaveBeenCalled()

    // The workbench activates the document in the SQL workspace and reveals the line in the pane holding the model.
    const primary = m.model, secondary = other.model
    const calls: unknown[][] = []
    const deps = (poppedOut: boolean) => ({
      documents: {
        ownsModel: (id: string, model: unknown) => id === 'bq-a' && (model === primary || model === secondary),
        getSecondaryModel: () => secondary,
        revision: () => 7,
        revealLine: (...args: unknown[]) => { calls.push(['reveal', ...args]); return true }
      },
      editorGroups: { isPoppedOut: () => poppedOut },
      workspace: { switchTo: (id: string) => { calls.push(['switch', id]); return true } }
    }) as unknown as Parameters<typeof revealFormattedDocumentLine>[0]
    expect(revealFormattedDocumentLine(deps(false), 'bq-a', primary, 6)).toBe(true)
    expect(revealFormattedDocumentLine(deps(true), 'bq-a', secondary, 3)).toBe(true)
    expect(revealFormattedDocumentLine(deps(false), 'closed', primary, 6)).toBe(false)
    expect(calls).toEqual([['switch', 'sql'], ['reveal', 'bq-a', 6, 7, 'sqlserver'], ['reveal', 'bq-a', 3, 7, 'bigquery']])
  })

  it('retires the warning when a later format finds nothing to skip, and Go to statement follows edits', async () => {
    const source = 'select a, b from t;\nKEEP x;\nselect 1;\n'
    const formatted = 'SELECT\n    a,\n    b\nFROM t;\n\nKEEP x;\n\nSELECT 1;\n'
    const clean = 'SELECT\n    a,\n    b\nFROM t;\n\nSELECT 1;\n'
    const notifications = { notify: vi.fn(), dismissByKey: vi.fn() }
    const m = createFakeModel(source, googleSqlLanguageId)
    // The decoration Monaco keeps on the statement's line; an edit above it moves it down.
    let markedLine = 0
    const fakeModel = m.model as unknown as Record<string, unknown>
    fakeModel.deltaDecorations = vi.fn((_old: string[], next: { range: { startLineNumber: number } }[]) => {
      if (next.length > 0) markedLine = next[0]!.range.startLineNumber
      return next.map((_, i) => `mark-${i}`)
    })
    fakeModel.getDecorationRange = vi.fn(() => ({ startLineNumber: markedLine, startColumn: 1, endLineNumber: markedLine, endColumn: 1 }))
    const ed = createFakeCodeEditor(m.model)
    const doc: QueryDocument = { id: 'bq-stale', name: 'Stale.sql', dirty: false, savedVersionId: null, database: '' }
    let next = makeFormatResult(formatted, {
      dialect: 'bigquery',
      report: { skippedSpans: [{ ...span(2, 2), formattedStartLine: 6, formattedEndLine: 6 }] } as unknown as FormatSqlResult['report']
    })
    const formatSql = vi.fn(async (_req: { range?: unknown }) => ({ ok: true as const, value: next }))
    const svc = new SqlFormattingService(
      {
        formatSql: formatSql as never,
        resolveStatement: vi.fn(async () => ({
          ok: true as const,
          value: { dialect: 'bigquery', found: true, primaryRange: { startLine: 1, startColumn: 1, endLine: 4, endColumn: 7, kind: 'SELECT' }, preambleRanges: [], effectiveSql: '', lineMap: [], summary: '', notes: [], fallbackToBatch: false }
        })) as never
      },
      makeSettings(),
      notifications
    )

    expect(await svc.formatDocument(ed.editor, doc)).toBe(true)
    const toast = notifications.notify.mock.calls.at(-1)![0]
    expect(toast.message).toContain('line 6:')
    expect(toast.key).toMatch(/^sql-formatting\.skipped:bq-stale:/)
    markedLine = 8 // two lines typed above the statement
    toast.actions.find((a: { label: string }) => a.label === 'Go to statement').run()
    const fakeEditor = ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }
    expect(fakeEditor.setPosition).toHaveBeenCalledWith({ lineNumber: 8, column: 1 })
    markedLine = 3
    toast.actions.find((a: { label: string }) => a.label === 'Go to statement').run()
    expect(fakeEditor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 3, column: 1 })

    // Format Selection and Format Statement at Caret may not cover the skipped statement: a clean result leaves the warning.
    next = makeFormatResult(formatted, { dialect: 'bigquery' })
    ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 4, endColumn: 7 })
    await svc.formatSelection(ed.editor, doc)
    ed.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 })
    await svc.formatStatementAtCaret(ed.editor, doc)
    expect(formatSql).toHaveBeenCalledTimes(3)
    expect(formatSql.mock.calls.slice(1).every(([req]) => req.range !== undefined)).toBe(true)
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    m.model.setValue(source)
    next = makeFormatResult(clean, { dialect: 'bigquery' })
    expect(await svc.formatDocument(ed.editor, doc)).toBe(true)
    expect(notifications.dismissByKey).toHaveBeenCalledWith(toast.key, { silent: true })
    expect(fakeModel.deltaDecorations).toHaveBeenLastCalledWith(['mark-0'], [])
  })

  it('keeps a Cross-Engine Split tab\'s SQL Server and BigQuery warnings apart, and closing the tab takes down both', async () => {
    const notifications = { notify: vi.fn(), dismissByKey: vi.fn() }
    const markModel = (fake: ReturnType<typeof createFakeModel>, prefix: string) => {
      const record = fake.model as unknown as Record<string, unknown>
      record.deltaDecorations = vi.fn((_old: string[], next: unknown[]) => next.map((_, i) => `${prefix}-${i}`))
      record.getDecorationRange = vi.fn(() => ({ startLineNumber: 6, startColumn: 1, endLineNumber: 6, endColumn: 1 }))
      return record.deltaDecorations as ReturnType<typeof vi.fn>
    }
    const bq = createFakeModel('select a, b from t;\nKEEP x;\nselect 1;\n', googleSqlLanguageId)
    const ss = createFakeModel('select 1;\nKEEP y;\n', 'sql')
    const bqMarks = markModel(bq, 'bq')
    const ssMarks = markModel(ss, 'ss')
    const bqEditor = createFakeCodeEditor(bq.model)
    const ssEditor = createFakeCodeEditor(ss.model)
    const doc: QueryDocument = { id: 'split-1', name: 'Split.sql', dirty: false, savedVersionId: null, database: '' }
    const skipping = (formatted: string, dialect: 'bigquery' | 'sqlserver') => makeFormatResult(formatted, {
      dialect,
      report: { skippedSpans: [{ ...span(2, 2), formattedStartLine: 6, formattedEndLine: 6 }] } as unknown as FormatSqlResult['report']
    })
    let next = skipping('SELECT\n    a,\n    b\nFROM t;\n\nKEEP x;\n\nSELECT 1;\n', 'bigquery')
    const svc = new SqlFormattingService({ formatSql: vi.fn(async () => ({ ok: true as const, value: next })) }, makeSettings(), notifications)

    expect(await svc.formatDocument(bqEditor.editor, doc)).toBe(true)
    const bqToast = notifications.notify.mock.calls.at(-1)![0]
    expect(bqToast.key).toContain('split-1')

    // The SQL Server pane formats clean: the BigQuery pane's warning and its Go to statement mark stay.
    next = makeFormatResult('SELECT 1;\n\nKEEP y;\n', { dialect: 'sqlserver' })
    expect(await svc.formatDocument(ssEditor.editor, doc)).toBe(true)
    expect(notifications.dismissByKey).not.toHaveBeenCalledWith(bqToast.key, expect.anything())
    expect(bqMarks).not.toHaveBeenCalledWith(['bq-0'], [])
    bqToast.actions.find((a: { label: string }) => a.label === 'Go to statement').run()
    expect((bqEditor.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }).setPosition).toHaveBeenCalledWith({ lineNumber: 6, column: 1 })

    // A SQL Server warning gets its own key rather than replacing the BigQuery one.
    ss.model.setValue('select 1;\nKEEP y;\n')
    next = skipping('SELECT 1;\n\nKEEP y;\n', 'sqlserver')
    expect(await svc.formatDocument(ssEditor.editor, doc)).toBe(true)
    const ssToast = notifications.notify.mock.calls.at(-1)![0]
    expect(ssToast.key).toContain('split-1')
    expect(ssToast.key).not.toBe(bqToast.key)
    expect(bqMarks).not.toHaveBeenCalledWith(['bq-0'], [])

    // Closing the tab takes down both panes' warnings and marks.
    svc.clearDocumentReport('split-1')
    expect(notifications.dismissByKey).toHaveBeenCalledWith(bqToast.key, { silent: true })
    expect(notifications.dismissByKey).toHaveBeenCalledWith(ssToast.key, { silent: true })
    expect(bqMarks).toHaveBeenLastCalledWith(['bq-0'], [])
    expect(ssMarks).toHaveBeenLastCalledWith(['ss-0'], [])
  })

  it('retires a warning when its model goes away, so a script whose model was replaced is not left with a stale warning', async () => {
    const notifications = { notify: vi.fn(), dismissByKey: vi.fn() }
    const withDisposeEvent = (fake: ReturnType<typeof createFakeModel>, prefix: string) => {
      const record = fake.model as unknown as Record<string, unknown>
      const listeners = new Set<() => void>()
      record.onWillDispose = vi.fn((cb: () => void) => {
        listeners.add(cb)
        return { dispose: () => { listeners.delete(cb) } }
      })
      const dispose = record.dispose as () => void
      record.dispose = () => { for (const cb of [...listeners]) cb(); dispose() }
      record.deltaDecorations = vi.fn((_old: string[], next: unknown[]) => next.map((_, i) => `${prefix}-${i}`))
      record.getDecorationRange = vi.fn(() => ({ startLineNumber: 6, startColumn: 1, endLineNumber: 6, endColumn: 1 }))
      return { listeners, marks: record.deltaDecorations as ReturnType<typeof vi.fn> }
    }
    const source = 'select a, b from t;\nKEEP x;\nselect 1;\n'
    const first = createFakeModel(source, googleSqlLanguageId)
    const firstWatch = withDisposeEvent(first, 'first')
    const doc: QueryDocument = { id: 'split-2', name: 'Split.sql', dirty: false, savedVersionId: null, database: '' }
    let next = makeFormatResult('SELECT\n    a,\n    b\nFROM t;\n\nKEEP x;\n\nSELECT 1;\n', {
      dialect: 'bigquery',
      report: { skippedSpans: [{ ...span(2, 2), formattedStartLine: 6, formattedEndLine: 6 }] } as unknown as FormatSqlResult['report']
    })
    const svc = new SqlFormattingService({ formatSql: vi.fn(async () => ({ ok: true as const, value: next })) }, makeSettings(), notifications)

    expect(await svc.formatDocument(createFakeCodeEditor(first.model).editor, doc)).toBe(true)
    const toast = notifications.notify.mock.calls.at(-1)![0]
    expect(firstWatch.listeners.size).toBe(1)
    // A second warning for the same model replaces the first and keeps one watch.
    first.model.setValue(source)
    expect(await svc.formatDocument(createFakeCodeEditor(first.model).editor, doc)).toBe(true)
    expect(notifications.notify.mock.calls.at(-1)![0].key).toBe(toast.key)
    expect(firstWatch.listeners.size).toBe(1)
    expect(notifications.dismissByKey).not.toHaveBeenCalled()

    // The pane leaves split view: its model is disposed, and the warning and its mark go with it.
    first.model.dispose()
    expect(notifications.dismissByKey).toHaveBeenCalledWith(toast.key, { silent: true })
    expect(firstWatch.marks).toHaveBeenLastCalledWith(['first-0'], [])
    expect(firstWatch.listeners.size).toBe(0)

    // A clean format of the new model raises nothing, and a warning on it is retired by a later clean format.
    const second = createFakeModel(source, googleSqlLanguageId)
    const secondWatch = withDisposeEvent(second, 'second')
    next = makeFormatResult('SELECT\n    a,\n    b\nFROM t;\n\nSELECT 1;\n', { dialect: 'bigquery' })
    const notified = notifications.notify.mock.calls.length
    expect(await svc.formatDocument(createFakeCodeEditor(second.model).editor, doc)).toBe(true)
    expect(notifications.notify.mock.calls.slice(notified).some(([t]) => t.severity === 'warning')).toBe(false)
    expect(secondWatch.listeners.size).toBe(0)
    svc.dispose()
  })

  it('gives the range warning and a warning put back after a cancelled save Go to statement, and retires both with the model', async () => {
    // The keyed per-editor warnings (one per whole-document run, one per range run) carry the skipped-span actions too.
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    const svc = new SqlFormattingService({ formatSql } as unknown as SqlFormattingApi, makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true }), notifications)
    const source = Array.from({ length: 20 }, (_, i) => `select ${i + 1};`).join('\n')
    const m = createFakeModel(source)
    const record = m.model as unknown as Record<string, unknown>
    const listeners = new Set<() => void>()
    record.onWillDispose = (cb: () => void) => { listeners.add(cb); return { dispose: () => { listeners.delete(cb) } } }
    const dispose = record.dispose as () => void
    record.dispose = () => { for (const cb of [...listeners]) cb(); dispose() }
    const marks = new Map<string, number>()
    let nextMark = 0
    record.deltaDecorations = vi.fn((old: string[], next: { range: { startLineNumber: number } }[]) => {
      for (const id of old) marks.delete(id)
      return next.map(d => { const id = `m${++nextMark}`; marks.set(id, d.range.startLineNumber); return id })
    })
    record.getDecorationRange = (id: string) => marks.has(id) ? { startLineNumber: marks.get(id)!, startColumn: 1, endLineNumber: marks.get(id)!, endColumn: 1 } : null
    let undoTo = ''
    Object.assign(m.model, { undo: () => m.setValue(undoTo) })
    const ed = createFakeCodeEditor(m.model)
    const setPosition = (ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }).setPosition
    const doc: QueryDocument = { id: 'merged-notice', name: 'Merged.sql', dirty: true, savedVersionId: null, database: 'master' }
    const skipping = (formattedSql: string, line: number, formattedLine?: number) => ({ ok: true, value: makeFormatResult(formattedSql, {
      changed: formattedSql !== source,
      report: { skippedSpans: [{ ...span(line, line), ...formattedLine ? { formattedStartLine: formattedLine, formattedEndLine: formattedLine } : {} }] } as unknown as FormatSqlResult['report']
    }) })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined)
    const goTo = (toast: { actions?: readonly { label: string; run: () => void }[] }) => {
      setPosition.mockClear()
      toast.actions!.find(a => a.label === 'Go to statement')!.run()
      return setPosition.mock.calls.at(-1)?.[0]
    }
    try {
      formatSql.mockResolvedValueOnce(skipping(source, 10))
      await svc.formatDocument(ed.editor, doc)
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 20, endColumn: 11 })
      formatSql.mockResolvedValueOnce(skipping(source, 3))
      await svc.formatSelection(ed.editor, doc)
      const before = keyed()
      expect(before.map(toast => [toast.key, toast.message])).toEqual([
        [expect.stringContaining('merged-notice'), expect.stringMatching(/line 10:.*source left unchanged\.$/)],
        [expect.stringMatching(/:range$/), expect.stringMatching(/line 3:.*source left unchanged\.$/)]
      ])
      expect(goTo(before[1]!)).toEqual({ lineNumber: 3, column: 1 })

      // A save formats and moves the statement to line 12; its warning takes the range warning's place.
      undoTo = source
      formatSql.mockResolvedValueOnce(skipping(source.toUpperCase(), 10, 12))
      const rollback = await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed().map(toast => toast.message)).toEqual([expect.stringMatching(/^Formatted SQL \(Skipped 1 .*line 12:/)])
      expect(goTo(keyed()[0]!)).toEqual({ lineNumber: 12, column: 1 })

      // The cancelled prompt undoes the format: both warnings come back, and Go to statement lands where each said.
      rollback!()
      expect(m.model.getValue()).toBe(source)
      const restored = keyed()
      expect(restored.map(toast => [toast.key, toast.message])).toEqual(before.map(toast => [toast.key, toast.message]))
      expect(goTo(restored[0]!)).toEqual({ lineNumber: 10, column: 1 })
      expect(goTo(restored[1]!)).toEqual({ lineNumber: 3, column: 1 })
      expect(marks.size).toBe(2)

      // The model goes away: both warnings, their marks and the watch go with it.
      expect(listeners.size).toBe(1)
      m.model.dispose()
      expect(keyed()).toEqual([])
      expect(marks.size).toBe(0)
      expect(listeners.size).toBe(0)
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })

  it('puts a warning back after a cancelled save on the lines its mark had followed the statements to, not the ones it first named', async () => {
    const notifications = new NotificationService()
    const formatSql = vi.fn()
    const svc = new SqlFormattingService({ formatSql } as unknown as SqlFormattingApi, makeSettings({ 'textEditor.sqlFormatting.formatOnSave': true }), notifications)
    const source = Array.from({ length: 20 }, (_, i) => `select ${i + 1};`).join('\n')
    const m = createFakeModel(source)
    const record = m.model as unknown as Record<string, unknown>
    // Marks keep a start and end line; the edit below moves them as Monaco's decorations would.
    const marks = new Map<string, { start: number; end: number }>()
    let nextMark = 0
    record.deltaDecorations = vi.fn((old: string[], next: { range: { startLineNumber: number; endLineNumber: number } }[]) => {
      for (const id of old) marks.delete(id)
      return next.map(d => { const id = `m${++nextMark}`; marks.set(id, { start: d.range.startLineNumber, end: d.range.endLineNumber }); return id })
    })
    record.getDecorationRange = (id: string) => {
      const mark = marks.get(id)
      return mark ? { startLineNumber: mark.start, startColumn: 1, endLineNumber: mark.end, endColumn: 1 } : null
    }
    let undoTo = ''
    Object.assign(m.model, { undo: () => m.setValue(undoTo) })
    const ed = createFakeCodeEditor(m.model)
    const setPosition = (ed.editor as unknown as { setPosition: ReturnType<typeof vi.fn> }).setPosition
    const doc: QueryDocument = { id: 'moved-notice', name: 'Moved.sql', dirty: true, savedVersionId: null, database: 'master' }
    const skipping = (formattedSql: string, from: number, to: number, formattedFrom?: number) => ({ ok: true, value: makeFormatResult(formattedSql, {
      changed: formattedSql !== m.model.getValue(),
      report: { skippedSpans: [{ ...span(from, to), ...formattedFrom ? { formattedStartLine: formattedFrom, formattedEndLine: formattedFrom + to - from } : {} }] } as unknown as FormatSqlResult['report']
    }) })
    const keyed = () => notifications.getSnapshot().visible.filter(toast => toast.key !== undefined)
    const goTo = (toast: { actions?: readonly { label: string; run: () => void }[] }) => {
      setPosition.mockClear()
      toast.actions!.find(a => a.label === 'Go to statement')!.run()
      return setPosition.mock.calls.at(-1)?.[0]
    }
    try {
      // Format Document skips lines 10-12; Format Selection skips lines 3-4.
      formatSql.mockResolvedValueOnce(skipping(source, 10, 12))
      await svc.formatDocument(ed.editor, doc)
      ed.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 20, endColumn: 11 })
      formatSql.mockResolvedValueOnce(skipping(source, 3, 4))
      await svc.formatSelection(ed.editor, doc)
      expect(keyed().map(toast => toast.key)).toEqual([expect.stringContaining('moved-notice'), expect.stringMatching(/:range$/)])

      // Three lines typed at the top move both statements, and their marks with them.
      const edited = `\n\n\n${source}`
      m.setValue(edited)
      for (const mark of marks.values()) { mark.start += 3; mark.end += 3 }
      expect(goTo(keyed()[0]!)).toEqual({ lineNumber: 13, column: 1 })

      // The save formats, its report replaces both warnings, and the cancelled prompt undoes the format.
      undoTo = edited
      formatSql.mockResolvedValueOnce(skipping(edited.toUpperCase(), 13, 15, 13))
      const rollback = await svc.maybeFormatOnSave(doc, m.model, ed.editor)
      expect(keyed().map(toast => toast.message)).toEqual([expect.stringMatching(/^Formatted SQL \(Skipped 1 /)])
      rollback!()
      expect(m.model.getValue()).toBe(edited)

      // Go to statement lands where the statements are now, not on the lines the warnings first named.
      const restored = keyed()
      expect(restored.map(toast => toast.key)).toEqual([expect.stringContaining('moved-notice'), expect.stringMatching(/:range$/)])
      expect(goTo(restored[0]!)).toEqual({ lineNumber: 13, column: 1 })
      expect(goTo(restored[1]!)).toEqual({ lineNumber: 6, column: 1 })
      expect([...marks.values()]).toEqual(expect.arrayContaining([{ start: 13, end: 15 }, { start: 6, end: 7 }]))

      // A clean Format Selection over where the range warning's statements are now (lines 6-7) covers it.
      ed.setSelection({ startLineNumber: 6, startColumn: 1, endLineNumber: 7, endColumn: 10 })
      formatSql.mockResolvedValueOnce({ ok: true, value: makeFormatResult('select 3;\nselect 4;') })
      await svc.formatSelection(ed.editor, doc)
      expect(keyed().map(toast => toast.key)).toEqual([expect.stringContaining('moved-notice')])
    } finally {
      svc.dispose()
      notifications.dispose()
    }
  })
})
