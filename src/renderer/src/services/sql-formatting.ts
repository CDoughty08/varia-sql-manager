import type { editor, IRange } from 'monaco-editor'
import {
  allProfilesWithBuiltIns,
  BUILT_IN_FORMAT_PROFILES,
  defaultScopedDefaults,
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
import { sqlFormatBehaviorFromSettings } from '../../../shared/settings/sql-formatting'
import type { ApiResult, ConnectionInfo, VariaApi } from '../../../shared/contracts'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { QueryDocument } from '../documents'
import { applyTextOp } from '../editor/text-ops'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { NotificationService } from '../core/notifications'
import type { QuickInputService } from '../quickinput/QuickInputService'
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
    private readonly connectionOf?: (connectionId: string | undefined) => ConnectionInfo | undefined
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
    target: editor.IStandaloneCodeEditor,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    opts: {
      readonly range?: IRange
      readonly overrideProfileId?: string
      readonly sourceLabel: string
      readonly silentNoChange?: boolean
      readonly skipLintOnly?: boolean
      readonly skipRewriteConfirm?: boolean
    }
  ): Promise<boolean> {
    if (!this.api.formatSql) {
      this.notifications?.notify({ severity: 'error', message: 'SQL formatting is unavailable.' })
      return false
    }

    const resolution = await this.resolveForDocument(model, doc)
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
    const modelOptions = model.getOptions()
    const rawRuler = Number(this.settings.getSnapshot().values['textEditor.monaco.rulerColumn'])
    const editorRulerColumn = Number.isFinite(rawRuler) && rawRuler >= 40 && rawRuler <= 240 ? Math.trunc(rawRuler) : undefined

    const sql = model.getValue()
    const versionBefore = model.getAlternativeVersionId()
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
      enabledClasses: resolved.enabledClasses,
      options: resolved.options,
      behavior: effectiveBehavior,
      baseVersion: resolved.baseVersion,
      profileName: resolved.name,
      editorIndentSize: Math.max(1, Math.min(8, modelOptions.indentSize)),
      editorInsertSpaces: modelOptions.insertSpaces,
      ...editorRulerColumn ? { editorRulerColumn } : {}
    })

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

    // Lint-only mode: report findings without editing text.
    if (effectiveBehavior.lintOnlyMode) {
      const msg = formatted.wouldChange
        ? `Format lint (${resolved.name}): would change ${formatted.report.changedTokensByClass.layout + formatted.report.changedTokensByClass.casing + formatted.report.changedTokensByClass.normalize + formatted.report.changedTokensByClass.rewrite} token(s).`
        : `Format lint (${resolved.name}): no formatting issues found.`
      this.notifications?.notify({ severity: 'info', message: msg })
      return false
    }

    if (!formatted.changed || formatted.formattedSql === sql) {
      if (!opts.silentNoChange) {
        this.notifications?.notify({ severity: 'info', message: `Already formatted (${resolved.name}).` })
      }
      return false
    }

    // Confirm Rewrite diff before applying when Rewrite tokens fired and confirmRewriteDiff is enabled.
    if (!opts.skipRewriteConfirm && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0 && this.quickInput) {
      const rewriteCount = formatted.report.changedTokensByClass.rewrite
      const choice = await this.quickInput.pick({
        ariaLabel: 'Confirm SQL formatting Rewrite changes',
        title: `Apply ${rewriteCount} Rewrite change${rewriteCount === 1 ? '' : 's'}?`,
        placeholder: `Profile "${resolved.name}" includes Rewrite rules — choose whether to apply`,
        noun: 'actions',
        sort: 'none',
        items: [
          { id: 'apply', label: 'Apply formatting with Rewrite changes', description: `${rewriteCount} rewrite token(s)`, icon: 'check' },
          { id: 'cancel', label: 'Cancel (keep source unchanged)', icon: 'close' }
        ]
      })
      if (!choice || choice.id !== 'apply') return false
    }

    // Stale-edit guard: abort silently if the document changed while formatting was in flight.
    if (model.isDisposed() || model.getAlternativeVersionId() !== versionBefore) return false

    this.formattingPaste = true
    try {
      const selections = target.getSelections() ?? [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }]
      applyTextOp(target, opts.sourceLabel, {
        edits: [{ range: model.getFullModelRange(), text: formatted.formattedSql }],
        selections
      })
    } finally {
      this.formattingPaste = false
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
    if (!model || !pos) return false
    if (!this.api.resolveStatement) {
      return this.formatSelection(target, doc, overrideProfileId)
    }
    const connection = this.connectionOf?.(doc?.connectionId)
    const dialect = dialectOfModel(model, connection)
    const resolvedStmt = await this.api.resolveStatement({
      sql: model.getValue(),
      line: pos.lineNumber,
      column: pos.column,
      dialect: dialect === 'bigquery' ? 'bigquery' : 'sqlserver',
      includeBatchSetPreamble: false
    })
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

  /** Hook for `formatOnSave` (called right before saving a SQL query document). */
  async maybeFormatOnSave(target: editor.IStandaloneCodeEditor | undefined, doc: QueryDocument | undefined): Promise<void> {
    if (!target || !doc || doc.kind) return
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnSave || behavior.lintOnlyMode) return
    const model = target.getModel()
    if (!model) return
    await this.runFormat(target, model, doc, {
      sourceLabel: 'varia.formatOnSave',
      silentNoChange: true,
      skipLintOnly: true
    }).catch(() => {})
  }

  /** Hook for `formatOnExecute` (called right before executing a single-server SQL query). */
  async maybeFormatOnExecute(target: editor.IStandaloneCodeEditor | undefined, doc: QueryDocument | undefined): Promise<void> {
    if (!target || !doc || doc.kind || doc.multiMode) return
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnExecute || behavior.lintOnlyMode) return
    const model = target.getModel()
    if (!model) return
    await this.runFormat(target, model, doc, {
      sourceLabel: 'varia.formatOnExecute',
      silentNoChange: true,
      skipLintOnly: true,
      skipRewriteConfirm: true
    }).catch(() => {})
  }

  /** Binds `formatOnPaste` onto a query editor instance. */
  bindEditor(instance: editor.IStandaloneCodeEditor, activeDoc: () => QueryDocument | undefined): Disposable {
    const pasteSub = instance.onDidPaste(event => {
      if (this.disposed || this.formattingPaste) return
      const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
      if (!behavior.formatOnPaste || behavior.lintOnlyMode) return
      const model = instance.getModel()
      if (!model) return
      const doc = activeDoc()
      if (doc?.kind) return
      void this.runFormat(instance, model, doc, {
        range: event.range,
        sourceLabel: 'varia.formatOnPaste',
        silentNoChange: true,
        skipLintOnly: true,
        skipRewriteConfirm: true
      }).catch(() => {})
    })
    return { dispose: () => { pasteSub.dispose() } }
  }

  dispose(): void {
    this.disposed = true
  }
}

export { unwrap }
