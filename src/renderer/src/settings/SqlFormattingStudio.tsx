import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  allProfilesWithBuiltIns,
  buildDetectedFromSourceProfile,
  BUILT_IN_FORMAT_PROFILES,
  CURRENT_FORMAT_SCHEMA_VERSION,
  defaultScopedDefaults,
  detectStyleFromSql,
  diffProfileAgainstBase,
  evaluateRuleEnablement,
  FORMAT_RULE_UI_BY_KEY,
  FORMAT_RULES,
  FORMAT_SECTION_META,
  formatSections,
  isBuiltInProfileId,
  isDialectSplit,
  isRuleModifiedFromBase,
  isSafeRecordKey,
  resetRuleAgainstBase,
  resolveProfile,
  resolveScopedProfile,
  stripNoOpOverrides,
  STYLE_CLASS_BADGES,
  styleClasses,
  toggleRuleDialectSplit,
  validateProfileInheritance,
  type DialectValue,
  type FolderFormatResolution,
  formatProfileLimits,
  type FormatRuleMetadata,
  type SplitValueCache,
  type SqlFormatDialect,
  type SqlFormatProfile,
  type SqlFormatProfilesState,
  type SqlFormatRuleKey,
  type SqlTrustedFolderEntry,
  type StyleClass
} from '../../../shared/formatting'
import { sqlFormatBehaviorFromSettings } from '../../../shared/settings/sql-formatting'
import type { ThemeState } from '../../../shared/theme/types'
import { isElement } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import StateChipPopover from '../kit/StateChipPopover'
import Switch from '../kit/Switch'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import {
  applyTextOp,
  computeMinimalTextEdits,
  mapSelectionsThroughTextEdits,
  minimalEditsToTextEdits
} from '../editor/text-ops'
import { googleSqlLanguageId } from '../languages/googlesql'
import { isLiveConnection } from '../services/connection-availability'
import { describeSkippedFallbackSpans, isReadOnlyEditor, type RewriteConfirmationRequest } from '../services/sql-formatting'
import { trapFocus } from '../trap-focus'
import type { OptionsDraft } from './options-form'
import { focusBesideReset } from './reset-focus'
import SqlFormattingPreview, { type LastRunFormattingReport, type PreviewDetectSource } from './SqlFormattingPreview'

export interface SqlFormattingStudioProps {
  readonly draft: OptionsDraft
  readonly theme?: ThemeState['active']
  /** Shows a rule's description while the pointer or the focus is on it; the result takes it away again. */
  readonly onDescribeRule?: (key: SqlFormatRuleKey, by: 'pointer' | 'focus') => () => void
}

type StudioTier = 'essentials' | 'all'
type DialectFilter = 'all' | SqlFormatDialect
type ClassFilter = 'all' | StyleClass

function slugifyProfileId(name: string, existingIds: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-profile'
  let candidate = base
  let suffix = 2
  while (existingIds.has(candidate) || isBuiltInProfileId(candidate)) {
    candidate = `${base.slice(0, 56)}-${suffix++}`
  }
  return candidate
}

/** The first of `suffix(1)`, `suffix(2)`… after `base` that no profile in `taken` is called, cut to the longest name a profile may have. */
function uniqueProfileName(base: string, taken: readonly SqlFormatProfile[], suffix: (count: number) => string = count => count > 1 ? ` (${count})` : ''): string {
  const names = new Set(taken.map(profile => profile.name.toLowerCase()))
  for (let count = 1; ; count++) {
    const end = suffix(count), name = base.trim().slice(0, formatProfileLimits.maxProfileNameLength - end.length).trimEnd() + end
    if (!names.has(name.toLowerCase())) return name
  }
}

// Options unmounts the page on navigation. A returning Studio must load after that API's last pending save.
const profileWriteTails = new WeakMap<object, Promise<void>>()

const commaContextKeys = ['select', 'inList', 'ddl', 'fnArgs', 'values', 'set', 'procParams', 'struct', 'options', 'except'] as const
const commaContextLabels: Record<typeof commaContextKeys[number], string> = {
  select: 'SELECT', inList: 'IN List', ddl: 'DDL', fnArgs: 'Function Arguments', values: 'VALUES', set: 'SET',
  procParams: 'Procedure Parameters', struct: 'STRUCT', options: 'OPTIONS', except: 'EXCEPT'
}
const identifierTargets = { tables: 'Tables', columns: 'Columns', schemas: 'Schemas' } as const
const commaOverrideChoices = [
  { value: 'inherit', label: 'Inherit' },
  { value: 'preserve', label: 'Preserve' },
  { value: 'trailing', label: 'Trailing' },
  { value: 'leading', label: 'Leading' }
] as const

interface StudioRuleRowProps {
  readonly meta: FormatRuleMetadata
  readonly profileId: string
  readonly profileExtends: string | undefined
  readonly isBuiltIn: boolean
  readonly rawValue: unknown
  readonly split: boolean
  readonly enabled: boolean
  readonly disabledReason: string | undefined
  readonly scopePill: string | undefined
  readonly tsqlEnabled: boolean
  readonly bqEnabled: boolean
  readonly modified: boolean
  /** `notice` says when the saved value is not the one typed. */
  readonly onRuleChange: (key: SqlFormatRuleKey, next: unknown, notice?: string, field?: string) => void
  readonly onNotice: (message: string, keyword?: boolean) => void
  readonly onToggleSplit: (key: SqlFormatRuleKey) => void
  readonly onResetRule: (key: SqlFormatRuleKey, button: HTMLElement) => void
  readonly onHoverEnter: (key: SqlFormatRuleKey) => void
  readonly onHoverLeave: (key: SqlFormatRuleKey) => void
  readonly onFocusEnter: (key: SqlFormatRuleKey) => void
  readonly onFocusLeave: (key: SqlFormatRuleKey) => void
}

