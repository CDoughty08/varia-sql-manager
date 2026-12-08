import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, SsisStudioApi } from '../../../shared/contracts'
import type { SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  defaultTierBTargetFramework,
  formatDotNetTfmLabel,
  ssisNuGetPackageIdSchema,
  ssisNuGetPackageVersionSchema,
  type SsisProxyDeliveryMode,
  type SsisRuntimeDeploymentMode,
  type SsisScriptNuGetPackageRef,
  type SsisScriptScanContractView,
  type SsisScriptSharedLibraryRef,
  type SsisScriptTier,
  type SsisSharedScriptIndexEntry,
  type SsisSharedScriptUsage
} from '../../../shared/ssis-studio/scripts'
import type {
  ScriptLangCompletionItem,
  ScriptLangDiagnosticItem,
  SsisScriptEditorFile,
  SsisScriptEditorSession,
  SsisScriptTierABuildOutcome,
  SsisScriptVerifyNuGetResult,
  SsisSolutionCSharpLibraryView
} from '../../../shared/ssis-studio/script-lang'
import { useWorkbench } from '../core/WorkbenchContext'
import { typeScale } from '../../../shared/theme/metrics'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import { settingsDocumentOptions } from '../services/documents'
import PromoteSharedScriptModal from './PromoteSharedScriptModal'
import ScriptBindingInspector from './ScriptBindingInspector'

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
  readonly updateScriptManifestReferences?: SsisStudioApi['updateScriptManifestReferences']
  readonly createScriptFile?: SsisStudioApi['createScriptFile']
  readonly listSolutionCSharpLibraries?: SsisStudioApi['listSolutionCSharpLibraries']
  readonly verifyNuGetPackage?: SsisStudioApi['verifyNuGetPackage']
  readonly syncScriptWrappers?: SsisStudioApi['syncScriptWrappers']
  readonly promoteScriptToShared?: SsisStudioApi['promoteScriptToShared']
  readonly confirmClose?: (name: string) => Promise<ApiResult<'save' | 'discard' | 'cancel'>>
}

export interface ScriptEditorSettingsTarget {
  readonly projectId?: string
  readonly packageId: string
  readonly targetId: string
  readonly kind: 'scriptTask' | 'scriptComponent'
  readonly dataFlowTaskId?: string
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
  readonly onOpenScriptSettings?: (target: ScriptEditorSettingsTarget) => void
  readonly onDetached?: (newSourcePath: string) => void
}

export function scriptFileKey(projectId: string, relativePath: string): string {
  return `${projectId}::${relativePath}`
}

function modelUriString(sessionId: string, projectId: string, relativePath: string): string {
  const safePath = relativePath.replace(/^\/+/, '')
  return `inmemory://ssis-script/${encodeURIComponent(sessionId)}/${encodeURIComponent(projectId)}/${safePath}`
}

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

function mapMarkerSeverity(monaco: typeof Monaco, severity: ScriptLangDiagnosticItem['severity']): Monaco.MarkerSeverity {
  if (severity === 'error') return monaco.MarkerSeverity.Error
  if (severity === 'warning') return monaco.MarkerSeverity.Warning
  return monaco.MarkerSeverity.Info
}

function formatTargetSql(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

const diagnosticsOwner = 'varia-ssis-roslyn'
const editDebounceMs = 180
const newCsFileRegex = /^[A-Za-z_][A-Za-z0-9_.-]{0,60}\.cs$/
const reservedWindowsNames = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
])
const reservedLegacyWrapperNames = new Set(['bufferwrapper.cs', 'componentwrapper.cs'])

function validateNewCSharpFileName(raw: string, existingFiles: readonly SsisScriptEditorFile[]): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Enter a C# file name (for example, Helper.cs).'
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return 'File name must be a single file inside the script folder.'
  }
  if (!newCsFileRegex.test(trimmed)) {
    return 'File name must start with a letter or underscore, use letters/digits/._-, and end with .cs.'
  }
  const lower = trimmed.toLowerCase()
  if (lower.endsWith('.g.cs')) {
    return 'Files ending in .g.cs are reserved for auto-generated wrappers.'
  }
  if (reservedLegacyWrapperNames.has(lower)) {
    return `${trimmed} is reserved for auto-generated SSIS script wrappers.`
  }
  const stem = lower.slice(0, lower.indexOf('.'))
  if (reservedWindowsNames.has(stem)) {
    return `"${trimmed}" uses a reserved Windows device name.`
  }
  if (existingFiles.some(f => !f.isSharedLibrary && f.relativePath.toLowerCase() === lower)) {
    return `A file named "${trimmed}" already exists in this script.`
  }
  return null
}

