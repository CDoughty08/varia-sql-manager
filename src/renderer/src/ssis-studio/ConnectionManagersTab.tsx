import { useEffect, useMemo, useState } from 'react'
import {
  connectionKindLabel,
  ssisConnectionKinds,
  type SsisConnectionKind,
  type SsisConnectionManagerView,
  type SsisTestConnectionResult
} from '../../../shared/ssis-studio/connections'
import {
  buildExtensionIconIndex,
  resolveExtensionConnectionIcon,
  type SsisExtensionsCatalogResult
} from '../../../shared/ssis-studio/extensions'
import type { SsisPackageNode, SsisProjectSummary } from '../../../shared/ssis-studio/contracts'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import SsisComponentIcon from './SsisComponentIcon'

export interface ConnectionManagersTabProps {
  readonly project: SsisProjectSummary | undefined
  readonly isStandalone?: boolean
  readonly standalonePackage?: SsisPackageNode
  readonly connections: readonly SsisConnectionManagerView[]
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly testResults: Readonly<Record<string, SsisTestConnectionResult>>
  readonly testingIds: ReadonlySet<string>
  readonly trusted: boolean
  readonly loading: boolean
  readonly error: string
  readonly onDismissError: () => void
  readonly onTrustWorkspace: (projectId?: string) => void
  readonly onRefresh: () => void
  readonly onNewConnection: () => void
  readonly onEditConnection: (conn: SsisConnectionManagerView) => void
  readonly onDeleteConnection: (conn: SsisConnectionManagerView) => void
  readonly onMoveScope: (conn: SsisConnectionManagerView, targetScope: 'project' | 'package', targetPackageId?: string) => void
  readonly onTestConnection: (conn: SsisConnectionManagerView) => void
  readonly onTestAll: (visibleConnections: readonly SsisConnectionManagerView[]) => void
  readonly onOpenExpression: (conn: SsisConnectionManagerView, propertyName: string, currentExpression: string) => void
  readonly onOpenInSqlWorkbench: (conn: SsisConnectionManagerView) => void
}

function kindIcon(kind: SsisConnectionKind): IconId {
  switch (kind) {
    case 'oledb':
    case 'adonet':
      return 'database'
    case 'flatfile':
    case 'file':
      return 'file'
    case 'http':
      return 'cloud'
    case 'smtp':
      return 'link-external'
    case 'excel':
      return 'table'
    default:
      return 'plug'
  }
}

function formatTestBadge(result: SsisTestConnectionResult | undefined, testing: boolean): { readonly tone: string; readonly label: string } | null {
  if (testing) return { tone: 'info', label: 'Testing…' }
  if (!result) return null
  if (result.ok) return { tone: 'ok', label: `Verified · ${result.elapsedMs} ms` }
  if (result.status === 'untrusted') return { tone: 'warn', label: 'Restricted' }
  if (result.status === 'unsupported') return { tone: 'warn', label: 'Windows Host Required' }
  return { tone: 'err', label: 'Failed' }
}

/**
 * Full Calm Pro studio tab for managing Project (.conmgr) & Package (.dtsx) Connection Managers:
 * search/scope/kind filtering, Add/Edit/Delete, Promote/Demote scope, write-only password indicators,
 * `fx` expression overrides, Workspace-Trust-gated Test Connection, and SQL Workbench handoff bridge.
 */
