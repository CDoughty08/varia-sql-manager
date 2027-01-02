import { useMemo, useState } from 'react'
import type {
  SsisConnectionKind,
  SsisConnectionManagerView,
  SsisTestConnectionResult
} from '../../../shared/ssis-studio/connections'
import {
  buildExtensionIconIndex,
  resolveExtensionConnectionIcon,
  type SsisExtensionsCatalogResult
} from '../../../shared/ssis-studio/extensions'
import type { IconId } from '../../../shared/icons'
import { connectionKindLabel } from '../../../shared/ssis-studio/connections'
import ResizableDock from '../kit/ResizableDock'
import type { DockLayoutControl } from './layout/useFlexPanes'
import Icon from '../Icon'
import SsisComponentIcon from './SsisComponentIcon'

export interface ConnectionManagersTrayProps {
  readonly projectName?: string
  readonly connections: readonly SsisConnectionManagerView[]
  readonly extensions?: SsisExtensionsCatalogResult | null
  readonly testResults: Readonly<Record<string, SsisTestConnectionResult>>
  readonly testingIds: ReadonlySet<string>
  readonly trusted: boolean
  readonly loading: boolean
  /** Why the project has no connection managers to show or add to: it is not loaded. */
  readonly unavailable?: string
  readonly collapsed?: boolean
  readonly onToggleCollapse?: () => void
  readonly onOpenStudioTab: () => void
  readonly onNewConnection: () => void
  readonly onSelectConnection?: (conn: SsisConnectionManagerView) => void
  readonly onInspectConnection?: (conn: SsisConnectionManagerView) => void
  readonly onEditConnection: (conn: SsisConnectionManagerView) => void
  readonly onTestConnection: (conn: SsisConnectionManagerView) => void
  readonly onTestAll: () => void
  readonly onOpenExpression: (conn: SsisConnectionManagerView, propertyName: string, currentExpression: string) => void
  readonly onOpenInSqlWorkbench: (conn: SsisConnectionManagerView) => void
  readonly dockLayout?: DockLayoutControl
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

function statusPill(result: SsisTestConnectionResult | undefined, testing: boolean): { readonly tone: string; readonly label: string } | null {
  if (testing) return { tone: 'info', label: 'Testing…' }
  if (!result) return null
  if (result.ok) return { tone: 'ok', label: `OK · ${result.elapsedMs} ms` }
  if (result.status === 'untrusted') return { tone: 'warn', label: 'Restricted' }
  if (result.status === 'unsupported') return { tone: 'warn', label: 'Windows only' }
  return { tone: 'err', label: 'Failed' }
}

/**
 * Compact Calm Pro bottom tray showing active Project & Package connection managers with scope badges,
 * parameterized `fx` chips, Test Connection, and "Open in SQL Workbench" (<Icon name="arrow-right" />).
 */
export default function ConnectionManagersTray({
  projectName,
  connections,
  extensions,
  testResults,
  testingIds,
  trusted,
  loading,
  unavailable,
  collapsed,
  onToggleCollapse,
  onOpenStudioTab,
  onNewConnection,
  onSelectConnection,
  onInspectConnection,
  onEditConnection,
  onTestConnection,
  onTestAll,
  onOpenExpression,
  onOpenInSqlWorkbench,
  dockLayout
}: ConnectionManagersTrayProps) {
  const iconIndex = useMemo(() => buildExtensionIconIndex(extensions), [extensions])
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  const isCollapsed = collapsed ?? internalCollapsed
  const handleToggleCollapse = onToggleCollapse ?? (() => setInternalCollapsed(prev => !prev))
  return <ResizableDock
    as="section"
    side="bottom"
    className={isCollapsed ? 'ssis-conn-tray is-collapsed' : 'ssis-conn-tray'}
    aria-label="Connection Managers Tray"
    label="Resize Connection Managers Tray"
    storageKey="ssis.connTray"
    defaultSize={158}
    minSize={96}
    maxSize={420}
    minOtherSize={160}
    maxShare={0.45}
    collapsed={isCollapsed}
    size={dockLayout?.size}
    effectiveMin={dockLayout?.effectiveMin}
    effectiveMax={dockLayout?.effectiveMax}
    onDragPreview={dockLayout?.onDragPreview}
    onSizeChange={dockLayout?.onSizeChange}
    onSizeReset={dockLayout?.onSizeReset}
  >
    <div className="ssis-conn-tray-bar">
      <div className="ssis-conn-tray-title">
        <button
          type="button"
          className="ui-button icon-button ssis-conn-tray-toggle"
          aria-expanded={!isCollapsed}
          aria-label={isCollapsed ? 'Expand Connection Managers Tray' : 'Collapse Connection Managers Tray'}
          title={isCollapsed ? 'Expand Connection Managers Tray' : 'Collapse Connection Managers Tray'}
          onClick={handleToggleCollapse}
        >
          <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} />
        </button>
        <Icon name="plug" />
        <span className="ssis-conn-tray-name">Connection Managers</span>
        {projectName && <span className="ssis-pill info ssis-conn-tray-project" title={`Active project: ${projectName}`}>{projectName}</span>}
        <span className="ssis-pill neutral ssis-conn-count" title={loading ? 'Loading connection managers' : undefined}>{loading ? '…' : connections.length}</span>
      </div>
      <div className="ssis-conn-tray-actions">
        <button type="button" className="ui-button ssis-tray-btn" data-control-variant="secondary" disabled={unavailable !== undefined} title={unavailable ?? 'New Connection Manager'} onClick={onNewConnection}>
          <Icon name="add" />
          <span>New</span>
        </button>
        <button
          type="button"
          className="ui-button ssis-tray-btn"
          data-control-variant="secondary"
          disabled={!trusted || connections.length === 0 || testingIds.size > 0}
          title={trusted ? 'Test all active connection managers' : 'Trust the folder to test connections'}
          onClick={onTestAll}
        >
          <Icon name={testingIds.size > 0 ? 'loading' : trusted ? 'beaker' : 'lock'} spin={testingIds.size > 0} />
          <span>Test All</span>
        </button>
        <button type="button" className="ui-button ssis-tray-btn" data-control-variant="secondary" title="Open the Connection Managers tab" onClick={onOpenStudioTab}>
          <Icon name="layout" />
          <span>Manage All</span>
        </button>
      </div>
    </div>

