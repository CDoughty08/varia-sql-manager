import type { editor, IRange } from 'monaco-editor'
import {
  allProfilesWithBuiltIns,
  buildAttributedDiff,
  BUILT_IN_FORMAT_PROFILES,
  defaultScopedDefaults,
  FORMAT_RULE_UI_BY_KEY,
  FORMAT_RULES_BY_KEY,
  resolveProfile,
  resolveScopedProfile,
  type FolderFormatResolution,
  type FormatScopeSource,
  type FormatSqlResult,
  type ResolvedFormatProfile,
  type SqlFormatDialect,
  type SqlFormatProfile,
  type SqlFormatProfilesState
} from '../../../shared/formatting'
import { languageLimits } from '../../../shared/language-service'
import { sqlFormatBehaviorFromSettings } from '../../../shared/settings/sql-formatting'
import type { ApiResult, ConnectionInfo, VariaApi } from '../../../shared/contracts'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { QueryDocument } from '../documents'
import {
  applyTextOp,
  computeMinimalTextEdit,
  mapSelectionsThroughMinimalEdit,
  offsetToPositionInText,
  positionToOffsetInText,
  type TextSelection
} from '../editor/text-ops'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { NotificationService } from '../core/notifications'
import type { QuickInputService, QuickPickItem } from '../quickinput/QuickInputService'
import type { SettingsService } from '../settings/SettingsService'

export type SqlFormattingApi = Partial<Pick<VariaApi, 'formatSql' | 'formattingProfiles' | 'resolveStatement'>>

export interface ActiveTabProfileResolution {
  readonly dialect: SqlFormatDialect
  readonly profileId: string
  readonly profileName: string
  readonly source: FormatScopeSource
  readonly resolved: ResolvedFormatProfile
  readonly connectionKey: string | null
  readonly folderResolution: FolderFormatResolution | null
}

export interface SqlFormattingSnapshot {
  readonly state: SqlFormatProfilesState
  readonly loaded: boolean
  readonly lastReport?: FormatSqlResult['report']
}

const unwrap = <T>(res: ApiResult<T>): T => {
  if (!res.ok) throw new Error(res.error)
  return res.value
}

export function connectionScopeKeyFor(connection: ConnectionInfo | undefined): string | null {
  if (!connection) return null
  return connection.providerId === 'bigquery'
    ? `bq:${connection.server}`
    : `sql:${connection.server}`
}

export function formatScopeLabel(source: FormatScopeSource, dialect: SqlFormatDialect, folderName?: string): string {
  switch (source) {
    case 'folder': return folderName ? `Folder (${folderName})` : 'Folder (.varia-format.json)'
    case 'connection': return dialect === 'bigquery' ? 'BigQuery project default' : 'Connection default'
    case 'dialect': return dialect === 'bigquery' ? 'BigQuery default' : 'T-SQL default'
    case 'global': return 'Global default'
    case 'builtInFallback': return 'Built-in fallback'
  }
}

function dialectOfModel(model: editor.ITextModel, connection?: ConnectionInfo): SqlFormatDialect {
  if (model.getLanguageId() === googleSqlLanguageId || connection?.providerId === 'bigquery') return 'bigquery'
  return 'tsql'
}

/** Clamps editor selections safely into the formatted text's line/column bounds (L3). */
export function clampSelectionsToText(
  selections: readonly TextSelection[] | null | undefined,
  formattedText: string
): TextSelection[] {
  const lines = formattedText.split(/\r\n|\r|\n/)
  const maxLine = Math.max(1, lines.length)
  const clampLine = (line: number) => Math.max(1, Math.min(maxLine, Math.trunc(line)))
  const clampCol = (line: number, col: number) => {
    const maxCol = (lines[line - 1]?.length ?? 0) + 1
    return Math.max(1, Math.min(maxCol, Math.trunc(col)))
  }
  if (!selections || selections.length === 0) {
    return [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }]
  }
  return selections.map(sel => {
    const startLine = clampLine(sel.selectionStartLineNumber)
    const endLine = clampLine(sel.positionLineNumber)
    return {
      selectionStartLineNumber: startLine,
      selectionStartColumn: clampCol(startLine, sel.selectionStartColumn),
      positionLineNumber: endLine,
      positionColumn: clampCol(endLine, sel.positionColumn)
    }
  })
}

