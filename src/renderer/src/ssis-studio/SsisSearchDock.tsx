import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import type { SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'

export interface SsisSearchDockProps {
  readonly mode: 'search' | 'references'
  readonly query: string
  readonly categories: readonly SsisSearchCategory[]
  readonly projectId: string | null
  readonly projects: readonly SsisProjectSummary[]
  readonly caseSensitive: boolean
  readonly wholeWord: boolean
  readonly useRegex: boolean
  readonly symbolKind: SsisSymbolKind
  readonly loading: boolean
  readonly error: string
  readonly result: SsisSolutionSearchResult | null
  readonly focusToken: number
  readonly onOptionsChange: (patch: {
    readonly mode?: 'search' | 'references'
    readonly query?: string
    readonly categories?: readonly SsisSearchCategory[]
    readonly projectId?: string | null
    readonly caseSensitive?: boolean
    readonly wholeWord?: boolean
    readonly useRegex?: boolean
    readonly symbolKind?: SsisSymbolKind
  }) => void
  readonly onRunSearch: (options?: { readonly forceRefresh?: boolean; readonly query?: string }) => void
  readonly onNavigate: (match: SsisSolutionSearchMatch) => void
  readonly onFindReferencesForSymbol: (symbolName: string, symbolKind?: SsisSymbolKind) => void
  readonly onClose?: () => void
}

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

export default function SsisSearchDock({
  mode,
  query,
  categories,
  projectId,
  projects,
  caseSensitive,
  wholeWord,
  useRegex,
  symbolKind,
  loading,
  error,
  result,
  focusToken,
  onOptionsChange,
  onRunSearch,
  onNavigate,
  onFindReferencesForSymbol,
  onClose
}: SsisSearchDockProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    if (focusToken > 0 && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [focusToken])

  const matches = result?.matches ?? []
  const groups = useMemo(() => groupMatches(matches), [matches])
  const categorySet = useMemo(() => new Set(categories), [categories])

  useEffect(() => {
    setActiveIndex(0)
    setCollapsedGroups(new Set())
  }, [result])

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

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    onRunSearch()
  }

  let flatIndex = -1

  return <section className="ssis-search-dock" aria-label="SSIS Solution Search">
    <form className="ssis-dock-bar ssis-search-toolbar" onSubmit={handleSubmit}>
      <div className="ssis-dock-title-group">
        <Icon name={mode === 'references' ? 'references' : 'search'} />
        <span className="ssis-dock-title">{mode === 'references' ? 'Find All References' : 'Find in Solution'}</span>
      </div>

      <div className="ssis-tier-switch" role="tablist" aria-label="Search mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'search'}
          className={`ssis-tier-btn${mode === 'search' ? ' is-active' : ''}`}
          onClick={() => {
            onOptionsChange({ mode: 'search' })
            if (query.trim()) onRunSearch()
          }}
        >
          Find in Solution
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'references'}
          className={`ssis-tier-btn${mode === 'references' ? ' is-active' : ''}`}
          onClick={() => {
            onOptionsChange({ mode: 'references' })
            if (query.trim()) onRunSearch()
          }}
        >
          Find All References
        </button>
      </div>

      <div className="ssis-search-input-wrap">
        <input
          ref={inputRef}
          type="text"
          className="ui-input ssis-search-input"
          value={query}
          maxLength={ssisSearchLimits.maxPatternChars}
          placeholder={mode === 'references'
            ? 'Symbol name (e.g. User::BatchId, $Project::Server, OLEDB_DW, dbo.Orders)'
            : 'Search SQL, expressions, variables, params, connections, components, scripts…'}
          aria-label={mode === 'references' ? 'Symbol to find references for' : 'Search SSIS solution'}
          onChange={e => onOptionsChange({ query: e.target.value })}
        />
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
      </div>

      {mode === 'references' && <label className="ssis-toolbar-field">
        <span>Kind</span>
        <select
          className="ui-select ssis-compact-select"
          aria-label="Reference symbol kind"
          value={symbolKind}
          onChange={e => {
            onOptionsChange({ symbolKind: e.target.value as SsisSymbolKind })
            if (query.trim()) onRunSearch()
          }}
        >
          {ssisSymbolKinds.map(kind => <option key={kind} value={kind}>{symbolKindLabels[kind]}</option>)}
        </select>
      </label>}

      {loadedProjects.length > 1 && <label className="ssis-toolbar-field">
        <span>Project</span>
        <select
          className="ui-select ssis-compact-select"
          aria-label="Filter by project"
          value={projectId ?? ''}
          onChange={e => {
            onOptionsChange({ projectId: e.target.value || null })
            if (query.trim()) onRunSearch()
          }}
        >
          <option value="">All Projects ({loadedProjects.length})</option>
          {loadedProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}

      <button type="submit" className="ui-button primary ssis-search-submit" disabled={loading || !query.trim()}>
        <Icon name={loading ? 'loading' : 'search'} />
        <span>{mode === 'references' ? 'Find Refs' : 'Search'}</span>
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

      {onClose && <button
        type="button"
        className="ui-button icon-button"
        title="Close Search"
        aria-label="Close SSIS Solution Search"
        onClick={onClose}
      >
        <Icon name="close" />
      </button>}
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
      <span className="ssis-toolbar-grow" />
      {result && <span className="ssis-search-stats" role="status">
        {result.totalMatches} {result.totalMatches === 1 ? 'match' : 'matches'}
        {result.truncated ? ` (capped at ${ssisSearchLimits.maxMatches})` : ''}
        {' · '}
        {result.filesIndexed} {result.filesIndexed === 1 ? 'file' : 'files'}
        {result.fromCache ? ' · cached' : ''}
        {` · ${result.elapsedMs} ms`}
      </span>}
    </div>}

    {mode === 'references' && result && <div className="ssis-search-categories">
      <span className="ssis-pill accent">
        <Icon name="references" />
        <span>{result.normalizedSymbol || query}</span>
      </span>
      {result.symbolKind && <span className="ssis-pill neutral">{symbolKindLabels[result.symbolKind]}</span>}
      <span className="ssis-toolbar-grow" />
      <span className="ssis-search-stats" role="status">
        {result.totalMatches} {result.totalMatches === 1 ? 'reference' : 'references'}
        {result.truncated ? ` (capped at ${ssisSearchLimits.maxMatches})` : ''}
        {' · '}
        {result.filesIndexed} {result.filesIndexed === 1 ? 'file' : 'files'}
        {result.fromCache ? ' · cached' : ''}
        {` · ${result.elapsedMs} ms`}
      </span>
    </div>}

    {error && <div className="ssis-inline-banner is-error" role="alert">
      <Icon name="error" />
      <span>{error}</span>
    </div>}

    {result && result.lockedProjectsSkipped.length > 0 && <div className="ssis-inline-banner is-warn" role="status">
      <Icon name="lock" />
      <span>
        Skipped {result.lockedProjectsSkipped.length} locked {result.lockedProjectsSkipped.length === 1 ? 'project' : 'projects'}:{' '}
        {result.lockedProjectsSkipped.join(', ')}. Unlock in Solution Explorer to include in search.
      </span>
    </div>}

    {result && result.timedOut && <div className="ssis-inline-banner is-warn" role="status">
      <Icon name="warning" />
      <span>Regular expression match exceeded the {ssisSearchLimits.regexTimeoutMs} ms timeout. Showing partial matches.</span>
    </div>}

    {result && result.filesTruncated && <div className="ssis-inline-banner is-info" role="status">
      <Icon name="info" />
      <span>Indexed the first {ssisSearchLimits.maxFiles.toLocaleString('en-US')} files in the solution. Narrow the project filter for complete results.</span>
    </div>}

    <div className="ssis-search-results" role="region" aria-label="Search results">
      {!result && !loading && !error && <div className="ssis-search-empty">
        <Icon name={mode === 'references' ? 'references' : 'search'} />
        <div>
          <strong>{mode === 'references' ? 'Impact Analysis & Find All References' : 'Search across the entire SSIS solution'}</strong>
          <p>
            {mode === 'references'
              ? 'Enter a variable (User::BatchId), parameter ($Project::Server), connection manager, SQL table, or task name to trace every usage across packages and projects.'
              : 'Searches Execute SQL, Data Flow queries, expressions, Project.params, variables, connections, components, and externalized C# scripts. Sensitive values are always redacted.'}
          </p>
        </div>
      </div>}

      {result && matches.length === 0 && !loading && <div className="ssis-search-empty">
        <Icon name="info" />
        <div>
          <strong>No matches found</strong>
          <p>
            {mode === 'references'
              ? `No declarations or usages of "${result.normalizedSymbol || query}" were found in loaded unlocked projects.`
              : `No items matched "${query}" with the active filters.`}
          </p>
        </div>
      </div>}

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
            <Icon name={group.packageName ? 'ssis-package' : 'ssis-solution'} />
            <span className="ssis-search-group-project">{group.projectName}</span>
            {group.packageName && <span className="ssis-search-group-pkg">{group.packageName}</span>}
            <span className="ssis-pill neutral">{group.matches.length}</span>
          </button>

          {!collapsed && <div className="ssis-search-group-rows" role="list">
            {group.matches.map((match, idx) => {
              flatIndex++
              const rowIndex = flatIndex
              const isSelected = rowIndex === activeIndex
              const key = `${group.key}:${idx}:${match.locationLabel}:${match.target.line ?? 0}:${match.target.column ?? 0}`
              return <div
                key={key}
                role="listitem"
                className={`ssis-search-row${isSelected ? ' is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="ssis-search-row-main"
                  onClick={() => {
                    setActiveIndex(rowIndex)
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
