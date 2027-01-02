import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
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
import { isNode } from '../core/focus'
import { observeResize } from '../core/windows'
import ModalPortal from '../kit/ModalPortal'
import ReservedLabel from '../kit/ReservedLabel'
import ResizableDock from '../kit/ResizableDock'
import { SplitSash } from '../kit/ResizableSplit'
import Segmented from '../kit/Segmented'
import TabLabel from '../kit/TabLabel'
import type { SplitSizeBounds } from '../kit/resizable-split'
import { useFlexPanes } from './layout/useFlexPanes'
import { typeScale } from '../../../shared/theme/metrics'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import { settingsDocumentOptions } from '../services/documents'
import PromoteSharedScriptModal from './PromoteSharedScriptModal'
import ScriptBindingInspector from './ScriptBindingInspector'
import {
  activeWorkspacesFromSnapshot,
  projectByIdInWorkspaces,
  sharedScriptsForSolution,
  solutionForProject,
  solutionDisplayName
} from './services/workspace-collection'
import {
  ScriptSessionStore,
  scriptFileKey,
  scriptSessionKey
} from './scripts/ScriptSessionStore'
import { contractHasSlots } from './scripts/script-session-types'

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

export const SCRIPT_INSPECTOR_DOCK_MIN_WIDTH = 280 + SCRIPT_FILES_BOUNDS.minSize + SCRIPT_INSPECTOR_BOUNDS.minSize