/** Checks whether a Monaco editor instance is read-only (H3). */
export function isReadOnlyEditor(
  target: editor.IStandaloneCodeEditor | undefined,
  readOnlyOptionId?: number
): boolean {
  if (!target) return false
  if (target.getRawOptions?.()?.readOnly === true) return true
  if (readOnlyOptionId !== undefined && typeof target.getOption === 'function') {
    try {
      if ((target.getOption as (id: number) => unknown)(readOnlyOptionId) === true) return true
    } catch { /* ignore in partial mocks */ }
  }
  return false
}

/** Maximum document UTF-16 character length eligible for automatic background triggers (`formatOnSave`, `formatOnPaste`, `formatOnExecute`). */
export const AUTO_FORMAT_MAX_CHARS = languageLimits.documentCharacters

/**
 * Renderer service coordinating SQL formatting profiles, scoped defaults, hardened `.varia-format.json`
 * folder lookup, Format Document / Selection / Statement at Caret, and Engine Behavior hooks
 * (`formatOnSave`, `formatOnPaste`, `formatOnExecute`, `lintOnlyMode`, `confirmRewriteDiff`).
 */
export class SqlFormattingService extends SnapshotStore<SqlFormattingSnapshot> implements Disposable {
  private disposed = false
  private loading?: Promise<void>
  private formattingPaste = false

  constructor(
    private readonly api: SqlFormattingApi,
    private readonly settings: Pick<SettingsService, 'getSnapshot'>,
    private readonly notifications?: Pick<NotificationService, 'notify'>,
    private readonly quickInput?: Pick<QuickInputService, 'pick'>,
    private readonly connectionOf?: (connectionId: string | undefined) => ConnectionInfo | undefined,
    private readonly readOnlyOptionId?: number,
    private readonly onOpenStudio?: () => void
  ) {
    super({
      state: {
        builtInProfiles: BUILT_IN_FORMAT_PROFILES,
        customProfiles: [],
        defaults: defaultScopedDefaults
      },
      loaded: false
    })
  }

  async refresh(): Promise<SqlFormatProfilesState> {
    if (!this.api.formattingProfiles) return this.getSnapshot().state
    try {
      const res = await this.api.formattingProfiles.listState()
      if (!this.disposed && res.ok) {
        this.publish({ ...this.getSnapshot(), state: res.value, loaded: true })
        return res.value
      }
    } catch { /* ignore in partial fixtures */ }
    return this.getSnapshot().state
  }

  ensureLoaded(): Promise<void> {
    if (this.getSnapshot().loaded) return Promise.resolve()
    this.loading ??= this.refresh().then(() => { this.loading = undefined })
    return this.loading
  }

  allProfiles(): SqlFormatProfile[] {
    return allProfilesWithBuiltIns(this.getSnapshot().state.customProfiles)
  }

