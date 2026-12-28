// Unified Calm Pro modal host & Inspector Router for all PR 3C-1 Control Flow & Data Flow native editors.
// Hosted in a resizable/maximizable OS DialogWindow (`ssisEditor`) with automatic in-page fallback (z-index 800,
// below ExpressionEditorModal 900 and MenuService 30000).
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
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
import DialogFooter, { type DialogFooterConfirm } from '../../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../../popouts/DialogWindow'
import { trapFocus } from '../../trap-focus'
import { replaceDataFlowComponent } from '../canvas/DataFlowGraph'
import ConditionalSplitEditor from './ConditionalSplitEditor'
import ConstraintEditor from './ConstraintEditor'
import DerivedColumnEditor from './DerivedColumnEditor'
import {
  resolveConstraintEditorRoute,
  resolveDataFlowEditorRoute,
  resolveExecutableEditorRoute
} from './editor-router'
import {
  componentEditorSignature,
  editorTargetKey,
  editorTargetNoun,
  editorTargetScopeNoun,
  editorTargetSignature,
  executableEditorSignature
} from './editor-sync'
import ExecuteSqlEditor from './ExecuteSqlEditor'
import FlatFileEditor from './FlatFileEditor'
import GenericPropertyGrid from './GenericPropertyGrid'
import LookupEditor from './LookupEditor'
import { ForEachLoopEditor, ForLoopEditor } from './LoopEditors'
import OleDbEditor from './OleDbEditor'
import ScriptComponentEditor from './ScriptComponentEditor'
import ScriptTaskEditor from './ScriptTaskEditor'

export type SsisEditorModalTarget =
  | {
    readonly kind: 'executable'
    readonly executable: SsisExecutableDto
    readonly sessionKey?: string
    readonly forceGeneric?: boolean
    readonly deleted?: boolean
    readonly onApply: (updated: SsisExecutableDto) => boolean | void
  }
  | {
    readonly kind: 'constraint'
    readonly constraint: SsisPrecedenceConstraintDto
    readonly sessionKey?: string
    readonly fromLabel?: string
    readonly toLabel?: string
    readonly deleted?: boolean
    readonly onApply: (updated: SsisPrecedenceConstraintDto) => boolean | void
  }
  | {
    readonly kind: 'component'
    readonly component: SsisDataFlowComponentDto
    readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
    readonly sessionKey?: string
    readonly forceGeneric?: boolean
    readonly deleted?: boolean
    readonly onApply: (updated: SsisDataFlowComponentDto) => boolean | void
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
  readonly onEditScript?: (opts: SsisEditScriptRequest) => Promise<void> | void
  readonly onLinkSharedScript?: (sharedSourcePath: string) => Promise<void> | void
  readonly onPromoteScript?: () => void
  readonly onExtractProtectedScript?: () => Promise<boolean>
}

type PendingApply =
  | {
    readonly kind: 'apply'
    readonly updated: SsisExecutableDto | SsisPrecedenceConstraintDto | SsisDataFlowComponentDto
    readonly beforeCommit?: () => Promise<void>
  }
  | {
    readonly kind: 'applyAndEdit'
    readonly updated: SsisExecutableDto | SsisDataFlowComponentDto
    readonly opts: SsisEditScriptRequest
    readonly beforeCommit?: () => Promise<void>
  }

interface SelfAppliedSnapshot {
  readonly applied: SsisExecutableDto | SsisDataFlowComponentDto
  readonly beforeComponent?: SsisDataFlowComponentDto
}

