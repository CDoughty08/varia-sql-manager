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
import type { NotificationService, ToastAction, ToastInput } from '../core/notifications'
import type { QuickInputService, QuickPickItem } from '../quickinput/QuickInputService'
import type { SettingsService } from '../settings/SettingsService'
import type { DocumentService } from './documents'
import type { EditorGroupService } from './editor-groups'
import type { WorkspaceService } from './workspace'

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

// A parseError span is often valid SQL the formatter does not read yet, so the label names the formatter, not the SQL.
// None claims the text is untouched: T-SQL still re-cases and re-indents a statement it could not lay out.
function skippedSpanKindLabel(kind: SkippedSpan['kind'], plural: boolean): string {
  switch (kind) {
    case 'parseError': return plural ? 'statements the formatter could not parse' : 'statement the formatter could not parse'
    case 'unsupportedConstruct': return plural ? 'statements the formatter could not lay out safely' : 'statement the formatter could not lay out safely'
    case 'commentFallback': return plural ? 'statements the formatter could not lay out around comments' : 'statement the formatter could not lay out around a comment'
    default: return plural ? 'skipped spans' : 'skipped span'
  }
}

const MAX_LISTED_SKIPPED_SPANS = 3

/** Names how many spans were skipped and where: every span up to three, then a count, and the first one's reason. */
export function describeSkippedFallbackSpans(spans: readonly SkippedSpan[]): string {
  const sorted = [...spans].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  const first = sorted[0]!
  const allSameKind = sorted.every(s => s.kind === first.kind)
  const kindLabel = allSameKind
    ? skippedSpanKindLabel(first.kind, sorted.length !== 1)
    : (sorted.length === 1 ? 'statement' : 'statements')
  const reason = first.reason.length > 140 ? `${first.reason.slice(0, 139)}…` : first.reason
  if (sorted.length === 1) {
    const lineRange = first.startLine === first.endLine
      ? `line ${first.startLine}`
      : `lines ${first.startLine}–${first.endLine}`
    return `Skipped 1 ${kindLabel} (${lineRange}: ${reason})`
  }
  const listed = sorted.slice(0, MAX_LISTED_SKIPPED_SPANS)
    .map(s => s.startLine === s.endLine ? `${s.startLine}` : `${s.startLine}–${s.endLine}`)
    .join(', ')
  const more = sorted.length > MAX_LISTED_SKIPPED_SPANS ? ` and ${sorted.length - MAX_LISTED_SKIPPED_SPANS} more` : ''
  return `Skipped ${sorted.length} ${kindLabel} (lines ${listed}${more}; first at line ${first.startLine}: ${reason})`
}

/**
 * Moves skipped spans from the lines of `before` to the lines they occupy in `after`, once the formatted text replaces
 * the buffer: a long script grows by hundreds of lines, so source lines point at unrelated statements. The backend
 * reports where it placed a statement it kept as written or laid out token by token (`formattedStartLine`); only a span
 * without that (a T-SQL batch kept as written for a parse error, a `-- fmt: off` region) is mapped through the line diff,
 * which is exact for text that comes out unchanged.
 */
