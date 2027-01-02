// Docked SSIS Studio Properties pane (F4 / Alt+Enter).
// Renders live open-package targets (synced directly to Undo/Redo history & Ctrl+S) and disk-backed targets
// (.dtproj, .conmgr, closed .dtsx) whose drafts, write-only passwords, and dirty guards live in `SsisPropertiesStore`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { IconId } from '../../../../shared/icons'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import { openExpressionEditor } from '../../../../shared/ssis-studio/expression-hook'
import {
  addCustomPackageAttribute,
  addCustomProjectProperty,
  applyConnectionExpressionChange,
  applyConnectionPropertyChange,
  applyPackageExpressionChange,
  applyPackagePropertyChange,
  applyProjectPropertyChange,
  buildConnectionPropertyDescriptors,
  buildPackagePropertyDescriptors,
  buildProjectPropertyDescriptors,
  removeCustomPackageAttribute,
  removeCustomProjectProperty,
  type SsisPackagePropertiesSnapshot,
  type SsisProjectPropertiesDto,
  type SsisPropertyDescriptor,
  type SsisPropertyTarget
} from '../../../../shared/ssis-studio/properties'
import { useServiceSelector, useWorkbench } from '../../core/WorkbenchContext'
import { useKeybindingsRevision } from '../../core/useCommand'
import Icon from '../../Icon'
import EmptyState from '../../kit/EmptyState'
import PaneMenuButton from '../../PaneMenuButton'
import { mainWindowDocument } from '../../services/editor-groups'
import { ssisPackageDocId } from '../ssis-document-types'
import { activeWorkspacesFromSnapshot, allProjectsOf, connectionViewFor, projectByIdInWorkspaces } from '../services/workspace-collection'
import {
  liveSourceKeyForDataFlow,
  liveSourceKeyForPackage,
  propertyTargetKey,
  type SsisLivePropertySource,
  type SsisPropertyDraft,
  type SsisPropertyObjectOption
} from './properties-store'
import { typedValueWaitsMessage } from '../services/package-link-lock'
import { useSavePane } from '../use-save-pane'
import SsisProjectPasswordModal from './SsisProjectPasswordModal'
import SsisPropertiesObjectPicker from './SsisPropertiesObjectPicker'
import PaneKeyboard from './PaneKeyboard'
import PanePackageName from './PanePackageName'
import SsisPropertyGrid from './SsisPropertyGrid'
import './ssis-properties.css'

function targetMeta(target: SsisPropertyTarget | null): { readonly kindLabel: string; readonly icon: IconId; readonly fallbackLabel: string } {
  if (!target) return { kindLabel: '', icon: 'list-flat', fallbackLabel: 'Nothing selected' }
  switch (target.kind) {
    case 'project': return { kindLabel: 'Project', icon: 'ssis-project', fallbackLabel: target.projectName }
    case 'package': return { kindLabel: 'Package', icon: 'ssis-package', fallbackLabel: target.packageName }
    case 'executable': return { kindLabel: 'Executable', icon: 'ssis-controlflow', fallbackLabel: target.executableName }
    case 'multiExecutable': return { kindLabel: 'Multi-select', icon: 'list-tree', fallbackLabel: `${target.executableIds.length} Executables` }
    case 'constraint': return { kindLabel: 'Constraint', icon: 'arrow-right', fallbackLabel: target.constraintName }
    case 'eventHandler': return { kindLabel: 'Event Handler', icon: 'zap', fallbackLabel: target.eventName }
    case 'dfComponent': return { kindLabel: 'Component', icon: 'ssis-dataflow', fallbackLabel: target.componentName }
    case 'dfPath': return { kindLabel: 'Data Flow Path', icon: 'arrow-right', fallbackLabel: target.pathName }
    case 'connection': return { kindLabel: 'Connection Manager', icon: 'plug', fallbackLabel: target.connectionName }
  }
}

