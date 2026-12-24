// Calm Pro opt-in Blueprint Update Check & Semantic Diff Preview modal (PR 8D).
// Zero inline <svg>, zero Unicode arrows (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts),
// Escape-to-close via React onKeyDown (tests/keyboard-lint.test.ts).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  SsisBlueprintCheckUpdatesInput,
  SsisBlueprintCheckUpdatesResult,
  SsisBlueprintConnectionBindingInput,
  SsisBlueprintInputColumnBindingInput,
  SsisBlueprintInstanceUpdateView,
  SsisBlueprintPreviewReapplyInput,
  SsisBlueprintPreviewReapplyResult,
  SsisBlueprintReapplyInput,
  SsisBlueprintReapplyResult
} from '../../../shared/ssis-studio/blueprints'
import type { SsisConnectionManagerView } from '../../../shared/ssis-studio/connections'
import type { SsisDataFlowGraphDto } from '../../../shared/ssis-studio/dataflow'
import type { SsisSemanticDiffItemDto, SsisSemanticDiffPropertyDto } from '../../../shared/ssis-studio/diff'
import { formatDfConnectionManagerId } from '../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto } from '../../../shared/ssis-studio/graph'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { isBackdropPress } from '../kit/backdrop'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'
import type { UpstreamColumnOption } from './BlueprintInstantiateModal'

export interface BlueprintUpdateModalProps {
  readonly initialFilter?: SsisBlueprintCheckUpdatesInput
  readonly connectionsByProject?: Readonly<Record<string, readonly SsisConnectionManagerView[]>>
  readonly upstreamColumnsByPackage?: Readonly<Record<string, readonly UpstreamColumnOption[]>>
  readonly upstreamColumns?: readonly UpstreamColumnOption[]
  readonly onCheckUpdates: (input?: SsisBlueprintCheckUpdatesInput) => Promise<SsisBlueprintCheckUpdatesResult>
  readonly onPreviewReapply: (input: SsisBlueprintPreviewReapplyInput) => Promise<SsisBlueprintPreviewReapplyResult>
  readonly onReapply: (input: SsisBlueprintReapplyInput) => Promise<SsisBlueprintReapplyResult>
  readonly onApplied?: (result: SsisBlueprintReapplyResult, packageId: string) => void
  readonly onClose: () => void
}

const emptyConnectionsMap: Readonly<Record<string, readonly SsisConnectionManagerView[]>> = {}
const emptyUpstreamColumnsMap: Readonly<Record<string, readonly UpstreamColumnOption[]>> = {}
const emptyUpstreamColumns: readonly UpstreamColumnOption[] = []
const PREVIEW_DEBOUNCE_MS = 250

function instanceKey(inst: Pick<SsisBlueprintInstanceUpdateView, 'packageId' | 'instanceId'>): string {
  return `${inst.packageId}::${inst.instanceId}`
}

function countMissingSlots(inst: SsisBlueprintInstanceUpdateView): number {
  const s = inst.missingRequiredSlots
  return s.connections.length + s.parameters.length + s.variables.length + s.inputColumns.length
}

function sortInstances(items: readonly SsisBlueprintInstanceUpdateView[]): readonly SsisBlueprintInstanceUpdateView[] {
  const rank = (status: SsisBlueprintInstanceUpdateView['status']): number =>
    status === 'updateAvailable' ? 0 : status === 'missingBlueprint' ? 1 : 2
  return [...items].sort((a, b) => {
    const r = rank(a.status) - rank(b.status)
    if (r !== 0) return r
    const bp = a.blueprintName.localeCompare(b.blueprintName)
    if (bp !== 0) return bp
    return a.packageName.localeCompare(b.packageName)
  })
}

function buildConnectionRefId(conn: SsisConnectionManagerView): string {
  const scopePrefix = conn.scope === 'project' ? 'Project' : 'Package'
  return `${scopePrefix}.ConnectionManagers[${conn.name}]`
}

function collectDataFlowTaskIds(executables: readonly SsisExecutableDto[]): readonly string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  const walk = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      if ((exec.hasDataFlow || exec.kind === 'DataFlow') && exec.id && !seen.has(exec.id)) {
        seen.add(exec.id)
        ids.push(exec.id)
      }
      if (exec.executables?.length) walk(exec.executables)
      for (const eh of exec.eventHandlers ?? []) {
        if (eh.executables?.length) walk(eh.executables)
      }
    }
  }
  walk(executables)
  return ids
}

function extractUpstreamColumnsFromDataFlows(
  dataFlows: readonly SsisDataFlowGraphDto[],
  memberIds: readonly string[]
): readonly UpstreamColumnOption[] {
  if (dataFlows.length === 0) return emptyUpstreamColumns
  const memberSet = new Set(memberIds.filter(Boolean))
  const matchedFlows = memberSet.size > 0
    ? dataFlows.filter(df => df.components.some(c => memberSet.has(c.id) || memberSet.has(c.refId)))
    : []
  const targetFlows = matchedFlows.length > 0 ? matchedFlows : dataFlows

  const collectFromComponents = (includeMembers: boolean): UpstreamColumnOption[] => {
    const seen = new Set<string>()
    const out: UpstreamColumnOption[] = []
    for (const df of targetFlows) {
      for (const comp of df.components) {
        const isMember = memberSet.has(comp.id) || memberSet.has(comp.refId)
        if (!includeMembers && isMember) continue
        const primaryOutput = comp.outputs?.find(o => !o.isErrorOut) ?? comp.outputs?.[0]
        const defaultOutputId = primaryOutput?.id ?? `${comp.id}:out`
        const defaultOutputName = primaryOutput?.name ?? 'Output'
        for (const col of comp.columns ?? []) {
          if (col.isErrorColumn || !col.lineageId || seen.has(col.lineageId)) continue
          seen.add(col.lineageId)
          out.push({
            key: `${comp.id}:${defaultOutputId}:${col.lineageId}`,
            componentId: col.componentId || comp.id,
            componentName: col.componentName || col.originComponentName || comp.name,
            outputId: defaultOutputId,
            outputName: defaultOutputName,
            lineageId: col.lineageId,
            columnName: col.name,
            dataType: col.formattedType || col.dataType,
            length: col.length,
            precision: col.precision,
            scale: col.scale,
            codePage: col.codePage
          })
        }
        for (const output of comp.outputDetails ?? []) {
          if (output.isErrorOut) continue
          for (const col of output.outputColumns ?? []) {
            if (!col.lineageId || seen.has(col.lineageId)) continue
            seen.add(col.lineageId)
            out.push({
              key: `${comp.id}:${output.id}:${col.lineageId}`,
              componentId: comp.id,
              componentName: comp.name,
              outputId: output.id,
              outputName: output.name,
              lineageId: col.lineageId,
              columnName: col.name,
              dataType: col.dataType,
              length: col.length,
              precision: col.precision,
              scale: col.scale,
              codePage: col.codePage
            })
          }
        }
      }
    }
    return out
  }

  const nonMemberCols = collectFromComponents(false)
  const result = nonMemberCols.length > 0 ? nonMemberCols : collectFromComponents(true)
  return result.sort((a, b) =>
    a.componentName.localeCompare(b.componentName) || a.columnName.localeCompare(b.columnName)
  )
}