    <div className="ssis-conn-tray-body" hidden={isCollapsed}>
      {loading ? <div className="ssis-conn-tray-empty">
        <Icon name="loading" spin />
        <span>Loading connection managers…</span>
      </div> : unavailable ? <div className="ssis-conn-tray-empty">
        <Icon name="plug" />
        <span>{unavailable}</span>
      </div> : connections.length === 0 ? <div className="ssis-conn-tray-empty">
        <Icon name="plug" />
        <span>No project or package connection managers yet.</span>
        <button type="button" className="ui-button ssis-tray-btn" data-control-variant="secondary" onClick={onNewConnection}>
          <Icon name="add" />
          <span>Add Connection Manager</span>
        </button>
      </div> : <div className="ssis-conn-strip">
        {connections.map(conn => {
          const testing = testingIds.has(conn.id)
          const result = testResults[conn.id]
          const pill = statusPill(result, testing)
          const primaryExpr = conn.propertyExpressions[0]
          const owner = conn.scope === 'package' ? conn.packageName : undefined
          const subtitle = (owner ? owner + ' · ' : '') + (conn.sanitizedConnectionString || connectionKindLabel(conn.kind))
          const customIconUrl = resolveExtensionConnectionIcon(iconIndex, conn)

          return <article
            key={conn.id}
            className="ssis-conn-tile"
            data-connection-scope={conn.scope}
            onClick={() => onSelectConnection?.(conn)}
          >
            <div className="ssis-conn-tile-top">
              <span className={`ssis-cm-kind-ic kind-${conn.kind}`} aria-hidden="true">
                <SsisComponentIcon iconDataUrl={customIconUrl} fallback={kindIcon(conn.kind)} size={16} />
              </span>
              <button
                type="button"
                className="ssis-conn-tile-name"
                title={`Edit ${conn.name} (${connectionKindLabel(conn.kind)})${owner ? ' · ' + owner : ''}`}
                aria-label={owner ? `${conn.name} · ${owner}` : undefined}
                onClick={event => {
                  event.stopPropagation()
                  onSelectConnection?.(conn)
                  onEditConnection(conn)
                }}
              >
                {conn.name}
              </button>
              {conn.hasPassword && <span className="ssis-cm-secret-badge" title="Password stored. It is never shown again.">
                <Icon name="lock" />
              </span>}
              <span className={`ssis-pill ${conn.scope === 'project' ? 'accent' : 'neutral'}`}>
                {conn.scope === 'project' ? 'Project' : 'Package'}
              </span>
              {pill && <span className={`ssis-pill ${pill.tone}`} title={result?.message}>
                {pill.label}
              </span>}
            </div>

            <div className="ssis-conn-tile-sub" title={subtitle}>
              {subtitle}
            </div>

            <div className="ssis-conn-tile-foot">
              <button
                type="button"
                className={`ssis-fx-chip${primaryExpr ? '' : ' is-empty'}`}
                aria-label={primaryExpr ? `Expression ${primaryExpr.name} for ${conn.name}` : `Add Expression for ${conn.name}`}
                title={primaryExpr ? `${primaryExpr.name}: ${primaryExpr.expression}` : 'Parameterize property with SSIS expression'}
                onClick={() => onOpenExpression(conn, primaryExpr?.name ?? 'ConnectionString', primaryExpr?.expression ?? '')}
              >
                <Icon name="ssis-expression" />
                {primaryExpr && <span>{primaryExpr.name}</span>}
              </button>

              <div className="ssis-conn-tile-spacer" />

              {onInspectConnection && <button
                type="button"
                className="ui-button ssis-tray-mini-btn"
                data-control-variant="secondary"
                aria-label={`Properties for ${conn.name}`}
                title={`Inspect ${conn.name} in Properties (F4)`}
                onClick={event => {
                  event.stopPropagation()
                  onInspectConnection(conn)
                }}
              >
                <Icon name="list-flat" />
                <span>Properties</span>
              </button>}

              <button
                type="button"
                className="ui-button ssis-tray-mini-btn"
                data-control-variant="secondary"
                disabled={!trusted || testing}
                title={trusted ? `Test ${conn.name}` : 'Trust the folder to test this connection'}
                onClick={event => {
                  event.stopPropagation()
                  onTestConnection(conn)
                }}
              >
                <Icon name={testing ? 'loading' : trusted ? 'beaker' : 'lock'} spin={testing} />
                <span>Test</span>
              </button>

              {conn.isSqlServerTarget && <button
                type="button"
                className="ui-button ssis-tray-mini-btn ssis-workbench-bridge-btn"
                data-control-variant="secondary"
                title={`Open ${conn.name} in SQL Workbench`}
                onClick={() => onOpenInSqlWorkbench(conn)}
              >
                <span>SQL Workbench</span>
                <Icon name="arrow-right" />
              </button>}
            </div>
          </article>
        })}
      </div>}
    </div>
  </ResizableDock>
}
