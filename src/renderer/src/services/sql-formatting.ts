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
  sanitizeFormatDatabase,
  type AttributedDiffLine,
  type FolderFormatResolution,
  type FormatScopeSource,
  type FormatSqlResult,
  type ResolvedFormatProfile,
  type SqlFormatBehavior,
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
import { isLiveConnection, type ConnectionAvailability } from './connection-availability'
import {
  applyTextOp,
  computeMinimalTextEdits,
  mapSelectionsThroughTextEdits,
  minimalEditsToTextEdits,
  positionToOffsetInText,
  type MinimalTextChange,
  type TextSelection
} from '../editor/text-ops'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { NotificationService, ToastInput } from '../core/notifications'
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

export type FormatOnExecuteStatus = 'applied' | 'unchanged' | 'stale' | 'aborted'

export interface RewriteConfirmationRequest {
  readonly profileName: string
  readonly rewriteCount: number
  readonly selectedHunks: readonly AttributedDiffLine[]
  readonly otherFormattingChanges: number
  readonly hasAttributedRewrite: boolean
}

export interface FormatDocumentOptions {
  readonly overrideProfileId?: string
  readonly overrideBehavior?: Partial<SqlFormatBehavior>
  readonly skipLintOnly?: boolean
  /** Override editor ruler column for Apply parity with Studio draft settings (`null` explicitly means ruler off/0). */
  readonly overrideEditorRulerColumn?: number | null
  /** Optional window-local Rewrite confirmation callback (e.g. Studio/Options modal instead of main-window quickInput). */
  readonly confirmRewrite?: (request: RewriteConfirmationRequest) => Promise<boolean>
}

export interface FormatDocumentOutcome {
  readonly status: 'applied' | 'unchanged' | 'cancelled' | 'aborted' | 'stale' | 'error' | 'lint'
  readonly message: string
  readonly report?: FormatSqlResult['report']
}

export interface LastReportMeta {
  readonly profileName: string
  readonly dialect: SqlFormatDialect
  readonly sourceLabel: string
  readonly docId?: string
  readonly docVersion?: number
}

export interface ScopedLastFormattingReport {
  readonly report: FormatSqlResult['report']
  readonly meta: LastReportMeta
}

export interface SqlFormattingSnapshot {
  readonly state: SqlFormatProfilesState
  readonly loaded: boolean
  readonly lastReport?: FormatSqlResult['report']
  readonly lastReportMeta?: LastReportMeta
  readonly lastReportsByDocId?: Readonly<Record<string, ScopedLastFormattingReport>>
}

type SkippedSpan = FormatSqlResult['report']['skippedSpans'][number]

function skippedSpanKindLabel(kind: SkippedSpan['kind'], plural: boolean): string {
  switch (kind) {
    case 'parseError': return plural ? 'parse errors' : 'parse error'
    case 'unsupportedConstruct': return plural ? 'unsupported constructs' : 'unsupported construct'
    case 'commentFallback': return plural ? 'comment fallbacks' : 'comment fallback'
    default: return plural ? 'skipped spans' : 'skipped span'
  }
}

export function describeSkippedFallbackSpans(spans: readonly SkippedSpan[]): string {
  const first = spans[0]!
  const allSameKind = spans.every(s => s.kind === first.kind)
  const kindLabel = allSameKind
    ? skippedSpanKindLabel(first.kind, spans.length !== 1)
    : (spans.length === 1 ? 'statement' : 'statements')
  const lineRange = first.startLine === first.endLine
    ? `line ${first.startLine}`
    : `lines ${first.startLine}–${first.endLine}`
  const reason = first.reason.length > 140 ? `${first.reason.slice(0, 139)}…` : first.reason
  return `Skipped ${spans.length} ${kindLabel} (${lineRange}: ${reason})`
}

/**
 * Selects Rewrite-attributed diff hunks for the confirmation picker, pairing each added Rewrite line
 * with its positional counterpart inside the same removed/added diff block.
 */