function toManifestSharedLibs(session: SsisScriptEditorSession): SsisScriptSharedLibraryRef[] {
  return session.sharedLibraries.map(lib => ({
    path: lib.manifestPath ?? lib.rootRelativePath,
    ...(lib.targetFramework ? { targetFramework: lib.targetFramework } : {})
  }))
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
  onOpenScriptSettings,
  onDetached
}: ScriptEditorTabProps) {
  const workbench = useWorkbench()
  const resolvedApi: ScriptEditorApi | undefined = api ?? (typeof window !== 'undefined' ? window.varia?.ssisStudio : undefined)

  const [session, setSession] = useState<SsisScriptEditorSession>(initialSession)
  const [switchingTier, setSwitchingTier] = useState(false)
  const [contractScan, setContractScan] = useState<SsisScriptScanContractView | null>(initialContractScan)
  const [contractLoading, setContractLoading] = useState(false)
  const [savingBindings, setSavingBindings] = useState(false)
  const [detaching, setDetaching] = useState(false)
  const [syncingWrappers, setSyncingWrappers] = useState(false)
  const [promoteModalOpen, setPromoteModalOpen] = useState(false)

  // Left sidebar inline forms (+ File, + NuGet + Verify, + Lib)
  const [addFileOpen, setAddFileOpen] = useState(false)
  const [newFileName, setNewFileName] = useState('')
  const [addFileError, setAddFileError] = useState('')
  const [creatingFile, setCreatingFile] = useState(false)

  const [addNugetOpen, setAddNugetOpen] = useState(false)
  const [nugetId, setNugetId] = useState('')
  const [nugetVersion, setNugetVersion] = useState('')
  const [nugetError, setNugetError] = useState('')
  const [verifyingNuget, setVerifyingNuget] = useState(false)
  const [verifyResult, setVerifyResult] = useState<SsisScriptVerifyNuGetResult | null>(null)
  const [updatingRefs, setUpdatingRefs] = useState(false)

  const [addLibOpen, setAddLibOpen] = useState(false)
  const [availableLibs, setAvailableLibs] = useState<readonly SsisSolutionCSharpLibraryView[]>([])
  const [loadingLibs, setLoadingLibs] = useState(false)
  const [selectedLibPath, setSelectedLibPath] = useState('')
  const [libError, setLibError] = useState('')

  const workspaceSolutionName = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    () => workbench.ssisStudio?.getSnapshot?.().workspace?.name ?? '',
    () => workbench.ssisStudio?.getSnapshot?.().workspace?.name ?? ''
  )

  const storeSharedScripts = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    () => workbench.ssisStudio?.getSnapshot?.().sharedScripts ?? emptySharedList,
    () => workbench.ssisStudio?.getSnapshot?.().sharedScripts ?? emptySharedList
  )

  const workspaceProjects = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    () => workbench.ssisStudio?.getSnapshot?.().workspace?.projects ?? emptyProjectList,
    () => workbench.ssisStudio?.getSnapshot?.().workspace?.projects ?? emptyProjectList
  )

  const matchedSharedEntry = useMemo(() => {
    const norm = session.sourcePath.replace(/\\/g, '/').toLowerCase()
    return storeSharedScripts.find(entry => entry.sourcePath.replace(/\\/g, '/').toLowerCase() === norm)
  }, [storeSharedScripts, session.sourcePath])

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

  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => Boolean(
    initialSession.isLinked || initialContractScan || matchedSharedEntry
  ))

  const sessionRef = useRef(session)
  sessionRef.current = session
  const resolvedApiRef = useRef(resolvedApi)
  resolvedApiRef.current = resolvedApi
  const resolvedBindingTargetRef = useRef(resolvedBindingTarget)
  resolvedBindingTargetRef.current = resolvedBindingTarget
  const contractScanSeqRef = useRef(0)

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
        setContractScan(res.value)
        if (res.value.isShared
          || res.value.contract.inputs.length > 0
          || res.value.contract.outputs.length > 0
          || res.value.contract.inputColumns.length > 0
          || res.value.contract.outputColumns.length > 0) {
          setInspectorOpen(true)
        }
      }
    } catch {
      // Ignore transient scan failures; diagnostics panel remains usable.
    } finally {
      if (mountedRef.current && seq === contractScanSeqRef.current) {
        setContractLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    setSession(initialSession)
  }, [initialSession])

  useEffect(() => {
    if (initialContractScan) {
      setContractScan(initialContractScan)
      return
    }
    void refreshContractScan()
    return () => { contractScanSeqRef.current += 1 }
  }, [resolvedApi, session.projectId, session.sourcePath, resolvedBindingTarget?.projectId, resolvedBindingTarget?.packageId, resolvedBindingTarget?.targetId, initialContractScan, refreshContractScan])

  const defaultFile = useMemo(() => {
    if (initialActiveFileKey) {
      const match = session.files.find(f => scriptFileKey(f.projectId, f.relativePath) === initialActiveFileKey)
      if (match) return match
    }
    return session.files.find(f => !f.isSharedLibrary && !f.readOnly && f.language === 'csharp')
      ?? session.files[0]
  }, [session.files, initialActiveFileKey])

  const [activeKey, setActiveKey] = useState<string>(() => defaultFile ? scriptFileKey(defaultFile.projectId, defaultFile.relativePath) : '')
  const [dirtyKeys, setDirtyKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [diagnostics, setDiagnostics] = useState<readonly ScriptLangDiagnosticItem[]>(initialDiagnostics)
  const [diagnosticsTruncated, setDiagnosticsTruncated] = useState(false)
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false)
  const [buildOutcome, setBuildOutcome] = useState<SsisScriptTierABuildOutcome | null>(initialBuildOutcome)
  const [building, setBuilding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [bottomTab, setBottomTab] = useState<'problems' | 'build'>(initialBuildOutcome ? 'build' : 'problems')
  const [statusMessage, setStatusMessage] = useState('')
  const [cursorPos, setCursorPos] = useState<{ line: number; column: number }>({ line: 1, column: 1 })

  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelsRef = useRef<Map<string, Monaco.editor.ITextModel>>(new Map())
  const contentListenersRef = useRef<Map<string, Monaco.IDisposable>>(new Map())
  const fileByKeyRef = useRef<Map<string, SsisScriptEditorFile>>(new Map())
  const savedTextRef = useRef<Map<string, string>>(new Map())
  const syncedTextRef = useRef<Map<string, string>>(new Map())
  const fileSyncSeqRef = useRef<Map<string, number>>(new Map())
  const lastSyncedSeqRef = useRef<Map<string, number>>(new Map())
  const dirtyRevisionsRef = useRef<Map<string, number>>(new Map())
  const dirtyDisposersRef = useRef<Map<string, { dispose(): void }>>(new Map())
  const pendingDirtyBuffersRef = useRef<Map<string, string>>(new Map())
  const debounceTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const fileOpChainRef = useRef<Map<string, Promise<void>>>(new Map())
  const savingCountRef = useRef(0)
  const mountedRef = useRef(true)
  const diagEpochRef = useRef(0)
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey
  const dirtyKeysRef = useRef(dirtyKeys)
  dirtyKeysRef.current = dirtyKeys

  const fileByKey = useMemo(() => {
    const map = new Map<string, SsisScriptEditorFile>()
    for (const file of session.files) map.set(scriptFileKey(file.projectId, file.relativePath), file)
    return map
  }, [session.files])
  fileByKeyRef.current = fileByKey

  const activeFile = fileByKey.get(activeKey) ?? defaultFile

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

  const applyDiagnosticsMarkers = useCallback((items: readonly ScriptLangDiagnosticItem[]) => {
    const monaco = workbench.monaco
    const grouped = new Map<string, Monaco.editor.IMarkerData[]>()
    for (const item of items) {
      const key = scriptFileKey(item.projectId, item.relativePath)
      const list = grouped.get(key) ?? []
      list.push({
        severity: mapMarkerSeverity(monaco, item.severity),
        code: item.id,
        message: item.message,
        startLineNumber: Math.max(1, item.startLine),
        startColumn: Math.max(1, item.startColumn),
        endLineNumber: Math.max(1, item.endLine),
        endColumn: Math.max(1, item.endColumn)
      })
      grouped.set(key, list)
    }
    for (const [key, model] of modelsRef.current.entries()) {
      if (model.isDisposed()) continue
      monaco.editor.setModelMarkers(model, diagnosticsOwner, grouped.get(key) ?? [])
    }
  }, [workbench.monaco])

  const refreshDiagnostics = useCallback(async () => {
    if (!resolvedApi?.scriptDiagnostics || !mountedRef.current) return
    const epoch = ++diagEpochRef.current
    setDiagnosticsLoading(true)
    try {
      const result = await resolvedApi.scriptDiagnostics({ sessionId: session.sessionId })
      if (!mountedRef.current || epoch !== diagEpochRef.current) return
      if (result.ok) {
        setDiagnostics(result.value.items)
        setDiagnosticsTruncated(result.value.truncated)
        applyDiagnosticsMarkers(result.value.items)
      }
    } finally {
      if (mountedRef.current && epoch === diagEpochRef.current) setDiagnosticsLoading(false)
    }
  }, [resolvedApi, session.sessionId, applyDiagnosticsMarkers])

  const enqueueFileOp = useCallback(<T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = fileOpChainRef.current.get(key) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    const tail = run.then(() => undefined, () => undefined)
    fileOpChainRef.current.set(key, tail)
    void tail.finally(() => {
      if (fileOpChainRef.current.get(key) === tail) {
        fileOpChainRef.current.delete(key)
      }
    })
    return run
  }, [])

  const flushPendingUpdate = useCallback(async (key: string, triggerDiagnostics = false): Promise<void> => {
    const timer = debounceTimersRef.current.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      debounceTimersRef.current.delete(key)
    }
    await enqueueFileOp(key, async () => {
      const file = fileByKeyRef.current.get(key)
      const model = modelsRef.current.get(key)
      const updateScriptDocument = resolvedApiRef.current?.updateScriptDocument
      if (!file || file.readOnly || file.language !== 'csharp' || !model || model.isDisposed() || !updateScriptDocument) {
        return
      }
      const currentText = model.getValue()
      if (syncedTextRef.current.get(key) === currentText) return

      const opSeq = (fileSyncSeqRef.current.get(key) ?? 0) + 1
      fileSyncSeqRef.current.set(key, opSeq)
      const updated = await updateScriptDocument({
        sessionId: sessionRef.current.sessionId,
        projectId: file.projectId,
        relativePath: file.relativePath,
        content: currentText
      })
      if (updated.ok) {
        if ((lastSyncedSeqRef.current.get(key) ?? 0) < opSeq) {
          lastSyncedSeqRef.current.set(key, opSeq)
          syncedTextRef.current.set(key, currentText)
        }
        if (triggerDiagnostics && mountedRef.current) {
          await refreshDiagnostics()
        }
      }
    })
  }, [enqueueFileOp, refreshDiagnostics])

  const saveFileByKey = useCallback(async (key: string): Promise<boolean> => {
    const timer = debounceTimersRef.current.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      debounceTimersRef.current.delete(key)
    }
    return enqueueFileOp(key, async () => {
      const file = fileByKeyRef.current.get(key)
      const model = modelsRef.current.get(key)
      const saveScriptFile = resolvedApiRef.current?.saveScriptFile
      if (!file || file.readOnly || !model || model.isDisposed() || !saveScriptFile) return true
      savingCountRef.current += 1
      if (mountedRef.current) setSaving(true)
      try {
        const content = model.getValue()
        const opSeq = (fileSyncSeqRef.current.get(key) ?? 0) + 1
        fileSyncSeqRef.current.set(key, opSeq)
        const res = await saveScriptFile({
          sessionId: sessionRef.current.sessionId,
          projectId: file.projectId,
          relativePath: file.relativePath,
          content
        })
        if (!mountedRef.current) return res.ok
        if (!res.ok) {
          setStatusMessage(res.error)
          return false
        }
        savedTextRef.current.set(key, content)
        if ((lastSyncedSeqRef.current.get(key) ?? 0) < opSeq) {
          lastSyncedSeqRef.current.set(key, opSeq)
          syncedTextRef.current.set(key, content)
        }
        if (!model.isDisposed() && model.getValue() === content) {
          setDirtyKeys(prev => {
            if (!prev.has(key)) return prev
            const next = new Set(prev)
            next.delete(key)
            return next
          })
          dirtyDisposersRef.current.get(key)?.dispose()
          dirtyDisposersRef.current.delete(key)
        }
        setStatusMessage(`Saved ${file.relativePath}`)
        void refreshDiagnostics()
        void refreshContractScan()
        return true
      } finally {
        savingCountRef.current = Math.max(0, savingCountRef.current - 1)
        if (mountedRef.current && savingCountRef.current === 0) setSaving(false)
      }
    })
  }, [enqueueFileOp, refreshDiagnostics, refreshContractScan])

  const markFileDirtyState = useCallback((key: string, dirty: boolean) => {
    const file = fileByKeyRef.current.get(key)
    setDirtyKeys(prev => {
      const has = prev.has(key)
      if (has === dirty) return prev
      const next = new Set(prev)
      if (dirty) next.add(key)
      else next.delete(key)
      return next
    })
    if (dirty && file) {
      const rev = (dirtyRevisionsRef.current.get(key) ?? 0) + 1
      dirtyRevisionsRef.current.set(key, rev)
      dirtyDisposersRef.current.get(key)?.dispose()
      const docId = `ssis-script:${session.sessionId}:${key}`
      const disposer = workbench.ssisStudio.registerDirtyDocument(
        {
          id: docId,
          projectId: session.projectId,
          name: `${session.scriptName}/${file.relativePath}`,
          revision: rev
        },
        () => saveFileByKey(key)
      )
      dirtyDisposersRef.current.set(key, disposer)
    } else {
      dirtyDisposersRef.current.get(key)?.dispose()
      dirtyDisposersRef.current.delete(key)
    }
  }, [session.projectId, session.scriptName, session.sessionId, workbench.ssisStudio, saveFileByKey])

  const jumpToLocation = useCallback((projectId: string, relativePath: string, line: number, column: number) => {
    const key = scriptFileKey(projectId, relativePath)
    if (!fileByKeyRef.current.has(key)) return
    setActiveKey(key)
    const editor = editorRef.current
    const model = modelsRef.current.get(key)
    if (editor && model && !model.isDisposed()) {
      if (editor.getModel() !== model) editor.setModel(model)
      const target = { lineNumber: Math.max(1, line), column: Math.max(1, column) }
      editor.setPosition(target)
      editor.revealPositionInCenter(target)
      editor.focus()
    }
  }, [])

  const handleGoToDefinition = useCallback(async () => {
    const editor = editorRef.current
    const key = activeKeyRef.current
    const file = fileByKeyRef.current.get(key)
    if (!editor || !file || file.language !== 'csharp' || !resolvedApi?.scriptDefinition) return
    const pos = editor.getPosition()
    if (!pos) return
    await flushPendingUpdate(key)
    if (!mountedRef.current) return
    const result = await resolvedApi.scriptDefinition({
      sessionId: session.sessionId,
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
  }, [resolvedApi, session.sessionId, jumpToLocation, flushPendingUpdate])

  const handleSaveActive = useCallback(async () => {
    await saveFileByKey(activeKeyRef.current)
  }, [saveFileByKey])

  const deliveryMode: SsisProxyDeliveryMode = session.proxyDeliveryMode ?? 'proxyPath'
  const runtimeDeployment: SsisRuntimeDeploymentMode = session.runtimeDeployment ?? 'frameworkDependent'
  const tierBTargetFramework = session.tier === 'tierB' && session.targetFramework ? session.targetFramework : defaultTierBTargetFramework
  const tierBDisplayName = formatDotNetTfmLabel(tierBTargetFramework)
  const hasSdkRef = session.referenceNames.some(name => name.toLowerCase() === 'varia.ssis.scriptsdk.dll')

  const captureDirtyBuffers = useCallback(() => {
    const captured = new Map<string, string>()
    for (const [key, model] of modelsRef.current.entries()) {
      const file = fileByKeyRef.current.get(key)
      if (!file || file.readOnly || model.isDisposed()) continue
      const currentValue = model.getValue()
      if (dirtyKeysRef.current.has(key) || currentValue !== (savedTextRef.current.get(key) ?? '')) {
        captured.set(key, currentValue)
      }
    }
    pendingDirtyBuffersRef.current = captured
  }, [])

  const adoptReloadedSession = useCallback((
    nextSession: SsisScriptEditorSession,
    options?: { readonly selectFileKey?: string; readonly preserveDirty?: boolean }
  ) => {
    if (options?.preserveDirty !== false) {
      captureDirtyBuffers()
    } else {
      pendingDirtyBuffersRef.current = new Map()
      for (const disposer of dirtyDisposersRef.current.values()) disposer.dispose()
      dirtyDisposersRef.current.clear()
      setDirtyKeys(new Set())
    }
    setSession(nextSession)
    if (options?.selectFileKey) {
      setActiveKey(options.selectFileKey)
    }
    onSessionChange?.(nextSession)
    workbench.ssisStudio?.setActiveScriptSession?.(nextSession)
  }, [captureDirtyBuffers, onSessionChange, workbench.ssisStudio])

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
      adoptReloadedSession(localNext, { preserveDirty: true })
      setStatusMessage(nextTier === 'tierB'
        ? `Switched to Tier B (${defaultTierBDisplayName} Proxy · ${resolvedDelivery === 'proxyPath' ? '$Project::ProxyPath' : 'Verified Cache'}${resolvedRuntime === 'selfContained' ? ' · Self-Contained win-x64' : ''}).`
        : 'Switched to Tier A (net472 native).')
      return
    }

    setSwitchingTier(true)
    try {
      const res = await resolvedApi.setScriptTier({
        sessionId: session.sessionId,
        tier: nextTier,
        ...(nextTier === 'tierB' ? { proxyDeliveryMode: resolvedDelivery } : {}),
        ...(nextTier === 'tierB' && sendRuntime ? { runtimeDeployment: resolvedRuntime } : {})
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setStatusMessage(res.error)
        return
      }
      adoptReloadedSession(res.value, { preserveDirty: true })
      const activeTierBLabel = formatDotNetTfmLabel(res.value.targetFramework ?? defaultTierBTargetFramework)
      const activeRuntime = res.value.runtimeDeployment ?? resolvedRuntime
      setStatusMessage(nextTier === 'tierB'
        ? `Tier B (${activeTierBLabel} Proxy) active · ${resolvedDelivery === 'proxyPath' ? '$Project::ProxyPath' : 'SHA-256 Verified Cache'}${activeRuntime === 'selfContained' ? ' · Self-Contained (win-x64)' : ''}`
        : 'Tier A (net472) active.')
    } finally {
      if (mountedRef.current) setSwitchingTier(false)
    }
  }, [switchingTier, session, deliveryMode, runtimeDeployment, resolvedApi, adoptReloadedSession])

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
      for (const key of [...dirtyKeysRef.current]) {
        const ok = await saveFileByKey(key)
        if (!ok) return
      }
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
  }, [resolvedApi, session.tier, session.trusted, session.sessionId, session.scriptName, session.runtimeDeployment, deliveryMode, runtimeDeployment, tierBDisplayName, saveFileByKey])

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
  }, [resolvedBindingTarget, session.sourcePath, effectiveIsLinked, resolvedApi, workbench.ssisStudio])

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
      if (dirtyKeysRef.current.size > 0) {
        const dirtyList = [...dirtyKeysRef.current]
        const confirmCloseFn = resolvedApi.confirmClose ?? (typeof window !== 'undefined' ? window.varia?.confirmClose : undefined)
        if (confirmCloseFn) {
          for (const key of dirtyList) {
            const file = fileByKeyRef.current.get(key)
            const label = file ? `${session.scriptName}/${file.relativePath}` : key
            const decision = await confirmCloseFn(label)
            if (!mountedRef.current || !decision.ok || decision.value === 'cancel') {
              return
            }
            if (decision.value === 'save') {
              const ok = await saveFileByKey(key)
              if (!ok || !mountedRef.current) return
            }
          }
        } else {
          for (const key of dirtyList) {
            const ok = await saveFileByKey(key)
            if (!ok || !mountedRef.current) return
          }
        }
      }

      const oldSessionId = session.sessionId
      const res = await resolvedApi.detachSharedScript({
        projectId: resolvedBindingTarget.projectId,
        packageId: resolvedBindingTarget.packageId,
        targetId: resolvedBindingTarget.targetId
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setStatusMessage(res.error)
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
        if (!mountedRef.current) {
          if (reopened.ok) {
            void resolvedApi.closeScriptSession?.({ sessionId: reopened.value.sessionId }).catch(() => {})
          }
          return
        }
        if (!reopened.ok) {
          setStatusMessage(`Detached to ${res.value.newSourcePath}, but reopening the local script session failed: ${reopened.error}`)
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

      const nextPrimary = nextSession.files.find(f => !f.isSharedLibrary && !f.readOnly && f.language === 'csharp')
        ?? nextSession.files[0]
      for (const disposer of dirtyDisposersRef.current.values()) disposer.dispose()
      dirtyDisposersRef.current.clear()
      setDirtyKeys(new Set())
      setSession(nextSession)
      if (nextPrimary) {
        setActiveKey(scriptFileKey(nextPrimary.projectId, nextPrimary.relativePath))
      }
      workbench.ssisStudio?.setActiveScriptSession?.(nextSession)
      onSessionChange?.(nextSession)
      onDetached?.(res.value.newSourcePath)
      void workbench.ssisStudio?.refreshSharedScripts?.()
      setStatusMessage(`Detached to local copy: ${res.value.newSourcePath} (${res.value.newVstaProjectName}).`)
    } finally {
      if (mountedRef.current) setDetaching(false)
    }
  }, [effectiveIsLinked, detaching, resolvedBindingTarget, session, resolvedApi, saveFileByKey, onSessionChange, onDetached, workbench.ssisStudio])

  const handleJumpUsagePackage = useCallback((pkg: { readonly projectId: string; readonly packageName: string; readonly packageRelativePath: string }) => {
    if (onOpenPackage) {
      onOpenPackage(pkg)
      return
    }
    const ws = workbench.ssisStudio?.getSnapshot?.().workspace
    const proj = ws?.projects.find(p => p.id === pkg.projectId)
    const found = proj?.packages.find(p => p.name.toLowerCase() === pkg.packageName.toLowerCase()
      || p.relativePath.replace(/\\/g, '/').toLowerCase() === pkg.packageRelativePath.replace(/\\/g, '/').toLowerCase())
    if (found) {
      workbench.ssisStudio.openPackage({ id: found.id, name: found.name, projectId: pkg.projectId })
    }
  }, [onOpenPackage, workbench.ssisStudio])

  const handleOpenSettings = useCallback(() => {
    if (!resolvedBindingTarget) return
    const target: ScriptEditorSettingsTarget = {
      ...(resolvedBindingTarget.projectId && resolvedBindingTarget.projectId !== resolvedBindingTarget.packageId
        ? { projectId: resolvedBindingTarget.projectId }
        : {}),
      packageId: resolvedBindingTarget.packageId,
      targetId: resolvedBindingTarget.targetId,
      kind: session.kind
    }
    if (onOpenScriptSettings) {
      onOpenScriptSettings(target)
    } else {
      workbench.ssisStudio?.openScriptTargetSettings?.(target)
    }
  }, [resolvedBindingTarget, session.kind, onOpenScriptSettings, workbench.ssisStudio])

  const handleSyncWrappers = useCallback(async () => {
    if (syncingWrappers || !resolvedBindingTarget || !resolvedApi?.syncScriptWrappers) return
    setSyncingWrappers(true)
    try {
      const projParam = resolvedBindingTarget.projectId && resolvedBindingTarget.projectId !== resolvedBindingTarget.packageId
        ? { projectId: resolvedBindingTarget.projectId }
        : {}
      const res = await resolvedApi.syncScriptWrappers({
        ...projParam,
        packageId: resolvedBindingTarget.packageId,
        targetId: resolvedBindingTarget.targetId
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setStatusMessage(res.error)
        return
      }
      if (resolvedApi.openScript) {
        const oldSessionId = session.sessionId
        const reopened = await resolvedApi.openScript({
          ...(session.projectId ? { projectId: session.projectId } : {}),
          sourcePath: session.sourcePath,
          scriptName: session.scriptName,
          ...(session.packageName ? { packageName: session.packageName } : {}),
          packageId: resolvedBindingTarget.packageId,
          targetId: resolvedBindingTarget.targetId,
          kind: session.kind
        })
        if (!mountedRef.current) {
          if (reopened.ok && reopened.value.sessionId !== oldSessionId) {
            void resolvedApi.closeScriptSession?.({ sessionId: reopened.value.sessionId }).catch(() => {})
          }
          return
        }
        if (reopened.ok) {
          adoptReloadedSession(reopened.value, { preserveDirty: true })
          if (oldSessionId && oldSessionId !== reopened.value.sessionId) {
            void resolvedApi.closeScriptSession?.({ sessionId: oldSessionId }).catch(() => {})
          }
        } else {
          setStatusMessage(`Wrappers regenerated, but reopening script session failed: ${reopened.error}`)
          return
        }
      }
      const count = res.value.writtenFiles.length
      setStatusMessage(count > 0
        ? `Synced ${count} wrapper ${count === 1 ? 'file' : 'files'} (${res.value.writtenFiles.join(', ')}).`
        : 'Wrappers are up to date.')
    } finally {
      if (mountedRef.current) setSyncingWrappers(false)
    }
  }, [syncingWrappers, resolvedBindingTarget, resolvedApi, session, adoptReloadedSession])

  const handlePromoteConfirm = useCallback(async (payload: { readonly sharedName: string; readonly removeLocalFolder: boolean }) => {
    if (!resolvedBindingTarget || !resolvedApi?.promoteScriptToShared) {
      return { ok: false, error: 'Promote to Shared Script is unavailable in this session.' }
    }
    // Flush & save all dirty Monaco buffers BEFORE copying to shared-scripts/ so zero edits are lost.
    for (const key of [...dirtyKeysRef.current]) {
      const ok = await saveFileByKey(key)
      if (!ok || !mountedRef.current) {
        return { ok: false, error: 'Could not save unsaved script edits before promoting.' }
      }
    }
    const projParam = resolvedBindingTarget.projectId && resolvedBindingTarget.projectId !== resolvedBindingTarget.packageId
      ? { projectId: resolvedBindingTarget.projectId }
      : {}
    const oldSessionId = session.sessionId
    const res = await resolvedApi.promoteScriptToShared({
      ...projParam,
      packageId: resolvedBindingTarget.packageId,
      targetId: resolvedBindingTarget.targetId,
      sharedName: payload.sharedName,
      removeLocalFolder: payload.removeLocalFolder
    })
    if (!mountedRef.current) return { ok: false, error: 'Script editor closed.' }
    if (!res.ok) {
      return { ok: false, error: res.error, code: res.code }
    }

    let nextSession: SsisScriptEditorSession
    if (resolvedApi.openScript) {
      const reopened = await resolvedApi.openScript({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        sourcePath: res.value.newSourcePath,
        scriptName: payload.sharedName,
        ...(session.packageName ? { packageName: session.packageName } : {}),
        packageId: resolvedBindingTarget.packageId,
        targetId: resolvedBindingTarget.targetId,
        kind: session.kind
      })
      if (!mountedRef.current) {
        if (reopened.ok && reopened.value.sessionId !== oldSessionId) {
          void resolvedApi.closeScriptSession?.({ sessionId: reopened.value.sessionId }).catch(() => {})
        }
        return { ok: true }
      }
      if (!reopened.ok) {
        setPromoteModalOpen(false)
        setStatusMessage(`Promoted to ${res.value.newSourcePath}, but reopening the shared script session failed: ${reopened.error}`)
        void workbench.ssisStudio?.refreshSharedScripts?.()
        return { ok: true }
      }
      nextSession = { ...reopened.value, isLinked: true }
      if (oldSessionId && oldSessionId !== nextSession.sessionId) {
        void resolvedApi.closeScriptSession?.({ sessionId: oldSessionId }).catch(() => {})
      }
    } else {
      nextSession = {
        ...session,
        sourcePath: res.value.newSourcePath,
        scriptName: payload.sharedName,
        isLinked: true
      }
    }
    const nextPrimary = nextSession.files.find(f => !f.isSharedLibrary && !f.readOnly && f.language === 'csharp')
      ?? nextSession.files[0]
    adoptReloadedSession(nextSession, {
      preserveDirty: false,
      ...(nextPrimary ? { selectFileKey: scriptFileKey(nextPrimary.projectId, nextPrimary.relativePath) } : {})
    })
    setPromoteModalOpen(false)
    void workbench.ssisStudio?.refreshSharedScripts?.()
    setStatusMessage(`Promoted to shared script: ${res.value.newSourcePath}.`)
    return { ok: true }
  }, [resolvedBindingTarget, resolvedApi, saveFileByKey, session, adoptReloadedSession, workbench.ssisStudio])

  const handleCreateFile = useCallback(async () => {
    if (creatingFile || !resolvedApi?.createScriptFile) return
    const validationErr = validateNewCSharpFileName(newFileName, session.files)
    if (validationErr) {
      setAddFileError(validationErr)
      return
    }
    const trimmed = newFileName.trim()
    setCreatingFile(true)
    setAddFileError('')
    try {
      const res = await resolvedApi.createScriptFile({
        sessionId: session.sessionId,
        fileName: trimmed
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setAddFileError(res.error)
        return
      }
      adoptReloadedSession(res.value.session, {
        preserveDirty: true,
        selectFileKey: scriptFileKey('primary', res.value.createdRelativePath)
      })
      setAddFileOpen(false)
      setNewFileName('')
      setStatusMessage(`Created ${res.value.createdRelativePath}.`)
    } finally {
      if (mountedRef.current) setCreatingFile(false)
    }
  }, [creatingFile, resolvedApi, newFileName, session.files, session.sessionId, adoptReloadedSession])

  const handleVerifyNuGet = useCallback(async () => {
    if (!session.trusted || verifyingNuget || !resolvedApi?.verifyNuGetPackage) return
    const id = nugetId.trim()
    const version = nugetVersion.trim()
    const idCheck = ssisNuGetPackageIdSchema.safeParse(id)
    if (!idCheck.success) {
      setNugetError('Enter a valid NuGet package ID (letters, digits, ., _, -).')
      return
    }
    const verCheck = ssisNuGetPackageVersionSchema.safeParse(version)
    if (!verCheck.success) {
      setNugetError('Enter a valid NuGet package version (for example, 13.0.3).')
      return
    }
    setNugetError('')
    setVerifyResult(null)
    setVerifyingNuget(true)
    try {
      const res = await resolvedApi.verifyNuGetPackage({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.packageId ? { ssisPackageId: session.packageId } : {}),
        packageId: id,
        version
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setNugetError(res.error)
        return
      }
      setVerifyResult(res.value)
    } finally {
      if (mountedRef.current) setVerifyingNuget(false)
    }
  }, [session.trusted, session.projectId, session.packageId, verifyingNuget, resolvedApi, nugetId, nugetVersion])

  const applyManifestRefsUpdate = useCallback(async (
    patch: {
      readonly packages?: readonly SsisScriptNuGetPackageRef[]
      readonly sharedLibraries?: readonly SsisScriptSharedLibraryRef[]
    },
    successMessage: string
  ): Promise<boolean> => {
    if (updatingRefs || !resolvedApi?.updateScriptManifestReferences) return false
    setUpdatingRefs(true)
    try {
      const res = await resolvedApi.updateScriptManifestReferences({
        sessionId: session.sessionId,
        ...(patch.packages !== undefined ? { packages: [...patch.packages] } : {}),
        ...(patch.sharedLibraries !== undefined ? { sharedLibraries: [...patch.sharedLibraries] } : {})
      })
      if (!mountedRef.current) return false
      if (!res.ok) {
        setStatusMessage(res.error)
        return false
      }
      if (res.value.reloadedSession) {
        adoptReloadedSession(res.value.reloadedSession, { preserveDirty: true })
      } else {
        const updatedSession: SsisScriptEditorSession = {
          ...sessionRef.current,
          packages: res.value.packages
        }
        setSession(updatedSession)
        onSessionChange?.(updatedSession)
        workbench.ssisStudio?.setActiveScriptSession?.(updatedSession)
      }
      setStatusMessage(successMessage)
      return true
    } finally {
      if (mountedRef.current) setUpdatingRefs(false)
    }
  }, [updatingRefs, resolvedApi, session.sessionId, adoptReloadedSession, onSessionChange, workbench.ssisStudio])

  const handleAddNuGet = useCallback(async () => {
    const id = nugetId.trim()
    const version = nugetVersion.trim()
    const idCheck = ssisNuGetPackageIdSchema.safeParse(id)
    if (!idCheck.success) {
      setNugetError('Enter a valid NuGet package ID (letters, digits, ., _, -).')
      return
    }
    const verCheck = ssisNuGetPackageVersionSchema.safeParse(version)
    if (!verCheck.success) {
      setNugetError('Enter a valid NuGet package version (for example, 13.0.3).')
      return
    }
    const currentPackages = session.packages ?? []
    if (currentPackages.some(p => p.id.toLowerCase() === id.toLowerCase())) {
      setNugetError(`NuGet package "${id}" is already referenced.`)
      return
    }
    setNugetError('')
    const ok = await applyManifestRefsUpdate(
      { packages: [...currentPackages, { id, version }] },
      `Added NuGet reference ${id} ${version} (restores on ${session.tier === 'tierB' ? 'Build Proxy' : 'Build Script'}).`
    )
    if (ok && mountedRef.current) {
      setAddNugetOpen(false)
      setNugetId('')
      setNugetVersion('')
      setVerifyResult(null)
    }
  }, [nugetId, nugetVersion, session.packages, session.tier, applyManifestRefsUpdate])

  const handleRemoveNuGet = useCallback(async (idToRemove: string) => {
    const currentPackages = session.packages ?? []
    const nextPackages = currentPackages.filter(p => p.id.toLowerCase() !== idToRemove.toLowerCase())
    await applyManifestRefsUpdate(
      { packages: nextPackages },
      `Removed NuGet reference ${idToRemove}.`
    )
  }, [session.packages, applyManifestRefsUpdate])

  const handleOpenAddLib = useCallback(async () => {
    if (addLibOpen) {
      setAddLibOpen(false)
      return
    }
    setAddNugetOpen(false)
    setAddFileOpen(false)
    setAddLibOpen(true)
    setLibError('')
    if (!resolvedApi?.listSolutionCSharpLibraries) {
      setAvailableLibs([])
      return
    }
    setLoadingLibs(true)
    try {
      const res = await resolvedApi.listSolutionCSharpLibraries({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.packageId ? { packageId: session.packageId } : {})
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setLibError(res.error)
        setAvailableLibs([])
        return
      }
      const existingPaths = new Set(
        session.sharedLibraries.map(l => (l.manifestPath ?? l.rootRelativePath).replace(/\\/g, '/').toLowerCase())
      )
      const filtered = res.value.libraries.filter(
        lib => !existingPaths.has(lib.relativePath.replace(/\\/g, '/').toLowerCase())
          && !existingPaths.has(lib.directoryRelativePath.replace(/\\/g, '/').toLowerCase())
      )
      setAvailableLibs(filtered)
      setSelectedLibPath(filtered[0]?.relativePath ?? '')
    } finally {
      if (mountedRef.current) setLoadingLibs(false)
    }
  }, [addLibOpen, resolvedApi, session.projectId, session.packageId, session.sharedLibraries])

  const handleAddSharedLib = useCallback(async () => {
    if (!selectedLibPath) return
    const chosen = availableLibs.find(l => l.relativePath === selectedLibPath)
    if (!chosen) return
    const currentLibs = toManifestSharedLibs(session)
    const nextLibs: SsisScriptSharedLibraryRef[] = [
      ...currentLibs,
      {
        path: chosen.relativePath,
        ...(chosen.targetFramework ? { targetFramework: chosen.targetFramework } : {})
      }
    ]
    const ok = await applyManifestRefsUpdate(
      { sharedLibraries: nextLibs },
      `Linked shared library ${chosen.name} (Roslyn F12 active).`
    )
    if (ok && mountedRef.current) {
      setAddLibOpen(false)
      setSelectedLibPath('')
    }
  }, [selectedLibPath, availableLibs, session, applyManifestRefsUpdate])

  const handleRemoveSharedLib = useCallback(async (libProjectId: string, libName: string) => {
    const remaining = session.sharedLibraries
      .filter(l => l.projectId !== libProjectId)
      .map(l => ({
        path: l.manifestPath ?? l.rootRelativePath,
        ...(l.targetFramework ? { targetFramework: l.targetFramework } : {})
      }))
    await applyManifestRefsUpdate(
      { sharedLibraries: remaining },
      `Unlinked shared library ${libName}.`
    )
  }, [session.sharedLibraries, applyManifestRefsUpdate])

  const markFileDirtyStateRef = useRef(markFileDirtyState)
  markFileDirtyStateRef.current = markFileDirtyState
  const flushPendingUpdateRef = useRef(flushPendingUpdate)
  flushPendingUpdateRef.current = flushPendingUpdate
  const handleGoToDefinitionRef = useRef(handleGoToDefinition)
  handleGoToDefinitionRef.current = handleGoToDefinition
  const handleSaveActiveRef = useRef(handleSaveActive)
  handleSaveActiveRef.current = handleSaveActive
  const refreshDiagnosticsRef = useRef(refreshDiagnostics)
  refreshDiagnosticsRef.current = refreshDiagnostics
  const applyDiagnosticsMarkersRef = useRef(applyDiagnosticsMarkers)
  applyDiagnosticsMarkersRef.current = applyDiagnosticsMarkers

  const attachContentListener = useCallback((key: string, file: SsisScriptEditorFile, model: Monaco.editor.ITextModel) => {
    contentListenersRef.current.get(key)?.dispose()
    contentListenersRef.current.delete(key)
    if (!file.readOnly) {
      const disposable = model.onDidChangeContent(() => {
        const text = model.getValue()
        const isDirty = text !== (savedTextRef.current.get(key) ?? '')
        markFileDirtyStateRef.current(key, isDirty)
        if (file.language !== 'csharp') return
        const existingTimer = debounceTimersRef.current.get(key)
        if (existingTimer !== undefined) clearTimeout(existingTimer)
        if (!isDirty && syncedTextRef.current.get(key) === text) return
        debounceTimersRef.current.set(key, setTimeout(() => {
          debounceTimersRef.current.delete(key)
          void flushPendingUpdateRef.current(key, true)
        }, editDebounceMs))
      })
      contentListenersRef.current.set(key, disposable)
    }
  }, [])

  const applyModelSettings = useCallback((model: Monaco.editor.ITextModel) => {
    const settingsService = workbench.settings
    if (!settingsService || model.isDisposed?.() || typeof model.updateOptions !== 'function') return
    model.updateOptions(settingsDocumentOptions(() => settingsService.getSnapshot().values).modelOptions())
  }, [workbench.settings])

  // Mount Monaco C# editor, create per-file models, wire Roslyn providers & F12 Go-to-Definition.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const monaco = workbench.monaco
    const editorOptionsService = workbench.editorOptions
    const settingsService = workbench.settings
    const curSession = sessionRef.current

    const ownerDoc = container.ownerDocument
    const ownerWin = ownerDoc.defaultView
    const overflow = ownerDoc.createElement('div')
    overflow.className = 'monaco-editor editor-overflow-widgets'
    ownerDoc.body.appendChild(overflow)

    mountedRef.current = true
    const initialModels = new Map<string, Monaco.editor.ITextModel>()
    const initialSaved = new Map<string, string>()
    const initialSynced = new Map<string, string>()
    const preservedDirty = pendingDirtyBuffersRef.current
    pendingDirtyBuffersRef.current = new Map()
    const keysToResync: string[] = []
    contentListenersRef.current.clear()
    fileSyncSeqRef.current.clear()
    lastSyncedSeqRef.current.clear()

    for (const file of curSession.files) {
      const key = scriptFileKey(file.projectId, file.relativePath)
      const uri = monaco.Uri.parse(modelUriString(curSession.sessionId, file.projectId, file.relativePath))
      const preservedText = !file.readOnly ? preservedDirty.get(key) : undefined
      const initialContent = preservedText !== undefined ? preservedText : file.content
      const existing = monaco.editor.getModel(uri)
      const model = existing ?? monaco.editor.createModel(initialContent, file.language, uri)
      if (existing && existing.getValue() !== initialContent) existing.setValue(initialContent)
      applyModelSettings(model)
      initialModels.set(key, model)
      initialSaved.set(key, file.content)
      initialSynced.set(key, file.content)
      attachContentListener(key, file, model)
      if (preservedText !== undefined && preservedText !== file.content) {
        keysToResync.push(key)
      }
    }

    const unsubSettings = settingsService?.subscribe?.(() => {
      for (const model of modelsRef.current.values()) applyModelSettings(model)
    })

    modelsRef.current = initialModels
    savedTextRef.current = initialSaved
    syncedTextRef.current = initialSynced

    const startFile = fileByKeyRef.current.get(activeKeyRef.current) ?? curSession.files[0]
    const startKey = startFile ? scriptFileKey(startFile.projectId, startFile.relativePath) : ''
    const startModel = initialModels.get(startKey) ?? null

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
      automaticLayout: true,
      scrollBeyondLastLine: false,
      contextmenu: true,
      selectionClipboard: false,
      glyphMargin: true,
      readOnly: startFile?.readOnly ?? false,
      readOnlyMessage: { value: 'Auto-generated wrapper file is read-only. Edit ScriptMain.cs or shared libraries instead.' },
      ariaLabel: `C# script editor: ${curSession.scriptName}`
    })
    editorRef.current = instance

    const optionsBinding = editorOptionsService?.bindEditor?.(instance)
    const unsubEditorOptions = !optionsBinding && editorOptionsService?.subscribe
      ? editorOptionsService.subscribe(() => {
          const active = fileByKeyRef.current.get(activeKeyRef.current)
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
      id: `varia.ssis.script.gotoDefinition.${curSession.sessionId}`,
      label: 'Go to Definition (Roslyn)',
      keybindings: [monaco.KeyCode.F12],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1.5,
      run: () => { void handleGoToDefinitionRef.current() }
    })

    const saveAction = instance.addAction({
      id: `varia.ssis.script.save.${curSession.sessionId}`,
      label: 'Save Script File',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      contextMenuGroupId: '1_modification',
      contextMenuOrder: 1.9,
      run: () => { void handleSaveActiveRef.current() }
    })

    const sessionUriPrefix = `inmemory://ssis-script/${encodeURIComponent(curSession.sessionId)}/`

    const completionProvider = monaco.languages.registerCompletionItemProvider('csharp', {
      triggerCharacters: ['.'],
      provideCompletionItems: async (model, position, context, token) => {
        const scriptComplete = resolvedApiRef.current?.scriptComplete
        if (token?.isCancellationRequested || !model.uri.toString().startsWith(sessionUriPrefix) || !scriptComplete) {
          return { suggestions: [] }
        }
        const entry = [...modelsRef.current.entries()].find(([, m]) => m === model)
        if (!entry) return { suggestions: [] }
        const [key] = entry
        const file = fileByKeyRef.current.get(key)
        if (!file) return { suggestions: [] }
        const startVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
        await flushPendingUpdateRef.current(key)
        if (
          !mountedRef.current
          || model.isDisposed()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return { suggestions: [] }
        }
        const res = await scriptComplete({
          sessionId: sessionRef.current.sessionId,
          projectId: file.projectId,
          relativePath: file.relativePath,
          line: position.lineNumber,
          column: position.column,
          ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {})
        })
        if (
          !res.ok
          || !mountedRef.current
          || model.isDisposed()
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
        if (token?.isCancellationRequested || !model.uri.toString().startsWith(sessionUriPrefix) || !scriptHover) {
          return null
        }
        const entry = [...modelsRef.current.entries()].find(([, m]) => m === model)
        if (!entry) return null
        const [key] = entry
        const file = fileByKeyRef.current.get(key)
        if (!file) return null
        const startVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
        await flushPendingUpdateRef.current(key)
        if (
          !mountedRef.current
          || model.isDisposed()
          || token?.isCancellationRequested
          || (startVersion !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== startVersion)
        ) {
          return null
        }
        const res = await scriptHover({
          sessionId: sessionRef.current.sessionId,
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
          || model.isDisposed()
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

    if (keysToResync.length > 0) {
      for (const key of keysToResync) {
        markFileDirtyStateRef.current(key, true)
        void flushPendingUpdateRef.current(key, true)
      }
    } else if (initialDiagnostics.length > 0) {
      applyDiagnosticsMarkersRef.current(initialDiagnostics)
    } else {
      void refreshDiagnosticsRef.current()
    }

    return () => {
      mountedRef.current = false
      for (const timer of debounceTimersRef.current.values()) clearTimeout(timer)
      debounceTimersRef.current.clear()
      fileOpChainRef.current.clear()
      unsubSettings?.()
      optionsBinding?.dispose()
      unsubEditorOptions?.()
      classObserver?.disconnect()
      completionProvider.dispose()
      hoverProvider.dispose()
      f12Action.dispose()
      saveAction.dispose()
      cursorListener.dispose()
      for (const listener of contentListenersRef.current.values()) listener.dispose()
      contentListenersRef.current.clear()
      for (const disposer of dirtyDisposersRef.current.values()) disposer.dispose()
      dirtyDisposersRef.current.clear()
      instance.dispose()
      editorRef.current = null
      for (const model of modelsRef.current.values()) {
        if (!model.isDisposed()) {
          monaco.editor.setModelMarkers(model, diagnosticsOwner, [])
          model.dispose()
        }
      }
      modelsRef.current.clear()
      overflow.remove()
    }
  }, [session.sessionId, workbench.monaco, workbench.editorOptions, workbench.settings, attachContentListener, applyModelSettings])

  // Reconcile Monaco models when session.files changes within the same sessionId.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    const monaco = workbench.monaco
    const nextKeys = new Set<string>()
    for (const file of session.files) {
      nextKeys.add(scriptFileKey(file.projectId, file.relativePath))
    }

    for (const [key, model] of [...modelsRef.current.entries()]) {
      if (nextKeys.has(key)) continue
      const timer = debounceTimersRef.current.get(key)
      if (timer !== undefined) {
        clearTimeout(timer)
        debounceTimersRef.current.delete(key)
      }
      contentListenersRef.current.get(key)?.dispose()
      contentListenersRef.current.delete(key)
      dirtyDisposersRef.current.get(key)?.dispose()
      dirtyDisposersRef.current.delete(key)
      setDirtyKeys(prev => {
        if (!prev.has(key)) return prev
        const next = new Set(prev)
        next.delete(key)
        return next
      })
      if (editor.getModel() === model) editor.setModel(null)
      if (!model.isDisposed()) {
        monaco.editor.setModelMarkers(model, diagnosticsOwner, [])
        model.dispose()
      }
      modelsRef.current.delete(key)
      savedTextRef.current.delete(key)
      syncedTextRef.current.delete(key)
      fileSyncSeqRef.current.delete(key)
      lastSyncedSeqRef.current.delete(key)
      dirtyRevisionsRef.current.delete(key)
    }

    const preservedDirty = pendingDirtyBuffersRef.current
    if (preservedDirty.size > 0) {
      pendingDirtyBuffersRef.current = new Map()
    }

    for (const file of session.files) {
      const key = scriptFileKey(file.projectId, file.relativePath)
      const preservedText = !file.readOnly ? preservedDirty.get(key) : undefined
      let model = modelsRef.current.get(key)
      if (!model || model.isDisposed()) {
        const uri = monaco.Uri.parse(modelUriString(session.sessionId, file.projectId, file.relativePath))
        const existing = monaco.editor.getModel(uri)
        const initialContent = preservedText !== undefined ? preservedText : file.content
        model = existing ?? monaco.editor.createModel(initialContent, file.language, uri)
        if (existing && existing.getValue() !== initialContent) existing.setValue(initialContent)
        applyModelSettings(model)
        modelsRef.current.set(key, model)
        savedTextRef.current.set(key, file.content)
        syncedTextRef.current.set(key, file.content)
        attachContentListener(key, file, model)
        if (preservedText !== undefined && preservedText !== file.content) {
          markFileDirtyStateRef.current(key, true)
          void flushPendingUpdateRef.current(key, true)
        }
      } else {
        if (preservedText !== undefined) {
          savedTextRef.current.set(key, file.content)
          syncedTextRef.current.set(key, file.content)
          if (model.getValue() !== preservedText) model.setValue(preservedText)
          if (preservedText !== file.content) {
            markFileDirtyStateRef.current(key, true)
            void flushPendingUpdateRef.current(key, true)
          }
        } else if (!dirtyKeysRef.current.has(key) && model.getValue() !== file.content) {
          savedTextRef.current.set(key, file.content)
          syncedTextRef.current.set(key, file.content)
          model.setValue(file.content)
        }
        attachContentListener(key, file, model)
      }
    }

    if (!nextKeys.has(activeKeyRef.current) && defaultFile) {
      setActiveKey(scriptFileKey(defaultFile.projectId, defaultFile.relativePath))
    }
  }, [session.sessionId, session.files, workbench.monaco, attachContentListener, applyModelSettings, defaultFile])

  // Sync active file model & read-only mode when user switches files in the left tree.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !activeFile) return
    const key = scriptFileKey(activeFile.projectId, activeFile.relativePath)
    const model = modelsRef.current.get(key)
    if (model && !model.isDisposed() && editor.getModel() !== model) {
      editor.setModel(model)
    }
    editor.updateOptions({ readOnly: activeFile.readOnly })
  }, [activeFile])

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
        {resolvedBindingTarget && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          title={session.kind === 'scriptComponent'
            ? 'Jump back to Script Component Settings in the Data Flow Designer'
            : 'Jump back to Script Task Settings in the Control Flow Designer'}
          onClick={handleOpenSettings}
        >
          <Icon name="settings-gear" />
          <span>{session.kind === 'scriptComponent' ? 'Component Settings…' : 'Task Settings…'}</span>
        </button>}

        {!effectiveIsLinked && resolvedBindingTarget && resolvedApi?.promoteScriptToShared && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={building || switchingTier || syncingWrappers}
          title="Promote this package-local script into shared-scripts/ so multiple packages can reuse it"
          onClick={() => setPromoteModalOpen(true)}
        >
          <Icon name="folder-library" />
          <span>Promote…</span>
        </button>}

        {resolvedBindingTarget && resolvedApi?.syncScriptWrappers && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={syncingWrappers || building || switchingTier}
          title="Regenerate strongly-typed *.g.cs wrapper files from current package variables and pipeline columns"
          onClick={() => { void handleSyncWrappers() }}
        >
          <Icon name="sync" spin={syncingWrappers} />
          <span>{syncingWrappers ? 'Syncing…' : 'Sync Wrappers'}</span>
        </button>}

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

    <div className={`ssis-script-split${inspectorOpen ? ' has-inspector' : ''}`}>
      <aside className="ssis-script-files" aria-label="Script project files">
        <div className="ssis-script-files-section">
          <div className="ssis-script-files-heading">
            <Icon name="folder-opened" />
            <span className="ssis-script-heading-label">{session.scriptName}</span>
            {resolvedApi?.createScriptFile && <button
              type="button"
              className="ssis-script-head-btn"
              aria-label="Add C# file"
              title="Create a new .cs source file in this script folder"
              onClick={() => {
                setAddFileOpen(prev => !prev)
                setAddNugetOpen(false)
                setAddLibOpen(false)
                setAddFileError('')
              }}
            >
              <Icon name="add" />
              <span>File</span>
            </button>}
          </div>
          {addFileOpen && <form
            className="ssis-script-inline-card"
            onSubmit={event => {
              event.preventDefault()
              void handleCreateFile()
            }}
          >
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="New C# file name"
              placeholder="Helper.cs"
              value={newFileName}
              maxLength={64}
              autoFocus
              disabled={creatingFile}
              onChange={event => {
                setNewFileName(event.target.value)
                if (addFileError) setAddFileError('')
              }}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  setAddFileOpen(false)
                  setAddFileError('')
                }
              }}
            />
            {addFileError && <div className="ssis-script-inline-err" role="alert">{addFileError}</div>}
            <div className="ssis-script-inline-actions">
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={creatingFile}
                onClick={() => { setAddFileOpen(false); setAddFileError('') }}
              >
                Cancel
              </button>
              <button type="submit" className="ui-button primary" disabled={creatingFile || !newFileName.trim()}>
                {creatingFile ? 'Creating…' : 'Create'}
              </button>
            </div>
          </form>}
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

        <div className="ssis-script-files-section" aria-label="Script references">
          <div className="ssis-script-files-heading">
            <Icon name="references" />
            <span className="ssis-script-heading-label">References</span>
            {resolvedApi?.updateScriptManifestReferences && <div className="ssis-script-head-actions">
              <button
                type="button"
                className="ssis-script-head-btn"
                aria-label="Add NuGet package"
                title="Add a NuGet package reference (restores at build time via dotnet restore)"
                disabled={updatingRefs}
                onClick={() => {
                  setAddNugetOpen(prev => !prev)
                  setAddLibOpen(false)
                  setAddFileOpen(false)
                  setNugetError('')
                  setVerifyResult(null)
                }}
              >
                + NuGet
              </button>
              <button
                type="button"
                className="ssis-script-head-btn"
                aria-label="Link shared library"
                title="Link a solution-local C# library (.csproj) with live Roslyn F12 support"
                disabled={updatingRefs}
                onClick={() => { void handleOpenAddLib() }}
              >
                + Lib
              </button>
            </div>}
          </div>

          {addNugetOpen && <form
            className="ssis-script-inline-card"
            onSubmit={event => {
              event.preventDefault()
              void handleAddNuGet()
            }}
          >
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="NuGet package ID"
              placeholder="Package ID (e.g. CsvHelper)"
              value={nugetId}
              maxLength={128}
              disabled={updatingRefs}
              onChange={event => {
                setNugetId(event.target.value)
                setNugetError('')
                setVerifyResult(null)
              }}
            />
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="NuGet package version"
              placeholder="Version (e.g. 33.0.1)"
              value={nugetVersion}
              maxLength={64}
              disabled={updatingRefs}
              onChange={event => {
                setNugetVersion(event.target.value)
                setNugetError('')
                setVerifyResult(null)
              }}
            />
            {verifyResult && <div
              className={`ssis-ref-verify-banner ${verifyResult.ok && verifyResult.exists
                ? ((session.tier === 'tierA' && verifyResult.tierACompatible === false)
                  || (session.tier === 'tierB' && verifyResult.tierBCompatible === false)
                  || verifyResult.warning
                  ? 'warn'
                  : 'ok')
                : 'err'}`}
              role="status"
            >
              <Icon name={verifyResult.ok && verifyResult.exists ? 'check' : 'warning'} />
              <span>
                {verifyResult.ok && verifyResult.exists
                  ? `Verified ${verifyResult.packageId} ${verifyResult.version}${verifyResult.targetFrameworks.length > 0 ? ` (${verifyResult.targetFrameworks.slice(0, 3).join(', ')})` : ''}${verifyResult.warning ? ` — ${verifyResult.warning}` : ''}`
                  : (verifyResult.error ?? (verifyResult.latestStableVersion
                    ? `Version not found. Latest stable: ${verifyResult.latestStableVersion}`
                    : 'Package verification failed.'))}
              </span>
            </div>}
            {nugetError && <div className="ssis-script-inline-err" role="alert">{nugetError}</div>}
            <div className="ssis-script-inline-actions">
              {resolvedApi?.verifyNuGetPackage && <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={!session.trusted || verifyingNuget || updatingRefs || !nugetId.trim() || !nugetVersion.trim()}
                title={session.trusted
                  ? 'Verify package version and TFM compatibility against NuGet.org'
                  : 'Verify requires Trusted Mode. Offline Add works anytime.'}
                onClick={() => { void handleVerifyNuGet() }}
              >
                {verifyingNuget ? 'Verifying…' : 'Verify'}
              </button>}
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={updatingRefs}
                onClick={() => { setAddNugetOpen(false); setNugetError(''); setVerifyResult(null) }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="ui-button primary"
                disabled={updatingRefs || !nugetId.trim() || !nugetVersion.trim()}
              >
                Add
              </button>
            </div>
          </form>}

          {addLibOpen && <div className="ssis-script-inline-card">
            {loadingLibs ? <span className="ssis-ed-hint">Scanning solution C# libraries…</span>
              : availableLibs.length === 0 ? <span className="ssis-ed-hint">No additional solution C# libraries (.csproj) found.</span>
                : <select
                  className="ui-field ssis-ed-mono"
                  aria-label="Shared C# library"
                  value={selectedLibPath}
                  disabled={updatingRefs}
                  onChange={event => setSelectedLibPath(event.target.value)}
                >
                  {availableLibs.map(lib => <option key={lib.relativePath} value={lib.relativePath}>
                    {lib.relativePath}{lib.targetFramework ? ` (${lib.targetFramework})` : ''}
                  </option>)}
                </select>}
            {libError && <div className="ssis-script-inline-err" role="alert">{libError}</div>}
            <div className="ssis-script-inline-actions">
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={updatingRefs}
                onClick={() => { setAddLibOpen(false); setLibError('') }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ui-button primary"
                disabled={updatingRefs || loadingLibs || !selectedLibPath}
                onClick={() => { void handleAddSharedLib() }}
              >
                Link
              </button>
            </div>
          </div>}

          {(session.packages ?? []).map(pkg => <div
            key={`nuget:${pkg.id.toLowerCase()}`}
            className="ssis-script-ref-row"
            title={`${pkg.id} ${pkg.version} — NuGet (build-time dotnet restore)`}
          >
            <span className="ssis-script-file-ico is-nuget" aria-hidden="true"><Icon name="package" /></span>
            <span className="ssis-script-file-name ssis-ed-mono">{pkg.id}</span>
            <span className="ssis-script-file-tag is-nuget" title="Build-time dotnet restore">{pkg.version}</span>
            {resolvedApi?.updateScriptManifestReferences && <button
              type="button"
              className="ssis-script-ref-rm"
              aria-label={`Remove NuGet package ${pkg.id}`}
              title={`Remove ${pkg.id}`}
              disabled={updatingRefs}
              onClick={() => { void handleRemoveNuGet(pkg.id) }}
            >
              <Icon name="close" />
            </button>}
          </div>)}

          {session.sharedLibraries.map(lib => <div
            key={`lib:${lib.projectId}`}
            className="ssis-script-ref-row"
            title={`${lib.manifestPath ?? lib.rootRelativePath} — Shared Library (Roslyn F12)`}
          >
            <span className="ssis-script-file-ico is-lib" aria-hidden="true"><Icon name="link" /></span>
            <span className="ssis-script-file-name ssis-ed-mono">{lib.name}</span>
            <span className="ssis-script-file-tag is-lib" title="Roslyn F12 Linked">Lib</span>
            {resolvedApi?.updateScriptManifestReferences && <button
              type="button"
              className="ssis-script-ref-rm"
              aria-label={`Remove shared library ${lib.name}`}
              title={`Unlink ${lib.name}`}
              disabled={updatingRefs}
              onClick={() => { void handleRemoveSharedLib(lib.projectId, lib.name) }}
            >
              <Icon name="close" />
            </button>}
          </div>)}

          <div
            className="ssis-script-ref-row is-readonly"
            title={`Allowlisted SSIS & BCL metadata references (${session.referenceCount})`}
          >
            <span className="ssis-script-file-ico" aria-hidden="true"><Icon name="shield" /></span>
            <span className="ssis-script-file-name">SSIS &amp; BCL ({session.referenceCount})</span>
            <span className="ssis-script-file-tag">ref</span>
          </div>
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

        <div className="ssis-script-bottom">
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
        </div>
      </div>

      <div className="ssis-script-inspector-slot" hidden={!inspectorOpen}>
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

    {promoteModalOpen && <PromoteSharedScriptModal
      scriptName={session.scriptName}
      kind={session.kind}
      packageName={session.packageName}
      sourcePath={session.sourcePath}
      solutionName={workspaceSolutionName || undefined}
      defaultSharedName={session.scriptName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'SharedScript'}
      existingSharedNames={storeSharedScripts.map(s => s.name)}
      onPromote={handlePromoteConfirm}
      onClose={() => setPromoteModalOpen(false)}
    />}
  </section>
}