  async resolveForDocument(
    model: editor.ITextModel,
    doc: QueryDocument | undefined
  ): Promise<ActiveTabProfileResolution> {
    await this.ensureLoaded()
    const connection = this.connectionOf?.(doc?.connectionId)
    const dialect = dialectOfModel(model, connection)
    const connectionKey = connectionScopeKeyFor(connection)

    let folderResolution: FolderFormatResolution | null = null
    if (doc?.file?.id && this.api.formattingProfiles?.resolveFolderConfig) {
      try {
        const res = await this.api.formattingProfiles.resolveFolderConfig(doc.file.id)
        if (res.ok) folderResolution = res.value
      } catch { /* ignore */ }
    }

    const state = this.getSnapshot().state
    const profiles = allProfilesWithBuiltIns(state.customProfiles)

    // Trusted `.varia-format.json` with inline overrides resolves as a synthetic folder profile extending its named base.
    if (folderResolution?.found && folderResolution.trusted && folderResolution.inlineConfig) {
      const inline = folderResolution.inlineConfig
      const syntheticId = '__folder-varia-format__'
      const synthetic: SqlFormatProfile = {
        id: syntheticId,
        name: inline.name,
        description: inline.description,
        baseVersion: inline.baseVersion,
        extends: profiles.some(p => p.id === inline.extends) ? inline.extends : 'varia-calm',
        ...inline.enabledClasses ? { enabledClasses: inline.enabledClasses } : {},
        overrides: inline.overrides
      }
      const resolved = resolveProfile(syntheticId, [...profiles, synthetic])
      return {
        dialect,
        profileId: syntheticId,
        profileName: inline.name,
        source: 'folder',
        resolved,
        connectionKey,
        folderResolution
      }
    }

    const scoped = resolveScopedProfile({
      dialect,
      folderProfileId: folderResolution?.found && folderResolution.trusted ? folderResolution.profileId : null,
      connectionKey,
      defaults: state.defaults,
      profiles: state.customProfiles
    })

    return {
      dialect,
      profileId: scoped.profileId,
      profileName: scoped.resolved.name,
      source: scoped.source,
      resolved: scoped.resolved,
      connectionKey,
      folderResolution
    }
  }

  async setScopedDefault(
    scope: 'connection' | 'dialect' | 'global',
    profileId: string | null,
    context: { readonly dialect: SqlFormatDialect; readonly connectionKey?: string | null }
  ): Promise<boolean> {
    if (!this.api.formattingProfiles) return false
    const req = scope === 'global'
      ? { scope: 'global' as const, profileId }
      : scope === 'dialect'
        ? { scope: 'dialect' as const, dialect: context.dialect, profileId }
        : { scope: 'connection' as const, connectionKey: context.connectionKey!, profileId }
    const res = await this.api.formattingProfiles.setScopedDefault(req)
    if (!res.ok) {
      this.notifications?.notify({ severity: 'error', message: res.error })
      return false
    }
    this.publish({ ...this.getSnapshot(), state: res.value, loaded: true })
    const targetLabel = scope === 'global' ? 'Global' : scope === 'dialect' ? (context.dialect === 'bigquery' ? 'BigQuery' : 'T-SQL') : 'Connection'
    const profileName = profileId ? (this.allProfiles().find(p => p.id === profileId)?.name ?? profileId) : 'Inherit'
    this.notifications?.notify({ severity: 'info', message: `Set ${targetLabel} formatting default to ${profileName}.` })
    return true
  }

  private async runFormat(
    target: editor.IStandaloneCodeEditor | undefined,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    opts: {
      readonly range?: IRange
      readonly overrideProfileId?: string
      readonly sourceLabel: string
      readonly silentNoChange?: boolean
      readonly skipLintOnly?: boolean
      readonly isAutomatic?: boolean
      readonly placeCaretAtEditEnd?: boolean
      readonly abortIfSelectionNonEmpty?: boolean
    }
  ): Promise<boolean> {
    if (!this.api.formatSql) {
      this.notifications?.notify({ severity: 'error', message: 'SQL formatting is unavailable.' })
      return false
    }
    if (this.disposed || model.isDisposed()) return false
    if (target && target.getModel() !== model) return false
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      if (!opts.isAutomatic) {
        this.notifications?.notify({ severity: 'info', message: 'Cannot format a read-only editor.' })
      }
      return false
    }

    const versionBefore = model.getAlternativeVersionId()
    const isStale = () =>
      this.disposed
      || model.isDisposed()
      || (target !== undefined && target.getModel() !== model)
      || model.getAlternativeVersionId() !== versionBefore
      || Boolean(opts.abortIfSelectionNonEmpty && target && !(target.getSelection()?.isEmpty() ?? true))

    const resolution = await this.resolveForDocument(model, doc)
    if (isStale()) return false

