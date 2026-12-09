// Docked SSIS Studio Properties pane (F4 / Alt+Enter).
// Renders live open-package targets (synced directly to Undo/Redo history & Ctrl+S) and disk-backed targets
// (.dtproj, .conmgr, closed .dtsx) with durable drafts, dirty-document guards, and a fixed-height 28px footer.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { IconId } from '../../../../shared/icons'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type { SsisProtectionLevel } from '../../../../shared/ssis-studio/contracts'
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
import Icon from '../../Icon'
import EmptyState from '../../kit/EmptyState'
import PaneMenuButton from '../../PaneMenuButton'
import { activeWorkspacesFromSnapshot, allProjectsOf, projectByIdInWorkspaces } from '../services/workspace-collection'
import {
  liveSourceKeyForDataFlow,
  liveSourceKeyForPackage,
  propertiesDirtyDocId,
  propertyTargetKey,
  type SsisPropertyDraft,
  type SsisPropertyObjectOption
} from './properties-store'
import SsisProjectPasswordModal from './SsisProjectPasswordModal'
import SsisPropertiesObjectPicker from './SsisPropertiesObjectPicker'
import SsisPropertyGrid from './SsisPropertyGrid'
import './ssis-properties.css'

function isPasswordProtection(level: SsisProtectionLevel): boolean {
  return level === 'EncryptSensitiveWithPassword' || level === 'EncryptAllWithPassword'
}

