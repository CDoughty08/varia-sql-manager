import { useSyncExternalStore } from 'react'
import type {
  SsisConnectionSummary,
  SsisLayoutNode,
  SsisPackageNode,
  SsisProjectSummary,
  SsisScriptNode
} from '../../../../shared/ssis-studio/contracts'
import { ssisRunStatusLabels } from '../../../../shared/ssis-studio/execution'
import type { IconId } from '../../../../shared/icons'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import { useRowMenuTarget } from './row-menu-target'
import { activePackageRun } from './solution-tree-model'

export { SharedScriptsSection, BlueprintsSection } from './SolutionLibraryRows'

export function formatSqlShort(version: string): string {
  if (version === 'SQLServer2019') return 'SQL 2019'
  if (version === 'SQLServer2022') return 'SQL 2022'
  if (version === 'SQLServer2025') return 'SQL 2025'
  return version
}

export function projectIcon(project: SsisProjectSummary): IconId {
  if (project.state === 'locked') return 'lock'
  if (project.state === 'unloaded') return 'circle-slash'
  if (project.state === 'error') return 'warning'
  return 'ssis-project'
}

export function isLinkedScriptPath(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, '/').toLowerCase()
  return norm.startsWith('shared-scripts/') || norm.startsWith('scripts/_shared/')
}

export function projectParamsRelativePath(projectRelativePath: string): string {
  const normalized = projectRelativePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? `${normalized.slice(0, idx)}/Project.params` : 'Project.params'
}

export interface FilteredProjectEntry {
  readonly project: SsisProjectSummary
  readonly filteredPackages: readonly SsisPackageNode[]
  readonly filteredConns: readonly SsisConnectionSummary[]
  readonly filteredScripts: readonly SsisScriptNode[]
  readonly filteredLayouts: readonly SsisLayoutNode[]
  readonly paramsMatches: boolean
}

/**
 * Every row ends in `.ssis-tree-badges`. Actions shown only on hover, focus or selection go into its `.ssis-tree-acts`,
 * which lies over the end of the name beside the badges, so it costs no width at rest and moves no badge.
 */
export function TreeIndent({ depth }: { readonly depth: number }) {
  if (depth <= 0) return null
  return <span className="ssis-tree-indent" style={{ width: `${depth * 16}px` }} aria-hidden="true" />
}

/** Marks a row whose item has an unsaved change in Properties, or one under which the tree hides such an item. */
export function UnsavedDot({ inside = false }: { readonly inside?: boolean }) {
  const label = inside ? 'Contains unsaved changes' : 'Unsaved changes'
  return <span className="dirty-dot" role="img" aria-label={label} title={label} />
}

