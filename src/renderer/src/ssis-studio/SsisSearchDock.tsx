import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ssisSearchCategories,
  ssisSearchLimits,
  ssisSymbolKinds,
  type SsisReferenceKind,
  type SsisSearchCategory,
  type SsisSolutionSearchMatch,
  type SsisSolutionSearchResult,
  type SsisSymbolKind
} from '../../../shared/ssis-studio/search'
import type { SsisProjectSummary, SsisWorkspaceSnapshot } from '../../../shared/ssis-studio/contracts'
import type { IconId } from '../../../shared/icons'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import PaneMenuButton from '../PaneMenuButton'
import type { SsisSkippedProject } from './services/types'
import { solutionDisplayName } from './services/workspace-collection'

export interface SsisSearchDockProps {
  readonly mode: 'search' | 'references'
  readonly query: string
  readonly categories: readonly SsisSearchCategory[]
  readonly solutionId?: string | null
  readonly workspaces?: readonly SsisWorkspaceSnapshot[]
  readonly projectId: string | null
  readonly projects: readonly SsisProjectSummary[]
  readonly caseSensitive: boolean
  readonly wholeWord: boolean
  readonly useRegex: boolean
  readonly symbolKind: SsisSymbolKind
  readonly loading: boolean
  readonly error: string
  readonly result: SsisSolutionSearchResult | null
  /** Projects in the search's scope that were unloaded when it started. */
  readonly unloadedProjects?: readonly SsisSkippedProject[]
  readonly executedQuery?: string
  readonly executedMode?: 'search' | 'references'
  readonly focusToken: number
  readonly onOptionsChange: (patch: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly categories?: readonly SsisSearchCategory[]
    readonly solutionId?: string | null
    readonly projectId?: string | null
    readonly caseSensitive?: boolean
    readonly wholeWord?: boolean
    readonly useRegex?: boolean
    readonly symbolKind?: SsisSymbolKind
  }) => void
  readonly onRunSearch: (options?: { readonly forceRefresh?: boolean; readonly query?: string }) => void
  /** SSIS Studio is loading or saving something, so no project can be loaded now. */
  readonly busy?: boolean
  readonly onLoadSkippedProjects?: () => void
  readonly onNavigate: (match: SsisSolutionSearchMatch) => void
  readonly onFindReferencesForSymbol: (symbolName: string, symbolKind?: SsisSymbolKind) => void
  readonly onClose?: () => void
}

const searchModes = [{ value: 'search', label: 'Find in Solution' }, { value: 'references', label: 'Find All References' }] as const

interface CategoryPillDef {
  readonly id: SsisSearchCategory | 'all'
  readonly label: string
  readonly icon: IconId
}

const categoryPills: readonly CategoryPillDef[] = [
  { id: 'all', label: 'All', icon: 'search' },
  { id: 'sql', label: 'SQL', icon: 'database' },
  { id: 'expressions', label: 'Expressions', icon: 'ssis-expression' },
  { id: 'variables', label: 'Variables & Params', icon: 'ssis-parameters' },
  { id: 'connections', label: 'Connections', icon: 'plug' },
  { id: 'scripts', label: 'Scripts', icon: 'ssis-script' },
  { id: 'components', label: 'Components', icon: 'ssis-controlflow' }
]

const symbolKindLabels: Readonly<Record<SsisSymbolKind, string>> = {
  auto: 'Auto',
  variable: 'Variable',
  parameter: 'Parameter',
  connection: 'Connection',
  table: 'Table / SQL Object',
  component: 'Component / Task'
}

const referenceKindLabels: Readonly<Record<SsisReferenceKind, string>> = {
  declaration: 'Declaration',
  expression: 'Expression',
  sql: 'SQL',
  connectionBinding: 'Connection',
  variableBinding: 'Binding',
  script: 'Script',
  component: 'Component'
}

function categoryIcon(category: SsisSearchCategory): IconId {
  switch (category) {
    case 'sql': return 'database'
    case 'expressions': return 'ssis-expression'
    case 'variables': return 'ssis-parameters'
    case 'connections': return 'plug'
    case 'scripts': return 'ssis-script'
    case 'components': return 'ssis-controlflow'
  }
}

