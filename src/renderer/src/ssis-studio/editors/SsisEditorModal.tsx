// Unified Calm Pro modal host & Inspector Router for all PR 3C-1 Control Flow & Data Flow native editors.
// Hosted in a resizable/maximizable OS DialogWindow (`ssisEditor`) with automatic in-page fallback (z-index 800,
// below ExpressionEditorModal 900 and MenuService 30000).
import { useEffect, useState } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../../popouts/DialogWindow'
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
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const [showPropertyGrid, setShowPropertyGrid] = useState(
    (target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false
  )
  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    setShowPropertyGrid((target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false)
  }, [target])

  useEffect(() => {
    if (!dialogEl) return
    const firstInput =
      dialogEl.querySelector<HTMLElement>('.ssis-ed-body input:not(:disabled), .ssis-ed-body select:not(:disabled), .ssis-ed-body textarea:not(:disabled)')
      ?? dialogEl.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')
      ?? dialogEl.querySelector<HTMLElement>('button:not(:disabled)')
    ;(firstInput ?? dialogEl).focus()
  }, [dialogEl])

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

  const headingTitle = showPropertyGrid ? `${route.subtitle} — Properties` : route.title

  return <DialogWindow
    kind="ssisEditor"
    title={headingTitle}
    backdropClassName="ssis-editor-backdrop"
    onBackdropMouseDown={close}
    onClose={close}
  >
    <div
      ref={setDialogEl}
      className={`connection-modal ssis-editor-modal${wideModal ? ' is-wide' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-editor-modal-title"
      tabIndex={-1}
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape' || closesDialogWindow(event, platform)) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <DialogHeading
        id="ssis-editor-modal-title"
        className="ssis-editor-header"
        title={headingTitle}
        icon={route.icon}
        badges={<>
          <span className="ssis-pill neutral">{route.subtitle}</span>
          {route.isNativeEditor && !showPropertyGrid && <span className="ssis-pill accent">Native Editor</span>}
        </>}
        actions={canToggleGeneric ? <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          title={showPropertyGrid ? 'Return to dedicated Calm Pro editor' : 'Switch to universal Property Grid'}
          onClick={() => setShowPropertyGrid(v => !v)}
        >
          <Icon name={showPropertyGrid ? route.icon : 'list-flat'} />
          <span>{showPropertyGrid ? 'Native View' : 'Properties Grid'}</span>
        </button> : undefined}
        closeLabel="Close Editor"
        onClose={close}
      />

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
  </DialogWindow>
}
