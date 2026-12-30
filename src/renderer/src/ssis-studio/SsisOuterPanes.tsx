import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import type { SsisRecentView } from '../../../shared/ssis-studio/contracts'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import PaneMenuButton from '../PaneMenuButton'
import { activeWorkspacesFromSnapshot, allProjectsOf, solutionById } from './services/workspace-collection'
import SolutionExplorer from './SolutionExplorer'
import { SsisShellActionsContext } from './SsisDocumentPanels'
import SsisSearchDock from './SsisSearchDock'
import PaneKeyboard from './properties/PaneKeyboard'
import { usePanePackagePlace } from './properties/pane-package'
import VariablesDock from './VariablesDock'

export function SsisExplorerPane({ recent }: { readonly recent: readonly SsisRecentView[] }) {
  const shell = useContext(SsisShellActionsContext)!
  const { ssisStudio } = useWorkbench()
  const workspace = useServiceSelector(ssisStudio, s => s.workspace)
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const activeSolutionId = useServiceSelector(ssisStudio, s => s.activeSolutionId)
  const sharedScriptsBySolution = useServiceSelector(ssisStudio, s => s.sharedScriptsBySolution)
  const blueprintsBySolution = useServiceSelector(ssisStudio, s => s.blueprintsBySolution)
  const vault = useServiceSelector(ssisStudio, s => s.vault)
  const filter = useServiceSelector(ssisStudio, s => s.filter)
  const selectedNodeKey = useServiceSelector(ssisStudio, s => s.selectedNodeKey)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const restoringWorkspaceName = useServiceSelector(ssisStudio, s => s.restoringWorkspaceName)
  const handleFilterChange = useCallback((value: string) => ssisStudio.setFilter(value), [ssisStudio])
  const handleSelectNode = useCallback((key: string) => ssisStudio.selectNode(key), [ssisStudio])
  const handleOpenNode = useCallback((key: string) => ssisStudio.openNode(key), [ssisStudio])
  const handleCheckBlueprintUpdates = useCallback((f?: Parameters<typeof ssisStudio.openBlueprintUpdateModal>[0]) => ssisStudio.openBlueprintUpdateModal(f), [ssisStudio])
  return <SolutionExplorer
    workspace={workspace}
    workspaces={workspaces}
    activeSolutionId={activeSolutionId}
    sharedScriptsBySolution={sharedScriptsBySolution}
    blueprintsBySolution={blueprintsBySolution}
    recent={recent}
    vault={vault}
    filter={filter}
    selectedNodeKey={selectedNodeKey}
    busy={busy}
    restoringWorkspaceName={restoringWorkspaceName}
    onFilterChange={handleFilterChange}
    onSelectNode={handleSelectNode}
    onOpenNode={handleOpenNode}
    onOpenSolution={shell.openSolution}
    onNewProject={shell.newProject}
    onImportSsisdb={shell.importSsisdb}
    onOpenRecent={shell.openRecent}
    onCloseSolution={shell.closeSolution}
    onSetActiveSolution={shell.setActiveSolution}
    onOpenOverview={shell.openOverview}
    onEditAppearance={shell.editSolutionAppearance}
    onToggleFavorite={shell.toggleSolutionFavorite}
    onLoadProject={shell.loadProject}
    onUnloadProject={shell.unloadProject}
    onUnlockProject={shell.openUnlockModal}
    onTrustWorkspace={shell.trustWorkspace}
    onManageVault={shell.manageVault}
    onOpenPackage={shell.openPackage}
    onOpenScript={shell.openScript}
    onDeploy={shell.openDeployModal}
    onCompareGitDiff={shell.openSemanticDiff}
    onCheckBlueprintUpdates={handleCheckBlueprintUpdates}
  />
}

/** A tab above the pane has its Close already. */
function useOuterTab(pane: 'variables' | 'search'): boolean {
  const { ssisPanes } = useWorkbench()
  return useServiceSelector(ssisPanes, () => ssisPanes.hasOuterTab?.(pane) ?? false)
}