function categoryLabel(category: SsisSearchCategory): string {
  switch (category) {
    case 'sql': return 'SQL'
    case 'expressions': return 'Expr'
    case 'variables': return 'Var/Param'
    case 'connections': return 'Conn'
    case 'scripts': return 'Script'
    case 'components': return 'Comp'
  }
}

function referenceTone(kind?: SsisReferenceKind): string {
  switch (kind) {
    case 'declaration': return 'accent'
    case 'expression': return 'info'
    case 'sql': return 'ok'
    case 'connectionBinding': return 'warn'
    default: return 'neutral'
  }
}

interface MatchGroup {
  readonly key: string
  readonly projectName: string
  readonly packageName: string | null
  readonly matches: readonly SsisSolutionSearchMatch[]
}

function groupMatches(matches: readonly SsisSolutionSearchMatch[]): readonly MatchGroup[] {
  const order: string[] = []
  const byKey = new Map<string, { projectName: string; packageName: string | null; matches: SsisSolutionSearchMatch[] }>()
  for (const m of matches) {
    const pkg = m.packageName ?? null
    const key = `${m.projectName}\0${pkg ?? ''}`
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = { projectName: m.projectName, packageName: pkg, matches: [] }
      byKey.set(key, bucket)
      order.push(key)
    }
    bucket.matches.push(m)
  }
  return order.map(key => ({ key, ...byKey.get(key)! }))
}

function renderHighlightedSnippet(snippet: string, matchStart: number, matchLength: number) {
  if (!snippet) return null
  const safeStart = Math.max(0, Math.min(matchStart, snippet.length))
  const safeEnd = Math.max(safeStart, Math.min(safeStart + matchLength, snippet.length))
  if (safeEnd <= safeStart) {
    return <span className="ssis-search-snippet">{snippet}</span>
  }
  const before = snippet.slice(0, safeStart)
  const hit = snippet.slice(safeStart, safeEnd)
  const after = snippet.slice(safeEnd)
  return <span className="ssis-search-snippet">
    {before}
    <mark className="ssis-search-highlight">{hit}</mark>
    {after}
  </span>
}

function inferSymbolKindForMatch(match: SsisSolutionSearchMatch): SsisSymbolKind {
  if (match.category === 'connections') return 'connection'
  if (match.category === 'variables') {
    return match.symbolName.startsWith('$') ? 'parameter' : 'variable'
  }
  if (match.category === 'components') return 'component'
  return 'auto'
}

const noProjects: readonly SsisSkippedProject[] = []
const emptyMatches: readonly SsisSolutionSearchMatch[] = []

function rowKeyOf(groupKey: string, idx: number, match: SsisSolutionSearchMatch): string {
  return `${groupKey}:${idx}:${match.locationLabel}:${match.target.line ?? 0}:${match.target.column ?? 0}`
}