function LiveSaveFooter({ source }: { readonly source: SsisLivePropertySource }) {
  const { ssisDocuments, ssisEditorGroups, ssisPanes, keybindings } = useWorkbench()
  useKeybindingsRevision()
  const saveKey = keybindings.lookupWorkbench('file.save', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true, hasActiveDocument: true })
  // A script can belong to the same package, and the active designer can be in another window.
  const activeId = useServiceSelector(ssisDocuments, s => s.activeId)
  const beside = useServiceSelector(ssisEditorGroups, groups => mainWindowDocument(groups, activeId) === ssisPackageDocId(source.packageId))
  const detached = useServiceSelector(ssisPanes, () => ssisPanes.location('properties') === 'window')
  const dirty = source.isDirty()
  const name = source.packageName || 'package'
  const status = `${dirty ? 'Unsaved changes in' : 'Synced with'} ${name}${/\.dtsx$/i.test(name) ? '' : '.dtsx'}`
  return <>
    <span className="ssis-props-footer-live">
      <span className="ssis-props-footer-text" title={status}>{status}</span>
      {saveKey && <span className="ssis-props-footer-key"> · {saveKey.text} to save</span>}
    </span>
    {dirty && (!beside || detached) && <button type="button" className="ui-button ssis-props-footer-btn" data-control-variant="secondary" onClick={() => { void source.save() }}>
      <Icon name="save" />
      <span>Save</span>
    </button>}
  </>
}

