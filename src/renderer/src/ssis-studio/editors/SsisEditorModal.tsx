// Unified Calm Pro modal host & Inspector Router for all PR 3C-1 Control Flow & Data Flow native editors.
// Positioned at z-index 800 so PR 2B's ExpressionEditorModal (z-index 900) and Varia MenuService (30000) layer cleanly above it.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import Icon from '../../Icon'
import { trapFocus } from '../../trap-focus'
import ConditionalSplitEditor from './ConditionalSplitEditor'
import ConstraintEditor from './ConstraintEditor'
import DerivedColumnEditor from './DerivedColumnEditor'
import {
  resolveConstraintEditorRoute,
  resolveDataFlowEditorRoute,
  resolveExecutableEditorRoute
} from './editor-router'
import ExecuteSqlEditor from './ExecuteSqlEditor'
import FlatFileEditor from './FlatFileEditor'
import GenericPropertyGrid from './GenericPropertyGrid'
import LookupEditor from './LookupEditor'
import { ForEachLoopEditor, ForLoopEditor } from './LoopEditors'
import OleDbEditor from './OleDbEditor'

export type SsisEditorModalTarget =
  | {
    readonly kind: 'executable'
    readonly executable: SsisExecutableDto
    readonly forceGeneric?: boolean
    readonly onApply: (updated: SsisExecutableDto) => void
  }
  | {
    readonly kind: 'constraint'
    readonly constraint: SsisPrecedenceConstraintDto
    readonly fromLabel?: string
    readonly toLabel?: string
    readonly onApply: (updated: SsisPrecedenceConstraintDto) => void
  }
  | {
    readonly kind: 'component'
    readonly component: SsisDataFlowComponentDto
    readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
    readonly forceGeneric?: boolean
    readonly onApply: (updated: SsisDataFlowComponentDto) => void
  }

export interface SsisEditorModalProps {
  readonly target: SsisEditorModalTarget
  readonly projectId?: string
  readonly packageId: string
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onClose: () => void
  readonly onOpenInSqlWorkbench?: (conn: SsisConnectionManagerView) => Promise<void>
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

export default function SsisEditorModal({
  target,
  projectId,
  packageId,
  connections,
  onClose,
  onOpenInSqlWorkbench,
  onOpenWinForms,
  winFormsDisabledReason
}: SsisEditorModalProps) {
  const [returnFocus] = useState(focusToReturn)
  const [showPropertyGrid, setShowPropertyGrid] = useState(
    (target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false
  )
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setShowPropertyGrid((target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false)
  }, [target])

  useEffect(() => {
    const firstInput = dialogRef.current?.querySelector<HTMLElement>('input, select, textarea, button')
    firstInput?.focus()
  }, [])

  const close = () => {
    onClose()
    returnFocusTo(returnFocus)
  }

  const route = target.kind === 'executable'
    ? resolveExecutableEditorRoute(target.executable, { forceModal: true })
    : target.kind === 'constraint'
      ? resolveConstraintEditorRoute(target.constraint.objectName)
      : resolveDataFlowEditorRoute(target.component)

  const canToggleGeneric = (target.kind === 'executable' || target.kind === 'component') && route.isNativeEditor
  const wideModal = target.kind === 'component'
    ? (route.editor === 'derivedColumn' || route.editor === 'lookup' || route.editor === 'conditionalSplit' || route.editor === 'oleDbSource' || route.editor === 'oleDbDestination')
    : route.editor === 'executeSql'

  const modal = <div
    className="modal-backdrop ssis-editor-backdrop"
    role="presentation"
    onMouseDown={event => { if (event.target === event.currentTarget) close() }}
  >
    <div
      ref={dialogRef}
      className={`connection-modal ssis-editor-modal${wideModal ? ' is-wide' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-editor-modal-title"
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <div className="connection-heading ssis-editor-header">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true">
            <Icon name={route.icon} />
          </span>
          <h2 id="ssis-editor-modal-title">{showPropertyGrid ? `${route.subtitle} — Properties` : route.title}</h2>
          <span className="ssis-pill neutral">{route.subtitle}</span>
          {route.isNativeEditor && !showPropertyGrid && <span className="ssis-pill accent">Native Editor</span>}
        </div>
        <div className="ssis-editor-header-actions">
          {canToggleGeneric && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            title={showPropertyGrid ? 'Return to dedicated Calm Pro editor' : 'Switch to universal Property Grid'}
            onClick={() => setShowPropertyGrid(v => !v)}
          >
            <Icon name={showPropertyGrid ? route.icon : 'list-flat'} />
            <span>{showPropertyGrid ? 'Native View' : 'Properties Grid'}</span>
          </button>}
          <button type="button" className="icon-button" aria-label="Close Editor" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
      </div>

      {target.kind === 'constraint' && <ConstraintEditor
        constraint={target.constraint}
        fromLabel={target.fromLabel}
        toLabel={target.toLabel}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      />}

      {target.kind === 'executable' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        mode="executable"
        executable={target.executable}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
        onOpenWinForms={onOpenWinForms ? () => { close(); onOpenWinForms() } : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'executeSql' ? <ExecuteSqlEditor
        executable={target.executable}
        projectId={projectId}
        packageId={packageId}
        connections={connections}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
        onOpenInSqlWorkbench={onOpenInSqlWorkbench}
        onOpenWinForms={onOpenWinForms ? () => { close(); onOpenWinForms() } : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'forLoop' ? <ForLoopEditor
        executable={target.executable}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : <ForEachLoopEditor
        executable={target.executable}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      />)}

      {target.kind === 'component' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        mode="component"
        component={target.component}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : route.editor === 'derivedColumn' ? <DerivedColumnEditor
        component={target.component}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : route.editor === 'lookup' ? <LookupEditor
        component={target.component}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : route.editor === 'conditionalSplit' ? <ConditionalSplitEditor
        component={target.component}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : (route.editor === 'oleDbSource' || route.editor === 'oleDbDestination') ? <OleDbEditor
        component={target.component}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      /> : <FlatFileEditor
        component={target.component}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onApply={updated => { target.onApply(updated); close() }}
        onCancel={close}
      />)}
    </div>
  </div>

  if (typeof document === 'undefined') return modal
  const host = document.querySelector('.ssis-studio-shell') ?? document.body
  return createPortal(modal, host)
}