const StudioRuleRow = memo(function StudioRuleRow({
  meta,
  profileId,
  profileExtends,
  isBuiltIn,
  rawValue,
  split,
  enabled,
  disabledReason,
  scopePill,
  tsqlEnabled,
  bqEnabled,
  modified,
  onRuleChange,
  onNotice,
  onToggleSplit,
  onResetRule,
  onHoverEnter,
  onHoverLeave,
  onFocusEnter,
  onFocusLeave
}: StudioRuleRowProps) {
  const [intDrafts, setIntDrafts] = useState<Record<string, string>>({})
  const [kwDraft, setKwDraft] = useState<string | null>(null)

  useEffect(() => {
    setIntDrafts({})
    setKwDraft(null)
  }, [profileId])

  const ui = FORMAT_RULE_UI_BY_KEY[meta.key]
  const classBadge = STYLE_CLASS_BADGES[meta.changeClass]
  const dialectBadge = meta.dialects.length === 1 ? (meta.dialects[0] === 'tsql' ? 'T-SQL' : 'BQ') : undefined

  const renderScalarControl = (
    value: unknown,
    disabled: boolean,
    onChange: (next: unknown, notice?: string) => void,
    ariaLabel: string,
    draftSide = 'shared'
  ) => {
    if (ui.control === 'boolean') {
      return (
        <Switch
          id={`sql-fmt-${meta.key}-${draftSide}`}
          aria-label={ariaLabel}
          checked={value === true}
          disabled={disabled}
          onChange={checked => onChange(checked)}
        />
      )
    }
    if (ui.control === 'integer') {
      const displayVal = intDrafts[draftSide] ?? String(Number(value))
      const commitDraft = (raw: string) => {
        const parsed = Number(raw.trim()), current = Number(value)
        const range = `${ariaLabel} takes a whole number from ${ui.min} to ${ui.max}.`
        if (raw.trim() !== '' && Number.isFinite(parsed)) {
          let clamped = Math.round(parsed)
          if (ui.min !== undefined && clamped < ui.min) clamped = ui.min
          if (ui.max !== undefined && clamped > ui.max) clamped = ui.max
          const notice = clamped === parsed ? undefined : `${range} It is now ${clamped}.`
          if (clamped !== current) onChange(clamped, notice)
          else if (notice) onNotice(notice)
        } else if (draftSide in intDrafts) onNotice(`${range} It stays at ${current}.`)
        setIntDrafts(prev => {
          if (!(draftSide in prev)) return prev
          const next = { ...prev }
          delete next[draftSide]
          return next
        })
      }
      return (
        <div className="sql-fmt-int-wrap">
          <input
            type="number"
            className="ui-field sql-fmt-int-input"
            aria-label={ariaLabel}
            min={ui.min}
            max={ui.max}
            step={1}
            disabled={disabled}
            value={displayVal}
            onChange={event => {
              const raw = event.target.value
              setIntDrafts(prev => ({ ...prev, [draftSide]: raw }))
              if (raw.trim() !== '') {
                const n = Number(raw)
                if (Number.isSafeInteger(n) && (ui.min === undefined || n >= ui.min) && (ui.max === undefined || n <= ui.max)) {
                  onChange(n)
                }
              }
            }}
            onBlur={event => commitDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                commitDraft((event.target as HTMLInputElement).value)
              }
            }}
          />
          {ui.unit && <span className="sql-fmt-unit">{ui.unit}</span>}
        </div>
      )
    }
    if (ui.control === 'enum' && ui.choices) {
      return (
        <select
          className="ui-field sql-fmt-enum-select"
          aria-label={ariaLabel}
          disabled={disabled}
          value={String(value)}
          onChange={event => onChange(event.target.value)}
        >
          {ui.choices.map(choice => (
            <option key={choice.value} value={choice.value}>{choice.label}</option>
          ))}
        </select>
      )
    }
    if (ui.control === 'identCaseTargets') {
      const targets = (value ?? { tables: true, columns: true, schemas: true }) as { tables: boolean; columns: boolean; schemas: boolean }
      return (
        <div className="sql-fmt-subchecks" role="group" aria-label={ariaLabel}>
          {(['tables', 'columns', 'schemas'] as const).map(targetKey => (
            <label key={targetKey} className="sql-fmt-subcheck">
              <input
                type="checkbox"
                disabled={disabled}
                checked={targets[targetKey]}
                onChange={event => onRuleChange(meta.key, event.target.checked, undefined, targetKey)}
              />
              <span>{identifierTargets[targetKey]}</span>
            </label>
          ))}
        </div>
      )
    }
    if (ui.control === 'commaContexts') {
      const contexts = (value ?? {}) as Record<string, string>
      return (
        <div className="sql-fmt-comma-grid" role="group" aria-label={ariaLabel}>
          {commaContextKeys.map(ctxKey => (
            <label key={ctxKey} className="sql-fmt-comma-cell">
              <span>{commaContextLabels[ctxKey]}</span>
              <select
                className="ui-field sql-fmt-tiny-select"
                data-control-size="dense"
                disabled={disabled}
                value={contexts[ctxKey] ?? 'inherit'}
                onChange={event => onRuleChange(meta.key, event.target.value, undefined, ctxKey)}
              >
                {commaOverrideChoices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </label>
          ))}
        </div>
      )
    }
    if (ui.control === 'kwCaseOverrides') {
      const record = (value ?? {}) as Record<string, string>
      const serialized = Object.entries(record).map(([k, v]) => `${k}=${v}`).join(', ')
      const displayVal = kwDraft ?? serialized
      const commitKw = (raw: string) => {
        if (kwDraft === null) return
        const parsed: Record<string, 'preserve' | 'upper' | 'lower' | 'capitalize'> = {}
        const skipped: string[] = []
        let count = 0
        for (const part of raw.split(',')) {
          if (!part.trim()) continue
          const [key, casing, extra] = part.split('=').map(s => s.trim().toLowerCase())
          if (extra !== undefined || !/^[a-z_]{1,32}$/.test(key) || !isSafeRecordKey(key)
            || (count === 64 && !Object.hasOwn(parsed, key))
            || (casing !== 'preserve' && casing !== 'upper' && casing !== 'lower' && casing !== 'capitalize')) {
            skipped.push(part.trim())
            continue
          }
          if (!Object.hasOwn(parsed, key)) count++
          parsed[key] = casing
        }
        setKwDraft(null)
        const notice = skipped.length ? `Skipped ${skipped.join(', ')}. Use up to 64 keyword=casing pairs, such as in=upper.` : undefined
        const prevKeys = Object.keys(record)
        const nextKeys = Object.keys(parsed)
        const unchanged = prevKeys.length === nextKeys.length && nextKeys.every(k => record[k] === parsed[k])
        // Clearing the field removes the list. An unreadable edit must not clear it by accident.
        onNotice(notice ?? '', true)
        if (!unchanged && (!notice || count > 0)) onChange(parsed)
      }
      return (
        <input
          type="text"
          className="ui-field sql-fmt-kw-input"
          aria-label={ariaLabel}
          disabled={disabled}
          value={displayVal}
          placeholder="e.g. as=lower, in=upper"
          onChange={event => setKwDraft(event.target.value)}
          onBlur={event => commitKw(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              commitKw((event.target as HTMLInputElement).value)
            }
          }}
        />
      )
    }
    return null
  }

  return (
    <div
      className="sql-fmt-rule-row"
      data-rule={meta.key}
      data-compound={split || ui.control === 'commaContexts' || ui.control === 'identCaseTargets' || undefined}
      data-disabled={!enabled || undefined}
      data-modified={modified || undefined}
      onPointerEnter={() => onHoverEnter(meta.key)}
      onPointerLeave={() => onHoverLeave(meta.key)}
      onFocus={() => onFocusEnter(meta.key)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onFocusLeave(meta.key)
        }
      }}
    >
      <div className="sql-fmt-rule-info">
        <div className="sql-fmt-rule-title-row">
          {modified && <span className="options-row-dot" aria-hidden="true" title="Overrides extends base" />}
          {ui.control === 'boolean' && !split ? (
            <label htmlFor={`sql-fmt-${meta.key}-shared`} className="sql-fmt-rule-label">{ui.label}</label>
          ) : (
            <span className="sql-fmt-rule-label">{ui.label}</span>
          )}
          <span className="sql-fmt-badge" data-class={meta.changeClass}>[{classBadge.short}]</span>
          {meta.requiresMetadata && <span className="sql-fmt-badge" data-tone="meta">meta</span>}
          {dialectBadge && <span className="sql-fmt-badge" data-tone="dialect">{dialectBadge}</span>}
          {scopePill && <span className="sql-fmt-badge" data-tone="scope">{scopePill}</span>}
        </div>
        {!enabled && disabledReason && (
          <span className="sql-fmt-disabled-note">{disabledReason}</span>
        )}
      </div>

      <div className="sql-fmt-rule-controls">
        {split ? (
          <div className="sql-fmt-split-inputs">
            <div className="sql-fmt-split-cell">
              <span className="sql-fmt-split-tag">T</span>
              {renderScalarControl(
                (rawValue as { tsql: unknown; bq: unknown }).tsql,
                !enabled || !tsqlEnabled,
                (next, notice) => onRuleChange(meta.key, next, notice, 'tsql'),
                `${ui.label} (T-SQL)`,
                'tsql'
              )}
            </div>
            <div className="sql-fmt-split-cell">
              <span className="sql-fmt-split-tag">BQ</span>
              {renderScalarControl(
                (rawValue as { tsql: unknown; bq: unknown }).bq,
                !enabled || !bqEnabled,
                (next, notice) => onRuleChange(meta.key, next, notice, 'bq'),
                `${ui.label} (BigQuery)`,
                'bq'
              )}
            </div>
          </div>
        ) : (
          renderScalarControl(
            rawValue,
            !enabled,
            (next, notice) => onRuleChange(meta.key, next, notice),
            ui.label,
            'shared'
          )
        )}

        {meta.splitSupported ? (
          <button
            type="button"
            className="chip sql-fmt-split-btn"
            aria-pressed={split}
            title={split ? 'Collapse T-SQL / BigQuery split (caches BQ value)' : 'Split value between T-SQL and BigQuery'}
            onClick={() => onToggleSplit(meta.key)}
          >
            T|BQ
          </button>
        ) : (
          <span className="sql-fmt-split-slot" aria-hidden="true" />
        )}

        {modified && !isBuiltIn ? (
          <button
            type="button"
            className="ui-button icon-button"
            data-control-size="dense"
            aria-label={`Reset ${ui.label} to Base`}
            title={`Reset ${ui.label} to ${profileExtends ?? 'Calm Pro'} Base`}
            onClick={event => {
              setIntDrafts({})
              setKwDraft(null)
              onResetRule(meta.key, event.currentTarget)
            }}
          >
            <Icon name="discard" />
          </button>
        ) : (
          <span className="ui-button icon-button" data-control-size="dense" aria-hidden="true" />
        )}
      </div>
    </div>
  )
})

const maxNameLength = formatProfileLimits.maxProfileNameLength
/** How much of a profile's name is used. A screen reader hears it with the field, and again only once the name is full. */
function NameLength({ id, length }: { readonly id: string; readonly length: number }) {
  return <>
    <span className="sql-fmt-char-count" id={id}>{length}/{maxNameLength}</span>
    <span className="visually-hidden" role="status">{length >= maxNameLength ? `A name has at most ${maxNameLength} characters.` : ''}</span>
  </>
}

