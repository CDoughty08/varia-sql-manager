import type {
  SsisBranchDiffListResult,
  SsisDiffLanguage,
  SsisDiffMode,
  SsisDiffPickedFile,
  SsisGitChangedFile,
  SsisGitDiffContextResult,
  SsisPrDiffResolution,
  SsisSemanticDiffResultDto
} from '../../../../shared/ssis-studio/diff'
import type { Disposable } from '../../core/types'

export interface SemanticDiffModeSnapshot {
  readonly selectedFile: SsisGitChangedFile | null
  readonly diffResult: SsisSemanticDiffResultDto | null
  readonly selectedItemId: string | null
  readonly changeFilter: 'all' | 'added' | 'modified' | 'removed'
  readonly canvasSurface: 'controlFlow' | string
}

export interface SemanticDiffSession {
  readonly id: string
  projectId?: string
  mode: SsisDiffMode
  context: SsisGitDiffContextResult | null
  workingBaseRef: string
  branchBaseRef: string
  branchHeadRef: string
  useMergeBase: boolean
  branchResult: SsisBranchDiffListResult | null
  prInput: string
  prBaseOverride: string
  prResolution: SsisPrDiffResolution | null
  beforePicked: SsisDiffPickedFile | null
  afterPicked: SsisDiffPickedFile | null
  localTargetPackageKey: string
  fileFilter: string
  selectedFile: SsisGitChangedFile | null
  diffResult: SsisSemanticDiffResultDto | null
  changeFilter: 'all' | 'added' | 'modified' | 'removed'
  selectedItemId: string | null
  selectedScalarPath: string | null
  activeCodePropPath: string | null
  manualMonacoPropPath: string | null
  canvasSurface: 'controlFlow' | string
  langOverrides: Readonly<Record<string, SsisDiffLanguage>>
  /** The layout chosen for the code comparisons; undefined until the person chooses one. */
  codeSideBySide?: boolean
  modeSnapshots: Partial<Record<SsisDiffMode, SemanticDiffModeSnapshot>>
  initialContextAttempted: boolean
  initialTargetTriggered: boolean
  disposed: boolean
}

function defaultCanvasSurfaceFor(res: SsisSemanticDiffResultDto | null | undefined): 'controlFlow' | string {
  if (!res) return 'controlFlow'
  if (res.controlFlowCanvas) return 'controlFlow'
  if (res.dataFlowCanvases.length > 0) return res.dataFlowCanvases[0]!.taskId
  return 'controlFlow'
}

/**
 * Durable per-tab Semantic Diff session store owned by `SsisDocumentService`.
 * Preserves mode, Git context, branch/PR/local comparisons, selected file & diff result,
 * selected item/surface, the chosen code layout, and 1-click Monaco language overrides across React unmounts so
 * switching to a package tab to inspect a change never resets the loaded diff.
 */
export class SemanticDiffSessionStore implements Disposable {
  private readonly sessions = new Map<string, SemanticDiffSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private disposed = false

  get(diffId: string): SemanticDiffSession | undefined {
    return this.sessions.get(diffId)
  }

  has(diffId: string): boolean {
    return this.sessions.has(diffId)
  }

  listIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  ensure(
    diffId: string,
    seed?: {
      readonly projectId?: string
      readonly initialMode?: SsisDiffMode
      readonly initialContext?: SsisGitDiffContextResult
      readonly initialResult?: SsisSemanticDiffResultDto
      readonly initialPrResolution?: SsisPrDiffResolution
    }
  ): SemanticDiffSession {
    const existing = this.sessions.get(diffId)
    if (existing && !existing.disposed) {
      if (seed?.projectId && !existing.projectId) existing.projectId = seed.projectId
      return existing
    }
    const mode: SsisDiffMode = seed?.initialMode ?? (seed?.initialPrResolution ? 'prLink' : 'workingTree')
    const created: SemanticDiffSession = {
      id: diffId,
      ...(seed?.projectId ? { projectId: seed.projectId } : {}),
      mode,
      context: seed?.initialContext ?? null,
      workingBaseRef: 'HEAD',
      branchBaseRef: 'main',
      branchHeadRef: 'HEAD',
      useMergeBase: true,
      branchResult: null,
      prInput: seed?.initialPrResolution?.url ?? '',
      prBaseOverride: '',
      prResolution: seed?.initialPrResolution ?? null,
      beforePicked: null,
      afterPicked: null,
      localTargetPackageKey: '',
      fileFilter: '',
      selectedFile: null,
      diffResult: seed?.initialResult ?? null,
      changeFilter: 'all',
      selectedItemId: seed?.initialResult?.items[0]?.id ?? null,
      selectedScalarPath: null,
      activeCodePropPath: null,
      manualMonacoPropPath: null,
      canvasSurface: defaultCanvasSurfaceFor(seed?.initialResult),
      langOverrides: {},
      modeSnapshots: {},
      initialContextAttempted: Boolean(seed?.initialContext),
      initialTargetTriggered: Boolean(seed?.initialResult),
      disposed: false
    }
    this.sessions.set(diffId, created)
    return created
  }

  subscribe(diffId: string, listener: () => void): () => void {
    let set = this.listeners.get(diffId)
    if (!set) {
      set = new Set()
      this.listeners.set(diffId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(diffId)
    }
  }

  update(diffId: string, mutate: (session: SemanticDiffSession) => void): void {
    const session = this.sessions.get(diffId)
    if (!session || session.disposed || this.disposed) return
    mutate(session)
    const set = this.listeners.get(diffId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  disposeDiff(diffId: string): void {
    const session = this.sessions.get(diffId)
    if (!session) return
    session.disposed = true
    this.sessions.delete(diffId)
    this.listeners.delete(diffId)
  }

  disposeForProject(projectId: string): void {
    for (const [id, session] of [...this.sessions.entries()]) {
      if (session.projectId === projectId) {
        this.disposeDiff(id)
      }
    }
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.disposeDiff(id)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll()
    this.listeners.clear()
  }
}
