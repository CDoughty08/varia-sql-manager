// Unified Calm Pro modal host & Inspector Router for all PR 3C-1 Control Flow & Data Flow native editors.
// Hosted in a resizable/maximizable OS DialogWindow (`ssisEditor`) with automatic in-page fallback (z-index 800,
// below ExpressionEditorModal 900 and MenuService 30000).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { pageTitle } from '../../../../shared/page-title'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import { openExpressionEditor, type SsisExpressionEditorControl } from '../../../../shared/ssis-studio/expression-hook'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import type { OleDbDestinationTarget } from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPrecedenceConstraintDto } from '../../../../shared/ssis-studio/graph'
import type {
  SsisScriptComponentRole,
  SsisScriptNuGetPackageRef,
  SsisScriptSharedLibraryRef,
  SsisScriptTier,
  SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import { focusToReturn, returnFocusTo } from '../../core/focus'
import { windows } from '../../core/windows'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'
import DialogFooter from '../../kit/DialogFooter'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../../popouts/DialogWindow'
import { trapFocus } from '../../trap-focus'
import { ssisEditorDirtyDocPrefix } from '../services/changed-files'
import type { ScriptEditorOutcome } from './script-editor-runs'
import ConditionalSplitEditor from './ConditionalSplitEditor'
import ConstraintEditor from './ConstraintEditor'
import DerivedColumnEditor from './DerivedColumnEditor'
import {
  SsisEditorApplyContext,
  SsisEditorExpressionContext,
  SsisEditorItemVersionContext,
  type SsisEditorApplyHandler,
  type SsisEditorApplyRegistrar,
  type SsisEditorLeaving,
  type SsisExpressionOpener
} from './editor-apply-context'
import { same } from './editor-merge'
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

/**
 * Lays the editor's changes over the item. `opened` is what the editor would have applied without an edit, or what it applied
 * last (`editor-merge.ts`). `false` when the item is no longer there to take them.
 */
type ApplyResult = boolean | 'notLoaded' | void
type ApplyItem<T> = (updated: T, opened: T) => ApplyResult

interface ShownExecutable {
  readonly executable: SsisExecutableDto
}
interface ShownConstraint {
  readonly constraint: SsisPrecedenceConstraintDto
  readonly fromLabel?: string
  readonly toLabel?: string
}
interface ShownComponent {
  readonly component: SsisDataFlowComponentDto
  readonly destinationTarget?: OleDbDestinationTarget
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
}
type ShownItem = ShownExecutable | ShownConstraint | ShownComponent

export type SsisEditorModalTarget = {
  /** Counts the times an item was opened in this window. The form belongs to one opening, as `onApply` does. */
  readonly opening?: number
  /** The item as it is now, or nothing while it is gone or not loaded. An editor without changes follows it. */
  readonly current?: () => ShownItem | undefined
  /** The form took over the item from `current()`, so the changes handed to `onApply` are made to that item from now on. */
  readonly onFollow?: () => void
} & (
  | ShownExecutable & {
    readonly kind: 'executable'
    readonly forceGeneric?: boolean
    readonly nameProblem?: SsisNameProblem
    readonly onApply: ApplyItem<SsisExecutableDto>
  }
  | ShownConstraint & {
    readonly kind: 'constraint'
    readonly onApply: ApplyItem<SsisPrecedenceConstraintDto>
  }
  | ShownComponent & {
    readonly kind: 'component'
    readonly forceGeneric?: boolean
    readonly nameProblem?: SsisNameProblem
    readonly onApply: ApplyItem<SsisDataFlowComponentDto>
  }
)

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

export interface SsisOpenWinFormsHooks {
  readonly onOpeningStarted?: () => void
  readonly ignoreDirtyDocId?: string
}

export interface SsisEditorModalProps {
  readonly target: SsisEditorModalTarget
  readonly projectId?: string
  readonly packageId: string
  readonly connections: readonly SsisConnectionManagerView[]
  readonly onClose: () => void
  readonly onOpenInSqlWorkbench?: (conn: SsisConnectionManagerView, initialSql?: string) => Promise<void>
  readonly onOpenWinForms?: (hooks?: SsisOpenWinFormsHooks) => Promise<void> | void
  readonly winFormsDisabledReason?: string
  readonly winFormsOpening?: boolean
  readonly trusted?: boolean
  readonly availableVariables?: readonly SsisScriptVariableOption[]
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly hasConnectedPaths?: boolean
  readonly initialScriptTier?: SsisScriptTier
  readonly onEditScript?: (opts: SsisEditScriptRequest) => Promise<void> | void
  readonly onLinkSharedTaskScript?: (sharedSourcePath: string, isOpen: () => boolean) => Promise<SsisExecutableDto>
  readonly onLinkSharedComponentScript?: (sharedSourcePath: string, isOpen: () => boolean) => Promise<SsisDataFlowComponentDto>
  readonly onPromoteScript?: () => void
  readonly onExtractProtectedScript?: () => Promise<boolean>
}

type EditorItem = SsisExecutableDto | SsisDataFlowComponentDto | SsisPrecedenceConstraintDto
interface AppliedItem { readonly from: EditorItem; readonly item: EditorItem }

const itemOf = (target: SsisEditorModalTarget): EditorItem =>
  target.kind === 'executable' ? target.executable : target.kind === 'constraint' ? target.constraint : target.component

/** What `applied` made of the target's item, for a view opened after that. */
function withApplied(target: SsisEditorModalTarget, applied: AppliedItem | null): SsisEditorModalTarget {
  if (applied?.from !== itemOf(target)) return target
  if (target.kind === 'executable') return { ...target, executable: applied.item as SsisExecutableDto }
  if (target.kind === 'component') return { ...target, component: applied.item as SsisDataFlowComponentDto }
  return target
}

const neverChanges = () => () => {}

const firstField = (dialog: HTMLElement): HTMLElement =>
  dialog.querySelector<HTMLElement>('.ssis-ed-body input:not(:disabled), .ssis-ed-body select:not(:disabled), .ssis-ed-body textarea:not(:disabled)')
  ?? dialog.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')
  ?? dialog.querySelector<HTMLElement>('button:not(:disabled)')
  ?? dialog

export default function SsisEditorModal({
  target: given,
  projectId,
  packageId,
  connections,
  onClose,
  onOpenInSqlWorkbench,
  onOpenWinForms,
  winFormsDisabledReason,
  winFormsOpening = false,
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
  const ssisStudio = workbench?.ssisStudio
  const platform = workbench?.platform ?? 'win32'
  const packageLinks = ssisStudio?.packageLinks
  const linking = useSyncExternalStore(packageLinks?.subscribe ?? neverChanges, () => packageLinks?.isLocked(packageId) ?? false)
  const [returnFocus] = useState(focusToReturn)
  // What an apply that left the editor open handed over: the other view starts from it, the one that is open already has it.
  const appliedItemRef = useRef<AppliedItem | null>(null)
  const [shownItem, setShownItem] = useState<AppliedItem | null>(null)
  // A renamed component gets another id, under which the designer does not know this editor.
  const givenItem = itemOf(given)
  const targetKey = `${given.kind === 'executable' ? 'exec' : given.kind === 'constraint' ? 'pc' : 'comp'}:${givenItem.id || givenItem.refId}`
  const opening = given.opening ?? 0
  const formKey = `${targetKey}:${opening}`
  // The item as the form last took it over, after a change made to it elsewhere.
  const [followed, setFollowed] = useState<{ readonly formKey: string; readonly version: number; readonly item: ShownItem } | null>(null)
  const source = followed?.formKey === formKey ? { ...given, ...followed.item } as SsisEditorModalTarget : given
  const target = withApplied(source, shownItem)
  const editorDocId = `${ssisEditorDirtyDocPrefix(packageId)}${targetKey}`

  const forceGenericFlag = (target.kind === 'executable' || target.kind === 'component') ? !!target.forceGeneric : false
  const dirtyScopeKey = `${editorDocId}:${forceGenericFlag}`

  const [showPropertyGrid, setShowPropertyGrid] = useState(forceGenericFlag)
  const [dirtyState, setDirtyState] = useState<{ readonly scopeKey: string; readonly revision: number } | null>(null)
  // An open Expression Editor holds text of this editor: 0 while that is as it was, otherwise the revision of its last edit.
  const [expressionRevision, setExpressionRevision] = useState(0)
  const lastRevisionRef = useRef(0)
  // A shared script is chosen that Apply still has to link; choosing another one takes this back.
  const [linkRevision, setLinkRevision] = useState(0)
  const editRevision = dirtyState?.scopeKey === dirtyScopeKey ? dirtyState.revision : 0
  const editedRef = useRef(false)
  editedRef.current = editRevision > 0
  const dirtyRevision = Math.max(editRevision, expressionRevision, linkRevision)
  const dirty = dirtyRevision > 0
  const shownRef = useRef<{ readonly formKey: string; readonly dirty: boolean } | null>(null)
  shownRef.current = { formKey, dirty }
  // An expression asked for belongs to the item as it was then, until the form has the answer.
  const awaitedRef = useRef(0)
  const [, setAwaitedDone] = useState(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [raiseSeq, setRaiseSeq] = useState(0)
  const [pendingAction, setPendingAction] = useState<'close' | 'toggleView' | 'openWinForms' | 'gone' | 'notLoaded' | 'linking' | null>(null)
  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null)

  const applyHandlerRef = useRef<SsisEditorApplyHandler | null>(null)
  const onAttemptRef = useRef<(() => void) | undefined>(undefined)
  const leavingRef = useRef<SsisEditorLeaving | undefined>(undefined)
  const openedRef = useRef<unknown>(undefined)
  const appliedRef = useRef(false)
  const expressionRef = useRef<{ readonly control: SsisExpressionEditorControl; changed: boolean } | null>(null)
  const committedFieldRef = useRef<HTMLElement | null>(null)
  const dirtyScopeKeyRef = useRef(dirtyScopeKey)
  dirtyScopeKeyRef.current = dirtyScopeKey
  const dirtyDisposerRef = useRef<{
    readonly id: string
    readonly revision: number
    readonly name: string
    readonly projectId: string | undefined
    dispose(): void
  } | null>(null)

  const registerApply = useCallback<SsisEditorApplyRegistrar>((handler, opened, onAttempt, leaving) => {
    applyHandlerRef.current = handler
    onAttemptRef.current = onAttempt
    leavingRef.current = leaving
    openedRef.current = opened
    return () => {
      if (applyHandlerRef.current === handler) applyHandlerRef.current = null
    }
  }, [])

  const clearDirtyRegistration = useCallback(() => {
    if (dirtyDisposerRef.current) {
      dirtyDisposerRef.current.dispose()
      dirtyDisposerRef.current = null
    }
  }, [])

  const openExpression = useCallback<SsisExpressionOpener>(async request => {
    let mine: typeof expressionRef.current = null
    const isOpen = () => mine !== null && expressionRef.current === mine
    awaitedRef.current++
    try {
      return await openExpressionEditor(request, {
        opened: control => { expressionRef.current = mine = { control, changed: false } },
        edited: changed => {
          if (!mine || !isOpen()) return
          mine.changed = changed
          setExpressionRevision(changed ? ++lastRevisionRef.current : 0)
        }
      })
    } finally {
      if (isOpen()) {
        expressionRef.current = null
        setExpressionRevision(0)
      }
      // The form takes the expression after this returns.
      setTimeout(() => {
        awaitedRef.current--
        setAwaitedDone(n => n + 1)
      })
    }
  }, [])

  const closeExpression = useCallback(() => {
    const open = expressionRef.current
    expressionRef.current = null
    setExpressionRevision(0)
    open?.control.close()
  }, [])
  useEffect(() => closeExpression, [closeExpression])

  /** Applying closes this editor, after which an expression still being written would have nowhere to go. */
  const waitsForExpression = (): boolean => {
    if (!expressionRef.current?.changed) return false
    expressionRef.current.control.raise()
    return true
  }

  const clearDirtyState = useCallback(() => {
    clearDirtyRegistration()
    setDirtyState(null)
    setLinkRevision(0)
    closeExpression()
  }, [clearDirtyRegistration, closeExpression])

  useEffect(() => {
    setShowPropertyGrid(forceGenericFlag)
    clearDirtyState()
    setPendingAction(null)
  }, [formKey, forceGenericFlag, clearDirtyState])

  const bumpDirty = useCallback(() => {
    const scopeKey = dirtyScopeKeyRef.current
    setDirtyState({ scopeKey, revision: ++lastRevisionRef.current })
  }, [])

  const markDirty = useCallback((isDirty: boolean) => {
    if (isDirty) bumpDirty()
  }, [bumpDirty])

  const noteLinkPending = useCallback((pending: boolean) => {
    setLinkRevision(pending ? ++lastRevisionRef.current : 0)
  }, [])

  useEffect(() => {
    if (!dialogEl) return
    firstField(dialogEl).focus()
  }, [dialogEl, formKey, showPropertyGrid])

  /** Set while this editor links a script itself, which is then the rest of its own Apply. */
  const linkingRef = useRef(false)
  /** Whether this editor was kept waiting for a link, during which the user may have gone on in another window or program. */
  const waitedRef = useRef(false)
  const raisesOpenerRef = useRef(true)
  const linkItself = <T,>(link: ((sharedSourcePath: string, isOpen: () => boolean) => Promise<T>) | undefined) => link && (async (sharedSourcePath: string, isOpen: () => boolean): Promise<T> => {
    linkingRef.current = true
    waitedRef.current = true
    try { return await link(sharedSourcePath, isOpen) }
    finally { linkingRef.current = false }
  })
  /** Whether the package cannot be changed now, because a shared script is being linked in it. This window then says so until the link ends. */
  const refuseEdit = (): boolean => {
    const links = ssisStudio?.packageLinks
    if (!links?.isLocked(packageId)) return false
    setPendingAction('linking')
    void (async () => {
      while (links.isLocked(packageId)) await links.whenFree(packageId)
      setPendingAction(action => action === 'linking' ? null : action)
    })()
    return true
  }

  // The modal guard may have put the focus on the dialog itself once its field lost it, which is no place to type.
  const returnToField = () => {
    if (!dialogEl) return
    const active = dialogEl.ownerDocument.activeElement
    if (active !== dialogEl && dialogEl.contains(active)) return
    const committed = committedFieldRef.current
    ;(committed?.isConnected && dialogEl.contains(committed) ? committed : firstField(dialogEl)).focus()
  }
  const returnToFieldRef = useRef(returnToField)
  returnToFieldRef.current = returnToField

  useEffect(() => {
    if (raiseSeq > 0) returnToFieldRef.current()
  }, [raiseSeq, dialogEl])

  // The Properties pane and the canvas may change the item while its editor is open. One without changes shows them at once,
  // in the open form, whose tab, focus and filters stay (`useItemState`). One with changes keeps them, and applying lays them
  // over the item as it is then. Before the next event, so that no edit comes between the look at `dirty` and the new item.
  // While a shared script is linked in the package the item is not settled; the end of the link draws this again.
  useLayoutEffect(() => {
    if (dirty || linking || awaitedRef.current > 0) return
    const now = given.current?.()
    if (!now || same(now, Object.fromEntries(Object.keys(now).map(key => [key, source[key as keyof typeof source]])))) return
    given.onFollow?.()
    setFollowed(last => ({ formKey, version: (last?.version ?? 0) + 1, item: now }))
  })

  // The question may have come after its field gave up the focus for a save, which leaves the footer no field to give it back to.
  const askedRef = useRef(false)
  useEffect(() => {
    if (askedRef.current && !pendingAction) returnToFieldRef.current()
    askedRef.current = !!pendingAction
  }, [pendingAction])

  // After the field's own handler. Drawing the editor again before it would put the old text back and lose the first character.
  const noteEdit = (event: FormEvent) => {
    const field = event.target as HTMLInputElement | null
    if (field?.type === 'search' || field?.dataset?.ssisNonDirty === 'true') return
    bumpDirty()
  }

  /** Closes the editor. After a wait, what the user went on to meanwhile keeps the focus, and no window comes in front of it. */
  const closeEditor = () => {
    const page = windows.activeDocument(), active = page?.activeElement
    const here = !!page && page === dialogEl?.ownerDocument
    const elsewhere = !!active && active !== page?.body && active !== returnFocus && !dialogEl?.contains(active)
    raisesOpenerRef.current = !waitedRef.current || (here && !elsewhere && page.hasFocus())
    const returns = raisesOpenerRef.current || (!elsewhere && (here || returnFocus?.ownerDocument === page))
    onClose()
    if (returns) returnFocusTo(returnFocus, undefined, { raise: raisesOpenerRef.current })
  }
  const forceClose = () => {
    clearDirtyState()
    setPendingAction(null)
    closeEditor()
  }
  const forceCloseRef = useRef(forceClose)
  forceCloseRef.current = forceClose

  const requestClose = () => {
    if (dirty) {
      setPendingAction('close')
      return
    }
    forceClose()
  }

  const toggleView = () => {
    setShownItem(appliedItemRef.current)
    setShowPropertyGrid(v => !v)
  }

  const requestToggleView = () => {
    if (refuseEdit()) return
    if (dirty) {
      setPendingAction('toggleView')
      return
    }
    closeExpression()
    toggleView()
  }

  const [openingWinFormsLocal, setOpeningWinFormsLocal] = useState(false)
  const openingWinFormsRef = useRef(false)
  const openingWinForms = winFormsOpening || openingWinFormsLocal
  const effectiveWinFormsDisabledReason = openingWinForms
    ? 'Opening the Windows SSIS editor…'
    : winFormsDisabledReason

  const launchWinForms = (discardOnOpen = false) => {
    if (!onOpenWinForms || openingWinFormsRef.current) return
    openingWinFormsRef.current = true
    setOpeningWinFormsLocal(true)
    let handshakeSignaled = false
    const onOpeningStarted = () => {
      handshakeSignaled = true
      if (discardOnOpen) clearDirtyState()
      if (mountedRef.current) forceCloseRef.current()
    }
    try {
      const result = onOpenWinForms({
        onOpeningStarted,
        ...(discardOnOpen ? { ignoreDirtyDocId: editorDocId } : {})
      })
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).finally(() => {
          openingWinFormsRef.current = false
          if (mountedRef.current) setOpeningWinFormsLocal(false)
        })
      } else {
        openingWinFormsRef.current = false
        if (mountedRef.current) {
          setOpeningWinFormsLocal(false)
          if (!handshakeSignaled) {
            if (discardOnOpen) clearDirtyState()
            forceCloseRef.current()
          }
        }
      }
    } catch {
      openingWinFormsRef.current = false
      if (mountedRef.current) setOpeningWinFormsLocal(false)
    }
  }

  const requestOpenWinForms = () => {
    if (!onOpenWinForms || openingWinFormsRef.current || refuseEdit()) return
    if (dirty) {
      setPendingAction('openWinForms')
      return
    }
    launchWinForms(false)
  }

  const confirmPendingAction = () => {
    const action = pendingAction
    setPendingAction(null)
    if (action === 'openWinForms') {
      launchWinForms(true)
      return
    }
    clearDirtyState()
    if (action === 'toggleView') {
      toggleView()
    } else if (action === 'close' || action === 'gone' || action === 'notLoaded' || action === 'linking') {
      closeEditor()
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

  const headingTitle = showPropertyGrid ? pageTitle('Properties', route.subtitle) : route.title
  const rawDirtyDocName = showPropertyGrid || !route.subtitle || route.subtitle === headingTitle || headingTitle.startsWith(route.subtitle)
    ? headingTitle
    : `${route.subtitle} (${headingTitle})`
  const dirtyDocName = rawDirtyDocName.slice(0, 240)

  // Some fields hand over their text only when they lose the focus, which counts as an edit: before the question, not during it.
  const commitFocusedField = () => {
    const active = dialogEl?.ownerDocument.activeElement as HTMLElement | null | undefined
    if (!active || active === dialogEl || !dialogEl?.contains(active) || typeof active.blur !== 'function') return
    flushSync(() => { active.blur() })
    committedFieldRef.current = active
  }
  const prepareForQuestion = () => {
    committedFieldRef.current = null
    // A field that refuses its text goes back to the last good one when left: that is for the user to see.
    if (!dialogEl?.querySelector('[aria-invalid="true"]')) commitFocusedField()
  }
  const prepareForQuestionRef = useRef(prepareForQuestion)
  prepareForQuestionRef.current = prepareForQuestion

  /** Whether a field has a value it cannot have. If so, the window comes forward with the focus in that field. */
  const showInvalidField = (): boolean => {
    const invalid = [...dialogEl?.querySelectorAll<HTMLElement>('[aria-invalid="true"]') ?? []]
    if (!invalid.length) return false
    const field = invalid.find(item => item === item.ownerDocument.activeElement) ?? invalid[0]!
    field.focus()
    const message = field.getAttribute('aria-describedby')
    if (message) field.ownerDocument.getElementById(message)?.scrollIntoView?.({ block: 'nearest' })
    setRaiseSeq(n => n + 1)
    return true
  }

  const applyFromCloseGuard = async (): Promise<boolean> => {
    flushSync(() => onAttemptRef.current?.())
    if (waitsForExpression() || showInvalidField()) return false
    commitFocusedField()
    if (showInvalidField()) return false
    while (!linkingRef.current && ssisStudio?.packageLinks?.isLocked(packageId)) {
      waitedRef.current = true
      await ssisStudio.packageLinks.whenFree(packageId)
      if (!mountedRef.current) return true
    }
    const handler = applyHandlerRef.current
    if (!handler) {
      setRaiseSeq(n => n + 1)
      return false
    }
    appliedRef.current = false
    if (await handler() && appliedRef.current) return true
    raiseEditorWindow()
    return false
  }
  const applyFromCloseGuardRef = useRef(applyFromCloseGuard)
  applyFromCloseGuardRef.current = applyFromCloseGuard

  const raiseEditorWindow = () => {
    if (!waitsForExpression()) setRaiseSeq(n => n + 1)
  }
  const raiseEditorWindowRef = useRef(raiseEditorWindow)
  raiseEditorWindowRef.current = raiseEditorWindow

  useEffect(() => {
    if (!ssisStudio?.registerDirtyDocument) return
    if (!dirty || dirtyRevision <= 0) {
      clearDirtyRegistration()
      return
    }
    const existing = dirtyDisposerRef.current
    if (
      existing
      && existing.id === editorDocId
      && existing.revision === dirtyRevision
      && existing.name === dirtyDocName
      && existing.projectId === projectId
    ) {
      return
    }
    const disp = ssisStudio.registerDirtyDocument({
      id: editorDocId,
      name: dirtyDocName,
      ...(projectId ? { projectId } : {}),
      packageId,
      revision: dirtyRevision
    }, () => applyFromCloseGuardRef.current(), {
      onCancel: () => raiseEditorWindowRef.current(),
      onStay: () => {
        leavingRef.current?.stay()
        if (committedFieldRef.current) returnToFieldRef.current()
      },
      onPrepare: () => prepareForQuestionRef.current(),
      onLeave: async () => { await leavingRef.current?.leave() }
    })
    dirtyDisposerRef.current = {
      id: editorDocId,
      revision: dirtyRevision,
      name: dirtyDocName,
      projectId,
      dispose: () => disp?.dispose?.()
    }
    existing?.dispose()
  }, [ssisStudio, dirty, dirtyRevision, editorDocId, dirtyDocName, projectId, packageId, clearDirtyRegistration])

  useEffect(() => () => {
    clearDirtyRegistration()
  }, [clearDirtyRegistration])

  useEffect(() => {
    if (!ssisStudio?.onDidDiscardDirtyDocument) return
    const disp = ssisStudio.onDidDiscardDirtyDocument(docId => {
      if (docId === editorDocId) forceCloseRef.current()
    })
    return () => disp?.dispose?.()
  }, [ssisStudio, editorDocId])

  /** Hands the changes over, unless an expression is still open or the item cannot be reached, which the editor then says. */
  const handOver = (apply: () => ApplyResult): boolean => {
    if (waitsForExpression() || refuseEdit()) return false
    const result = apply()
    if (result === false || result === 'notLoaded') {
      setPendingAction(result || 'gone')
      return false
    }
    return true
  }
  const applyEdited = (apply: () => ApplyResult) => {
    appliedRef.current = handOver(apply)
    if (appliedRef.current) forceClose()
  }
  /** Linking a shared script has already saved the package with it, so without another change there is nothing left to apply. */
  const applyScript = (apply: () => ApplyResult): boolean => {
    applyEdited(editedRef.current ? apply : () => true)
    return appliedRef.current
  }
  const mayApplyScript = () => !waitsForExpression() && !refuseEdit()
  const applyAndEditScript = async (updated: EditorItem, apply: () => ApplyResult, edit: () => Promise<void> | void): Promise<ScriptEditorOutcome> => {
    if (!handOver(apply)) return 'failed'
    // The editor stays open when the script cannot be opened. Its next changes are those made since now.
    openedRef.current = updated
    appliedItemRef.current = { from: itemOf(source), item: updated }
    // Drawn at once, as what is dirty after this was typed while the script opens.
    flushSync(clearDirtyState)
    await edit()
    // The window may show another item by now, or hold what was typed since.
    if (mountedRef.current && shownRef.current?.formKey === formKey) {
      if (shownRef.current.dirty) return 'open'
      forceClose()
    }
    appliedRef.current = true
    return 'applied'
  }
  const opened = <T,>() => openedRef.current as T

  return <DialogWindow
    kind="ssisEditor"
    title={headingTitle}
    backdropClassName="ssis-editor-backdrop"
    onBackdropMouseDown={requestClose}
    onClose={requestClose}
    raise={raiseSeq + opening || undefined}
    returnsFocus={() => raisesOpenerRef.current}
  >
    <SsisEditorExpressionContext.Provider value={openExpression}>
    <SsisEditorApplyContext.Provider value={registerApply}>
    <SsisEditorItemVersionContext.Provider value={followed?.version ?? 0}>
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
          {!showPropertyGrid && <span className="ssis-pill neutral">{route.subtitle}</span>}
          {dirty && <span className="ssis-pill warn">Unsaved</span>}
          {openingWinForms && <span className="ssis-pill info">
            <Icon name="loading" spin />
            <span>Opening Windows SSIS Editor…</span>
          </span>}
        </>}
        actions={(canToggleGeneric || (target.kind === 'component' && !!onOpenWinForms)) ? <>
          {target.kind === 'component' && onOpenWinForms && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={!!effectiveWinFormsDisabledReason}
            title={effectiveWinFormsDisabledReason ?? 'Open the Windows SSIS editor (IDtsComponentUI)'}
            onClick={requestOpenWinForms}
          >
            <Icon name={openingWinForms ? 'loading' : 'ssis-host'} spin={openingWinForms} />
            <span>{openingWinForms ? 'Opening Windows SSIS Editor…' : 'Open Windows SSIS Editor…'}</span>
          </button>}
          {canToggleGeneric && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            title={showPropertyGrid ? 'Return to dedicated Calm Pro editor' : 'Switch to universal Property Grid'}
            onClick={requestToggleView}
          >
            <Icon name={showPropertyGrid ? route.icon : 'list-flat'} />
            <span>{showPropertyGrid ? 'Editor View' : 'Properties Grid'}</span>
          </button>}
        </> : undefined}
        closeLabel="Close Editor"
        onClose={requestClose}
      />

      {target.kind === 'constraint' && <ConstraintEditor
        key={formKey}
        constraint={target.constraint}
        fromLabel={target.fromLabel}
        toLabel={target.toLabel}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      />}

      {target.kind === 'executable' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${formKey}:grid`}
        mode="executable"
        executable={target.executable}
        nameProblem={target.nameProblem}
        connections={connections}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={effectiveWinFormsDisabledReason}
      /> : route.editor === 'executeSql' ? <ExecuteSqlEditor
        key={formKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        connections={connections}
        availableVariables={availableVariables}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
        onOpenInSqlWorkbench={onOpenInSqlWorkbench}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={effectiveWinFormsDisabledReason}
      /> : route.editor === 'scriptTask' ? <ScriptTaskEditor
        key={formKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        trusted={trusted}
        availableVariables={availableVariables}
        sharedScripts={sharedScripts}
        initialTier={initialScriptTier}
        onDirtyChange={markDirty}
        onApply={updated => applyScript(() => target.onApply(updated, opened()))}
        mayApply={mayApplyScript}
        onApplyAndEditScript={onEditScript
          ? (updated, opts) => applyAndEditScript(updated, () => target.onApply(updated, opened()), () => onEditScript(opts))
          : undefined}
        onLinkPendingChange={noteLinkPending}
        onLinkSharedScript={linkItself(onLinkSharedTaskScript)}
        onPromoteScript={onPromoteScript}
        onExtractProtectedScript={onExtractProtectedScript}
        onCancel={requestClose}
        onOpenWinForms={onOpenWinForms ? requestOpenWinForms : undefined}
        winFormsDisabledReason={effectiveWinFormsDisabledReason}
      /> : route.editor === 'forLoop' ? <ForLoopEditor
        key={formKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : <ForEachLoopEditor
        key={formKey}
        executable={target.executable}
        nameProblem={target.nameProblem}
        projectId={projectId}
        packageId={packageId}
        availableVariables={availableVariables}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      />)}

      {target.kind === 'component' && (showPropertyGrid || route.editor === 'genericPropertyGrid' ? <GenericPropertyGrid
        key={`${formKey}:grid`}
        mode="component"
        component={target.component}
        nameProblem={target.nameProblem}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : route.editor === 'derivedColumn' ? <DerivedColumnEditor
        key={formKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : route.editor === 'lookup' ? <LookupEditor
        key={formKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : route.editor === 'conditionalSplit' ? <ConditionalSplitEditor
        key={formKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        projectId={projectId}
        packageId={packageId}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : route.editor === 'scriptComponent' ? <ScriptComponentEditor
        key={formKey}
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
        onApply={updated => applyScript(() => target.onApply(updated, opened()))}
        mayApply={mayApplyScript}
        onApplyAndEditScript={onEditScript
          ? (updated, opts) => applyAndEditScript(updated, () => target.onApply(updated, opened()), () => onEditScript(opts))
          : undefined}
        onLinkPendingChange={noteLinkPending}
        onLinkSharedScript={linkItself(onLinkSharedComponentScript)}
        onPromoteScript={onPromoteScript}
        onCancel={requestClose}
      /> : (route.editor === 'oleDbSource' || route.editor === 'oleDbDestination') ? <OleDbEditor
        key={formKey}
        component={target.component}
        destinationTarget={target.destinationTarget}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      /> : <FlatFileEditor
        key={formKey}
        component={target.component}
        nameProblem={target.nameProblem}
        upstreamColumns={target.upstreamColumns}
        connections={connections}
        onDirtyChange={markDirty}
        onApply={updated => applyEdited(() => target.onApply(updated, opened()))}
        onCancel={requestClose}
      />)}

      {/* Shown in place of the open editor's own footer, which the style sheet hides meanwhile. */}
      {pendingAction && <DialogFooter
        className="ssis-ed-confirm"
        confirm={{
          replaces: dialogEl?.querySelector<HTMLElement>('.ssis-ed-footer') ?? null,
          message: pendingAction === 'toggleView'
            ? 'Switching views discards your unsaved changes.'
            : pendingAction === 'openWinForms'
              ? 'Opening the Windows SSIS editor discards your unsaved changes.'
              : pendingAction === 'gone'
                ? `This ${target.kind === 'executable' ? 'task' : target.kind} is no longer on the canvas. Undo its deletion there to apply your changes.`
                : pendingAction === 'notLoaded'
                  ? 'The Data Flow of this component is not loaded. Show it on the canvas to apply your changes.'
                  : pendingAction === 'linking'
                    ? 'A shared script is still being linked in this package. Try again once that is done.'
                    : 'Closing discards your unsaved changes.',
          discardLabel: pendingAction === 'toggleView'
            ? 'Discard & Switch'
            : pendingAction === 'openWinForms'
              ? 'Discard & Open'
              : pendingAction === 'linking' && !dirty ? 'Close Editor' : 'Discard & Close',
          onKeep: () => setPendingAction(null),
          onDiscard: confirmPendingAction
        }}
      />}
    </div>
    </SsisEditorItemVersionContext.Provider>
    </SsisEditorApplyContext.Provider>
    </SsisEditorExpressionContext.Provider>
  </DialogWindow>
}
