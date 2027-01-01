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
 * The merge group of formatter failure toasts: a repeat counts up only among them, so a failure the formatter takes down by
 * id is always its own, never another source's notice with the same sentence (a Set Default error while the backend is down).
 */
const FORMAT_FAILURE_GROUP = 'sql-formatting.failure'

/** Which run raised an editor's notice that names skipped lines: one over the whole script, or one over a range. */
type LineNoticeScope = 'document' | 'range'
/** An editor's notice that names lines: what it says and where Go to statement lands, enough to raise it again. */
interface LineNotice {
  readonly severity: ToastInput['severity']
  readonly message: string
  /** The first skipped statement's line when the notice was raised (or put back); its mark then follows later edits. */
  readonly firstLine: number
  /** The last skipped statement's last line then, so a clean range run can tell it covered every statement named. */
  readonly lastLine: number
  readonly target?: editor.IStandaloneCodeEditor
  readonly docId?: string
}
/** An editor's notice that names lines at one moment, with the lines its mark had followed the statements to by then. */
interface CapturedLineNotice {
  readonly notice: LineNotice
  readonly firstLine: number
  readonly lastLine: number
}
/** An editor's notices that name lines at one moment, so an undone format can put them back as they were. */
type LineNoticeState = Readonly<Record<LineNoticeScope, CapturedLineNotice | undefined>>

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
  /** Where each notice that names lines sends Go to statement, by the notice's key. */
  private readonly skippedSpanMarks = new Map<string, SkippedSpanMark>()
  /**
   * Each model with notices that name lines on screen or a latest failure, by its notice key: its query, so closing the tab
   * takes down each of its panes' notices and releases their failures, and the watch that does so when the model goes away
   * (a Cross-Engine Split tab's BigQuery pane leaving split view and coming back gets a new model, and so a new key, whose
   * clean format could not close them).
   */
  private readonly noticeModels = new Map<string, { readonly model: editor.ITextModel; docId: string | undefined; readonly watch?: { dispose(): void } }>()
  /** Each editor's latest formatter failure toast, by id: unkeyed, so the same failure from several editors counts up on one. */
  private readonly failures = new WeakMap<editor.ITextModel, number>()
  /**
   * The editors (by notice key) whose latest failure each failure toast is; it goes when none of them still has it. It is
   * never pruned by age: a toast can outlive any number of newer failures while another editor still has it. Each editor is
   * an owner of one entry at most and leaves it on its next failure, its next completed whole-script run, or when its model
   * or query goes, and an entry goes with its last owner (a dismissed toast's too), so there is never more than one per editor.
   */
  private readonly failureOwners = new Map<number, Set<string>>()

  constructor(
    private readonly api: SqlFormattingApi,
    private readonly settings: Pick<SettingsService, 'getSnapshot'>,
    private readonly notifications?: Pick<NotificationService, 'notify'> & Partial<Pick<NotificationService, 'dismissByKey' | 'dismiss'>>,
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

  /**
   * A notice about an editor's skipped statements names their lines, which move as the script is formatted or edited, so
   * it is that editor model's own (keyed per model, so a Cross-Engine Split tab's SQL Server and BigQuery panes each keep
   * theirs) and the next whole-document run the formatter completes replaces or removes it; a refusal or a failure leaves
   * it. A range run (Format Selection, Format Statement at Caret) hears only about its own range, so its notice has a key
   * of its own beside the whole-document one, which it never removes or rewrites; the next whole-document run takes both,
   * and a clean range run over every statement the range notice names takes that one. Every other formatter notice
   * (unavailable, a backend error, read-only) stays unkeyed, so the same one from several editors counts up on one toast;
   * an editor's failures are still one at a time (`notifyFailure`).
   */
  private formatNoticeKey(model: editor.ITextModel, scope: LineNoticeScope, docId?: string): string {
    let key = this.noticeKeys.get(model)
    if (key === undefined) this.noticeKeys.set(model, key = `sql-formatting.skipped:${docId ?? 'editor'}:${++this.noticeCount}`)
    return scope === 'document' ? key : `${key}:range`
  }

  /**
   * Shows the editor's notice that names lines. A range run shows its own only when it was asked for, not on paste or
   * execute. An automatic (silent) whole-document run raises no new notice: it only refreshes one still on screen, and
   * its notice takes a range run's place. It leaves one that already reads the same (severity and sentence) as it is, so
   * an identical outcome is not read out again; any other sentence, such as a save that formatted the script where the
   * notice said the source was left unchanged, replaces it. A run on a model no longer in its editor (Save All of a tab
   * whose group shows another) keeps the editor of the notice it replaces, so Go to statement can still show the query.
   */
  private showLineNotice(
    target: editor.IStandaloneCodeEditor | undefined,
    model: editor.ITextModel,
    doc: QueryDocument | undefined,
    spans: readonly SkippedSpan[],
    input: Pick<ToastInput, 'severity' | 'message'>,
    wholeDocument: boolean,
    silent = false
  ): void {
    const firstLine = spans.reduce((min, s) => Math.min(min, s.startLine), Number.POSITIVE_INFINITY)
    const lastLine = spans.reduce((max, s) => Math.max(max, s.endLine, s.startLine), firstLine)
    const shown = this.lineNotices.document.get(model)
    const editorOf = target ?? shown?.target ?? this.lineNotices.range.get(model)?.target
    const docId = doc?.id ?? shown?.docId ?? this.lineNotices.range.get(model)?.docId
    const notice: LineNotice = { severity: input.severity, message: input.message, firstLine, lastLine, ...editorOf ? { target: editorOf } : {}, ...docId ? { docId } : {} }
    if (!wholeDocument) {
      if (silent) return
      this.raiseLineNotice(model, 'range', notice)
      return
    }
    if (silent && shown === undefined && !this.lineNotices.range.has(model)) return
    this.dismissLineNotice(model, 'range')
    if (silent && shown?.severity === notice.severity && shown.message === notice.message) return
    this.raiseLineNotice(model, 'document', notice)
  }

  /**
   * Raises (or raises again) an editor's notice that names lines, replacing the one with its key: Go to statement for the
   * first skipped statement, tracked by a decoration over the statements it names so it still lands on the statement
   * after edits, and Open Formatter Studio.
   */
  private raiseLineNotice(model: editor.ITextModel, scope: LineNoticeScope, notice: LineNotice): void {
    const key = this.formatNoticeKey(model, scope, notice.docId)
    this.watchNoticeModel(model, notice.docId)
    this.releaseSkippedSpanMark(key)
    const { target, docId } = notice
    const lineCount = model.getLineCount()
    const firstLine = Math.min(Math.max(1, notice.firstLine), lineCount)
    const lastLine = Math.min(Math.max(firstLine, notice.lastLine), lineCount)
    const actions: ToastAction[] = []
    const decorationIds = typeof model.deltaDecorations === 'function'
      ? model.deltaDecorations([], [{
          range: { startLineNumber: firstLine, startColumn: 1, endLineNumber: lastLine, endColumn: model.getLineMaxColumn?.(lastLine) ?? 1 },
          options: { stickiness: 1 } // NeverGrowsWhenTypingAtEdges
        }])
      : []
    const mark: SkippedSpanMark = { model, decorationIds }
    this.skippedSpanMarks.set(key, mark)
    // A run on a model not in an editor (Save All) shows the query through its document, as a swapped-out one does.
    if (target || (docId && this.revealDocumentLine)) {
      actions.push({
        label: 'Go to statement',
        run: () => {
          if (model.isDisposed()) return
          const tracked = mark.decorationIds[0] !== undefined ? model.getDecorationRange?.(mark.decorationIds[0]) : null
          const lineNumber = Math.min(Math.max(1, tracked?.startLineNumber ?? firstLine), model.getLineCount())
          // Query tabs of a group share one editor that swaps models: the formatted document may no longer be in it.
          if (!target || target.getModel() !== model) {
            if (docId) this.revealDocumentLine?.(docId, model, lineNumber)
            return
          }
          target.setPosition({ lineNumber, column: 1 })
          target.revealLineInCenter(lineNumber)
          target.focus()
        }
      })
    }
    if (this.onOpenStudio) actions.push({ label: 'Open Formatter Studio', run: () => this.onOpenStudio!() })
    this.lineNotices[scope].set(model, notice)
    this.notifications?.notify({
      severity: notice.severity,
      message: notice.message,
      key,
      ...actions.length > 0 ? { actions } : {},
      onDismiss: () => {
        if (this.lineNotices[scope].get(model) === notice) this.lineNotices[scope].delete(model)
        // Running an action dismisses the toast first, so Go to statement still needs the mark: release it afterwards.
        queueMicrotask(() => {
          if (this.skippedSpanMarks.get(key) === mark) this.releaseSkippedSpanMark(key)
          if (!this.hasNotices(model)) this.unwatchNoticeModel(model)
        })
      }
    })
  }

  /** A model's notices that name lines, and its latest failure, go when the model does or its query closes (`clearDocumentReport`). */
  private watchNoticeModel(model: editor.ITextModel, docId: string | undefined): void {
    const key = this.formatNoticeKey(model, 'document', docId)
    const entry = this.noticeModels.get(key)
    if (entry) {
      if (docId !== undefined) entry.docId = docId
      return
    }
    const watch = typeof model.onWillDispose === 'function' ? model.onWillDispose(() => this.retireLineNotices(key)) : undefined
    this.noticeModels.set(key, { model, docId, ...watch ? { watch } : {} })
  }

  /** Whether the model still has a notice that names lines or a latest failure, and so still needs its watch. */
  private hasNotices(model: editor.ITextModel): boolean {
    return this.lineNotices.document.has(model) || this.lineNotices.range.has(model) || this.failures.has(model)
  }

  private unwatchNoticeModel(model: editor.ITextModel): void {
    const key = this.noticeKeys.get(model)
    const entry = key === undefined ? undefined : this.noticeModels.get(key)
    if (!entry || entry.model !== model) return
    this.noticeModels.delete(key!)
    entry.watch?.dispose()
  }

  /**
   * Takes down both of a model's notices that name lines and their marks, and releases its latest failure (so a failure it
   * shared with other editors goes once their next runs complete): the model is going away or its query closed.
   */
  private retireLineNotices(key: string): void {
    const entry = this.noticeModels.get(key)
    if (!entry) return
    this.dismissLineNotice(entry.model, 'document')
    this.dismissLineNotice(entry.model, 'range')
    this.releaseFailure(entry.model)
    this.unwatchNoticeModel(entry.model)
  }

  private releaseSkippedSpanMark(key: string): void {
    const mark = this.skippedSpanMarks.get(key)
    if (!mark) return
    this.skippedSpanMarks.delete(key)
    if (!mark.model.isDisposed() && typeof mark.model.deltaDecorations === 'function') mark.model.deltaDecorations([...mark.decorationIds], [])
  }

  /**
   * The editor's notices that name lines, each with where its mark has followed the statements it names: edits since it
   * was raised (lines typed above them) move them off the lines the notice first named.
   */
  private lineNoticeState(model: editor.ITextModel): LineNoticeState {
    const capture = (scope: LineNoticeScope): CapturedLineNotice | undefined => {
      const notice = this.lineNotices[scope].get(model)
      if (!notice) return undefined
      const mark = this.skippedSpanMarks.get(this.formatNoticeKey(model, scope))
      const tracked = mark?.decorationIds[0] !== undefined ? model.getDecorationRange?.(mark.decorationIds[0]) : null
      return { notice, firstLine: tracked?.startLineNumber ?? notice.firstLine, lastLine: tracked?.endLineNumber ?? notice.lastLine }
    }
    return { document: capture('document'), range: capture('range') }
  }

  /**
   * Puts the editor's notices that name lines back as they were `before` a format whose report changed them (to `after`),
   * when that format is undone (a save prompt cancelled after format on save): its line numbers describe a layout the
   * editor no longer has. A notice dismissed or cleared since stays gone. The text is back as it was just before the
   * format, so a restored notice's mark goes on the lines its old mark had followed the statements to by then.
   */
  private restoreLineNotices(model: editor.ITextModel, before: LineNoticeState, after: LineNoticeState): void {
    for (const scope of ['document', 'range'] as const) {
      const prior = before[scope]
      const current = this.lineNotices[scope].get(model)
      if (current !== after[scope]?.notice || current === prior?.notice) continue
      if (prior === undefined) this.dismissLineNotice(model, scope)
      else this.raiseLineNotice(model, scope, { ...prior.notice, firstLine: prior.firstLine, lastLine: prior.lastLine })
    }
  }

  private dismissLineNotice(model: editor.ITextModel, scope: LineNoticeScope): void {
    if (!this.lineNotices[scope].delete(model)) return
    const key = this.formatNoticeKey(model, scope)
    this.releaseSkippedSpanMark(key)
    this.notifications?.dismissByKey?.(key, { silent: true })
    if (!this.hasNotices(model)) this.unwatchNoticeModel(model)
  }

  /**
   * Takes the editor's notices that name lines away when a whole-document run names none. A range run never takes the
   * whole-document one, and takes its own range notice only when it covered every statement that notice names (`coversRangeNotice`).
   */
  private clearLineNotices(model: editor.ITextModel, wholeDocument: boolean, coversRangeNotice = false): void {
    if (wholeDocument) this.dismissLineNotice(model, 'document')
    if (wholeDocument || coversRangeNotice) this.dismissLineNotice(model, 'range')
  }

  /**
   * Whether a range run over `range` covers every statement the editor's range notice names, where its mark has followed
   * them since. Read before the run edits the text, while `range` and the mark are on the same lines.
   */
  private rangeNoticeWithin(model: editor.ITextModel, range: IRange): boolean {
    const notice = this.lineNotices.range.get(model)
    if (!notice) return false
    const mark = this.skippedSpanMarks.get(this.formatNoticeKey(model, 'range'))
    const tracked = mark?.decorationIds[0] !== undefined ? model.getDecorationRange?.(mark.decorationIds[0]) : null
    const start = tracked?.startLineNumber ?? notice.firstLine
    const end = tracked?.endLineNumber ?? notice.lastLine
    return range.startLineNumber <= start && range.endLineNumber >= end
  }

  /**
   * Any other formatter outcome, whose repeats count up on one toast. Only a run the formatter completed learned which
   * statements are skipped, so only such a run's outcome replaces the editor's notices that name lines, and only when it
   * was a whole-document run that was asked for (`replacesLineNotices`); a clean range run's outcome takes the range
   * notice it covered. A refusal (read-only) or a failure learned nothing and leaves them as they are.
   */
  private notifyFormat(model: editor.ITextModel, input: ToastInput, replacesLineNotices: boolean, coversRangeNotice = false): void {
    this.clearLineNotices(model, replacesLineNotices, coversRangeNotice)
    this.notifications?.notify(input)
  }

  /**
   * A formatter failure (unavailable, a backend error, an aborted run). It never leaves by itself, and the editor's next
   * run makes it obsolete, so it takes the place of that editor's previous failure: a script whose abort reason names a
   * different size each run keeps one. It stays unkeyed, so the same failure from several editors counts up on one toast,
   * which goes once none of them still has it as its latest; its group keeps other sources' notices out of that toast.
   * The run learned nothing about skipped statements and left the text as it was, so the editor's warnings stay.
   */
  private notifyFailure(model: editor.ITextModel, input: ToastInput, docId?: string): void {
    const id = this.notifications?.notify({ ...input, group: FORMAT_FAILURE_GROUP })
    if (typeof id !== 'number' || id <= 0) return
    this.releaseFailure(model, id)
    let owners = this.failureOwners.get(id)
    if (!owners) this.failureOwners.set(id, owners = new Set())
    owners.add(this.formatNoticeKey(model, 'document', docId))
    this.failures.set(model, id)
    this.watchNoticeModel(model, docId)
  }

  /** Takes down the editor's latest failure (unless it is `keep`), once no other editor still has it as its latest. */
  private releaseFailure(model: editor.ITextModel, keep?: number): void {
    const id = this.failures.get(model)
    if (id === undefined || id === keep) return
    this.failures.delete(model)
    if (keep === undefined && !this.hasNotices(model)) this.unwatchNoticeModel(model)
    const owners = this.failureOwners.get(id)
    owners?.delete(this.formatNoticeKey(model, 'document'))
    if (owners && owners.size > 0) return
    this.failureOwners.delete(id)
    this.notifications?.dismiss?.(id)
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
      /** Called once the run is about to edit the text, after its last wait: nothing else can change the editor before the edit. */
      readonly onApplying?: () => void
    }
  ): Promise<FormatDocumentOutcome> {
    // Only a whole-document run hears about every skipped statement, so only it may take an editor's line notices away.
    const wholeDocument = opts.range === undefined
    const replacesLineNotices = wholeDocument && !opts.isAutomatic
    if (!this.api.formatSql) {
      const message = 'SQL formatting is unavailable.'
      this.notifyFailure(model, { severity: 'error', message }, doc?.id)
      return { status: 'error', message }
    }
    if (this.disposed || model.isDisposed()) return { status: 'stale', message: 'Editor is no longer available.' }
    if (target && target.getModel() !== model) return { status: 'stale', message: 'Active editor changed.' }
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      const message = 'Cannot format a read-only editor.'
      // A refusal learned nothing about skipped statements and leaves the text as the editor's warnings describe it.
      if (!opts.isAutomatic) {
        this.notifyFormat(model, { severity: 'info', message }, false)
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
      this.notifyFailure(model, { severity: 'error', message: res.error }, doc?.id)
      return { status: 'error', message: res.error }
    }
    // The text is still what the range names (the run would be stale otherwise), and edits come only after this.
    const coversRangeNotice = opts.range !== undefined && this.rangeNoticeWithin(model, opts.range)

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
      this.notifyFailure(model, { severity: 'error', message }, doc?.id)
      return { status: 'aborted', message, report: formatted.report }
    }
    // A whole-document run the formatter completed makes the editor's last failure obsolete, as it does its warnings.
    if (wholeDocument) this.releaseFailure(model)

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
        this.showLineNotice(target, model, doc, fallbackSpans, { severity: wouldChange ? 'info' : 'warning', message: msg }, wholeDocument)
      } else {
        this.notifyFormat(model, { severity: 'info', message: msg }, replacesLineNotices, coversRangeNotice)
      }
      return { status: 'lint', message: msg, report: formatted.report }
    }

    if (!textChanged && !eolNeedsChange) {
      const partial = opts.sourceLabel === 'varia.formatSelection' && formatted.report.conflicts.some(c => c.rule === 'partialStatementRange')
      const msg = fallbackSpans.length > 0
        ? `${skipped} — source left unchanged.`
        : partial ? 'Select one or more complete statements, or use Format Statement at Caret.'
          : `Already formatted (${resolved.name}).`
      if (fallbackSpans.length > 0) {
        this.showLineNotice(target, model, doc, fallbackSpans, { severity: 'warning', message: msg }, wholeDocument, opts.silentNoChange)
      } else if (!opts.silentNoChange) {
        this.notifyFormat(model, { severity: 'info', message: msg }, replacesLineNotices, coversRangeNotice)
      } else {
        // A silent whole-document run (format on save) raises nothing, but an earlier warning about skipped lines no longer holds.
        this.clearLineNotices(model, wholeDocument, coversRangeNotice)
      }
      return { status: 'unchanged', message: msg, report: formatted.report }
    }

    // A completed run that leaves the text as it found it (the Rewrite safeguard, a Rewrite prompt cancelled or unavailable):
    // its report still says which statements are skipped, and where, so the editor's warning follows it (taken away when
    // nothing is skipped) without raising a new one. Edits made while a prompt was open moved the lines again, so a
    // warning that still has statements to name stays as it is.
    const followUnchangedReport = (): void => {
      if (model.isDisposed()) return
      if (fallbackSpans.length === 0) this.clearLineNotices(model, wholeDocument, coversRangeNotice)
      else if (!isStale()) this.showLineNotice(target, model, doc, fallbackSpans, { severity: 'warning', message: `${skipped} — source left unchanged.` }, wholeDocument, true)
    }

    // Defense-in-depth: never apply unconfirmed Rewrite-class edits on automatic triggers.
    if (opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      const message = 'Skipped automatic SQL formatting: unconfirmed Rewrite changes require manual Format Document.'
      followUnchangedReport()
      this.notifications?.notify({ severity: 'warning', message })
      return { status: 'cancelled', message, report: formatted.report }
    }

    // Confirm Rewrite diff before applying when Rewrite tokens fired and confirmRewriteDiff is enabled.
    if (!opts.isAutomatic && effectiveBehavior.confirmRewriteDiff && formatted.report.changedTokensByClass.rewrite > 0) {
      if (!opts.confirmRewrite && !this.quickInput) {
        // Fail closed when confirmation UI is unavailable.
        const message = 'SQL formatting canceled: Rewrite confirmation UI is unavailable.'
        followUnchangedReport()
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
      const cancelRewrite = (): FormatDocumentOutcome => {
        followUnchangedReport()
        return { status: 'cancelled', message: 'SQL formatting canceled (source left unchanged).', report: formatted.report }
      }
      if (opts.confirmRewrite) {
        const confirmed = await opts.confirmRewrite({
          profileName: resolved.name,
          rewriteCount,
          selectedHunks,
          otherFormattingChanges,
          hasAttributedRewrite
        })
        if (!confirmed) return cancelRewrite()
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
        if (!choice || choice.id !== 'apply') return cancelRewrite()
      }
    }

    // Stale-edit & read-only guard right before mutation (C1 / H3).
    if (isStale()) return { status: 'stale', message: 'Formatting skipped because the buffer changed.' }
    if (isReadOnlyEditor(target, this.readOnlyOptionId)) {
      return { status: 'cancelled', message: 'Cannot format a read-only editor.' }
    }
    opts.onApplying?.()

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
    if (appliedFallbackSpans.length > 0) {
      this.showLineNotice(target, model, doc, appliedFallbackSpans, { severity: 'warning', message: appliedMsg }, wholeDocument, opts.silentNoChange)
    } else {
      // A whole-document run that skipped nothing: an earlier warning names lines that have moved or statements now fixed.
      // So does a range run's own warning when a clean range run went over every statement it named.
      this.clearLineNotices(model, wholeDocument, coversRangeNotice)
    }
    return { status: 'applied', message: appliedMsg, report: appliedReport }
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
    // The warnings as they stand when the format applies, not when the save asked for it: one dismissed (or cleared with
    // Clear all) while the formatter was running is gone, and undoing the format must not bring it back.
    const prior: { notices?: LineNoticeState } = {}
    const outcome = await this.runFormat(mountedTarget, model, doc, {
      sourceLabel: 'varia.formatOnSave',
      silentNoChange: true,
      skipLintOnly: true,
      isAutomatic: true,
      onPriorSelections: selections => { priorSelections = selections },
      onApplying: () => { prior.notices = this.lineNoticeState(model) }
    }).catch(() => ({ status: 'unchanged' as const, message: '' }))
    if (outcome.status !== 'applied' || model.isDisposed()) return undefined
    const appliedVersion = model.getVersionId()
    const appliedNotices = this.lineNoticeState(model)
    // Every applied run calls onApplying; without it the rollback still undoes the text and leaves the warnings as they are.
    const priorNotices = prior.notices ?? appliedNotices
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
    for (const [key, entry] of [...this.noticeModels]) if (entry.docId === docId) this.retireLineNotices(key)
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
    for (const entry of this.noticeModels.values()) entry.watch?.dispose()
    this.noticeModels.clear()
    this.failureOwners.clear()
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