    const all = this.allProfiles()
    let resolved = resolution.resolved
    if (opts.overrideProfileId && opts.overrideProfileId !== resolution.profileId) {
      try {
        resolved = resolveProfile(opts.overrideProfileId, all)
      } catch {
        // Fallback to active resolved profile.
      }
    }

    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    const effectiveBehavior = opts.skipLintOnly ? { ...behavior, lintOnlyMode: false } : behavior
    // Never apply or execute unconfirmed Rewrite-class edits on automatic triggers when confirmRewriteDiff is ON.
    const effectiveEnabledClasses = opts.isAutomatic && effectiveBehavior.confirmRewriteDiff
      ? { ...resolved.enabledClasses, rewrite: false }
      : resolved.enabledClasses
    const modelOptions = model.getOptions()
    const rawRuler = Number(this.settings.getSnapshot().values['textEditor.monaco.rulerColumn'])
    const editorRulerColumn = Number.isFinite(rawRuler) && rawRuler >= 40 && rawRuler <= 240 ? Math.trunc(rawRuler) : undefined

    const sql = model.getValue()
    const res = await this.api.formatSql({
      sql,
      dialect: resolution.dialect === 'bigquery' ? 'bigquery' : 'sqlserver',
      ...doc?.connectionId ? { connectionId: doc.connectionId } : {},
      ...opts.range ? {
        range: {
          startLine: opts.range.startLineNumber,
          startColumn: opts.range.startColumn,
          endLine: opts.range.endLineNumber,
          endColumn: opts.range.endColumn
        }
      } : {},
      enabledClasses: effectiveEnabledClasses,
      options: resolved.options,
      behavior: effectiveBehavior,
      baseVersion: resolved.baseVersion,
      profileName: resolved.name,
      editorIndentSize: Math.max(1, Math.min(8, modelOptions.indentSize)),
      editorInsertSpaces: modelOptions.insertSpaces,
      ...editorRulerColumn ? { editorRulerColumn } : {}
    })
    if (isStale()) return false

    if (!res.ok) {
      this.notifications?.notify({ severity: 'error', message: res.error })
      return false
    }

    const formatted = res.value
    this.publish({ ...this.getSnapshot(), lastReport: formatted.report })

    // Hard abort invariant: NEVER mutate editor buffer when verification aborts!
    if (formatted.aborted) {
      this.notifications?.notify({
        severity: 'error',
        message: `SQL formatting aborted (source preserved): ${formatted.abortReason ?? 'Verification failed.'}`
      })
      return false
    }

    // Normalize line endings against the model's current EOL and configured `lineEndings` policy.
    const currentEol = typeof model.getEOL === 'function' ? model.getEOL() : '\n'
    const targetEolSequence = effectiveBehavior.lineEndings === 'crlf'
      ? '\r\n'
      : effectiveBehavior.lineEndings === 'lf'
        ? '\n'
        : (currentEol || '\n')
    const targetMonacoEol: 0 | 1 | undefined = effectiveBehavior.lineEndings === 'crlf'
      ? 1
      : effectiveBehavior.lineEndings === 'lf'
        ? 0
        : undefined
    const eolNeedsChange = targetMonacoEol !== undefined && currentEol !== targetEolSequence
    const formattedNormalized = formatted.formattedSql.replace(/\r\n|\r|\n/g, targetEolSequence)
    const textChanged = formattedNormalized !== sql

    const parseErrorSpans = formatted.report.skippedSpans.filter(s => s.kind === 'parseError')

    // Lint-only mode: report findings without editing text.
    if (effectiveBehavior.lintOnlyMode) {
      const tokenTotal = formatted.report.changedTokensByClass.layout
        + formatted.report.changedTokensByClass.casing
        + formatted.report.changedTokensByClass.normalize
        + formatted.report.changedTokensByClass.rewrite
      const msg = (textChanged || eolNeedsChange)
        ? `Format lint (${resolved.name}): would change ${tokenTotal > 0 ? `${tokenTotal} token(s)` : 'line endings'}.`
        : parseErrorSpans.length > 0
          ? `Format lint (${resolved.name}): ${parseErrorSpans.length} statement${parseErrorSpans.length === 1 ? '' : 's'} skipped (parse error).`
          : `Format lint (${resolved.name}): no formatting issues found.`
      this.notifications?.notify({ severity: parseErrorSpans.length > 0 ? 'warning' : 'info', message: msg })
      return false
    }