export function SsisVariablesPane({
  mounted,
  onRequestClose
}: {
  readonly mounted: boolean
  readonly onRequestClose: () => void
}) {
  const { ssisStudio, ssisDocuments, ssisPanes } = useWorkbench()
  const { variables } = ssisDocuments
  const target = useSyncExternalStore(useCallback(listener => variables.subscribeTarget(listener), [variables]), () => variables.boundTarget)
  const activePackageName = useServiceSelector(ssisDocuments, () => {
    const doc = ssisDocuments.active
    return doc?.kind === 'package' && doc.packageId && doc.packageId !== target?.packageId ? doc.name : undefined
  })
  const visible = useServiceSelector(ssisPanes, panes => panes.variables)
  const hasOuterTab = useOuterTab('variables')
  const packageInFront = usePanePackagePlace('variables', target?.packageId) === 'front'
  const loadVariables = useCallback((projId: string | undefined, pkgId: string) => ssisStudio.getPackageVariables(projId, pkgId), [ssisStudio])
  const saveVariables = useCallback((input: Parameters<typeof ssisStudio.savePackageVariables>[0]) => ssisStudio.savePackageVariables(input), [ssisStudio])
  const evaluateExpression = useCallback((input: Parameters<typeof ssisStudio.evaluateExpression>[0]) => ssisStudio.evaluateExpression(input), [ssisStudio])
  const confirmDirtyReload = useCallback(() => (target ? ssisStudio.confirmDirtyDocument(`ssis-vars:${target.packageId}`) : Promise.resolve(true)), [ssisStudio, target])

  if (!mounted) return null
  if (!target) {
    return <><PaneKeyboard pane="variables" /><section className="ssis-variables-dock" aria-label="Package Variables" tabIndex={-1} data-pane-focus>
      <div className="ssis-dock-bar" role="toolbar" aria-label="Package Variables toolbar">
        <div className="ssis-dock-title-group">
          <Icon name="ssis-expression" />
          <strong className="ssis-dock-title">Package Variables</strong>
        </div>
        <div className="ssis-toolbar-grow" />
        {!hasOuterTab && <button type="button" className="ui-button icon-button" title="Close Variables dock" aria-label="Close Variables" onClick={onRequestClose}>
          <Icon name="close" />
        </button>}
        <PaneMenuButton workspace="ssis" pane="variables" />
      </div>
      <EmptyState className="ssis-variables-empty" icon="ssis-expression" title="No package selected" detail="Open an SSIS package to view and edit its variables." />
    </section></>
  }
  return <><PaneKeyboard pane="variables" /><VariablesDock
    key={target.packageId}
    projectId={target.projectId}
    packageId={target.packageId}
    packageName={target.packageName}
    activePackageName={activePackageName}
    packageInFront={packageInFront}
    visible={visible}
    sessionStore={ssisDocuments.variables}
    loadVariables={loadVariables}
    saveVariables={saveVariables}
    evaluateExpression={evaluateExpression}
    onConfirmDirtyReload={confirmDirtyReload}
    onClose={hasOuterTab ? undefined : onRequestClose}
  /></>
}

export function SsisSearchPane({ onRequestClose }: { readonly onRequestClose: () => void }) {
  const { ssisStudio } = useWorkbench()
  const hasOuterTab = useOuterTab('search')
  const searchMode = useServiceSelector(ssisStudio, s => s.searchMode)
  const searchQuery = useServiceSelector(ssisStudio, s => s.searchQuery)
  const searchCategories = useServiceSelector(ssisStudio, s => s.searchCategories)
  const searchSolutionId = useServiceSelector(ssisStudio, s => s.searchSolutionId)
  const searchProjectId = useServiceSelector(ssisStudio, s => s.searchProjectId)
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const projects = useMemo(() => {
    if (searchSolutionId) return solutionById(workspaces, searchSolutionId)?.projects ?? []
    return allProjectsOf(workspaces)
  }, [workspaces, searchSolutionId])
  const searchCaseSensitive = useServiceSelector(ssisStudio, s => s.searchCaseSensitive)
  const searchWholeWord = useServiceSelector(ssisStudio, s => s.searchWholeWord)
  const searchUseRegex = useServiceSelector(ssisStudio, s => s.searchUseRegex)
  const searchSymbolKind = useServiceSelector(ssisStudio, s => s.searchSymbolKind)
  const searchLoading = useServiceSelector(ssisStudio, s => s.searchLoading)
  const searchError = useServiceSelector(ssisStudio, s => s.searchError)
  const searchResult = useServiceSelector(ssisStudio, s => s.searchResult)
  const searchUnloadedProjects = useServiceSelector(ssisStudio, s => s.searchUnloadedProjects)
  const busy = useServiceSelector(ssisStudio, s => s.busy)
  const searchExecutedQuery = useServiceSelector(ssisStudio, s => s.searchExecutedQuery)
  const searchExecutedMode = useServiceSelector(ssisStudio, s => s.searchExecutedMode)
  const searchFocusToken = useServiceSelector(ssisStudio, s => s.searchFocusToken)
  return <SsisSearchDock
    mode={searchMode}
    query={searchQuery}
    categories={searchCategories}
    solutionId={searchSolutionId}
    workspaces={workspaces}
    projectId={searchProjectId}
    projects={projects}
    caseSensitive={searchCaseSensitive}
    wholeWord={searchWholeWord}
    useRegex={searchUseRegex}
    symbolKind={searchSymbolKind}
    loading={searchLoading}
    error={searchError}
    result={searchResult}
    unloadedProjects={searchUnloadedProjects}
    executedQuery={searchExecutedQuery}
    executedMode={searchExecutedMode}
    focusToken={searchFocusToken}
    onOptionsChange={patch => ssisStudio.setSearchOptions(patch)}
    onRunSearch={options => { void ssisStudio.runSolutionSearch(options) }}
    busy={busy}
    onLoadSkippedProjects={() => { void ssisStudio.loadSkippedProjects() }}
    onNavigate={match => ssisStudio.navigateToSearchTarget(match.target, match)}
    onFindReferencesForSymbol={(symbol, kind) => { void ssisStudio.runFindAllReferences(symbol, kind) }}
    onClose={hasOuterTab ? undefined : onRequestClose}
  />
}
