// Embedded Calm Pro Monaco T-SQL editor field for SSIS native editors (Execute SQL, Lookup, OLE DB Source).
// Inherits Varia's full Tools -> Options -> Editor & Advanced Monaco settings (updating live), binds to Varia's
// SQL Language / Indexer IntelliSense when matched to an active SQL Workbench connection (without auto-connecting),
// and flex-fills its resizable/maximizable OS DialogWindow container cleanly.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { LanguageDiagnostic } from '../../../../shared/language-service'
import { normalizeSsisServerName, type SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import { typeScale } from '../../../../shared/theme/metrics'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import { registerSqlModel, unregisterSqlModel } from '../../explorer/peek-editor'
import { editorFontFamily } from '../../fonts'
import Icon from '../../Icon'
import { sqlDiagnosticDebounceMs } from '../../languages/SqlDiagnosticsService'
import { isLiveConnection } from '../../services/connection-availability'
import type { LiveConnection } from '../../services/connections'
import { settingsDocumentOptions } from '../../services/documents'

export const ssisSqlDiagnosticOwner = 'varia.ssis.sql.diagnostics'

export interface SsisSqlConnectionTarget {
  readonly name?: string
  readonly server?: string
  readonly database?: string
  readonly isSqlServerTarget?: boolean
  readonly integratedSecurity?: boolean
  readonly userId?: string
}

export interface MatchedSqlWorkbenchSession {
  readonly connection: LiveConnection
  readonly database?: string
}

export interface MonacoSqlFieldProps {
  readonly value: string
  readonly onChange: (next: string) => void
  readonly ariaLabel: string
  /** Optional minimum editor height in px (defaults to 240); the container flex-grows to fill resizable/maximized dialogs. */
  readonly height?: number
  readonly readOnly?: boolean
  readonly placeholder?: string
  /** Selected SSIS Connection Manager used to match an existing live SQL Workbench session for IntelliSense. */
  readonly connection?: SsisConnectionManagerView
  /** Explicit connection target overrides (server/database/auth) when not passing a full Connection Manager view. */
  readonly connectionTarget?: SsisSqlConnectionTarget
  /** Optional display label for the selected connection manager. */
  readonly connectionName?: string
}

const emptyConnections: readonly LiveConnection[] = []
const noopSubscribe = () => () => {}

/**
 * Matches an SSIS Connection Manager target against currently connected SQL Workbench sessions without ever
 * opening a new connection. Prefers an exact database & auth match when multiple connections share a server.
 */
export function matchLiveSqlWorkbenchConnection(
  target: SsisSqlConnectionTarget | undefined,
  liveConnections: readonly LiveConnection[]
): MatchedSqlWorkbenchSession | undefined {
  if (!target || target.isSqlServerTarget === false) return undefined
  const rawServer = target.server?.trim()
  if (!rawServer) return undefined
  const wantServer = normalizeSsisServerName(rawServer)
  if (!wantServer) return undefined

  const candidates = liveConnections.filter(conn =>
    isLiveConnection(conn)
    && conn.options.provider !== 'bigquery'
    && normalizeSsisServerName(conn.options.server) === wantServer
  )
  if (candidates.length === 0) return undefined

  const wantDb = target.database?.trim().toLowerCase() ?? ''
  const wantUser = target.userId?.trim().toLowerCase() ?? ''

  const authMatched = candidates.filter(conn => {
    if (conn.options.provider === 'bigquery') return false
    if (target.integratedSecurity === true) {
      return conn.options.authentication === 'windows'
    }
    if (target.integratedSecurity === false) {
      if (conn.options.authentication !== 'sql') return false
      if (wantUser) return (conn.options.username?.trim().toLowerCase() ?? '') === wantUser
      return true
    }
    if (wantUser) {
      return conn.options.authentication === 'sql' && (conn.options.username?.trim().toLowerCase() ?? '') === wantUser
    }
    return true
  })
  if (authMatched.length === 0) return undefined

  let best = authMatched[0]!
  let bestScore = -1
  for (const conn of authMatched) {
    let score = 0
    if (wantDb && conn.database.trim().toLowerCase() === wantDb) score += 4
    if (conn.options.provider !== 'bigquery') {
      if (target.integratedSecurity === true && conn.options.authentication === 'windows') score += 2
      else if (target.integratedSecurity === false && conn.options.authentication === 'sql') {
        score += 1
        if (wantUser && (conn.options.username?.trim().toLowerCase() ?? '') === wantUser) score += 2
      }
    }
    if (score > bestScore) {
      bestScore = score
      best = conn
    }
  }

  const database = target.database?.trim() || best.database?.trim() || undefined
  return { connection: best, ...(database ? { database } : {}) }
}

function resolveConnectionTarget(
  connection?: SsisConnectionManagerView,
  connectionTarget?: SsisSqlConnectionTarget
): SsisSqlConnectionTarget | undefined {
  if (connectionTarget) {
    return {
      name: connectionTarget.name ?? connection?.name,
      server: connectionTarget.server ?? connection?.parsedFields.server,
      database: connectionTarget.database ?? connection?.parsedFields.database,
      isSqlServerTarget: connectionTarget.isSqlServerTarget ?? connection?.isSqlServerTarget,
      integratedSecurity: connectionTarget.integratedSecurity ?? connection?.parsedFields.integratedSecurity,
      userId: connectionTarget.userId ?? connection?.parsedFields.userId
    }
  }
  if (!connection) return undefined
  return {
    name: connection.name,
    server: connection.parsedFields.server,
    database: connection.parsedFields.database,
    isSqlServerTarget: connection.isSqlServerTarget,
    integratedSecurity: connection.parsedFields.integratedSecurity,
    userId: connection.parsedFields.userId
  }
}

function toMarkerData(
  monacoApi: typeof Monaco,
  model: Monaco.editor.ITextModel,
  item: LanguageDiagnostic,
  version: number
): Monaco.editor.IMarkerData[] {
  const { start, end } = item.range
  if (
    start.line < 0
    || end.line < start.line
    || end.line >= model.getLineCount()
    || start.character < 0
    || end.character < 0
    || start.character > model.getLineMaxColumn(start.line + 1) - 1
    || end.character > model.getLineMaxColumn(end.line + 1) - 1
    || (start.line === end.line && end.character < start.character)
  ) return []
  const severity = [
    monacoApi.MarkerSeverity.Error,
    monacoApi.MarkerSeverity.Warning,
    monacoApi.MarkerSeverity.Info,
    monacoApi.MarkerSeverity.Hint
  ][item.severity - 1]
  if (!severity) return []
  return [{
    startLineNumber: start.line + 1,
    startColumn: start.character + 1,
    endLineNumber: end.line + 1,
    endColumn: end.character + 1,
    message: item.message,
    severity,
    modelVersionId: version,
    ...(item.code ? { code: item.code } : {}),
    source: item.source
  }]
}

function fallbackEditorOptions(): Monaco.editor.IStandaloneEditorConstructionOptions {
  return {
    fontFamily: editorFontFamily,
    fontSize: typeScale.sm.size,
    lineHeight: typeScale.sm.line,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderLineHighlight: 'line',
    wordWrap: 'on',
    lineNumbers: 'on',
    folding: true,
    automaticLayout: true
  }
}

export default function MonacoSqlField({
  value,
  onChange,
  ariaLabel,
  height = 240,
  readOnly = false,
  placeholder = 'SELECT ...',
  connection,
  connectionTarget,
  connectionName
}: MonacoSqlFieldProps) {
  const workbench = useOptionalWorkbench()
  const monacoApi = workbench?.monaco
  const editorOptionsService = workbench?.editorOptions
  const settingsService = workbench?.settings
  const connectionsService = workbench?.connections
  const sqlLanguageService = workbench?.sqlLanguage

  const connectionsSnapshot = useSyncExternalStore(
    connectionsService ? listener => connectionsService.subscribe(listener) : noopSubscribe,
    () => connectionsService ? connectionsService.getSnapshot() : emptyConnections,
    () => emptyConnections
  )

  const effectiveTarget = useMemo(
    () => resolveConnectionTarget(connection, connectionTarget),
    [connection, connectionTarget]
  )
  const matchedSession = useMemo(
    () => matchLiveSqlWorkbenchConnection(effectiveTarget, connectionsSnapshot),
    [effectiveTarget, connectionsSnapshot]
  )
  const displayConnName = connectionName ?? effectiveTarget?.name

  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const [activeModel, setActiveModel] = useState<Monaco.editor.ITextModel | null>(null)
  const docIdRef = useRef<string>(crypto.randomUUID())
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const suppressRef = useRef(false)
  const latestValueRef = useRef(value)
  latestValueRef.current = value
  const readOnlyRef = useRef(readOnly)
  readOnlyRef.current = readOnly
  const ariaLabelRef = useRef(ariaLabel)
  ariaLabelRef.current = ariaLabel

  useEffect(() => {
    const container = hostRef.current
    if (!container || !monacoApi?.editor) return

    const ownerDoc = container.ownerDocument
    const ownerWin = ownerDoc.defaultView
    const overflow = ownerDoc.createElement('div')
    overflow.className = 'monaco-editor editor-overflow-widgets ssis-modal-overflow-widgets'
    ownerDoc.body.appendChild(overflow)

    const documentId = docIdRef.current
    const uri = monacoApi.Uri.parse(`varia-sql://ssis/${documentId}`)
    const model = monacoApi.editor.createModel(latestValueRef.current, 'sql', uri)
    modelRef.current = model
    setActiveModel(model)

    const applyModelOptions = () => {
      if (!settingsService || model.isDisposed?.()) return
      model.updateOptions(settingsDocumentOptions(() => settingsService.getSnapshot().values).modelOptions())
    }
    applyModelOptions()
    const unsubSettings = settingsService?.subscribe?.(applyModelOptions)

    const initialOptions = editorOptionsService?.monacoOptions
      ? editorOptionsService.monacoOptions()
      : fallbackEditorOptions()

    const instance = monacoApi.editor.create(container, {
      ...initialOptions,
      model,
      theme: 'varia',
      overflowWidgetsDomNode: overflow,
      fixedOverflowWidgets: true,
      fontFamily: editorFontFamily,
      automaticLayout: true,
      comments: { insertSpace: false, ignoreEmptyLines: true },
      contextmenu: false,
      selectionClipboard: false,
      overtypeCursorStyle: 'block',
      readOnly: readOnlyRef.current,
      ariaLabel: ariaLabelRef.current
    })
    editorRef.current = instance
    overflow.setAttribute('data-query-editor-id', instance.getId())

    // Subscribe to live Tools -> Options -> Editor & Advanced Monaco changes.
    const optionsBinding = editorOptionsService?.bindEditor?.(instance)

    // Keep overflow widgets (suggest, hover, parameter hints, find) styled with the editor's active theme/HC classes.
    const MutationObs = ownerWin?.MutationObserver ?? globalThis.MutationObserver
    const syncOverflowClasses = () => {
      overflow.className = `${instance.getDomNode()?.className ?? 'monaco-editor'} editor-overflow-widgets ssis-modal-overflow-widgets`
    }
    let classObserver: MutationObserver | undefined
    if (typeof MutationObs === 'function') {
      classObserver = new MutationObs(syncOverflowClasses)
      const view = instance.getDomNode()
      if (view) classObserver.observe(view, { attributes: true, attributeFilter: ['class'] })
    }
    syncOverflowClasses()

    // Ensure immediate layout updates when the OS dialog window is resized or maximized.
    const ResizeObs = ownerWin?.ResizeObserver ?? globalThis.ResizeObserver
    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObs === 'function') {
      resizeObserver = new ResizeObs(() => { instance.layout() })
      resizeObserver.observe(container)
    }

    const contentSub = model.onDidChangeContent(() => {
      if (suppressRef.current) return
      onChangeRef.current(model.getValue())
    })

    return () => {
      unregisterSqlModel(model)
      sqlLanguageService?.reconcile?.()
      if (!model.isDisposed?.()) monacoApi.editor.setModelMarkers?.(model, ssisSqlDiagnosticOwner, [])
      contentSub.dispose()
      resizeObserver?.disconnect()
      classObserver?.disconnect()
      optionsBinding?.dispose()
      unsubSettings?.()
      instance.dispose()
      editorRef.current = null
      if (!model.isDisposed?.()) model.dispose()
      modelRef.current = null
      setActiveModel(current => current === model ? null : current)
      overflow.remove()
    }
  }, [monacoApi, editorOptionsService, settingsService])

  // Keep readOnly and ariaLabel synchronized without tearing down the editor or losing undo history.
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly })
  }, [readOnly])

  useEffect(() => {
    editorRef.current?.updateOptions({ ariaLabel })
  }, [ariaLabel])

  // Synchronize external value updates (e.g. expression or template apply) without resetting cursor during typing.
  useEffect(() => {
    const model = modelRef.current
    if (!model || model.isDisposed?.()) return
    if (model.getValue() === value) return
    suppressRef.current = true
    try {
      model.setValue(value)
    } finally {
      suppressRef.current = false
    }
  }, [value])

  // Bind/unbind the Monaco model to Varia's SQL Language / Indexer IntelliSense & live diagnostics when matched.
  const matchedConnectionId = matchedSession?.connection.id
  const matchedGeneration = matchedSession?.connection.generation
  const matchedDatabase = matchedSession?.database

  useEffect(() => {
    const model = activeModel
    if (!model || model.isDisposed?.()) return

    if (!matchedConnectionId) {
      unregisterSqlModel(model)
      sqlLanguageService?.reconcile?.()
      monacoApi?.editor?.setModelMarkers?.(model, ssisSqlDiagnosticOwner, [])
      return
    }

    registerSqlModel(model, {
      documentId: docIdRef.current,
      connectionId: matchedConnectionId,
      ...(matchedDatabase ? { database: matchedDatabase } : {}),
      editable: true
    })
    sqlLanguageService?.reconcile?.()

    if (!monacoApi?.editor?.setModelMarkers || !sqlLanguageService?.diagnostics) {
      return () => {
        unregisterSqlModel(model)
        sqlLanguageService?.reconcile?.()
        if (!model.isDisposed?.()) monacoApi?.editor?.setModelMarkers?.(model, ssisSqlDiagnosticOwner, [])
      }
    }

    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    const readErrorChecking = () =>
      settingsService?.get
        ? settingsService.get('textEditor.sql.errorChecking')
        : (settingsService?.getSnapshot?.().values?.['textEditor.sql.errorChecking'] ?? true)
    let lastErrorChecking = readErrorChecking()
    let lastLanguageSnapshot = sqlLanguageService.getSnapshot?.()

    const runDiagnostics = () => {
      if (disposed || model.isDisposed?.()) return
      controller?.abort()
      const enabled = readErrorChecking()
      if (!enabled || !model.getValue().trim()) {
        monacoApi.editor.setModelMarkers(model, ssisSqlDiagnosticOwner, [])
        return
      }
      const version = model.getVersionId()
      const nextController = new AbortController()
      controller = nextController
      const token: Monaco.CancellationToken = {
        get isCancellationRequested() { return nextController.signal.aborted },
        onCancellationRequested: listener => {
          const cancel = () => listener(undefined)
          nextController.signal.addEventListener('abort', cancel, { once: true })
          return { dispose: () => nextController.signal.removeEventListener('abort', cancel) }
        }
      }
      void sqlLanguageService.diagnostics(model, token).then(result => {
        if (disposed || nextController.signal.aborted || model.isDisposed?.() || model.getVersionId() !== version) return
        if (!result || result.version !== version) return
        const markers = result.items.flatMap(item => toMarkerData(monacoApi, model, item, version))
        monacoApi.editor.setModelMarkers(model, ssisSqlDiagnosticOwner, markers)
      }, () => {})
    }

    const schedule = () => {
      clearTimeout(timer)
      controller?.abort()
      timer = setTimeout(runDiagnostics, sqlDiagnosticDebounceMs)
    }

    const onSettingsChange = () => {
      const nextEnabled = readErrorChecking()
      if (nextEnabled === lastErrorChecking) return
      lastErrorChecking = nextEnabled
      schedule()
    }

    const onLanguageChange = () => {
      if (sqlLanguageService.getSnapshot) {
        const nextSnap = sqlLanguageService.getSnapshot()
        if (nextSnap === lastLanguageSnapshot) return
        lastLanguageSnapshot = nextSnap
      }
      schedule()
    }

    const contentSub = model.onDidChangeContent(schedule)
    const unsubSettings = settingsService?.subscribe?.(onSettingsChange)
    const unsubLang = sqlLanguageService.subscribe?.(onLanguageChange)
    schedule()

    return () => {
      disposed = true
      clearTimeout(timer)
      controller?.abort()
      contentSub.dispose()
      unsubSettings?.()
      unsubLang?.()
      unregisterSqlModel(model)
      sqlLanguageService?.reconcile?.()
      if (!model.isDisposed?.()) monacoApi.editor.setModelMarkers(model, ssisSqlDiagnosticOwner, [])
    }
  }, [activeModel, matchedConnectionId, matchedGeneration, matchedDatabase, monacoApi, sqlLanguageService, settingsService])

  const minHeight = Math.max(160, height)
  const liveLabel = matchedSession ? (matchedSession.database || matchedSession.connection.server) : undefined

  const statusBar = <div className="ssis-sql-editor-bar">
    <span className="ssis-sql-editor-meta">
      <Icon name="code" />
      <span>T-SQL</span>
      {displayConnName && <span className="ssis-sql-editor-conn">· {displayConnName}</span>}
    </span>
    {matchedSession ? <span
      className="ssis-sql-intellisense-badge is-live"
      data-testid="ssis-sql-intellisense-status"
      title={`Live SQL Indexer IntelliSense via ${matchedSession.connection.server}${matchedSession.database ? ` (${matchedSession.database})` : ''}`}
    >
      <Icon name="zap" />
      <span>IntelliSense · {liveLabel} (live)</span>
    </span> : <span
      className="ssis-sql-intellisense-badge is-offline"
      data-testid="ssis-sql-intellisense-status"
      title="Connect to this server in SQL Workbench for live table, column, and procedure IntelliSense"
    >
      <Icon name="circle-outline" />
      <span>T-SQL · Offline (connect in SQL Workbench for live IntelliSense)</span>
    </span>}
  </div>

  if (!monacoApi?.editor) {
    return <div className="ssis-ed-monaco-box" style={{ minHeight: `${minHeight}px` }}>
      {statusBar}
      <textarea
        className="ssis-ed-sql-fallback"
        aria-label={ariaLabel}
        value={value}
        readOnly={readOnly}
        placeholder={placeholder}
        style={{ minHeight: `${Math.max(120, minHeight - 28)}px` }}
        spellCheck={false}
        onChange={event => onChange(event.target.value)}
      />
    </div>
  }

  return <div
    className="ssis-ed-monaco-box"
    style={{ minHeight: `${minHeight}px` }}
    data-testid="ssis-monaco-sql-editor"
  >
    {statusBar}
    <div ref={hostRef} className="ssis-ed-monaco-host" />
  </div>
}