export default function ConnectionManagersTab({
  project,
  isStandalone = false,
  standalonePackage,
  connections,
  extensions,
  testResults,
  testingIds,
  trusted,
  loading,
  error,
  onDismissError,
  onTrustWorkspace,
  onRefresh,
  onNewConnection,
  onEditConnection,
  onDeleteConnection,
  onMoveScope,
  onTestConnection,
  onTestAll,
  onOpenExpression,
  onOpenInSqlWorkbench
}: ConnectionManagersTabProps) {
  const [scopeFilter, setScopeFilter] = useState<'all' | 'project' | 'package'>('all')
  const [kindFilter, setKindFilter] = useState<'all' | SsisConnectionKind>('all')
  const [query, setQuery] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [demotePickerId, setDemotePickerId] = useState<string | null>(null)
  const iconIndex = useMemo(() => buildExtensionIconIndex(extensions), [extensions])

  // Reset scopeFilter from 'project' when entering standalone mode where Project scope is hidden (P1-25).
  useEffect(() => {
    if (isStandalone && scopeFilter === 'project') setScopeFilter('all')
  }, [isStandalone, scopeFilter])

  const packages = useMemo<readonly SsisPackageNode[]>(
    () => (isStandalone && standalonePackage ? [standalonePackage] : project?.packages ?? []),
    [isStandalone, standalonePackage, project]
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return connections.filter(conn => {
      if (scopeFilter !== 'all' && conn.scope !== scopeFilter) return false
      if (kindFilter !== 'all' && conn.kind !== kindFilter) return false
      if (!q) return true
      return conn.name.toLowerCase().includes(q)
        || conn.creationName.toLowerCase().includes(q)
        || conn.sanitizedConnectionString.toLowerCase().includes(q)
        || (conn.packageName?.toLowerCase().includes(q) ?? false)
        || conn.propertyExpressions.some(expr => expr.name.toLowerCase().includes(q) || expr.expression.toLowerCase().includes(q))
    })
  }, [connections, scopeFilter, kindFilter, query])

  const projectCount = connections.filter(c => c.scope === 'project').length
  const packageCount = connections.filter(c => c.scope === 'package').length

  return <section className="ssis-cm-tab" aria-label="Connection Managers Studio">
    <div className="ssis-cm-toolbar" role="toolbar" aria-label="Connection Managers actions">
      {!isStandalone && project && <span className="ssis-pill info" title={`Active project: ${project.name}`}>
        <Icon name="ssis-package" />
        <span>{project.name}</span>
      </span>}
      <button type="button" className="ui-button primary" onClick={onNewConnection}>
        <Icon name="add" />
        <span>New Connection Manager</span>
      </button>
      <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!trusted || filtered.length === 0 || testingIds.size > 0}
        title={trusted ? 'Test all visible connection managers' : 'Trust workspace folder to test connections'}
        onClick={() => onTestAll(filtered)}
      >
        <Icon name={testingIds.size > 0 ? 'loading' : trusted ? 'check' : 'lock'} spin={testingIds.size > 0} />
        <span>Test All</span>
      </button>
      <button type="button" className="ui-button icon-button" title="Refresh Connection Managers" aria-label="Refresh Connection Managers" disabled={loading} onClick={onRefresh}>
        <Icon name={loading ? 'loading' : 'refresh'} spin={loading} />
      </button>

      <div className="ssis-cm-seg" role="group" aria-label="Filter by scope">
        <button type="button" className={scopeFilter === 'all' ? 'is-active' : ''} aria-pressed={scopeFilter === 'all'} onClick={() => setScopeFilter('all')}>
          All ({connections.length})
        </button>
        {!isStandalone && <button type="button" className={scopeFilter === 'project' ? 'is-active' : ''} aria-pressed={scopeFilter === 'project'} onClick={() => setScopeFilter('project')}>
          Project ({projectCount})
        </button>}
        <button type="button" className={scopeFilter === 'package' ? 'is-active' : ''} aria-pressed={scopeFilter === 'package'} onClick={() => setScopeFilter('package')}>
          Package ({packageCount})
        </button>
      </div>

      <select
        className="ssis-cm-kind-select"
        aria-label="Filter by provider type"
        value={kindFilter}
        onChange={event => setKindFilter(event.target.value as 'all' | SsisConnectionKind)}
      >
        <option value="all">All Providers</option>
        {ssisConnectionKinds.map(k => <option key={k} value={k}>{connectionKindLabel(k)}</option>)}
      </select>

      <div className="ssis-search-box ssis-cm-search">
        <Icon name="search" />
        <input
          type="search"
          value={query}
          aria-label="Filter connection managers"
          placeholder="Filter by name, server, expression…"
          onChange={event => setQuery(event.target.value)}
        />
        {query && <button type="button" className="ui-button icon-button ssis-search-clear" aria-label="Clear connection filter" onClick={() => setQuery('')}>
          <Icon name="close" />
        </button>}
      </div>

      <div className="ssis-cm-toolbar-spacer" />
      <span className="ssis-cm-security-note">
        <Icon name="shield" />
        <span>Secrets stay in backend memory &amp; OS credential store — never plain text in Git.</span>
      </span>
    </div>

    {!trusted && <div className="ssis-cm-trust-strip" role="status">
      <Icon name="warning" />
      <span>Restricted Mode: Test Connection is disabled until this workspace folder is trusted.</span>
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onTrustWorkspace(project?.id)}>
        <Icon name="workspace-trusted" />
        <span>Trust Workspace</span>
      </button>
    </div>}

    {error && <div className="ssis-explorer-error" role="alert">
      <Icon name="warning" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={onDismissError}>
        <Icon name="close" />
      </button>
    </div>}

    <div className="ssis-cm-scroll">
      {loading && connections.length === 0 ? <div className="ssis-cm-empty">
        <Icon name="loading" spin />
        <strong>Loading connection managers…</strong>
      </div> : filtered.length === 0 ? <div className="ssis-cm-empty">
        <Icon name="plug" />
        <strong>{connections.length === 0 ? 'No connection managers in this project yet' : 'No connection managers match the current filter'}</strong>
        <p>
          {connections.length === 0
            ? 'Add a Project (.conmgr) or Package connection manager for OLE DB, ADO.NET, Flat File, HTTP, SMTP, or File targets.'
            : 'Clear the search text or switch the scope/provider filter to see all connection managers.'}
        </p>
        {connections.length === 0 && <button type="button" className="ui-button primary" onClick={onNewConnection}>
          <Icon name="add" />
          <span>New Connection Manager</span>
        </button>}
      </div> : <div className="ssis-cm-grid">
        {filtered.map(conn => {
          const testing = testingIds.has(conn.id)
          const result = testResults[conn.id]
          const badge = formatTestBadge(result, testing)
          const canDemote = !isStandalone && conn.scope === 'project' && packages.length > 0
          const canPromote = !isStandalone && conn.scope === 'package'
          const customIconUrl = resolveExtensionConnectionIcon(iconIndex, conn)

          return <article key={conn.id} className="ssis-cm-card" data-connection-id={conn.id}>
            <div className="ssis-cm-card-top">
              <span className={`ssis-cm-kind-ic kind-${conn.kind}`} aria-hidden="true">
                <SsisComponentIcon iconDataUrl={customIconUrl} fallback={kindIcon(conn.kind)} size={16} />
              </span>
              <span className="ssis-cm-card-name" title={conn.name}>{conn.name}</span>
              <span className={`ssis-pill ${conn.scope === 'project' ? 'accent' : 'neutral'}`}>
                {conn.scope === 'project' ? 'Project' : `Package · ${conn.packageName ?? ''}`}
              </span>
              {badge && <span className={`ssis-pill ${badge.tone}`} title={result?.message}>
                {badge.label}
              </span>}
            </div>

            <div className="ssis-cm-card-meta">
              <span>{connectionKindLabel(conn.kind)}</span>
              {conn.parsedFields.provider && <span>· {conn.parsedFields.provider}</span>}
              {conn.hasPassword && <span className="ssis-pill ok"><Icon name="lock" /><span>Password Stored</span></span>}
              {conn.retainSameConnection && <span className="ssis-pill neutral">RetainSameConnection</span>}
              {conn.delayValidation && <span className="ssis-pill neutral">DelayValidation</span>}
            </div>

            <div className="ssis-cm-str" title={conn.sanitizedConnectionString || '(no connection string)'}>
              {conn.sanitizedConnectionString || '(no connection string)'}
            </div>

            <div className="ssis-cm-fx-row-wrap">
              {conn.propertyExpressions.map(expr => <button
                key={expr.name}
                type="button"
                className="ssis-fx-chip"
                title={`Edit expression for ${expr.name}`}
                onClick={() => onOpenExpression(conn, expr.name, expr.expression)}
              >
                <Icon name="ssis-expression" />
                <span className="ssis-fx-prop">{expr.name}:</span>
                <span className="ssis-fx-val">{expr.expression}</span>
              </button>)}
              <button
                type="button"
                className="ssis-fx-chip is-empty"
                title="Add or edit a parameterized SSIS expression"
                onClick={() => onOpenExpression(conn, 'ConnectionString', conn.propertyExpressions.find(e => e.name === 'ConnectionString')?.expression ?? '')}
              >
                <Icon name="ssis-expression" />
                <span>+ Parameterize</span>
              </button>
            </div>

            {result && <div className={`ssis-cm-card-test status-${result.status}`} role="status">
              <Icon name={result.ok ? 'pass' : result.status === 'untrusted' || result.status === 'unsupported' ? 'warning' : 'error'} />
              <div className="ssis-cm-card-test-text">
                <span>{result.message}</span>
                {result.details && <small>{result.details}</small>}
              </div>
            </div>}

            {confirmDeleteId === conn.id ? <div className="ssis-cm-inline-confirm">
              <span>Delete <strong>{conn.name}</strong>?</span>
              <button type="button" className="ui-button ssis-cm-danger-btn" onClick={() => { setConfirmDeleteId(null); onDeleteConnection(conn) }}>
                Delete
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setConfirmDeleteId(null)}>
                Cancel
              </button>
            </div> : demotePickerId === conn.id ? <div className="ssis-cm-inline-confirm">
              <span>Demote to package:</span>
              {packages.map(pkg => <button
                key={pkg.id}
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                onClick={() => { setDemotePickerId(null); onMoveScope(conn, 'package', pkg.id) }}
              >
                {pkg.name}
              </button>)}
              <button type="button" className="ui-button icon-button" aria-label="Cancel demote" onClick={() => setDemotePickerId(null)}>
                <Icon name="close" />
              </button>
            </div> : <div className="ssis-cm-card-actions">
              <button
                type="button"
                className="ui-button ssis-cm-action-btn"
                data-control-variant="secondary"
                disabled={!trusted || testing}
                title={trusted ? 'Test connection' : 'Trust workspace to test connection'}
                onClick={() => onTestConnection(conn)}
              >
                <Icon name={testing ? 'loading' : trusted ? 'beaker' : 'lock'} spin={testing} />
                <span>{testing ? 'Testing…' : 'Test'}</span>
              </button>

              <button type="button" className="ui-button ssis-cm-action-btn" data-control-variant="secondary" onClick={() => onEditConnection(conn)}>
                <Icon name="edit" />
                <span>Edit</span>
              </button>

              {canPromote && <button
                type="button"
                className="ui-button ssis-cm-action-btn"
                data-control-variant="secondary"
                title="Promote package connection manager to shared Project .conmgr"
                onClick={() => onMoveScope(conn, 'project')}
              >
                <Icon name="arrow-up" />
                <span>Promote</span>
              </button>}

              {canDemote && <button
                type="button"
                className="ui-button ssis-cm-action-btn"
                data-control-variant="secondary"
                title="Demote project connection manager into a specific package"
                onClick={() => {
                  if (packages.length === 1) onMoveScope(conn, 'package', packages[0].id)
                  else setDemotePickerId(conn.id)
                }}
              >
                <Icon name="arrow-down" />
                <span>Demote</span>
              </button>}

              <button
                type="button"
                className="ui-button icon-button"
                title={`Delete ${conn.name}`}
                aria-label={`Delete ${conn.name}`}
                onClick={() => setConfirmDeleteId(conn.id)}
              >
                <Icon name="trash" />
              </button>

              {conn.isSqlServerTarget && <button
                type="button"
                className="ui-button ssis-cm-action-btn ssis-workbench-bridge-btn"
                data-control-variant="secondary"
                title={`Open ${conn.name} in SQL Workbench`}
                onClick={() => onOpenInSqlWorkbench(conn)}
              >
                <span>Open in SQL Workbench</span>
                <Icon name="arrow-right" />
              </button>}
            </div>}
          </article>
        })}
      </div>}
    </div>
  </section>
}