function visibleSlotEntries(bindings: Readonly<Record<string, string>>): readonly { readonly kind: string; readonly slot: string; readonly target: string }[] {
  const out: { readonly kind: string; readonly slot: string; readonly target: string }[] = []
  for (const [key, target] of Object.entries(bindings)) {
    if (key.startsWith('connectionId:')) continue
    const colon = key.indexOf(':')
    if (colon > 0) {
      out.push({ kind: key.slice(0, colon), slot: key.slice(colon + 1), target })
    } else {
      out.push({ kind: 'slot', slot: key, target })
    }
  }
  return out
}

function formatSlotKindLabel(kind: string): string {
  if (kind === 'connection') return 'Connection'
  if (kind === 'parameter') return 'Parameter'
  if (kind === 'variable') return 'Variable'
  if (kind === 'inputColumn') return 'Input Col'
  return 'Slot'
}

function changeBadgeLabel(kind: string): string {
  if (kind === 'added') return 'Added'
  if (kind === 'removed') return 'Removed'
  if (kind === 'modified') return 'Modified'
  return 'Unchanged'
}

function isMultilineOrCode(prop: SsisSemanticDiffPropertyDto): boolean {
  return prop.isCodeLike
    || prop.language !== 'plaintext'
    || (prop.beforeValue?.includes('\n') ?? false)
    || (prop.afterValue?.includes('\n') ?? false)
}

