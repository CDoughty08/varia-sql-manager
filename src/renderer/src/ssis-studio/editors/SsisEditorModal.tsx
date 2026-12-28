// Unified Calm Pro modal host & Inspector Router for all PR 3C-1 Control Flow & Data Flow native editors.
// Hosted in a resizable/maximizable OS DialogWindow (`ssisEditor`) with automatic in-page fallback (z-index 800,
// below ExpressionEditorModal 900 and MenuService 30000).
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import type {
  SsisScriptComponentRole,
  SsisScriptNuGetPackageRef,
  SsisScriptSharedLibraryRef,
  SsisScriptTier,
  SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import DialogFooter from '../../kit/DialogFooter'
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
import type { SsisNameProblem } from './ObjectNameField'
import OleDbEditor from './OleDbEditor'
import ScriptComponentEditor from './ScriptComponentEditor'
import ScriptTaskEditor from './ScriptTaskEditor'

export type SsisEditorModalTarget =
  | {
    readonly kind: 'executable'
    readonly executable: SsisExecutableDto
    readonly forceGeneric?: boolean
    readonly nameProblem?: SsisNameProblem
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
    readonly nameProblem?: SsisNameProblem
    readonly onApply: (updated: SsisDataFlowComponentDto) => void
  }

export interface SsisScriptVariableOption {
  readonly name: string
  readonly dataType?: string
  readonly readOnly?: boolean
}

export interface SsisEditScriptRequest {
  readonly tier?: SsisScriptTier
  readonly initialPackages?: readonly SsisScriptNuGetPackageRef[]
  readonly initialSharedLibraries?: readonly SsisScriptSharedLibraryRef[]
  readonly role?: SsisScriptComponentRole
}

export interface SsisEditorModalProps {
  readonly target: SsisEditorModalTarget
  readonly projectId?: string
  readonly packageId: string
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onClose: () => void
  readonly onOpenInSqlWorkbench?: (conn: SsisConnectionManagerView, initialSql?: string) => Promise<void>
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
  readonly trusted?: boolean
  readonly availableVariables?: readonly SsisScriptVariableOption[]
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly hasConnectedPaths?: boolean
  readonly initialScriptTier?: SsisScriptTier
  /** `itemId` is the task or component as it was just applied. */
  readonly onEditScript?: (opts: SsisEditScriptRequest, itemId: string) => Promise<void> | void
  readonly onLinkSharedTaskScript?: (sharedSourcePath: string) => Promise<SsisExecutableDto>
  readonly onLinkSharedComponentScript?: (sharedSourcePath: string) => Promise<SsisDataFlowComponentDto>
  readonly onPromoteScript?: () => void
  readonly onExtractProtectedScript?: () => Promise<boolean>
}

export default function SsisEditorModal({
  target,
  projectId,
  packageId,
  connections,
  onClose,
  onOpenInSqlWorkbench,
  onOpenWinForms,
  winFormsDisabledReason,
  trusted = false,
  availableVariables,
  sharedScripts,
  hasConnectedPaths,
  initialScriptTier,
  onEditScript,
  onLinkSharedTaskScript,
  onLinkSharedComponentScript,
  onPromoteScript,
  onExtractProtectedScript
}: SsisEditorModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const targetKey = target.kind === 'executable'
    ? `exec:${target.executable.id || target.executable.refId}`
    : target.kind === 'constraint'
      ? `pc:${target.constraint.id || target.constraint.refId}`
      : `comp:${target.component.id || target.component.refId}`

  const [showPropertyGrid, setShowPropertyGrid] = useState(
    (target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false
  )
  const [edited, setEdited] = useState(false)
  /** A shared script is chosen that Apply still has to link; choosing another one takes this back. */
  const [linkPending, setLinkPending] = useState(false)
  const dirty = edited || linkPending
  const [pendingAction, setPendingAction] = useState<'close' | 'toggleView' | 'openWinForms' | null>(null)
  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    setShowPropertyGrid((target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false)
    setEdited(false)
    setPendingAction(null)
  }, [targetKey, target.kind === 'executable' || target.kind === 'component' ? target.forceGeneric : false])

  const markDirty = useCallback((isDirty: boolean) => {
    setEdited(prev => prev || isDirty)
  }, [])

  useEffect(() => {
    if (!dialogEl) return
    const firstInput =
      dialogEl.querySelector<HTMLElement>('.ssis-ed-body input:not(:disabled), .ssis-ed-body select:not(:disabled), .ssis-ed-body textarea:not(:disabled)')
      ?? dialogEl.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')
      ?? dialogEl.querySelector<HTMLElement>('button:not(:disabled)')
    ;(firstInput ?? dialogEl).focus()
  }, [dialogEl, targetKey, showPropertyGrid])

  // After the field's own handler. Drawing the editor again before it would put the old text back and lose the first character.
  const noteEdit = (event: FormEvent) => {
    const field = event.target as HTMLInputElement | null
    if (field?.type === 'search' || field?.dataset?.ssisNonDirty === 'true') return
    setEdited(true)
  }

  const forceClose = () => {
    setEdited(false)
    setPendingAction(null)
    onClose()
    returnFocusTo(returnFocus)
  }

  /** Linking a shared script has already saved the package with it, so without another change there is nothing left to apply. */
  const applyScript = (updated: SsisExecutableDto | SsisDataFlowComponentDto) => {
    if (edited && target.kind !== 'constraint') (target.onApply as (item: typeof updated) => void)(updated)
    forceClose()
  }

  const requestClose = () => {
    if (dirty) {
      setPendingAction('close')
      return
    }
    forceClose()
  }

  const requestToggleView = () => {
    if (dirty) {
      setPendingAction('toggleView')
      return
    }
    setShowPropertyGrid(v => !v)
  }

  const requestOpenWinForms = () => {
    if (!onOpenWinForms) return
    if (dirty) {
      setPendingAction('openWinForms')
      return
    }
    forceClose()
    onOpenWinForms()
  }

  const confirmPendingAction = () => {
    const action = pendingAction
    setPendingAction(null)
    setEdited(false)
    if (action === 'toggleView') {
      setShowPropertyGrid(v => !v)
    } else if (action === 'openWinForms') {
      onClose()
      returnFocusTo(returnFocus)
      onOpenWinForms?.()
    } else if (action === 'close') {
      onClose()
      returnFocusTo(returnFocus)
    }
  }

  const route = target.kind === 'executable'
    ? resolveExecutableEditorRoute(target.executable, { forceModal: true })
    : target.kind === 'constraint'
      ? resolveConstraintEditorRoute(target.constraint.objectName)
      : resolveDataFlowEditorRoute(target.component)

  const canToggleGeneric = (target.kind === 'executable' || target.kind === 'component') && route.isNativeEditor
  const wideModal = target.kind === 'component'
    ? (route.editor === 'derivedColumn' || route.editor === 'lookup' || route.editor === 'conditionalSplit' || route.editor === 'scriptComponent' || route.editor === 'oleDbSource' || route.editor === 'oleDbDestination')
    : (route.editor === 'executeSql' || route.editor === 'scriptTask')
  const fixedHeightModal = !showPropertyGrid && (route.editor === 'scriptTask' || route.editor === 'scriptComponent')

  const headingTitle = showPropertyGrid ? `${route.subtitle} — Properties` : route.title

  return <DialogWindow
    kind="ssisEditor"
    title={headingTitle}
    backdropClassName="ssis-editor-backdrop"
    onBackdropMouseDown={requestClose}
    onClose={requestClose}
  >
    <div
      ref={setDialogEl}
      className={`connection-modal ssis-editor-modal${wideModal ? ' is-wide' : ''}${fixedHeightModal ? ' is-fixed-height' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-editor-modal-title"
      tabIndex={-1}
      onInput={noteEdit}
      onChange={noteEdit}
      onKeyDown={event => {
        trapFocus(event)
        if (event.defaultPrevented) return
        if (event.key === 'Escape' || closesDialogWindow(event, platform)) {
          event.preventDefault()
          event.stopPropagation()
          if (pendingAction) {
            setPendingAction(null)
          } else {
            requestClose()
          }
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
          {target.kind === 'component' && route.editor === 'scriptComponent' && !showPropertyGrid && (
            <span className="ssis-pill info">{target.component.role}</span>
          )}
          {route.isNativeEditor && !showPropertyGrid && <span className="ssis-pill accent">Native Editor</span>}
          {dirty && <span className="ssis-pill warn">Unsaved</span>}
        </>}
        actions={canToggleGeneric ? <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          title={showPropertyGrid ? 'Return to dedicated Calm Pro editor' : 'Switch to universal Property Grid'}
          onClick={requestToggleView}
        >
          <Icon name={showPropertyGrid ? route.icon : 'list-flat'} />
          <span>{showPropertyGrid ? 'Native View' : 'Properties Grid'}</span>
        </button> : undefined}
        closeLabel="Close Editor"
        onClose={requestClose}
      />

      {target.kind === 'constraint' && <ConstraintEditor
        key={targetKey}
        constraint={target.constraint}
        fromLabel={target.fromLabel}
        toLabel={target.toLabel}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      />}

      {target.kind === 'executable' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${targetKey}:grid`}
        mode="executable"
        executable={target.executable}
        nameProblem={target.nameProblem}
        connections={connections}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'executeSql' ? <ExecuteSqlEditor
        key={targetKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        connections={connections}
        availableVariables={availableVariables}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
        onOpenInSqlWorkbench={onOpenInSqlWorkbench}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'scriptTask' ? <ScriptTaskEditor
        key={targetKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        trusted={trusted}
        availableVariables={availableVariables}
        sharedScripts={sharedScripts}
        initialTier={initialScriptTier}
        onDirtyChange={markDirty}
        onApply={applyScript}
        onApplyAndEditScript={onEditScript ? async (updated, opts) => {
          target.onApply(updated)
          setEdited(false)
          await onEditScript(opts, updated.id)
          forceClose()
        } : undefined}
        onLinkPendingChange={setLinkPending}
        onLinkSharedScript={onLinkSharedTaskScript}
        onPromoteScript={onPromoteScript}
        onExtractProtectedScript={onExtractProtectedScript}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'forLoop' ? <ForLoopEditor
        key={targetKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : <ForEachLoopEditor
        key={targetKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        availableVariables={availableVariables}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      />)}

      {target.kind === 'component' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${targetKey}:grid`}
        mode="component"
        component={target.component}
        nameProblem={target.nameProblem}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : route.editor === 'derivedColumn' ? <DerivedColumnEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : route.editor === 'lookup' ? <LookupEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : route.editor === 'conditionalSplit' ? <ConditionalSplitEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : route.editor === 'scriptComponent' ? <ScriptComponentEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        projectId={projectId}
        packageId={packageId}
        trusted={trusted}
        availableVariables={availableVariables}
        sharedScripts={sharedScripts}
        hasConnectedPaths={hasConnectedPaths}
        initialTier={initialScriptTier}
        onDirtyChange={markDirty}
        onApply={applyScript}
        onApplyAndEditScript={onEditScript ? async (updated, opts) => {
          target.onApply(updated)
          setEdited(false)
          await onEditScript(opts, updated.id)
          forceClose()
        } : undefined}
        onLinkPendingChange={setLinkPending}
        onLinkSharedScript={onLinkSharedComponentScript}
        onPromoteScript={onPromoteScript}
        onCancel={requestClose}
      /> : (route.editor === 'oleDbSource' || route.editor === 'oleDbDestination') ? <OleDbEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      /> : <FlatFileEditor
        key={targetKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => { target.onApply(updated); forceClose() }}
        onCancel={requestClose}
      />)}

      {/* Shown in place of the open editor's own footer, which the style sheet hides meanwhile. */}
      {pendingAction && <DialogFooter
        className="ssis-ed-confirm"
        confirm={{
          message: pendingAction === 'toggleView'
            ? 'Switching views discards your unsaved changes.'
            : pendingAction === 'openWinForms'
              ? 'Opening the native SSIS editor discards your unsaved changes.'
              : 'Closing discards your unsaved changes.',
          discardLabel: pendingAction === 'toggleView'
            ? 'Discard & Switch'
            : pendingAction === 'openWinForms'
              ? 'Discard & Open WinForms'
              : 'Discard & Close',
          onKeep: () => setPendingAction(null),
          onDiscard: confirmPendingAction
        }}
      />}
    </div>
  </DialogWindow>
}
