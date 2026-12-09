import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type {
  SsisHostStatusView,
  SsisProjectSummary,
  SsisRecentView,
  SsisScriptNode,
  SsisVaultListResult,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts'
import type { SsisSharedScriptIndexEntry } from '../../../shared/ssis-studio/scripts'
import type { SsisBlueprintSummaryView } from '../../../shared/ssis-studio/blueprints'
import { getSsisCanvasController } from './canvas/canvas-registry'
import type { Platform } from '../../../shared/commands/keybindings'
import type { IconId } from '../../../shared/icons'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import PaneMenuButton from '../PaneMenuButton'
import type { SsisExplorerFolderKind, SsisExplorerTarget } from '../menus/targets'
import { useMenuTarget } from '../menus/useMenuTarget'
import TrustBanner from './TrustBanner'
import { sortSsisByName } from './sort'

export interface SolutionExplorerProps {
  readonly platform: Platform
  readonly workspace: SsisWorkspaceSnapshot
  readonly recent: readonly SsisRecentView[]
  readonly vault: SsisVaultListResult
  readonly filter: string
  readonly selectedNodeKey: string | null
  readonly busy: boolean
  readonly restoringWorkspaceName?: string | null
  readonly error: string
  readonly onFilterChange: (value: string) => void
  readonly onSelectNode: (key: string) => void
  readonly onOpenSolution: () => void
  readonly onNewProject: () => void
  readonly onImportSsisdb: () => void
  readonly onOpenRecent: (id: string) => void
  readonly onCloseSolution: () => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onUnlockProject: (projectId: string) => void
  readonly onTrustWorkspace: (projectId?: string) => void
  readonly onManageVault: () => void
  readonly onDismissError: () => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenScript?: (projectId: string, script: SsisScriptNode) => void
  readonly onDeploy?: (projectId?: string) => void
  readonly onCompareGitDiff?: (target?: { readonly projectId?: string; readonly packageId?: string; readonly relativePath?: string }) => void
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly onOpenSharedScript?: (entry: SsisSharedScriptIndexEntry) => void
  readonly blueprints?: readonly SsisBlueprintSummaryView[]
  readonly onInsertBlueprint?: (blueprint: SsisBlueprintSummaryView) => void
  readonly onDeleteBlueprint?: (name: string) => void
  readonly onCheckBlueprintUpdates?: (filter?: { readonly packageId?: string; readonly blueprintName?: string }) => void
}

function formatSqlShort(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

function hostFooterText(platform: Platform, hostState: SsisHostStatusView): { readonly label: string; readonly meta: string } {
  if (platform !== 'win32' || !hostState.supported) {
    return { label: 'Varia.Ssis.Core · Ready', meta: 'net11' }
  }
  const statusLabel = hostState.status === 'ready'
    ? 'Ready'
    : hostState.status === 'starting'
      ? 'Starting'
      : hostState.status === 'failed'
        ? 'Unavailable'
        : 'Standby'
  const meta = hostState.installedBands?.length
    ? `v${hostState.installedBands.join('/')}`
    : hostState.status === 'standby'
      ? '0 MB'
      : 'net48'
  return { label: `Varia.SsisHost · ${statusLabel}`, meta }
}

function projectIcon(project: SsisProjectSummary): IconId {
  if (project.state === 'locked') return 'lock'
  if (project.state === 'unloaded') return 'circle-slash'
  if (project.state === 'error') return 'warning'
  return 'ssis-package'
}

function recentIcon(kind: SsisRecentView['kind']): IconId {
  if (kind === 'sln' || kind === 'slnx') return 'ssis-solution'
  if (kind === 'dtproj') return 'ssis-package'
  return 'file-code'
}

function matchesQuery(query: string, ...fields: readonly string[]): boolean {
  if (!query) return true
  return fields.some(field => field.toLowerCase().includes(query))
}

interface IndentProps {
  readonly depth: number
}

function TreeIndent({ depth }: IndentProps) {
  if (depth <= 0) return null
  return <span className="ssis-tree-indent" style={{ width: `${depth * 16}px` }} aria-hidden="true" />
}

/**
 * Calm Pro Solution Explorer for SSIS Studio: 40px header, 36px filter bar, 44px Solution Band,
 * 22px tree rows with 16px vertical tree guides, Startup Project bolding, inline Load/Unload/Unlock pills,
 * Vault badges for OS-vault-unlocked projects, Restricted Mode banner, and `MenuService` context menus.
 */
const emptySharedScripts: readonly SsisSharedScriptIndexEntry[] = []
const emptyBlueprints: readonly SsisBlueprintSummaryView[] = []
const noopSubscribe = (): (() => void) => () => {}

function isLinkedScriptPath(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, '/').toLowerCase()
  return norm.startsWith('shared-scripts/') || norm.startsWith('scripts/_shared/')
}

function projectParamsRelativePath(projectRelativePath: string): string {
  const normalized = projectRelativePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? `${normalized.slice(0, idx)}/Project.params` : 'Project.params'
}

export default function SolutionExplorer({
  platform,
  workspace,
  recent,
  vault,
  filter,
  selectedNodeKey,
  busy,
  restoringWorkspaceName,
  error,
  onFilterChange,
  onSelectNode,
  onOpenSolution,
  onNewProject,
  onImportSsisdb,
  onOpenRecent,
  onCloseSolution,
  onLoadProject,
  onUnloadProject,
  onUnlockProject,
  onTrustWorkspace,
  onManageVault,
  onDismissError,
  onOpenPackage,
  onOpenScript,
  onDeploy,
  onCompareGitDiff,
  sharedScripts: sharedScriptsProp,
  onOpenSharedScript,
  blueprints: blueprintsProp,
  onInsertBlueprint,
  onDeleteBlueprint,
  onCheckBlueprintUpdates
}: SolutionExplorerProps) {
  const workbench = useOptionalWorkbench()
  const ssisStudio = workbench?.ssisStudio
  const subscribeStudio = useCallback(
    (cb: () => void) => (ssisStudio?.subscribe ? ssisStudio.subscribe(cb) : noopSubscribe()),
    [ssisStudio]
  )
  const getSharedScriptsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().sharedScripts ?? emptySharedScripts,
    [ssisStudio]
  )
  const getBlueprintsSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().blueprints ?? emptyBlueprints,
    [ssisStudio]
  )
  const getFolderToggleSnapshot = useCallback(
    () => ssisStudio?.getSnapshot?.().folderToggleRequest ?? null,
    [ssisStudio]
  )
  const storeSharedScripts = useSyncExternalStore(
    subscribeStudio,
    getSharedScriptsSnapshot,
    getSharedScriptsSnapshot
  )
  const storeBlueprints = useSyncExternalStore(
    subscribeStudio,
    getBlueprintsSnapshot,
    getBlueprintsSnapshot
  )
  const folderToggleRequest = useSyncExternalStore(
    subscribeStudio,
    getFolderToggleSnapshot,
    getFolderToggleSnapshot
  )
  const lastFolderToggleSeqRef = useRef(folderToggleRequest?.seq ?? 0)
  const sharedScripts = sharedScriptsProp ?? storeSharedScripts
  const blueprints = blueprintsProp ?? storeBlueprints
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({
    'folder:shared-scripts': true,
    'folder:blueprints': true
  })
  const [focusedNodeKey, setFocusedNodeKey] = useState<string | null>(null)
  const prevSolutionIdRef = useRef<string | undefined>(workspace.solutionId)
  const query = filter.trim().toLowerCase()
  const hasWorkspace = workspace.kind !== 'none'

  const filteredSharedScripts = useMemo(
    () => sortSsisByName(
      sharedScripts.filter(entry => matchesQuery(query, entry.name, entry.sourcePath, entry.usageSummary))
    ),
    [sharedScripts, query]
  )

  const filteredBlueprints = useMemo(
    () => sortSsisByName(
      blueprints.filter(bp => matchesQuery(query, bp.name, bp.description, bp.kind, bp.version))
    ),
    [blueprints, query]
  )

  const standaloneMatches = useMemo(() => {
    if (workspace.kind !== 'standalone' || !workspace.standalonePackage) return false
    return matchesQuery(query, workspace.standalonePackage.name, workspace.standalonePackage.relativePath)
  }, [workspace.kind, workspace.standalonePackage, query])

  const filteredProjects = useMemo(() => {
    return sortSsisByName(workspace.projects).map(project => {
      const filteredPackages = sortSsisByName(
        project.packages.filter(pkg => matchesQuery(query, project.name, pkg.name, pkg.relativePath))
      )
      const filteredConns = sortSsisByName(
        project.connectionManagers.filter(conn => matchesQuery(query, project.name, conn.name, conn.creationName))
      )
      const filteredScripts = sortSsisByName(
        project.externalScripts.filter(script => matchesQuery(query, project.name, script.name, script.taskName, script.packageName))
      )
      const filteredLayouts = sortSsisByName(
        project.variaLayouts.filter(layout => matchesQuery(query, project.name, layout.name))
      )
      const paramsMatches = project.hasProjectParams && matchesQuery(query, project.name, 'Project.params')
      const projectMatches = matchesQuery(query, project.name, project.relativePath)
      const hasChildMatch = paramsMatches || filteredPackages.length > 0 || filteredConns.length > 0 || filteredScripts.length > 0 || filteredLayouts.length > 0
      return {
        project,
        filteredPackages,
        filteredConns,
        filteredScripts,
        filteredLayouts,
        paramsMatches,
        visible: !query || projectMatches || hasChildMatch
      }
    }).filter(entry => entry.visible)
  }, [workspace.projects, query])

  const hasAnyVisibleRow = filteredSharedScripts.length > 0
    || filteredBlueprints.length > 0
    || (!query && blueprints.length > 0)
    || standaloneMatches
    || filteredProjects.length > 0

  const handleInsertBlueprintEntry = (bp: SsisBlueprintSummaryView) => {
    if (onInsertBlueprint) {
      onInsertBlueprint(bp)
      return
    }
    const ctrl = getSsisCanvasController()
    ctrl?.insertBlueprint?.(bp.name)
  }

  const handleDeleteBlueprintEntry = (name: string) => {
    if (onDeleteBlueprint) {
      onDeleteBlueprint(name)
      return
    }
    void workbench?.ssisStudio?.deleteBlueprint?.({ name }).catch(() => {})
  }

  const handleCheckBlueprintUpdates = (filter?: { readonly packageId?: string; readonly blueprintName?: string }) => {
    if (onCheckBlueprintUpdates) {
      onCheckBlueprintUpdates(filter)
      return
    }
    workbench?.ssisStudio?.openBlueprintUpdateModal?.(filter)
  }

  const handleOpenSharedEntry = (entry: SsisSharedScriptIndexEntry) => {
    if (onOpenSharedScript) {
      onOpenSharedScript(entry)
      return
    }
    const targetProjectId = entry.usages[0]?.projectId
      ?? workspace.projects.find(p => p.state === 'loaded')?.id
    if (targetProjectId && onOpenScript) {
      onOpenScript(targetProjectId, {
        id: `shared:${entry.sourcePath}`,
        name: entry.name,
        relativePath: entry.sourcePath,
        packageName: entry.usages[0]?.packageName ?? '',
        taskName: entry.name,
        isLinked: true
      })
    }
  }

  useEffect(() => {
    if (!hasWorkspace) {
      prevSolutionIdRef.current = undefined
      setExpanded({})
      return
    }
    const solutionSwitched = prevSolutionIdRef.current !== undefined && prevSolutionIdRef.current !== workspace.solutionId
    prevSolutionIdRef.current = workspace.solutionId
    setExpanded(prev => {
      const next: Record<string, boolean> = solutionSwitched
        ? { 'folder:shared-scripts': true, 'folder:blueprints': true }
        : { ...prev }
      let changed = solutionSwitched
      for (const project of workspace.projects) {
        const projKey = `project:${project.id}`
        if (project.state === 'loaded' && next[projKey] === undefined) {
          next[projKey] = true
          changed = true
        }
        const pkgFolder = `folder:${project.id}:packages`
        if (project.state === 'loaded' && project.startup && next[pkgFolder] === undefined) {
          next[pkgFolder] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [hasWorkspace, workspace.solutionId, workspace.projects])

  const toggleNode = useCallback((key: string) => {
    setExpanded(prev => ({ ...prev, [key]: !(prev[key] ?? (key === 'folder:shared-scripts' || key === 'folder:blueprints')) }))
  }, [])

  useEffect(() => {
    if (!folderToggleRequest || folderToggleRequest.seq === lastFolderToggleSeqRef.current) return
    lastFolderToggleSeqRef.current = folderToggleRequest.seq
    toggleNode(folderToggleRequest.key)
  }, [folderToggleRequest, toggleNode])

  const collapseAll = () => {
    setExpanded({
      'folder:shared-scripts': false,
      'folder:blueprints': false
    })
  }

  const visibleRowKeys = useMemo(() => {
    const keys: string[] = []
    if (filteredSharedScripts.length > 0) {
      const sharedFolderKey = 'folder:shared-scripts'
      keys.push(sharedFolderKey)
      if (query ? true : (expanded[sharedFolderKey] ?? true)) {
        for (const entry of filteredSharedScripts) keys.push(`shared-script:${entry.sourcePath}`)
      }
    }
    if (filteredBlueprints.length > 0 || (!query && blueprints.length > 0)) {
      const bpFolderKey = 'folder:blueprints'
      keys.push(bpFolderKey)
      if (query ? true : (expanded[bpFolderKey] ?? true)) {
        for (const bp of filteredBlueprints) keys.push(`blueprint:${bp.name}`)
      }
    }
    if (standaloneMatches && workspace.standalonePackage) {
      keys.push(`pkg:${workspace.standalonePackage.id}`)
    }
    for (const { project, filteredPackages, filteredConns, filteredScripts, filteredLayouts, paramsMatches } of filteredProjects) {
      const projKey = `project:${project.id}`
      keys.push(projKey)
      const projExpanded = project.state === 'loaded' && (query ? true : !!expanded[projKey])
      if (projExpanded) {
        if (paramsMatches) keys.push(`params:${project.id}`)
        if (!query || filteredConns.length > 0) {
          const connKey = `folder:${project.id}:connections`
          keys.push(connKey)
          if (query ? filteredConns.length > 0 : !!expanded[connKey]) {
            for (const conn of filteredConns) keys.push(`conn:${project.id}:${conn.id}`)
          }
        }
        if (!query || filteredPackages.length > 0) {
          const pkgKey = `folder:${project.id}:packages`
          keys.push(pkgKey)
          if (query ? filteredPackages.length > 0 : !!expanded[pkgKey]) {
            for (const pkg of filteredPackages) keys.push(`pkg:${project.id}:${pkg.id}`)
          }
        }
        if (filteredScripts.length > 0) {
          const scrKey = `folder:${project.id}:scripts`
          keys.push(scrKey)
          if (query ? true : !!expanded[scrKey]) {
            for (const script of filteredScripts) keys.push(`script:${project.id}:${script.id}`)
          }
        }
        if (filteredLayouts.length > 0) {
          const layKey = `folder:${project.id}:layouts`
          keys.push(layKey)
          if (query ? true : !!expanded[layKey]) {
            for (const layout of filteredLayouts) keys.push(`layout:${project.id}:${layout.id}`)
          }
        }
      }
    }
    return new Set(keys)
  }, [filteredSharedScripts, filteredBlueprints, blueprints.length, standaloneMatches, workspace.standalonePackage, filteredProjects, expanded, query])

  const activeTabStopKey = useMemo(() => {
    if (focusedNodeKey && visibleRowKeys.has(focusedNodeKey)) return focusedNodeKey
    if (selectedNodeKey && visibleRowKeys.has(selectedNodeKey)) return selectedNodeKey
    return visibleRowKeys.values().next().value ?? null
  }, [focusedNodeKey, selectedNodeKey, visibleRowKeys])

  const handleTreeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) return
    const currentRow = target.closest<HTMLElement>('[role="treeitem"]')
    if (!currentRow || target !== currentRow) return
    const tree = event.currentTarget
    const rows = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    if (rows.length === 0) return
    const idx = rows.indexOf(currentRow)
    if (idx < 0) return
    const focusRow = (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(rows.length - 1, nextIndex))
      const nextRow = rows[clamped]
      if (!nextRow) return
      const key = nextRow.getAttribute('data-ssis-node-key')
      if (key) setFocusedNodeKey(key)
      nextRow.focus()
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusRow(idx + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusRow(idx - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusRow(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusRow(rows.length - 1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      const isExpandedAttr = currentRow.getAttribute('aria-expanded')
      if (isExpandedAttr === 'false') {
        currentRow.click()
      } else if (idx + 1 < rows.length) {
        focusRow(idx + 1)
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      const isExpandedAttr = currentRow.getAttribute('aria-expanded')
      if (isExpandedAttr === 'true') {
        currentRow.click()
      } else if (idx > 0) {
        focusRow(idx - 1)
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      currentRow.click()
    }
  }, [])

  const lockedProjects = useMemo(
    () => workspace.projects.filter(project => project.state === 'locked'),
    [workspace.projects]
  )

  const summaryMeta = useMemo(() => {
    if (workspace.kind === 'standalone') return 'Standalone package'
    const total = workspace.projects.length
    const loaded = workspace.projects.filter(p => p.state === 'loaded').length
    const locked = lockedProjects.length
    const unloaded = workspace.projects.filter(p => p.state === 'unloaded').length
    const parts = [`${total} ${total === 1 ? 'project' : 'projects'}`]
    if (loaded > 0 && loaded < total) parts.push(`${loaded} loaded`)
    if (locked > 0) parts.push(`${locked} locked`)
    if (unloaded > 0) parts.push(`${unloaded} unloaded`)
    return parts.join(' · ')
  }, [workspace.kind, workspace.projects, lockedProjects.length])

  const primarySqlVersion = useMemo(() => {
    const startup = workspace.projects.find(p => p.startup) ?? workspace.projects[0]
    return startup ? formatSqlShort(startup.targetServerVersion) : undefined
  }, [workspace.projects])

  const rootId = workspace.solutionId ?? 'workspace'

  const solutionBandMenuRef = useMenuTarget<HTMLDivElement>(() => {
    if (!hasWorkspace) return null
    return {
      kind: 'ssisExplorer',
      nodeKind: 'solution',
      rootId,
      trusted: workspace.trusted
    }
  })

  const treeMenuRef = useMenuTarget<HTMLDivElement>((_registered, from) => {
    if (!hasWorkspace) return null
    const row = from.closest<HTMLElement>('[data-ssis-node-kind]')
    if (!row) {
      return {
        kind: 'ssisExplorer',
        nodeKind: 'solution',
        rootId,
        trusted: workspace.trusted
      }
    }
    const nodeKind = row.getAttribute('data-ssis-node-kind') as SsisExplorerTarget['nodeKind'] | null
    if (!nodeKind) return null
    const folderKind = (row.getAttribute('data-ssis-folder-kind') ?? undefined) as SsisExplorerFolderKind | undefined
    const folderKey = nodeKind === 'folder' ? (row.getAttribute('data-ssis-node-key') ?? undefined) : undefined
    const folderExpanded = nodeKind === 'folder' ? row.getAttribute('aria-expanded') === 'true' : undefined
    const projectId = row.getAttribute('data-ssis-project-id') ?? undefined
    const packageId = row.getAttribute('data-ssis-package-id') ?? undefined
    const packageEntryPoint = nodeKind === 'package' ? row.getAttribute('data-ssis-package-entry-point') === 'true' : undefined
    const connectionId = row.getAttribute('data-ssis-connection-id') ?? undefined
    const blueprintName = row.getAttribute('data-ssis-blueprint-name') ?? undefined
    const relativePath = row.getAttribute('data-ssis-relative-path') ?? undefined
    const project = projectId ? workspace.projects.find(item => item.id === projectId) : undefined
    return {
      kind: 'ssisExplorer',
      nodeKind,
      rootId,
      ...(folderKind ? { folderKind } : {}),
      ...(folderKey ? { folderKey } : {}),
      ...(folderExpanded !== undefined ? { folderExpanded } : {}),
      ...(projectId ? { projectId } : {}),
      ...(packageId ? { packageId } : {}),
      ...(packageEntryPoint !== undefined ? { packageEntryPoint } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(blueprintName ? { blueprintName } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(project ? { projectState: project.state, isStartup: project.startup, trusted: project.trusted } : { trusted: workspace.trusted })
    }
  })

  const footer = hostFooterText(platform, workspace.hostState)

  return <aside className="ssis-explorer" aria-label="Solution Explorer" data-ssis-solution-explorer="">
    <div className="ssis-pane-header">
      <span className="ssis-pane-title">Solution Explorer</span>
      <div className="ssis-pane-actions">
        <button type="button" className="ui-button icon-button" title="New SSIS Project…" aria-label="New SSIS Project" disabled={busy} onClick={onNewProject}>
          <Icon name="add" />
        </button>
        <button type="button" className="ui-button icon-button" title="Open Solution / Project…" aria-label="Open Solution or Project" disabled={busy} onClick={onOpenSolution}>
          <Icon name="folder-opened" />
        </button>
        <button type="button" className="ui-button icon-button" title="Import from SSISDB or .ispac…" aria-label="Import from SSISDB or .ispac" disabled={busy} onClick={onImportSsisdb}>
          <Icon name="ssis-import" />
        </button>
        {hasWorkspace && workspace.projects.some(p => p.state === 'loaded') && onDeploy && <button type="button" className="ui-button icon-button" title="Build & Deploy to SSISDB…" aria-label="Build and Deploy to SSISDB" disabled={busy} onClick={() => onDeploy()}>
          <Icon name="ssis-deploy" />
        </button>}
        {hasWorkspace && onCompareGitDiff && <button type="button" className="ui-button icon-button" title="Compare with Git HEAD / Branch / PR…" aria-label="Compare with Git HEAD, Branch, or PR" disabled={busy} onClick={() => onCompareGitDiff()}>
          <Icon name="git-compare" />
        </button>}
        {hasWorkspace && <button type="button" className="ui-button icon-button" title="Collapse All" aria-label="Collapse All" onClick={collapseAll}>
          <Icon name="collapse-all" />
        </button>}
        <button
          type="button"
          className={`ui-button icon-button${vault.entries.length > 0 ? ' has-badge' : ''}`}
          title="Saved Project Passwords (OS Credential Store)"
          aria-label="Saved Project Passwords"
          onClick={onManageVault}
        >
          <Icon name="key" />
          {vault.entries.length > 0 && <span className="ssis-icon-count" aria-hidden="true">{vault.entries.length}</span>}
        </button>
        {workbench && <PaneMenuButton workspace="ssis" pane="solutionExplorer" />}
      </div>
    </div>

    {error && <div className="ssis-explorer-error" role="alert">
      <Icon name="warning" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={onDismissError}>
        <Icon name="close" />
      </button>
    </div>}

    {hasWorkspace ? <>
      <div className="ssis-search-row">
        <div className="ssis-search-box">
          <Icon name="search" />
          <input
            type="search"
            value={filter}
            aria-label="Filter solution items"
            placeholder="Filter projects, packages, scripts…"
            onChange={event => onFilterChange(event.target.value)}
          />
          {filter && <button type="button" className="ui-button icon-button ssis-search-clear" aria-label="Clear filter" onClick={() => onFilterChange('')}>
            <Icon name="close" />
          </button>}
        </div>
      </div>

      <div
        ref={solutionBandMenuRef}
        className="ssis-sol-band"
        data-ssis-node-kind="solution"
        title={workspace.displayLocation}
      >
        <div className="ssis-sol-top">
          <span className="ssis-sol-icon" aria-hidden="true">
            <Icon name={workspace.kind === 'standalone' ? 'file-code' : workspace.kind === 'project' ? 'ssis-package' : 'ssis-solution'} />
          </span>
          <span className="ssis-sol-name">{workspace.name}</span>
          <span className={`ssis-pill ${workspace.trusted ? 'ok' : 'warn'}`} title={workspace.trusted ? 'Trusted workspace folder' : 'Restricted Mode (Untrusted)'}>
            <Icon name={workspace.trusted ? 'workspace-trusted' : 'warning'} />
            <span>{workspace.trusted ? 'Trusted' : 'Restricted'}</span>
          </span>
          <button
            type="button"
            className="ui-button icon-button ssis-sol-close"
            title="Close Solution"
            aria-label="Close Solution"
            disabled={busy}
            onClick={onCloseSolution}
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="ssis-sol-sub">
          <span>{summaryMeta}</span>
          {primarySqlVersion && <span className="ssis-sol-tag">{primarySqlVersion}</span>}
          {workspace.format && <span className="ssis-sol-tag">.{workspace.format}</span>}
        </div>
      </div>

      {!workspace.trusted && <TrustBanner
        compact
        folderLabel={workspace.name}
        busy={busy}
        onTrust={() => onTrustWorkspace()}
      />}

      {lockedProjects.length > 0 && <div className="ssis-locked-banner" role="region" aria-label="Encrypted projects notice">
        <span className="ssis-locked-banner-icon" aria-hidden="true"><Icon name="lock" /></span>
        <span className="ssis-locked-banner-text">
          {lockedProjects.length === 1
            ? '1 encrypted project locked'
            : `${lockedProjects.length} encrypted projects locked`}
        </span>
        <button
          type="button"
          className="ssis-inline-pill is-accent"
          disabled={busy}
          onClick={() => onUnlockProject(lockedProjects[0].id)}
        >
          <Icon name="unlock" />
          <span>Unlock</span>
        </button>
      </div>}

      <div
        ref={treeMenuRef}
        className="ssis-tree-scroll"
        role="tree"
        aria-label="Solution Explorer tree"
        onKeyDown={handleTreeKeyDown}
        onFocus={event => {
          const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[role="treeitem"]') : null
          const key = row?.getAttribute('data-ssis-node-key')
          if (key) setFocusedNodeKey(key)
        }}
      >
        {(() => {
          let assignedTabStop = false
          const tabIndexFor = (key: string): number => {
            if (activeTabStopKey === key) { assignedTabStop = true; return 0 }
            if (!activeTabStopKey && !assignedTabStop) { assignedTabStop = true; return 0 }
            return -1
          }
          if (query && !hasAnyVisibleRow) {
            return <div className="ssis-tree-empty" role="status">
              No items match &ldquo;{filter.trim()}&rdquo;.
            </div>
          }
          return <>
        {filteredSharedScripts.length > 0 && (() => {
          const sharedFolderKey = 'folder:shared-scripts'
          const sharedExpanded = query ? true : (expanded[sharedFolderKey] ?? true)
          return <div className="ssis-tree-group ssis-shared-scripts-group" role="group">
            <div
              className={`ssis-tree-row ssis-shared-scripts-header${selectedNodeKey === sharedFolderKey ? ' is-selected' : ''}`}
              role="treeitem"
              tabIndex={tabIndexFor(sharedFolderKey)}
              data-ssis-node-key={sharedFolderKey}
              aria-expanded={sharedExpanded}
              aria-selected={selectedNodeKey === sharedFolderKey}
              data-ssis-node-kind="folder"
              data-ssis-folder-kind="sharedScripts"
              title="Linked Shared Scripts (shared-scripts/)"
              onClick={() => { onSelectNode(sharedFolderKey); toggleNode(sharedFolderKey) }}
            >
              <span className="ssis-tree-tw" aria-hidden="true">
                <Icon name={sharedExpanded ? 'chevron-down' : 'chevron-right'} />
              </span>
              <span className="ssis-tree-ico is-shared-folder" aria-hidden="true">
                <Icon name="folder-library" />
              </span>
              <span className="ssis-tree-lbl">Shared Scripts</span>
              <span className="ssis-tree-meta">{filteredSharedScripts.length}</span>
            </div>
            {sharedExpanded && filteredSharedScripts.map(entry => {
              const key = `shared-script:${entry.sourcePath}`
              return <div
                key={key}
                className={`ssis-tree-row ssis-shared-script-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                role="treeitem"
                tabIndex={tabIndexFor(key)}
                data-ssis-node-key={key}
                aria-selected={selectedNodeKey === key}
                data-ssis-node-kind="script"
                data-ssis-relative-path={entry.sourcePath}
                title={`${entry.sourcePath} · ${entry.tier === 'tierB' ? 'Tier B' : 'Tier A'} (${entry.usageSummary})`}
                onClick={() => onSelectNode(key)}
                onDoubleClick={() => handleOpenSharedEntry(entry)}
              >
                <TreeIndent depth={1} />
                <span className="ssis-tree-tw" aria-hidden="true" />
                <span className="ssis-tree-ico is-shared-script" aria-hidden="true"><Icon name="references" /></span>
                <span className="ssis-tree-lbl">{entry.name}</span>
                <span className="ssis-tree-badges">
                  <span className="ssis-tree-pill is-shared-usage" title={entry.usageSummary}>
                    {entry.packageCount > 0
                      ? `${entry.packageCount} ${entry.packageCount === 1 ? 'pkg' : 'pkgs'} / ${entry.projectCount} ${entry.projectCount === 1 ? 'proj' : 'projs'}`
                      : 'Unused'}
                  </span>
                  <button
                    type="button"
                    className="ssis-inline-pill is-hover-only"
                    onClick={ev => { ev.stopPropagation(); handleOpenSharedEntry(entry) }}
                  >
                    <span>Edit</span>
                  </button>
                </span>
              </div>
            })}
          </div>
        })()}

        {(filteredBlueprints.length > 0 || (!query && blueprints.length > 0)) && (() => {
          const bpFolderKey = 'folder:blueprints'
          const bpExpanded = query ? true : (expanded[bpFolderKey] ?? true)
          return <div className="ssis-tree-group ssis-blueprints-group" role="group" aria-label="Blueprints">
            <div
              className={`ssis-tree-row ssis-blueprints-header${selectedNodeKey === bpFolderKey ? ' is-selected' : ''}`}
              role="treeitem"
              tabIndex={tabIndexFor(bpFolderKey)}
              data-ssis-node-key={bpFolderKey}
              aria-expanded={bpExpanded}
              aria-selected={selectedNodeKey === bpFolderKey}
              data-ssis-node-kind="folder"
              data-ssis-folder-kind="blueprints"
              title="Cross-Project Control Flow & Data Flow Blueprints (blueprints/)"
              onClick={() => { onSelectNode(bpFolderKey); toggleNode(bpFolderKey) }}
            >
              <span className="ssis-tree-tw" aria-hidden="true">
                <Icon name={bpExpanded ? 'chevron-down' : 'chevron-right'} />
              </span>
              <span className="ssis-tree-ico is-blueprint-folder" aria-hidden="true">
                <Icon name="layers" />
              </span>
              <span className="ssis-tree-lbl">Blueprints</span>
              <span className="ssis-tree-badges">
                <span className="ssis-tree-meta">{filteredBlueprints.length}</span>
                <button
                  type="button"
                  className="ssis-inline-pill is-hover-only"
                  title="Check for Blueprint Updates…"
                  aria-label="Check for Blueprint Updates"
                  onClick={ev => { ev.stopPropagation(); handleCheckBlueprintUpdates() }}
                >
                  <span>Updates</span>
                </button>
              </span>
            </div>
            {bpExpanded && filteredBlueprints.map(bp => {
              const key = `blueprint:${bp.name}`
              const slotTotal = bp.slots.connections.length
                + bp.slots.parameters.length
                + bp.slots.variables.length
                + bp.slots.inputColumns.length
              return <div
                key={key}
                className={`ssis-tree-row ssis-blueprint-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                role="treeitem"
                tabIndex={tabIndexFor(key)}
                data-ssis-node-key={key}
                aria-selected={selectedNodeKey === key}
                data-ssis-node-kind="blueprint"
                data-ssis-blueprint-name={bp.name}
                title={`${bp.name} (v${bp.version}) · ${bp.kind === 'controlFlow' ? 'Control Flow' : 'Data Flow'} · ${bp.nodeCount} ${bp.nodeCount === 1 ? 'node' : 'nodes'}${slotTotal > 0 ? ` · ${slotTotal} ${slotTotal === 1 ? 'slot' : 'slots'}` : ''}${bp.description ? ` — ${bp.description}` : ''}`}
                onClick={() => onSelectNode(key)}
                onDoubleClick={() => handleInsertBlueprintEntry(bp)}
              >
                <TreeIndent depth={1} />
                <span className="ssis-tree-tw" aria-hidden="true" />
                <span className="ssis-tree-ico is-blueprint-item" aria-hidden="true">
                  <Icon name={bp.kind === 'controlFlow' ? 'ssis-controlflow' : 'ssis-dataflow'} />
                </span>
                <span className="ssis-tree-lbl">{bp.name}</span>
                <span className="ssis-tree-badges">
                  <span className={`ssis-tree-pill ${bp.kind === 'controlFlow' ? 'is-bp-cf' : 'is-bp-df'}`}>
                    {bp.kind === 'controlFlow' ? 'CF' : 'DF'}
                  </span>
                  <button
                    type="button"
                    className="ssis-inline-pill is-hover-only"
                    title={`Check for updates to ${bp.name}…`}
                    aria-label={`Check updates for ${bp.name}`}
                    onClick={ev => { ev.stopPropagation(); handleCheckBlueprintUpdates({ blueprintName: bp.name }) }}
                  >
                    <span>Updates</span>
                  </button>
                  <button
                    type="button"
                    className="ssis-inline-pill is-hover-only"
                    title={`Insert ${bp.name} into active canvas`}
                    onClick={ev => { ev.stopPropagation(); handleInsertBlueprintEntry(bp) }}
                  >
                    <span>Insert</span>
                  </button>
                  <button
                    type="button"
                    className="ui-button icon-button is-hover-only ssis-bp-del-btn"
                    aria-label={`Delete blueprint ${bp.name}`}
                    title={`Delete blueprint ${bp.name}`}
                    onClick={ev => { ev.stopPropagation(); handleDeleteBlueprintEntry(bp.name) }}
                  >
                    <Icon name="trash" />
                  </button>
                </span>
              </div>
            })}
          </div>
        })()}

        {standaloneMatches && workspace.standalonePackage && <div
          className={`ssis-tree-row${selectedNodeKey === `pkg:${workspace.standalonePackage.id}` ? ' is-selected' : ''}`}
          role="treeitem"
          tabIndex={tabIndexFor(`pkg:${workspace.standalonePackage.id}`)}
          data-ssis-node-key={`pkg:${workspace.standalonePackage.id}`}
          aria-selected={selectedNodeKey === `pkg:${workspace.standalonePackage.id}`}
          data-ssis-node-kind="package"
          data-ssis-package-id={workspace.standalonePackage.id}
          data-ssis-relative-path={workspace.standalonePackage.relativePath}
          onClick={() => onSelectNode(`pkg:${workspace.standalonePackage!.id}`)}
          onDoubleClick={() => onOpenPackage?.({ id: workspace.standalonePackage!.id, name: workspace.standalonePackage!.name })}
        >
          <span className="ssis-tree-tw" aria-hidden="true" />
          <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-package" /></span>
          <span className="ssis-tree-lbl">{workspace.standalonePackage.name}</span>
          {workspace.standalonePackage.hasLayoutSidecar && <span className="ssis-tree-tag">.varia</span>}
        </div>}

        {filteredProjects.map(({ project, filteredPackages, filteredConns, filteredScripts, filteredLayouts, paramsMatches }) => {
          const projKey = `project:${project.id}`
          const isLoaded = project.state === 'loaded'
          const isLocked = project.state === 'locked'
          const isUnloaded = project.state === 'unloaded'

          const isExpanded = isLoaded && (query ? true : !!expanded[projKey])
          const connFolderKey = `folder:${project.id}:connections`
          const pkgFolderKey = `folder:${project.id}:packages`
          const scriptFolderKey = `folder:${project.id}:scripts`
          const layoutFolderKey = `folder:${project.id}:layouts`
          const connExpanded = query ? filteredConns.length > 0 : !!expanded[connFolderKey]
          const pkgExpanded = query ? filteredPackages.length > 0 : !!expanded[pkgFolderKey]
          const scriptExpanded = query ? filteredScripts.length > 0 : !!expanded[scriptFolderKey]
          const layoutExpanded = query ? filteredLayouts.length > 0 : !!expanded[layoutFolderKey]

          return <div key={project.id} className="ssis-tree-group" role="group">
            <div
              className={`ssis-tree-row ssis-project-row${project.startup ? ' is-startup' : ''}${isUnloaded ? ' is-unloaded' : ''}${isLocked ? ' is-locked' : ''}${project.state === 'error' ? ' is-error' : ''}${selectedNodeKey === projKey ? ' is-selected' : ''}`}
              role="treeitem"
              tabIndex={tabIndexFor(projKey)}
              data-ssis-node-key={projKey}
              aria-expanded={isLoaded ? isExpanded : undefined}
              aria-selected={selectedNodeKey === projKey}
              data-ssis-node-kind="project"
              data-ssis-project-id={project.id}
              data-ssis-project-state={project.state}
              title={project.error || `${project.name} (${project.deploymentModel} · ${formatSqlShort(project.targetServerVersion)} · ${project.protectionLevel})`}
              onClick={() => {
                onSelectNode(projKey)
                if (isLoaded) toggleNode(projKey)
              }}
            >
              <span className="ssis-tree-tw" aria-hidden="true">
                {isLoaded ? <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} /> : null}
              </span>
              <span className={`ssis-tree-ico state-${project.state}`} aria-hidden="true">
                <Icon name={projectIcon(project)} />
              </span>
              <span className="ssis-tree-lbl">{project.name}</span>

              <span className="ssis-tree-badges">
                {project.startup && !isUnloaded && <span className="ssis-tree-pill is-startup" title="Startup Project">Startup</span>}
                {project.vaultUnlocked && isLoaded && <span className="ssis-tree-pill is-vault" title="Unlocked via Varia encrypted credential storage (OS credential store)">
                  <Icon name="key" />
                  <span>Vault</span>
                </span>}
                {project.isExternal && !project.trusted && <button
                  type="button"
                  className="ssis-inline-pill is-warn"
                  title="External project outside solution folder (Untrusted) — click to trust"
                  disabled={busy}
                  onClick={event => { event.stopPropagation(); onTrustWorkspace(project.id) }}
                >
                  <Icon name="warning" />
                  <span>Trust</span>
                </button>}
                {isLocked && <button
                  type="button"
                  className="ssis-inline-pill is-accent"
                  disabled={busy}
                  onClick={event => { event.stopPropagation(); onUnlockProject(project.id) }}
                >
                  <Icon name="unlock" />
                  <span>Unlock</span>
                </button>}
                {isUnloaded && <button
                  type="button"
                  className="ssis-inline-pill is-neutral"
                  disabled={busy}
                  onClick={event => { event.stopPropagation(); onLoadProject(project.id) }}
                >
                  <span>Load</span>
                </button>}
                {(isLoaded || isLocked) && <button
                  type="button"
                  className="ssis-inline-pill is-hover-only"
                  title="Unload Project"
                  disabled={busy}
                  onClick={event => { event.stopPropagation(); onUnloadProject(project.id) }}
                >
                  <span>Unload</span>
                </button>}
              </span>
            </div>

            {isExpanded && <>
              {paramsMatches && <div
                className={`ssis-tree-row${selectedNodeKey === `params:${project.id}` ? ' is-selected' : ''}`}
                role="treeitem"
                tabIndex={tabIndexFor(`params:${project.id}`)}
                data-ssis-node-key={`params:${project.id}`}
                aria-selected={selectedNodeKey === `params:${project.id}`}
                data-ssis-node-kind="param"
                data-ssis-project-id={project.id}
                data-ssis-relative-path={projectParamsRelativePath(project.relativePath)}
                onClick={() => onSelectNode(`params:${project.id}`)}
              >
                <TreeIndent depth={1} />
                <span className="ssis-tree-tw" aria-hidden="true" />
                <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-parameters" /></span>
                <span className="ssis-tree-lbl">Project.params</span>
                <span className="ssis-tree-meta">
                  {project.projectParamCount}
                  {project.sensitiveParamCount > 0 ? ` (${project.sensitiveParamCount} secret)` : ''}
                </span>
              </div>}

              {(!query || filteredConns.length > 0) && <>
                <div
                  className={`ssis-tree-row${selectedNodeKey === connFolderKey ? ' is-selected' : ''}`}
                  role="treeitem"
                  tabIndex={tabIndexFor(connFolderKey)}
                  data-ssis-node-key={connFolderKey}
                  aria-expanded={connExpanded}
                  aria-selected={selectedNodeKey === connFolderKey}
                  data-ssis-node-kind="folder"
                  data-ssis-folder-kind="connections"
                  data-ssis-project-id={project.id}
                  onClick={() => { onSelectNode(connFolderKey); toggleNode(connFolderKey) }}
                >
                  <TreeIndent depth={1} />
                  <span className="ssis-tree-tw" aria-hidden="true">
                    <Icon name={connExpanded ? 'chevron-down' : 'chevron-right'} />
                  </span>
                  <span className="ssis-tree-ico is-folder" aria-hidden="true">
                    <Icon name={connExpanded ? 'folder-opened' : 'folder'} />
                  </span>
                  <span className="ssis-tree-lbl">Connection Managers</span>
                  <span className="ssis-tree-meta">{filteredConns.length}</span>
                </div>
                {connExpanded && filteredConns.map(conn => {
                  const key = `conn:${project.id}:${conn.id}`
                  return <div
                    key={key}
                    className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                    role="treeitem"
                    tabIndex={tabIndexFor(key)}
                    data-ssis-node-key={key}
                    aria-selected={selectedNodeKey === key}
                    data-ssis-node-kind="connection"
                    data-ssis-project-id={project.id}
                    data-ssis-connection-id={conn.id}
                    title={`${conn.name} (${conn.creationName})`}
                    onClick={() => onSelectNode(key)}
                  >
                    <TreeIndent depth={2} />
                    <span className="ssis-tree-tw" aria-hidden="true" />
                    <span className="ssis-tree-ico" aria-hidden="true"><Icon name="plug" /></span>
                    <span className="ssis-tree-lbl">{conn.name}</span>
                    {conn.hasSensitive && <span className="ssis-tree-tag" title="Contains sensitive credentials"><Icon name="lock" /></span>}
                  </div>
                })}
              </>}

              {(!query || filteredPackages.length > 0) && <>
                <div
                  className={`ssis-tree-row${selectedNodeKey === pkgFolderKey ? ' is-selected' : ''}`}
                  role="treeitem"
                  tabIndex={tabIndexFor(pkgFolderKey)}
                  data-ssis-node-key={pkgFolderKey}
                  aria-expanded={pkgExpanded}
                  aria-selected={selectedNodeKey === pkgFolderKey}
                  data-ssis-node-kind="folder"
                  data-ssis-folder-kind="packages"
                  data-ssis-project-id={project.id}
                  onClick={() => { onSelectNode(pkgFolderKey); toggleNode(pkgFolderKey) }}
                >
                  <TreeIndent depth={1} />
                  <span className="ssis-tree-tw" aria-hidden="true">
                    <Icon name={pkgExpanded ? 'chevron-down' : 'chevron-right'} />
                  </span>
                  <span className="ssis-tree-ico is-folder" aria-hidden="true">
                    <Icon name={pkgExpanded ? 'folder-opened' : 'folder'} />
                  </span>
                  <span className="ssis-tree-lbl">SSIS Packages</span>
                  <span className="ssis-tree-meta">{filteredPackages.length}</span>
                </div>
                {pkgExpanded && filteredPackages.map(pkg => {
                  const key = `pkg:${project.id}:${pkg.id}`
                  return <div
                    key={key}
                    className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                    role="treeitem"
                    tabIndex={tabIndexFor(key)}
                    data-ssis-node-key={key}
                    aria-selected={selectedNodeKey === key}
                    data-ssis-node-kind="package"
                    data-ssis-project-id={project.id}
                    data-ssis-package-id={pkg.id}
                    data-ssis-package-entry-point={pkg.entryPoint ? 'true' : 'false'}
                    data-ssis-relative-path={pkg.relativePath}
                    title={`${pkg.relativePath} (${pkg.executableCount} executables)`}
                    onClick={() => onSelectNode(key)}
                    onDoubleClick={() => onOpenPackage?.({ id: pkg.id, name: pkg.name, projectId: project.id })}
                  >
                    <TreeIndent depth={2} />
                    <span className="ssis-tree-tw" aria-hidden="true" />
                    <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-package" /></span>
                    <span className="ssis-tree-lbl">{pkg.name}</span>
                    {pkg.entryPoint && <span className="ssis-tree-tag">Entry</span>}
                    {pkg.hasLayoutSidecar && <span className="ssis-tree-tag">.varia</span>}
                  </div>
                })}
              </>}

              {filteredScripts.length > 0 && <>
                <div
                  className={`ssis-tree-row${selectedNodeKey === scriptFolderKey ? ' is-selected' : ''}`}
                  role="treeitem"
                  tabIndex={tabIndexFor(scriptFolderKey)}
                  data-ssis-node-key={scriptFolderKey}
                  aria-expanded={scriptExpanded}
                  aria-selected={selectedNodeKey === scriptFolderKey}
                  data-ssis-node-kind="folder"
                  data-ssis-folder-kind="scripts"
                  data-ssis-project-id={project.id}
                  onClick={() => { onSelectNode(scriptFolderKey); toggleNode(scriptFolderKey) }}
                >
                  <TreeIndent depth={1} />
                  <span className="ssis-tree-tw" aria-hidden="true">
                    <Icon name={scriptExpanded ? 'chevron-down' : 'chevron-right'} />
                  </span>
                  <span className="ssis-tree-ico is-folder" aria-hidden="true">
                    <Icon name={scriptExpanded ? 'folder-opened' : 'folder'} />
                  </span>
                  <span className="ssis-tree-lbl">Externalized Scripts</span>
                  <span className="ssis-tree-meta">{filteredScripts.length}</span>
                </div>
                {scriptExpanded && filteredScripts.map(script => {
                  const key = `script:${project.id}:${script.id}`
                  return <div
                    key={key}
                    className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                    role="treeitem"
                    tabIndex={tabIndexFor(key)}
                    data-ssis-node-key={key}
                    aria-selected={selectedNodeKey === key}
                    data-ssis-node-kind="script"
                    data-ssis-project-id={project.id}
                    data-ssis-relative-path={script.relativePath}
                    title={`${script.relativePath} (${script.packageName} · ${script.taskName})`}
                    onClick={() => onSelectNode(key)}
                    onDoubleClick={() => onOpenScript?.(project.id, script)}
                  >
                    <TreeIndent depth={2} />
                    <span className="ssis-tree-tw" aria-hidden="true" />
                    <span className="ssis-tree-ico" aria-hidden="true"><Icon name={script.isLinked || isLinkedScriptPath(script.relativePath) ? 'link' : 'ssis-script'} /></span>
                    <span className="ssis-tree-lbl">{script.name}</span>
                    {(script.isLinked || isLinkedScriptPath(script.relativePath)) && <span className="ssis-tree-tag is-linked-tag" title="Linked shared script">Linked</span>}
                    {onOpenScript && <button
                      type="button"
                      className="ssis-inline-pill is-hover-only"
                      onClick={ev => { ev.stopPropagation(); onOpenScript(project.id, script) }}
                    >
                      <span>Edit</span>
                    </button>}
                  </div>
                })}
              </>}

              {filteredLayouts.length > 0 && <>
                <div
                  className={`ssis-tree-row${selectedNodeKey === layoutFolderKey ? ' is-selected' : ''}`}
                  role="treeitem"
                  tabIndex={tabIndexFor(layoutFolderKey)}
                  data-ssis-node-key={layoutFolderKey}
                  aria-expanded={layoutExpanded}
                  aria-selected={selectedNodeKey === layoutFolderKey}
                  data-ssis-node-kind="folder"
                  data-ssis-folder-kind="layouts"
                  data-ssis-project-id={project.id}
                  onClick={() => { onSelectNode(layoutFolderKey); toggleNode(layoutFolderKey) }}
                >
                  <TreeIndent depth={1} />
                  <span className="ssis-tree-tw" aria-hidden="true">
                    <Icon name={layoutExpanded ? 'chevron-down' : 'chevron-right'} />
                  </span>
                  <span className="ssis-tree-ico is-folder" aria-hidden="true">
                    <Icon name={layoutExpanded ? 'folder-opened' : 'folder'} />
                  </span>
                  <span className="ssis-tree-lbl">.varia/</span>
                  <span className="ssis-tree-meta">{filteredLayouts.length}</span>
                </div>
                {layoutExpanded && filteredLayouts.map(layout => {
                  const key = `layout:${project.id}:${layout.id}`
                  return <div
                    key={key}
                    className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
                    role="treeitem"
                    tabIndex={tabIndexFor(key)}
                    data-ssis-node-key={key}
                    aria-selected={selectedNodeKey === key}
                    data-ssis-node-kind="sidecar"
                    data-ssis-project-id={project.id}
                    data-ssis-relative-path={layout.relativePath}
                    title={layout.relativePath}
                    onClick={() => onSelectNode(key)}
                  >
                    <TreeIndent depth={2} />
                    <span className="ssis-tree-tw" aria-hidden="true" />
                    <span className="ssis-tree-ico" aria-hidden="true"><Icon name="json" /></span>
                    <span className="ssis-tree-lbl">{layout.name}</span>
                  </div>
                })}
              </>}
            </>}
          </div>
        })}
          </>
        })()}
      </div>
    </> : <div className="ssis-explorer-body">
      {restoringWorkspaceName ? <div className="ssis-empty-card ssis-restoring-card" role="status" aria-live="polite" data-ssis-restoring="true">
        <div className="ssis-restoring-row">
          <Icon name="loading" />
          <strong className="ssis-empty-card-title">Restoring {restoringWorkspaceName}…</strong>
        </div>
        <p className="ssis-empty-card-desc">
          Loading SSIS project metadata in the background. You can switch workspaces or open another solution anytime.
        </p>
      </div> : <div className="ssis-empty-card">
        <strong className="ssis-empty-card-title">No solution or project open</strong>
        <p className="ssis-empty-card-desc">
          Open an existing <code>.sln</code> / <code>.dtproj</code>, create a new SSIS project, or pull a deployed project directly from <code>SSISDB</code>.
        </p>
        <button type="button" className="ui-button primary ssis-empty-action" disabled={busy} onClick={onOpenSolution}>
          <Icon name="folder-opened" />
          <span>Open Solution / Project…</span>
        </button>
        <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" disabled={busy} onClick={onNewProject}>
          <Icon name="add" />
          <span>New SSIS Project…</span>
        </button>
        <button type="button" className="ui-button ssis-empty-action" data-control-variant="secondary" disabled={busy} onClick={onImportSsisdb}>
          <Icon name="ssis-import" />
          <span>Import from SSISDB…</span>
        </button>
      </div>}
      <div className="ssis-explorer-section">Recent</div>
      {recent.length === 0
        ? <div className="ssis-explorer-recent-empty">No recent solutions or projects.</div>
        : <div className="ssis-explorer-recent-list">
          {recent.map(entry => <button
            key={entry.id}
            type="button"
            className="ssis-explorer-recent-item"
            title={entry.displayPath}
            disabled={busy}
            onClick={() => onOpenRecent(entry.id)}
          >
            <Icon name={recentIcon(entry.kind)} />
            <span className="ssis-explorer-recent-name">{entry.name}</span>
            {entry.pinned && <Icon name="pinned" />}
          </button>)}
        </div>}
    </div>}

    <div className="ssis-pane-footer">
      <span>{footer.label}</span>
      <span className="ssis-pane-footer-meta">{footer.meta}</span>
    </div>
  </aside>
}