export default function SqlFormattingStudio({ draft, theme, onDescribeRule }: SqlFormattingStudioProps) {
  const workbench = useOptionalWorkbench()
  // Subscribe to DocumentService snapshot so switching tabs while Options is open updates activeDoc, dialect, folder config, and Apply target (SF9).
  const subscribeDocuments = useCallback(
    (onStoreChange: () => void) => workbench?.documents?.subscribe?.(onStoreChange) ?? (() => {}),
    [workbench?.documents]
  )
  const getDocumentsSnapshot = useCallback(
    () => workbench?.documents?.getSnapshot?.() ?? null,
    [workbench?.documents]
  )
  const documentsSnap = useSyncExternalStore(subscribeDocuments, getDocumentsSnapshot, () => null)

  // Subscribe to SqlFormattingService snapshot to surface the last editor format run's skipped spans / report (SF2).
  const subscribeFormatting = useCallback(
    (onStoreChange: () => void) => workbench?.sqlFormatting?.subscribe?.(onStoreChange) ?? (() => {}),
    [workbench?.sqlFormatting]
  )
  const getFormattingSnapshot = useCallback(
    () => workbench?.sqlFormatting?.getSnapshot?.() ?? null,
    [workbench?.sqlFormatting]
  )
  const formattingSnap = useSyncExternalStore(subscribeFormatting, getFormattingSnapshot, () => null)

  // Subscribe to ConnectionService so lost/reconnected state updates preview connection forwarding live.
  const subscribeConnections = useCallback(
    (onStoreChange: () => void) => workbench?.connections?.subscribe?.(onStoreChange) ?? (() => {}),
    [workbench?.connections]
  )
  const getConnectionsSnapshot = useCallback(
    () => workbench?.connections?.getSnapshot?.() ?? null,
    [workbench?.connections]
  )
  useSyncExternalStore(subscribeConnections, getConnectionsSnapshot, () => null)

  const activeDoc = useMemo(() => {
    if (documentsSnap) {
      return documentsSnap.documents.find(d => d.id === documentsSnap.activeId) ?? workbench?.documents?.active
    }
    return workbench?.documents?.active
  }, [documentsSnap, workbench?.documents])

  const activeModel = useMemo(() => {
    try {
      if (!activeDoc || !workbench?.documents) return undefined
      return workbench.documents.activeModel?.(activeDoc.id) ?? workbench.documents.getModel(activeDoc.id)
    } catch {
      return undefined
    }
  }, [activeDoc, workbench?.documents])

  const activeSqlDoc = useMemo(() => {
    if (!activeDoc || activeDoc.kind || (activeDoc.multiMode === 'cross' && activeDoc.crossView === 'file')) return undefined
    if (activeModel) {
      const lang = activeModel.getLanguageId()
      if (lang !== 'sql' && lang !== googleSqlLanguageId) return undefined
    }
    return activeDoc
  }, [activeDoc, activeModel])

  const activeConnection = activeDoc?.connectionId ? workbench?.connections?.get(activeDoc.connectionId) : undefined
  const activeConnectionLive = isLiveConnection(activeConnection)
  const activeConnectionKey = activeConnection
    ? (activeConnection.providerId === 'bigquery' ? `bq:${activeConnection.server}` : `sql:${activeConnection.server}`)
    : null
  const activeConnectionLabel = activeConnection ? activeConnection.server : null
  const activeEditorDialect: SqlFormatDialect = useMemo(() => {
    try {
      if (activeSqlDoc && activeModel?.getLanguageId() === googleSqlLanguageId) return 'bigquery'
    } catch { /* ignore */ }
    return activeConnection?.providerId === 'bigquery' ? 'bigquery' : 'tsql'
  }, [activeSqlDoc, activeModel, activeConnection?.providerId])

  const activeModelVersion = activeModel && !activeModel.isDisposed?.() && typeof activeModel.getAlternativeVersionId === 'function'
    ? activeModel.getAlternativeVersionId()
    : undefined

  const lastRunReport = useMemo<LastRunFormattingReport | null>(() => {
    if (!activeSqlDoc) return null
    const scoped = formattingSnap?.lastReportsByDocId?.[activeSqlDoc.id]
    const report = scoped?.report
      ?? (formattingSnap?.lastReport && formattingSnap.lastReportMeta?.docId === activeSqlDoc.id ? formattingSnap.lastReport : undefined)
    const meta = scoped?.meta
      ?? (formattingSnap?.lastReportMeta?.docId === activeSqlDoc.id ? formattingSnap.lastReportMeta : undefined)
    if (!report || !meta) return null
    if (meta.docVersion !== undefined && activeModelVersion !== undefined && meta.docVersion !== activeModelVersion) return null
    return {
      report,
      profileName: meta.profileName,
      dialect: meta.dialect,
      sourceLabel: meta.sourceLabel,
      docId: meta.docId,
      docVersion: meta.docVersion
    }
  }, [activeSqlDoc, activeModelVersion, formattingSnap?.lastReport, formattingSnap?.lastReportMeta, formattingSnap?.lastReportsByDocId])

  const lastRunFallbackNotice = useMemo(() => {
    const spans = lastRunReport?.report.skippedSpans.filter(s => s.kind !== 'fmtOff' && s.kind !== 'fmtSkip') ?? []
    if (spans.length === 0) return ''
    return `Last editor format (${lastRunReport!.profileName}): ${describeSkippedFallbackSpans(spans)}.`
  }, [lastRunReport])

  const [profilesState, setProfilesState] = useState<SqlFormatProfilesState>({
    builtInProfiles: BUILT_IN_FORMAT_PROFILES,
    customProfiles: [],
    defaults: defaultScopedDefaults
  })
  const [trustedFolders, setTrustedFolders] = useState<readonly SqlTrustedFolderEntry[]>([])
  const [folderResolution, setFolderResolution] = useState<FolderFormatResolution | null>(null)
  const [selectedProfileId, setSelectedProfileId] = useState<string>('varia-calm')
  const [tier, setTier] = useState<StudioTier>('essentials')
  const tierId = useId(), classesId = useId()
  const [dialectFilter, setDialectFilter] = useState<DialectFilter>('all')
  const [classFilter, setClassFilter] = useState<ClassFilter>('all')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  const [ruleSearch, setRuleSearch] = useState('')
  const [previewDialect, setPreviewDialect] = useState<SqlFormatDialect>(() => activeEditorDialect)
  const [pendingRewriteConfirm, setPendingRewriteConfirm] = useState<{
    readonly request: RewriteConfirmationRequest
    readonly resolve: (confirmed: boolean) => void
  } | null>(null)
  const pendingRewriteRef = useRef<typeof pendingRewriteConfirm>(null)
  pendingRewriteRef.current = pendingRewriteConfirm
  const profileSelectRef = useRef<HTMLSelectElement>(null)
  const modifiedChipRef = useRef<HTMLButtonElement>(null)
  const studioRootRef = useRef<HTMLDivElement | null>(null)
  const rewriteApplyBtnRef = useRef<HTMLButtonElement | null>(null)
  const rewriteReturnFocusRef = useRef<HTMLElement | null>(null)

  const closeRewriteConfirm = useCallback((confirmed: boolean) => {
    const cur = pendingRewriteRef.current
    if (!cur) return
    pendingRewriteRef.current = null
    setPendingRewriteConfirm(null)
    cur.resolve(confirmed)
    const toRestore = rewriteReturnFocusRef.current
    rewriteReturnFocusRef.current = null
    if (toRestore && toRestore.isConnected) {
      try { toRestore.focus() } catch { /* ignore */ }
    }
  }, [])

  useEffect(() => {
    if (!pendingRewriteConfirm) return
    rewriteApplyBtnRef.current?.focus()
  }, [pendingRewriteConfirm])

  useEffect(() => () => {
    const cur = pendingRewriteRef.current
    pendingRewriteRef.current = null
    cur?.resolve(false)
  }, [])
  const [hoveredRule, setHoveredRule] = useState<SqlFormatRuleKey | null>(null)
  const [focusedRule, setFocusedRule] = useState<SqlFormatRuleKey | null>(null)
  const [status, setStatus] = useState<{ readonly message: string; readonly failed?: true; readonly keyword?: boolean }>({ message: '' })
  const [detectEvidence, setDetectEvidence] = useState<string>('')
  const trustHeadingRef = useRef<HTMLDivElement>(null)
  const [trustPopoverOpen, setTrustPopoverOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState('')
  const [creating, setCreating] = useState(false)
  const [newProfileName, setNewProfileName] = useState('')
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [autoClonedProfile, setAutoClonedProfile] = useState<{ readonly id: string; readonly name: string } | null>(null)
  const detectSourceRef = useRef<(() => PreviewDetectSource) | null>(null)
  const splitCacheRef = useRef<SplitValueCache>(new Map())
  const hasInitializedSelectionRef = useRef(false)
  const mountedRef = useRef(true)

  const setStatusMessage = useCallback((message: string, keyword?: boolean) => setStatus({ message, keyword }), [])
  const reportError = useCallback((message: string) => {
    setStatus({ message, failed: true })
    workbench?.notifications?.notify({ severity: 'error', message })
  }, [workbench])
  // A failure is about what was last tried, so it goes once something else is: another profile chosen, a new Import, Export or Detect.
  const clearFailure = useCallback(() => setStatus(current => current.failed || current.keyword ? { message: '' } : current), [])

  useEffect(() => {
    setConfirmingDelete(false)
  }, [selectedProfileId])

  const loadAll = useCallback(async () => {
    const api = window.varia?.formattingProfiles
    if (!api) return
    try {
      const pending = profileWriteTails.get(api)
      if (pending) await pending
      if (!mountedRef.current) return
      const [stateRes, trustRes, folderRes] = await Promise.all([
        api.listState(),
        api.listTrustedFolders ? api.listTrustedFolders() : Promise.resolve({ ok: true as const, value: [] as readonly SqlTrustedFolderEntry[] }),
        api.resolveFolderConfig ? api.resolveFolderConfig(activeDoc?.file?.id) : Promise.resolve({ ok: true as const, value: null })
      ])
      if (!mountedRef.current) return
      if (stateRes.ok) {
        setProfilesState(stateRes.value)
        const all = allProfilesWithBuiltIns(stateRes.value.customProfiles)
        const activeResolved = resolveScopedProfile({
          dialect: activeEditorDialect,
          folderProfileId: folderRes.ok && folderRes.value?.trusted ? folderRes.value.profileId : null,
          connectionKey: activeConnectionKey,
          defaults: stateRes.value.defaults,
          profiles: stateRes.value.customProfiles
        })
        if (!hasInitializedSelectionRef.current) {
          hasInitializedSelectionRef.current = true
          setSelectedProfileId(all.some(p => p.id === activeResolved.profileId) ? activeResolved.profileId : 'varia-calm')
        } else {
          setSelectedProfileId(prev => (all.some(p => p.id === prev) ? prev : activeResolved.profileId))
        }
      } else {
        reportError(stateRes.error || 'Failed to load SQL formatting profiles.')
      }
      if (trustRes.ok) setTrustedFolders(trustRes.value)
      else reportError(trustRes.error || 'Failed to load trusted SQL formatting folders.')
      if (folderRes.ok) setFolderResolution(folderRes.value)
      else reportError(folderRes.error || 'Failed to inspect folder .varia-format.json configuration.')
    } catch (error) {
      if (mountedRef.current) {
        reportError(error instanceof Error ? error.message : 'Failed to load SQL formatting settings.')
      }
    }
  }, [activeDoc?.file?.id, activeEditorDialect, activeConnectionKey, reportError])

  useEffect(() => {
    mountedRef.current = true
    void loadAll()
    return () => { mountedRef.current = false }
  }, [loadAll])

  // Keep later edits visible while earlier saves return older snapshots of the profile list.
  const [pendingProfiles, setPendingProfiles] = useState<ReadonlyMap<string, SqlFormatProfile>>(new Map())
  const allProfiles = useMemo(() => {
    const custom = new Map(profilesState.customProfiles.map(profile => [profile.id, profile]))
    for (const [id, profile] of pendingProfiles) custom.set(id, profile)
    return allProfilesWithBuiltIns([...custom.values()])
  }, [profilesState.customProfiles, pendingProfiles])

  const selectedProfile = useMemo(
    () => allProfiles.find(p => p.id === selectedProfileId) ?? allProfiles[0],
    [allProfiles, selectedProfileId]
  )

  const isBuiltIn = isBuiltInProfileId(selectedProfile.id)
  // Blur and the next click can run before React draws the first change, including its automatic clone.
  const editing = useRef(selectedProfile)
  editing.current = selectedProfile

  const { resolvedProfile, overrideDiff } = useMemo(() => {
    try {
      return {
        resolvedProfile: resolveProfile(selectedProfile.id, allProfiles),
        overrideDiff: diffProfileAgainstBase(selectedProfile, allProfiles)
      }
    } catch {
      return { resolvedProfile: resolveProfile('varia-calm'), overrideDiff: null }
    }
  }, [selectedProfile, allProfiles])

  const baseChoices = useMemo(
    () => allProfiles.filter(base => validateProfileInheritance({ ...selectedProfile, extends: base.id }, allProfiles).ok),
    [selectedProfile, allProfiles]
  )

  const scopedResolution = useMemo(() => {
    if (folderResolution?.found && folderResolution.trusted && folderResolution.inlineConfig) {
      return {
        name: folderResolution.inlineConfig.name,
        source: 'folder' as const
      }
    }
    const scoped = resolveScopedProfile({
      dialect: previewDialect,
      folderProfileId: folderResolution?.found && folderResolution.trusted ? folderResolution.profileId : null,
      connectionKey: activeConnectionKey,
      defaults: profilesState.defaults,
      profiles: profilesState.customProfiles
    })
    return {
      name: scoped.resolved.name,
      source: scoped.source
    }
  }, [previewDialect, folderResolution, activeConnectionKey, profilesState])

  /** Some scope (or the active file's trusted folder) formats with the selected profile, directly or through one that extends it. */
  const inUse = useMemo(() => {
    const { global, dialect, connections } = profilesState.defaults
    const folder = folderResolution?.found && folderResolution.trusted ? folderResolution : null
    // A folder file with rules of its own formats with them on top of the profile it extends, or the built-in one when that is gone.
    const base = folder?.inlineConfig && (allProfiles.some(profile => profile.id === folder.inlineConfig?.extends) ? folder.inlineConfig.extends : 'varia-calm')
    const chosen = [global ?? 'varia-calm', dialect.tsql, dialect.bigquery, ...Object.values(connections), base ?? folder?.profileId]
    return [...new Set(chosen)].some(id => {
      if (!id) return false
      try { return resolveProfile(id, allProfiles).inheritanceChain.includes(selectedProfile.id) } catch { return false }
    })
  }, [profilesState.defaults, folderResolution, allProfiles, selectedProfile.id])

  const behavior = useMemo(() => sqlFormatBehaviorFromSettings(draft), [draft])
  const editorRulerColumn = useMemo(() => {
    const raw = Number(draft['textEditor.monaco.rulerColumn'])
    return Number.isFinite(raw) && raw >= 40 && raw <= 240 ? Math.trunc(raw) : undefined
  }, [draft])

  const persistProfile = useCallback(async (profile: SqlFormatProfile, message?: string, keepKeywordNotice = !message) => {
    // Validate the replacement, including queued edits, before it reaches the preview or the save queue.
    const check = validateProfileInheritance(profile, allProfiles)
    if (!check.ok) {
      reportError(check.error ?? 'Choose a different base profile.')
      return false
    }
    let clean: SqlFormatProfile
    try {
      clean = stripNoOpOverrides(profile, allProfiles)
    } catch (error) {
      reportError(error instanceof Error ? error.message : 'Failed to validate formatting profile.')
      return false
    }
    const previous = editing.current.id
    editing.current = clean
    setSelectedProfileId(clean.id)
    // A queued save must not hide the entries skipped on blur before the user sees them.
    const reportSaved = () => setStatus(current => keepKeywordNotice && current.keyword && current.message
      ? current : { message: message ?? `Saved profile "${clean.name}".` })
    const api = window.varia?.formattingProfiles
    if (!api) {
      setProfilesState(prev => ({
        ...prev,
        customProfiles: prev.customProfiles.some(p => p.id === clean.id)
          ? prev.customProfiles.map(p => p.id === clean.id ? clean : p)
          : [...prev.customProfiles, clean]
      }))
      if (message) reportSaved()
      return true
    }
    setPendingProfiles(current => new Map(current).set(clean.id, clean))
    const save = (profileWriteTails.get(api) ?? Promise.resolve()).then(async () => {
      try {
        const res = await api.saveProfile(clean)
        if (!res.ok) throw new Error(res.error)
        void workbench?.sqlFormatting?.refresh()
        if (mountedRef.current) {
          setProfilesState(res.value)
          if (editing.current.id === clean.id) reportSaved()
        }
        return true
      } catch (error) {
        const failure = error instanceof Error ? error.message : 'Could not save the formatting profile.'
        if (mountedRef.current) {
          reportError(failure)
          if (editing.current === clean) setSelectedProfileId(previous)
        } else workbench?.notifications?.notify({ severity: 'error', message: failure })
        return false
      } finally {
        if (mountedRef.current) setPendingProfiles(current => {
          if (current.get(clean.id) !== clean) return current
          const next = new Map(current)
          next.delete(clean.id)
          return next
        })
      }
    })
    profileWriteTails.set(api, save.then(() => {}))
    return save
  }, [allProfiles, workbench, reportError])

  /** Clones a built-in profile automatically when edited, or edits the selected custom profile directly. */
  const mutateProfile = useCallback((mutator: (current: SqlFormatProfile) => SqlFormatProfile, notice?: string) => {
    const selectedProfile = editing.current
    if (isBuiltInProfileId(selectedProfile.id)) {
      const existingIds = new Set(allProfiles.map(p => p.id))
      const cloneId = slugifyProfileId(`${selectedProfile.name} Custom`, existingIds)
      // Migrate per-profile T|BQ split cache entries to the cloned profile ID so collapsing/re-expanding keeps BQ values (M5.2).
      const oldPrefix = `${selectedProfile.id}:`
      for (const [cacheKey, cachedVal] of [...splitCacheRef.current.entries()]) {
        if (cacheKey.startsWith(oldPrefix)) {
          splitCacheRef.current.set(`${cloneId}:${cacheKey.slice(oldPrefix.length)}`, cachedVal)
        }
      }
      const cloned: SqlFormatProfile = {
        id: cloneId,
        name: uniqueProfileName(selectedProfile.name, allProfiles, count => count > 1 ? ` (Custom ${count})` : ' (Custom)'),
        description: `Custom profile extending ${selectedProfile.name}.`,
        baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
        extends: selectedProfile.id,
        overrides: {}
      }
      const next = mutator(cloned)
      void persistProfile(next, `${notice ? notice + ' ' : ''}Created custom profile "${next.name}" extending ${selectedProfile.name}.`, !notice).then(saved => {
        if (saved && mountedRef.current) setAutoClonedProfile({ id: next.id, name: next.name })
      })
      return
    }
    const next = mutator(selectedProfile)
    void persistProfile(next, notice)
  }, [allProfiles, persistProfile])

  const latestRules = useCallback(() => editing.current === selectedProfile
    ? resolvedProfile : resolveProfile(editing.current.id, [...allProfiles, editing.current]), [selectedProfile, resolvedProfile, allProfiles])

  const handleToggleClass = (cls: StyleClass) => {
    const currentVal = latestRules().enabledClasses[cls]
    mutateProfile(profile => ({
      ...profile,
      enabledClasses: { ...profile.enabledClasses, [cls]: !currentVal }
    }))
  }

  const handleRuleChange = useCallback((ruleKey: SqlFormatRuleKey, next: unknown, notice?: string, field?: string) => {
    mutateProfile(profile => {
      const value = field ? { ...latestRules().options[ruleKey] as Record<string, unknown>, [field]: next } : next
      return { ...profile, overrides: { ...profile.overrides, [ruleKey]: value } }
    }, notice)
  }, [mutateProfile, latestRules])

  const handleToggleSplit = useCallback((ruleKey: SqlFormatRuleKey) => {
    const profile = editing.current
    const currentValue = latestRules().options[ruleKey] as DialectValue<unknown>
    const nextValue = toggleRuleDialectSplit(profile.id, ruleKey, currentValue, splitCacheRef.current)
    handleRuleChange(ruleKey, nextValue)
  }, [latestRules, handleRuleChange])

  const handleResetRule = useCallback((ruleKey: SqlFormatRuleKey, button: HTMLElement) => {
    if (isBuiltIn) return
    // The button goes once the rule has its base value again, and among the modified rules its row goes too.
    focusBesideReset(button, '[data-rule]', '.sql-fmt-rules-pane', { leaves: modifiedOnly, otherwise: modifiedChipRef.current })
    const next = resetRuleAgainstBase(editing.current, ruleKey, allProfiles)
    void persistProfile(next, `Reset ${FORMAT_RULE_UI_BY_KEY[ruleKey].label} to base.`)
  }, [isBuiltIn, allProfiles, persistProfile, modifiedOnly])

  // Keep stable callback references for memoized rule rows so unrelated Studio state updates never re-render rows (SF7).
  const ruleActionsRef = useRef({ handleRuleChange, handleToggleSplit, handleResetRule })
  ruleActionsRef.current = { handleRuleChange, handleToggleSplit, handleResetRule }
  const stableOnRuleChange = useCallback((key: SqlFormatRuleKey, next: unknown, notice?: string, field?: string) => {
    ruleActionsRef.current.handleRuleChange(key, next, notice, field)
  }, [])
  const stableOnToggleSplit = useCallback((key: SqlFormatRuleKey) => {
    ruleActionsRef.current.handleToggleSplit(key)
  }, [])
  const stableOnResetRule = useCallback((key: SqlFormatRuleKey, button: HTMLElement) => {
    ruleActionsRef.current.handleResetRule(key, button)
  }, [])
  const stableOnHoverEnter = useCallback((key: SqlFormatRuleKey) => {
    setHoveredRule(key)
  }, [])
  const stableOnHoverLeave = useCallback((key: SqlFormatRuleKey) => {
    setHoveredRule(current => current === key ? null : current)
  }, [])
  const stableOnFocusEnter = useCallback((key: SqlFormatRuleKey) => {
    setFocusedRule(key)
  }, [])
  const stableOnFocusLeave = useCallback((key: SqlFormatRuleKey) => {
    setFocusedRule(current => current === key ? null : current)
  }, [])

  const handleCreateProfile = async (dismiss: () => void) => {
    if (!newProfileName.trim()) return
    const name = uniqueProfileName(newProfileName, allProfiles)
    const existingIds = new Set(allProfiles.map(p => p.id))
    const profile: SqlFormatProfile = {
      id: slugifyProfileId(name, existingIds),
      name,
      description: `Custom profile extending ${selectedProfile.name}.`,
      baseVersion: CURRENT_FORMAT_SCHEMA_VERSION,
      extends: selectedProfile.id,
      overrides: {}
    }
    dismiss()
    setNewProfileName('')
    await persistProfile(profile, `Created profile "${profile.name}".`)
  }

  const handleDuplicateProfile = async () => {
    const existingIds = new Set(allProfiles.map(p => p.id))
    const copyName = uniqueProfileName(selectedProfile.name, allProfiles, count => count > 1 ? ` Copy ${count}` : ' Copy')
    const profile: SqlFormatProfile = {
      id: slugifyProfileId(copyName, existingIds),
      name: copyName,
      description: selectedProfile.description,
      baseVersion: selectedProfile.baseVersion,
      ...selectedProfile.extends ? { extends: selectedProfile.extends } : {},
      ...selectedProfile.enabledClasses ? { enabledClasses: { ...selectedProfile.enabledClasses } } : {},
      overrides: structuredClone(selectedProfile.overrides)
    }
    await persistProfile(profile, `Duplicated "${selectedProfile.name}" as "${profile.name}".`)
  }

  const handleRenameProfile = async (dismiss: () => void) => {
    if (!renameText.trim() || isBuiltIn) return
    const name = uniqueProfileName(renameText, allProfiles.filter(profile => profile.id !== selectedProfile.id))
    dismiss()
    await persistProfile({ ...editing.current, name }, `Renamed profile to "${name}".`)
  }

  const handleDeleteProfile = async () => {
    if (isBuiltIn) return
    const api = window.varia?.formattingProfiles
    if (!api) return
    setConfirmingDelete(false)
    // Delete becomes disabled when the built-in profile replaces the deleted one.
    profileSelectRef.current?.focus()
    const deletedName = selectedProfile.name
    const deletedId = selectedProfile.id
    await profileWriteTails.get(api)
    const res = await api.deleteProfile({ profileId: deletedId })
    if (!mountedRef.current) return
    if (res.ok) {
      setProfilesState(res.value)
      setSelectedProfileId('varia-calm')
      if (autoClonedProfile?.id === deletedId) setAutoClonedProfile(null)
      setStatusMessage(`Deleted profile "${deletedName}".`)
      void workbench?.sqlFormatting?.refresh()
    } else {
      reportError(res.error)
    }
  }

  const handleExtendsChange = (baseId: string) => {
    if (isBuiltIn) return
    const nextExtends = baseId === '' ? undefined : baseId
    void persistProfile({ ...editing.current, extends: nextExtends }, `Updated base profile to ${baseId || 'Calm Pro defaults'}.`)
  }

  const handleImportProfile = async () => {
    const api = window.varia?.formattingProfiles
    if (!api?.importProfile) return
    clearFailure()
    const res = await api.importProfile()
    if (!mountedRef.current) return
    if (!res.ok) { reportError(res.error); return }
    if (!res.value) return
    const imported = res.value
    const existingIds = new Set(allProfiles.map(p => p.id))
    const safeId = isBuiltInProfileId(imported.id) || existingIds.has(imported.id)
      ? slugifyProfileId(imported.name, existingIds)
      : imported.id
    const name = uniqueProfileName(imported.name, allProfiles)
    let safeExtends = imported.extends
    let notice = `Imported profile "${name}".`
    if (safeExtends && !existingIds.has(safeExtends)) {
      notice = `Imported profile "${name}" (missing base "${safeExtends}" replaced with Calm Pro).`
      safeExtends = 'varia-calm'
    }
    await persistProfile({ ...imported, id: safeId, name, extends: safeExtends, builtIn: undefined }, notice)
  }

  const handleExportProfile = async () => {
    const api = window.varia?.formattingProfiles
    if (!api?.exportProfile) return
    clearFailure()
    const res = await api.exportProfile(selectedProfile)
    if (!mountedRef.current) return
    if (res.ok && res.value) setStatusMessage(`Exported "${selectedProfile.name}".`)
    else if (!res.ok) reportError(res.error)
  }

  const handleDetectStyle = async () => {
    clearFailure()
    const source = detectSourceRef.current?.()
    const sqlToScan = source?.sql ?? ''
    if (!sqlToScan.trim()) {
      setStatusMessage('No SQL available to detect style from.')
      return
    }
    const scanDialect = source?.dialect ?? previewDialect
    const detected = detectStyleFromSql(sqlToScan, scanDialect)
    const profile = buildDetectedFromSourceProfile(detected, allProfiles)
    setDetectEvidence(detected.summary)
    await persistProfile(profile, detected.summary)
  }

  const handleSetScope = async (
    scope: 'global' | 'dialect' | 'connection',
    profileId: string | null,
    dialect?: SqlFormatDialect,
    button?: HTMLElement
  ) => {
    const api = window.varia?.formattingProfiles
    if (!api) return
    const req = scope === 'global'
      ? { scope: 'global' as const, profileId }
      : scope === 'dialect'
        ? { scope: 'dialect' as const, dialect: dialect!, profileId }
        : { scope: 'connection' as const, connectionKey: activeConnectionKey!, profileId }
    await profileWriteTails.get(api)
    const res = await api.setScopedDefault(req)
    if (!mountedRef.current) return
    if (res.ok) {
      // The button goes, or is disabled, once the default is set, so the list that shows it takes the focus.
      if (button && button.ownerDocument.activeElement === button) {
        (button.closest('.sql-fmt-scope-item') ?? studioRootRef.current?.querySelector(`[data-default-for="${dialect}"]`))?.querySelector('select')?.focus()
      }
      setProfilesState(res.value)
      if (autoClonedProfile && profileId === autoClonedProfile.id) setAutoClonedProfile(null)
      setStatusMessage(profileId === null ? `Cleared ${scope} default (now inherits).` : `Updated ${scope} default.`)
      void workbench?.sqlFormatting?.refresh()
    } else {
      reportError(res.error)
    }
  }

  // Trust and Revoke can remove the pressed button. Keep focus in the popover unless the user moved on.
  const retainTrustFocus = (button: HTMLButtonElement) => {
    if (button.ownerDocument.activeElement === button) trustHeadingRef.current?.focus()
  }

  const handleTrustActiveFolder = async (button: HTMLButtonElement) => {
    const api = window.varia?.formattingProfiles
    const expectedConfigDir = folderResolution?.configDir
    if (!api?.trustFolder || !activeDoc?.file?.id || !expectedConfigDir) return
    const res = await api.trustFolder(activeDoc.file.id, expectedConfigDir)
    if (!mountedRef.current) return
    if (!res.ok) {
      reportError(res.error)
      return
    }
    retainTrustFocus(button)
    setFolderResolution(res.value)
    if (res.value?.trusted === true) {
      const listRes = await api.listTrustedFolders()
      if (mountedRef.current) {
        if (listRes.ok) setTrustedFolders(listRes.value)
        // One line says how it went, so a list that could not be read is said with the trust, not before it.
        const unread = listRes.ok ? '' : `the list of trusted folders could not be refreshed: ${listRes.error || 'unknown error'}`
        if (res.value.ignoredReason) {
          reportError((res.value.error ?? `Trusted folder, but .varia-format.json was ignored (${res.value.ignoredReason}).`) + (unread && ` Also, ${unread}`))
        } else {
          const trusted = `Trusted folder "${res.value.configDir ?? expectedConfigDir}" for .varia-format.json`
          if (unread) reportError(`${trusted}, but ${unread}`)
          else setStatusMessage(`${trusted}.`)
        }
      }
      void workbench?.sqlFormatting?.refresh()
    } else {
      reportError(res.value?.error ?? 'Folder could not be trusted.')
    }
  }

  const handleRevokeFolder = async (canonicalRoot: string, button: HTMLButtonElement) => {
    const api = window.varia?.formattingProfiles
    if (!api?.revokeFolderTrust) return
    const res = await api.revokeFolderTrust(canonicalRoot)
    if (!mountedRef.current) return
    if (res.ok) {
      retainTrustFocus(button)
      setTrustedFolders(prev => prev.filter(entry => entry.canonicalRoot !== canonicalRoot))
      let unread = ''
      if (activeDoc?.file?.id && api.resolveFolderConfig) {
        const refreshed = await api.resolveFolderConfig(activeDoc.file.id)
        if (!refreshed.ok) unread = refreshed.error || 'unknown error'
        else if (mountedRef.current) setFolderResolution(refreshed.value)
      }
      if (mountedRef.current) {
        if (unread) reportError(`Revoked SQL folder trust, but the active file's folder could not be checked again: ${unread}`)
        else setStatusMessage('Revoked SQL folder trust.')
      }
      void workbench?.sqlFormatting?.refresh()
    } else {
      reportError(res.error || 'Failed to revoke SQL folder trust.')
    }
  }

  const handleApplyToEditor = useCallback(async (formattedSql: string) => {
    if (!activeSqlDoc || !workbench?.documents) return
    const targetModel = workbench.documents.activeModel?.(activeSqlDoc.id) ?? workbench.documents.getModel(activeSqlDoc.id)
    const editor = workbench.documents.editorOf?.(activeSqlDoc.id) ?? workbench.documents.boundEditor
    if (!editor || !targetModel || targetModel.isDisposed() || editor.getModel() !== targetModel) {
      reportError('Active editor is no longer available for apply.')
      return
    }
    if (isReadOnlyEditor(editor, workbench.monaco?.editor?.EditorOption?.readOnly)) {
      reportError('Cannot apply formatting to a read-only editor.')
      return
    }
    // Pass draft Engine Behavior (with lintOnlyMode: false), draft ruler width, and a Studio-local Rewrite confirmation
    // modal so Apply matches the preview and keeps confirmation inside the Options window (SF1, SF2).
    const applyOpts = {
      overrideProfileId: selectedProfile.id,
      overrideBehavior: { ...behavior, lintOnlyMode: false },
      overrideEditorRulerColumn: editorRulerColumn ?? null,
      skipLintOnly: true,
      confirmRewrite: (request: RewriteConfirmationRequest) => new Promise<boolean>(resolve => {
        if (!mountedRef.current) { resolve(false); return }
        pendingRewriteRef.current?.resolve(false)
        const ownerDoc = studioRootRef.current?.ownerDocument ?? document
        const active = ownerDoc.activeElement
        rewriteReturnFocusRef.current = isElement(active) ? active : null
        const next = { request, resolve }
        pendingRewriteRef.current = next
        setPendingRewriteConfirm(next)
      })
    }
    if (workbench.sqlFormatting) {
      if (typeof workbench.sqlFormatting.formatDocumentDetailed === 'function') {
        const outcome = await workbench.sqlFormatting.formatDocumentDetailed(editor, activeSqlDoc, applyOpts)
        if (mountedRef.current) setStatus({ message: outcome.message, ...outcome.status === 'error' || outcome.status === 'aborted' || outcome.status === 'stale' ? { failed: true as const } : {} })
        return
      }
      const applied = await workbench.sqlFormatting.formatDocument(editor, activeSqlDoc, applyOpts)
      if (mountedRef.current) {
        setStatusMessage(applied
          ? `Applied "${selectedProfile.name}" to the active editor.`
          : `Active editor left unchanged (${selectedProfile.name}).`)
      }
      return
    }
    // Fallback for minimal test harnesses without SqlFormattingService: minimal per-hunk edits.
    const currentText = targetModel.getValue()
    const currentEol = typeof targetModel.getEOL === 'function' ? targetModel.getEOL() : '\n'
    const normalized = formattedSql.replace(/\r\n|\r|\n/g, currentEol || '\n')
    const edits = computeMinimalTextEdits(currentText, normalized)
    if (edits.length === 0) {
      setStatusMessage('Active editor already matches formatted output.')
      return
    }
    const monacoEdits = minimalEditsToTextEdits(currentText, edits)
    const selections = mapSelectionsThroughTextEdits(currentText, normalized, edits, editor.getSelections(), false)
    applyTextOp(editor, 'varia.formatStudioApply', {
      edits: monacoEdits,
      selections
    })
    setStatusMessage('Applied formatted SQL to the active editor.')
  }, [activeSqlDoc, selectedProfile.id, selectedProfile.name, behavior, editorRulerColumn, workbench, reportError])

  // Filter rules based on Tier (Essentials 12 vs Show All), Dialect, Class, Modified, Search.
  const filteredRules = useMemo(() => {
    const needle = ruleSearch.trim().toLowerCase()
    return FORMAT_RULES.filter(meta => {
      if (tier === 'essentials' && !needle && !modifiedOnly && !meta.essential) return false
      if (dialectFilter !== 'all' && !meta.dialects.includes(dialectFilter)) return false
      if (classFilter !== 'all' && meta.changeClass !== classFilter) return false
      if (modifiedOnly && !isRuleModifiedFromBase(selectedProfile, meta.key, resolvedProfile.options[meta.key], allProfiles)) return false
      if (needle) {
        const ui = FORMAT_RULE_UI_BY_KEY[meta.key]
        const section = FORMAT_SECTION_META[meta.section].label
        const haystack = `${meta.key} ${ui.label} ${ui.description} ${section} ${meta.changeClass}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    })
  }, [tier, dialectFilter, classFilter, modifiedOnly, ruleSearch, selectedProfile, resolvedProfile.options, allProfiles])

  // A row that a filter or a reset took away gets no leave or blur of its own.
  const shownRule = (key: SqlFormatRuleKey | null) => key && filteredRules.some(meta => meta.key === key) ? key : null
  const pointedRule = shownRule(hoveredRule), ruleWithFocus = shownRule(focusedRule)
  useEffect(() => pointedRule ? onDescribeRule?.(pointedRule, 'pointer') : undefined, [pointedRule, onDescribeRule])
  useEffect(() => ruleWithFocus ? onDescribeRule?.(ruleWithFocus, 'focus') : undefined, [ruleWithFocus, onDescribeRule])

  const groupedRules = useMemo(() => {
    const map = new Map<string, FormatRuleMetadata[]>()
    for (const meta of filteredRules) {
      const list = map.get(meta.section)
      if (list) list.push(meta)
      else map.set(meta.section, [meta])
    }
    return formatSections
      .filter(sec => map.has(sec))
      .map(sec => ({ section: sec, ...FORMAT_SECTION_META[sec], rules: map.get(sec)! }))
  }, [filteredRules])

  const profileNameOf = (id: string | null | undefined, fallback: string) =>
    id ? allProfiles.find(profile => profile.id === id)?.name ?? id : fallback
  const renameInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!renaming) return
    const input = renameInputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [renaming])

  const failed = !!status.failed && !!status.message
  const feedback = status.message || detectEvidence || lastRunFallbackNotice || selectedProfile.description || 'Hover or focus a rule to inspect affected preview lines and a Before / After snippet.'

  return (
    <div className="sql-fmt-studio" ref={studioRootRef} data-sql-fmt-studio>
      {/* ── Profile Bar ── */}
      <section className="sql-fmt-profile-bar" aria-label="Formatting profile bar">
        <div className="sql-fmt-profile-row">
          <div className="sql-fmt-profile-picker">
            <label htmlFor="sql-fmt-profile-select" className="sql-fmt-field-label">Profile</label>
            <select
              ref={profileSelectRef}
              id="sql-fmt-profile-select"
              className="ui-field sql-fmt-profile-select"
              title={selectedProfile.name}
              value={selectedProfile.id}
              onChange={event => { setSelectedProfileId(event.target.value); clearFailure(); setRenaming(false); setCreating(false) }}
            >
              <optgroup label="Built-in Profiles">
                {BUILT_IN_FORMAT_PROFILES.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </optgroup>
              {profilesState.customProfiles.length > 0 && (
                <optgroup label="Custom Profiles">
                  {profilesState.customProfiles.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </optgroup>
              )}
            </select>
            <span className="sql-fmt-meta-pill" title={`Schema baseVersion v${selectedProfile.baseVersion}`}>
              v{selectedProfile.baseVersion}
            </span>
            {isBuiltIn && (
              <span className="sql-fmt-meta-pill" title="Editing any rule creates a custom profile extending this built-in">
                Built-in
              </span>
            )}
            {!inUse && (
              <span className="sql-fmt-meta-pill" title="No default below uses this profile yet, so formatting does not follow it">
                Not in use
              </span>
            )}
            <span className="sql-fmt-meta-pill" title={`Inheritance chain: ${resolvedProfile.inheritanceChain.join(' → ')}`}>
              {overrideDiff ? `${overrideDiff.totalOverrides} override${overrideDiff.totalOverrides === 1 ? '' : 's'}` : 'Invalid base profile'}
            </span>
            <span className="sql-fmt-meta-pill" title="Profile edits and scoped defaults save immediately. Engine Behavior settings below apply on OK.">
              Saved immediately
            </span>
          </div>

          <div className="sql-fmt-profile-actions">
            <StateChipPopover
              open={creating}
              onOpenChange={next => { setCreating(next); if (next) setRenaming(false) }}
              tone="info"
              placement="below"
              align="start"
              dismissOnModal={false}
              autoFocusPopover
              triggerButton={{ variant: 'secondary', size: 'dense' }}
              triggerContent={<><Icon name="add" /><span>New</span></>}
              popoverClassName="sql-fmt-name-popover"
              popoverAriaLabel="Create formatting profile"
            >
              {dismiss => (
                <div className="sql-fmt-inline-form">
                  <input
                    type="text"
                    className="ui-field sql-fmt-inline-input"
                    maxLength={maxNameLength}
                    value={newProfileName}
                    placeholder="New profile name…"
                    aria-label="New Profile Name"
                    aria-describedby="sql-fmt-new-name-length"
                    onChange={event => setNewProfileName(event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void handleCreateProfile(dismiss) } }}
                  />
                  <NameLength id="sql-fmt-new-name-length" length={newProfileName.length} />
                  <button type="button" className="ui-button primary" data-control-size="dense" onClick={() => void handleCreateProfile(dismiss)}>
                    Create
                  </button>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={dismiss}>
                    Cancel
                  </button>
                </div>
              )}
            </StateChipPopover>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => void handleDuplicateProfile()}>
              <Icon name="copy" /><span>Duplicate</span>
            </button>
            <StateChipPopover
              open={renaming}
              onOpenChange={next => {
                if (next) { setRenameText(selectedProfile.name); setCreating(false) }
                setRenaming(next)
              }}
              tone="info"
              placement="below"
              align="start"
              dismissOnModal={false}
              autoFocusPopover
              triggerDisabled={isBuiltIn}
              triggerButton={{ variant: 'secondary', size: 'dense' }}
              triggerContent={<><Icon name="edit" /><span>Rename</span></>}
              popoverClassName="sql-fmt-name-popover"
              popoverAriaLabel="Rename formatting profile"
            >
              {dismiss => (
                <div className="sql-fmt-inline-form">
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="ui-field sql-fmt-inline-input"
                    maxLength={maxNameLength}
                    value={renameText}
                    placeholder="Rename profile…"
                    aria-label="Rename Profile"
                    aria-describedby="sql-fmt-rename-length"
                    onChange={event => setRenameText(event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void handleRenameProfile(dismiss) } }}
                  />
                  <NameLength id="sql-fmt-rename-length" length={renameText.length} />
                  <button type="button" className="ui-button primary" data-control-size="dense" onClick={() => void handleRenameProfile(dismiss)}>
                    Save Name
                  </button>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={dismiss}>
                    Cancel
                  </button>
                </div>
              )}
            </StateChipPopover>
            <StateChipPopover
              open={confirmingDelete}
              onOpenChange={next => {
                if (next) { setCreating(false); setRenaming(false) }
                setConfirmingDelete(next)
              }}
              tone="warning"
              placement="below"
              align="start"
              dismissOnModal={false}
              autoFocusPopover
              triggerDisabled={isBuiltIn}
              triggerButton={{ variant: 'secondary', size: 'dense' }}
              triggerContent={<><Icon name="trash" /><span>Delete</span></>}
              popoverClassName="sql-fmt-name-popover"
              popoverAriaLabel="Confirm delete formatting profile"
            >
              {dismiss => (
                <div className="sql-fmt-inline-form">
                  <span className="sql-fmt-confirm-text">Delete &ldquo;{selectedProfile.name}&rdquo;?</span>
                  <button type="button" className="ui-button danger" data-control-size="dense" onClick={() => void handleDeleteProfile()}>
                    Confirm Delete
                  </button>
                  <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" data-autofocus onClick={dismiss}>
                    Cancel
                  </button>
                </div>
              )}
            </StateChipPopover>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => void handleImportProfile()}>
              Import…
            </button>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={() => void handleExportProfile()}>
              Export…
            </button>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" title="Scan SQL tokens to detect indentation, casing, and layout (never infers Rewrite rules)" onClick={() => void handleDetectStyle()}>
              <Icon name="zap" /><span>Detect Style</span>
            </button>
          </div>
        </div>

        <div className="sql-fmt-profile-row sql-fmt-profile-subrow">
          <div className="sql-fmt-extends-group">
            <label htmlFor="sql-fmt-extends-select" className="sql-fmt-field-label">Extends</label>
            <select
              id="sql-fmt-extends-select"
              className="ui-field sql-fmt-compact-select sql-fmt-extends-select"
              disabled={isBuiltIn}
              title={profileNameOf(selectedProfile.extends, 'Calm Pro Defaults (Root)')}
              value={selectedProfile.extends ?? ''}
              onChange={event => handleExtendsChange(event.target.value)}
            >
              <option value="">Calm Pro Defaults (Root)</option>
              {baseChoices.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <span className="sql-fmt-chain-text" title={resolvedProfile.inheritanceChain.join(' → ')}>
              Chain: {resolvedProfile.inheritanceChain.join(' > ')}
            </span>
          </div>

          <span className="sql-fmt-scope-active" title={`${scopedResolution.name} (${scopedResolution.source})\nResolution order: Folder → Connection → Dialect → Global`}>
            Active ({previewDialect === 'bigquery' ? 'BQ' : 'T-SQL'}): <strong>{scopedResolution.name}</strong> ({scopedResolution.source})
          </span>

          <div className="sql-fmt-trust-group">
            <StateChipPopover
              open={trustPopoverOpen}
              onOpenChange={setTrustPopoverOpen}
              autoFocusOnKeyboard
              tone={folderResolution?.found && (!folderResolution.trusted || Boolean(folderResolution.ignoredReason)) ? 'warning' : 'info'}
              placement="below"
              align="end"
              dismissOnModal={false}
              triggerClassName="chip sql-fmt-trust-chip"
              triggerTitle="Manage Trusted SQL Formatting Folders"
              triggerContent={
                <>
                  <Icon name={folderResolution?.found && (!folderResolution.trusted || Boolean(folderResolution.ignoredReason)) ? 'lock' : 'workspace-trusted'} />
                  <span>Folder Trust ({trustedFolders.length})</span>
                </>
              }
              popoverClassName="sql-fmt-trust-popover"
              popoverAriaLabel="SQL Folder Trust"
            >
              <div ref={trustHeadingRef} className="sql-fmt-report-head" tabIndex={-1} data-autofocus>
                <strong>.varia-format.json Folder Trust</strong>
              </div>
              <p className="sql-fmt-trust-note">
                Folders default to untrusted. Untrusted folders ignore <code>.varia-format.json</code> only — your own profiles and Rewrite rules are never restricted.
              </p>
              {folderResolution?.found && folderResolution.ignoredReason === 'untrusted' && folderResolution.configDir && (
                <div className="sql-fmt-trust-pending">
                  <div className="sql-fmt-trust-detail">
                    <span>Untrusted folder config (<code>untrusted</code>)</span>
                    <span className="sql-fmt-trust-path" title={folderResolution.configDir}>Folder: {folderResolution.configDir}</span>
                    {folderResolution.configPath && (
                      <span className="sql-fmt-trust-path" title={folderResolution.configPath}>File: {folderResolution.configPath}</span>
                    )}
                    {folderResolution.isAncestorDir && (
                      <span className="sql-fmt-trust-ancestor">Located in a parent folder above this script&apos;s directory.</span>
                    )}
                  </div>
                  <button type="button" className="ui-button primary" data-control-size="dense" onClick={event => void handleTrustActiveFolder(event.currentTarget)}>
                    Trust Folder
                  </button>
                </div>
              )}
              {folderResolution?.found && folderResolution.ignoredReason && folderResolution.ignoredReason !== 'untrusted' && (
                <div className="sql-fmt-trust-issue" data-ignored-reason={folderResolution.ignoredReason}>
                  <strong>
                    {folderResolution.trusted
                      ? `Trusted folder config ignored (${folderResolution.ignoredReason}) — falling back to scoped defaults`
                      : `Folder config ignored (${folderResolution.ignoredReason})`}
                  </strong>
                  {folderResolution.configDir && (
                    <span className="sql-fmt-trust-path" title={folderResolution.configDir}>Folder: {folderResolution.configDir}</span>
                  )}
                  {folderResolution.configPath && (
                    <span className="sql-fmt-trust-path" title={folderResolution.configPath}>File: {folderResolution.configPath}</span>
                  )}
                  {folderResolution.isAncestorDir && (
                    <span className="sql-fmt-trust-ancestor">Located in a parent folder above this script&apos;s directory.</span>
                  )}
                  {folderResolution.error && <p className="sql-fmt-report-abort">{folderResolution.error}</p>}
                </div>
              )}
              {folderResolution && !folderResolution.found && (folderResolution.ignoredReason === 'unsafePath' || folderResolution.ignoredReason === 'smokeRefused') && (
                <p className="sql-fmt-trust-note" data-location-status={folderResolution.ignoredReason}>
                  {folderResolution.ignoredReason === 'smokeRefused'
                    ? 'Folder configuration lookup is disabled in smoke-test mode.'
                    : (folderResolution.error ?? 'Folder configuration lookup is skipped for temporary, sticky, or network locations.')}
                </p>
              )}
              {trustedFolders.length === 0 ? (
                <p className="sql-fmt-report-empty">No folders are currently trusted.</p>
              ) : (
                <ul className="sql-fmt-trust-list">
                  {trustedFolders.map(entry => (
                    <li key={entry.canonicalRoot}>
                      <span className="sql-fmt-trust-path" title={entry.canonicalRoot}>{entry.canonicalRoot}</span>
                      <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={event => void handleRevokeFolder(entry.canonicalRoot, event.currentTarget)}>
                        Revoke
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </StateChipPopover>
          </div>
        </div>

        <div className="sql-fmt-class-toggles" role="group" aria-labelledby={classesId}>
          <span id={classesId} className="sql-fmt-field-label">Rule classes in this profile</span>
          {styleClasses.map(cls => {
            const badge = STYLE_CLASS_BADGES[cls]
            return (
              <span key={cls} className="sql-fmt-class-toggle" title={`Turns every ${badge.label} rule of this profile on or off`}>
                <Switch id={`sql-fmt-class-${cls}`} checked={resolvedProfile.enabledClasses[cls]} onChange={() => handleToggleClass(cls)} />
                <label htmlFor={`sql-fmt-class-${cls}`}>{badge.label} <span className="sql-fmt-class-tag" aria-hidden="true">[{badge.short}]</span></label>
              </span>
            )
          })}
        </div>

        {/* ── Scoped Defaults Strip ── */}
        <div className="sql-fmt-scopes-strip" aria-label="Scoped formatting defaults">
          <div className="sql-fmt-scope-item">
            <span className="sql-fmt-scope-label">Global</span>
            <select
              className="ui-field sql-fmt-tiny-select"
              data-control-size="dense"
              aria-label="Global Default Formatting Profile"
              title={profileNameOf(profilesState.defaults.global, 'Built-in fallback')}
              value={profilesState.defaults.global ?? ''}
              onChange={event => void handleSetScope('global', event.target.value || null)}
            >
              <option value="">Built-in fallback</option>
              {allProfiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button type="button" className="ui-button icon-button" data-control-size="dense" title="Clear / Inherit Global Default" aria-label="Clear Global Default" disabled={profilesState.defaults.global === null} onClick={event => void handleSetScope('global', null, undefined, event.currentTarget)}>
              <Icon name="close" />
            </button>
          </div>

          <div className="sql-fmt-scope-item" data-default-for="tsql">
            <span className="sql-fmt-scope-label">T-SQL</span>
            <select
              className="ui-field sql-fmt-tiny-select"
              data-control-size="dense"
              aria-label="T-SQL Default Formatting Profile"
              title={profileNameOf(profilesState.defaults.dialect.tsql, `Inherit (${profileNameOf(profilesState.defaults.global, 'Varia Calm Pro')})`)}
              value={profilesState.defaults.dialect.tsql ?? ''}
              onChange={event => void handleSetScope('dialect', event.target.value || null, 'tsql')}
            >
              <option value="">Inherit ({profilesState.defaults.global ?? 'varia-calm'})</option>
              {allProfiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button type="button" className="ui-button icon-button" data-control-size="dense" title="Clear / Inherit T-SQL Default" aria-label="Clear T-SQL Default" disabled={profilesState.defaults.dialect.tsql === null} onClick={event => void handleSetScope('dialect', null, 'tsql', event.currentTarget)}>
              <Icon name="close" />
            </button>
          </div>

          <div className="sql-fmt-scope-item" data-default-for="bigquery">
            <span className="sql-fmt-scope-label">BigQuery</span>
            <select
              className="ui-field sql-fmt-tiny-select"
              data-control-size="dense"
              aria-label="BigQuery Default Formatting Profile"
              title={profileNameOf(profilesState.defaults.dialect.bigquery, `Inherit (${profileNameOf(profilesState.defaults.global, 'Varia Calm Pro')})`)}
              value={profilesState.defaults.dialect.bigquery ?? ''}
              onChange={event => void handleSetScope('dialect', event.target.value || null, 'bigquery')}
            >
              <option value="">Inherit ({profilesState.defaults.global ?? 'varia-calm'})</option>
              {allProfiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button type="button" className="ui-button icon-button" data-control-size="dense" title="Clear / Inherit BigQuery Default" aria-label="Clear BigQuery Default" disabled={profilesState.defaults.dialect.bigquery === null} onClick={event => void handleSetScope('dialect', null, 'bigquery', event.currentTarget)}>
              <Icon name="close" />
            </button>
          </div>

          {activeConnectionKey && (
            <div className="sql-fmt-scope-item">
              <span className="sql-fmt-scope-label" title={activeConnectionLabel ?? ''}>Connection</span>
              <select
                className="ui-field sql-fmt-tiny-select"
                data-control-size="dense"
                aria-label="Connection Default Formatting Profile"
                title={profileNameOf(profilesState.defaults.connections[activeConnectionKey], 'Inherit')}
                value={profilesState.defaults.connections[activeConnectionKey] ?? ''}
                onChange={event => void handleSetScope('connection', event.target.value || null)}
              >
                <option value="">Inherit</option>
                {allProfiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <button type="button" className="ui-button icon-button" data-control-size="dense" title="Clear / Inherit Connection Default" aria-label="Clear Connection Default" disabled={!profilesState.defaults.connections[activeConnectionKey]} onClick={event => void handleSetScope('connection', null, undefined, event.currentTarget)}>
                <Icon name="close" />
              </button>
            </div>
          )}
        </div>
      </section>

      {/* ── Filter Toolbar ── */}
      <div className="sql-fmt-toolbar" role="toolbar" aria-label="Formatting rules filter toolbar">
        <Segmented id={tierId} label="Rule Tier" value={tier} onChange={value => setTier(value as typeof tier)}
          segments={[{ value: 'essentials', label: 'Essentials 12' }, { value: 'all', label: `Show All ${FORMAT_RULES.length}` }]} />

        <div className="sql-fmt-filter-right">
          <select
            className="ui-field sql-fmt-tiny-select"
            data-control-size="dense"
            aria-label="Filter Rules by Dialect"
            value={dialectFilter}
            onChange={event => {
              const next = event.target.value as DialectFilter
              setDialectFilter(next)
              if (next === 'tsql' || next === 'bigquery') setPreviewDialect(next)
            }}
          >
            <option value="all">Dialect: All</option>
            <option value="tsql">Dialect: T-SQL</option>
            <option value="bigquery">Dialect: BigQuery</option>
          </select>

          <select
            className="ui-field sql-fmt-tiny-select"
            data-control-size="dense"
            aria-label="Filter Rules by Style Class"
            value={classFilter}
            onChange={event => setClassFilter(event.target.value as ClassFilter)}
          >
            <option value="all">Class: All</option>
            <option value="layout">Layout [L]</option>
            <option value="casing">Casing [C]</option>
            <option value="normalize">Normalize [N]</option>
            <option value="rewrite">Rewrite [R]</option>
          </select>

          <button
            ref={modifiedChipRef}
            type="button"
            className="chip"
            data-plain=""
            aria-pressed={modifiedOnly}
            title="Show only rules overriding this profile's extends base"
            onClick={() => setModifiedOnly(v => !v)}
          >
            {modifiedOnly && <Icon name="check" />}<span>Mod {overrideDiff?.overriddenOptionKeys.length ?? '—'}</span>
          </button>

          <SearchField
            className="sql-fmt-search"
            label="Search Formatting Rules"
            placeholder="Filter rules"
            value={ruleSearch}
            onChange={setRuleSearch}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
              }
            }}
          />
        </div>
      </div>

      {/* Fixed-height feedback line (zero shift) */}
      <div className="sql-fmt-feedback-strip">
        <span className="sql-fmt-feedback-text" title={feedback} data-tone={failed ? 'error' : undefined}>
          <span role="status">{failed ? '' : feedback}</span>
          {failed && <span role="alert"><Icon name="error" />{feedback}</span>}
        </span>
        {autoClonedProfile && autoClonedProfile.id === selectedProfile.id && (
          <button
            type="button"
            className="ui-button sql-fmt-promote-btn"
            data-control-variant="secondary"
            data-control-size="dense"
            onClick={event => void handleSetScope('dialect', autoClonedProfile.id, previewDialect, event.currentTarget)}
          >
            Set as {previewDialect === 'bigquery' ? 'BigQuery' : 'T-SQL'} Default
          </button>
        )}
      </div>

      {/* ── Main Two-Column Studio Workspace ── */}
      <div className="sql-fmt-workspace">
        <div className="sql-fmt-rules-pane" role="region" aria-label="Formatting rules list">
          {groupedRules.length === 0 ? (
            <p className="sql-fmt-empty">No formatting rules match the current filters.</p>
          ) : (
            groupedRules.map(group => (
              <section key={group.section} className="sql-fmt-section">
                <header className="sql-fmt-section-head">
                  <h5>{group.label}</h5>
                  <span>{group.rules.length}</span>
                </header>
                <div className="sql-fmt-rule-list">
                  {group.rules.map(meta => {
                    const rawValue = resolvedProfile.options[meta.key]
                    const split = meta.splitSupported && isDialectSplit(rawValue as DialectValue<unknown>)
                    const enablement = evaluateRuleEnablement(meta, resolvedProfile.options, resolvedProfile.enabledClasses, dialectFilter)
                    const modified = isRuleModifiedFromBase(selectedProfile, meta.key, rawValue, allProfiles)

                    return (
                      <StudioRuleRow
                        key={meta.key}
                        meta={meta}
                        profileId={selectedProfile.id}
                        profileExtends={selectedProfile.extends}
                        isBuiltIn={isBuiltIn}
                        rawValue={rawValue}
                        split={split}
                        enabled={enablement.enabled}
                        disabledReason={enablement.disabledReason}
                        scopePill={enablement.scopePill}
                        tsqlEnabled={enablement.enabledDialects.includes('tsql')}
                        bqEnabled={enablement.enabledDialects.includes('bigquery')}
                        modified={modified}
                        onRuleChange={stableOnRuleChange}
                        onNotice={setStatusMessage}
                        onToggleSplit={stableOnToggleSplit}
                        onResetRule={stableOnResetRule}
                        onHoverEnter={stableOnHoverEnter}
                        onHoverLeave={stableOnHoverLeave}
                        onFocusEnter={stableOnFocusEnter}
                        onFocusLeave={stableOnFocusLeave}
                      />
                    )
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        <SqlFormattingPreview
          dialect={previewDialect}
          activeEditorDialect={activeSqlDoc ? activeEditorDialect : undefined}
          onDialectChange={setPreviewDialect}
          options={resolvedProfile.options}
          enabledClasses={resolvedProfile.enabledClasses}
          behavior={behavior}
          baseVersion={selectedProfile.baseVersion}
          profileName={selectedProfile.name}
          hoveredRule={pointedRule ?? ruleWithFocus}
          activeEditorModel={activeSqlDoc ? activeModel : undefined}
          activeEditorDocId={activeSqlDoc?.id}
          activeEditorConnectionId={activeSqlDoc && activeConnectionLive ? activeSqlDoc.connectionId : undefined}
          activeEditorDatabase={activeSqlDoc && activeConnectionLive ? activeSqlDoc.database : undefined}
          editorRulerColumn={editorRulerColumn}
          theme={theme}
          lastRunReport={lastRunReport}
          detectSourceRef={detectSourceRef}
          onApplyToEditor={activeSqlDoc ? handleApplyToEditor : undefined}
        />
      </div>

      {pendingRewriteConfirm && (
        <div
          className="sql-fmt-confirm-backdrop"
          data-studio-rewrite-confirm="true"
          onPointerDown={event => {
            if (event.target === event.currentTarget) {
              event.preventDefault()
              event.stopPropagation()
              rewriteApplyBtnRef.current?.focus()
            }
          }}
          onMouseDown={event => {
            if (event.target === event.currentTarget) {
              event.preventDefault()
              event.stopPropagation()
              rewriteApplyBtnRef.current?.focus()
            }
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              event.nativeEvent.stopPropagation()
              event.nativeEvent.stopImmediatePropagation?.()
              closeRewriteConfirm(false)
            }
          }}
        >
          <div
            className="sql-fmt-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="sql-fmt-rewrite-confirm-title"
            tabIndex={-1}
            onKeyDown={event => {
              if (event.key === 'Tab') {
                trapFocus(event)
                event.stopPropagation()
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                event.nativeEvent.stopPropagation()
                event.nativeEvent.stopImmediatePropagation?.()
                closeRewriteConfirm(false)
                return
              }
              if (event.key === 'Enter') {
                event.stopPropagation()
                if (!(isElement(event.target) && event.target.tagName === 'BUTTON')) event.preventDefault()
              }
            }}
          >
            <h4 id="sql-fmt-rewrite-confirm-title" className="sql-fmt-confirm-title">
              Apply {pendingRewriteConfirm.request.rewriteCount} Rewrite change{pendingRewriteConfirm.request.rewriteCount === 1 ? '' : 's'}?
            </h4>
            <p className="sql-fmt-confirm-desc">
              Profile &ldquo;{pendingRewriteConfirm.request.profileName}&rdquo; includes Rewrite rules — inspect the preview below before applying.
            </p>
            <ul className="sql-fmt-confirm-hunks" tabIndex={0} aria-label="Rewrite diff preview">
              {pendingRewriteConfirm.request.selectedHunks.slice(0, 6).map((entry, idx) => {
                const lineNo = entry.newLine ?? entry.oldLine ?? 0
                const sign = entry.kind === 'added' ? '+' : '-'
                const ruleSummary = entry.attributedRules
                  .slice(0, 2)
                  .map(k => FORMAT_RULE_UI_BY_KEY[k]?.label ?? k)
                  .join(', ')
                const trimmed = entry.text.trim()
                const snippet = trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed
                return (
                  <li key={`${entry.kind}-${lineNo}-${idx}`} className={`sql-fmt-confirm-hunk is-${entry.kind}`}>
                    <code>L{lineNo} {sign} {snippet || '(blank)'}</code>
                    {ruleSummary && <span className="sql-fmt-confirm-rule">{ruleSummary}</span>}
                  </li>
                )
              })}
              {(pendingRewriteConfirm.request.selectedHunks.length > 6 || pendingRewriteConfirm.request.otherFormattingChanges > 0) && (
                <li className="sql-fmt-confirm-summary">
                  …and {[
                    pendingRewriteConfirm.request.selectedHunks.length > 6
                      ? `${pendingRewriteConfirm.request.selectedHunks.length - 6} more ${pendingRewriteConfirm.request.hasAttributedRewrite ? 'rewrite' : 'changed'} line${pendingRewriteConfirm.request.selectedHunks.length - 6 === 1 ? '' : 's'}`
                      : '',
                    pendingRewriteConfirm.request.otherFormattingChanges > 0
                      ? `${pendingRewriteConfirm.request.otherFormattingChanges} other formatting change${pendingRewriteConfirm.request.otherFormattingChanges === 1 ? '' : 's'}`
                      : ''
                  ].filter(Boolean).join(' and ')}
                </li>
              )}
            </ul>
            <DialogFooter trailing={<>
              <button
                ref={rewriteApplyBtnRef}
                type="button"
                className="ui-button primary"
                onClick={() => closeRewriteConfirm(true)}
              >
                Apply Rewrite Changes
              </button>
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                onClick={() => closeRewriteConfirm(false)}
              >
                Cancel
              </button>
            </>} />
          </div>
        </div>
      )}
    </div>
  )
}