    if (!textChanged && !eolNeedsChange) {
      if (!opts.silentNoChange) {
        if (parseErrorSpans.length > 0) {
          this.notifications?.notify({
            severity: 'warning',
            message: `${parseErrorSpans.length} statement${parseErrorSpans.length === 1 ? '' : 's'} skipped (parse error) — source left unchanged.`,
            ...this.onOpenStudio ? { actions: [{ label: 'Open Formatter Studio', run: () => this.onOpenStudio!() }] } : {}
          })
        } else {
          this.notifications?.notify({ severity: 'info', message: `Already formatted (${resolved.name}).` })
        }
      }
      return false
    }

    // Defense-in-depth: never apply unconfirmed Rewrite-class edits on automatic triggers.
    if (opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      this.notifications?.notify({
        severity: 'warning',
        message: 'Skipped automatic SQL formatting: unconfirmed Rewrite changes require manual Format Document.'
      })
      return false
    }

    // Confirm Rewrite diff before applying when Rewrite tokens fired and confirmRewriteDiff is enabled.
    if (!opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      if (!this.quickInput) {
        // Fail closed when confirmation UI is unavailable.
        this.notifications?.notify({
          severity: 'warning',
          message: 'SQL formatting cancelled: Rewrite confirmation UI is unavailable.'
        })
        return false
      }
      const rewriteCount = formatted.report.changedTokensByClass.rewrite
      const diffLines = buildAttributedDiff(
        sql,
        formattedNormalized,
        resolved.options,
        resolution.dialect,
        formatted.report,
        effectiveEnabledClasses
      )
      const changedHunks = diffLines.filter(entry => entry.kind !== 'same')
      const rewriteHunks: typeof changedHunks = []
      const includedIndices = new Set<number>()
      for (let i = 0; i < changedHunks.length; i++) {
        const entry = changedHunks[i]!
        const isRewrite = entry.attributedRules.some(k => FORMAT_RULES_BY_KEY[k]?.changeClass === 'rewrite')
        if (!isRewrite) continue
        if (i > 0 && changedHunks[i - 1]!.kind === 'removed' && !includedIndices.has(i - 1)) {
          includedIndices.add(i - 1)
          rewriteHunks.push(changedHunks[i - 1]!)
        }
        if (!includedIndices.has(i)) {
          includedIndices.add(i)
          rewriteHunks.push(entry)
        }
      }
      const selectedHunks = rewriteHunks.length > 0 ? rewriteHunks : changedHunks
      const otherFormattingChanges = rewriteHunks.length > 0 ? Math.max(0, changedHunks.length - rewriteHunks.length) : 0
      const previewItems: QuickPickItem[] = selectedHunks.slice(0, 6).map((entry, idx) => {
        const lineNo = entry.newLine ?? entry.oldLine ?? 0
        const sign = entry.kind === 'added' ? '+' : '-'
        const ruleSummary = entry.attributedRules
          .slice(0, 2)
          .map(k => FORMAT_RULE_UI_BY_KEY[k]?.label ?? k)
          .join(', ')
        const trimmed = entry.text.trim()
        const snippet = trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed
        return {
          id: `preview-${idx}`,
          label: `L${lineNo} ${sign} ${snippet || '(blank)'}`,
          ...ruleSummary ? { description: ruleSummary } : {},
          group: 'Rewrite diff preview',
          disabled: true,
          disabledHint: 'Choose Apply or Cancel above.'
        }
      })
      const extraRewriteHunks = Math.max(0, selectedHunks.length - previewItems.length)
      if (otherFormattingChanges > 0 || extraRewriteHunks > 0) {
        const parts: string[] = []
        if (extraRewriteHunks > 0) parts.push(`${extraRewriteHunks} more rewrite line${extraRewriteHunks === 1 ? '' : 's'}`)
        if (otherFormattingChanges > 0) parts.push(`${otherFormattingChanges} other formatting change${otherFormattingChanges === 1 ? '' : 's'}`)
        previewItems.push({
          id: 'preview-summary',
          label: `…and ${parts.join(' and ')}`,
          group: 'Rewrite diff preview',
          disabled: true,
          disabledHint: 'Choose Apply or Cancel above.'
        })
      }
      const choice = await this.quickInput.pick({
        ariaLabel: 'Confirm SQL formatting Rewrite changes',
        title: `Apply ${rewriteCount} Rewrite change${rewriteCount === 1 ? '' : 's'}?`,
        placeholder: `Profile "${resolved.name}" includes Rewrite rules — inspect preview below and confirm`,
        noun: 'actions',
        sort: 'none',
        items: [
          {
            id: 'apply',
            label: 'Apply formatting with Rewrite changes',
            description: `${rewriteCount} rewrite token(s)${otherFormattingChanges > 0 ? ` · +${otherFormattingChanges} other change(s)` : ''}`,
            icon: 'check',
            group: 'Action'
          },
          {
            id: 'cancel',
            label: 'Cancel (keep source unchanged)',
            icon: 'close',
            group: 'Action'
          },
          ...previewItems
        ]
      })
      if (!choice || choice.id !== 'apply') return false
    }