export function mapSkippedSpansThroughFormat<T extends SkippedSpan>(before: string, after: string, spans: readonly T[]): T[] {
  const withLines = (span: T, startLine: number, endLine: number): T => {
    const { formattedStartLine: _start, formattedEndLine: _end, ...rest } = span
    return { ...rest, reason: moveParseErrorLocation(span, startLine), startLine, endLine: Math.max(startLine, endLine) } as T
  }
  const unplaced = spans.filter(span => span.formattedStartLine === undefined)
  let mapped: ReturnType<typeof mapSelectionsThroughTextEdits> = []
  if (unplaced.length > 0 && before !== after) {
    const changes = computeMinimalTextEdits(before, after)
    const lines = before.split(/\r\n|\r|\n/)
    const firstColumn = (line: number) => Math.max(0, (lines[line - 1] ?? '').search(/\S/)) + 1
    const lastColumn = (line: number) => Math.max(1, (lines[line - 1] ?? '').trimEnd().length)
    mapped = changes.length === 0 ? [] : mapSelectionsThroughTextEdits(before, after, changes, unplaced.map(span => ({
      selectionStartLineNumber: span.startLine,
      selectionStartColumn: firstColumn(span.startLine),
      positionLineNumber: span.endLine,
      positionColumn: lastColumn(span.endLine)
    })))
  }
  let next = 0
  return spans.map(span => {
    if (span.formattedStartLine !== undefined) return withLines(span, span.formattedStartLine, span.formattedEndLine ?? span.formattedStartLine)
    const moved = mapped[next++]
    return moved ? withLines(span, moved.selectionStartLineNumber, moved.positionLineNumber) : withLines(span, span.startLine, span.endLine)
  })
}

const PARSE_ERROR_LOCATION = /^Line (\d+), column (\d+): /

/**
 * A T-SQL parse error's reason names the line inside its statement where the error is (`Line N, column M: `), on the
 * span's own lines. The statement is kept as written, so N moves with the span; a line outside the span cannot be placed
 * and is dropped rather than left pointing at another statement.
 */
function moveParseErrorLocation(span: SkippedSpan, startLine: number): string {
  const match = PARSE_ERROR_LOCATION.exec(span.reason)
  if (!match || startLine === span.startLine) return span.reason
  const line = Number(match[1])
  const rest = span.reason.slice(match[0].length)
  if (rest.length === 0) return span.reason
  if (line < span.startLine || line > span.endLine) return rest
  return `Line ${line - span.startLine + startLine}, column ${match[2]}: ${rest}`
}

/**
 * A preview result's skipped spans on the lines of the text the preview shows: the formatted output, or the source when
 * the run aborted and the preview falls back to it.
 */
export function skippedSpansOnShownLines<T extends SkippedSpan>(sourceSql: string, shownSql: string, spans: readonly T[], aborted: boolean): T[] {
  if (aborted) {
    return spans.map(span => {
      const { formattedStartLine: _start, formattedEndLine: _end, ...rest } = span
      return rest as T
    })
  }
  const lf = (text: string) => text.replace(/\r\n|\r/g, '\n')
  return mapSkippedSpansThroughFormat(lf(sourceSql), lf(shownSql), spans)
}

/**
 * Go to statement for a document no longer in the editor it was formatted in: query tabs of a group share one editor that
 * swaps models, so the document is activated and revealed at the line, in the pane that holds its model (a Cross-Engine
 * Split tab's BigQuery script is its secondary one).
 */
export function revealFormattedDocumentLine(
  deps: {
    readonly documents: Pick<DocumentService, 'ownsModel' | 'getSecondaryModel' | 'revealLine' | 'revision'>
    readonly editorGroups: Pick<EditorGroupService, 'isPoppedOut'>
    readonly workspace: Pick<WorkspaceService, 'switchTo'>
  },
  docId: string,
  model: editor.ITextModel,
  lineNumber: number
): boolean {
  const { documents, editorGroups, workspace } = deps
  if (!documents.ownsModel(docId, model)) return false
  if (!editorGroups.isPoppedOut(docId)) workspace.switchTo('sql')
  return documents.revealLine(docId, lineNumber, documents.revision(docId), documents.getSecondaryModel(docId) === model ? 'bigquery' : 'sqlserver')
}