function DiffItemCard({ item }: { readonly item: SsisSemanticDiffItemDto }) {
  const [expanded, setExpanded] = useState(true)
  return (
    <div className={`ssis-bp-update-diff-item is-${item.changeKind}`}>
      <button
        type="button"
        className="ssis-bp-update-diff-item-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
      >
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
        <span className={`ssis-bp-update-change-pill is-${item.changeKind}`}>{changeBadgeLabel(item.changeKind)}</span>
        <span className="ssis-bp-update-diff-item-name">{item.name}</span>
        {item.objectType && <span className="ssis-bp-update-diff-item-type">{item.objectType}</span>}
        {item.summary && <span className="ssis-bp-update-diff-item-summary">{item.summary}</span>}
      </button>
      {expanded && item.properties.length > 0 && (
        <div className="ssis-bp-update-diff-props">
          {item.properties.map(prop => {
            const codeLike = isMultilineOrCode(prop)
            return (
              <div key={`${item.id}:${prop.path}`} className="ssis-bp-update-diff-prop">
                <div className="ssis-bp-update-diff-prop-head">
                  <span className="ssis-bp-update-diff-prop-label">{prop.label}</span>
                  {prop.path !== prop.label && <code className="ssis-bp-update-diff-prop-path">{prop.path}</code>}
                  {prop.language !== 'plaintext' && (
                    <span className="ssis-bp-update-diff-lang">{prop.language}</span>
                  )}
                </div>
                <div className={`ssis-bp-update-diff-pair${codeLike ? ' is-code' : ''}`}>
                  <div className="ssis-bp-update-diff-cell is-before">
                    <span className="ssis-bp-update-diff-side-lbl">Before</span>
                    {codeLike ? (
                      <pre className="ssis-bp-update-code">{prop.beforeValue ?? '(none)'}</pre>
                    ) : (
                      <span className="ssis-bp-update-scalar">{prop.beforeValue ?? '(none)'}</span>
                    )}
                  </div>
                  <div className="ssis-bp-update-diff-cell is-after">
                    <span className="ssis-bp-update-diff-side-lbl">After</span>
                    {codeLike ? (
                      <pre className="ssis-bp-update-code">{prop.afterValue ?? '(none)'}</pre>
                    ) : (
                      <span className="ssis-bp-update-scalar">{prop.afterValue ?? '(none)'}</span>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function BlueprintUpdateModal({
  initialFilter,
  connectionsByProject = emptyConnectionsMap,
  upstreamColumnsByPackage = emptyUpstreamColumnsMap,
  upstreamColumns = emptyUpstreamColumns,
  onCheckUpdates,
  onPreviewReapply,
  onReapply,
  onApplied,
  onClose
}: BlueprintUpdateModalProps) {
  const [filter, setFilter] = useState<SsisBlueprintCheckUpdatesInput | undefined>(initialFilter)
  const [instances, setInstances] = useState<readonly SsisBlueprintInstanceUpdateView[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [refreshGen, setRefreshGen] = useState(0)
  const [manualColSlots, setManualColSlots] = useState<Record<string, boolean>>({})
  const [preview, setPreview] = useState<SsisBlueprintPreviewReapplyResult | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewPending, setPreviewPending] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [busyApply, setBusyApply] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Overrides for any newly added required slots on the currently selected instance.
  const [connOverrides, setConnOverrides] = useState<Readonly<Record<string, string>>>({})
  const [paramOverrides, setParamOverrides] = useState<Readonly<Record<string, string>>>({})
  const [varOverrides, setVarOverrides] = useState<Readonly<Record<string, string>>>({})
  const [colOverrides, setColOverrides] = useState<Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>>({})
  const [overridesForKey, setOverridesForKey] = useState<string | null>(null)

  const [returnFocus] = useState(focusToReturn)
  const workbench = useOptionalWorkbench()
  const [autoDataFlowsByPackage, setAutoDataFlowsByPackage] = useState<Readonly<Record<string, readonly SsisDataFlowGraphDto[]>>>({})
  const autoDataFlowsCacheRef = useRef<Map<string, readonly SsisDataFlowGraphDto[]>>(new Map())
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const lastPreviewedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    aliveRef.current = true
    dialogRef.current?.focus()
    return () => {
      aliveRef.current = false
      loadSeqRef.current++
      previewSeqRef.current++
    }
  }, [])

  const loadInstances = useCallback(async (activeFilter?: SsisBlueprintCheckUpdatesInput, preserveSelectedKey?: string | null) => {
    const seq = ++loadSeqRef.current
    setLoadingList(true)
    setError('')
    try {
      const res = await onCheckUpdates(activeFilter)
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      const sorted = sortInstances(res.instances)
      setInstances(sorted)
      lastPreviewedKeyRef.current = null
      autoDataFlowsCacheRef.current.clear()
      setAutoDataFlowsByPackage(prev => (Object.keys(prev).length === 0 ? prev : {}))
      setRefreshGen(g => g + 1)
      setSelectedKey(prev => {
        const candidate = preserveSelectedKey !== undefined ? preserveSelectedKey : prev
        if (candidate && sorted.some(item => instanceKey(item) === candidate)) return candidate
        return sorted[0] ? instanceKey(sorted[0]) : null
      })
    } catch (err) {
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Could not check for blueprint updates.')
      setInstances([])
      setSelectedKey(null)
    } finally {
      if (aliveRef.current && seq === loadSeqRef.current) setLoadingList(false)
    }
  }, [onCheckUpdates])

  useEffect(() => {
    void loadInstances(filter)
  }, [filter, loadInstances])

  const selectedInstance = useMemo(
    () => instances.find(item => instanceKey(item) === selectedKey) ?? null,
    [instances, selectedKey]
  )

  // Reset slot override inputs whenever the selected instance changes.
  useEffect(() => {
    setConnOverrides(prev => (Object.keys(prev).length === 0 ? prev : {}))
    setParamOverrides(prev => (Object.keys(prev).length === 0 ? prev : {}))
    setVarOverrides(prev => (Object.keys(prev).length === 0 ? prev : {}))
    setColOverrides(prev => (Object.keys(prev).length === 0 ? prev : {}))
    setManualColSlots(prev => (Object.keys(prev).length === 0 ? prev : {}))
    setOverridesForKey(selectedKey)
    setPreview(null)
    setPreviewError('')
    setPreviewPending(false)
    lastPreviewedKeyRef.current = null
  }, [selectedKey])

  const availableConnections = useMemo<readonly SsisConnectionManagerView[]>(() => {
    if (!selectedInstance) return []
    if (selectedInstance.projectId && connectionsByProject[selectedInstance.projectId]) {
      return connectionsByProject[selectedInstance.projectId] ?? []
    }
    const all: SsisConnectionManagerView[] = []
    for (const list of Object.values(connectionsByProject)) all.push(...list)
    return all
  }, [connectionsByProject, selectedInstance])

  const connById = useMemo(
    () => new Map(availableConnections.map(c => [c.id, c])),
    [availableConnections]
  )

  const selectedPackageId = selectedInstance?.packageId ?? ''
  const selectedMissingInputColumnCount = selectedInstance?.missingRequiredSlots.inputColumns.length ?? 0
  const hasExplicitUpstreamColumns = Boolean(
    (selectedPackageId && (upstreamColumnsByPackage[selectedPackageId]?.length ?? 0) > 0)
    || upstreamColumns.length > 0
  )

  // Auto-load Data Flow upstream columns from SsisStudioService when caller props do not supply them (e.g. Shell.tsx).
  useEffect(() => {
    if (
      !selectedInstance
      || selectedInstance.kind !== 'dataFlow'
      || selectedMissingInputColumnCount === 0
      || hasExplicitUpstreamColumns
    ) {
      return
    }
    const ssisStudio = workbench?.ssisStudio
    if (!ssisStudio || typeof ssisStudio.loadPackageGraph !== 'function' || typeof ssisStudio.loadDataFlow !== 'function') {
      return
    }
    const pkgId = selectedInstance.packageId
    const cached = autoDataFlowsCacheRef.current.get(pkgId)
    if (cached) {
      setAutoDataFlowsByPackage(prev => (prev[pkgId] === cached ? prev : { ...prev, [pkgId]: cached }))
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const graph = await ssisStudio.loadPackageGraph(pkgId)
        if (cancelled || !aliveRef.current) return
        const taskIds = collectDataFlowTaskIds(graph.executables ?? [])
        if (taskIds.length === 0) {
          autoDataFlowsCacheRef.current.set(pkgId, [])
          setAutoDataFlowsByPackage(prev => ({ ...prev, [pkgId]: [] }))
          return
        }
        const settled = await Promise.allSettled(
          taskIds.map(taskId => ssisStudio.loadDataFlow({ packageId: pkgId, taskId }))
        )
        if (cancelled || !aliveRef.current) return
        const loadedFlows: SsisDataFlowGraphDto[] = []
        for (const res of settled) {
          if (res.status === 'fulfilled' && res.value) loadedFlows.push(res.value)
        }
        autoDataFlowsCacheRef.current.set(pkgId, loadedFlows)
        setAutoDataFlowsByPackage(prev => ({ ...prev, [pkgId]: loadedFlows }))
      } catch {
        // Fall back silently to manual lineageId input when package/data-flow metadata cannot be loaded.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [hasExplicitUpstreamColumns, refreshGen, selectedInstance, selectedMissingInputColumnCount, workbench])

  const availableUpstreamColumns = useMemo<readonly UpstreamColumnOption[]>(() => {
    if (!selectedInstance) return []
    const byPkg = upstreamColumnsByPackage[selectedInstance.packageId]
    if (byPkg && byPkg.length > 0) return byPkg
    if (upstreamColumns.length > 0) return upstreamColumns
    const autoFlows = autoDataFlowsByPackage[selectedInstance.packageId]
    if (autoFlows && autoFlows.length > 0) {
      return extractUpstreamColumnsFromDataFlows(autoFlows, selectedInstance.memberIds)
    }
    return emptyUpstreamColumns
  }, [autoDataFlowsByPackage, selectedInstance, upstreamColumns, upstreamColumnsByPackage])

  const selectedKind = selectedInstance?.kind

  const buildOverridePayload = useCallback((): Pick<
    SsisBlueprintPreviewReapplyInput,
    'connectionBindingOverrides' | 'parameterBindingOverrides' | 'variableBindingOverrides' | 'inputColumnBindingOverrides'
  > => {
    const connectionBindingOverrides: Record<string, SsisBlueprintConnectionBindingInput> = {}
    for (const [slot, connId] of Object.entries(connOverrides)) {
      const conn = connById.get(connId)
      if (conn) {
        connectionBindingOverrides[slot] = {
          connectionManagerId: selectedKind === 'dataFlow'
            ? formatDfConnectionManagerId(conn)
            : (conn.dtsId || conn.id),
          connectionManagerRefId: buildConnectionRefId(conn)
        }
      }
    }
    const parameterBindingOverrides: Record<string, string> = {}
    for (const [slot, val] of Object.entries(paramOverrides)) {
      if (val.trim()) parameterBindingOverrides[slot] = val.trim()
    }
    const variableBindingOverrides: Record<string, string> = {}
    for (const [slot, val] of Object.entries(varOverrides)) {
      if (val.trim()) variableBindingOverrides[slot] = val.trim()
    }
    const inputColumnBindingOverrides: Record<string, SsisBlueprintInputColumnBindingInput> = {}
    for (const [slot, col] of Object.entries(colOverrides)) {
      const trimmed = col.lineageId.trim()
      if (trimmed) inputColumnBindingOverrides[slot] = { ...col, lineageId: trimmed }
    }
    return {
      ...(Object.keys(connectionBindingOverrides).length > 0 ? { connectionBindingOverrides } : {}),
      ...(Object.keys(parameterBindingOverrides).length > 0 ? { parameterBindingOverrides } : {}),
      ...(Object.keys(variableBindingOverrides).length > 0 ? { variableBindingOverrides } : {}),
      ...(Object.keys(inputColumnBindingOverrides).length > 0 ? { inputColumnBindingOverrides } : {})
    }
  }, [colOverrides, connById, connOverrides, paramOverrides, selectedKind, varOverrides])

  const overridePayload = useMemo(() => buildOverridePayload(), [buildOverridePayload])
  const overridePayloadKey = useMemo(() => JSON.stringify(overridePayload), [overridePayload])
  const overridePayloadRef = useRef(overridePayload)
  overridePayloadRef.current = overridePayload
  const onPreviewReapplyRef = useRef(onPreviewReapply)
  onPreviewReapplyRef.current = onPreviewReapply

  // Load live in-memory Semantic Diff preview on selection (immediately) and on override edits (debounced ~250ms).
  useEffect(() => {
    if (!selectedInstance || selectedInstance.status !== 'updateAvailable') {
      previewSeqRef.current++
      lastPreviewedKeyRef.current = null
      setPreview(null)
      setPreviewLoading(false)
      setPreviewPending(false)
      setPreviewError('')
      return
    }
    const instKey = instanceKey(selectedInstance)
    const previewIdentity = `${instKey}@${selectedInstance.installedVersion}->${selectedInstance.latestVersion ?? ''}#${refreshGen}`
    // Wait for Effect 1 to reset previous instance's overrides before previewing the newly selected instance.
    if (overridesForKey !== instKey) return
    const isInitialForInstance = lastPreviewedKeyRef.current !== previewIdentity
    lastPreviewedKeyRef.current = previewIdentity

    const runPreview = () => {
      const seq = ++previewSeqRef.current
      setPreviewPending(false)
      setPreviewLoading(true)
      setPreviewError('')
      void onPreviewReapplyRef.current({
        packageId: selectedInstance.packageId,
        instanceId: selectedInstance.instanceId,
        ...overridePayloadRef.current
      }).then(res => {
        if (!aliveRef.current || seq !== previewSeqRef.current) return
        setPreview(res)
        setPreviewLoading(false)
      }).catch(err => {
        if (!aliveRef.current || seq !== previewSeqRef.current) return
        setPreviewError(err instanceof Error ? err.message : 'Could not generate semantic diff preview.')
        setPreviewLoading(false)
      })
    }

    if (isInitialForInstance) {
      runPreview()
      return () => {
        previewSeqRef.current++
      }
    }

    setPreviewPending(true)
    const timer = setTimeout(runPreview, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      previewSeqRef.current++
    }
  }, [overridePayloadKey, overridesForKey, refreshGen, selectedInstance?.installedVersion, selectedInstance?.instanceId, selectedInstance?.latestVersion, selectedInstance?.packageId, selectedInstance?.status])

  const outdatedInstances = useMemo(
    () => instances.filter(i => i.status === 'updateAvailable'),
    [instances]
  )
  const readyOutdatedInstances = useMemo(
    () => outdatedInstances.filter(i => countMissingSlots(i) === 0),
    [outdatedInstances]
  )
  const upToDateCount = useMemo(
    () => instances.filter(i => i.status === 'upToDate').length,
    [instances]
  )
  const localEditCount = useMemo(
    () => instances.filter(i => i.hasLocalEdits).length,
    [instances]
  )

  const close = () => {
    if (busyApply) return
    onClose()
    returnFocusTo(returnFocus)
  }

  const handleApplySelected = async () => {
    if (!selectedInstance || selectedInstance.status !== 'updateAvailable' || !preview?.canApply || busyApply) return
    setBusyApply(true)
    setError('')
    setNotice('')
    try {
      const overrides = buildOverridePayload()
      const applied = await onReapply({
        packageId: selectedInstance.packageId,
        instanceId: selectedInstance.instanceId,
        ...overrides
      })
      if (!aliveRef.current) return
      onApplied?.(applied, selectedInstance.packageId)
      setNotice(`Updated ${applied.blueprintName} in ${selectedInstance.packageName} to v${applied.appliedVersion}.`)
      await loadInstances(filter, instanceKey(selectedInstance))
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Could not re-apply blueprint.')
    } finally {
      if (aliveRef.current) setBusyApply(false)
    }
  }

  const handleApplyAllOutdated = async () => {
    if (readyOutdatedInstances.length === 0 || busyApply) return
    setBusyApply(true)
    setError('')
    setNotice('')
    let appliedCount = 0
    const failed: string[] = []
    for (const inst of readyOutdatedInstances) {
      if (!aliveRef.current) return
      try {
        const res = await onReapply({
          packageId: inst.packageId,
          instanceId: inst.instanceId
        })
        if (!aliveRef.current) return
        appliedCount++
        onApplied?.(res, inst.packageId)
      } catch (err) {
        if (!aliveRef.current) return
        const msg = err instanceof Error ? err.message : 'failed'
        failed.push(`${inst.blueprintName} (${inst.packageName}): ${msg}`)
      }
    }
    if (!aliveRef.current) return
    const skippedCount = outdatedInstances.length - readyOutdatedInstances.length
    const parts: string[] = []
    if (appliedCount > 0) parts.push(`Updated ${appliedCount} blueprint ${appliedCount === 1 ? 'instance' : 'instances'}.`)
    if (skippedCount > 0) parts.push(`${skippedCount} skipped pending new required slot bindings.`)
    if (parts.length > 0) setNotice(parts.join(' '))
    if (failed.length > 0) setError(failed.join(' | '))
    await loadInstances(filter, selectedKey)
    if (aliveRef.current) setBusyApply(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !busyApply) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  // Always render new required slot controls from the saved instance's missingRequiredSlots so typing
  // never unmounts the active <input>/<select> mid-keystroke; use preview.missingRequiredSlots for live bound state.
  const requiredNewSlots = selectedInstance?.missingRequiredSlots
  const stillMissingSlots = preview?.missingRequiredSlots ?? selectedInstance?.missingRequiredSlots
  const hasNewRequiredSlots = requiredNewSlots
    ? (requiredNewSlots.connections.length + requiredNewSlots.parameters.length + requiredNewSlots.variables.length + requiredNewSlots.inputColumns.length) > 0
    : false
  const stillMissingConnNames = useMemo(
    () => new Set((stillMissingSlots?.connections ?? []).map(s => s.name.toLowerCase())),
    [stillMissingSlots]
  )
  const stillMissingParamNames = useMemo(
    () => new Set((stillMissingSlots?.parameters ?? []).map(s => s.name.toLowerCase())),
    [stillMissingSlots]
  )
  const stillMissingVarNames = useMemo(
    () => new Set((stillMissingSlots?.variables ?? []).map(s => s.name.toLowerCase())),
    [stillMissingSlots]
  )
  const stillMissingColNames = useMemo(
    () => new Set((stillMissingSlots?.inputColumns ?? []).map(s => s.name.toLowerCase())),
    [stillMissingSlots]
  )
  const preservedEntries = useMemo(
    () => visibleSlotEntries(preview?.preservedSlotBindings ?? selectedInstance?.slotBindings ?? {}),
    [preview?.preservedSlotBindings, selectedInstance?.slotBindings]
  )

  return (
    <div className="ssis-bp-backdrop ssis-bp-update-backdrop" onClick={event => { if (isBackdropPress(event)) close() }}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="connection-modal ssis-modal ssis-bp-modal ssis-bp-update-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssis-bp-update-title"
        aria-describedby="ssis-bp-update-desc"
        onKeyDown={onKeyDown}
      >
        <div className="ssis-bp-header ssis-bp-update-header">
          <div className="ssis-bp-header-left">
            <span className="ssis-bp-header-icon" aria-hidden="true">
              <Icon name="layers" />
            </span>
            <div>
              <h2 id="ssis-bp-update-title" className="ssis-bp-title">Check for Blueprint Updates</h2>
              <p id="ssis-bp-update-desc" className="ssis-bp-subtitle">
                {loadingList
                  ? 'Scanning tracked blueprint instances across the solution…'
                  : `${outdatedInstances.length} ${outdatedInstances.length === 1 ? 'update' : 'updates'} available · ${upToDateCount} up to date${localEditCount > 0 ? ` · ${localEditCount} with local edits` : ''}`}
              </p>
            </div>
          </div>
          <div className="ssis-bp-update-header-actions">
            {(filter?.packageId || filter?.blueprintName) && (
              <button
                type="button"
                className="ui-button ssis-bp-update-filter-reset"
                data-control-variant="secondary"
                disabled={loadingList || busyApply}
                onClick={() => setFilter(undefined)}
              >
                <Icon name="filter" />
                <span>
                  Filtered{filter.blueprintName ? `: ${filter.blueprintName}` : ''} · Show All
                </span>
              </button>
            )}
            <button
              type="button"
              className="ui-button icon-button"
              aria-label="Refresh blueprint update status"
              title="Refresh blueprint update status"
              disabled={loadingList || busyApply}
              onClick={() => { void loadInstances(filter, selectedKey) }}
            >
              <Icon name={loadingList ? 'loading' : 'refresh'} spin={loadingList} />
            </button>
            <button
              type="button"
              className="ui-button icon-button"
              aria-label="Close Blueprint Updates"
              disabled={busyApply}
              onClick={close}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>

        {(error || notice) && (
          <div className="ssis-bp-update-banners">
            {error && (
              <div className="ssis-bp-error" role="alert">
                <Icon name="warning" />
                <span>{error}</span>
              </div>
            )}
            {notice && (
              <div className="ssis-bp-update-notice" role="status">
                <Icon name="pass" />
                <span>{notice}</span>
              </div>
            )}
          </div>
        )}

        <div className="ssis-bp-update-split">
          <div className="ssis-bp-update-list" role="listbox" aria-label="Tracked blueprint instances">
            {loadingList && instances.length === 0 ? (
              <div className="ssis-bp-update-empty">
                <Icon name="loading" spin />
                <span>Scanning solution packages…</span>
              </div>
            ) : instances.length === 0 ? (
              <div className="ssis-bp-update-empty">
                <Icon name="layers" />
                <span>No tracked blueprint instances found in open packages.</span>
              </div>
            ) : (
              instances.map(inst => {
                const key = instanceKey(inst)
                const isSelected = key === selectedKey
                const missingCount = countMissingSlots(inst)
                return (
                  <button
                    key={key}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`ssis-bp-update-row${isSelected ? ' is-selected' : ''}`}
                    onClick={() => setSelectedKey(key)}
                  >
                    <div className="ssis-bp-update-row-top">
                      <span className="ssis-bp-update-row-name">
                        <Icon name={inst.kind === 'controlFlow' ? 'ssis-controlflow' : 'ssis-dataflow'} />
                        <span>{inst.blueprintName}</span>
                      </span>
                      <span className={`ssis-tree-pill ${inst.kind === 'controlFlow' ? 'is-bp-cf' : 'is-bp-df'}`}>
                        {inst.kind === 'controlFlow' ? 'CF' : 'DF'}
                      </span>
                    </div>
                    <div className="ssis-bp-update-row-pkg">
                      <Icon name="ssis-package" />
                      <span>{inst.packageName}</span>
                      {inst.namePrefix && <span className="ssis-bp-update-prefix-tag">{inst.namePrefix}*</span>}
                    </div>
                    <div className="ssis-bp-update-row-pills">
                      {inst.status === 'updateAvailable' && (
                        <span className="ssis-bp-update-pill is-outdated">
                          <span>Update Available</span>
                          <span className="ssis-bp-update-ver">
                            <span>{inst.installedVersion}</span>
                            <Icon name="arrow-right" />
                            <span>{inst.latestVersion ?? '?'}</span>
                          </span>
                        </span>
                      )}
                      {inst.status === 'upToDate' && (
                        <span className="ssis-bp-update-pill is-uptodate">
                          <Icon name="pass" />
                          <span>Up to Date</span>
                          <span className="ssis-bp-update-ver">v{inst.installedVersion}</span>
                        </span>
                      )}
                      {inst.status === 'missingBlueprint' && (
                        <span className="ssis-bp-update-pill is-missing">
                          <Icon name="error" />
                          <span>Missing Blueprint</span>
                        </span>
                      )}
                      {inst.hasLocalEdits && (
                        <span className="ssis-bp-update-pill is-local-edits" title="Tasks or components in this instance were locally edited after insertion">
                          <Icon name="warning" />
                          <span>Local Edits Warning</span>
                        </span>
                      )}
                      {inst.status === 'updateAvailable' && missingCount > 0 && (
                        <span className="ssis-bp-update-pill is-slot-req">
                          <span>{missingCount} new {missingCount === 1 ? 'slot' : 'slots'}</span>
                        </span>
                      )}
                    </div>
                  </button>
                )
              })
            )}
          </div>

          <div className="ssis-bp-update-detail" aria-label="Semantic Diff Preview">
            {!selectedInstance ? (
              <div className="ssis-bp-update-empty">
                <Icon name="git-compare" />
                <span>Select a blueprint instance on the left to inspect its status and Semantic Diff preview.</span>
              </div>
            ) : (
              <>
                <div className="ssis-bp-update-detail-head">
                  <div className="ssis-bp-update-detail-title-row">
                    <h3>{selectedInstance.blueprintName}</h3>
                    <span className={`ssis-pill ${selectedInstance.kind === 'controlFlow' ? 'info' : 'ok'}`}>
                      {selectedInstance.kind === 'controlFlow' ? 'Control Flow' : 'Data Flow'}
                    </span>
                    <span className="ssis-bp-meta-pill">{selectedInstance.packageName}</span>
                    {selectedInstance.status === 'updateAvailable' && selectedInstance.latestVersion && (
                      <span className="ssis-bp-update-ver-badge">
                        <span>v{selectedInstance.installedVersion}</span>
                        <Icon name="arrow-right" />
                        <span>v{selectedInstance.latestVersion}</span>
                      </span>
                    )}
                    {selectedInstance.status === 'upToDate' && (
                      <span className="ssis-bp-update-pill is-uptodate">
                        <Icon name="pass" />
                        <span>Up to Date · v{selectedInstance.installedVersion}</span>
                      </span>
                    )}
                  </div>
                  <div className="ssis-bp-update-detail-meta">
                    <span>Instance <code>{selectedInstance.instanceId}</code></span>
                    <span>{selectedInstance.memberIds.length} tracked {selectedInstance.memberIds.length === 1 ? 'member' : 'members'}</span>
                    {selectedInstance.namePrefix && <span>Prefix <code>{selectedInstance.namePrefix}</code></span>}
                  </div>
                </div>

                {selectedInstance.hasLocalEdits && (
                  <div className="ssis-bp-update-warn-banner" role="alert">
                    <Icon name="warning" />
                    <div>
                      <strong>Local Edits Warning:</strong> Tasks or components in this blueprint instance were customized in{' '}
                      <strong>{selectedInstance.packageName}</strong> after insertion. Review the Semantic Diff below carefully
                      before re-applying — external constraints, Data Flow paths, and slot bindings will be preserved.
                    </div>
                  </div>
                )}

                {preview?.warnings.filter(w => !w.startsWith('Local edits detected')).map((warn, idx) => (
                  <div key={`warn-${idx}`} className="ssis-bp-update-warn-banner">
                    <Icon name="info" />
                    <span>{warn}</span>
                  </div>
                ))}

                {preservedEntries.length > 0 && (
                  <section className="ssis-bp-update-slots-card" aria-label="Preserved Slot Bindings">
                    <div className="ssis-bp-slot-heading">
                      <Icon name="plug" />
                      <span>Preserved Slot Bindings ({preservedEntries.length})</span>
                    </div>
                    <div className="ssis-bp-update-slot-chips">
                      {preservedEntries.map(entry => (
                        <div key={`${entry.kind}:${entry.slot}`} className="ssis-bp-update-slot-chip">
                          <span className="ssis-bp-update-slot-kind">{formatSlotKindLabel(entry.kind)}</span>
                          <code>{entry.slot}</code>
                          <Icon name="arrow-right" />
                          <code className="ssis-bp-update-slot-target">{entry.target}</code>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {selectedInstance.status === 'updateAvailable' && hasNewRequiredSlots && requiredNewSlots && (
                  <section className="ssis-bp-update-new-slots" aria-label="New Required Slots">
                    <div className="ssis-bp-slot-heading">
                      <Icon name="warning" />
                      <span>Bind New Required Slots</span>
                    </div>
                    {requiredNewSlots.connections.map(slot => {
                      const isStillMissing = stillMissingConnNames.has(slot.name.toLowerCase())
                      return (
                        <div key={`new-conn:${slot.name}`} className="ssis-bp-slot-row">
                          <div className="ssis-bp-slot-label">
                            <code>{slot.name}</code>
                            {slot.creationName && <span className="ssis-bp-slot-type">{slot.creationName}</span>}
                            {isStillMissing
                              ? <span className="ssis-binding-req">req</span>
                              : <span className="ssis-bp-update-pill is-uptodate">Bound</span>}
                          </div>
                          <select
                            className="ui-field"
                            aria-label={`Bind new connection slot ${slot.name}`}
                            value={connOverrides[slot.name] ?? ''}
                            disabled={busyApply}
                            onChange={ev => setConnOverrides(prev => ({ ...prev, [slot.name]: ev.target.value }))}
                          >
                            <option value="">Select Connection Manager…</option>
                            {availableConnections.map(c => (
                              <option key={c.id} value={c.id}>
                                {c.name} ({c.scope === 'project' ? 'Project' : 'Package'} · {c.creationName})
                              </option>
                            ))}
                          </select>
                        </div>
                      )
                    })}
                    {requiredNewSlots.parameters.map(slot => {
                      const isStillMissing = stillMissingParamNames.has(slot.name.toLowerCase())
                      return (
                        <div key={`new-param:${slot.name}`} className="ssis-bp-slot-row">
                          <div className="ssis-bp-slot-label">
                            <code>{slot.originalRef || `$Project::${slot.name}`}</code>
                            {isStillMissing
                              ? <span className="ssis-binding-req">req</span>
                              : <span className="ssis-bp-update-pill is-uptodate">Bound</span>}
                          </div>
                          <input
                            type="text"
                            className="ui-field"
                            aria-label={`Bind new parameter slot ${slot.name}`}
                            placeholder="$Project::ParameterName"
                            value={paramOverrides[slot.name] ?? ''}
                            disabled={busyApply}
                            onChange={ev => setParamOverrides(prev => ({ ...prev, [slot.name]: ev.target.value }))}
                          />
                        </div>
                      )
                    })}
                    {requiredNewSlots.variables.map(slot => {
                      const isStillMissing = stillMissingVarNames.has(slot.name.toLowerCase())
                      return (
                        <div key={`new-var:${slot.name}`} className="ssis-bp-slot-row">
                          <div className="ssis-bp-slot-label">
                            <code>{slot.originalRef || `User::${slot.name}`}</code>
                            {isStillMissing
                              ? <span className="ssis-binding-req">req</span>
                              : <span className="ssis-bp-update-pill is-uptodate">Bound</span>}
                          </div>
                          <input
                            type="text"
                            className="ui-field"
                            aria-label={`Bind new variable slot ${slot.name}`}
                            placeholder="User::VariableName"
                            value={varOverrides[slot.name] ?? ''}
                            disabled={busyApply}
                            onChange={ev => setVarOverrides(prev => ({ ...prev, [slot.name]: ev.target.value }))}
                          />
                        </div>
                      )
                    })}
                    {requiredNewSlots.inputColumns.map(slot => {
                      const isStillMissing = stillMissingColNames.has(slot.name.toLowerCase())
                      const currentBinding = colOverrides[slot.name]
                      const matchedOption = currentBinding
                        ? availableUpstreamColumns.find(opt =>
                            opt.lineageId === currentBinding.lineageId
                            && (!currentBinding.upstreamComponentId || opt.componentId === currentBinding.upstreamComponentId)
                          )
                        : undefined
                      const useManual = availableUpstreamColumns.length === 0 || Boolean(manualColSlots[slot.name])
                      return (
                        <div key={`new-col:${slot.name}`} className="ssis-bp-slot-row">
                          <div className="ssis-bp-slot-label">
                            <code>{slot.name}</code>
                            {slot.dataType && <span className="ssis-bp-slot-type">{slot.dataType}</span>}
                            {isStillMissing
                              ? <span className="ssis-binding-req">req</span>
                              : <span className="ssis-bp-update-pill is-uptodate">Bound</span>}
                          </div>
                          {availableUpstreamColumns.length > 0 && !useManual ? (
                            <select
                              className="ui-field"
                              aria-label={`Bind new input column slot ${slot.name}`}
                              value={matchedOption?.key ?? ''}
                              disabled={busyApply}
                              onChange={ev => {
                                const val = ev.target.value
                                if (val === '__manual__') {
                                  setManualColSlots(prev => ({ ...prev, [slot.name]: true }))
                                  return
                                }
                                const chosen = availableUpstreamColumns.find(opt => opt.key === val)
                                setColOverrides(prev => {
                                  const next = { ...prev }
                                  if (!chosen) {
                                    delete next[slot.name]
                                  } else {
                                    next[slot.name] = {
                                      upstreamComponentId: chosen.componentId,
                                      upstreamOutputId: chosen.outputId,
                                      lineageId: chosen.lineageId,
                                      columnName: chosen.columnName,
                                      ...(chosen.dataType ? { dataType: chosen.dataType } : {})
                                    }
                                  }
                                  return next
                                })
                              }}
                            >
                              <option value="">-- Select upstream column --</option>
                              {availableUpstreamColumns.map(opt => (
                                <option key={opt.key} value={opt.key}>
                                  {opt.componentName}.{opt.columnName}{opt.dataType ? ` (${opt.dataType})` : ''}
                                </option>
                              ))}
                              <option value="__manual__">Enter lineageId manually…</option>
                            </select>
                          ) : (
                            <div className="ssis-bp-col-manual">
                              <input
                                type="text"
                                className="ui-field"
                                aria-label={`Bind new input column slot ${slot.name}`}
                                placeholder="Upstream output column lineageId"
                                value={currentBinding?.lineageId ?? ''}
                                disabled={busyApply}
                                onChange={ev => {
                                  const lid = ev.target.value
                                  setColOverrides(prev => {
                                    const next = { ...prev }
                                    if (!lid) { delete next[slot.name] }
                                    else {
                                      next[slot.name] = {
                                        upstreamComponentId: '',
                                        upstreamOutputId: '',
                                        lineageId: lid,
                                        columnName: slot.name
                                      }
                                    }
                                    return next
                                  })
                                }}
                              />
                              {availableUpstreamColumns.length > 0 && (
                                <button
                                  type="button"
                                  className="ui-button"
                                  data-control-variant="secondary"
                                  data-control-size="dense"
                                  disabled={busyApply}
                                  onClick={() => setManualColSlots(prev => ({ ...prev, [slot.name]: false }))}
                                >
                                  Pick Column
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </section>
                )}

                {selectedInstance.status === 'missingBlueprint' ? (
                  <div className="ssis-bp-update-empty is-card">
                    <Icon name="error" />
                    <span>
                      Blueprint folder <code>blueprints/{selectedInstance.blueprintName}/</code> no longer exists in this solution.
                      Existing package tasks remain valid standalone SSIS XML.
                    </span>
                  </div>
                ) : selectedInstance.status === 'upToDate' ? (
                  <div className="ssis-bp-update-empty is-card">
                    <Icon name="pass" />
                    <span>
                      This instance matches <strong>{selectedInstance.blueprintName}</strong> v{selectedInstance.installedVersion}. No re-apply needed.
                    </span>
                  </div>
                ) : !preview && previewLoading ? (
                  <div className="ssis-bp-update-empty is-card">
                    <Icon name="loading" spin />
                    <span>Computing in-memory Semantic Diff preview (zero disk writes)…</span>
                  </div>
                ) : !preview && previewError ? (
                  <div className="ssis-bp-error" role="alert">
                    <Icon name="warning" />
                    <span>{previewError}</span>
                  </div>
                ) : preview ? (
                  <section
                    className={`ssis-bp-update-diff${previewLoading || previewPending ? ' is-refreshing' : ''}`}
                    aria-label="Semantic Diff Preview Results"
                    aria-busy={previewLoading || previewPending}
                  >
                    {previewError && (
                      <div className="ssis-bp-error" role="alert">
                        <Icon name="warning" />
                        <span>{previewError}</span>
                      </div>
                    )}
                    <div className="ssis-bp-update-diff-bar">
                      <span className="ssis-bp-update-diff-heading">
                        <Icon name={previewLoading ? 'loading' : 'git-compare'} spin={previewLoading} />
                        <span>Semantic Diff Preview</span>
                        {(previewLoading || previewPending) && (
                          <span className="ssis-bp-meta-pill" role="status">Refreshing…</span>
                        )}
                      </span>
                      <div className="ssis-bp-update-diff-counts">
                        <span className="ssis-bp-update-count is-added">+{preview.semanticDiff.addedCount} added</span>
                        <span className="ssis-bp-update-count is-modified">~{preview.semanticDiff.modifiedCount} modified</span>
                        <span className="ssis-bp-update-count is-removed">-{preview.semanticDiff.removedCount} removed</span>
                      </div>
                    </div>
                    {preview.semanticDiff.items.length === 0 ? (
                      <div className="ssis-bp-update-empty is-card">
                        <Icon name="info" />
                        <span>
                          {preview.canApply
                            ? 'No structural task or property changes detected; re-applying will update the tracked version metadata.'
                            : 'Bind the new required slot(s) above to generate the full Semantic Diff preview.'}
                        </span>
                      </div>
                    ) : (
                      <div className="ssis-bp-update-diff-list">
                        {preview.semanticDiff.items.map(item => (
                          <DiffItemCard key={item.id} item={item} />
                        ))}
                      </div>
                    )}
                  </section>
                ) : null}
              </>
            )}
          </div>
        </div>

        <div className="ssis-bp-footer ssis-bp-update-footer">
          <span className="ssis-bp-update-footer-note">
            <Icon name="info" />
            <span>Opt-in only — packages are never overwritten automatically.</span>
          </span>
          <div className="ssis-bp-update-footer-actions">
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busyApply}
              onClick={close}
            >
              Close
            </button>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busyApply || loadingList || readyOutdatedInstances.length === 0}
              onClick={() => { void handleApplyAllOutdated() }}
            >
              <Icon name={busyApply ? 'loading' : 'sync'} spin={busyApply} />
              <span>Re-apply All Outdated ({readyOutdatedInstances.length})</span>
            </button>
            <button
              type="button"
              className="ui-button primary"
              disabled={
                busyApply
                || previewLoading
                || previewPending
                || !selectedInstance
                || selectedInstance.status !== 'updateAvailable'
                || !preview?.canApply
              }
              onClick={() => { void handleApplySelected() }}
            >
              <Icon name={busyApply ? 'loading' : 'check'} spin={busyApply} />
              <span>{busyApply ? 'Re-applying…' : 'Re-apply Selected Blueprint'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