/** What the toolbar says about the script's code. */
export function scriptCheckText(analyzing: boolean, errors: number, warnings: number): string {
  if (analyzing) return 'Roslyn: analyzing…'
  const shown = (count: number) => count > 99 ? '99+' : String(count)
  if (errors > 0) return `Roslyn: ${shown(errors)} ${errors === 1 ? 'error' : 'errors'}${warnings > 0 ? `, ${shown(warnings)} warn` : ''}`
  return warnings > 0 ? `Roslyn: 0 errors, ${shown(warnings)} ${warnings === 1 ? 'warning' : 'warnings'}` : 'Roslyn: 0 errors'
}
/** The widest of those texts. */
export const widestScriptChecks: readonly string[] = [scriptCheckText(false, 100, 100), scriptCheckText(false, 0, 100)]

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
  const [inspectorOverlayOpen, setInspectorOverlayOpen] = useState(false)

  const addFileBtnRef = useRef<HTMLButtonElement | null>(null)
  const addFileInputRef = useRef<HTMLInputElement | null>(null)
  const addNugetBtnRef = useRef<HTMLButtonElement | null>(null)
  const addNugetInputRef = useRef<HTMLInputElement | null>(null)
  const addLibBtnRef = useRef<HTMLButtonElement | null>(null)
  const addLibSelectRef = useRef<HTMLSelectElement | null>(null)
  const addLibCancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const bindingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const inspectorSlotRef = useRef<HTMLDivElement | null>(null)

  const closeAddFile = useCallback((restoreFocus = false) => {
    setAddFileOpen(false)
    setAddFileError('')
    setNewFileName('')
    if (restoreFocus) addFileBtnRef.current?.focus()
  }, [])

  const closeAddNuget = useCallback((restoreFocus = false) => {
    setAddNugetOpen(false)
    setNugetError('')
    setNugetId('')
    setNugetVersion('')
    setVerifyResult(null)
    if (restoreFocus) addNugetBtnRef.current?.focus()
  }, [])

  const closeAddLib = useCallback((restoreFocus = false) => {
    setAddLibOpen(false)
    setLibError('')
    if (restoreFocus) addLibBtnRef.current?.focus()
  }, [])

  useEffect(() => {
    if (addFileOpen) addFileInputRef.current?.focus()
  }, [addFileOpen])

  useEffect(() => {
    if (addNugetOpen) addNugetInputRef.current?.focus()
  }, [addNugetOpen])

  useEffect(() => {
    if (addLibOpen) addLibCancelBtnRef.current?.focus()
  }, [addLibOpen])

  // The list takes the focus when it comes, unless the user has left the form meanwhile.
  useEffect(() => {
    const cancel = addLibCancelBtnRef.current
    if (addLibOpen && !loadingLibs && cancel && cancel.ownerDocument.activeElement === cancel) addLibSelectRef.current?.focus()
  }, [addLibOpen, loadingLibs])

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

  const readOwnerSolutionName = useCallback(() => {
    const snap = workbench.ssisStudio?.getSnapshot?.()
    if (!snap) return ''
    const wsList = activeWorkspacesFromSnapshot(snap)
    const ownerSol = (initialSession.projectId ? solutionForProject(wsList, initialSession.projectId) : undefined) ?? snap.workspace
    return ownerSol ? solutionDisplayName(ownerSol) : ''
  }, [initialSession.projectId, workbench.ssisStudio])

  const workspaceSolutionName = useSyncExternalStore(
    workbench.ssisStudio?.subscribe ? cb => workbench.ssisStudio.subscribe(cb) : noopSubscribe,
    readOwnerSolutionName,
    readOwnerSolutionName
  )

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
      inspectorOpen: contractHasSlots(initialContractScan?.contract ?? matchedInitShared?.contract),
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

  const inspectorNarrow = splitWidth !== undefined && splitWidth < SCRIPT_INSPECTOR_DOCK_MIN_WIDTH
  useEffect(() => {
    // A hidden tab has no width, which says nothing about its room.
    if (splitWidth !== undefined && !inspectorNarrow && inspectorOverlayOpen) {
      setInspectorOpen(true)
      setInspectorOverlayOpen(false)
    }
  }, [splitWidth, inspectorNarrow, inspectorOverlayOpen, setInspectorOpen])
  const inspectorDocked = inspectorOpen && !inspectorNarrow
  const inspectorOverlay = inspectorNarrow && inspectorOverlayOpen
  const inspectorShown = inspectorDocked || inspectorOverlay

  useEffect(() => {
    setInspectorOverlayOpen(false)
  }, [record.key])

  useEffect(() => {
    if (!inspectorOverlay) return
    const doc = bindingsBtnRef.current?.ownerDocument ?? inspectorSlotRef.current?.ownerDocument ?? document
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!isNode(target)) return
      if (inspectorSlotRef.current?.contains(target) || bindingsBtnRef.current?.contains(target)) return
      setInspectorOverlayOpen(false)
    }
    doc.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [inspectorOverlay])

  const scriptRailSpecs = useMemo(() => ([
    { id: 'files' as const, storageKey: 'ssis.script.files', bounds: SCRIPT_FILES_BOUNDS, open: true },
    { id: 'bindingInspector' as const, storageKey: 'ssis.script.bindingInspector', bounds: SCRIPT_INSPECTOR_BOUNDS, open: inspectorDocked }
  ]), [inspectorDocked])
  const scriptRails = useFlexPanes(splitWidth, 0, 280, scriptRailSpecs)

  const effectiveIsLinked = Boolean(session.isLinked || contractScan?.isShared || matchedSharedEntry)
  // Deleting the package leaves the external source folder intact. Preserve dirty
  // models and Save, but never retarget an open binding to a different package.
  const owner = workspaceProjects.find(p => p.id === session.projectId && p.state === 'loaded')
  useEffect(() => {
    if (!owner || session.packageId || !session.packageName || effectiveIsLinked || record.observedPackageId !== undefined) return
    // Explorer discovers scripts by folder. Match ExternalizedScriptStore.SanitizeFolderSegment
    // only while the package actually exists. An arbitrary or ambiguous folder proves no ownership.
    const folder = session.packageName.replace(/\.dtsx$/i, '').toLowerCase()
    const candidates = owner.packages.filter(pkg => {
      const stem = pkg.name.replace(/\.dtsx$/i, '').trim()
      if (stem.toLowerCase() === folder) return true
      // The backend sanitizes each UTF-16 char before case folding, including each half of a surrogate pair.
      const sanitized = stem.split('').map(ch => /[\p{L}\p{Nd}_ -]/u.test(ch) ? ch : '_').join('')
      return sanitized.toLowerCase() === folder
    })
    record.observedPackageId = candidates.length === 1 ? candidates[0].id : null
  }, [owner, session.packageId, session.packageName, effectiveIsLinked, record])
  const originalPackageId = session.packageId ?? (!effectiveIsLinked ? record.observedPackageId : undefined)
  const packageRemoved = Boolean(originalPackageId && owner && !owner.packages.some(pkg => pkg.id === originalPackageId))
  const openedFromPackageTask = Boolean(!packageRemoved && session.packageId && session.targetId)
  const effectiveUsageSummary = sharedUsageSummary ?? session.sharedUsageSummary ?? matchedSharedEntry?.usageSummary
  const effectiveUsages = sharedUsages ?? session.sharedUsages ?? matchedSharedEntry?.usages ?? []

  const resolvedBindingTarget = useMemo(() => {
    if (packageRemoved) return null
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
  }, [session.projectId, session.packageId, session.targetId, session.packageName, effectiveUsages, workspaceProjects, packageRemoved])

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
        if (contractHasSlots(res.value.contract)) activeStore.setInspectorOpen(recordKeyRef.current, true)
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

  const adoptReloadedSession = useCallback((
    nextSession: SsisScriptEditorSession,
    options?: { readonly selectFileKey?: string; readonly preserveDirty?: boolean }
  ) => {
    const oldKey = recordKeyRef.current
    const incomingSessionKey = scriptSessionKey(nextSession.projectId, nextSession.sourcePath)
    let nextKey = oldKey
    if (incomingSessionKey !== oldKey) {
      if (workbench.ssisDocuments?.scripts === activeStore) {
        const rekeyedDoc = workbench.ssisDocuments.rekeyScriptDocument(oldKey, nextSession)
        nextKey = rekeyedDoc?.scriptKey ?? incomingSessionKey
      } else {
        nextKey = activeStore.rekeyDetachedSession(oldKey, nextSession).key
      }
      if (mountedRef.current) setActiveScriptKey(nextKey)
    } else if (workbench.ssisDocuments?.scripts === activeStore) {
      workbench.ssisDocuments.updateScriptSession(oldKey, nextSession)
    } else {
      activeStore.updateSessionInPlace(oldKey, nextSession, { api: resolvedApiRef.current })
    }
    if (options?.selectFileKey) {
      activeStore.setActiveFileKey(nextKey, options.selectFileKey)
    }
    if (mountedRef.current) {
      onSessionChange?.(nextSession)
      workbench.ssisStudio?.setActiveScriptSession?.(nextSession)
    }
  }, [activeStore, onSessionChange, workbench.ssisDocuments, workbench.ssisStudio])

  const choiceId = useId()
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
  const canDetach = Boolean(effectiveIsLinked && openedFromPackageTask && ((resolvedBindingTarget && resolvedApi?.detachSharedScript) || onDetached))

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
    if (session.tier === 'tierB' || syncingWrappers || !resolvedBindingTarget || !resolvedApi?.syncScriptWrappers) return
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
    const savedAll = await activeStore.saveAllDirty(recordKeyRef.current, resolvedApi)
    if (!savedAll || !mountedRef.current) {
      return { ok: false, error: 'Could not save unsaved script edits before promoting.' }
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
  }, [resolvedBindingTarget, resolvedApi, activeStore, session, adoptReloadedSession, workbench.ssisStudio, setStatusMessage])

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
        adoptReloadedSession(updatedSession, { preserveDirty: true })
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
      closeAddLib(false)
      return
    }
    closeAddNuget(false)
    closeAddFile(false)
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
  }, [addLibOpen, closeAddFile, closeAddLib, closeAddNuget, resolvedApi, session.projectId, session.packageId, session.sharedLibraries])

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
      ariaLabel: `C# Script Editor: ${rec.session.scriptName}`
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

    // Monaco normalizes escaped slashes in source paths. The live session's model
    // identity still distinguishes files and rejects calls for every other editor.
    const completionProvider = monaco.languages.registerCompletionItemProvider('csharp', {
      triggerCharacters: ['.'],
      provideCompletionItems: async (model, position, context, token) => {
        const scriptComplete = resolvedApiRef.current?.scriptComplete
        const liveRec = activeStore.get(recordKeyRef.current)
        if (token?.isCancellationRequested || !liveRec || !scriptComplete) {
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
        if (token?.isCancellationRequested || !liveRec || !scriptHover) {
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

  // Tier changes replace the Roslyn session without remounting Monaco or losing its undo stack.
  useEffect(() => {
    const rec = activeStore.get(record.key)
    if (!rec || rec.disposed || rec.session.sessionId !== session.sessionId) return
    if (rec.diagnostics.length > 0) activeStore.applyDiagnosticsMarkers(rec.key, rec.diagnostics)
    else if (!rec.diagnosticsLoaded && !rec.diagnosticsLoading) void activeStore.refreshDiagnostics(rec.key, resolvedApiRef.current)
  }, [activeStore, record.key, session.sessionId])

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

  // Apply a compiler location after restoring the model's saved view, including on first mount.
  const pendingLocation = record.pendingLocation
  useEffect(() => {
    if (!pendingLocation || !activeFile || !editorRef.current || record.pendingLocation !== pendingLocation) return
    record.pendingLocation = undefined
    jumpToLocation(activeFile.projectId, activeFile.relativePath, pendingLocation.line, pendingLocation.column)
  }, [pendingLocation, activeFile, record, jumpToLocation])

  const activeIsDirty = activeFile ? dirtyKeys.has(scriptFileKey(activeFile.projectId, activeFile.relativePath)) : false

  return <section
    className="ssis-script-tab"
    aria-label={`C# Script Editor: ${session.scriptName}`}
    onKeyDown={event => {
      if (!inspectorOverlay || event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      const doc = bindingsBtnRef.current?.ownerDocument ?? inspectorSlotRef.current?.ownerDocument ?? document
      const active = doc.activeElement
      const shouldReturnFocus = active === bindingsBtnRef.current
        || (isNode(active) && Boolean(inspectorSlotRef.current?.contains(active)))
      setInspectorOverlayOpen(false)
      if (shouldReturnFocus) bindingsBtnRef.current?.focus()
    }}
  >
    <header className="ssis-script-bar">
      <div className="ssis-script-title-group">
        <span className="ssis-script-title-icon" aria-hidden="true"><Icon name="ssis-script" /></span>
        <strong className="ssis-script-title">{session.scriptName}</strong>
        {packageRemoved
          ? <span className="ssis-pill warn" role="status" title={session.packageId
            ? 'This package is no longer in the project. You can still save the script files.'
            : 'The package that matched this script folder is no longer in the project. You can still save the script files.'}>Package removed{!session.packageId && ' (folder match)'}</span>
          : <span className="ssis-pill neutral">{session.kind === 'scriptComponent' ? 'Script Component' : 'Script Task'}</span>}
        <Segmented id={`${choiceId}-tier`} label="Script Execution Tier" scroll manual value={session.tier} busy={switchingTier || building}
          onChange={next => { void handleSetTier(next as SsisScriptTier, next === 'tierB' ? deliveryMode : undefined) }} segments={[
            { value: 'tierA', label: 'Tier A · net472', title: 'Tier A: Native .NET Framework 4.7.2 assembly bundled with embedded AssemblyResolve' },
            { value: 'tierB', label: `Tier B · ${defaultTierBDisplayName} Proxy`, title: `Tier B: Out-of-process ${defaultTierBDisplayName} Script Proxy over CurrentUser-DACL Named Pipe (10k-row batching)` }
          ]} />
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
        {session.tier === 'tierB' && <Segmented id={`${choiceId}-runtime`} label="Tier B Runtime Deployment" scroll manual value={runtimeDeployment} busy={switchingTier || building}
          onChange={next => { void handleSetTier('tierB', deliveryMode, next as SsisRuntimeDeploymentMode) }} segments={[
            { value: 'frameworkDependent', label: 'Framework-Dependent', title: `Framework-Dependent: lightweight worker .dll using ${tierBDisplayName} runtime installed on the SQL Server host` },
            { value: 'selfContained', label: 'Self-Contained (win-x64)', title: 'Self-Contained (win-x64): publishes a single-file worker .exe — zero .NET runtime required on the SQL Server host' }
          ]} />}
        <span className="ssis-pill neutral">{formatTargetSql(session.targetServerVersion)}</span>
        {effectiveIsLinked && <span
          className="ssis-pill info ssis-linked-pill"
          title={openedFromPackageTask ? `Linked shared script (${session.sourcePath})` : `Shared script (${session.sourcePath})`}
        >
          <Icon name="link" />
          <span>{effectiveUsageSummary || (openedFromPackageTask ? 'Linked shared script' : 'Shared script')}</span>
        </span>}
        {!session.trusted && <span className="ssis-pill warn">
          <Icon name="warning" />
          <span>Restricted Mode</span>
        </span>}
        {/* The room of its widest text, so typing never moves a button or wraps the bar. */}
        <span className="reserved-label ssis-script-check">
          <span className={`ssis-pill ${errorCount > 0 ? 'error' : warningCount > 0 ? 'warn' : 'ok'}`} role="status">
            <Icon name={errorCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'pass'} />
            <span>{scriptCheckText(diagnosticsLoading, errorCount, warningCount)}</span>
          </span>
          {widestScriptChecks.map(text => <span key={text} className="ssis-pill" aria-hidden="true" data-reserve={text}><Icon name="pass" /></span>)}
        </span>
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
          disabled={session.tier === 'tierB' || syncingWrappers || building || switchingTier}
          title={session.tier === 'tierB' ? 'Tier B uses the Script SDK and does not use Tier A wrappers.'
            : 'Regenerate strongly-typed *.g.cs wrapper files from current package variables and pipeline columns'}
          onClick={() => { void handleSyncWrappers() }}
        >
          <Icon name="sync" spin={syncingWrappers} />
          <span>{syncingWrappers ? 'Syncing…' : 'Sync Wrappers'}</span>
        </button>}

        {effectiveIsLinked && canDetach && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={detaching}
          title="Copy this shared script into a package-local folder with a fresh VSTAProjectName"
          onClick={() => { void handleDetachToLocal() }}
        >
          <Icon name="debug-disconnect" />
          <span>{detaching ? 'Detaching…' : 'Detach to Local Copy'}</span>
        </button>}

        <button
          ref={bindingsBtnRef}
          type="button"
          className={`ui-button${inspectorShown ? ' is-pressed' : ''}`}
          data-control-variant="secondary"
          aria-pressed={inspectorShown}
          title="Toggle Declared Binding Contract Inspector"
          onClick={() => {
            if (inspectorNarrow) setInspectorOverlayOpen(prev => !prev)
            else setInspectorOpen(prev => !prev)
          }}
        >
          <Icon name="plug" />
          <span>Bindings</span>
        </button>

        {!session.trusted && onTrustWorkspace && <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          onClick={onTrustWorkspace}
        >
          <Icon name="workspace-trusted" />
          <span>Trust Folder</span>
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
          <ReservedLabel text={saving ? 'Saving…' : activeIsDirty ? 'Save*' : 'Save'} options={['Save', 'Save*', 'Saving…']} />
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
          <span>{building ? 'Building…' : (session.tier === 'tierB' ? 'Build Proxy' : 'Build Script')}</span>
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

    <div ref={splitRef} className={`ssis-script-split${inspectorDocked ? ' has-inspector' : ''}`}>
      <aside className="ssis-script-files" aria-label="Script project files" style={{ width: `${scriptRails.files.size}px` }}>
        <div className="ssis-script-files-section">
          <div className="ssis-script-files-heading">
            <Icon name="folder-opened" />
            <span className="ssis-script-heading-label">{session.scriptName}</span>
            {resolvedApi?.createScriptFile && <button
              ref={addFileBtnRef}
              type="button"
              className="ssis-script-head-btn"
              aria-label="Add C# File"
              title="Create a new .cs source file in this script folder"
              onClick={() => {
                if (addFileOpen) {
                  closeAddFile(false)
                } else {
                  setAddFileOpen(true)
                  closeAddNuget(false)
                  closeAddLib(false)
                  setAddFileError('')
                }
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
            onKeyDown={event => {
              if (event.key === 'Escape' && !creatingFile) {
                event.preventDefault()
                event.stopPropagation()
                closeAddFile(true)
              }
            }}
          >
            <input
              ref={addFileInputRef}
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="New C# File Name"
              placeholder="Helper.cs"
              value={newFileName}
              maxLength={64}
              autoFocus
              disabled={creatingFile}
              onChange={event => {
                setNewFileName(event.target.value)
                if (addFileError) setAddFileError('')
              }}
            />
            {addFileError && <div className="ssis-script-inline-err" role="alert">{addFileError}</div>}
            <div className="ssis-script-inline-actions">
              <button type="submit" className="ui-button primary" disabled={creatingFile || !newFileName.trim()}>
                {creatingFile ? 'Creating…' : 'Create'}
              </button>
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={creatingFile}
                onClick={() => closeAddFile(true)}
              >
                Cancel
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
                ref={addNugetBtnRef}
                type="button"
                className="ssis-script-head-btn"
                aria-label="Add NuGet Package"
                title="Add a NuGet package reference (restores at build time via dotnet restore)"
                disabled={updatingRefs}
                onClick={() => {
                  if (addNugetOpen) {
                    closeAddNuget(false)
                  } else {
                    setAddNugetOpen(true)
                    closeAddLib(false)
                    closeAddFile(false)
                    setNugetError('')
                    setVerifyResult(null)
                  }
                }}
              >
                + NuGet
              </button>
              <button
                ref={addLibBtnRef}
                type="button"
                className="ssis-script-head-btn"
                aria-label="Link Shared Library"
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
            onKeyDown={event => {
              if (event.key === 'Escape' && !updatingRefs) {
                event.preventDefault()
                event.stopPropagation()
                closeAddNuget(true)
              }
            }}
          >
            <input
              ref={addNugetInputRef}
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="NuGet Package ID"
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
              aria-label="NuGet Package Version"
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
                type="submit"
                className="ui-button primary"
                disabled={updatingRefs || !nugetId.trim() || !nugetVersion.trim()}
              >
                Add
              </button>
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={updatingRefs}
                onClick={() => closeAddNuget(true)}
              >
                Cancel
              </button>
            </div>
          </form>}

          {addLibOpen && <div
            className="ssis-script-inline-card"
            onKeyDown={event => {
              if (event.key === 'Escape' && !updatingRefs) {
                event.preventDefault()
                event.stopPropagation()
                closeAddLib(true)
              }
            }}
          >
            {loadingLibs ? <span className="ssis-ed-hint">Scanning solution C# libraries…</span>
              : availableLibs.length === 0 ? <span className="ssis-ed-hint">No additional solution C# libraries (.csproj) found.</span>
                : <select
                  ref={addLibSelectRef}
                  className="ui-field ssis-ed-mono"
                  aria-label="Shared C# Library"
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
                className="ui-button primary"
                disabled={updatingRefs || loadingLibs || !selectedLibPath}
                onClick={() => { void handleAddSharedLib() }}
              >
                Link
              </button>
              <button
                ref={addLibCancelBtnRef}
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={updatingRefs}
                onClick={() => closeAddLib(true)}
              >
                Cancel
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
              aria-label={`Remove NuGet Package ${pkg.id}`}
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
              aria-label={`Remove Shared Library ${lib.name}`}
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
            <span>Shared libraries ({sharedGroups.length})</span>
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
            <span>Shared library: {activeFile.projectName}</span>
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
              className="page-tab"
              onClick={() => setBottomTab('problems')}
            >
              <Icon name={errorCount > 0 ? 'error' : 'warning'} />
              <TabLabel text={`Problems ${diagnostics.length}${diagnosticsTruncated ? '+' : ''}`} />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'build'}
              className="page-tab"
              onClick={() => setBottomTab('build')}
            >
              <Icon name="output" />
              <TabLabel text={`Build Output${buildOutcome ? (buildOutcome.ok ? ' · Succeeded' : ' · Failed') : ''}`} />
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

              {buildOutcome.referenceNote && <p role="status">{buildOutcome.referenceNote}</p>}
              {buildOutcome.warnings.length > 0 && <div className="ssis-script-native-warnings" role="alert">
                <div className="ssis-script-native-warnings-head">
                  <Icon name="warning" />
                  <strong>Native / mixed-mode DLL warnings ({buildOutcome.warnings.length})</strong>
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

      {inspectorDocked && <SplitSash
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
        ref={inspectorSlotRef}
        className={`ssis-script-inspector-slot${inspectorOverlay ? ' is-overlay' : ''}`}
        hidden={!inspectorShown}
        style={inspectorDocked
          ? { width: `${scriptRails.bindingInspector.size}px` }
          : inspectorOverlay
            ? { width: `${Math.min(splitWidth!, Math.max(SCRIPT_INSPECTOR_BOUNDS.minSize, scriptRails.bindingInspector.size))}px` }
            : undefined}
      >
        <ScriptBindingInspector
          scriptName={session.scriptName}
          sourcePath={session.sourcePath}
          kind={session.kind}
          isLinked={effectiveIsLinked}
          linkedFromPackage={effectiveIsLinked && openedFromPackageTask}
          trusted={session.trusted}
          usageSummary={effectiveUsageSummary}
          usages={effectiveUsages}
          contractScan={contractScan}
          loading={contractLoading}
          saving={savingBindings}
          detaching={detaching}
          canEditBindings={canEditBindings}
          canDetach={false}
          onSaveBindings={handleSaveBindings}
          onOpenPackage={handleJumpUsagePackage}
        />
      </div>
    </div>

    {promoteModalOpen && <ModalPortal><PromoteSharedScriptModal
      scriptName={session.scriptName}
      kind={session.kind}
      packageName={session.packageName}
      sourcePath={session.sourcePath}
      solutionName={workspaceSolutionName || undefined}
      defaultSharedName={session.scriptName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'SharedScript'}
      existingSharedNames={storeSharedScripts.map(s => s.name)}
      onPromote={handlePromoteConfirm}
      onClose={() => setPromoteModalOpen(false)}
    /></ModalPortal>}
  </section>
}