export default function SsisPropertiesPane({ onRequestClose }: { readonly onRequestClose: () => void }) {
  const { ssisStudio, ssisDocuments, ssisPanes, notifications } = useWorkbench()
  const store = ssisDocuments.properties
  const hasOuterTab = useServiceSelector(ssisPanes, () => ssisPanes.hasOuterTab?.('properties') ?? false)

  const target = useServiceSelector(store, s => s.target)
  const targetSeq = useServiceSelector(store, s => s.targetSeq)
  const pinned = useServiceSelector(store, s => s.pinned)
  const sourcesRev = useServiceSelector(store, s => s.sourcesRev)
  const draftsRev = useServiceSelector(store, s => s.draftsRev)
  const passwordPrompt = useServiceSelector(store, s => s.passwordPrompt)
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const activePackageId = useServiceSelector(ssisStudio, s => s.activePackageId)
  const vaultAvailable = useServiceSelector(ssisStudio, s => s.vault.available)

  const targetKey = target ? propertyTargetKey(target) : ''
  const liveSource = useMemo(() => {
    void sourcesRev
    return target ? store.liveSourceFor(target) : undefined
  }, [store, target, sourcesRev])
  // Open, but its designer has not loaded it (yet): the file's properties stay, and cannot be changed or saved here.
  // The tabs say what is open: one restored at startup was never opened through the studio service.
  const openingPackageId = useServiceSelector(ssisDocuments, s => {
    const id = target && target.kind !== 'project' && target.kind !== 'connection' ? target.packageId : undefined
    return id && s.documents.some(doc => doc.kind === 'package' && doc.packageId === id) ? id : undefined
  })
  const opening = openingPackageId !== undefined && !store.hasLivePackage(openingPackageId)
  const openFailure = opening ? store.loadFailure(openingPackageId) : undefined
  const openingProblem = !opening ? null
    : openFailure === undefined ? 'Not changed: the designer was still opening this package.'
      : 'Not changed: the designer could not open this package.'

  // Disk-backed load state for .dtproj, closed .dtsx, .conmgr
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string>('')
  const paneRef = useRef<HTMLElement>(null)
  const loadedProjectSigRef = useRef<Map<string, string>>(new Map())

  const draft = useMemo(() => {
    void draftsRev
    return targetKey ? store.draft(targetKey) : undefined
  }, [store, targetKey, draftsRev])

  const ownerProject = useMemo(() => {
    if (!target) return undefined
    const pid = target.kind === 'project' || target.kind === 'connection' ? target.projectId : target.projectId
    return pid ? projectByIdInWorkspaces(workspaces, pid) : undefined
  }, [target, workspaces])

  const projectRefreshSig = ownerProject
    ? `${ownerProject.state}|${ownerProject.protectionLevel}|${ownerProject.targetServerVersion ?? ''}|${ownerProject.packages.length}|${ownerProject.connectionManagers.length}`
    : ''

  // If a closed package with a clean draft is later opened in a designer, switch cleanly to the live source.
  useEffect(() => {
    if (liveSource && target?.kind === 'package' && draft && !draft.dirty) {
      store.clearDraft(targetKey)
    }
  }, [liveSource, target, draft, store, targetKey])

  // Refresh clean project drafts whenever workspace metadata changes (e.g. after Unlock… or ProtectionLevel cascade).
  useEffect(() => {
    if (!target || target.kind !== 'project' || liveSource || !draft || draft.dirty || draft.saving) return
    if (!projectRefreshSig) return
    const prevSig = loadedProjectSigRef.current.get(targetKey)
    if (prevSig === undefined) {
      loadedProjectSigRef.current.set(targetKey, projectRefreshSig)
      return
    }
    if (prevSig === projectRefreshSig) return
    let cancelled = false
    const key = targetKey
    const sigAtStart = projectRefreshSig
    void ssisStudio.getProjectProperties(target.projectId).then(props => {
      if (cancelled) return
      const latest = store.draft(key)
      if (latest?.dirty) return
      loadedProjectSigRef.current.set(key, sigAtStart)
      store.setDraft<SsisProjectPropertiesDto>({
        targetKey: key,
        target,
        label: `${props.name}.dtproj`,
        base: props,
        value: props,
        dirty: false,
        saving: false
      })
    }).catch(() => {
      // Keep the last clean snapshot if a background refresh fails transiently.
    })
    return () => { cancelled = true }
  }, [target, targetKey, liveSource, draft, projectRefreshSig, ssisStudio, store])

  // Refresh clean connection manager drafts when the Connection Managers store reloads (e.g. after editing in modal).
  useEffect(() => {
    if (!target || target.kind !== 'connection' || liveSource || !draft || draft.dirty || draft.saving) return
    const latest = connectionViewFor(connectionsByProject[target.projectId], ownerProject, target.connectionId)
    if (!latest || latest === draft.base) return
    store.setDraft<SsisConnectionManagerView>({
      targetKey,
      target,
      label: `${latest.name}${latest.scope === 'project' ? '.conmgr' : ''}`,
      base: latest,
      value: latest,
      dirty: false,
      saving: false
    })
  }, [target, targetKey, liveSource, draft, connectionsByProject, ownerProject, store])

  // Load disk-backed target (.dtproj, closed .dtsx, or .conmgr) when no draft exists yet.
  useEffect(() => {
    if (!target || liveSource) {
      setLoadingKey(null)
      setLoadError('')
      return
    }
    if (draft) {
      setLoadingKey(null)
      setLoadError('')
      return
    }

    let cancelled = false
    const key = targetKey

    if (target.kind === 'project') {
      const sigAtStart = projectRefreshSig
      setLoadingKey(key)
      setLoadError('')
      void ssisStudio.getProjectProperties(target.projectId).then(props => {
        if (cancelled) return
        if (sigAtStart) loadedProjectSigRef.current.set(key, sigAtStart)
        store.setDraft<SsisProjectPropertiesDto>({
          targetKey: key,
          target,
          label: `${props.name}.dtproj`,
          base: props,
          value: props,
          dirty: false,
          saving: false
        })
        setLoadingKey(null)
      }).catch(err => {
        if (cancelled) return
        setLoadingKey(null)
        setLoadError(err instanceof Error ? err.message : 'Could not load project properties.')
      })
      return () => { cancelled = true }
    }

    if (target.kind === 'package') {
      setLoadingKey(key)
      setLoadError('')
      void ssisStudio.getPackageProperties(target.packageId).then(snapshot => {
        if (cancelled) return
        store.setDraft<SsisPackagePropertiesSnapshot>({
          targetKey: key,
          target,
          label: `${snapshot.packageName}.dtsx`,
          base: snapshot,
          value: snapshot,
          dirty: false,
          saving: false
        })
        setLoadingKey(null)
      }).catch(err => {
        if (cancelled) return
        setLoadingKey(null)
        setLoadError(err instanceof Error ? err.message : 'Could not load package properties.')
      })
      return () => { cancelled = true }
    }

    if (target.kind === 'connection') {
      const found = connectionViewFor(connectionsByProject[target.projectId], ownerProject, target.connectionId)
      if (found) {
        store.setDraft<SsisConnectionManagerView>({
          targetKey: key,
          target,
          label: `${found.name}${found.scope === 'project' ? '.conmgr' : ''}`,
          base: found,
          value: found,
          dirty: false,
          saving: false
        })
        setLoadingKey(null)
        setLoadError('')
        return
      }
      setLoadingKey(key)
      setLoadError('')
      void ssisStudio.resolveConnectionView(target.projectId, target.connectionId).then(view => {
        if (cancelled) return
        if (!view) {
          setLoadingKey(null)
          setLoadError(`Connection manager "${target.connectionName}" could not be found.`)
          return
        }
        store.setDraft<SsisConnectionManagerView>({
          targetKey: key,
          target,
          label: `${view.name}${view.scope === 'project' ? '.conmgr' : ''}`,
          base: view,
          value: view,
          dirty: false,
          saving: false
        })
        setLoadingKey(null)
      }).catch(err => {
        if (cancelled) return
        setLoadingKey(null)
        setLoadError(err instanceof Error ? err.message : 'Could not load connection manager properties.')
      })
      return () => { cancelled = true }
    }
  }, [target, targetKey, liveSource, draft, projectRefreshSig, store, ssisStudio, connectionsByProject, ownerProject])

  // Build descriptors from either the live designer source or the disk-backed draft.
  const descriptors = useMemo<readonly SsisPropertyDescriptor[] | null>(() => {
    void sourcesRev
    void draftsRev
    if (!target) return null
    if (liveSource) {
      return liveSource.describe(target)
    }
    if (!draft) return null
    if (target.kind === 'project') {
      return buildProjectPropertyDescriptors(draft.value as SsisProjectPropertiesDto)
    }
    if (target.kind === 'package') {
      const snap = draft.value as SsisPackagePropertiesSnapshot
      return buildPackagePropertyDescriptors(
        snap.properties,
        ownerProject ? { projectProtectionLevel: ownerProject.protectionLevel } : undefined
      )
    }
    if (target.kind === 'connection') {
      const view = draft.value as SsisConnectionManagerView
      const hasPendingPwd = store.hasPendingConnectionPassword(targetKey)
      const effectiveView: SsisConnectionManagerView = hasPendingPwd ? { ...view, hasPassword: true } : view
      return buildConnectionPropertyDescriptors(effectiveView)
    }
    return null
  }, [target, targetKey, liveSource, draft, ownerProject, sourcesRev, draftsRev, store])

  // Build Object Picker entries (projects, active package graph objects, active Data Flow objects, connection managers).
  const pickerOptions = useMemo<readonly SsisPropertyObjectOption[]>(() => {
    void sourcesRev
    const opts: SsisPropertyObjectOption[] = []
    const seen = new Set<string>()
    const push = (opt: SsisPropertyObjectOption) => {
      if (seen.has(opt.key)) return
      seen.add(opt.key)
      opts.push(opt)
    }

    const projects = allProjectsOf(workspaces)
    const activeProjectId = (target && 'projectId' in target ? target.projectId : undefined) ?? ssisStudio.activeProjectId()
    const activeProject = (activeProjectId ? projects.find(p => p.id === activeProjectId) : undefined) ?? projects[0]
    if (activeProject && (activeProject.state === 'loaded' || activeProject.state === 'locked')) {
      push({
        key: `project:${activeProject.id}`,
        target: { kind: 'project', projectId: activeProject.id, projectName: activeProject.name },
        label: activeProject.name,
        kindLabel: 'Project',
        icon: 'ssis-project',
        depth: 0
      })
    }

    const activePkgId = (target && 'packageId' in target && target.packageId)
      ? target.packageId
      : activePackageId ?? undefined
    if (activePkgId) {
      const pkgSource = store.liveSource(liveSourceKeyForPackage(activePkgId))
      if (pkgSource) {
        for (const obj of pkgSource.objects()) push(obj)
      }
      const dfTaskId = target && (target.kind === 'dfComponent' || target.kind === 'dfPath')
        ? target.taskId
        : target?.kind === 'executable'
          ? target.executableId
          : undefined
      if (dfTaskId) {
        const dfSource = store.liveSource(liveSourceKeyForDataFlow(activePkgId, dfTaskId))
        if (dfSource) {
          for (const obj of dfSource.objects()) push(obj)
        }
      }
    }

    const connProjId = activeProject?.id ?? activePkgId
    if (connProjId) {
      for (const conn of connectionsByProject[connProjId] ?? []) {
        if (conn.packageId && conn.packageId !== activePkgId) continue
        push({
          key: `conn:${conn.projectId}:${conn.id}`,
          target: {
            kind: 'connection',
            projectId: conn.projectId,
            connectionId: conn.id,
            connectionName: conn.name,
            ...(conn.packageId ? { packageId: conn.packageId } : {})
          },
          label: conn.name,
          kindLabel: conn.scope === 'project' ? 'Project Connection' : 'Package Connection',
          icon: 'plug',
          depth: 1
        })
      }
    }

    return opts
  }, [workspaces, target, ssisStudio, activePackageId, store, connectionsByProject, sourcesRev])

  // Property mutation handlers
  const handleChange = useCallback((descriptorId: string, nextValue: string | undefined) => {
    if (!target) return
    if (liveSource) {
      liveSource.apply(target, descriptorId, nextValue)
      return
    }
    if (!draft || openingProblem) return
    if (target.kind === 'project') {
      const cur = draft as SsisPropertyDraft<SsisProjectPropertiesDto>
      const updated = applyProjectPropertyChange(cur.value, descriptorId, nextValue)
      if (updated === cur.value) return
      store.setDraft({ ...cur, value: updated, dirty: true, error: undefined })
      return
    }
    if (target.kind === 'package') {
      const cur = draft as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
      const updatedProps = applyPackagePropertyChange(cur.value.properties, descriptorId, nextValue)
      if (updatedProps === cur.value.properties) return
      store.setDraft({ ...cur, value: { ...cur.value, properties: updatedProps }, dirty: true, error: undefined })
      return
    }
    if (target.kind === 'connection') {
      const cur = draft as SsisPropertyDraft<SsisConnectionManagerView>
      if (descriptorId === 'conn:password') {
        if (nextValue && nextValue.length > 0) {
          store.setPendingConnectionPassword(targetKey, nextValue)
        }
        return
      }
      const updated = applyConnectionPropertyChange(cur.value, descriptorId, nextValue)
      if (updated === cur.value) return
      store.setDraft({ ...cur, value: updated, dirty: true, error: undefined })
    }
  }, [target, targetKey, liveSource, draft, store, openingProblem])

  const checkValue = useCallback((descriptorId: string, nextValue: string | undefined) => openingProblem ?? (target && liveSource?.valueProblem?.(target, descriptorId, nextValue)) ?? null, [target, liveSource, openingProblem])

  const targetPackageId = target && 'packageId' in target ? target.packageId : undefined
  const refuseEdit = useCallback((typed = false) => liveSource !== undefined && targetPackageId !== undefined
    && ssisStudio.packageLinks.refuse(targetPackageId, typed ? typedValueWaitsMessage : undefined) && ssisStudio.packageLinks.whenEditable(targetPackageId), [liveSource, targetPackageId, ssisStudio])
  const handleTypedLost = useCallback((descriptor: SsisPropertyDescriptor) => {
    // It said that the value will be applied.
    if (ssisStudio.getSnapshot().notice === typedValueWaitsMessage) ssisStudio.clearNotice()
    notifications.notify({ key: 'ssis:props-typed-lost', severity: 'warning', message: `The value typed in ${descriptor.label} was not applied. Its field was left or got another value while a shared script was being linked.` })
  }, [notifications, ssisStudio])

  const handleEditExpression = useCallback(async (descriptor: SsisPropertyDescriptor): Promise<string | null> => {
    if (!target || (!descriptor.supportsExpression && !descriptor.expressionEditor)) return null
    if (openingProblem) return openingProblem
    const isDirectValueExpression = Boolean(descriptor.expressionEditor && !descriptor.supportsExpression)
    const expressionName = descriptor.expressionName ?? descriptor.label
    const projectId = ('projectId' in target && target.projectId)
      ? target.projectId
      : ('packageId' in target && target.packageId ? target.packageId : '')
    const packageId = 'packageId' in target ? target.packageId : undefined
    const scopeId = liveSource?.expressionScopeId?.(target)
    const targetLabel = liveSource ? liveSource.labelOf(target) : targetMeta(target).fallbackLabel

    const res = await openExpressionEditor({
      projectId,
      ...(packageId ? { packageId } : {}),
      ...(scopeId ? { scopeId } : {}),
      targetLabel,
      propertyName: expressionName,
      initialExpression: isDirectValueExpression ? descriptor.value : (descriptor.expression ?? ''),
      ...(isDirectValueExpression && descriptor.expressionAssigns ? { allowAssignment: true } : {})
    })
    if (!res.accepted) return null
    if (packageId && ssisStudio.packageLinks.isLocked(packageId)) await ssisStudio.packageLinks.whenEditable(packageId)
    const trimmed = res.expression.trim()
    const nextExpr = trimmed ? res.expression : undefined
    if (isDirectValueExpression) {
      const problem = checkValue(descriptor.id, nextExpr)
      if (problem === null) liveSource?.apply(target, descriptor.id, nextExpr)
      return problem
    }
    if (liveSource) {
      liveSource.applyExpression(target, expressionName, nextExpr)
      return null
    }
    const curDraft = store.draft(targetKey)
    if (!curDraft) return null
    if (target.kind === 'package') {
      const cur = curDraft as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
      const nextProps = applyPackageExpressionChange(cur.value.properties, expressionName, nextExpr)
      if (nextProps !== cur.value.properties) {
        store.setDraft({ ...cur, value: { ...cur.value, properties: nextProps }, dirty: true, error: undefined })
      }
    } else if (target.kind === 'connection') {
      const cur = curDraft as SsisPropertyDraft<SsisConnectionManagerView>
      const nextView = applyConnectionExpressionChange(cur.value, expressionName, nextExpr)
      if (nextView !== cur.value) {
        store.setDraft({ ...cur, value: nextView, dirty: true, error: undefined })
      }
    }
    return null
  }, [target, targetKey, liveSource, store, checkValue, openingProblem, ssisStudio])

  const handleAddCustom = useCallback((key: string, value: string): string | null => {
    if (!target) return 'No target selected.'
    if (liveSource?.addCustomAttribute) {
      return liveSource.addCustomAttribute(target, key, value)
    }
    if (openingProblem) return openingProblem
    if (!draft) return 'Properties are not loaded.'
    try {
      if (target.kind === 'project') {
        const cur = draft as SsisPropertyDraft<SsisProjectPropertiesDto>
        const next = addCustomProjectProperty(cur.value, key, value)
        store.setDraft({ ...cur, value: next, dirty: true, error: undefined })
        return null
      }
      if (target.kind === 'package') {
        const cur = draft as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
        const nextProps = addCustomPackageAttribute(cur.value.properties, key, value)
        store.setDraft({ ...cur, value: { ...cur.value, properties: nextProps }, dirty: true, error: undefined })
        return null
      }
      return 'Custom attributes are not supported on this target.'
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not add attribute.'
    }
  }, [target, liveSource, draft, store, openingProblem])

  const handleRemoveCustom = useCallback((descriptor: SsisPropertyDescriptor) => {
    if (!target) return
    if (liveSource?.removeCustomAttribute) {
      liveSource.removeCustomAttribute(target, descriptor.xmlKey)
      return
    }
    if (openingProblem) {
      notifications.notify({ key: 'ssis:props-opening', severity: 'info', message: openingProblem })
      return
    }
    if (!draft) return
    if (target.kind === 'project') {
      const cur = draft as SsisPropertyDraft<SsisProjectPropertiesDto>
      const propKey = descriptor.id.startsWith('projectProp:') ? descriptor.id.slice('projectProp:'.length) : descriptor.label
      const next = removeCustomProjectProperty(cur.value, propKey)
      if (next !== cur.value) store.setDraft({ ...cur, value: next, dirty: true, error: undefined })
    } else if (target.kind === 'package') {
      const cur = draft as SsisPropertyDraft<SsisPackagePropertiesSnapshot>
      const nextProps = removeCustomPackageAttribute(cur.value.properties, descriptor.xmlKey)
      if (nextProps !== cur.value.properties) {
        store.setDraft({ ...cur, value: { ...cur.value, properties: nextProps }, dirty: true, error: undefined })
      }
    }
  }, [target, liveSource, draft, store, openingProblem, notifications])

  const meta = targetMeta(target)
  const currentOption = useMemo(
    () => (targetKey ? pickerOptions.find(opt => opt.key === targetKey) : undefined),
    [pickerOptions, targetKey]
  )
  const targetIcon: IconId = currentOption?.icon ?? meta.icon
  const targetLabel = target
    ? (liveSource ? liveSource.labelOf(target) : meta.fallbackLabel)
    : 'Nothing selected'

  const supportsCustom = Boolean(
    target && (
      liveSource?.supportsCustomAttributes(target)
      || target.kind === 'project'
      || target.kind === 'package'
    )
  )
  const addCustomLabel = !supportsCustom
    ? undefined
    : target?.kind === 'project'
      ? 'Add Property'
      : 'Add Attribute'

  const isLockedProject = target?.kind === 'project' && Boolean((draft?.value as SsisProjectPropertiesDto | undefined)?.locked)
  const gridReadOnly = Boolean(isLockedProject || openFailure !== undefined || (!liveSource && draft?.saving))

  // Contextual picker action (Edit…, Unlock…, Open Package)
  const pickerAction = useMemo(() => {
    if (!target) return undefined
    if (target.kind === 'project' && isLockedProject) {
      return {
        label: 'Unlock…',
        icon: 'lock' as IconId,
        title: `Unlock ${target.projectName}`,
        onAction: () => ssisStudio.openUnlockModal(target.projectId)
      }
    }
    if (target.kind === 'package' && !liveSource) {
      return {
        label: 'Open',
        icon: 'go-to-file' as IconId,
        title: `Open ${target.packageName} in designer`,
        onAction: () => ssisStudio.openPackage({
          id: target.packageId,
          name: target.packageName,
          ...(target.projectId ? { projectId: target.projectId } : {})
        })
      }
    }
    if (target.kind === 'connection' && draft) {
      const conn = draft.value as SsisConnectionManagerView
      return {
        label: 'Edit…',
        icon: 'edit' as IconId,
        title: `Open full Connection Manager Editor for ${conn.name}`,
        onAction: () => ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })
      }
    }
    if (liveSource?.editRich && (target.kind === 'executable' || target.kind === 'constraint' || target.kind === 'dfComponent')) {
      return {
        label: 'Edit…',
        icon: 'edit' as IconId,
        title: `Open rich editor for ${targetLabel}`,
        onAction: () => liveSource.editRich?.(target)
      }
    }
    return undefined
  }, [target, isLockedProject, liveSource, draft, targetLabel, ssisStudio])

  // What a file holds is about to be read when there is neither a draft nor a designer: that is loading, not an object that is gone.
  const notRead = !descriptors && !liveSource && (opening || target?.kind === 'package' || target?.kind === 'project' || target?.kind === 'connection')

  // An object inside a package is read by its designer alone; the package itself is read from its file.
  const failure = loadError || (notRead && target?.kind !== 'package' ? openFailure : undefined)

  const savePane = useSavePane(ssisStudio, 'ssis-properties-dock')
  const pinButton = <button
    type="button"
    className={`ui-button icon-button${pinned ? ' is-active' : ''}`}
    aria-pressed={pinned}
    aria-label={pinned ? 'Unpin Properties Target' : 'Pin Properties Target'}
    title={pinned ? 'Unpin Target (resume following selection)' : 'Pin Current Target'}
    onClick={() => store.togglePinned()}
  >
    <Icon name={pinned ? 'pinned' : 'pin'} />
  </button>
  // Beside the list, which names a package itself already, only for what is inside one.
  const packageElsewhere = target && target.kind !== 'project' && (target.kind !== 'package' || !hasOuterTab) && target.packageId
    ? <PanePackageName pane="properties" packageId={target.packageId} onlyElsewhere icon={hasOuterTab} />
    : null

  return <><PaneKeyboard pane="properties" /><section
    ref={paneRef}
    className="ssis-properties-pane"
    aria-label="Properties"
    tabIndex={-1}
    {...savePane}
  >
    {!hasOuterTab && <div className="explorer-header pane-header" role="toolbar" aria-label="Properties toolbar">
      <span className="ssis-props-header-lines">
        <span className="pane-title">Properties</span>
        {packageElsewhere}
      </span>
      {pinButton}
      <button
        type="button"
        className="ui-button icon-button"
        aria-label="Close Properties"
        title="Close Properties"
        onClick={onRequestClose}
      >
        <Icon name="close" />
      </button>
      <PaneMenuButton workspace="ssis" pane="properties" />
    </div>}

    {/* 36px Object Selector Bar */}
    <SsisPropertiesObjectPicker
      target={target}
      targetLabel={targetLabel}
      targetKindLabel={currentOption?.kindLabel ?? meta.kindLabel}
      targetIcon={targetIcon}
      options={pickerOptions}
      onSelectOption={picked => store.pick(picked)}
      actionLabel={pickerAction?.label}
      actionIcon={pickerAction?.icon}
      actionTitle={pickerAction?.title}
      onAction={pickerAction?.onAction}
      trailing={hasOuterTab ? <><span className="ssis-props-picker-package">{packageElsewhere}</span>{pinButton}<PaneMenuButton workspace="ssis" pane="properties" /></> : undefined}
    />

    {/* Main Property Grid Body */}
    <div className="ssis-props-body">
      {!target ? <EmptyState
        className="ssis-properties-empty"
        icon="list-flat"
        title="No object selected"
        detail="Click a project, package, canvas background, task, constraint, or connection manager to inspect its properties."
      /> : loadingKey === targetKey || (notRead && !failure) ? <EmptyState
        className="ssis-properties-empty"
        icon="loading"
        title={`Loading ${targetLabel}…`}
      /> : failure ? <EmptyState
        className="ssis-properties-empty"
        icon="warning"
        title="Could not load properties"
        detail={failure}
      /> : !descriptors ? <EmptyState
        className="ssis-properties-empty"
        icon="info"
        title="Selected object is no longer available"
        detail="Select another item in Solution Explorer or on the package canvas."
      /> : <SsisPropertyGrid
        descriptors={descriptors}
        targetKey={String(targetSeq)}
        ariaLabel={`${targetLabel} properties`}
        readOnly={gridReadOnly}
        onChange={handleChange}
        checkValue={checkValue}
        refuseEdit={refuseEdit}
        onTypedLost={handleTypedLost}
        onEditExpression={handleEditExpression}
        {...(supportsCustom && !isLockedProject && openFailure === undefined ? {
          onAddCustom: handleAddCustom,
          onRemoveCustom: handleRemoveCustom,
          addCustomLabel
        } : {})}
        variant="pane"
      />}
    </div>

    <div className="ssis-props-footer" role="status" aria-live="polite">
      {!target ? <span className="ssis-props-footer-text">Ready</span>
        : liveSource ? <LiveSaveFooter source={liveSource} />
        : draft ? <>
          <span className="ssis-props-footer-text">
            {draft.saving
              ? `Saving ${draft.label}…`
              : draft.dirty
                ? `Unsaved changes to ${draft.label}`
                : isLockedProject
                  ? `${draft.label} is locked (unlock to edit)`
                  : openFailure !== undefined
                    ? `The designer could not open ${draft.label}`
                    : `Saved on disk · ${draft.label}`}
          </span>
          {draft.dirty && !isLockedProject && <div className="ssis-props-footer-actions">
            <button
              type="button"
              className="ui-button ssis-props-footer-btn"
              data-control-variant="secondary"
              disabled={draft.saving}
              onClick={() => store.revertDraft(targetKey)}
            >
              Revert
            </button>
            <button
              type="button"
              className="ui-button ssis-props-footer-btn"
              data-control-variant="secondary"
              disabled={draft.saving}
              onClick={() => { void store.saveDraft(targetKey) }}
            >
              <Icon name="save" />
              <span>Save</span>
            </button>
          </div>}
        </> : <span className="ssis-props-footer-text">Ready</span>}
    </div>

    <SsisProjectPasswordModal
      open={Boolean(passwordPrompt)}
      projectName={passwordPrompt?.projectName ?? ''}
      nextProtectionLevel={passwordPrompt?.nextProtectionLevel ?? 'EncryptSensitiveWithPassword'}
      packageCount={passwordPrompt?.packageCount ?? 0}
      connectionCount={passwordPrompt?.connectionCount ?? 0}
      vaultAvailable={vaultAvailable}
      busy={Boolean(passwordPrompt?.busy)}
      error={passwordPrompt?.error ?? ''}
      portalContainer={paneRef.current?.ownerDocument?.body ?? null}
      onSubmit={opts => {
        if (!passwordPrompt) return
        void store.saveDraft(passwordPrompt.targetKey, opts)
      }}
      onCancel={() => store.dismissPasswordPrompt()}
    />
  </section></>
}