function matchesSelfAppliedTarget(
  target: SsisEditorModalTarget,
  snapshot: SelfAppliedSnapshot
): boolean {
  if (target.kind === 'executable') {
    const exec = snapshot.applied as SsisExecutableDto
    return executableEditorSignature({ ...target.executable, id: exec.id, refId: exec.refId }) === executableEditorSignature(exec)
  }
  if (target.kind === 'component') {
    const comp = snapshot.applied as SsisDataFlowComponentDto
    if (!snapshot.beforeComponent) {
      return componentEditorSignature(target.component) === componentEditorSignature(comp)
    }
    const expected = replaceDataFlowComponent(
      { components: [snapshot.beforeComponent], paths: [], layout: { nodes: {}, annotations: [] } },
      { ...comp, id: snapshot.beforeComponent.id }
    ).components[0]
    return expected !== undefined && componentEditorSignature(target.component) === componentEditorSignature(expected)
  }
  return false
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
  onLinkSharedScript,
  onPromoteScript,
  onExtractProtectedScript
}: SsisEditorModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const targetKey = target.sessionKey ?? editorTargetKey(target)
  const forceGenericFlag = (target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false
  const incomingDeleted = !!target.deleted
  const incomingSig = editorTargetSignature(target)

  const [loadedKey, setLoadedKey] = useState(targetKey)
  const [loadedForceGeneric, setLoadedForceGeneric] = useState(forceGenericFlag)
  const [loadedTarget, setLoadedTarget] = useState<SsisEditorModalTarget>(target)
  const [prevIncomingDeleted, setPrevIncomingDeleted] = useState(incomingDeleted)
  const [editorVersion, setEditorVersion] = useState(0)
  const [showPropertyGrid, setShowPropertyGrid] = useState(forceGenericFlag)
  const [dirty, setDirty] = useState(false)
  const [pendingAction, setPendingAction] = useState<'close' | 'toggleView' | 'openWinForms' | null>(null)
  const [pendingApply, setPendingApply] = useState<PendingApply | null>(null)
  const [deletedNotice, setDeletedNotice] = useState(false)
  const [applyReportedDeletedTarget, setApplyReportedDeletedTarget] = useState<SsisEditorModalTarget | null>(null)
  const [committing, setCommitting] = useState(false)
  const [selfAppliedTarget, setSelfAppliedTarget] = useState<SelfAppliedSnapshot | null>(null)
  const [errorHoldSig, setErrorHoldSig] = useState<string | null>(null)
  const [errorHoldPending, setErrorHoldPending] = useState(false)
  const [commitSeq, setCommitSeq] = useState(0)
  const [commitError, setCommitError] = useState('')
  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const focusAfterReloadRef = useRef(false)
  const committingRef = useRef(false)
  const commitRunIdRef = useRef(0)
  const targetKeyRef = useRef(targetKey)
  targetKeyRef.current = targetKey
  const forceGenericRef = useRef(forceGenericFlag)
  forceGenericRef.current = forceGenericFlag
  const targetRef = useRef(target)
  targetRef.current = target
  const onEditScriptRef = useRef(onEditScript)
  onEditScriptRef.current = onEditScript

  const isActiveRun = (runId: number, runKey: string, runForceGeneric: boolean) =>
    mountedRef.current
    && commitRunIdRef.current === runId
    && targetKeyRef.current === runKey
    && forceGenericRef.current === runForceGeneric

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      commitRunIdRef.current += 1
    }
  }, [])

  useEffect(() => {
    commitRunIdRef.current += 1
    committingRef.current = false
  }, [targetKey, forceGenericFlag])

  // Clear selfAppliedTarget after any finished commit renders so an unchanged DTO signature on a failed
  // Apply & Edit Script call can never leak into a later external edit.
  useEffect(() => {
    if (!committingRef.current) {
      setSelfAppliedTarget(null)
    }
  }, [commitSeq])

  if (loadedKey !== targetKey || loadedForceGeneric !== forceGenericFlag) {
    setLoadedKey(targetKey)
    setLoadedForceGeneric(forceGenericFlag)
    setLoadedTarget(target)
    setPrevIncomingDeleted(incomingDeleted)
    setEditorVersion(0)
    setShowPropertyGrid(forceGenericFlag)
    setDirty(false)
    setPendingAction(null)
    setPendingApply(null)
    setDeletedNotice(false)
    setApplyReportedDeletedTarget(null)
    setCommitting(false)
    setSelfAppliedTarget(null)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
  } else {
    const loadedSig = editorTargetSignature(loadedTarget)
    if (prevIncomingDeleted !== incomingDeleted) {
      setPrevIncomingDeleted(incomingDeleted)
      if (!incomingDeleted) {
        setApplyReportedDeletedTarget(null)
        setDeletedNotice(false)
      }
    }
    if (!incomingDeleted && applyReportedDeletedTarget !== null && applyReportedDeletedTarget !== target) {
      setApplyReportedDeletedTarget(null)
      if (deletedNotice) setDeletedNotice(false)
    }
    if (!incomingDeleted) {
      let activeHoldSig = errorHoldSig
      if (errorHoldPending && !committing) {
        activeHoldSig = incomingSig
        setErrorHoldSig(incomingSig)
        setErrorHoldPending(false)
      } else if (errorHoldSig !== null && incomingSig !== errorHoldSig) {
        activeHoldSig = null
        setErrorHoldSig(null)
      }
      const heldForError = Boolean(commitError) || errorHoldPending || (activeHoldSig !== null && incomingSig === activeHoldSig)
      if (selfAppliedTarget) {
        if (incomingSig !== loadedSig && matchesSelfAppliedTarget(target, selfAppliedTarget)) {
          setLoadedTarget(target)
        }
        if (!committing) {
          setSelfAppliedTarget(null)
        }
      } else if (!committing && !dirty && !heldForError && !pendingApply && incomingSig !== loadedSig) {
        setLoadedTarget(target)
        setEditorVersion(v => v + 1)
        if (deletedNotice) setDeletedNotice(false)
        if (applyReportedDeletedTarget) setApplyReportedDeletedTarget(null)
        if (commitError) setCommitError('')
      } else if (!committing && incomingSig === loadedSig && pendingApply) {
        setPendingApply(null)
      }
    } else if (!committing) {
      if (pendingApply || pendingAction === 'openWinForms') {
        if (pendingApply) setPendingApply(null)
        if (pendingAction === 'openWinForms') setPendingAction(null)
        setDeletedNotice(true)
      }
    }
  }

  const applyReportedDeleted = applyReportedDeletedTarget !== null && applyReportedDeletedTarget === target
  const targetDeleted = incomingDeleted || applyReportedDeleted
  const targetDeletedRef = useRef(targetDeleted)
  targetDeletedRef.current = targetDeleted
  const loadedSig = editorTargetSignature(loadedTarget)
  const loadedSigRef = useRef(loadedSig)
  loadedSigRef.current = loadedSig
  const staleSnapshot = !targetDeleted && incomingSig !== loadedSig
  const externalChange = staleSnapshot && (dirty || errorHoldPending || errorHoldSig !== null || Boolean(commitError) || Boolean(pendingApply))

  const markDirty = useCallback((isDirty: boolean) => {
    setDirty(prev => prev || isDirty)
    if (isDirty) {
      if (!committingRef.current) setPendingApply(null)
      setErrorHoldSig(null)
      setErrorHoldPending(false)
      setCommitError('')
    }
  }, [])

  const focusFirstControl = useCallback((root: HTMLDivElement) => {
    const firstInput =
      root.querySelector<HTMLElement>('.ssis-ed-body input:not(:disabled), .ssis-ed-body select:not(:disabled), .ssis-ed-body textarea:not(:disabled)')
      ?? root.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')
      ?? root.querySelector<HTMLElement>('button:not(:disabled)')
    ;(firstInput ?? root).focus()
  }, [])

  useEffect(() => {
    if (!dialogEl) return
    focusFirstControl(dialogEl)
  }, [dialogEl, targetKey, showPropertyGrid, focusFirstControl])

  useEffect(() => {
    if (!focusAfterReloadRef.current || !dialogEl) return
    focusAfterReloadRef.current = false
    focusFirstControl(dialogEl)
  }, [dialogEl, editorVersion, focusFirstControl])

  // After the field's own handler. Drawing the editor again before it would put the old text back and lose the first character.
  const noteEdit = (event: FormEvent) => {
    const field = event.target as HTMLInputElement | null
    if (field?.type === 'search' || field?.dataset?.ssisNonDirty === 'true') return
    setDirty(true)
    if (!committingRef.current && pendingApply) setPendingApply(null)
    if (errorHoldSig !== null) setErrorHoldSig(null)
    if (errorHoldPending) setErrorHoldPending(false)
    if (commitError) setCommitError('')
  }

  const forceClose = () => {
    commitRunIdRef.current += 1
    committingRef.current = false
    setDirty(false)
    setPendingAction(null)
    setPendingApply(null)
    setDeletedNotice(false)
    setApplyReportedDeletedTarget(null)
    setCommitting(false)
    setSelfAppliedTarget(null)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
    onClose()
    returnFocusTo(returnFocus)
  }

  const requestClose = () => {
    if (committingRef.current) return
    if (dirty) {
      setPendingApply(null)
      setDeletedNotice(false)
      setCommitError('')
      setPendingAction('close')
      return
    }
    forceClose()
  }

  const requestToggleView = () => {
    if (committingRef.current) return
    if (dirty) {
      setPendingApply(null)
      setDeletedNotice(false)
      setCommitError('')
      setPendingAction('toggleView')
      return
    }
    setPendingAction(null)
    setPendingApply(null)
    setDeletedNotice(false)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
    if (!incomingDeleted && incomingSig !== loadedSig) {
      setLoadedTarget(target)
      setEditorVersion(v => v + 1)
    }
    setShowPropertyGrid(v => !v)
  }

  const requestOpenWinForms = () => {
    if (!onOpenWinForms || committingRef.current) return
    if (targetDeleted) {
      setPendingAction(null)
      setPendingApply(null)
      setCommitError('')
      setDeletedNotice(true)
      return
    }
    if (dirty) {
      setPendingApply(null)
      setDeletedNotice(false)
      setCommitError('')
      setPendingAction('openWinForms')
      return
    }
    forceClose()
    onOpenWinForms()
  }

  const confirmPendingAction = () => {
    if (committingRef.current) return
    const action = pendingAction
    setPendingAction(null)
    setPendingApply(null)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
    if (action === 'openWinForms' && targetDeleted) {
      setDeletedNotice(true)
      return
    }
    setDeletedNotice(false)
    setDirty(false)
    if (action === 'toggleView') {
      if (!incomingDeleted && incomingSig !== loadedSig) {
        setLoadedTarget(target)
        setEditorVersion(v => v + 1)
      }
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

  const invokeTargetApply = (
    updated: SsisExecutableDto | SsisPrecedenceConstraintDto | SsisDataFlowComponentDto
  ): boolean => {
    const latest = targetRef.current
    let result: boolean | void
    if (latest.kind === 'executable') {
      result = latest.onApply(updated as SsisExecutableDto)
    } else if (latest.kind === 'constraint') {
      result = latest.onApply(updated as SsisPrecedenceConstraintDto)
    } else {
      result = latest.onApply(updated as SsisDataFlowComponentDto)
    }
    return result !== false
  }

  const handleEditorApply = async (
    updated: SsisExecutableDto | SsisPrecedenceConstraintDto | SsisDataFlowComponentDto,
    beforeCommit?: () => Promise<void>
  ) => {
    if (committingRef.current) return
    if (targetDeleted) {
      setPendingAction(null)
      setPendingApply(null)
      setCommitError('')
      setDeletedNotice(true)
      return
    }
    if (staleSnapshot) {
      setPendingAction(null)
      setDeletedNotice(false)
      setCommitError('')
      setPendingApply({ kind: 'apply', updated, ...(beforeCommit ? { beforeCommit } : {}) })
      return
    }
    if (beforeCommit) {
      const runId = ++commitRunIdRef.current
      const runKey = targetKeyRef.current
      const runForceGeneric = forceGenericRef.current
      committingRef.current = true
      setCommitting(true)
      setErrorHoldSig(null)
      setErrorHoldPending(false)
      setCommitError('')
      try {
        await beforeCommit()
        if (!isActiveRun(runId, runKey, runForceGeneric)) return
        if (targetDeletedRef.current) {
          setApplyReportedDeletedTarget(targetRef.current)
          setDeletedNotice(true)
          return
        }
        if (editorTargetSignature(targetRef.current) !== loadedSigRef.current) {
          setDirty(true)
          setPendingAction(null)
          setDeletedNotice(false)
          setPendingApply({ kind: 'apply', updated })
          return
        }
        if (!invokeTargetApply(updated)) {
          setApplyReportedDeletedTarget(targetRef.current)
          setDeletedNotice(true)
          return
        }
        forceClose()
      } finally {
        if (isActiveRun(runId, runKey, runForceGeneric)) {
          committingRef.current = false
          setCommitting(false)
          setCommitSeq(s => s + 1)
        }
      }
      return
    }
    if (!invokeTargetApply(updated)) {
      setApplyReportedDeletedTarget(targetRef.current)
      setDeletedNotice(true)
      return
    }
    forceClose()
  }

  const handleEditorApplyAndEditScript = async (
    updated: SsisExecutableDto | SsisDataFlowComponentDto,
    opts: SsisEditScriptRequest,
    beforeCommit?: () => Promise<void>
  ) => {
    if (!onEditScriptRef.current || committingRef.current) return
    if (targetDeleted) {
      setPendingAction(null)
      setPendingApply(null)
      setCommitError('')
      setDeletedNotice(true)
      return
    }
    if (staleSnapshot) {
      setPendingAction(null)
      setDeletedNotice(false)
      setCommitError('')
      setPendingApply({ kind: 'applyAndEdit', updated, opts, ...(beforeCommit ? { beforeCommit } : {}) })
      return
    }
    const runId = ++commitRunIdRef.current
    const runKey = targetKeyRef.current
    const runForceGeneric = forceGenericRef.current
    committingRef.current = true
    setCommitting(true)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
    try {
      if (beforeCommit) {
        await beforeCommit()
        if (!isActiveRun(runId, runKey, runForceGeneric)) return
      }
      if (targetDeletedRef.current) {
        setApplyReportedDeletedTarget(targetRef.current)
        setDeletedNotice(true)
        return
      }
      if (editorTargetSignature(targetRef.current) !== loadedSigRef.current) {
        setDirty(true)
        setPendingAction(null)
        setDeletedNotice(false)
        setPendingApply({ kind: 'applyAndEdit', updated, opts })
        return
      }
      const beforeComp = targetRef.current.kind === 'component' ? targetRef.current.component : undefined
      setSelfAppliedTarget({ applied: updated, ...(beforeComp ? { beforeComponent: beforeComp } : {}) })
      if (!invokeTargetApply(updated)) {
        setSelfAppliedTarget(null)
        setApplyReportedDeletedTarget(targetRef.current)
        setDeletedNotice(true)
        return
      }
      setDirty(false)
      const latestEditScript = onEditScriptRef.current
      if (latestEditScript) await latestEditScript(opts)
      if (isActiveRun(runId, runKey, runForceGeneric)) forceClose()
    } catch (err) {
      if (isActiveRun(runId, runKey, runForceGeneric)) {
        setErrorHoldPending(true)
      }
      throw err
    } finally {
      if (isActiveRun(runId, runKey, runForceGeneric)) {
        committingRef.current = false
        setCommitting(false)
        setCommitSeq(s => s + 1)
      }
    }
  }

  const handleReloadLatest = () => {
    if (committingRef.current) return
    setPendingAction(null)
    setPendingApply(null)
    setErrorHoldSig(null)
    setErrorHoldPending(false)
    setCommitError('')
    if (targetDeleted) {
      setDeletedNotice(true)
      return
    }
    setDeletedNotice(false)
    focusAfterReloadRef.current = true
    setLoadedTarget(target)
    setEditorVersion(v => v + 1)
    setDirty(false)
  }

  const handleConfirmOverwrite = () => {
    const pending = pendingApply
    if (!pending || committingRef.current) return
    if (targetDeleted) {
      setPendingApply(null)
      setDeletedNotice(true)
      return
    }
    const runId = ++commitRunIdRef.current
    const runKey = targetKeyRef.current
    const runForceGeneric = forceGenericRef.current
    const run = async () => {
      committingRef.current = true
      setCommitting(true)
      setErrorHoldSig(null)
      setErrorHoldPending(false)
      setCommitError('')
      try {
        if (pending.beforeCommit) {
          await pending.beforeCommit()
          if (!isActiveRun(runId, runKey, runForceGeneric)) return
        }
        if (targetDeletedRef.current) {
          setPendingApply(null)
          setApplyReportedDeletedTarget(targetRef.current)
          setDeletedNotice(true)
          return
        }
        const latestEditScript = onEditScriptRef.current
        if (pending.kind === 'apply' || !latestEditScript) {
          if (!invokeTargetApply(pending.updated)) {
            setPendingApply(null)
            setApplyReportedDeletedTarget(targetRef.current)
            setDeletedNotice(true)
            return
          }
          setPendingApply(null)
          forceClose()
          return
        }
        const beforeComp = targetRef.current.kind === 'component' ? targetRef.current.component : undefined
        setSelfAppliedTarget({ applied: pending.updated, ...(beforeComp ? { beforeComponent: beforeComp } : {}) })
        if (!invokeTargetApply(pending.updated)) {
          setSelfAppliedTarget(null)
          setPendingApply(null)
          setApplyReportedDeletedTarget(targetRef.current)
          setDeletedNotice(true)
          return
        }
        setDirty(false)
        await latestEditScript(pending.opts)
        if (isActiveRun(runId, runKey, runForceGeneric)) {
          setPendingApply(null)
          forceClose()
        }
      } catch (err) {
        if (isActiveRun(runId, runKey, runForceGeneric)) {
          setPendingApply(null)
          setErrorHoldPending(true)
          setCommitError(err instanceof Error ? err.message : 'Could not apply changes.')
        }
      } finally {
        if (isActiveRun(runId, runKey, runForceGeneric)) {
          committingRef.current = false
          setCommitting(false)
          setCommitSeq(s => s + 1)
        }
      }
    }
    void run()
  }

  const route = loadedTarget.kind === 'executable'
    ? resolveExecutableEditorRoute(loadedTarget.executable, { forceModal: true })
    : loadedTarget.kind === 'constraint'
      ? resolveConstraintEditorRoute(loadedTarget.constraint.objectName)
      : resolveDataFlowEditorRoute(loadedTarget.component)

  const canToggleGeneric = (loadedTarget.kind === 'executable' || loadedTarget.kind === 'component') && route.isNativeEditor
  const wideModal = loadedTarget.kind === 'component'
    ? (route.editor === 'derivedColumn' || route.editor === 'lookup' || route.editor === 'conditionalSplit' || route.editor === 'scriptComponent' || route.editor === 'oleDbSource' || route.editor === 'oleDbDestination')
    : (route.editor === 'executeSql' || route.editor === 'scriptTask')
  const fixedHeightModal = !showPropertyGrid && (route.editor === 'scriptTask' || route.editor === 'scriptComponent')

  const headingTitle = showPropertyGrid ? `${route.subtitle} — Properties` : route.title
  const editorInstanceKey = `${targetKey}:v${editorVersion}`
  const liveConstraintLabels = !incomingDeleted && target.kind === 'constraint'
    ? { fromLabel: target.fromLabel, toLabel: target.toLabel }
    : loadedTarget.kind === 'constraint'
      ? { fromLabel: loadedTarget.fromLabel, toLabel: loadedTarget.toLabel }
      : { fromLabel: undefined, toLabel: undefined }
  const liveUpstreamColumns = !incomingDeleted && target.kind === 'component'
    ? target.upstreamColumns
    : loadedTarget.kind === 'component'
      ? loadedTarget.upstreamColumns
      : []

  const noun = editorTargetNoun(loadedTarget)
  const scopeNoun = editorTargetScopeNoun(loadedTarget)
  const footerConfirm: DialogFooterConfirm | null = pendingAction
    ? {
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
      }
    : deletedNotice
      ? {
          message: `This ${noun} was deleted from the ${scopeNoun}. Its changes cannot be applied.`,
          discardLabel: 'Close Editor',
          keepLabel: 'Keep Open',
          onKeep: () => setDeletedNotice(false),
          onDiscard: forceClose
        }
      : commitError
        ? {
            message: commitError,
            discardLabel: 'Close Editor',
            keepLabel: 'Keep Open',
            onKeep: () => {
              setCommitError('')
              setErrorHoldSig(null)
              setErrorHoldPending(false)
            },
            onDiscard: forceClose
          }
        : pendingApply
          ? {
              message: `This ${noun} changed elsewhere while you were editing. Overwrite those changes or reload the latest values?`,
              discardLabel: 'Overwrite',
              alternate: { label: 'Reload', onChoose: handleReloadLatest },
              keepLabel: 'Keep Editing',
              disabled: committing,
              onKeep: () => setPendingApply(null),
              onDiscard: handleConfirmOverwrite
            }
          : null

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
          } else if (deletedNotice) {
            setDeletedNotice(false)
          } else if (commitError) {
            setCommitError('')
            setErrorHoldSig(null)
            setErrorHoldPending(false)
          } else if (pendingApply && !committing) {
            setPendingApply(null)
          } else if (!committing) {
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
        disabled={committing}
        badges={<>
          <span className="ssis-pill neutral">{route.subtitle}</span>
          {loadedTarget.kind === 'component' && route.editor === 'scriptComponent' && !showPropertyGrid && (
            <span className="ssis-pill info">{loadedTarget.component.role}</span>
          )}
          {route.isNativeEditor && !showPropertyGrid && <span className="ssis-pill accent">Native Editor</span>}
          {dirty && <span className="ssis-pill warn">Unsaved</span>}
          {targetDeleted && <span className="ssis-pill err" role="status">Deleted</span>}
          {externalChange && <span className="ssis-pill warn" role="status">Changed Elsewhere</span>}
        </>}
        actions={canToggleGeneric ? <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={committing}
          title={showPropertyGrid ? 'Return to dedicated Calm Pro editor' : 'Switch to universal Property Grid'}
          onClick={requestToggleView}
        >
          <Icon name={showPropertyGrid ? route.icon : 'list-flat'} />
          <span>{showPropertyGrid ? 'Native View' : 'Properties Grid'}</span>
        </button> : undefined}
        closeLabel="Close Editor"
        onClose={requestClose}
      />

      {loadedTarget.kind === 'constraint' && <ConstraintEditor
        key={editorInstanceKey}
        constraint={loadedTarget.constraint}
        fromLabel={liveConstraintLabels.fromLabel}
        toLabel={liveConstraintLabels.toLabel}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      />}

      {loadedTarget.kind === 'executable' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${editorInstanceKey}:grid`}
        mode="executable"
        executable={loadedTarget.executable}
        connections={connections}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'executeSql' ? <ExecuteSqlEditor
        key={editorInstanceKey}
        executable={loadedTarget.executable}
        projectId={projectId}
        packageId={packageId}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
        onOpenInSqlWorkbench={onOpenInSqlWorkbench}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'scriptTask' ? <ScriptTaskEditor
        key={editorInstanceKey}
        executable={loadedTarget.executable}
        projectId={projectId}
        packageId={packageId}
        trusted={trusted}
        availableVariables={availableVariables}
        sharedScripts={sharedScripts}
        initialTier={initialScriptTier}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onApplyAndEditScript={onEditScript ? handleEditorApplyAndEditScript : undefined}
        deferBeforeCommit
        onLinkSharedScript={onLinkSharedScript}
        onPromoteScript={onPromoteScript}
        onExtractProtectedScript={onExtractProtectedScript}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={winFormsDisabledReason}
      /> : route.editor === 'forLoop' ? <ForLoopEditor
        key={editorInstanceKey}
        executable={loadedTarget.executable}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : <ForEachLoopEditor
        key={editorInstanceKey}
        executable={loadedTarget.executable}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      />)}

      {loadedTarget.kind === 'component' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${editorInstanceKey}:grid`}
        mode="component"
        component={loadedTarget.component}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : route.editor === 'derivedColumn' ? <DerivedColumnEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : route.editor === 'lookup' ? <LookupEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : route.editor === 'conditionalSplit' ? <ConditionalSplitEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : route.editor === 'scriptComponent' ? <ScriptComponentEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        connections={connections}
        projectId={projectId}
        packageId={packageId}
        trusted={trusted}
        availableVariables={availableVariables}
        sharedScripts={sharedScripts}
        hasConnectedPaths={hasConnectedPaths}
        initialTier={initialScriptTier}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onApplyAndEditScript={onEditScript ? handleEditorApplyAndEditScript : undefined}
        deferBeforeCommit
        onLinkSharedScript={onLinkSharedScript}
        onPromoteScript={onPromoteScript}
        onCancel={requestClose}
      /> : (route.editor === 'oleDbSource' || route.editor === 'oleDbDestination') ? <OleDbEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      /> : <FlatFileEditor
        key={editorInstanceKey}
        component={loadedTarget.component}
        upstreamColumns={liveUpstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={handleEditorApply}
        onCancel={requestClose}
      />)}

      {/* Shown in place of the open editor's own footer, which the style sheet hides meanwhile. */}
      {footerConfirm && <DialogFooter
        className="ssis-ed-confirm"
        confirm={footerConfirm}
      />}
    </div>
  </DialogWindow>
}