    // Stale-edit & read-only guard right before mutation (C1 / H3).
    if (isStale() || isReadOnlyEditor(target, this.readOnlyOptionId)) return false

    const posAt = (text: string, offset: number) =>
      typeof model.getPositionAt === 'function' ? model.getPositionAt(offset) : offsetToPositionInText(text, offset)

    const computePasteTarget = (beforeText: string, minimal: { startOffset: number; endOffset: number; text: string }): number | boolean => {
      if (!opts.placeCaretAtEditEnd) return false
      if (!opts.range) return true
      const rangeEndOff = positionToOffsetInText(beforeText, opts.range.endLineNumber, opts.range.endColumn)
      const delta = minimal.text.length - (minimal.endOffset - minimal.startOffset)
      return rangeEndOff >= minimal.endOffset ? rangeEndOff + delta : minimal.startOffset + minimal.text.length
    }

    this.formattingPaste = true
    try {
      if (target) {
        const priorSelections = target.getSelections()
        if (eolNeedsChange) {
          target.pushUndoStop()
          if (typeof model.pushEOL === 'function') model.pushEOL(targetMonacoEol!)
          else model.setEOL?.(targetMonacoEol!)
          const currentAfterEol = model.getValue()
          const minimal = computeMinimalTextEdit(currentAfterEol, formattedNormalized)
          if (minimal) {
            const from = posAt(currentAfterEol, minimal.startOffset)
            const to = posAt(currentAfterEol, minimal.endOffset)
            const mappedSelections = mapSelectionsThroughMinimalEdit(
              currentAfterEol,
              formattedNormalized,
              minimal,
              priorSelections,
              computePasteTarget(currentAfterEol, minimal)
            )
            target.executeEdits(opts.sourceLabel, [{
              range: {
                startLineNumber: from.lineNumber,
                startColumn: from.column,
                endLineNumber: to.lineNumber,
                endColumn: to.column
              },
              text: minimal.text
            }], () => null)
            target.pushUndoStop()
            if (mappedSelections.length) target.setSelections(mappedSelections)
          } else {
            target.pushUndoStop()
          }
        } else {
          const minimal = computeMinimalTextEdit(sql, formattedNormalized)
          if (minimal) {
            const from = posAt(sql, minimal.startOffset)
            const to = posAt(sql, minimal.endOffset)
            const mappedSelections = mapSelectionsThroughMinimalEdit(
              sql,
              formattedNormalized,
              minimal,
              priorSelections,
              computePasteTarget(sql, minimal)
            )
            applyTextOp(target, opts.sourceLabel, {
              edits: [{
                range: {
                  startLineNumber: from.lineNumber,
                  startColumn: from.column,
                  endLineNumber: to.lineNumber,
                  endColumn: to.column
                },
                text: minimal.text
              }],
              selections: mappedSelections
            })
          }
        }
      } else {
        // Direct minimal model formatting for unmounted background tabs (e.g., File › Save All).
        model.pushStackElement?.()
        if (eolNeedsChange) {
          if (typeof model.pushEOL === 'function') model.pushEOL(targetMonacoEol!)
          else model.setEOL?.(targetMonacoEol!)
        }
        const currentNow = model.getValue()
        const minimal = computeMinimalTextEdit(currentNow, formattedNormalized)
        if (minimal) {
          const from = posAt(currentNow, minimal.startOffset)
          const to = posAt(currentNow, minimal.endOffset)
          model.pushEditOperations([], [{
            range: {
              startLineNumber: from.lineNumber,
              startColumn: from.column,
              endLineNumber: to.lineNumber,
              endColumn: to.column
            },
            text: minimal.text
          }], () => null)
        }
        model.pushStackElement?.()
      }
    } finally {
      this.formattingPaste = false
    }
    if (!opts.silentNoChange && parseErrorSpans.length > 0) {
      this.notifications?.notify({
        severity: 'warning',
        message: `Formatted SQL, with ${parseErrorSpans.length} statement${parseErrorSpans.length === 1 ? '' : 's'} skipped (parse error).`,
        ...this.onOpenStudio ? { actions: [{ label: 'Open Formatter Studio', run: () => this.onOpenStudio!() }] } : {}
      })
    }
    return true
  }

  async formatDocument(target: editor.IStandaloneCodeEditor, doc: QueryDocument | undefined, overrideProfileId?: string): Promise<boolean> {
    const model = target.getModel()
    if (!model) return false
    return this.runFormat(target, model, doc, { overrideProfileId, sourceLabel: 'varia.formatDocument' })
  }

  async formatSelection(target: editor.IStandaloneCodeEditor, doc: QueryDocument | undefined, overrideProfileId?: string): Promise<boolean> {
    const model = target.getModel()
    if (!model) return false
    const selection = target.getSelection()
    if (!selection || selection.isEmpty()) {
      return this.formatDocument(target, doc, overrideProfileId)
    }
    return this.runFormat(target, model, doc, { range: selection, overrideProfileId, sourceLabel: 'varia.formatSelection' })
  }

  async formatStatementAtCaret(target: editor.IStandaloneCodeEditor, doc: QueryDocument | undefined, overrideProfileId?: string): Promise<boolean> {
    const model = target.getModel()
    const pos = target.getPosition()
    if (!model || !pos || model.isDisposed()) return false
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      this.notifications?.notify({ severity: 'info', message: 'Cannot format a read-only editor.' })
      return false
    }
    if (!this.api.resolveStatement) {
      return this.formatSelection(target, doc, overrideProfileId)
    }
    const versionBefore = model.getAlternativeVersionId()
    const connection = this.connectionOf?.(doc?.connectionId)
    const dialect = dialectOfModel(model, connection)
    const resolvedStmt = await this.api.resolveStatement({
      sql: model.getValue(),
      line: pos.lineNumber,
      column: pos.column,
      dialect: dialect === 'bigquery' ? 'bigquery' : 'sqlserver',
      includeBatchSetPreamble: false
    })
    if (this.disposed || model.isDisposed() || target.getModel() !== model || model.getAlternativeVersionId() !== versionBefore) {
      return false
    }
    if (!resolvedStmt.ok || !resolvedStmt.value.primaryRange) {
      this.notifications?.notify({ severity: 'warning', message: resolvedStmt.ok ? 'No statement found at caret.' : resolvedStmt.error })
      return false
    }
    const r = resolvedStmt.value.primaryRange
    return this.runFormat(target, model, doc, {
      range: { startLineNumber: r.startLine, startColumn: r.startColumn, endLineNumber: r.endLine, endColumn: r.endColumn },
      overrideProfileId,
      sourceLabel: 'varia.formatStatementAtCaret'
    })
  }

  private modelExceedsAutoFormatSize(model: editor.ITextModel): boolean {
    const len = typeof model.getValueLength === 'function' ? model.getValueLength() : model.getValue().length
    return len > AUTO_FORMAT_MAX_CHARS
  }

  /**
   * Hook for `formatOnSave` (called right before saving a SQL query document).
   * Supports both mounted editors (`target.getModel() === model`) and unmounted background tabs (`Save All`).
   * Skips non-SQL documents, Cross-Engine canonical file views, and scripts over `AUTO_FORMAT_MAX_CHARS`.
   */
  async maybeFormatOnSave(
    doc: QueryDocument | undefined,
    model: editor.ITextModel | undefined,
    target?: editor.IStandaloneCodeEditor
  ): Promise<void> {
    if (!doc || doc.kind || (doc.multiMode === 'cross' && doc.crossView === 'file') || !model || model.isDisposed()) return
    const lang = model.getLanguageId()
    if (lang !== 'sql' && lang !== googleSqlLanguageId) return
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnSave || behavior.lintOnlyMode) return
    if (this.modelExceedsAutoFormatSize(model)) return
    const mountedTarget = target && target.getModel() === model ? target : undefined
    if (isReadOnlyEditor(mountedTarget, this.readOnlyOptionId)) return
    await this.runFormat(mountedTarget, model, doc, {
      sourceLabel: 'varia.formatOnSave',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true
    }).catch(() => {})
  }

  /**
   * Hook for `formatOnExecute` (called right before executing a single-server SQL query or statement at caret).
   * - When `range` is omitted and the editor has a non-empty selection, formatting is skipped so the user's
   *   selected SQL slice is never shifted or corrupted before execution.
   * - When `range` is provided (e.g. `query.executeStatementAtCaret`), ONLY that statement range is formatted
   *   so lines above `range.startLineNumber` are never shifted.
   * - Skips silently above `AUTO_FORMAT_MAX_CHARS` and disables Rewrite rules when `confirmRewriteDiff` is enabled.
   * - If verification hard-aborts, `runFormat` preserves the buffer untouched and emits an error toast.
   */
  async maybeFormatOnExecute(
    doc: QueryDocument | undefined,
    model: editor.ITextModel | undefined,
    target?: editor.IStandaloneCodeEditor,
    range?: IRange
  ): Promise<boolean> {
    if (!doc || doc.kind || doc.multiMode || !model || model.isDisposed()) return false
    const lang = model.getLanguageId()
    if (lang !== 'sql' && lang !== googleSqlLanguageId) return false
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnExecute || behavior.lintOnlyMode) return false
    if (this.modelExceedsAutoFormatSize(model)) return false
    const mountedTarget = target && target.getModel() === model ? target : undefined
    if (isReadOnlyEditor(mountedTarget, this.readOnlyOptionId)) return false
    // Preserve exact user selection when executing a selected slice (C-R2-1).
    if (!range && mountedTarget && !(mountedTarget.getSelection()?.isEmpty() ?? true)) return false
    return this.runFormat(mountedTarget, model, doc, {
      ...range ? { range } : {},
      sourceLabel: 'varia.formatOnExecute',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true,
      abortIfSelectionNonEmpty: !range
    }).catch(() => false)
  }

  /** Binds `formatOnPaste` onto a query editor instance. */
  bindEditor(
    instance: editor.IStandaloneCodeEditor,
    docForModel: (model: editor.ITextModel) => QueryDocument | undefined
  ): Disposable {
    const pasteSub = instance.onDidPaste(event => {
      if (this.disposed || this.formattingPaste) return
      if (isReadOnlyEditor(instance, this.readOnlyOptionId)) return
      const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
      if (!behavior.formatOnPaste || behavior.lintOnlyMode) return
      const model = instance.getModel()
      if (!model || model.isDisposed()) return
      if (this.modelExceedsAutoFormatSize(model)) return
      const lang = model.getLanguageId()
      if (lang !== 'sql' && lang !== googleSqlLanguageId) return
      const doc = docForModel(model)
      if (!doc || doc.kind || (doc.multiMode === 'cross' && doc.crossView === 'file')) return
      void this.runFormat(instance, model, doc, {
        range: event.range,
        sourceLabel: 'varia.formatOnPaste',
        silentNoChange: true,
        skipLintOnly: true,
        isAutomatic: true,
        placeCaretAtEditEnd: true
      }).catch(() => {})
    })
    return { dispose: () => { pasteSub.dispose() } }
  }

  dispose(): void {
    this.disposed = true
  }
}

export { unwrap }