/** Where a skipped-span warning's Go to statement lands: a decoration, so it follows edits made after the format. */
interface SkippedSpanMark {
  readonly model: editor.ITextModel
  readonly decorationIds: readonly string[]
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

/**
 * Renderer service coordinating SQL formatting profiles, scoped defaults, hardened `.varia-format.json`
 * folder lookup, Format Document / Selection / Statement at Caret, and Engine Behavior hooks
 * (`formatOnSave`, `formatOnPaste`, `formatOnExecute`, `lintOnlyMode`, `confirmRewriteDiff`).
 */
export class SqlFormattingService extends SnapshotStore<SqlFormattingSnapshot> implements Disposable {
  private disposed = false
  private loading?: Promise<void>
  private formattingPaste = false
  private readonly skippedSpanMarks = new Map<string, SkippedSpanMark>()
  /** Every skipped-span warning key issued, with its document, so closing the tab takes down each of its panes' warnings. */
  private readonly skippedSpanKeys = new Map<string, string | undefined>()
  private readonly modelSerials = new WeakMap<editor.ITextModel, number>()
  /**
   * A warning's model going away retires the warning: a new model of the same script (a Cross-Engine Split tab's BigQuery
   * pane leaving split view and coming back) gets a new key, so its clean format could not close it.
   */
  private readonly skippedSpanModelWatches = new Map<string, { dispose(): void }>()
  private nextModelSerial = 0

  constructor(
    private readonly api: SqlFormattingApi,
    private readonly settings: Pick<SettingsService, 'getSnapshot'>,
    private readonly notifications?: Pick<NotificationService, 'notify'> & Partial<Pick<NotificationService, 'dismissByKey'>>,
    private readonly quickInput?: Pick<QuickInputService, 'pick'>,
    private readonly connectionOf?: (connectionId: string | undefined) => (ConnectionInfo & ConnectionAvailability) | undefined,
    private readonly readOnlyOptionId?: number,
    private readonly onOpenStudio?: () => void,
    /** Shows a document whose model is not in the formatting editor (another tab of its group took the editor) at a line. */
    private readonly revealDocumentLine?: (docId: string, model: editor.ITextModel, lineNumber: number) => void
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
    if (!this.api.formatSql) {
      const message = 'SQL formatting is unavailable.'
      this.notifications?.notify({ severity: 'error', message })
      return { status: 'error', message }
    }
    if (this.disposed || model.isDisposed()) return { status: 'stale', message: 'Editor is no longer available.' }
    if (target && target.getModel() !== model) return { status: 'stale', message: 'Active editor changed.' }
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      const message = 'Cannot format a read-only editor.'
      if (!opts.isAutomatic) {
        this.notifications?.notify({ severity: 'info', message })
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
      this.notifications?.notify({ severity: 'error', message: res.error })
      return { status: 'error', message: res.error }
    }

    const formatted = res.value
    const publishReport = (docVersion: number, report: FormatSqlResult['report'] = formatted.report) => {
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
        entries.set(doc.id, { report, meta })
        while (entries.size > MAX_SCOPED_LAST_REPORTS) {
          const oldestKey = entries.keys().next().value
          if (oldestKey === undefined) break
          entries.delete(oldestKey)
        }
        nextByDocId = Object.fromEntries(entries)
      }
      this.publish({
        ...prev,
        lastReport: report,
        lastReportMeta: meta,
        ...nextByDocId ? { lastReportsByDocId: nextByDocId } : {}
      })
    }
    publishReport(model.getAlternativeVersionId())

    // Hard abort invariant: NEVER mutate editor buffer when verification aborts!
    if (formatted.aborted) {
      const message = `SQL formatting aborted (source preserved): ${formatted.abortReason ?? 'Verification failed.'}`
      this.notifications?.notify({ severity: 'error', message })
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
    // A whole-document format with nothing skipped retires the last warning; a selection may not cover its statement.
    if (fallbackSpans.length === 0 && !opts.range) this.clearSkippedSpanWarning(this.skippedSpanKey(model, doc))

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
          ? `Format lint (${resolved.name}): ${describeSkippedFallbackSpans(fallbackSpans)}.`
          : `Format lint (${resolved.name}): no formatting issues found.`
      this.notifications?.notify({
        severity: fallbackSpans.length > 0 && !wouldChange ? 'warning' : 'info',
        message: msg,
        ...fallbackSpans.length > 0 ? this.skippedSpanToastParts(target, model, doc, fallbackSpans) : {}
      })
      return { status: 'lint', message: msg, report: formatted.report }
    }