function ProjectFolderRow({
  folderKey,
  folderKind,
  rootId,
  projectId,
  baseDepth = 0,
  label,
  count,
  expanded,
  hidesChanges = false,
  selectedNodeKey,
  tabIndexFor,
  onSelectNode,
  onToggleNode
}: {
  readonly folderKey: string
  readonly folderKind: 'connections' | 'packages' | 'scripts' | 'layouts'
  readonly rootId?: string
  readonly projectId: string
  readonly baseDepth?: number
  readonly label: string
  readonly count: number
  readonly expanded: boolean
  readonly hidesChanges?: boolean
  readonly selectedNodeKey: string | null
  readonly tabIndexFor: (key: string) => number
  readonly onSelectNode: (key: string) => void
  readonly onToggleNode: (key: string) => void
}) {
  const rowMenuRef = useRowMenuTarget()
  return <div
    className={`ssis-tree-row${selectedNodeKey === folderKey ? ' is-selected' : ''}`}
    ref={rowMenuRef}
    role="treeitem"
    tabIndex={tabIndexFor(folderKey)}
    data-ssis-node-key={folderKey}
    {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
    aria-expanded={expanded}
    aria-selected={selectedNodeKey === folderKey}
    data-ssis-node-kind="folder"
    data-ssis-folder-kind={folderKind}
    data-ssis-project-id={projectId}
    onClick={() => { onSelectNode(folderKey); onToggleNode(folderKey) }}
  >
    <TreeIndent depth={baseDepth + 1} />
    <span className="ssis-tree-tw" aria-hidden="true">
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
    </span>
    <span className="ssis-tree-ico is-folder" aria-hidden="true">
      <Icon name={expanded ? 'folder-opened' : 'folder'} />
    </span>
    <span className="ssis-tree-lbl">{label}</span>
    {hidesChanges && <UnsavedDot inside />}
    <span className="ssis-tree-meta">{count}</span>
  </div>
}

const noopSubscribe = () => () => {}

/** Use the empty expander slot. Log and timeline updates need not redraw the tree. */
function PackageRunMark({ packageId }: { readonly packageId: string }) {
  const studio = useOptionalWorkbench()?.ssisStudio
  const read = () => activePackageRun(studio?.getSnapshot?.().executionsByPackage?.[packageId])?.status
  const status = useSyncExternalStore(studio?.subscribe ?? noopSubscribe, read, read)
  if (!status) return <span className="ssis-tree-tw" aria-hidden="true" />
  const label = ssisRunStatusLabels[status]
  return <span className="ssis-tree-tw is-active-run" title={label}>
    <Icon name={status === 'paused' ? 'debug-pause' : 'loading'} spin={status !== 'paused'} label={label} />
  </span>
}

export function StandalonePackageRow({
  pkg,
  rootId,
  baseDepth = 0,
  selectedNodeKey,
  dirty = false,
  tabIndexFor,
  onSelectNode,
  onOpenPackage
}: {
  readonly pkg: SsisPackageNode
  readonly rootId?: string
  readonly baseDepth?: number
  readonly selectedNodeKey: string | null
  readonly dirty?: boolean
  readonly tabIndexFor: (key: string) => number
  readonly onSelectNode: (key: string) => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
}) {
  const rowMenuRef = useRowMenuTarget()
  const key = `pkg:${pkg.id}`
  return <div
    className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
    ref={rowMenuRef}
    role="treeitem"
    tabIndex={tabIndexFor(key)}
    data-ssis-node-key={key}
    {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
    {...(dirty ? { 'data-ssis-dirty': 'true' } : {})}
    aria-selected={selectedNodeKey === key}
    data-ssis-node-kind="package"
    data-ssis-package-id={pkg.id}
    data-ssis-relative-path={pkg.relativePath}
    title={`${pkg.relativePath}${pkg.hasLayoutSidecar ? '\nIts layout is saved in .varia' : ''}${dirty ? '\nUnsaved changes in Properties' : ''}`}
    onClick={() => onSelectNode(key)}
    onDoubleClick={() => onOpenPackage?.({ id: pkg.id, name: pkg.name })}
  >
    <TreeIndent depth={baseDepth} />
    <PackageRunMark packageId={pkg.id} />
    <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-package" /></span>
    <span className="ssis-tree-lbl">{pkg.name}</span>
    {dirty && <UnsavedDot />}
    {pkg.hasLayoutSidecar && <span className="ssis-tree-tag is-layout">.varia</span>}
  </div>
}

export function ProjectTreeGroup({
  entry,
  rootId,
  baseDepth = 0,
  query,
  expanded,
  selectedNodeKey,
  dirtyDraftKeys,
  hidingChanges,
  busy,
  tabIndexFor,
  onSelectNode,
  onToggleNode,
  onLoadProject,
  onUnloadProject,
  onUnlockProject,
  onTrustWorkspace,
  onOpenNode,
  onOpenPackage,
  onOpenScript
}: {
  readonly entry: FilteredProjectEntry
  readonly rootId?: string
  readonly baseDepth?: number
  readonly query: string
  readonly expanded: Readonly<Record<string, boolean>>
  readonly selectedNodeKey: string | null
  readonly dirtyDraftKeys?: ReadonlySet<string>
  /** Rows under which the tree hides an unsaved change. */
  readonly hidingChanges?: ReadonlySet<string>
  readonly busy: boolean
  readonly tabIndexFor: (key: string) => number
  readonly onSelectNode: (key: string) => void
  readonly onToggleNode: (key: string) => void
  readonly onLoadProject: (projectId: string) => void
  readonly onUnloadProject: (projectId: string) => void
  readonly onUnlockProject: (projectId: string) => void
  readonly onTrustWorkspace: (target?: string | { readonly projectId?: string; readonly solutionId?: string }) => void
  readonly onOpenNode?: (key: string) => void
  readonly onOpenPackage?: (pkg: { readonly id: string; readonly name: string; readonly projectId?: string }) => void
  readonly onOpenScript?: (projectId: string, script: SsisScriptNode) => void
}) {
  const rowMenuRef = useRowMenuTarget()
  const { project, filteredPackages, filteredConns, filteredScripts, filteredLayouts, paramsMatches } = entry
  const projKey = `project:${project.id}`
  const isProjectDirty = Boolean(dirtyDraftKeys?.has(projKey))
  const hidesChanges = Boolean(hidingChanges?.has(projKey))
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

  return <div className="ssis-tree-group" role="group">
    <div
      className={`ssis-tree-row ssis-project-row${project.startup ? ' is-startup' : ''}${isUnloaded ? ' is-unloaded' : ''}${isLocked ? ' is-locked' : ''}${project.state === 'error' ? ' is-error' : ''}${selectedNodeKey === projKey ? ' is-selected' : ''}`}
      ref={rowMenuRef}
      role="treeitem"
      tabIndex={tabIndexFor(projKey)}
      data-ssis-node-key={projKey}
      {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
      {...(isProjectDirty ? { 'data-ssis-dirty': 'true' } : {})}
      aria-expanded={isLoaded ? isExpanded : undefined}
      aria-selected={selectedNodeKey === projKey}
      data-ssis-node-kind="project"
      data-ssis-project-id={project.id}
      data-ssis-project-state={project.state}
      title={project.error || `${project.name} (${project.deploymentModel} · ${formatSqlShort(project.targetServerVersion)} · ${project.protectionLevel})${isProjectDirty ? '\nUnsaved changes in Properties' : ''}${hidesChanges ? '\nContains unsaved changes' : ''}`}
      onClick={() => {
        onSelectNode(projKey)
        if (isLoaded) onToggleNode(projKey)
      }}
    >
      <TreeIndent depth={baseDepth} />
      <span className="ssis-tree-tw" aria-hidden="true">
        {isLoaded ? <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} /> : null}
      </span>
      <span className={`ssis-tree-ico state-${project.state}`} aria-hidden="true">
        <Icon name={projectIcon(project)} />
      </span>
      <span className="ssis-tree-lbl">{project.name}</span>

      <span className="ssis-tree-badges">
        {(isProjectDirty || hidesChanges) && <UnsavedDot inside={!isProjectDirty} />}
        {(isLoaded || isLocked) && <span className="ssis-tree-acts">
          <button
            type="button"
            className="ui-button icon-button"
            title="Unload Project"
            aria-label={`Unload ${project.name}`}
            disabled={busy}
            onClick={event => { event.stopPropagation(); onUnloadProject(project.id) }}
          >
            <Icon name="circle-slash" />
          </button>
        </span>}
        {project.startup && !isUnloaded && <span className="ssis-tree-pill is-startup" title="Startup Project">Startup</span>}
        {project.vaultUnlocked && isLoaded && <span className="ssis-tree-pill is-vault" role="img" aria-label="Vault" title="Unlocked via Varia encrypted credential storage (OS credential store)">
          <Icon name="key" />
          <span>Vault</span>
        </span>}
        {project.isExternal && !project.trusted && <button
          type="button"
          className="ssis-inline-pill is-warn"
          title="External project outside solution folder (Untrusted) — click to trust"
          aria-label={`Trust ${project.name}`}
          disabled={busy}
          onClick={event => { event.stopPropagation(); onTrustWorkspace(project.id) }}
        >
          <Icon name="warning" />
          <span>Trust</span>
        </button>}
        {isLocked && <button
          type="button"
          className="ssis-inline-pill is-neutral"
          title="Unlock Project…"
          aria-label={`Unlock ${project.name}`}
          disabled={busy}
          onClick={event => { event.stopPropagation(); onUnlockProject(project.id) }}
        >
          <Icon name="unlock" />
        </button>}
        {isUnloaded && <button
          type="button"
          className="ssis-inline-pill is-neutral"
          disabled={busy}
          onClick={event => { event.stopPropagation(); onLoadProject(project.id) }}
        >
          <span>Load</span>
        </button>}
      </span>
    </div>

    {isExpanded && <>
      {paramsMatches && <div
        className={`ssis-tree-row${selectedNodeKey === `params:${project.id}` ? ' is-selected' : ''}`}
        ref={rowMenuRef}
        role="treeitem"
        tabIndex={tabIndexFor(`params:${project.id}`)}
        data-ssis-node-key={`params:${project.id}`}
        {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
        aria-selected={selectedNodeKey === `params:${project.id}`}
        data-ssis-node-kind="param"
        data-ssis-project-id={project.id}
        data-ssis-relative-path={projectParamsRelativePath(project.relativePath)}
        onClick={() => onSelectNode(`params:${project.id}`)}
        onDoubleClick={() => onOpenNode?.(`params:${project.id}`)}
      >
        <TreeIndent depth={baseDepth + 1} />
        <span className="ssis-tree-tw" aria-hidden="true" />
        <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-parameters" /></span>
        <span className="ssis-tree-lbl">Project.params</span>
        <span className="ssis-tree-meta">
          {project.projectParamCount}
          {project.sensitiveParamCount > 0 ? ` (${project.sensitiveParamCount} secret)` : ''}
        </span>
      </div>}

      {(!query || filteredConns.length > 0) && <>
        <ProjectFolderRow
          folderKey={connFolderKey}
          folderKind="connections"
          rootId={rootId}
          projectId={project.id}
          baseDepth={baseDepth}
          label="Connection Managers"
          count={filteredConns.length}
          expanded={connExpanded}
          hidesChanges={hidingChanges?.has(connFolderKey)}
          selectedNodeKey={selectedNodeKey}
          tabIndexFor={tabIndexFor}
          onSelectNode={onSelectNode}
          onToggleNode={onToggleNode}
        />
        {connExpanded && filteredConns.map(conn => {
          const key = `conn:${project.id}:${conn.id}`
          const isConnDirty = Boolean(dirtyDraftKeys?.has(key))
          return <div
            key={key}
            className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
            ref={rowMenuRef}
            role="treeitem"
            tabIndex={tabIndexFor(key)}
            data-ssis-node-key={key}
            {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
            {...(isConnDirty ? { 'data-ssis-dirty': 'true' } : {})}
            aria-selected={selectedNodeKey === key}
            data-ssis-node-kind="connection"
            data-ssis-project-id={project.id}
            data-ssis-connection-id={conn.id}
            title={`${conn.name} (${conn.creationName})${isConnDirty ? '\nUnsaved changes in Properties' : ''}`}
            onClick={() => onSelectNode(key)}
            onDoubleClick={() => onOpenNode?.(key)}
          >
            <TreeIndent depth={baseDepth + 2} />
            <span className="ssis-tree-tw" aria-hidden="true" />
            <span className="ssis-tree-ico" aria-hidden="true"><Icon name="plug" /></span>
            <span className="ssis-tree-lbl">{conn.name}</span>
            {isConnDirty && <UnsavedDot />}
            {conn.hasSensitive && <span className="ssis-tree-tag" title="Contains sensitive credentials"><Icon name="lock" /></span>}
          </div>
        })}
      </>}

      {(!query || filteredPackages.length > 0) && <>
        <ProjectFolderRow
          folderKey={pkgFolderKey}
          folderKind="packages"
          rootId={rootId}
          projectId={project.id}
          baseDepth={baseDepth}
          label="SSIS Packages"
          count={filteredPackages.length}
          expanded={pkgExpanded}
          hidesChanges={hidingChanges?.has(pkgFolderKey)}
          selectedNodeKey={selectedNodeKey}
          tabIndexFor={tabIndexFor}
          onSelectNode={onSelectNode}
          onToggleNode={onToggleNode}
        />
        {pkgExpanded && filteredPackages.map(pkg => {
          const key = `pkg:${project.id}:${pkg.id}`
          const isPkgDirty = Boolean(dirtyDraftKeys?.has(`package:${pkg.id}`))
          return <div
            key={key}
            className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
            ref={rowMenuRef}
            role="treeitem"
            tabIndex={tabIndexFor(key)}
            data-ssis-node-key={key}
            {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
            {...(isPkgDirty ? { 'data-ssis-dirty': 'true' } : {})}
            aria-selected={selectedNodeKey === key}
            data-ssis-node-kind="package"
            data-ssis-project-id={project.id}
            data-ssis-package-id={pkg.id}
            data-ssis-package-entry-point={pkg.entryPoint ? 'true' : 'false'}
            data-ssis-relative-path={pkg.relativePath}
            title={`${pkg.relativePath} (${pkg.executableCount} executables)${pkg.hasLayoutSidecar ? '\nIts layout is saved in .varia' : ''}${isPkgDirty ? '\nUnsaved changes in Properties' : ''}`}
            onClick={() => onSelectNode(key)}
            onDoubleClick={() => onOpenPackage?.({ id: pkg.id, name: pkg.name, projectId: project.id })}
          >
            <TreeIndent depth={baseDepth + 2} />
            <PackageRunMark packageId={pkg.id} />
            <span className="ssis-tree-ico" aria-hidden="true"><Icon name="ssis-package" /></span>
            <span className="ssis-tree-lbl">{pkg.name}</span>
            {isPkgDirty && <UnsavedDot />}
            {pkg.entryPoint && <span className="ssis-tree-tag">Entry</span>}
            {pkg.hasLayoutSidecar && <span className="ssis-tree-tag is-layout">.varia</span>}
          </div>
        })}
      </>}

      {filteredScripts.length > 0 && <>
        <ProjectFolderRow
          folderKey={scriptFolderKey}
          folderKind="scripts"
          rootId={rootId}
          projectId={project.id}
          baseDepth={baseDepth}
          label="Externalized Scripts"
          count={filteredScripts.length}
          expanded={scriptExpanded}
          selectedNodeKey={selectedNodeKey}
          tabIndexFor={tabIndexFor}
          onSelectNode={onSelectNode}
          onToggleNode={onToggleNode}
        />
        {scriptExpanded && filteredScripts.map(script => {
          const key = `script:${project.id}:${script.id}`
          const linked = script.isLinked || isLinkedScriptPath(script.relativePath)
          return <div
            key={key}
            className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
            ref={rowMenuRef}
            role="treeitem"
            tabIndex={tabIndexFor(key)}
            data-ssis-node-key={key}
            {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
            aria-selected={selectedNodeKey === key}
            data-ssis-node-kind="script"
            data-ssis-project-id={project.id}
            data-ssis-relative-path={script.relativePath}
            title={`${script.relativePath} (${script.packageName} · ${script.taskName})`}
            onClick={() => onSelectNode(key)}
            onDoubleClick={() => onOpenScript?.(project.id, script)}
          >
            <TreeIndent depth={baseDepth + 2} />
            <span className="ssis-tree-tw" aria-hidden="true" />
            <span className="ssis-tree-ico" aria-hidden="true"><Icon name={linked ? 'link' : 'ssis-script'} /></span>
            <span className="ssis-tree-lbl">{script.name}</span>
            <span className="ssis-tree-badges">
              {onOpenScript && <span className="ssis-tree-acts">
                <button
                  type="button"
                  className="ui-button icon-button"
                  title="Edit Script"
                  aria-label={`Edit ${script.name}`}
                  onClick={ev => { ev.stopPropagation(); onOpenScript(project.id, script) }}
                >
                  <Icon name="edit" />
                </button>
              </span>}
              {linked && <span className="ssis-tree-tag is-linked-tag" title="Linked shared script">Linked</span>}
            </span>
          </div>
        })}
      </>}

      {filteredLayouts.length > 0 && <>
        <ProjectFolderRow
          folderKey={layoutFolderKey}
          folderKind="layouts"
          rootId={rootId}
          projectId={project.id}
          baseDepth={baseDepth}
          label=".varia/"
          count={filteredLayouts.length}
          expanded={layoutExpanded}
          selectedNodeKey={selectedNodeKey}
          tabIndexFor={tabIndexFor}
          onSelectNode={onSelectNode}
          onToggleNode={onToggleNode}
        />
        {layoutExpanded && filteredLayouts.map(layout => {
          const key = `layout:${project.id}:${layout.id}`
          return <div
            key={key}
            className={`ssis-tree-row${selectedNodeKey === key ? ' is-selected' : ''}`}
            ref={rowMenuRef}
            role="treeitem"
            tabIndex={tabIndexFor(key)}
            data-ssis-node-key={key}
            {...(rootId ? { 'data-ssis-root-id': rootId } : {})}
            aria-selected={selectedNodeKey === key}
            data-ssis-node-kind="sidecar"
            data-ssis-project-id={project.id}
            data-ssis-relative-path={layout.relativePath}
            title={layout.relativePath}
            onClick={() => onSelectNode(key)}
          >
            <TreeIndent depth={baseDepth + 2} />
            <span className="ssis-tree-tw" aria-hidden="true" />
            <span className="ssis-tree-ico" aria-hidden="true"><Icon name="json" /></span>
            <span className="ssis-tree-lbl">{layout.name}</span>
          </div>
        })}
      </>}
    </>}
  </div>
}
