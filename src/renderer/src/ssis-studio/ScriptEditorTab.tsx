import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, SsisStudioApi } from '../../../shared/contracts'
import type { SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  defaultTierBTargetFramework,
  formatDotNetTfmLabel,
  type SsisProxyDeliveryMode,
  type SsisRuntimeDeploymentMode,
  type SsisScriptScanContractView,
  type SsisScriptTier,
  type SsisSharedScriptIndexEntry,
  type SsisSharedScriptUsage
} from '../../../shared/ssis-studio/scripts'
import type {
  ScriptLangCompletionItem,
  ScriptLangDiagnosticItem,
  SsisScriptEditorFile,
  SsisScriptEditorSession,
  SsisScriptTierABuildOutcome
} from '../../../shared/ssis-studio/script-lang'
import { useWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import ResizableDock from '../kit/ResizableDock'
import { SplitSash } from '../kit/ResizableSplit'
import type { SplitSizeBounds } from '../kit/resizable-split'
import { useFlexPanes } from './layout/useFlexPanes'
import { typeScale } from '../../../shared/theme/metrics'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import { settingsDocumentOptions } from '../services/documents'
import ScriptBindingInspector from './ScriptBindingInspector'
import {
  activeWorkspacesFromSnapshot,
  projectByIdInWorkspaces,
  sharedScriptsForSolution,
  solutionForProject
} from './services/workspace-collection'
import {
  ScriptSessionStore,
  scriptFileKey,
  scriptModelUriPrefix,
  scriptSessionKey
} from './scripts/ScriptSessionStore'

const SCRIPT_FILES_BOUNDS: SplitSizeBounds = {
  defaultSize: 224,
  minSize: 160,
  maxSize: 420,
  minOtherSize: 280,
  maxShare: 0.35
}

const SCRIPT_INSPECTOR_BOUNDS: SplitSizeBounds = {
  defaultSize: 304,
  minSize: 240,
  maxSize: 560,
  minOtherSize: 280,
  maxShare: 0.48
}

export type ScriptEditorApi = Pick<
  SsisStudioApi,
  | 'updateScriptDocument'
  | 'saveScriptFile'
  | 'scriptDiagnostics'
  | 'scriptComplete'
  | 'scriptHover'
  | 'scriptDefinition'
  | 'buildScriptTierA'
  | 'buildScriptTierB'
  | 'setScriptTier'
  | 'closeScriptSession'
  | 'scanScriptContract'
  | 'updateScriptBindings'
  | 'detachSharedScript'
> & {
  readonly openScript?: SsisStudioApi['openScript']
  readonly confirmClose?: (name: string) => Promise<ApiResult<'save' | 'discard' | 'cancel'>>
}

export interface ScriptEditorTabProps {
  readonly session: SsisScriptEditorSession
  readonly api?: ScriptEditorApi
  readonly onTrustWorkspace?: () => void
  readonly onSessionChange?: (next: SsisScriptEditorSession) => void
  readonly onClose?: () => void
  readonly initialDiagnostics?: readonly ScriptLangDiagnosticItem[]
  readonly initialBuildOutcome?: SsisScriptTierABuildOutcome | null
  readonly initialActiveFileKey?: string
  readonly initialContractScan?: SsisScriptScanContractView | null
  readonly sharedUsageSummary?: string
  readonly sharedUsages?: readonly SsisSharedScriptUsage[]
  readonly onOpenPackage?: (pkg: { readonly projectId: string; readonly packageName: string; readonly packageRelativePath: string }) => void
  readonly onDetached?: (newSourcePath: string) => void
  readonly sessionStore?: ScriptSessionStore
}

export { scriptFileKey }

function mapCompletionKind(monaco: typeof Monaco, kind: string): Monaco.languages.CompletionItemKind {
  const k = monaco.languages.CompletionItemKind
  switch (kind) {
    case 'method': return k.Method
    case 'property': return k.Property
    case 'field': return k.Field
    case 'constant': return k.Constant
    case 'event': return k.Event
    case 'variable': return k.Variable
    case 'module': return k.Module
    case 'interface': return k.Interface
    case 'enum': return k.Enum
    case 'struct': return k.Struct
    case 'class': return k.Class
    case 'keyword': return k.Keyword
    default: return k.Text
  }
}

function formatTargetSql(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

/**
 * Calm Pro inline Monaco C# editor for SSIS Script Tasks and Script Components.
 * Connects lazily to the isolated `Varia.Ssis.ScriptLangHost` Roslyn `AdhocWorkspace` for live diagnostics,
 * IntelliSense completion, hover tooltips, and cross-project Go-to-Definition into solution-local shared C# libraries.
 * Build runs strictly through Main's Trust-gated `ScriptBuildRunner` and surfaces `PEReader` native-DLL warnings.
 */
const emptySharedList: readonly SsisSharedScriptIndexEntry[] = []
const emptyProjectList: readonly SsisProjectSummary[] = []
const noopSubscribe = (): (() => void) => () => {}

export default function ScriptEditorTab({
  session: initialSession,
  api,
  onTrustWorkspace,
  onSessionChange,
  onClose,
  initialDiagnostics = [],
  initialBuildOutcome = null,
  initialActiveFileKey,
  initialContractScan = null,
  sharedUsageSummary,
  sharedUsages,
  onOpenPackage,
  onDetached,
  sessionStore
}: ScriptEditorTabProps) {
  const workbench = useWorkbench()
  const resolvedApi: ScriptEditorApi | undefined = api ?? (typeof window !== 'undefined' ? window.varia?.ssisStudio : undefined)

  const resolvedApiRef = useRef(resolvedApi)
  resolvedApiRef.current = resolvedApi

  const durableStore = sessionStore ?? workbench.ssisDocuments?.scripts
  const localStoreRef = useRef<ScriptSessionStore | null>(null)
  if (!durableStore && !localStoreRef.current) {
    localStoreRef.current = new ScriptSessionStore({
      monaco: workbench.monaco,
      ...(resolvedApi ? { api: resolvedApi } : {}),
      registerDirtyDocument: (doc, onSave) => workbench.ssisStudio?.registerDirtyDocument
        ? workbench.ssisStudio.registerDirtyDocument(doc, onSave)
        : { dispose: () => {} },
      markDocumentClean: id => workbench.ssisStudio?.markDocumentClean?.(id),
      ...(workbench.settings
        ? { getModelOptions: () => settingsDocumentOptions(() => workbench.settings.getSnapshot().values).modelOptions() }
        : {})
    })
  }
  const activeStore = durableStore ?? localStoreRef.current!
  const isDurable = Boolean(durableStore)

  const [, setStoreTick] = useState(0)
  const [activeScriptKey, setActiveScriptKey] = useState<string>(() =>
    scriptSessionKey(initialSession.projectId, initialSession.sourcePath)
  )
  const [switchingTier, setSwitchingTier] = useState(false)
  const [contractLoading, setContractLoading] = useState(false)
  const [savingBindings, setSavingBindings] = useState(false)
  const [detaching, setDetaching] = useState(false)
  const [building, setBuilding] = useState(false)
  const [cursorPos, setCursorPos] = useState<{ line: number; column: number }>({ line: 1, column: 1 })

  const readOwnerSharedScripts = useCallback(() => {
    const snap = workbench.ssisStudio?.getSnapshot?.()
    if (!snap) return emptySharedList
    const wsList = activeWorkspacesFromSnapshot(snap)
    const ownerSol = initialSession.projectId ? solutionForProject(wsList, initialSession.projectId) : undefined
    const solId = ownerSol?.solutionId ?? snap.workspace?.solutionId
    return sharedScriptsForSolution(snap, solId)
  }, [initialSession.projectId, workbench.ssisStudio])

  const readOwnerProjects = useCallback(() => {
    const snap = workbench.ssisStudio?.getSnapshot?.()
    if (!snap) return emptyProjectList
    const wsList = activeWorkspacesFromSnapshot(snap)
    const ownerSol = (initialSession.projectId ? solutionForProject(wsList, initialSession.projectId) : undefined) ?? snap.workspace
    return ownerSol?.projects ?? emptyProjectList
  }, [initialSession.projectId, workbench.ssisStudio])

  const storeSharedScripts = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    readOwnerSharedScripts,
    readOwnerSharedScripts
  )

  const workspaceProjects = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    readOwnerProjects,
    readOwnerProjects
  )

  const incomingKey = scriptSessionKey(initialSession.projectId, initialSession.sourcePath)
  const lastIncomingRef = useRef<SsisScriptEditorSession | null>(null)
  if (lastIncomingRef.current !== initialSession) {
    lastIncomingRef.current = initialSession
    const matchedInitShared = storeSharedScripts.find(
      entry => entry.sourcePath.replace(/\\/g, '/').toLowerCase() === initialSession.sourcePath.replace(/\\/g, '/').toLowerCase()
    )
    activeStore.ensureSession(initialSession, {
      ...(resolvedApi ? { api: resolvedApi } : {}),
      ...(initialDiagnostics.length > 0 ? { initialDiagnostics } : {}),
      ...(initialBuildOutcome !== null ? { initialBuildOutcome } : {}),
      ...(initialActiveFileKey ? { initialActiveFileKey } : {}),
      ...(initialContractScan !== null ? { initialContractScan } : {}),
      inspectorOpen: Boolean(initialSession.isLinked || initialContractScan || matchedInitShared),
      silent: true
    })
  }

  const effectiveKey = activeStore.has(activeScriptKey) ? activeScriptKey : incomingKey
  const record = activeStore.get(effectiveKey) ?? activeStore.ensureSession(initialSession, {
    ...(resolvedApi ? { api: resolvedApi } : {}),
    ...(initialDiagnostics.length > 0 ? { initialDiagnostics } : {}),
    ...(initialBuildOutcome !== null ? { initialBuildOutcome } : {}),
    ...(initialActiveFileKey ? { initialActiveFileKey } : {}),
    ...(initialContractScan !== null ? { initialContractScan } : {}),
    silent: true
  })
  if (resolvedApi && record.api !== resolvedApi) {
    record.api = resolvedApi
  }

  useEffect(() => {
    setActiveScriptKey(incomingKey)
  }, [incomingKey])

  useEffect(() => {
    return activeStore.subscribe(record.key, () => setStoreTick(t => t + 1))
  }, [activeStore, record.key])

  useEffect(() => () => {
    if (!isDurable && localStoreRef.current) {
      localStoreRef.current.disposeAll({ closeMainSession: false })
    }
  }, [isDurable])

  const session = record.session
  const contractScan = record.contractScan
  const inspectorOpen = record.inspectorOpen
  const activeKey = record.activeFileKey
  const dirtyKeys: ReadonlySet<string> = record.dirtyKeys
  const diagnostics = record.diagnostics
  const diagnosticsTruncated = record.diagnosticsTruncated
  const diagnosticsLoading = record.diagnosticsLoading
  const buildOutcome = record.buildOutcome
  const saving = record.savingCount > 0
  const bottomTab = record.bottomTab
  const statusMessage = record.statusMessage

  const setActiveKey = useCallback((next: string) => {
    activeStore.setActiveFileKey(record.key, next)
  }, [activeStore, record.key])
  const setInspectorOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const cur = activeStore.get(record.key)?.inspectorOpen ?? false
    activeStore.setInspectorOpen(record.key, typeof next === 'function' ? next(cur) : next)
  }, [activeStore, record.key])
  const setBottomTab = useCallback((tab: 'problems' | 'build') => {
    activeStore.setBottomTab(record.key, tab)
  }, [activeStore, record.key])
  const setStatusMessage = useCallback((msg: string) => {
    activeStore.setStatusMessage(record.key, msg)
  }, [activeStore, record.key])
  const setBuildOutcome = useCallback((outcome: SsisScriptTierABuildOutcome | null) => {
    activeStore.setBuildOutcome(record.key, outcome)
  }, [activeStore, record.key])
  const setContractScan = useCallback((next: SsisScriptScanContractView | null | ((prev: SsisScriptScanContractView | null) => SsisScriptScanContractView | null)) => {
    const cur = activeStore.get(record.key)?.contractScan ?? null
    activeStore.setContractScan(record.key, typeof next === 'function' ? next(cur) : next)
  }, [activeStore, record.key])

  const matchedSharedEntry = useMemo(() => {
    const norm = session.sourcePath.replace(/\\/g, '/').toLowerCase()
    return storeSharedScripts.find(entry => entry.sourcePath.replace(/\\/g, '/').toLowerCase() === norm)
  }, [storeSharedScripts, session.sourcePath])

  const splitRef = useRef<HTMLDivElement>(null)
  const [splitWidth, setSplitWidth] = useState<number | undefined>(undefined)
  useLayoutEffect(() => {
    const el = splitRef.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth
      setSplitWidth(prev => {
        const next = w > 0 ? w : undefined
        return prev === next ? prev : next
      })
    }
    measure()
    const observer = observeResize(el, measure)
    return () => observer.dispose()
  }, [])

  const scriptRailSpecs = useMemo(() => ([
    { id: 'files' as const, storageKey: 'ssis.script.files', bounds: SCRIPT_FILES_BOUNDS, open: true },
    { id: 'bindingInspector' as const, storageKey: 'ssis.script.bindingInspector', bounds: SCRIPT_INSPECTOR_BOUNDS, open: inspectorOpen }
  ]), [inspectorOpen])
  const scriptRails = useFlexPanes(splitWidth, 0, 280, scriptRailSpecs)

  const effectiveIsLinked = Boolean(session.isLinked || contractScan?.isShared || matchedSharedEntry)
  const effectiveUsageSummary = sharedUsageSummary ?? session.sharedUsageSummary ?? matchedSharedEntry?.usageSummary
  const effectiveUsages = sharedUsages ?? session.sharedUsages ?? matchedSharedEntry?.usages ?? []

  const resolvedBindingTarget = useMemo(() => {
    if (session.packageId && session.targetId) {
      return { projectId: session.projectId, packageId: session.packageId, targetId: session.targetId }
    }
    if (effectiveUsages.length === 0) return null
    const pkgBase = (session.packageName ?? '').replace(/\.dtsx$/i, '').toLowerCase()
    const usage = effectiveUsages.find(u =>
      u.projectId === session.projectId && u.packageName.replace(/\.dtsx$/i, '').toLowerCase() === pkgBase
    ) ?? effectiveUsages[0]
    if (!usage) return null
    const proj = workspaceProjects.find(p => p.id === usage.projectId)
    const usagePkgBase = usage.packageName.replace(/\.dtsx$/i, '').toLowerCase()
    const pkg = proj?.packages.find(p => p.name.replace(/\.dtsx$/i, '').toLowerCase() === usagePkgBase)
    if (!pkg) return null
    return { projectId: usage.projectId, packageId: pkg.id, targetId: usage.targetId }
  }, [session.projectId, session.packageId, session.targetId, session.packageName, effectiveUsages, workspaceProjects])

  const sessionRef = useRef(session)
  sessionRef.current = session
  const recordKeyRef = useRef(record.key)
  recordKeyRef.current = record.key
  const resolvedBindingTargetRef = useRef(resolvedBindingTarget)
  resolvedBindingTargetRef.current = resolvedBindingTarget
  const contractScanSeqRef = useRef(0)
  const mountedRef = useRef(true)

  const refreshContractScan = useCallback(async () => {
    const scanFn = resolvedApiRef.current?.scanScriptContract
    if (!scanFn || !mountedRef.current) return
    const target = resolvedBindingTargetRef.current
    const curSession = sessionRef.current
    const seq = ++contractScanSeqRef.current
    setContractLoading(true)
    try {
      const res = await scanFn({
        projectId: target?.projectId ?? curSession.projectId,
        sourcePath: curSession.sourcePath,
        ...(target?.packageId ? { packageId: target.packageId } : {}),
        ...(target?.targetId ? { targetId: target.targetId } : {})
      })
      if (!mountedRef.current || seq !== contractScanSeqRef.current) return
      if (res.ok) {
        activeStore.setContractScan(recordKeyRef.current, res.value)
        if (res.value.isShared
          || res.value.contract.inputs.length > 0
          || res.value.contract.outputs.length > 0
          || res.value.contract.inputColumns.length > 0
          || res.value.contract.outputColumns.length > 0) {
          activeStore.setInspectorOpen(recordKeyRef.current, true)
        }
      }
    } catch {
      // Ignore transient scan failures; diagnostics panel remains usable.
    } finally {
      if (mountedRef.current && seq === contractScanSeqRef.current) {
        setContractLoading(false)
      }
    }
  }, [activeStore])

  useEffect(() => {
    if (initialContractScan) {
      activeStore.setContractScan(record.key, initialContractScan)
      return
    }
    if (activeStore.get(record.key)?.contractScan) return
    void refreshContractScan()
    return () => { contractScanSeqRef.current += 1 }
  }, [activeStore, record.key, resolvedApi, session.projectId, session.sourcePath, resolvedBindingTarget?.projectId, resolvedBindingTarget?.packageId, resolvedBindingTarget?.targetId, initialContractScan, refreshContractScan])

  const defaultFile = useMemo(() => {
    if (initialActiveFileKey) {
      const match = session.files.find(f => scriptFileKey(f.projectId, f.relativePath) === initialActiveFileKey)
      if (match) return match
    }
    return session.files.find(f => !f.isSharedLibrary && !f.readOnly && f.language === 'csharp')
      ?? session.files[0]
  }, [session.files, initialActiveFileKey])

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const prevShownKeyRef = useRef<string>('')
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  const activeFile = record.fileByKey.get(activeKey) ?? defaultFile

  const primaryFiles = useMemo(() => session.files.filter(f => !f.isSharedLibrary), [session.files])
  const sharedGroups = useMemo(() => {
    const grouped = new Map<string, { projectId: string; name: string; rootRelativePath: string; files: SsisScriptEditorFile[] }>()
    for (const lib of session.sharedLibraries) {
      grouped.set(lib.projectId, { projectId: lib.projectId, name: lib.name, rootRelativePath: lib.rootRelativePath, files: [] })
    }
    for (const file of session.files) {
      if (!file.isSharedLibrary) continue
      const existing = grouped.get(file.projectId)
      if (existing) existing.files.push(file)
      else grouped.set(file.projectId, { projectId: file.projectId, name: file.projectName, rootRelativePath: file.projectName, files: [file] })
    }
    return [...grouped.values()]
  }, [session.files, session.sharedLibraries])

  const diagCountsByFile = useMemo(() => {
    const counts = new Map<string, { errors: number; warnings: number }>()
    for (const item of diagnostics) {
      const key = scriptFileKey(item.projectId, item.relativePath)
      const current = counts.get(key) ?? { errors: 0, warnings: 0 }
      if (item.severity === 'error') current.errors++
      else if (item.severity === 'warning') current.warnings++
      counts.set(key, current)
    }
    return counts
  }, [diagnostics])

  const errorCount = useMemo(() => diagnostics.filter(d => d.severity === 'error').length, [diagnostics])
  const warningCount = useMemo(() => diagnostics.filter(d => d.severity === 'warning').length, [diagnostics])

  const flushPendingUpdate = useCallback(async (fKey: string, triggerDiagnostics = false): Promise<void> => {
    await activeStore.flushPendingUpdate(recordKeyRef.current, fKey, triggerDiagnostics, resolvedApiRef.current)
  }, [activeStore])

  const saveFileByKey = useCallback(async (fKey: string): Promise<boolean> => {
    const ok = await activeStore.saveFile(recordKeyRef.current, fKey, resolvedApiRef.current)
    if (ok && mountedRef.current) {
      void refreshContractScan()
    }
    return ok
  }, [activeStore, refreshContractScan])

  const jumpToLocation = useCallback((projectId: string, relativePath: string, line: number, column: number) => {
    const fKey = scriptFileKey(projectId, relativePath)
    const rec = activeStore.get(recordKeyRef.current)
    if (!rec || !rec.fileByKey.has(fKey)) return
    activeStore.setActiveFileKey(rec.key, fKey)
    const editor = editorRef.current
    const model = rec.models.get(fKey)
    if (editor && model && !model.isDisposed?.()) {
      if (editor.getModel() !== model) editor.setModel(model)
      const target = { lineNumber: Math.max(1, line), column: Math.max(1, column) }
      editor.setPosition(target)
      editor.revealPositionInCenter(target)
      editor.focus()
    }
  }, [activeStore])

  const handleGoToDefinition = useCallback(async () => {
    const editor = editorRef.current
    const fKey = activeKeyRef.current
    const rec = activeStore.get(recordKeyRef.current)
    const file = rec?.fileByKey.get(fKey)
    if (!editor || !rec || !file || file.language !== 'csharp' || !resolvedApiRef.current?.scriptDefinition) return
    const pos = editor.getPosition()
    if (!pos) return
    await flushPendingUpdate(fKey)
    if (!mountedRef.current) return
    const result = await resolvedApiRef.current.scriptDefinition({
      sessionId: rec.session.sessionId,
      projectId: file.projectId,
      relativePath: file.relativePath,
      line: pos.lineNumber,
      column: pos.column
    })
    if (!mountedRef.current) return
    if (!result.ok) {
      setStatusMessage(result.error)
      return
    }
    if (result.value.found && result.value.projectId && result.value.relativePath) {
      jumpToLocation(result.value.projectId, result.value.relativePath, result.value.startLine, result.value.startColumn)
      setStatusMessage(`Navigated to ${result.value.symbolName ?? result.value.relativePath}`)
    } else {
      setStatusMessage('No source definition found in script or shared libraries.')
    }
  }, [activeStore, jumpToLocation, flushPendingUpdate, setStatusMessage])

  const handleSaveActive = useCallback(async () => {
    await saveFileByKey(activeKeyRef.current)
  }, [saveFileByKey])

  const deliveryMode: SsisProxyDeliveryMode = session.proxyDeliveryMode ?? 'proxyPath'
  const runtimeDeployment: SsisRuntimeDeploymentMode = session.runtimeDeployment ?? 'frameworkDependent'
  const tierBTargetFramework = session.tier === 'tierB' && session.targetFramework ? session.targetFramework : defaultTierBTargetFramework
  const tierBDisplayName = formatDotNetTfmLabel(tierBTargetFramework)
  const hasSdkRef = session.referenceNames.some(name => name.toLowerCase() === 'varia.ssis.scriptsdk.dll')

  const handleSetTier = useCallback(async (
    nextTier: SsisScriptTier,
    nextDelivery?: SsisProxyDeliveryMode,
    nextRuntimeDeployment?: SsisRuntimeDeploymentMode
  ) => {
    const resolvedDelivery: SsisProxyDeliveryMode = nextDelivery ?? deliveryMode
    const resolvedRuntime: SsisRuntimeDeploymentMode = nextRuntimeDeployment ?? runtimeDeployment
    const sendRuntime = nextRuntimeDeployment !== undefined || session.runtimeDeployment !== undefined
    if (switchingTier) return
    if (
      nextTier === session.tier
      && (nextTier === 'tierA' || (resolvedDelivery === deliveryMode && resolvedRuntime === runtimeDeployment))
    ) return

    if (!resolvedApi?.setScriptTier) {
      // Pure UI fallback when rendered without a live main IPC bridge.
      const localNext: SsisScriptEditorSession = {
        ...session,
        tier: nextTier,
        proxyDeliveryMode: nextTier === 'tierB' ? resolvedDelivery : undefined,
        runtimeDeployment: nextTier === 'tierB' ? resolvedRuntime : undefined,
        targetFramework: nextTier === 'tierB' ? defaultTierBTargetFramework : defaultTierATargetFramework
      }
      activeStore.updateSessionInPlace(recordKeyRef.current, localNext)
      workbench.ssisDocuments?.updateScriptSession?.(recordKeyRef.current, localNext)
      onSessionChange?.(localNext)
      setStatusMessage(nextTier === 'tierB'
        ? `Switched to Tier B (${defaultTierBDisplayName} Proxy · ${resolvedDelivery === 'proxyPath' ? '$Project::ProxyPath' : 'Verified Cache'}${resolvedRuntime === 'selfContained' ? ' · Self-Contained win-x64' : ''}).`
        : 'Switched to Tier A (net472 native).')
      return
    }

    const targetKey = recordKeyRef.current
    setSwitchingTier(true)
    try {
      const ok = await activeStore.saveAllDirty(targetKey, resolvedApi)
      if (!ok) return
      const res = await resolvedApi.setScriptTier({
        sessionId: session.sessionId,
        tier: nextTier,
        ...(nextTier === 'tierB' ? { proxyDeliveryMode: resolvedDelivery } : {}),
        ...(nextTier === 'tierB' && sendRuntime ? { runtimeDeployment: resolvedRuntime } : {})
      })
      const liveRec = activeStore.get(targetKey)
      if (!res.ok) {
        if (liveRec && !liveRec.disposed) activeStore.setStatusMessage(targetKey, res.error)
        return
      }
      if (!liveRec || liveRec.disposed) {
        // Tab was explicitly closed while setScriptTier was in flight: close the newly minted Main session immediately.
        void resolvedApi.closeScriptSession?.({ sessionId: res.value.sessionId }).catch(() => {})
        return
      }
      if (workbench.ssisDocuments?.scripts === activeStore) {
        workbench.ssisDocuments.updateScriptSession(targetKey, res.value)
      } else {
        activeStore.updateSessionInPlace(targetKey, res.value, { api: resolvedApi })
      }
      if (mountedRef.current) {
        onSessionChange?.(res.value)
        workbench.ssisStudio?.setActiveScriptSession?.(res.value)
      }
      const activeTierBLabel = formatDotNetTfmLabel(res.value.targetFramework ?? defaultTierBTargetFramework)
      const activeRuntime = res.value.runtimeDeployment ?? resolvedRuntime
      activeStore.setStatusMessage(targetKey, nextTier === 'tierB'
        ? `Tier B (${activeTierBLabel} Proxy) active · ${resolvedDelivery === 'proxyPath' ? '$Project::ProxyPath' : 'SHA-256 Verified Cache'}${activeRuntime === 'selfContained' ? ' · Self-Contained (win-x64)' : ''}`
        : 'Tier A (net472) active.')
    } finally {
      if (mountedRef.current) setSwitchingTier(false)
    }
  }, [switchingTier, session, deliveryMode, runtimeDeployment, resolvedApi, activeStore, onSessionChange, setStatusMessage, workbench.ssisDocuments, workbench.ssisStudio])

  const handleBuildScript = useCallback(async () => {
    const isTierB = session.tier === 'tierB'
    const buildTierB = resolvedApi?.buildScriptTierB
    const buildTierA = resolvedApi?.buildScriptTierA
    if (isTierB && !buildTierB) return
    if (!isTierB && !buildTierA) return
    if (!session.trusted) {
      setStatusMessage('Cannot build scripts in Restricted (Untrusted) Mode. Trust this workspace folder first.')
      setBottomTab('build')
      return
    }
    setBuilding(true)
    setBottomTab('build')
    try {
      // Save all dirty files before invoking Main's ScriptBuildRunner.
      const ok = await activeStore.saveAllDirty(recordKeyRef.current, resolvedApi)
      if (!ok) return
      const res = isTierB
        ? await buildTierB!({
            sessionId: session.sessionId,
            proxyDeliveryMode: deliveryMode,
            ...(session.runtimeDeployment ? { runtimeDeployment: session.runtimeDeployment } : {})
          })
        : await buildTierA!({ sessionId: session.sessionId })
      if (!mountedRef.current) return
      if (res.ok) {
        setBuildOutcome(res.value)
        const label = isTierB
          ? `Tier B (${tierBDisplayName} Proxy${runtimeDeployment === 'selfContained' ? ' · Self-Contained win-x64' : ''})`
          : 'Tier A (net472)'
        setStatusMessage(res.value.ok
          ? `${label} build succeeded (${res.value.assemblyName ?? session.scriptName}) in ${res.value.durationMs} ms.`
          : (res.value.error ?? `${label} build failed.`))
      } else {
        setStatusMessage(res.error)
      }
    } finally {
      if (mountedRef.current) setBuilding(false)
    }
  }, [resolvedApi, session.tier, session.trusted, session.sessionId, session.scriptName, session.runtimeDeployment, deliveryMode, runtimeDeployment, tierBDisplayName, activeStore, setBottomTab, setBuildOutcome, setStatusMessage])

  const canEditBindings = Boolean(resolvedBindingTarget && resolvedApi?.updateScriptBindings)
  const canDetach = Boolean(effectiveIsLinked && ((resolvedBindingTarget && resolvedApi?.detachSharedScript) || onDetached))

  const handleSaveBindings = useCallback(async (next: {
    readonly variableBindings: Readonly<Record<string, string>>
    readonly inputColumnBindings: Readonly<Record<string, string>>
    readonly outputColumnBindings: Readonly<Record<string, string>>
  }): Promise<boolean> => {
    if (!resolvedBindingTarget || !resolvedApi?.updateScriptBindings) return false
    setSavingBindings(true)
    try {
      const res = await resolvedApi.updateScriptBindings({
        projectId: resolvedBindingTarget.projectId,
        packageId: resolvedBindingTarget.packageId,
        targetId: resolvedBindingTarget.targetId,
        variableBindings: next.variableBindings,
        inputColumnBindings: next.inputColumnBindings,
        outputColumnBindings: next.outputColumnBindings,
        isLinked: effectiveIsLinked,
        sourcePath: session.sourcePath
      })
      if (!mountedRef.current) return false
      if (!res.ok) {
        setStatusMessage(res.error)
        return false
      }
      setContractScan(prev => prev ? {
        ...prev,
        variableBindings: res.value.variableBindings,
        inputColumnBindings: res.value.inputColumnBindings,
        outputColumnBindings: res.value.outputColumnBindings,
        diagnostics: res.value.diagnostics,
        bindingHash: res.value.bindingHash
      } : prev)
      void workbench.ssisStudio?.refreshSharedScripts?.()
      setStatusMessage('Saved per-package script contract bindings to .varia.json.')
      return true
    } finally {
      if (mountedRef.current) setSavingBindings(false)
    }
  }, [resolvedBindingTarget, session.sourcePath, effectiveIsLinked, resolvedApi, setContractScan, setStatusMessage, workbench.ssisStudio])

  const handleDetachToLocal = useCallback(async () => {
    if (!effectiveIsLinked || detaching) return
    if (!resolvedBindingTarget || !resolvedApi?.detachSharedScript) {
      if (onDetached) {
        onDetached(`scripts/${session.packageName || 'Package'}/${session.scriptName}`)
        setStatusMessage('Detached linked script to a package-local copy.')
      }
      return
    }
    setDetaching(true)
    try {
      const rec = activeStore.get(recordKeyRef.current)
      if (rec && rec.dirtyKeys.size > 0) {
        const dirtyList = [...rec.dirtyKeys]
        const confirmCloseFn = resolvedApi.confirmClose ?? (typeof window !== 'undefined' ? window.varia?.confirmClose : undefined)
        if (confirmCloseFn) {
          for (const fKey of dirtyList) {
            const file = rec.fileByKey.get(fKey)
            const label = file ? `${session.scriptName}/${file.relativePath}` : fKey
            const decision = await confirmCloseFn(label)
            if (!mountedRef.current || !decision.ok || decision.value === 'cancel') {
              return
            }
            if (decision.value === 'save') {
              const ok = await saveFileByKey(fKey)
              if (!ok || !mountedRef.current) return
            }
          }
        } else {
          for (const fKey of dirtyList) {
            const ok = await saveFileByKey(fKey)
            if (!ok || !mountedRef.current) return
          }
        }
      }

      const oldKey = recordKeyRef.current
      const oldSessionId = session.sessionId
      const res = await resolvedApi.detachSharedScript({
        projectId: resolvedBindingTarget.projectId,
        packageId: resolvedBindingTarget.packageId,
        targetId: resolvedBindingTarget.targetId
      })
      const liveAfterDetach = activeStore.get(oldKey)
      if (!res.ok) {
        if (liveAfterDetach && !liveAfterDetach.disposed) activeStore.setStatusMessage(oldKey, res.error)
        return
      }
      if (!liveAfterDetach || liveAfterDetach.disposed) {
        void workbench.ssisStudio?.refreshSharedScripts?.()
        return
      }

      // Reopen a fresh SsisScriptEditorHost session bound to the newly detached local folder
      // and close the old shared-scripts session so saves, Roslyn diagnostics, and builds never
      // mutate the original shared script!
      let nextSession: SsisScriptEditorSession
      if (resolvedApi.openScript) {
        const reopened = await resolvedApi.openScript({
          projectId: resolvedBindingTarget.projectId,
          sourcePath: res.value.newSourcePath,
          scriptName: session.scriptName,
          ...(session.packageName ? { packageName: session.packageName } : {}),
          packageId: resolvedBindingTarget.packageId,
          targetId: resolvedBindingTarget.targetId,
          kind: session.kind
        })
        const liveAfterReopen = activeStore.get(oldKey)
        if (!liveAfterReopen || liveAfterReopen.disposed) {
          if (reopened.ok) {
            void resolvedApi.closeScriptSession?.({ sessionId: reopened.value.sessionId }).catch(() => {})
          }
          return
        }
        if (!reopened.ok) {
          activeStore.setStatusMessage(oldKey, `Detached to ${res.value.newSourcePath}, but reopening the local script session failed: ${reopened.error}`)
          return
        }
        nextSession = {
          ...reopened.value,
          isLinked: false
        }
        if (oldSessionId && oldSessionId !== nextSession.sessionId) {
          void resolvedApi.closeScriptSession?.({ sessionId: oldSessionId }).catch(() => {})
        }
      } else {
        nextSession = {
          ...session,
          sourcePath: res.value.newSourcePath,
          isLinked: false
        }
      }

      let nextKey: string
      if (workbench.ssisDocuments?.scripts === activeStore) {
        const rekeyedDoc = workbench.ssisDocuments.rekeyScriptDocument(oldKey, nextSession)
        nextKey = rekeyedDoc?.scriptKey ?? scriptSessionKey(nextSession.projectId, nextSession.sourcePath)
      } else {
        nextKey = activeStore.rekeyDetachedSession(oldKey, nextSession).key
      }
      if (mountedRef.current) {
        setActiveScriptKey(nextKey)
        workbench.ssisStudio?.setActiveScriptSession?.(nextSession)
        onSessionChange?.(nextSession)
        onDetached?.(res.value.newSourcePath)
      }
      void workbench.ssisStudio?.refreshSharedScripts?.()
      activeStore.setStatusMessage(nextKey, `Detached to local copy: ${res.value.newSourcePath} (${res.value.newVstaProjectName}).`)
    } finally {
      if (mountedRef.current) setDetaching(false)
    }
  }, [effectiveIsLinked, detaching, resolvedBindingTarget, session, resolvedApi, activeStore, saveFileByKey, onSessionChange, onDetached, setStatusMessage, workbench.ssisDocuments, workbench.ssisStudio])

  const handleJumpUsagePackage = useCallback((pkg: { readonly projectId: string; readonly packageName: string; readonly packageRelativePath: string }) => {
    if (onOpenPackage) {
      onOpenPackage(pkg)
      return
    }
    const snap = workbench.ssisStudio?.getSnapshot?.()
    const proj = snap ? projectByIdInWorkspaces(activeWorkspacesFromSnapshot(snap), pkg.projectId) : undefined
    const found = proj?.packages.find(p => p.name.toLowerCase() === pkg.packageName.toLowerCase()
      || p.relativePath.replace(/\\/g, '/').toLowerCase() === pkg.packageRelativePath.replace(/\\/g, '/').toLowerCase())
    if (found) {
      workbench.ssisStudio.openPackage({ id: found.id, name: found.name, projectId: pkg.projectId })
    }
  }, [onOpenPackage, workbench.ssisStudio])

  const flushPendingUpdateRef = useRef(flushPendingUpdate)
  flushPendingUpdateRef.current = flushPendingUpdate
  const handleGoToDefinitionRef = useRef(handleGoToDefinition)
  handleGoToDefinitionRef.current = handleGoToDefinition
  const handleSaveActiveRef = useRef(handleSaveActive)
  handleSaveActiveRef.current = handleSaveActive

  // Mount Monaco C# editor attached to durable ScriptSessionStore models (never disposes models on unmount).
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const monaco = workbench.monaco
    const editorOptionsService = workbench.editorOptions
    const settingsService = workbench.settings
    const rec = activeStore.get(record.key)
    if (!rec) return

    const ownerDoc = container.ownerDocument
    const ownerWin = ownerDoc.defaultView
    const overflow = ownerDoc.createElement('div')
    overflow.className = 'monaco-editor editor-overflow-widgets'
    ownerDoc.body.appendChild(overflow)

    mountedRef.current = true
    const unsubSettings = !isDurable
      ? settingsService?.subscribe?.(() => activeStore.applyModelSettingsAll())
      : undefined

    const startFile = rec.fileByKey.get(activeKeyRef.current) ?? rec.session.files[0]
    const startKey = startFile ? scriptFileKey(startFile.projectId, startFile.relativePath) : ''
    const startModel = rec.models.get(startKey) ?? null
    prevShownKeyRef.current = startKey

    const baseEditorOptions = editorOptionsService?.monacoOptions
      ? editorOptionsService.monacoOptions()
      : { fontSize: typeScale.md.size, lineHeight: typeScale.md.line, minimap: { enabled: false } }

    const instance = monaco.editor.create(container, {
      ...baseEditorOptions,
      model: startModel,
      theme: 'varia',
      overflowWidgetsDomNode: overflow,
      fixedOverflowWidgets: true,
      fontFamily: editorFontFamily,
      automaticLayout: false,
      scrollBeyondLastLine: false,
      contextmenu: true,
      selectionClipboard: false,
      glyphMargin: true,
      readOnly: startFile?.readOnly ?? false,
      readOnlyMessage: { value: 'Auto-generated wrapper file is read-only. Edit ScriptMain.cs or shared libraries instead.' },
      ariaLabel: `C# script editor: ${rec.session.scriptName}`
    })
    editorRef.current = instance
    const editorRegistration = activeStore.registerEditor(instance)
    const resizeObserver = observeResize(container, () => { instance.layout?.() })

    const savedViewState = startKey ? activeStore.getViewState(rec.key, startKey) : null
    if (savedViewState) {
      instance.restoreViewState?.(savedViewState)
    }

    const optionsBinding = editorOptionsService?.bindEditor?.(instance)
    const unsubEditorOptions = !optionsBinding && editorOptionsService?.subscribe
      ? editorOptionsService.subscribe(() => {
          const active = activeStore.get(recordKeyRef.current)?.fileByKey.get(activeKeyRef.current)
          instance.updateOptions({
            ...editorOptionsService.monacoOptions(),
            fontFamily: editorFontFamily,
            scrollBeyondLastLine: false,
            contextmenu: true,
            glyphMargin: true,
            readOnly: active?.readOnly ?? false
          })
        })
      : undefined

    const MutationObs = ownerWin?.MutationObserver ?? globalThis.MutationObserver
    const syncOverflowClasses = () => {
      overflow.className = `${instance.getDomNode?.()?.className ?? 'monaco-editor'} editor-overflow-widgets`
    }
    let classObserver: MutationObserver | undefined
    if (typeof MutationObs === 'function') {
      classObserver = new MutationObs(syncOverflowClasses)
      const view = instance.getDomNode?.()
      if (view) classObserver.observe(view, { attributes: true, attributeFilter: ['class'] })
    }
    syncOverflowClasses()

    const cursorListener = instance.onDidChangeCursorPosition(ev => {
      setCursorPos({ line: ev.position.lineNumber, column: ev.position.column })
    })

    const f12Action = instance.addAction({
      id: `varia.ssis.script.gotoDefinition.${rec.key}`,
      label: 'Go to Definition (Roslyn)',
      keybindings: [monaco.KeyCode.F12],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1.5,
      run: () => { void handleGoToDefinitionRef.current() }
    })

    const saveAction = instance.addAction({
      id: `varia.ssis.script.save.${rec.key}`,
      label: 'Save Script File',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      contextMenuGroupId: '1_modification',
      contextMenuOrder: 1.9,
      run: () => { void handleSaveActiveRef.current() }
    })

    const sessionUriPrefix = scriptModelUriPrefix(rec.key)

    const completionProvider = monaco.languages.registerCompletionItemProvider('csharp', {
      triggerCharacters: ['.'],
      provideCompletionItems: async (model, position, context, token) => {
        const scriptComplete = resolvedApiRef.current?.scriptComplete
        const liveRec = activeStore.get(recordKeyRef.current)
        if (token?.isCancellationRequested || !liveRec || !model.uri.toString().startsWith(sessionUriPrefix) || !scriptComplete) {
          return { suggestions: [] }
        }
        const entry = [...liveRec.models.entries()].find(([, m]) => m === model)
        if (!entry) return { suggestions: [] }
        const [fKey] = entry
        const file = liveRec.fileByKey.get(fKey)
        if (!file) return { suggestions: [] }
        const startVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
        await flushPendingUpdateRef.current(fKey)
        if (
          !mountedRef.current
          || model.isDisposed?.()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return { suggestions: [] }
        }
        const res = await scriptComplete({
          sessionId: liveRec.session.sessionId,
          projectId: file.projectId,
          relativePath: file.relativePath,
          line: position.lineNumber,
          column: position.column,
          ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {})
        })
        if (
          !res.ok
          || !mountedRef.current
          || model.isDisposed?.()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return { suggestions: [] }
        }
        const word = model.getWordUntilPosition(position)
        const range: Monaco.IRange = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn
        }
        const suggestions: Monaco.languages.CompletionItem[] = res.value.items.map((item: ScriptLangCompletionItem, index: number) => ({
          label: item.label,
          kind: mapCompletionKind(monaco, item.kind),
          detail: item.detail,
          documentation: item.documentation,
          insertText: item.insertText ?? item.label,
          sortText: `${String(item.sortOrder).padStart(3, '0')}_${String(index).padStart(4, '0')}_${item.label}`,
          range
        }))
        return { suggestions, incomplete: res.value.isIncomplete }
      }
    })

    const hoverProvider = monaco.languages.registerHoverProvider('csharp', {
      provideHover: async (model, position, token) => {
        const scriptHover = resolvedApiRef.current?.scriptHover
        const liveRec = activeStore.get(recordKeyRef.current)
        if (token?.isCancellationRequested || !liveRec || !model.uri.toString().startsWith(sessionUriPrefix) || !scriptHover) {
          return null
        }
        const entry = [...liveRec.models.entries()].find(([, m]) => m === model)
        if (!entry) return null
        const [fKey] = entry
        const file = liveRec.fileByKey.get(fKey)
        if (!file) return null
        const startVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
        await flushPendingUpdateRef.current(fKey)
        if (
          !mountedRef.current
          || model.isDisposed?.()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return null
        }
        const res = await scriptHover({
          sessionId: liveRec.session.sessionId,
          projectId: file.projectId,
          relativePath: file.relativePath,
          line: position.lineNumber,
          column: position.column
        })
        if (
          !res.ok
          || !res.value.found
          || !res.value.signature
          || !mountedRef.current
          || model.isDisposed?.()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return null
        }
        const contents: Monaco.IMarkdownString[] = [
          { value: `\`\`\`csharp\n${res.value.signature}\n\`\`\`` }
        ]
        if (res.value.documentation) {
          contents.push({ value: res.value.documentation })
        }
        return {
          contents,
          range: {
            startLineNumber: Math.max(1, res.value.startLine),
            startColumn: Math.max(1, res.value.startColumn),
            endLineNumber: Math.max(1, res.value.endLine),
            endColumn: Math.max(1, res.value.endColumn)
          }
        }
      }
    })

    if (rec.diagnostics.length > 0) {
      activeStore.applyDiagnosticsMarkers(rec.key, rec.diagnostics)
    } else if (!rec.diagnosticsLoaded) {
      void activeStore.refreshDiagnostics(rec.key, resolvedApiRef.current)
    }

    return () => {
      mountedRef.current = false
      // Save view state and detach model WITHOUT disposing ITextModels or dirty registrations.
      activeStore.saveViewState(rec.key, activeKeyRef.current, instance.saveViewState?.() ?? null)
      editorRegistration.dispose()
      resizeObserver.dispose()
      unsubSettings?.()
      optionsBinding?.dispose()
      unsubEditorOptions?.()
      classObserver?.disconnect()
      completionProvider.dispose()
      hoverProvider.dispose()
      f12Action.dispose()
      saveAction.dispose()
      cursorListener.dispose()
      instance.setModel(null)
      instance.dispose()
      editorRef.current = null
      overflow.remove()
    }
  }, [activeStore, isDurable, record.key, workbench.monaco, workbench.editorOptions, workbench.settings])

  // Sync active file model, view state & read-only mode when user switches files in the left tree.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !activeFile) return
    const fKey = scriptFileKey(activeFile.projectId, activeFile.relativePath)
    const prevKey = prevShownKeyRef.current
    if (prevKey && prevKey !== fKey) {
      activeStore.saveViewState(record.key, prevKey, editor.saveViewState?.() ?? null)
    }
    const model = record.models.get(fKey)
    if (model && !model.isDisposed?.() && editor.getModel() !== model) {
      editor.setModel(model)
      const vs = activeStore.getViewState(record.key, fKey)
      if (vs) editor.restoreViewState?.(vs)
    }
    prevShownKeyRef.current = fKey
    editor.updateOptions({ readOnly: activeFile.readOnly })
  }, [activeFile, activeStore, record.key, record.models])

  const activeIsDirty = activeFile ? dirtyKeys.has(scriptFileKey(activeFile.projectId, activeFile.relativePath)) : false

  return <section className="ssis-script-tab" aria-label={`C# Script Editor: ${session.scriptName}`}>
    <header className="ssis-script-bar">
      <div className="ssis-script-title-group">
        <span className="ssis-script-title-icon" aria-hidden="true"><Icon name="ssis-script" /></span>
        <strong className="ssis-script-title">{session.scriptName}</strong>
        <span className="ssis-pill neutral">{session.kind === 'scriptComponent' ? 'Script Component' : 'Script Task'}</span>
        <div className="ssis-tier-switch" role="group" aria-label="Script execution tier">
          <button
            type="button"
            className={`ssis-tier-btn${session.tier === 'tierA' ? ' is-active' : ''}`}
            aria-pressed={session.tier === 'tierA'}
            disabled={switchingTier || building}
            title="Tier A: Native .NET Framework 4.7.2 assembly bundled with embedded AssemblyResolve"
            onClick={() => { void handleSetTier('tierA') }}
          >
            Tier A · net472
          </button>
          <button
            type="button"
            className={`ssis-tier-btn${session.tier === 'tierB' ? ' is-active' : ''}`}
            aria-pressed={session.tier === 'tierB'}
            disabled={switchingTier || building}
            title={`Tier B: Out-of-process ${defaultTierBDisplayName} Script Proxy over CurrentUser-DACL Named Pipe (10k-row batching)`}
            onClick={() => { void handleSetTier('tierB', deliveryMode) }}
          >
            Tier B · {defaultTierBDisplayName} Proxy
          </button>
        </div>
        {session.tier === 'tierB' && <button
          type="button"
          className="ssis-delivery-pill"
          disabled={switchingTier || building}
          title={deliveryMode === 'proxyPath'
            ? 'Enterprise pre-deployed read-only directory ($Project::ProxyPath) — click to switch to SHA-256 Verified Cache'
            : 'SHA-256 verified cache extraction (VARIA_SSIS_PROXY_CACHE, CurrentUser DACL) — click to switch to $Project::ProxyPath'}
          onClick={() => { void handleSetTier('tierB', deliveryMode === 'proxyPath' ? 'verifiedCache' : 'proxyPath') }}
        >
          <Icon name={deliveryMode === 'proxyPath' ? 'workspace-trusted' : 'lock'} />
          <span>{deliveryMode === 'proxyPath' ? '$Project::ProxyPath' : 'Verified Cache (SHA-256)'}</span>
        </button>}
        {session.tier === 'tierB' && <div className="ssis-tier-switch ssis-runtime-switch" role="group" aria-label="Tier B runtime deployment">
          <button
            type="button"
            className={`ssis-tier-btn${runtimeDeployment === 'frameworkDependent' ? ' is-active' : ''}`}
            aria-pressed={runtimeDeployment === 'frameworkDependent'}
            disabled={switchingTier || building}
            title={`Framework-Dependent: lightweight worker .dll using ${tierBDisplayName} runtime installed on the SQL Server host`}
            onClick={() => { void handleSetTier('tierB', deliveryMode, 'frameworkDependent') }}
          >
            Framework-Dependent
          </button>
          <button
            type="button"
            className={`ssis-tier-btn${runtimeDeployment === 'selfContained' ? ' is-active' : ''}`}
            aria-pressed={runtimeDeployment === 'selfContained'}
            disabled={switchingTier || building}
            title="Self-Contained (win-x64): publishes a single-file worker .exe — zero .NET runtime required on the SQL Server host"
            onClick={() => { void handleSetTier('tierB', deliveryMode, 'selfContained') }}
          >
            Self-Contained (win-x64)
          </button>
        </div>}
        <span className="ssis-pill neutral">{formatTargetSql(session.targetServerVersion)}</span>
        {effectiveIsLinked && <span className="ssis-pill info ssis-linked-pill" title={`Linked shared script (${session.sourcePath})`}>
          <Icon name="link" />
          <span>{effectiveUsageSummary || 'Linked Shared Script'}</span>
        </span>}
        {!session.trusted && <span className="ssis-pill warn">
          <Icon name="warning" />
          <span>Restricted Mode</span>
        </span>}
      </div>

      <div className="ssis-script-actions">
        {effectiveIsLinked && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={!canDetach || detaching}
          title="Copy this shared script into a package-local folder with a fresh VSTAProjectName"
          onClick={() => { void handleDetachToLocal() }}
        >
          <Icon name="debug-disconnect" />
          <span>{detaching ? 'Detaching...' : 'Detach to Local Copy'}</span>
        </button>}

        <button
          type="button"
          className={`ui-button${inspectorOpen ? ' is-pressed' : ''}`}
          data-control-variant="secondary"
          aria-pressed={inspectorOpen}
          title="Toggle Declared Binding Contract Inspector"
          onClick={() => setInspectorOpen(prev => !prev)}
        >
          <Icon name="plug" />
          <span>Bindings</span>
        </button>
        <span className={`ssis-pill ${errorCount > 0 ? 'error' : warningCount > 0 ? 'warn' : 'ok'}`} role="status">
          <Icon name={errorCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'pass'} />
          <span>
            {diagnosticsLoading
              ? 'Roslyn: analyzing...'
              : errorCount > 0
                ? `Roslyn: ${errorCount} ${errorCount === 1 ? 'error' : 'errors'}${warningCount > 0 ? `, ${warningCount} warn` : ''}`
                : warningCount > 0
                  ? `Roslyn: 0 errors, ${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`
                  : 'Roslyn: 0 errors'}
          </span>
        </span>

        {!session.trusted && onTrustWorkspace && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          onClick={onTrustWorkspace}
        >
          <Icon name="workspace-trusted" />
          <span>Trust Workspace</span>
        </button>}

        <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={!activeFile || activeFile.language !== 'csharp'}
          title="Go to Definition (F12)"
          onClick={() => { void handleGoToDefinition() }}
        >
          <Icon name="go-to-file" />
          <span>Definition</span>
        </button>

        <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={saving || !activeFile || activeFile.readOnly || !activeIsDirty}
          title="Save active script file (Ctrl+S)"
          onClick={() => { void handleSaveActive() }}
        >
          <Icon name="save" />
          <span>{saving ? 'Saving...' : activeIsDirty ? 'Save*' : 'Save'}</span>
        </button>

        <button
          type="button"
          className="ui-button primary"
          disabled={building || switchingTier || !session.trusted}
          title={session.trusted
            ? (session.tier === 'tierB'
              ? `Build Tier B (${tierBDisplayName} Proxy) worker & shim via Main ScriptBuildRunner`
              : 'Build Tier A (net472) script assembly via Main ScriptBuildRunner')
            : 'Trust this workspace folder to build scripts'}
          onClick={() => { void handleBuildScript() }}
        >
          <Icon name="tools" />
          <span>{building ? 'Building...' : (session.tier === 'tierB' ? 'Build Proxy' : 'Build Script')}</span>
        </button>

        {onClose && <button
          type="button"
          className="ui-button icon-button"
          aria-label="Close Script Editor"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>}
      </div>
    </header>

    <div ref={splitRef} className={`ssis-script-split${inspectorOpen ? ' has-inspector' : ''}`}>
      <aside className="ssis-script-files" aria-label="Script project files" style={{ width: `${scriptRails.files.size}px` }}>
        <div className="ssis-script-files-section">
          <div className="ssis-script-files-heading">
            <Icon name="folder-opened" />
            <span>{session.scriptName}</span>
          </div>
          {primaryFiles.map(file => {
            const key = scriptFileKey(file.projectId, file.relativePath)
            const selected = activeKey === key
            const isDirty = dirtyKeys.has(key)
            const counts = diagCountsByFile.get(key)
            return <button
              key={key}
              type="button"
              className={`ssis-script-file-row${selected ? ' is-selected' : ''}${file.readOnly ? ' is-readonly' : ''}`}
              aria-current={selected ? 'true' : undefined}
              title={file.displayPath}
              onClick={() => setActiveKey(key)}
            >
              <span className="ssis-script-file-ico" aria-hidden="true">
                <Icon name={file.language === 'json' ? 'json' : file.readOnly ? 'lock' : 'file-code'} />
              </span>
              <span className="ssis-script-file-name">
                {file.relativePath}{isDirty ? ' *' : ''}
              </span>
              {file.readOnly && file.language === 'csharp' && <span className="ssis-script-file-tag">gen</span>}
              {counts && counts.errors > 0 && <span className="ssis-script-file-count is-error">{counts.errors}</span>}
              {counts && counts.errors === 0 && counts.warnings > 0 && <span className="ssis-script-file-count is-warn">{counts.warnings}</span>}
            </button>
          })}
        </div>

        {sharedGroups.length > 0 && <div className="ssis-script-files-section">
          <div className="ssis-script-files-heading is-shared">
            <Icon name="folder-library" />
            <span>Shared Libraries ({sharedGroups.length})</span>
          </div>
          {sharedGroups.map(group => <div key={group.projectId} className="ssis-script-lib-group">
            <div className="ssis-script-lib-name" title={group.rootRelativePath}>
              <Icon name="references" />
              <span>{group.name}</span>
            </div>
            {group.files.map(file => {
              const key = scriptFileKey(file.projectId, file.relativePath)
              const selected = activeKey === key
              const isDirty = dirtyKeys.has(key)
              const counts = diagCountsByFile.get(key)
              return <button
                key={key}
                type="button"
                className={`ssis-script-file-row is-nested${selected ? ' is-selected' : ''}`}
                aria-current={selected ? 'true' : undefined}
                title={file.displayPath}
                onClick={() => setActiveKey(key)}
              >
                <span className="ssis-script-file-ico" aria-hidden="true">
                  <Icon name="file-code" />
                </span>
                <span className="ssis-script-file-name">
                  {file.relativePath}{isDirty ? ' *' : ''}
                </span>
                {counts && counts.errors > 0 && <span className="ssis-script-file-count is-error">{counts.errors}</span>}
                {counts && counts.errors === 0 && counts.warnings > 0 && <span className="ssis-script-file-count is-warn">{counts.warnings}</span>}
              </button>
            })}
          </div>)}
        </div>}

        <div className="ssis-script-files-footer">
          <span>
            AdhocWorkspace · {session.referenceCount} allowlisted refs{session.tier === 'tierB' && hasSdkRef ? ' · ScriptSdk' : ''}
          </span>
        </div>
      </aside>

      <SplitSash
        side="left"
        label="Resize Script project files"
        value={scriptRails.files.size}
        bounds={SCRIPT_FILES_BOUNDS}
        effectiveMin={scriptRails.files.effectiveMin}
        effectiveMax={scriptRails.files.effectiveMax}
        onDragPreview={scriptRails.files.onDragPreview}
        onCommit={scriptRails.files.onSizeChange}
        onReset={scriptRails.files.onSizeReset}
      />

      <div className="ssis-script-editor-col">
        <div className="ssis-script-crumb">
          <span className="ssis-script-crumb-path">{activeFile?.displayPath ?? session.sourcePath}</span>
          {activeFile?.readOnly && <span className="ssis-pill neutral">
            <Icon name="lock" />
            <span>Read-only generated</span>
          </span>}
          {activeFile?.isSharedLibrary && <span className="ssis-pill info">
            <Icon name="folder-library" />
            <span>Shared Library: {activeFile.projectName}</span>
          </span>}
          <span className="ssis-script-crumb-spacer" />
          <span className="ssis-script-crumb-meta">
            Ln {cursorPos.line}, Col {cursorPos.column} · {activeFile?.language === 'json' ? 'JSON' : 'C#'} · {session.tier === 'tierB'
              ? `${tierBTargetFramework}${runtimeDeployment === 'selfContained' ? ' · win-x64 self-contained' : ''} · 10k batch`
              : defaultTierATargetFramework}
          </span>
        </div>

        <div className="ssis-script-monaco" ref={containerRef} />

        <ResizableDock
          as="section"
          side="bottom"
          className="ssis-script-bottom"
          aria-label="Script diagnostics and build output"
          label="Resize Script diagnostics and build output"
          storageKey="ssis.script.bottom"
          defaultSize={168}
          minSize={100}
          maxSize={520}
          minOtherSize={160}
          maxShare={0.6}
        >
          <div className="ssis-script-bottom-bar" role="tablist" aria-label="Script diagnostics and build output">
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'problems'}
              className={`ssis-script-bottom-tab${bottomTab === 'problems' ? ' is-active' : ''}`}
              onClick={() => setBottomTab('problems')}
            >
              <Icon name={errorCount > 0 ? 'error' : 'warning'} />
              <span>Problems ({diagnostics.length}{diagnosticsTruncated ? '+' : ''})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'build'}
              className={`ssis-script-bottom-tab${bottomTab === 'build' ? ' is-active' : ''}`}
              onClick={() => setBottomTab('build')}
            >
              <Icon name="output" />
              <span>Build Output{buildOutcome ? (buildOutcome.ok ? ' · Succeeded' : ' · Failed') : ''}</span>
            </button>
            <span className="ssis-script-bottom-status">{statusMessage}</span>
          </div>

          {bottomTab === 'problems' ? <div className="ssis-script-problems" role="tabpanel" aria-label="Roslyn Problems">
            {diagnostics.length === 0
              ? <div className="ssis-script-empty-panel">
                <Icon name="pass" />
                <span>No Roslyn compiler errors or warnings in this script or its referenced shared libraries.</span>
              </div>
              : <ul className="ssis-script-problem-list">
                {diagnostics.map((item, idx) => <li key={`${item.projectId}:${item.relativePath}:${item.id}:${item.startLine}:${item.startColumn}:${idx}`}>
                  <button
                    type="button"
                    className={`ssis-script-problem-row sev-${item.severity}`}
                    onClick={() => jumpToLocation(item.projectId, item.relativePath, item.startLine, item.startColumn)}
                  >
                    <span className="ssis-script-problem-ico" aria-hidden="true">
                      <Icon name={item.severity === 'error' ? 'error' : item.severity === 'warning' ? 'warning' : 'info'} />
                    </span>
                    <span className="ssis-script-problem-code">{item.id}</span>
                    <span className="ssis-script-problem-msg">{item.message}</span>
                    <span className="ssis-script-problem-loc">
                      {item.projectId !== 'primary' ? `${item.projectId}/` : ''}{item.relativePath} ({item.startLine}, {item.startColumn})
                    </span>
                  </button>
                </li>)}
              </ul>}
          </div> : <div className="ssis-script-build-panel" role="tabpanel" aria-label={session.tier === 'tierB' ? 'Tier B Proxy Build Output' : 'Tier A Build Output'}>
            {!buildOutcome ? <div className="ssis-script-empty-panel">
              <Icon name="tools" />
              <span>{session.trusted
                ? (session.tier === 'tierB'
                  ? `Click Build Proxy to compile this Tier B (${tierBDisplayName} Proxy · ${deliveryMode === 'proxyPath' ? '$Project::ProxyPath' : 'SHA-256 Verified Cache'}) script via Main ScriptBuildRunner.`
                  : 'Click Build Script to compile this Tier A (net472) script via Main ScriptBuildRunner.')
                : 'Workspace is in Restricted Mode. Trust this workspace folder to run dotnet build.'}</span>
            </div> : <div className="ssis-script-build-details">
              <div className={`ssis-script-build-summary ${buildOutcome.ok ? 'is-ok' : 'is-error'}`}>
                <Icon name={buildOutcome.ok ? 'pass' : 'error'} />
                <strong>{buildOutcome.ok ? `Build succeeded in ${buildOutcome.durationMs} ms` : (buildOutcome.error ?? 'Build failed')}</strong>
                {buildOutcome.assemblyName && <span>Assembly: {buildOutcome.assemblyName} ({buildOutcome.assemblyByteLength ?? 0} bytes)</span>}
                {buildOutcome.workerSha256Hex && <span>SHA-256: {buildOutcome.workerSha256Hex.slice(0, 12)}</span>}
                {buildOutcome.deliveryMode && <span>Delivery: {buildOutcome.deliveryMode === 'proxyPath' ? '$Project::ProxyPath' : 'Verified Cache'}</span>}
                {buildOutcome.runtimeDeployment && <span>Runtime: {buildOutcome.runtimeDeployment === 'selfContained' ? 'Self-Contained (win-x64)' : 'Framework-Dependent'}</span>}
              </div>

              {buildOutcome.warnings.length > 0 && <div className="ssis-script-native-warnings" role="alert">
                <div className="ssis-script-native-warnings-head">
                  <Icon name="warning" />
                  <strong>Native / Mixed-Mode DLL Warnings ({buildOutcome.warnings.length})</strong>
                </div>
                <ul>
                  {buildOutcome.warnings.map((warn, i) => <li key={`${warn.code}:${warn.assemblyName}:${i}`}>
                    <code>{warn.assemblyName}</code>: {warn.message}
                  </li>)}
                </ul>
              </div>}

              {buildOutcome.diagnostics.length > 0 && <ul className="ssis-script-problem-list">
                {buildOutcome.diagnostics.map((diag, i) => <li key={`${diag.code ?? 'MSBUILD'}:${i}`} className={`ssis-script-problem-row sev-${diag.severity}`}>
                  <span className="ssis-script-problem-ico" aria-hidden="true">
                    <Icon name={diag.severity === 'error' ? 'error' : 'warning'} />
                  </span>
                  <span className="ssis-script-problem-code">{diag.code ?? 'MSBUILD'}</span>
                  <span className="ssis-script-problem-msg">{diag.message}</span>
                  {diag.file && <span className="ssis-script-problem-loc">{diag.file}{diag.line ? ` (${diag.line}${diag.column ? `, ${diag.column}` : ''})` : ''}</span>}
                </li>)}
              </ul>}

              {(buildOutcome.stdout || buildOutcome.stderr) && <pre className="ssis-script-build-log">
                {buildOutcome.stdout}{buildOutcome.stderr ? `\n${buildOutcome.stderr}` : ''}
              </pre>}
            </div>}
          </div>}
        </ResizableDock>
      </div>

      {inspectorOpen && <SplitSash
        side="right"
        label="Resize Script Binding Inspector"
        value={scriptRails.bindingInspector.size}
        bounds={SCRIPT_INSPECTOR_BOUNDS}
        effectiveMin={scriptRails.bindingInspector.effectiveMin}
        effectiveMax={scriptRails.bindingInspector.effectiveMax}
        onDragPreview={scriptRails.bindingInspector.onDragPreview}
        onCommit={scriptRails.bindingInspector.onSizeChange}
        onReset={scriptRails.bindingInspector.onSizeReset}
      />}

      <div
        className="ssis-script-inspector-slot"
        hidden={!inspectorOpen}
        style={inspectorOpen ? { width: `${scriptRails.bindingInspector.size}px` } : undefined}
      >
        <ScriptBindingInspector
          scriptName={session.scriptName}
          sourcePath={session.sourcePath}
          kind={session.kind}
          isLinked={effectiveIsLinked}
          trusted={session.trusted}
          usageSummary={effectiveUsageSummary}
          usages={effectiveUsages}
          contractScan={contractScan}
          loading={contractLoading}
          saving={savingBindings}
          detaching={detaching}
          canEditBindings={canEditBindings}
          canDetach={canDetach}
          onSaveBindings={handleSaveBindings}
          onDetach={handleDetachToLocal}
          onOpenPackage={handleJumpUsagePackage}
        />
      </div>
    </div>
  </section>
}