export default function SsisSearchDock({
  mode,
  query,
  categories,
  solutionId,
  workspaces,
  projectId,
  projects,
  caseSensitive,
  wholeWord,
  useRegex,
  symbolKind,
  loading,
  error,
  result,
  unloadedProjects = noProjects,
  executedQuery: executedQueryProp,
  executedMode: executedModeProp,
  focusToken,
  onOptionsChange,
  onRunSearch,
  busy = false,
  onLoadSkippedProjects,
  onNavigate,
  onFindReferencesForSymbol,
  onClose
}: SsisSearchDockProps) {
  const workbench = useOptionalWorkbench()
  const modeId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null)
  const [executedMeta, setExecutedMeta] = useState<{
    readonly result: SsisSolutionSearchResult | null
    readonly query: string
    readonly mode: 'search' | 'references'
  }>(() => ({ result, query, mode }))

  const latestQueryModeRef = useRef({ query, mode })
  latestQueryModeRef.current = { query, mode }

  useEffect(() => {
    setExecutedMeta({
      result,
      query: latestQueryModeRef.current.query,
      mode: latestQueryModeRef.current.mode
    })
  }, [result])

  useEffect(() => {
    if (focusToken > 0 && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [focusToken])

  // Ignore stale results from a different mode until a new search completes in the active mode.
  // Prefer the authoritative executedQuery/executedMode captured at IPC dispatch time when supplied by SsisStudioService.
  const effectiveExecutedMode = executedModeProp ?? (executedMeta.result === result ? executedMeta.mode : mode)
  const effectiveExecutedQuery = executedQueryProp !== undefined
    ? executedQueryProp
    : (executedMeta.result === result ? executedMeta.query : query)
  // The matches of an earlier search do not answer one that failed.
  const activeResult = error || (result && effectiveExecutedMode !== mode)
    ? null
    : result
  const executedQuery = effectiveExecutedQuery
  const unloadedNames = unloadedProjects.map(p => p.name).join(', ')
  const nothingSearched = activeResult?.filesIndexed === 0
  const matches = activeResult?.matches ?? emptyMatches
  const groups = useMemo(() => groupMatches(matches), [matches])
  const categorySet = useMemo(() => new Set(categories), [categories])

  const visibleRows = useMemo(() => {
    const flat: { readonly key: string; readonly match: SsisSolutionSearchMatch }[] = []
    for (const group of groups) {
      if (collapsedGroups.has(group.key)) continue
      for (let idx = 0; idx < group.matches.length; idx++) {
        const match = group.matches[idx]!
        flat.push({ key: rowKeyOf(group.key, idx, match), match })
      }
    }
    return flat
  }, [groups, collapsedGroups])

  useEffect(() => {
    setCollapsedGroups(prev => (prev.size === 0 ? prev : new Set()))
    const firstGroup = groups[0]
    const firstMatch = firstGroup?.matches[0]
    const nextKey = firstGroup && firstMatch ? rowKeyOf(firstGroup.key, 0, firstMatch) : null
    setActiveRowKey(prev => (prev === nextKey ? prev : nextKey))
  }, [activeResult, groups])

  const effectiveActiveRowKey = useMemo(() => {
    if (visibleRows.length === 0) return null
    if (activeRowKey && visibleRows.some(r => r.key === activeRowKey)) return activeRowKey
    return visibleRows[0]!.key
  }, [visibleRows, activeRowKey])

  const handleResultsKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (visibleRows.length === 0) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End' && event.key !== 'Enter') {
      return
    }
    const curIdx = effectiveActiveRowKey ? visibleRows.findIndex(r => r.key === effectiveActiveRowKey) : -1
    if (event.key === 'Enter') {
      const targetRow = curIdx >= 0 ? visibleRows[curIdx] : visibleRows[0]
      if (targetRow && event.target === resultsRef.current) {
        event.preventDefault()
        onNavigate(targetRow.match)
      }
      return
    }
    event.preventDefault()
    let nextIdx = 0
    if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = visibleRows.length - 1
    else if (event.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % visibleRows.length : 0
    else nextIdx = curIdx >= 0 ? (curIdx - 1 + visibleRows.length) % visibleRows.length : visibleRows.length - 1
    const nextRow = visibleRows[nextIdx]
    if (nextRow) {
      setActiveRowKey(nextRow.key)
      const btn = resultsRef.current?.querySelector<HTMLElement>(`[data-ssis-search-row-key="${CSS.escape(nextRow.key)}"]`)
      btn?.focus()
    }
  }, [visibleRows, effectiveActiveRowKey, onNavigate])

  const toggleCategory = useCallback((id: SsisSearchCategory | 'all') => {
    if (id === 'all') {
      onOptionsChange({ categories: [] })
      if (query.trim()) onRunSearch()
      return
    }
    const next = categorySet.has(id)
      ? categories.filter(c => c !== id)
      : [...categories, id]
    // If all 6 individual categories are selected, collapse back to All ([]).
    const normalized = next.length === ssisSearchCategories.length ? [] : next
    onOptionsChange({ categories: normalized })
    if (query.trim()) onRunSearch()
  }, [categories, categorySet, onOptionsChange, onRunSearch, query])

  const toggleGroup = useCallback((key: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const loadedProjects = useMemo(
    () => projects.filter(p => p.state === 'loaded'),
    [projects]
  )

  const allSolutionsLabel = `All Solutions (${workspaces?.length ?? 0})`
  const allProjectsLabel = `All Projects (${loadedProjects.length})`
  const chosenSolution = solutionId ? workspaces?.find(ws => ws.solutionId === solutionId) : undefined

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    onRunSearch()
  }

  return <section className="ssis-search-dock" aria-label="SSIS Solution Search">
    <form className="ssis-dock-bar ssis-search-toolbar" onSubmit={handleSubmit}>
      <Segmented id={modeId} label="Search mode" value={mode} segments={searchModes} onChange={next => {
        onOptionsChange({ mode: next as SsisSearchDockProps['mode'] })
        if (query.trim()) onRunSearch()
      }} />

      <SearchField
        inputRef={inputRef}
        data-pane-focus
        className="ssis-search-input"
        value={query}
        maxLength={ssisSearchLimits.maxPatternChars}
        placeholder={mode === 'references'
          ? 'Symbol name (e.g. User::BatchId, $Project::Server, OLEDB_DW, dbo.Orders)'
          : 'Search SQL, expressions, variables, params, connections, components, scripts…'}
        label={mode === 'references' ? 'Symbol to find references for' : 'Search SSIS solution'}
        onChange={text => onOptionsChange({ query: text })}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' && visibleRows.length > 0) {
            e.preventDefault()
            const firstKey = effectiveActiveRowKey ?? visibleRows[0]!.key
            setActiveRowKey(firstKey)
            const btn = resultsRef.current?.querySelector<HTMLElement>(`[data-ssis-search-row-key="${CSS.escape(firstKey)}"]`)
            ;(btn ?? resultsRef.current)?.focus()
          }
        }}
      >
        {mode === 'search' && <div className="ssis-search-flags" role="group" aria-label="Match options">
          <button
            type="button"
            className={`ui-button icon-button ssis-search-flag${caseSensitive ? ' is-active' : ''}`}
            aria-pressed={caseSensitive}
            title="Match Case"
            aria-label="Match Case"
            onClick={() => {
              onOptionsChange({ caseSensitive: !caseSensitive })
              if (query.trim()) onRunSearch()
            }}
          >
            <Icon name="case-sensitive" />
          </button>
          <button
            type="button"
            className={`ui-button icon-button ssis-search-flag${wholeWord ? ' is-active' : ''}`}
            aria-pressed={wholeWord}
            title="Match Whole Word"
            aria-label="Match Whole Word"
            onClick={() => {
              onOptionsChange({ wholeWord: !wholeWord })
              if (query.trim()) onRunSearch()
            }}
          >
            <Icon name="whole-word" />
          </button>
          <button
            type="button"
            className={`ui-button icon-button ssis-search-flag${useRegex ? ' is-active' : ''}`}
            aria-pressed={useRegex}
            title="Use Regular Expression (NonBacktracking, 250 ms timeout)"
            aria-label="Use Regular Expression"
            onClick={() => {
              onOptionsChange({ useRegex: !useRegex })
              if (query.trim()) onRunSearch()
            }}
          >
            <Icon name="regex" />
          </button>
        </div>}
      </SearchField>

      <button type="submit" className="ui-button primary ssis-search-submit" disabled={loading || !query.trim()}>
        <Icon name={loading ? 'loading' : 'search'} spin={loading} />
        <span>Find</span>
      </button>

      <button
        type="button"
        className="ui-button icon-button"
        title="Rebuild search snapshot and re-run"
        aria-label="Rebuild search snapshot"
        disabled={loading || !query.trim()}
        onClick={() => onRunSearch({ forceRefresh: true })}
      >
        <Icon name="refresh" />
      </button>

      <div className="ssis-dock-window-buttons">
        {onClose && <button
          type="button"
          className="ui-button icon-button"
          title="Close Search"
          aria-label="Close SSIS Solution Search"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>}
        {workbench && <PaneMenuButton workspace="ssis" pane="search" />}
      </div>
    </form>

    {mode === 'search' && <div className="ssis-search-categories" role="group" aria-label="Search category filters">
      {categoryPills.map(pill => {
        const active = pill.id === 'all' ? categories.length === 0 : categorySet.has(pill.id)
        return <button
          key={pill.id}
          type="button"
          className={`ssis-search-cat-pill${active ? ' is-active' : ''}`}
          aria-pressed={active}
          onClick={() => toggleCategory(pill.id)}
        >
          <Icon name={pill.icon} />
          <span>{pill.label}</span>
        </button>
      })}
      {workspaces && workspaces.length > 1 && <label className="ssis-toolbar-field">
        <span>Solution</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter by solution"
          title={chosenSolution ? solutionDisplayName(chosenSolution, workspaces) : allSolutionsLabel}
          value={solutionId ?? ''}
          onChange={e => {
            const nextSolId = e.target.value || null
            const nextProjects = nextSolId
              ? (workspaces.find(w => w.solutionId === nextSolId)?.projects ?? [])
              : workspaces.flatMap(w => w.projects)
            const keepProject = projectId && nextProjects.some(p => p.id === projectId)
            onOptionsChange({ solutionId: nextSolId, projectId: keepProject ? projectId : null })
            if (query.trim()) onRunSearch()
          }}
        >
          <option value="">{allSolutionsLabel}</option>
          {workspaces.map(ws => ws.solutionId && <option key={ws.solutionId} value={ws.solutionId}>{solutionDisplayName(ws, workspaces)}</option>)}
        </select>
      </label>}
      {loadedProjects.length > 1 && <label className="ssis-toolbar-field">
        <span>Project</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter by project"
          title={loadedProjects.find(p => p.id === projectId)?.name ?? allProjectsLabel}
          value={projectId ?? ''}
          onChange={e => {
            onOptionsChange({ projectId: e.target.value || null })
            if (query.trim()) onRunSearch()
          }}
        >
          <option value="">{allProjectsLabel}</option>
          {loadedProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      <span className="ssis-toolbar-grow" />
      {activeResult && (() => {
        const summary = `${activeResult.totalMatches} ${activeResult.totalMatches === 1 ? 'match' : 'matches'}${activeResult.truncated ? ` (capped at ${ssisSearchLimits.maxMatches})` : ''} · ${activeResult.filesIndexed} ${activeResult.filesIndexed === 1 ? 'file' : 'files'}`
        const detail = `${summary}${activeResult.fromCache ? ' · cached' : ''} · ${activeResult.elapsedMs} ms`
        return <span className="ssis-search-stats" role="status" title={detail}>{summary}</span>
      })()}
    </div>}

    {mode === 'references' && <div className="ssis-search-categories" role="group" aria-label="Reference filters">
      <label className="ssis-toolbar-field">
        <span>Kind</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Reference symbol kind"
          title={symbolKindLabels[symbolKind]}
          value={symbolKind}
          onChange={e => {
            onOptionsChange({ symbolKind: e.target.value as SsisSymbolKind })
            if (query.trim()) onRunSearch()
          }}
        >
          {ssisSymbolKinds.map(kind => <option key={kind} value={kind}>{symbolKindLabels[kind]}</option>)}
        </select>
      </label>
      {workspaces && workspaces.length > 1 && <label className="ssis-toolbar-field">
        <span>Solution</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter by solution"
          title={chosenSolution ? solutionDisplayName(chosenSolution, workspaces) : allSolutionsLabel}
          value={solutionId ?? ''}
          onChange={e => {
            const nextSolId = e.target.value || null
            const nextProjects = nextSolId
              ? (workspaces.find(w => w.solutionId === nextSolId)?.projects ?? [])
              : workspaces.flatMap(w => w.projects)
            const keepProject = projectId && nextProjects.some(p => p.id === projectId)
            onOptionsChange({ solutionId: nextSolId, projectId: keepProject ? projectId : null })
            if (query.trim()) onRunSearch()
          }}
        >
          <option value="">{allSolutionsLabel}</option>
          {workspaces.map(ws => ws.solutionId && <option key={ws.solutionId} value={ws.solutionId}>{solutionDisplayName(ws, workspaces)}</option>)}
        </select>
      </label>}
      {loadedProjects.length > 1 && <label className="ssis-toolbar-field">
        <span>Project</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Filter by project"
          title={loadedProjects.find(p => p.id === projectId)?.name ?? allProjectsLabel}
          value={projectId ?? ''}
          onChange={e => {
            onOptionsChange({ projectId: e.target.value || null })
            if (query.trim()) onRunSearch()
          }}
        >
          <option value="">{allProjectsLabel}</option>
          {loadedProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      {activeResult && <>
        <span className="ssis-pill accent">
          <Icon name="references" />
          <span>{activeResult.normalizedSymbol || executedQuery}</span>
        </span>
        {activeResult.symbolKind && <span className="ssis-pill neutral">{symbolKindLabels[activeResult.symbolKind]}</span>}
        <span className="ssis-toolbar-grow" />
        {(() => {
          const summary = `${activeResult.totalMatches} ${activeResult.totalMatches === 1 ? 'reference' : 'references'}${activeResult.truncated ? ` (capped at ${ssisSearchLimits.maxMatches})` : ''} · ${activeResult.filesIndexed} ${activeResult.filesIndexed === 1 ? 'file' : 'files'}`
          const detail = `${summary}${activeResult.fromCache ? ' · cached' : ''} · ${activeResult.elapsedMs} ms`
          return <span className="ssis-search-stats" role="status" title={detail}>{summary}</span>
        })()}
      </>}
    </div>}

    {activeResult && activeResult.lockedProjectsSkipped.length > 0 && <div className="ssis-inline-banner is-warn" role="status">
      <Icon name="lock" />
      <span>
        Skipped {activeResult.lockedProjectsSkipped.length} locked {activeResult.lockedProjectsSkipped.length === 1 ? 'project' : 'projects'}:{' '}
        {activeResult.lockedProjectsSkipped.join(', ')}. Unlock in Solution Explorer to include in search.
      </span>
    </div>}

    {activeResult && unloadedProjects.length > 0 && <div className="ssis-inline-banner is-warn" role="status">
      <Icon name="warning" />
      <span>Skipped {unloadedProjects.length} unloaded {unloadedProjects.length === 1 ? 'project' : 'projects'}: {unloadedNames}</span>
      {onLoadSkippedProjects && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        aria-label={`Load ${unloadedNames}`}
        title={`Load ${unloadedNames} and search again`}
        disabled={loading || busy}
        onClick={() => {
          // The button goes away with the new result, so the focus moves to the search first.
          inputRef.current?.focus()
          onLoadSkippedProjects()
        }}
      >
        Load
      </button>}
    </div>}

    {activeResult && activeResult.timedOut && <div className="ssis-inline-banner is-warn" role="status">
      <Icon name="warning" />
      <span>Regular expression match exceeded the {ssisSearchLimits.regexTimeoutMs} ms timeout. Showing partial matches.</span>
    </div>}

    {activeResult && activeResult.filesTruncated && <div className="ssis-inline-banner is-info" role="status">
      <Icon name="info" />
      <span>Indexed the first {ssisSearchLimits.maxFiles.toLocaleString('en-US')} files in the solution. Narrow the project filter for complete results.</span>
    </div>}

    <div
      ref={resultsRef}
      className="ssis-search-results"
      role="region"
      aria-label="Search results"
      tabIndex={visibleRows.length > 0 ? 0 : undefined}
      onKeyDown={handleResultsKeyDown}
    >
      {error && <InlineError message={error} />}

      {!activeResult && !loading && !error && <EmptyState
        className="ssis-search-empty"
        icon={mode === 'references' ? 'references' : 'search'}
        title={mode === 'references' ? 'Impact Analysis & Find All References' : 'Search across the entire SSIS solution'}
        detail={mode === 'references'
          ? 'Enter a variable (User::BatchId), parameter ($Project::Server), connection manager, SQL table, or task name to trace every usage across packages and projects.'
          : 'Searches Execute SQL, Data Flow queries, expressions, Project.params, variables, connections, components, and externalized C# scripts. Sensitive values are always redacted.'}
      />}

      {activeResult && matches.length === 0 && !loading && <EmptyState
        className="ssis-search-empty"
        icon="info"
        title={nothingSearched ? 'No project was searched' : 'No matches found'}
        detail={nothingSearched ? (unloadedProjects.length > 0 || activeResult.lockedProjectsSkipped.length > 0
          ? `"${executedQuery}" was not looked for. Load or unlock a project to search it.`
          : `"${executedQuery}" was not looked for: there are no files to search here.`)
          : mode === 'references'
            ? `No declarations or usages of "${activeResult.normalizedSymbol || executedQuery}" were found in loaded unlocked projects.`
            : `No items matched "${executedQuery}" with the active filters.`}
      />}

      {groups.map(group => {
        const collapsed = collapsedGroups.has(group.key)
        return <div key={group.key} className="ssis-search-group">
          <button
            type="button"
            className="ssis-search-group-header"
            aria-expanded={!collapsed}
            onClick={() => toggleGroup(group.key)}
          >
            <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
            <Icon name={group.packageName ? 'ssis-package' : 'ssis-project'} />
            <span className="ssis-search-group-project">{group.projectName}</span>
            {group.packageName && <span className="ssis-search-group-pkg">{group.packageName}</span>}
            <span className="ssis-pill neutral">{group.matches.length}</span>
          </button>

          {!collapsed && <div className="ssis-search-group-rows" role="list">
            {group.matches.map((match, idx) => {
              const key = rowKeyOf(group.key, idx, match)
              const isSelected = key === effectiveActiveRowKey
              return <div
                key={key}
                role="listitem"
                className={`ssis-search-row${isSelected ? ' is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="ssis-search-row-main"
                  data-ssis-search-row-key={key}
                  onFocus={() => setActiveRowKey(key)}
                  onClick={() => {
                    setActiveRowKey(key)
                    onNavigate(match)
                  }}
                >
                  <span className="ssis-search-row-icon" aria-hidden="true">
                    <Icon name={categoryIcon(match.category)} />
                  </span>
                  <span className="ssis-search-row-meta">
                    <span className="ssis-search-row-top">
                      <strong className="ssis-search-row-symbol">{match.symbolName}</strong>
                      <span className="ssis-pill neutral ssis-search-cat-tag">{categoryLabel(match.category)}</span>
                      {match.referenceKind && <span className={`ssis-pill ${referenceTone(match.referenceKind)} ssis-search-cat-tag`}>
                        {referenceKindLabels[match.referenceKind]}
                      </span>}
                      <span className="ssis-search-row-loc">{match.locationLabel}</span>
                      {match.target.line && match.target.line > 0 && <span className="ssis-search-row-pos">
                        Ln {match.target.line}{match.target.column ? `, Col ${match.target.column}` : ''}
                      </span>}
                    </span>
                    <span className="ssis-search-row-preview">
                      {renderHighlightedSnippet(match.snippet, match.matchStart, match.matchLength)}
                    </span>
                  </span>
                </button>
                {mode === 'search' && <button
                  type="button"
                  className="ui-button icon-button ssis-search-refs-btn"
                  title={`Find all references to ${match.symbolName}`}
                  aria-label={`Find all references to ${match.symbolName}`}
                  onClick={() => onFindReferencesForSymbol(match.symbolName, inferSymbolKindForMatch(match))}
                >
                  <Icon name="references" />
                </button>}
              </div>
            })}
          </div>}
        </div>
      })}
    </div>
  </section>
}