export function selectRewriteConfirmationHunks(diffLines: readonly AttributedDiffLine[]): {
  readonly selectedHunks: readonly AttributedDiffLine[]
  readonly otherFormattingChanges: number
  readonly hasAttributedRewrite: boolean
} {
  const allChanged: AttributedDiffLine[] = []
  const rewriteHunks: AttributedDiffLine[] = []

  let idx = 0
  while (idx < diffLines.length) {
    if (diffLines[idx]!.kind === 'same') { idx++; continue }
    const removedBlock: AttributedDiffLine[] = []
    const addedBlock: AttributedDiffLine[] = []
    while (idx < diffLines.length && diffLines[idx]!.kind !== 'same') {
      const entry = diffLines[idx++]!
      allChanged.push(entry)
      if (entry.kind === 'removed') removedBlock.push(entry)
      else addedBlock.push(entry)
    }

    const includedRemoved = new Set<number>()
    const includedAdded = new Set<number>()
    const isRewriteEntry = (e: AttributedDiffLine) =>
      e.attributedRules.some(k => FORMAT_RULES_BY_KEY[k]?.changeClass === 'rewrite')

    for (let r = 0; r < removedBlock.length; r++) {
      if (isRewriteEntry(removedBlock[r]!)) {
        includedRemoved.add(r)
      }
    }
    for (let k = 0; k < addedBlock.length; k++) {
      if (!isRewriteEntry(addedBlock[k]!)) continue
      includedAdded.add(k)
      if (removedBlock.length > 0) {
        includedRemoved.add(Math.min(k, removedBlock.length - 1))
      }
    }
    for (let r = 0; r < removedBlock.length; r++) {
      if (includedRemoved.has(r)) rewriteHunks.push(removedBlock[r]!)
    }
    for (let k = 0; k < addedBlock.length; k++) {
      if (includedAdded.has(k)) rewriteHunks.push(addedBlock[k]!)
    }
  }

  const hasAttributedRewrite = rewriteHunks.length > 0
  const selectedHunks = hasAttributedRewrite ? rewriteHunks : allChanged
  const otherFormattingChanges = hasAttributedRewrite ? Math.max(0, allChanged.length - rewriteHunks.length) : 0
  return { selectedHunks, otherFormattingChanges, hasAttributedRewrite }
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

/** Maximum per-document formatting reports retained in `SqlFormattingSnapshot.lastReportsByDocId` (LRU eviction). */
export const MAX_SCOPED_LAST_REPORTS = 64

/** Which run raised an editor's notice that names skipped lines: one over the whole script, or one over a range. */
type LineNoticeScope = 'document' | 'range'
/** An editor's notice that names lines: the toast as it was raised. */
interface LineNotice { readonly input: ToastInput }
/** An editor's notices that name lines at one moment, so an undone format can put them back as they were. */
type LineNoticeState = Readonly<Record<LineNoticeScope, LineNotice | undefined>>

/**
 * Renderer service coordinating SQL formatting profiles, scoped defaults, hardened `.varia-format.json`
 * folder lookup, Format Document / Selection / Statement at Caret, and Engine Behavior hooks
 * (`formatOnSave`, `formatOnPaste`, `formatOnExecute`, `lintOnlyMode`, `confirmRewriteDiff`).
 */
export class SqlFormattingService extends SnapshotStore<SqlFormattingSnapshot> implements Disposable {
  private disposed = false
  private loading?: Promise<void>
  private formattingPaste = false
  private readonly noticeKeys = new WeakMap<editor.ITextModel, string>()
  /** Each editor's notices that name lines, while they are on screen, by the skipped statements they name. */
  private readonly lineNotices = { document: new WeakMap<editor.ITextModel, LineNotice>(), range: new WeakMap<editor.ITextModel, LineNotice>() }
  private noticeCount = 0

  constructor(
    private readonly api: SqlFormattingApi,
    private readonly settings: Pick<SettingsService, 'getSnapshot'>,
    private readonly notifications?: Pick<NotificationService, 'notify'> & Partial<Pick<NotificationService, 'dismissByKey'>>,
    private readonly quickInput?: Pick<QuickInputService, 'pick'>,
    private readonly connectionOf?: (connectionId: string | undefined) => (ConnectionInfo & ConnectionAvailability) | undefined,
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

  private liveConnectionIdOf(connectionId: string | undefined): string | undefined {
    if (!connectionId) return undefined
    if (!this.connectionOf) return connectionId
    const connection = this.connectionOf(connectionId)
    return isLiveConnection(connection) ? connectionId : undefined
  }

  async resolveForDocument(
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    overrideConnectionId?: string | null
  ): Promise<ActiveTabProfileResolution> {
    await this.ensureLoaded()
    const connId = overrideConnectionId !== undefined
      ? (overrideConnectionId || undefined)
      : doc?.connectionId
    const connection = this.connectionOf?.(connId)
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

  /**
   * A notice about an editor's skipped statements names their lines, which move as the script is formatted or edited, so
   * it is that editor's own (keyed per editor) and the next whole-document run's outcome replaces or removes it. A range
   * run (Format Selection, Format Statement at Caret) hears only about its own range, so its notice has a key of its own
   * beside the whole-document one, which it never removes or rewrites; the next whole-document run takes both. Every
   * other formatter notice (unavailable, a backend error, read-only) reads the same in any editor and stays unkeyed, so
   * repeats from several editors count up on one toast.
   */
  private formatNoticeKey(model: editor.ITextModel, scope: LineNoticeScope): string {
    let key = this.noticeKeys.get(model)
    if (key === undefined) this.noticeKeys.set(model, key = `sql-format:${++this.noticeCount}`)
    return scope === 'document' ? key : `${key}:range`
  }

  /**
   * Shows the editor's notice that names lines. A range run shows its own only when it was asked for, not on paste or
   * execute. An automatic (silent) whole-document run raises no new notice: it only refreshes one still on screen, and
   * its notice takes a range run's place. It leaves one that already reads the same (severity and sentence) as it is, so
   * an identical outcome is not read out again; any other sentence, such as a save that formatted the script where the
   * notice said the source was left unchanged, replaces it.
   */
  private showLineNotice(model: editor.ITextModel, input: ToastInput, wholeDocument: boolean, silent = false): void {
    if (!wholeDocument) {
      if (silent) return
      this.raiseLineNotice(model, 'range', input)
      return
    }
    const shown = this.lineNotices.document.get(model)
    if (silent && shown === undefined && !this.lineNotices.range.has(model)) return
    this.dismissLineNotice(model, 'range')
    if (silent && shown?.input.severity === input.severity && shown.input.message === input.message) return
    this.raiseLineNotice(model, 'document', input)
  }

  private raiseLineNotice(model: editor.ITextModel, scope: LineNoticeScope, input: ToastInput): void {
    const notice: LineNotice = { input: { ...input, key: this.formatNoticeKey(model, scope), onDismiss: () => this.lineNotices[scope].delete(model) } }
    this.lineNotices[scope].set(model, notice)
    this.notifications?.notify(notice.input)
  }

  private lineNoticeState(model: editor.ITextModel): LineNoticeState {
    return { document: this.lineNotices.document.get(model), range: this.lineNotices.range.get(model) }
  }

  /**
   * Puts the editor's notices that name lines back as they were `before` a format whose report changed them (to `after`),
   * when that format is undone (a save prompt cancelled after format on save): its line numbers describe a layout the
   * editor no longer has. A notice dismissed or cleared since stays gone.
   */
  private restoreLineNotices(model: editor.ITextModel, before: LineNoticeState, after: LineNoticeState): void {
    for (const scope of ['document', 'range'] as const) {
      const notice = before[scope]
      const current = this.lineNotices[scope].get(model)
      if (current !== after[scope] || current === notice) continue
      if (notice === undefined) this.dismissLineNotice(model, scope)
      else {
        this.lineNotices[scope].set(model, notice)
        this.notifications?.notify(notice.input)
      }
    }
  }

  private dismissLineNotice(model: editor.ITextModel, scope: LineNoticeScope): void {
    if (this.lineNotices[scope].delete(model)) this.notifications?.dismissByKey?.(this.formatNoticeKey(model, scope), { silent: true })
  }

  /** Takes the editor's notices that name lines away when a whole-document run names none; a range run never does. */
  private clearLineNotices(model: editor.ITextModel, wholeDocument: boolean): void {
    if (!wholeDocument) return
    this.dismissLineNotice(model, 'document')
    this.dismissLineNotice(model, 'range')
  }

  /**
   * Any other formatter outcome, whose repeats count up on one toast. It replaces the editor's notices that name lines
   * only for a whole-document run that was asked for: an automatic one that failed learned nothing about skipped statements.
   */
  private notifyFormat(model: editor.ITextModel, input: ToastInput, replacesLineNotices: boolean): void {
    this.clearLineNotices(model, replacesLineNotices)
    this.notifications?.notify(input)
  }

  private async runFormat(
    target: editor.IStandaloneCodeEditor | undefined,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    opts: {
      readonly range?: IRange
      readonly overrideProfileId?: string
      readonly overrideBehavior?: Partial<SqlFormatBehavior>
      readonly overrideEditorRulerColumn?: number | null
      readonly overrideConnectionId?: string | null
      readonly overrideDatabase?: string | null
      readonly confirmRewrite?: (request: RewriteConfirmationRequest) => Promise<boolean>
      readonly sourceLabel: string
      readonly silentNoChange?: boolean
      readonly skipLintOnly?: boolean
      readonly isAutomatic?: boolean
      readonly placeCaretAtEditEnd?: boolean
      readonly abortIfSelectionNonEmpty?: boolean
      readonly onPriorSelections?: (selections: readonly TextSelection[] | null) => void
    }
  ): Promise<FormatDocumentOutcome> {
    // Only a whole-document run hears about every skipped statement, so only it may take an editor's line notices away.
    const wholeDocument = opts.range === undefined
    const replacesLineNotices = wholeDocument && !opts.isAutomatic
    if (!this.api.formatSql) {
      const message = 'SQL formatting is unavailable.'
      this.notifyFormat(model, { severity: 'error', message }, replacesLineNotices)
      return { status: 'error', message }
    }
    if (this.disposed || model.isDisposed()) return { status: 'stale', message: 'Editor is no longer available.' }
    if (target && target.getModel() !== model) return { status: 'stale', message: 'Active editor changed.' }
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      const message = 'Cannot format a read-only editor.'
      if (!opts.isAutomatic) {
        this.notifyFormat(model, { severity: 'info', message }, replacesLineNotices)
      }
      return { status: 'cancelled', message }
    }

    const versionBefore = model.getAlternativeVersionId()
    const isStale = () =>
      this.disposed
      || model.isDisposed()
      || (target !== undefined && target.getModel() !== model)
      || model.getAlternativeVersionId() !== versionBefore
      || Boolean(opts.abortIfSelectionNonEmpty && target && !(target.getSelection()?.isEmpty() ?? true))

    const resolution = await this.resolveForDocument(model, doc, opts.overrideConnectionId)
    if (isStale()) return { status: 'stale', message: 'Formatting skipped because the buffer changed.' }

    const all = this.allProfiles()
    let resolved = resolution.resolved
    if (opts.overrideProfileId && opts.overrideProfileId !== resolution.profileId) {
      try {
        resolved = resolveProfile(opts.overrideProfileId, all)
      } catch {
        // Fallback to active resolved profile.
      }
    }

    const savedBehavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    const mergedBehavior: SqlFormatBehavior = opts.overrideBehavior ? { ...savedBehavior, ...opts.overrideBehavior } : savedBehavior
    const effectiveBehavior = opts.skipLintOnly ? { ...mergedBehavior, lintOnlyMode: false } : mergedBehavior
    // Never apply or execute unconfirmed Rewrite-class edits on automatic triggers when confirmRewriteDiff is ON.
    const effectiveEnabledClasses = opts.isAutomatic && effectiveBehavior.confirmRewriteDiff
      ? { ...resolved.enabledClasses, rewrite: false }
      : resolved.enabledClasses
    const modelOptions = model.getOptions()
    const rawRuler = opts.overrideEditorRulerColumn !== undefined
      ? (opts.overrideEditorRulerColumn ?? 0)
      : Number(this.settings.getSnapshot().values['textEditor.monaco.rulerColumn'])
    const editorRulerColumn = Number.isFinite(rawRuler) && rawRuler >= 40 && rawRuler <= 240 ? Math.trunc(rawRuler) : undefined

    const sql = model.getValue()
    const effectiveDialect = resolution.dialect === 'bigquery' ? 'bigquery' : 'sqlserver'
    const rawConnectionId = opts.overrideConnectionId !== undefined
      ? (opts.overrideConnectionId || undefined)
      : doc?.connectionId
    const liveConnectionId = this.liveConnectionIdOf(rawConnectionId)
    const effectiveDatabase = liveConnectionId
      ? sanitizeFormatDatabase(
        opts.overrideDatabase !== undefined ? opts.overrideDatabase : doc?.database,
        effectiveDialect
      )
      : undefined
    const res = await this.api.formatSql({
      sql,
      dialect: effectiveDialect,
      ...liveConnectionId ? { connectionId: liveConnectionId } : {},
      ...effectiveDatabase ? { database: effectiveDatabase } : {},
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
    if (isStale()) return { status: 'stale', message: 'Formatting skipped because the buffer changed.' }

    if (!res.ok) {
      this.notifyFormat(model, { severity: 'error', message: res.error }, replacesLineNotices)
      return { status: 'error', message: res.error }
    }

    const formatted = res.value
    const publishReport = (docVersion: number) => {
      const meta: LastReportMeta = {
        profileName: resolved.name,
        dialect: resolution.dialect,
        sourceLabel: opts.sourceLabel,
        ...doc?.id ? { docId: doc.id } : {},
        docVersion
      }
      const prev = this.getSnapshot()
      let nextByDocId = prev.lastReportsByDocId
      if (doc?.id) {
        const entries = new Map<string, ScopedLastFormattingReport>(Object.entries(prev.lastReportsByDocId ?? {}))
        entries.delete(doc.id)
        entries.set(doc.id, { report: formatted.report, meta })
        while (entries.size > MAX_SCOPED_LAST_REPORTS) {
          const oldestKey = entries.keys().next().value
          if (oldestKey === undefined) break
          entries.delete(oldestKey)
        }
        nextByDocId = Object.fromEntries(entries)
      }
      this.publish({
        ...prev,
        lastReport: formatted.report,
        lastReportMeta: meta,
        ...nextByDocId ? { lastReportsByDocId: nextByDocId } : {}
      })
    }
    publishReport(model.getAlternativeVersionId())

    // Hard abort invariant: NEVER mutate editor buffer when verification aborts!
    if (formatted.aborted) {
      const message = `SQL formatting aborted (source preserved): ${formatted.abortReason ?? 'Verification failed.'}`
      this.notifyFormat(model, { severity: 'error', message }, replacesLineNotices)
      return { status: 'aborted', message, report: formatted.report }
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

    const fallbackSpans = formatted.report.skippedSpans.filter(s => s.kind !== 'fmtOff' && s.kind !== 'fmtSkip')
    const skipped = fallbackSpans.length > 0 ? describeSkippedFallbackSpans(fallbackSpans) : ''
    const studioAction = this.onOpenStudio ? { actions: [{ label: 'Open Formatter Studio', run: () => this.onOpenStudio!() }] } : {}

    // Lint-only mode: report findings without editing text. Backend returns source unchanged with `wouldChange`.
    if (effectiveBehavior.lintOnlyMode) {
      const tokenTotal = formatted.report.changedTokensByClass.layout
        + formatted.report.changedTokensByClass.casing
        + formatted.report.changedTokensByClass.normalize
        + formatted.report.changedTokensByClass.rewrite
      const wouldChange = formatted.wouldChange || formatted.report.wouldChange || eolNeedsChange
      const msg = wouldChange
        ? `Format lint (${resolved.name}): would change ${tokenTotal > 0 ? `${tokenTotal} token(s)` : (eolNeedsChange ? 'line endings' : 'whitespace/formatting')}.`
        : fallbackSpans.length > 0
          ? `Format lint (${resolved.name}): ${skipped}.`
          : `Format lint (${resolved.name}): no formatting issues found.`
      if (fallbackSpans.length > 0) {
        this.showLineNotice(model, { severity: wouldChange ? 'info' : 'warning', message: msg, ...studioAction }, wholeDocument)
      } else {
        this.notifyFormat(model, { severity: 'info', message: msg }, replacesLineNotices)
      }
      return { status: 'lint', message: msg, report: formatted.report }
    }

    if (!textChanged && !eolNeedsChange) {
      const msg = fallbackSpans.length > 0
        ? `${skipped} — source left unchanged.`
        : `Already formatted (${resolved.name}).`
      if (fallbackSpans.length > 0) {
        this.showLineNotice(model, { severity: 'warning', message: msg, ...studioAction }, wholeDocument, opts.silentNoChange)
      } else if (!opts.silentNoChange) {
        this.notifyFormat(model, { severity: 'info', message: msg }, replacesLineNotices)
      } else {
        // A silent whole-document run (format on save) raises nothing, but an earlier warning about skipped lines no longer holds.
        this.clearLineNotices(model, wholeDocument)
      }
      return { status: 'unchanged', message: msg, report: formatted.report }
    }

    // Defense-in-depth: never apply unconfirmed Rewrite-class edits on automatic triggers.
    if (opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      const message = 'Skipped automatic SQL formatting: unconfirmed Rewrite changes require manual Format Document.'
      // The text stays as it is, so this run's report still says which statements are skipped, and where.
      if (fallbackSpans.length > 0) this.showLineNotice(model, { severity: 'warning', message: `${skipped} — source left unchanged.`, ...studioAction }, wholeDocument, true)
      else this.clearLineNotices(model, wholeDocument)
      this.notifications?.notify({ severity: 'warning', message })
      return { status: 'cancelled', message, report: formatted.report }
    }

    // Confirm Rewrite diff before applying when Rewrite tokens fired and confirmRewriteDiff is enabled.
    if (!opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      if (!opts.confirmRewrite && !this.quickInput) {
        // Fail closed when confirmation UI is unavailable.
        const message = 'SQL formatting cancelled: Rewrite confirmation UI is unavailable.'
        this.notifyFormat(model, { severity: 'warning', message }, replacesLineNotices)
        return { status: 'cancelled', message, report: formatted.report }
      }
      const rewriteCount = formatted.report.changedTokensByClass.rewrite
      const diffLines = buildAttributedDiff(
        sql,
        formattedNormalized,
        resolved.options,
        resolution.dialect,
        formatted.report,
        effectiveEnabledClasses,
        { rewriteOnly: true, maxAttributedLines: 25_000 }
      )
      const { selectedHunks, otherFormattingChanges, hasAttributedRewrite } = selectRewriteConfirmationHunks(diffLines)
      if (opts.confirmRewrite) {
        const confirmed = await opts.confirmRewrite({
          profileName: resolved.name,
          rewriteCount,
          selectedHunks,
          otherFormattingChanges,
          hasAttributedRewrite
        })
        if (!confirmed) {
          return { status: 'cancelled', message: 'SQL formatting cancelled (source left unchanged).', report: formatted.report }
        }
      } else {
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
          const extraLabel = hasAttributedRewrite ? 'rewrite' : 'changed'
          if (extraRewriteHunks > 0) parts.push(`${extraRewriteHunks} more ${extraLabel} line${extraRewriteHunks === 1 ? '' : 's'}`)
          if (otherFormattingChanges > 0) parts.push(`${otherFormattingChanges} other formatting change${otherFormattingChanges === 1 ? '' : 's'}`)
          previewItems.push({
            id: 'preview-summary',
            label: `…and ${parts.join(' and ')}`,
            group: 'Rewrite diff preview',
            disabled: true,
            disabledHint: 'Choose Apply or Cancel above.'
          })
        }
        const choice = await this.quickInput!.pick({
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
        if (!choice || choice.id !== 'apply') {
          return { status: 'cancelled', message: 'SQL formatting cancelled (source left unchanged).', report: formatted.report }
        }
      }
    }

    // Stale-edit & read-only guard right before mutation (C1 / H3).
    if (isStale()) return { status: 'stale', message: 'Formatting skipped because the buffer changed.' }
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      return { status: 'cancelled', message: 'Cannot format a read-only editor.' }
    }

    const computePasteTarget = (beforeText: string, edits: readonly MinimalTextChange[]): number | boolean => {
      if (!opts.placeCaretAtEditEnd) return false
      if (!opts.range || edits.length === 0) return true
      const rangeEndOff = positionToOffsetInText(beforeText, opts.range.endLineNumber, opts.range.endColumn)
      let delta = 0
      for (const edit of edits) {
        if (edit.endOffset <= rangeEndOff) {
          delta += edit.text.length - (edit.endOffset - edit.startOffset)
        } else if (edit.startOffset < rangeEndOff) {
          return edit.startOffset + delta + edit.text.length
        } else {
          break
        }
      }
      return rangeEndOff + delta
    }

    this.formattingPaste = true
    try {
      if (target) {
        const priorSelections = target.getSelections()
        opts.onPriorSelections?.(priorSelections ?? null)
        if (eolNeedsChange) {
          target.pushUndoStop()
          if (typeof model.pushEOL === 'function') model.pushEOL(targetMonacoEol!)
          else model.setEOL?.(targetMonacoEol!)
          const currentAfterEol = model.getValue()
          const edits = computeMinimalTextEdits(currentAfterEol, formattedNormalized)
          if (edits.length > 0) {
            const monacoEdits = minimalEditsToTextEdits(currentAfterEol, edits)
            const mappedSelections = mapSelectionsThroughTextEdits(
              currentAfterEol,
              formattedNormalized,
              edits,
              priorSelections,
              computePasteTarget(currentAfterEol, edits)
            )
            target.executeEdits(opts.sourceLabel, monacoEdits, () => null)
            target.pushUndoStop()
            if (mappedSelections.length) target.setSelections(mappedSelections)
          } else {
            target.pushUndoStop()
          }
        } else {
          const edits = computeMinimalTextEdits(sql, formattedNormalized)
          if (edits.length > 0) {
            const monacoEdits = minimalEditsToTextEdits(sql, edits)
            const mappedSelections = mapSelectionsThroughTextEdits(
              sql,
              formattedNormalized,
              edits,
              priorSelections,
              computePasteTarget(sql, edits)
            )
            applyTextOp(target, opts.sourceLabel, {
              edits: monacoEdits,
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
        const edits = computeMinimalTextEdits(currentNow, formattedNormalized)
        if (edits.length > 0) {
          const monacoEdits = minimalEditsToTextEdits(currentNow, edits)
          model.pushEditOperations([], monacoEdits, () => null)
        }
        model.pushStackElement?.()
      }
    } finally {
      this.formattingPaste = false
    }
    if (!model.isDisposed()) {
      publishReport(model.getAlternativeVersionId())
    }
    const appliedMsg = fallbackSpans.length > 0
      ? `Formatted SQL (${skipped}).`
      : `Applied "${resolved.name}" to the active editor.`
    if (fallbackSpans.length > 0) {
      this.showLineNotice(model, { severity: 'warning', message: appliedMsg, ...studioAction }, wholeDocument, opts.silentNoChange)
    } else {
      // A whole-document run that skipped nothing: an earlier warning names lines that have moved or statements now fixed.
      this.clearLineNotices(model, wholeDocument)
    }
    return { status: 'applied', message: appliedMsg, report: formatted.report }
  }

  async formatDocumentDetailed(
    target: editor.IStandaloneCodeEditor,
    doc: QueryDocument | undefined,
    opts?: FormatDocumentOptions
  ): Promise<FormatDocumentOutcome> {
    const model = target.getModel()
    if (!model) return { status: 'stale', message: 'Active editor is no longer available.' }
    return this.runFormat(target, model, doc, {
      overrideProfileId: opts?.overrideProfileId,
      overrideBehavior: opts?.overrideBehavior,
      overrideEditorRulerColumn: opts?.overrideEditorRulerColumn,
      confirmRewrite: opts?.confirmRewrite,
      skipLintOnly: opts?.skipLintOnly,
      sourceLabel: 'varia.formatDocument'
    })
  }

  async formatDocument(
    target: editor.IStandaloneCodeEditor,
    doc: QueryDocument | undefined,
    overrideProfileId?: string | FormatDocumentOptions
  ): Promise<boolean> {
    const opts = typeof overrideProfileId === 'string'
      ? { overrideProfileId }
      : overrideProfileId
    const outcome = await this.formatDocumentDetailed(target, doc, opts)
    return outcome.status === 'applied'
  }

  async formatRangeDetailed(
    target: editor.IStandaloneCodeEditor | undefined,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    range: IRange,
    opts?: FormatDocumentOptions & {
      readonly sourceLabel?: string
      readonly silentNoChange?: boolean
      readonly overrideConnectionId?: string | null
      readonly overrideDatabase?: string | null
    }
  ): Promise<FormatDocumentOutcome> {
    return this.runFormat(target, model, doc, {
      range,
      overrideProfileId: opts?.overrideProfileId,
      overrideBehavior: opts?.overrideBehavior,
      overrideEditorRulerColumn: opts?.overrideEditorRulerColumn,
      overrideConnectionId: opts?.overrideConnectionId,
      overrideDatabase: opts?.overrideDatabase,
      confirmRewrite: opts?.confirmRewrite,
      skipLintOnly: opts?.skipLintOnly,
      silentNoChange: opts?.silentNoChange,
      sourceLabel: opts?.sourceLabel ?? 'varia.formatSelection'
    })
  }

  async formatSelection(target: editor.IStandaloneCodeEditor, doc: QueryDocument | undefined, overrideProfileId?: string): Promise<boolean> {
    const model = target.getModel()
    if (!model) return false
    const selection = target.getSelection()
    if (!selection || selection.isEmpty()) {
      return this.formatDocument(target, doc, overrideProfileId)
    }
    const outcome = await this.runFormat(target, model, doc, { range: selection, overrideProfileId, sourceLabel: 'varia.formatSelection' })
    return outcome.status === 'applied'
  }

  async formatStatementAtCaret(target: editor.IStandaloneCodeEditor, doc: QueryDocument | undefined, overrideProfileId?: string): Promise<boolean> {
    const model = target.getModel()
    const pos = target.getPosition()
    if (!model || !pos || model.isDisposed()) return false
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      this.notifyFormat(model, { severity: 'info', message: 'Cannot format a read-only editor.' }, false)
      return false
    }
    if (!this.api.resolveStatement) {
      return this.formatSelection(target, doc, overrideProfileId)
    }
    const versionBefore = model.getAlternativeVersionId()
    const connection = this.connectionOf?.(doc?.connectionId)
    const dialect = dialectOfModel(model, connection)
    const liveConnectionId = this.liveConnectionIdOf(doc?.connectionId)
    const resolvedStmt = await this.api.resolveStatement({
      sql: model.getValue(),
      line: pos.lineNumber,
      column: pos.column,
      dialect: dialect === 'bigquery' ? 'bigquery' : 'sqlserver',
      ...liveConnectionId ? { connectionId: liveConnectionId } : {},
      includeBatchSetPreamble: false,
      mode: 'format'
    })
    if (this.disposed || model.isDisposed() || target.getModel() !== model || model.getAlternativeVersionId() !== versionBefore) {
      return false
    }
    if (!resolvedStmt.ok || !resolvedStmt.value.found || !resolvedStmt.value.primaryRange || resolvedStmt.value.fallbackToBatch) {
      const message = !resolvedStmt.ok
        ? resolvedStmt.error
        : (resolvedStmt.value.notes.join(' ').trim() || 'No statement found at caret.')
      this.notifyFormat(model, { severity: 'warning', message }, false)
      return false
    }
    const r = resolvedStmt.value.primaryRange
    const outcome = await this.runFormat(target, model, doc, {
      range: { startLineNumber: r.startLine, startColumn: r.startColumn, endLineNumber: r.endLine, endColumn: r.endColumn },
      overrideProfileId,
      sourceLabel: 'varia.formatStatementAtCaret'
    })
    return outcome.status === 'applied'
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
  ): Promise<(() => void) | undefined> {
    if (!doc || doc.kind || (doc.multiMode === 'cross' && doc.crossView === 'file') || !model || model.isDisposed()) return undefined
    const lang = model.getLanguageId()
    if (lang !== 'sql' && lang !== googleSqlLanguageId) return undefined
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnSave || behavior.lintOnlyMode) return undefined
    if (this.modelExceedsAutoFormatSize(model)) return undefined
    const mountedTarget = target && target.getModel() === model ? target : undefined
    if (isReadOnlyEditor(mountedTarget, this.readOnlyOptionId)) return undefined
    let priorSelections: readonly TextSelection[] | null = null
    const priorNotices = this.lineNoticeState(model)
    const outcome = await this.runFormat(mountedTarget, model, doc, {
      sourceLabel: 'varia.formatOnSave',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true,
      onPriorSelections: selections => { priorSelections = selections }
    }).catch(() => ({ status: 'unchanged' as const, message: '' }))
    if (outcome.status !== 'applied' || model.isDisposed()) return undefined
    const appliedVersion = model.getVersionId()
    const appliedNotices = this.lineNoticeState(model)
    return () => {
      if (model.isDisposed() || model.getVersionId() !== appliedVersion) return
      const undoable = model as editor.ITextModel & { undo?: () => void }
      if (typeof undoable.undo === 'function') {
        // Undo directly on the model (`TextModel.prototype.undo`) so focus in another editor/input never redirects rollback.
        undoable.undo()
        if (mountedTarget && mountedTarget.getModel() === model && priorSelections?.length) {
          mountedTarget.setSelections(priorSelections)
        }
      } else if (mountedTarget && mountedTarget.getModel() === model && typeof mountedTarget.trigger === 'function') {
        mountedTarget.trigger('varia.formatOnSave.rollback', 'undo', null)
        if (priorSelections?.length) mountedTarget.setSelections(priorSelections)
      } else return
      // The text is back as it was before the save's format, so its warning is too.
      this.restoreLineNotices(model, priorNotices, appliedNotices)
    }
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
  ): Promise<FormatOnExecuteStatus> {
    if (!doc || doc.kind || doc.multiMode || !model || model.isDisposed()) return 'unchanged'
    const lang = model.getLanguageId()
    if (lang !== 'sql' && lang !== googleSqlLanguageId) return 'unchanged'
    const behavior = sqlFormatBehaviorFromSettings(this.settings.getSnapshot().values)
    if (!behavior.formatOnExecute || behavior.lintOnlyMode) return 'unchanged'
    if (this.modelExceedsAutoFormatSize(model)) return 'unchanged'
    const mountedTarget = target && target.getModel() === model ? target : undefined
    if (isReadOnlyEditor(mountedTarget, this.readOnlyOptionId)) return 'unchanged'
    // Preserve exact user selection when executing a selected slice (C-R2-1).
    if (!range && mountedTarget && !(mountedTarget.getSelection()?.isEmpty() ?? true)) return 'unchanged'
    const outcome = await this.runFormat(mountedTarget, model, doc, {
      ...range ? { range } : {},
      sourceLabel: 'varia.formatOnExecute',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true,
      abortIfSelectionNonEmpty: !range
    }).catch(() => ({ status: 'unchanged' as const, message: '' }))
    if (outcome.status === 'applied') return 'applied'
    if (outcome.status === 'stale') return 'stale'
    if (outcome.status === 'aborted') return 'aborted'
    return 'unchanged'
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

  /** Removes any cached per-document formatting report when a query tab closes. */
  clearDocumentReport(docId: string): void {
    const prev = this.getSnapshot()
    const hasScoped = prev.lastReportsByDocId
      ? Object.prototype.hasOwnProperty.call(prev.lastReportsByDocId, docId)
      : false
    const matchesTop = prev.lastReportMeta?.docId === docId
    if (!hasScoped && !matchesTop) return
    let nextByDocId = prev.lastReportsByDocId
    if (hasScoped && prev.lastReportsByDocId) {
      const copy = { ...prev.lastReportsByDocId }
      delete copy[docId]
      nextByDocId = copy
    }
    this.publish({
      ...prev,
      ...(matchesTop ? { lastReport: undefined, lastReportMeta: undefined } : {}),
      ...(nextByDocId ? { lastReportsByDocId: nextByDocId } : {})
    })
  }

  dispose(): void {
    this.disposed = true
  }
}

/** Creates the FileService `beforeSave` gate that triggers `formatOnSave` only when enabled in settings. */
export function createFormatOnSaveGate(deps: {
  readonly settings: Pick<SettingsService, 'getSnapshot'>
  readonly documents: {
    get(id: string): QueryDocument | undefined
    getModel(id: string): editor.ITextModel | undefined
    editorOf?: (id: string) => editor.IStandaloneCodeEditor | undefined
  }
  readonly sqlFormatting: {
    maybeFormatOnSave(
      doc: QueryDocument | undefined,
      model: editor.ITextModel | undefined,
      target?: editor.IStandaloneCodeEditor
    ): Promise<(() => void) | void>
  }
}): (id: string) => Promise<(() => void) | void> | undefined {
  return id => deps.settings.getSnapshot().values['textEditor.sqlFormatting.formatOnSave']
    ? deps.sqlFormatting.maybeFormatOnSave(deps.documents.get(id), deps.documents.getModel(id), deps.documents.editorOf?.(id))
    : undefined
}

export { unwrap }