    if (!textChanged && !eolNeedsChange) {
      const msg = fallbackSpans.length > 0
        ? `${describeSkippedFallbackSpans(fallbackSpans)} — source left unchanged.`
        : `Already formatted (${resolved.name}).`
      if (!opts.silentNoChange) {
        if (fallbackSpans.length > 0) {
          this.notifications?.notify({
            severity: 'warning',
            message: msg,
            ...this.skippedSpanToastParts(target, model, doc, fallbackSpans)
          })
        } else {
          this.notifications?.notify({ severity: 'info', message: msg })
        }
      }
      return { status: 'unchanged', message: msg, report: formatted.report }
    }

    // Defense-in-depth: never apply unconfirmed Rewrite-class edits on automatic triggers.
    if (opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      const message = 'Skipped automatic SQL formatting: unconfirmed Rewrite changes require manual Format Document.'
      this.notifications?.notify({ severity: 'warning', message })
      return { status: 'cancelled', message, report: formatted.report }
    }

    // Confirm Rewrite diff before applying when Rewrite tokens fired and confirmRewriteDiff is enabled.
    if (!opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      if (!opts.confirmRewrite && !this.quickInput) {
        // Fail closed when confirmation UI is unavailable.
        const message = 'SQL formatting cancelled: Rewrite confirmation UI is unavailable.'
        this.notifications?.notify({ severity: 'warning', message })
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
    // The spans name source lines; from here on the buffer holds the formatted text.
    const appliedReport = formatted.report.skippedSpans.length > 0
      ? {
          ...formatted.report,
          skippedSpans: mapSkippedSpansThroughFormat(sql.replace(/\r\n|\r|\n/g, targetEolSequence), formattedNormalized, formatted.report.skippedSpans)
        }
      : formatted.report
    const appliedFallbackSpans = appliedReport.skippedSpans.filter(s => s.kind !== 'fmtOff' && s.kind !== 'fmtSkip')
    if (!model.isDisposed()) {
      publishReport(model.getAlternativeVersionId(), appliedReport)
    }
    const appliedMsg = appliedFallbackSpans.length > 0
      ? `Formatted SQL (${describeSkippedFallbackSpans(appliedFallbackSpans)}).`
      : `Applied "${resolved.name}" to the active editor.`
    if (!opts.silentNoChange && appliedFallbackSpans.length > 0) {
      this.notifications?.notify({
        severity: 'warning',
        message: appliedMsg,
        ...this.skippedSpanToastParts(target, model, doc, appliedFallbackSpans)
      })
    }
    return { status: 'applied', message: appliedMsg, report: appliedReport }
  }

  /**
   * One warning per script: a Cross-Engine Split tab holds a SQL Server and a BigQuery model under one document, so the key
   * names the model too, and a clean format of one pane leaves the other pane's warning and mark alone.
   */
  private skippedSpanKey(model: editor.ITextModel, doc: QueryDocument | undefined): string {
    let serial = this.modelSerials.get(model)
    if (serial === undefined) {
      serial = ++this.nextModelSerial
      this.modelSerials.set(model, serial)
    }
    return `sql-formatting.skipped:${doc?.id ?? 'editor'}:${serial}`
  }

  /** Takes down a script's skipped-span warning and the mark its Go to statement uses. */
  private clearSkippedSpanWarning(key: string): void {
    this.skippedSpanKeys.delete(key)
    this.skippedSpanModelWatches.get(key)?.dispose()
    this.skippedSpanModelWatches.delete(key)
    this.releaseSkippedSpanMark(key)
    this.notifications?.dismissByKey?.(key, { silent: true })
  }

  private releaseSkippedSpanMark(key: string): void {
    const mark = this.skippedSpanMarks.get(key)
    if (!mark) return
    this.skippedSpanMarks.delete(key)
    if (!mark.model.isDisposed() && typeof mark.model.deltaDecorations === 'function') mark.model.deltaDecorations([...mark.decorationIds], [])
  }

  /**
   * The skipped-span warning's key and actions: one warning per script (a new format replaces the last one rather than
   * stacking), Go to statement for the first span, tracked by a decoration so it still lands on the statement after
   * edits, and Open Formatter Studio.
   */
  private skippedSpanToastParts(
    target: editor.IStandaloneCodeEditor | undefined,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    spans: readonly SkippedSpan[]
  ): Pick<ToastInput, 'key' | 'actions' | 'onDismiss'> {
    const key = this.skippedSpanKey(model, doc)
    this.skippedSpanKeys.set(key, doc?.id)
    if (!this.skippedSpanModelWatches.has(key) && typeof model.onWillDispose === 'function') {
      this.skippedSpanModelWatches.set(key, model.onWillDispose(() => this.clearSkippedSpanWarning(key)))
    }
    this.releaseSkippedSpanMark(key)
    const firstLine = Math.min(Math.max(1, spans.reduce((min, s) => Math.min(min, s.startLine), Number.POSITIVE_INFINITY)), model.getLineCount())
    const actions: ToastAction[] = []
    let mark: SkippedSpanMark | undefined
    if (target && Number.isFinite(firstLine)) {
      const decorationIds = typeof model.deltaDecorations === 'function'
        ? model.deltaDecorations([], [{
            range: { startLineNumber: firstLine, startColumn: 1, endLineNumber: firstLine, endColumn: 1 },
            options: { stickiness: 1 } // NeverGrowsWhenTypingAtEdges
          }])
        : []
      const placed: SkippedSpanMark = { model, decorationIds }
      mark = placed
      this.skippedSpanMarks.set(key, placed)
      actions.push({
        label: 'Go to statement',
        run: () => {
          if (model.isDisposed()) return
          const tracked = placed.decorationIds[0] !== undefined ? model.getDecorationRange?.(placed.decorationIds[0]) : null
          const lineNumber = Math.min(Math.max(1, tracked?.startLineNumber ?? firstLine), model.getLineCount())
          // Query tabs of a group share one editor that swaps models: the formatted document may no longer be in it.
          if (target.getModel() !== model) {
            if (doc?.id) this.revealDocumentLine?.(doc.id, model, lineNumber)
            return
          }
          target.setPosition({ lineNumber, column: 1 })
          target.revealLineInCenter(lineNumber)
          target.focus()
        }
      })
    }
    if (this.onOpenStudio) actions.push({ label: 'Open Formatter Studio', run: () => this.onOpenStudio!() })
    return {
      key,
      // Running an action dismisses the toast first, so Go to statement still needs the mark: release it afterwards.
      onDismiss: () => queueMicrotask(() => { if (mark && this.skippedSpanMarks.get(key) === mark) this.releaseSkippedSpanMark(key) }),
      ...actions.length > 0 ? { actions } : {}
    }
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
      this.notifications?.notify({ severity: 'info', message: 'Cannot format a read-only editor.' })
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
      this.notifications?.notify({ severity: 'warning', message })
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
    const outcome = await this.runFormat(mountedTarget, model, doc, {
      sourceLabel: 'varia.formatOnSave',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true,
      onPriorSelections: selections => { priorSelections = selections }
    }).catch(() => ({ status: 'unchanged' as const, message: '' }))
    if (outcome.status !== 'applied' || model.isDisposed()) return undefined
    const appliedVersion = model.getVersionId()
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
      }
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
    for (const [key, keyDocId] of [...this.skippedSpanKeys]) if (keyDocId === docId) this.clearSkippedSpanWarning(key)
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
    for (const key of [...this.skippedSpanMarks.keys()]) this.releaseSkippedSpanMark(key)
    for (const watch of this.skippedSpanModelWatches.values()) watch.dispose()
    this.skippedSpanModelWatches.clear()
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