function targetMeta(target: SsisPropertyTarget | null): { readonly kindLabel: string; readonly icon: IconId; readonly fallbackLabel: string } {
  if (!target) return { kindLabel: '', icon: 'settings-gear', fallbackLabel: 'Nothing selected' }
  switch (target.kind) {
    case 'project': return { kindLabel: 'Project', icon: 'ssis-solution', fallbackLabel: target.projectName }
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

export default function SsisPropertiesPane({ onRequestClose }: { readonly onRequestClose: () => void }) {
  const { ssisStudio, ssisDocuments, notifications } = useWorkbench()
  const store = ssisDocuments.properties

  const target = useServiceSelector(store, s => s.target)
  const pinned = useServiceSelector(store, s => s.pinned)
  const sourcesRev = useServiceSelector(store, s => s.sourcesRev)
  const draftsRev = useServiceSelector(store, s => s.draftsRev)
  const workspaces = useServiceSelector(ssisStudio, activeWorkspacesFromSnapshot)
  const connectionsByProject = useServiceSelector(ssisStudio, s => s.connectionsByProject)
  const vaultAvailable = useServiceSelector(ssisStudio, s => s.vault.available)

  const targetKey = target ? propertyTargetKey(target) : ''
  const liveSource = useMemo(() => {
    void sourcesRev
    return target ? store.liveSourceFor(target) : undefined
  }, [store, target, sourcesRev])

  // Disk-backed load state for .dtproj, closed .dtsx, .conmgr
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string>('')
  // Write-only pending password for connection manager drafts (never stored in snapshot/draft text).
  const pendingConnPasswordsRef = useRef<Map<string, string>>(new Map())
  const [pendingPasswordKeysRev, setPendingPasswordKeysRev] = useState(0)

  // Password prompt state for upgrading .dtproj ProtectionLevel to a password mode.
  const [pwdPrompt, setPwdPrompt] = useState<{
    readonly projectId: string
    readonly projectName: string
    readonly nextProtectionLevel: SsisProtectionLevel
    readonly packageCount: number
    readonly connectionCount: number
    readonly error: string
    readonly busy: boolean
  } | null>(null)

  const draft = useMemo(() => {
    void draftsRev
    return targetKey ? store.draft(targetKey) : undefined
  }, [store, targetKey, draftsRev])

  const ownerProject = useMemo(() => {
    if (!target) return undefined
    const pid = target.kind === 'project' || target.kind === 'connection' ? target.projectId : target.projectId
    return pid ? projectByIdInWorkspaces(workspaces, pid) : undefined
  }, [target, workspaces])

  // If a closed package with a clean draft is later opened in a designer, switch cleanly to the live source.
  useEffect(() => {
    if (liveSource && target?.kind === 'package' && draft && !draft.dirty) {
      store.clearDraft(targetKey)
    }
  }, [liveSource, target, draft, store, targetKey])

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
      setLoadingKey(key)
      setLoadError('')
      void ssisStudio.getProjectProperties(target.projectId).then(props => {
        if (cancelled) return
        store.setDraft<SsisProjectPropertiesDto>({
          targetKey: key,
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
      const existingList = connectionsByProject[target.projectId]
      const found = existingList?.find(c => c.id === target.connectionId)
      if (found) {
        store.setDraft<SsisConnectionManagerView>({
          targetKey: key,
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
  }, [target, targetKey, liveSource, draft, store, ssisStudio, connectionsByProject])

  // Keep disk-backed project save helper callable from Save button, Ctrl+S, dirty guard, and password modal.
  const executeSaveProject = useCallback(async (
    projectId: string,
    key: string,
    pwdOptions?: { readonly password: string; readonly rememberInVault: boolean }
  ): Promise<boolean> => {
    const current = store.draft<SsisProjectPropertiesDto>(key)
    if (!current) return true
    const base = current.base
    const next = current.value
    const protectionChanged = next.protectionLevel !== base.protectionLevel

    // Prompt for write-only password when upgrading into a password-encrypted protection level.
    if (protectionChanged && isPasswordProtection(next.protectionLevel) && !pwdOptions) {
      setPwdPrompt({
        projectId,
        projectName: next.name,
        nextProtectionLevel: next.protectionLevel,
        packageCount: next.packageCount,
        connectionCount: next.connectionCount,
        error: '',
        busy: false
      })
      return false
    }

    store.setDraft<SsisProjectPropertiesDto>({ ...current, saving: true, error: undefined })
    if (pwdOptions) setPwdPrompt(prev => (prev ? { ...prev, busy: true, error: '' } : null))
    try {
      const saved = await ssisStudio.saveProjectProperties({
        projectId,
        description: next.description,
        targetServerVersion: next.targetServerVersion,
        ...(protectionChanged ? { protectionLevel: next.protectionLevel, cascadeProtectionLevel: true } : {}),
        ...(pwdOptions ? {
          password: pwdOptions.password,
          rememberInVault: pwdOptions.rememberInVault,
          cascadeProtectionLevel: true
        } : {}),
        properties: next.properties
      })
      store.setDraft<SsisProjectPropertiesDto>({
        targetKey: key,
        label: `${saved.properties.name}.dtproj`,
        base: saved.properties,
        value: saved.properties,
        dirty: false,
        saving: false
      })
      ssisStudio.markDocumentClean(propertiesDirtyDocId(key))
      setPwdPrompt(null)
      const cascadeSuffix = saved.cascadedPackages > 0 || saved.cascadedConnections > 0
        ? ` (updated ${saved.cascadedPackages} ${saved.cascadedPackages === 1 ? 'package' : 'packages'}, ${saved.cascadedConnections} ${saved.cascadedConnections === 1 ? 'connection' : 'connections'})`
        : ''
      notifications?.notify({
        key: `ssis:props-save:${key}`,
        severity: saved.vaultWarning ? 'warning' : 'info',
        message: saved.vaultWarning
          ? `Saved ${saved.properties.name}.dtproj${cascadeSuffix}. ${saved.vaultWarning}`
          : `Saved ${saved.properties.name}.dtproj${cascadeSuffix}.`
      })
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save project properties.'
      store.setDraft<SsisProjectPropertiesDto>({ ...current, saving: false, error: msg })
      if (pwdOptions) setPwdPrompt(prev => (prev ? { ...prev, busy: false, error: msg } : null))
      notifications?.notify({ key: `ssis:props-err:${key}`, severity: 'error', message: msg })
      return false
    }
  }, [store, ssisStudio, notifications])

  const saveDiskDraft = useCallback(async (
    forTarget: SsisPropertyTarget | null = target
  ): Promise<boolean> => {
    if (!forTarget) return true
    const key = propertyTargetKey(forTarget)
    if (forTarget.kind === 'project') {
      return executeSaveProject(forTarget.projectId, key)
    }
    if (forTarget.kind === 'package') {
      if (store.hasLivePackage(forTarget.packageId)) {
        const live = store.liveSource(liveSourceKeyForPackage(forTarget.packageId))
        live?.save()
        return true
      }
      const current = store.draft<SsisPackagePropertiesSnapshot>(key)
      if (!current || !current.dirty) return true
      store.setDraft<SsisPackagePropertiesSnapshot>({ ...current, saving: true, error: undefined })
      try {
        const saved = await ssisStudio.savePackageProperties({
          packageId: forTarget.packageId,
          packageProperties: current.value.properties
        })
        const nextSnap: SsisPackagePropertiesSnapshot = {
          ...current.value,
          properties: saved.properties
        }
        store.setDraft<SsisPackagePropertiesSnapshot>({
          targetKey: key,
          label: `${saved.packageName}.dtsx`,
          base: nextSnap,
          value: nextSnap,
          dirty: false,
          saving: false
        })
        ssisStudio.markDocumentClean(propertiesDirtyDocId(key))
        notifications?.notify({
          key: `ssis:props-save:${key}`,
          severity: 'info',
          message: `Saved ${saved.packageName}.dtsx properties.`
        })
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not save package properties.'
        store.setDraft<SsisPackagePropertiesSnapshot>({ ...current, saving: false, error: msg })
        notifications?.notify({ key: `ssis:props-err:${key}`, severity: 'error', message: msg })
        return false
      }
    }
    if (forTarget.kind === 'connection') {
      const current = store.draft<SsisConnectionManagerView>(key)
      if (!current || !current.dirty) return true
      const conn = current.value
      const pendingPwd = pendingConnPasswordsRef.current.get(key)
      store.setDraft<SsisConnectionManagerView>({ ...current, saving: true, error: undefined })
      try {
        const saved = await ssisStudio.saveConnection({
          projectId: conn.projectId,
          scope: conn.scope,
          ...(conn.packageId ? { packageId: conn.packageId } : {}),
          originalId: conn.id,
          name: conn.name,
          creationName: conn.creationName,
          ...(conn.description ? { description: conn.description } : {}),
          delayValidation: conn.delayValidation,
          retainSameConnection: conn.retainSameConnection,
          connectionString: conn.sanitizedConnectionString,
          secretSlotOwnerId: conn.secretSlotOwnerId,
          propertyExpressions: conn.propertyExpressions
        }, pendingPwd)
        pendingConnPasswordsRef.current.delete(key)
        setPendingPasswordKeysRev(r => r + 1)
        store.setDraft<SsisConnectionManagerView>({
          targetKey: key,
          label: `${saved.name}${saved.scope === 'project' ? '.conmgr' : ''}`,
          base: saved,
          value: saved,
          dirty: false,
          saving: false
        })
        ssisStudio.markDocumentClean(propertiesDirtyDocId(key))
        notifications?.notify({
          key: `ssis:props-save:${key}`,
          severity: 'info',
          message: `Saved connection manager "${saved.name}".`
        })
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not save connection manager.'
        store.setDraft<SsisConnectionManagerView>({ ...current, saving: false, error: msg })
        notifications?.notify({ key: `ssis:props-err:${key}`, severity: 'error', message: msg })
        return false
      }
    }
    return true
  }, [target, store, ssisStudio, notifications, executeSaveProject])

  const saveDiskDraftRef = useRef(saveDiskDraft)
  saveDiskDraftRef.current = saveDiskDraft

  // Register dirty-document close guard for any dirty disk-backed draft on the current target.
  const draftDirty = Boolean(!liveSource && draft?.dirty)
  const draftLabel = draft?.label ?? ''
  const draftProjectId = target && ('projectId' in target ? target.projectId : undefined)
  useEffect(() => {
    if (!target || liveSource || !draftDirty || !targetKey) return
    const docId = propertiesDirtyDocId(targetKey)
    const capturedTarget = target
    const disp = ssisStudio.registerDirtyDocument({
      id: docId,
      name: draftLabel || targetMeta(capturedTarget).fallbackLabel,
      ...(draftProjectId ? { projectId: draftProjectId } : {}),
      revision: draftsRev
    }, () => saveDiskDraftRef.current(capturedTarget))
    return () => {
      // Only dispose when clean; dirty drafts persist across pane hide/target switch until saved or reverted!
      const stillDirty = store.draft(targetKey)?.dirty
      if (!stillDirty) disp.dispose()
    }
  }, [target, targetKey, liveSource, draftDirty, draftLabel, draftProjectId, draftsRev, ssisStudio, store])

  const handleRevertDraft = useCallback(() => {
    if (!targetKey || !draft) return
    pendingConnPasswordsRef.current.delete(targetKey)
    setPendingPasswordKeysRev(r => r + 1)
    store.setDraft({
      ...draft,
      value: draft.base,
      dirty: false,
      saving: false,
      error: undefined
    })
    ssisStudio.markDocumentClean(propertiesDirtyDocId(targetKey))
    notifications?.notify({
      key: `ssis:props-revert:${targetKey}`,
      severity: 'info',
      message: `Reverted unsaved changes to ${draft.label}.`
    })
  }, [targetKey, draft, store, ssisStudio, notifications])

  // Build descriptors from either the live designer source or the disk-backed draft.
  const descriptors = useMemo<readonly SsisPropertyDescriptor[] | null>(() => {
    void sourcesRev
    void draftsRev
    void pendingPasswordKeysRev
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
      const hasPendingPwd = Boolean(pendingConnPasswordsRef.current.get(targetKey))
      const effectiveView: SsisConnectionManagerView = hasPendingPwd ? { ...view, hasPassword: true } : view
      return buildConnectionPropertyDescriptors(effectiveView)
    }
    return null
  }, [target, targetKey, liveSource, draft, ownerProject, sourcesRev, draftsRev, pendingPasswordKeysRev])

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
        icon: 'ssis-solution',
        depth: 0
      })
    }

    const activePkgId = (target && 'packageId' in target && target.packageId)
      ? target.packageId
      : ssisStudio.getSnapshot().activePackageId ?? undefined
    if (activePkgId) {
      const pkgSource = store.liveSource(liveSourceKeyForPackage(activePkgId))
      if (pkgSource) {
        for (const obj of pkgSource.objects()) push(obj)
      }
      if (target && (target.kind === 'dfComponent' || target.kind === 'dfPath')) {
        const dfSource = store.liveSource(liveSourceKeyForDataFlow(target.packageId, target.taskId))
        if (dfSource) {
          for (const obj of dfSource.objects()) push(obj)
        }
      }
    }

    const connProjId = activeProject?.id ?? activePkgId
    if (connProjId) {
      for (const conn of connectionsByProject[connProjId] ?? []) {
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
  }, [workspaces, target, ssisStudio, store, connectionsByProject, sourcesRev])

  // Property mutation handlers
  const handleChange = useCallback((descriptorId: string, nextValue: string | undefined) => {
    if (!target) return
    if (liveSource) {
      liveSource.apply(target, descriptorId, nextValue)
      return
    }
    if (!draft) return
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
          pendingConnPasswordsRef.current.set(targetKey, nextValue)
          setPendingPasswordKeysRev(r => r + 1)
          store.setDraft({ ...cur, dirty: true, error: undefined })
        }
        return
      }
      const updated = applyConnectionPropertyChange(cur.value, descriptorId, nextValue)
      if (updated === cur.value) return
      store.setDraft({ ...cur, value: updated, dirty: true, error: undefined })
    }
  }, [target, targetKey, liveSource, draft, store])

  const handleEditExpression = useCallback((descriptor: SsisPropertyDescriptor) => {
    if (!target || !descriptor.supportsExpression) return
    const expressionName = descriptor.expressionName ?? descriptor.label
    const projectId = ('projectId' in target && target.projectId)
      ? target.projectId
      : ('packageId' in target && target.packageId ? target.packageId : '')
    const packageId = 'packageId' in target ? target.packageId : undefined
    const scopeId = liveSource?.expressionScopeId?.(target)
    const targetLabel = liveSource ? liveSource.labelOf(target) : targetMeta(target).fallbackLabel

    void openExpressionEditor({
      projectId,
      ...(packageId ? { packageId } : {}),
      ...(scopeId ? { scopeId } : {}),
      targetLabel,
      propertyName: expressionName,
      initialExpression: descriptor.expression ?? ''
    }).then(res => {
      if (!res.accepted) return
      const trimmed = res.expression.trim()
      const nextExpr = trimmed ? res.expression : undefined
      if (liveSource) {
        liveSource.applyExpression(target, expressionName, nextExpr)
        return
      }
      const curDraft = store.draft(targetKey)
      if (!curDraft) return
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
    })
  }, [target, targetKey, liveSource, store])

  const handleAddCustom = useCallback((key: string, value: string): string | null => {
    if (!target) return 'No target selected.'
    if (liveSource?.addCustomAttribute) {
      return liveSource.addCustomAttribute(target, key, value)
    }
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
  }, [target, liveSource, draft, store])

  const handleRemoveCustom = useCallback((descriptor: SsisPropertyDescriptor) => {
    if (!target) return
    if (liveSource?.removeCustomAttribute) {
      liveSource.removeCustomAttribute(target, descriptor.xmlKey)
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
  }, [target, liveSource, draft, store])

  const meta = targetMeta(target)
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
  const gridReadOnly = Boolean(isLockedProject || (!liveSource && draft?.saving))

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
        icon: 'settings-gear' as IconId,
        title: `Open full Connection Manager Editor for ${conn.name}`,
        onAction: () => ssisStudio.openConnectionEditor({ mode: 'edit', projectId: conn.projectId, connection: conn })
      }
    }
    if (liveSource?.editRich && (target.kind === 'executable' || target.kind === 'constraint' || target.kind === 'dfComponent')) {
      return {
        label: 'Edit…',
        icon: 'settings-gear' as IconId,
        title: `Open rich editor for ${targetLabel}`,
        onAction: () => liveSource.editRich?.(target)
      }
    }
    return undefined
  }, [target, isLockedProject, liveSource, draft, targetLabel, ssisStudio])

  const liveDirty = Boolean(liveSource?.isDirty())

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault()
      event.stopPropagation()
      if (liveSource) liveSource.save()
      else if (draft?.dirty && !draft.saving) void saveDiskDraft()
    }
  }, [liveSource, draft, saveDiskDraft])

  return <section
    className="ssis-properties-pane"
    aria-label="Properties"
    tabIndex={-1}
    onKeyDown={handleKeyDown}
  >
    {/* 40px Flush Header */}
    <div className="ssis-props-header" role="toolbar" aria-label="Properties toolbar">
      <div className="ssis-props-header-title">
        <Icon name="list-tree" />
        <strong>Properties</strong>
      </div>
      <div className="ssis-toolbar-grow" />
      <button
        type="button"
        className={`ui-button icon-button${pinned ? ' is-active' : ''}`}
        aria-pressed={pinned}
        aria-label={pinned ? 'Unpin Properties target' : 'Pin Properties target'}
        title={pinned ? 'Unpin target (resume following selection)' : 'Pin current target'}
        onClick={() => store.togglePinned()}
      >
        <Icon name={pinned ? 'pinned' : 'pin'} />
      </button>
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
    </div>

    {/* 36px Object Selector Bar */}
    <SsisPropertiesObjectPicker
      target={target}
      targetLabel={targetLabel}
      targetKindLabel={meta.kindLabel}
      targetIcon={meta.icon}
      options={pickerOptions}
      onSelectOption={picked => store.select(picked, 'explicit')}
      actionLabel={pickerAction?.label}
      actionIcon={pickerAction?.icon}
      actionTitle={pickerAction?.title}
      onAction={pickerAction?.onAction}
    />

    {/* Main Property Grid Body */}
    <div className="ssis-props-body">
      {!target ? <EmptyState
        className="ssis-properties-empty"
        icon="list-tree"
        title="No object selected."
        detail="Click a project, package, canvas background, task, constraint, or connection manager to inspect its properties."
      /> : loadingKey === targetKey ? <EmptyState
        className="ssis-properties-empty"
        icon="loading"
        title={`Loading ${targetLabel}…`}
      /> : loadError ? <EmptyState
        className="ssis-properties-empty"
        icon="warning"
        title="Could not load properties."
        detail={loadError}
      /> : !descriptors ? <EmptyState
        className="ssis-properties-empty"
        icon="info"
        title="Selected object is no longer available."
        detail="Select another item in Solution Explorer or on the package canvas."
      /> : <SsisPropertyGrid
        descriptors={descriptors}
        targetKey={targetKey}
        ariaLabel={`${targetLabel} properties`}
        readOnly={gridReadOnly}
        onChange={handleChange}
        onEditExpression={handleEditExpression}
        {...(supportsCustom && !isLockedProject ? {
          onAddCustom: handleAddCustom,
          onRemoveCustom: handleRemoveCustom,
          addCustomLabel
        } : {})}
        variant="pane"
      />}
    </div>

    {/* Fixed 28px Zero-Shift Sync / Save Footer */}
    <div className="ssis-props-footer" role="status" aria-live="polite">
      {!target ? <span className="ssis-props-footer-text">Ready</span>
        : liveSource ? <>
          <span className="ssis-props-footer-text">
            {liveDirty
              ? `Unsaved changes in ${liveSource.packageName || 'package'}.dtsx · Ctrl+S to save`
              : `Synced with ${liveSource.packageName || 'package'}.dtsx · Ctrl+S to save`}
          </span>
          {liveDirty && <button
            type="button"
            className="ui-button primary ssis-props-footer-btn"
            onClick={() => liveSource.save()}
          >
            <Icon name="save" />
            <span>Save</span>
          </button>}
        </> : draft ? <>
          <span className="ssis-props-footer-text">
            {draft.saving
              ? `Saving ${draft.label}…`
              : draft.dirty
                ? `Unsaved changes to ${draft.label}`
                : isLockedProject
                  ? `${draft.label} is locked (unlock to edit)`
                  : `Saved on disk · ${draft.label}`}
          </span>
          {draft.dirty && !isLockedProject && <div className="ssis-props-footer-actions">
            <button
              type="button"
              className="ui-button ssis-props-footer-btn"
              data-control-variant="secondary"
              disabled={draft.saving}
              onClick={handleRevertDraft}
            >
              Revert
            </button>
            <button
              type="button"
              className="ui-button primary ssis-props-footer-btn"
              disabled={draft.saving}
              onClick={() => { void saveDiskDraft() }}
            >
              <Icon name="save" />
              <span>Save</span>
            </button>
          </div>}
        </> : <span className="ssis-props-footer-text">Ready</span>}
    </div>

    <SsisProjectPasswordModal
      open={Boolean(pwdPrompt)}
      projectName={pwdPrompt?.projectName ?? ''}
      nextProtectionLevel={pwdPrompt?.nextProtectionLevel ?? 'EncryptSensitiveWithPassword'}
      packageCount={pwdPrompt?.packageCount ?? 0}
      connectionCount={pwdPrompt?.connectionCount ?? 0}
      vaultAvailable={vaultAvailable}
      busy={Boolean(pwdPrompt?.busy)}
      error={pwdPrompt?.error ?? ''}
      onSubmit={opts => {
        if (!pwdPrompt) return
        void executeSaveProject(pwdPrompt.projectId, `project:${pwdPrompt.projectId}`, opts)
      }}
      onCancel={() => setPwdPrompt(null)}
    />
  </section>
}
