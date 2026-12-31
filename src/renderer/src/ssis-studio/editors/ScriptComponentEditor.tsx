// Calm Pro native Data Flow Script Component Editor (Wave 2).
// Fixed-height 5-tab editor: Script & Role (with safety lock when paths connected or externalized),
// Input Columns (hidden for Source), Inputs & Outputs (Sync/Async + output column grid),
// Connections (this.Connections.<Name>), and References (NuGet + Verify + Shared Libraries).
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { SsisConnectionManagerView } from '../../../../shared/ssis-studio/connections'
import type {
  SsisDataFlowColumnDto,
  SsisDataFlowComponentDto,
  SsisDataFlowRole
} from '../../../../shared/ssis-studio/dataflow'
import {
  applyScriptComponentConfig,
  extractScriptComponentConfig,
  formatDfConnectionManagerId,
  formatSsisDataTypeOptionLabel,
  normalizeDerivedColumnFacets,
  parseScriptVariableCsv,
  ssisDataTypeFacetMeta,
  ssisDataTypes,
  type ScriptComponentConfig,
  type ScriptComponentConnectionConfig,
  type ScriptComponentInputColumnConfig,
  type ScriptComponentInputUsage,
  type ScriptComponentOutputColumnConfig,
  type ScriptComponentOutputConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  type SsisScriptInspectTargetView,
  type SsisScriptNuGetPackageRef,
  type SsisScriptSharedLibraryRef,
  type SsisScriptTier,
  type SsisSharedScriptIndexEntry
} from '../../../../shared/ssis-studio/scripts'
import Icon from '../../Icon'
import { useChosenSharedScript } from './chosen-shared-script'
import { useScriptEditorRuns, type ScriptEditorOutcome } from './script-editor-runs'
import ScriptReferencesEditor from './ScriptReferencesEditor'
import type { SsisEditScriptRequest, SsisScriptVariableOption } from './SsisEditorModal'
import { uniqueName } from './unique-name'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'
import DialogFooter from '../../kit/DialogFooter'
import Segmented from '../../kit/Segmented'
import TabLabel from '../../kit/TabLabel'
import { SsisEditorItemVersionContext, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'

export interface ScriptComponentEditorProps {
  readonly component: SsisDataFlowComponentDto
  readonly upstreamColumns: readonly SsisDataFlowColumnDto[]
  readonly connections: readonly SsisConnectionManagerView[]
  readonly projectId?: string
  readonly packageId: string
  readonly trusted?: boolean
  readonly availableVariables?: readonly SsisScriptVariableOption[]
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly hasConnectedPaths?: boolean
  readonly initialTier?: SsisScriptTier
  readonly nameProblem?: SsisNameProblem
  /** False when the item could not take the changes. */
  readonly onApply: (updated: SsisDataFlowComponentDto) => boolean | void
  /** Asked before anything is written; false when something else has to be finished first. */
  readonly mayApply?: () => boolean
  readonly onApplyAndEditScript?: (updated: SsisDataFlowComponentDto, opts: SsisEditScriptRequest) => Promise<ScriptEditorOutcome>
  /** Links the script in the package and returns the component as it is afterwards. */
  readonly onLinkSharedScript?: (sharedSourcePath: string, isOpen: () => boolean) => Promise<SsisDataFlowComponentDto>
  readonly onPromoteScript?: () => void
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onLinkPendingChange?: (pending: boolean) => void
}

type ScriptCompTab = 'script' | 'inputColumns' | 'io' | 'connections' | 'references'
type FacetField = 'length' | 'precision' | 'scale' | 'codePage'

function toRowIdentifier(colName: string): string {
  const cleaned = colName.replace(/[^A-Za-z0-9_]/g, '')
  if (!cleaned) return 'Column'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

function formatVarCsv(list: readonly string[]): string {
  return list.join(', ')
}

export default function ScriptComponentEditor({
  component,
  upstreamColumns,
  connections,
  projectId,
  packageId,
  trusted = false,
  availableVariables = [],
  sharedScripts = [],
  hasConnectedPaths = false,
  initialTier = 'tierA',
  nameProblem,
  onApply,
  mayApply = () => true,
  onApplyAndEditScript,
  onLinkSharedScript,
  onPromoteScript,
  onCancel,
  onDirtyChange,
  onLinkPendingChange
}: ScriptComponentEditorProps) {
  const [tab, setTab] = useState<ScriptCompTab>('script')
  const [config, setConfig] = useItemState<ScriptComponentConfig>(() => extractScriptComponentConfig(component))
  const [roVarsText, setRoVarsText] = useItemState(() => formatVarCsv(extractScriptComponentConfig(component).readOnlyVariables))
  const [rwVarsText, setRwVarsText] = useItemState(() => formatVarCsv(extractScriptComponentConfig(component).readWriteVariables))
  const [selectedOutputIdx, setSelectedOutputIdx] = useState(0)
  const [facetDrafts, setFacetDrafts] = useItemState<Readonly<Record<string, string>>>(() => ({}))

  // Live backend inspection state
  const [inspected, setInspected] = useState<SsisScriptInspectTargetView | null>(null)
  const [inspectLoading, setInspectLoading] = useState(false)
  const tierId = useId()
  const [tier, setTier] = useState<SsisScriptTier>(initialTier)
  const [packages, setPackages] = useState<readonly SsisScriptNuGetPackageRef[]>([])
  const [sharedLibraries, setSharedLibraries] = useState<readonly SsisScriptSharedLibraryRef[]>([])
  const [selectedSharedPath, setSelectedSharedPath] = useState('')
  const [linkingBusy, setLinkingBusy] = useState(false)
  const [action, setAction] = useState<'apply' | 'edit' | null>(null)
  const actionBusy = action !== null
  const runs = useScriptEditorRuns()
  /** Whether what runs may go on to link and apply: the editor is open, and a close has not let its changes go. */
  const goesOn = () => aliveRef.current && !runs.left()
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')

  // The answer about the saved script can arrive after the user has chosen another one.
  const chosenPathRef = useRef(false)
  const sourceRef = useRef<HTMLSelectElement>(null)
  const sourceHintId = useId()

  const refsDirtyRef = useRef(false)
  const aliveRef = useRef(true)

  // The RefId it was saved with: `refId` changes with a name that is not saved yet, and the script is looked up in the saved package.
  const targetId = component.id || component.refId
  // Linking saves the package first, a new name included.
  const linkedIdRef = useRef<string>(undefined)
  // A link that was already being written when a close let the changes go. What is unsaved must stay as it was answered for, so it shows only if the editor stays.
  const linkedLeavingRef = useRef(false)
  const compSharedScripts = useMemo(
    () => sharedScripts.filter(s => s.kind === 'scriptComponent'),
    [sharedScripts]
  )

  const refreshInspection = useCallback(async () => {
    const api = window.varia?.ssisStudio?.inspectScriptTarget
    if (!api) return
    setInspectLoading(true)
    try {
      const res = await api({
        ...(projectId ? { projectId } : {}),
        packageId,
        targetId: linkedIdRef.current ?? targetId
      })
      if (!aliveRef.current) return
      if (res.ok) {
        const data = res.value
        setInspected(data)
        if (!refsDirtyRef.current) {
          if (data.externalized) {
            setTier(data.tier)
          }
          if (data.externalized || data.packages.length > 0 || data.sharedLibraries.length > 0) {
            setPackages(data.packages)
            setSharedLibraries(data.sharedLibraries)
          }
        }
        if (data.isLinked && data.sourcePath && !chosenPathRef.current) {
          setSelectedSharedPath(data.sourcePath)
        }
      }
    } catch {
      // Unsaved brand-new components may not be on disk yet.
    } finally {
      if (aliveRef.current) setInspectLoading(false)
    }
  }, [projectId, packageId, targetId])

  useEffect(() => {
    aliveRef.current = true
    void refreshInspection()
    return () => { aliveRef.current = false }
  }, [refreshInspection])

  // An item taken over again has the id that the link's save gave it, and any later one.
  const itemVersion = useContext(SsisEditorItemVersionContext)
  useLayoutEffect(() => { linkedIdRef.current = undefined }, [itemVersion])

  const isExternalized = Boolean(inspected?.externalized)
  const tierLock = isExternalized ? 'Switch Execution Tier in the C# Script Editor (Edit Script…)' : undefined
  const isLinked = Boolean(inspected?.isLinked)
  const isVisualBasic = config.language.trim().toLowerCase() === 'visualbasic'
  const roleLocked = hasConnectedPaths || isExternalized
  const roleLockReason = hasConnectedPaths && isExternalized
    ? 'Pipeline role is locked while paths are connected and an externalized script exists.'
    : hasConnectedPaths
      ? 'Pipeline role is locked while Data Flow paths are connected. Disconnect paths to change role.'
      : isExternalized
        ? 'Pipeline role is locked once the C# script has been externalized to preserve generated wrappers.'
        : undefined

  const chosenScript = useChosenSharedScript({
    chosen: selectedSharedPath || null,
    linkedPath: isLinked ? inspected?.sourcePath : undefined,
    isVisualBasic,
    onLink: onLinkSharedScript && (async sharedSourcePath => {
      const linked = await onLinkSharedScript(sharedSourcePath, goesOn)
      linkedIdRef.current = linked.id
      linkedLeavingRef.current = runs.left()
      return linked
    }),
    onPendingChange: onLinkPendingChange
  })

  const chosenScriptRef = useRef(chosenScript)
  chosenScriptRef.current = chosenScript

  const linkedEntry = useMemo(
    () => compSharedScripts.find(s => s.sourcePath.toLowerCase() === (inspected?.sourcePath || selectedSharedPath).toLowerCase()),
    [compSharedScripts, inspected?.sourcePath, selectedSharedPath]
  )

  useEffect(() => {
    if (config.role === 'Source' && tab === 'inputColumns') {
      setTab('script')
    }
  }, [config.role, tab])

  useEffect(() => {
    if (selectedOutputIdx >= config.outputs.length && config.outputs.length > 0) {
      setSelectedOutputIdx(0)
    }
  }, [selectedOutputIdx, config.outputs.length])

  const updateConfig = (updater: (prev: ScriptComponentConfig) => ScriptComponentConfig) => {
    onDirtyChange?.(true)
    setConfig(updater)
  }

  const handleRoleChange = (nextRole: SsisDataFlowRole) => {
    if (roleLocked || nextRole === config.role) return
    updateConfig(prev => {
      if (nextRole === 'Source') {
        const baseOutputs: readonly ScriptComponentOutputConfig[] = prev.outputs.length > 0
          ? prev.outputs.map(o => ({ ...o, isSynchronous: false, synchronousInputId: undefined }))
          : [{ id: 'sc-out-0', name: 'Output 0', isSynchronous: false, columns: [] }]
        return {
          ...prev,
          role: 'Source',
          inputColumns: [],
          outputs: baseOutputs
        }
      }
      if (nextRole === 'Destination') {
        return {
          ...prev,
          role: 'Destination',
          outputs: []
        }
      }
      // Transform
      const baseOutputs: readonly ScriptComponentOutputConfig[] = prev.outputs.length > 0
        ? prev.outputs
        : [{ id: 'sc-out-0', name: 'Output 0', isSynchronous: true, columns: [] }]
      return {
        ...prev,
        role: 'Transform',
        outputs: baseOutputs
      }
    })
  }

  // Build unified Input Columns list from upstreamColumns + any already-selected inputColumns not in upstream.
  const allUpstreamRows = useMemo(() => {
    const byLid = new Map<string, {
      readonly lineageId: string
      readonly name: string
      readonly formattedType: string
      readonly dataType?: string
      readonly length?: number
      readonly precision?: number
      readonly scale?: number
      readonly codePage?: number
    }>()
    for (const col of upstreamColumns) {
      if (col.isErrorColumn) continue
      const key = (col.lineageId || col.name).toLowerCase()
      if (!byLid.has(key)) {
        byLid.set(key, {
          lineageId: col.lineageId || col.name,
          name: col.name,
          formattedType: col.formattedType || col.dataType || 'wstr',
          dataType: col.dataType,
          length: col.length,
          precision: col.precision,
          scale: col.scale,
          codePage: col.codePage
        })
      }
    }
    for (const selected of config.inputColumns) {
      const key = selected.lineageId.toLowerCase()
      if (!byLid.has(key)) {
        byLid.set(key, {
          lineageId: selected.lineageId,
          name: selected.name,
          formattedType: selected.dataType || 'wstr',
          dataType: selected.dataType,
          length: selected.length,
          precision: selected.precision,
          scale: selected.scale,
          codePage: selected.codePage
        })
      }
    }
    return [...byLid.values()]
  }, [upstreamColumns, config.inputColumns])

  const selectedInByLid = useMemo(() => {
    const map = new Map<string, ScriptComponentInputColumnConfig>()
    for (const col of config.inputColumns) {
      map.set(col.lineageId.toLowerCase(), col)
    }
    return map
  }, [config.inputColumns])

  const toggleInputColumn = (row: typeof allUpstreamRows[number]) => {
    const key = row.lineageId.toLowerCase()
    updateConfig(prev => {
      const exists = prev.inputColumns.some(c => c.lineageId.toLowerCase() === key)
      if (exists) {
        return {
          ...prev,
          inputColumns: prev.inputColumns.filter(c => c.lineageId.toLowerCase() !== key)
        }
      }
      const added: ScriptComponentInputColumnConfig = {
        id: `sc-in-${crypto.randomUUID()}`,
        lineageId: row.lineageId,
        name: row.name,
        cachedName: row.name,
        usageType: 'readOnly',
        ...(row.dataType ? { dataType: row.dataType } : {}),
        ...(row.length !== undefined ? { length: row.length } : {}),
        ...(row.precision !== undefined ? { precision: row.precision } : {}),
        ...(row.scale !== undefined ? { scale: row.scale } : {}),
        ...(row.codePage !== undefined ? { codePage: row.codePage } : {})
      }
      return { ...prev, inputColumns: [...prev.inputColumns, added] }
    })
  }

  const setInputColumnUsage = (lineageId: string, usageType: ScriptComponentInputUsage) => {
    const key = lineageId.toLowerCase()
    updateConfig(prev => ({
      ...prev,
      inputColumns: prev.inputColumns.map(c => c.lineageId.toLowerCase() === key ? { ...c, usageType } : c)
    }))
  }

  // Output & Output Column management
  const activeOutput = config.outputs[selectedOutputIdx] ?? config.outputs[0]

  const updateOutputAt = (idx: number, updater: (out: ScriptComponentOutputConfig) => ScriptComponentOutputConfig) => {
    updateConfig(prev => ({
      ...prev,
      outputs: prev.outputs.map((o, i) => i === idx ? updater(o) : o)
    }))
  }

  const addAsyncOutput = () => {
    const existingNames = new Set(config.outputs.map(o => o.name.toLowerCase()))
    let n = config.outputs.length
    let name = `Output ${n}`
    while (existingNames.has(name.toLowerCase())) {
      n++
      name = `Output ${n}`
    }
    const nextOut: ScriptComponentOutputConfig = {
      id: `sc-out-${crypto.randomUUID()}`,
      name,
      isSynchronous: false,
      columns: []
    }
    const nextIdx = config.outputs.length
    updateConfig(prev => ({ ...prev, outputs: [...prev.outputs, nextOut] }))
    setSelectedOutputIdx(nextIdx)
  }

  const removeOutputAt = (idx: number) => {
    if (config.outputs.length <= 1) return
    updateConfig(prev => ({
      ...prev,
      outputs: prev.outputs.filter((_, i) => i !== idx)
    }))
    setSelectedOutputIdx(prev => Math.max(0, Math.min(prev, config.outputs.length - 2)))
  }

  const addOutputColumn = () => {
    if (!activeOutput) return
    const targetIdx = Math.min(selectedOutputIdx, config.outputs.length - 1)
    const col: ScriptComponentOutputColumnConfig = {
      id: `sc-col-${crypto.randomUUID()}`,
      name: uniqueName('OutputColumn', activeOutput.columns.length + 1, activeOutput.columns.map(column => column.name)),
      dataType: 'wstr',
      length: 50
    }
    updateOutputAt(targetIdx, out => ({ ...out, columns: [...out.columns, col] }))
  }

  const updateOutputColumn = (colId: string, patch: Partial<ScriptComponentOutputColumnConfig>) => {
    const targetIdx = Math.min(selectedOutputIdx, config.outputs.length - 1)
    updateOutputAt(targetIdx, out => ({
      ...out,
      columns: out.columns.map(c => c.id === colId ? { ...c, ...patch } : c)
    }))
  }

  const removeOutputColumn = (colId: string) => {
    const targetIdx = Math.min(selectedOutputIdx, config.outputs.length - 1)
    setFacetDrafts(prev => {
      const next = { ...prev }
      delete next[`${colId}:length`]
      delete next[`${colId}:precision`]
      delete next[`${colId}:scale`]
      delete next[`${colId}:codePage`]
      return next
    })
    updateOutputAt(targetIdx, out => ({
      ...out,
      columns: out.columns.filter(c => c.id !== colId)
    }))
  }

  const getFacetText = (row: ScriptComponentOutputColumnConfig, field: FacetField): string => {
    const key = `${row.id}:${field}`
    if (key in facetDrafts) return facetDrafts[key]!
    return row[field] !== undefined ? String(row[field]) : ''
  }

  const handleFacetChange = (row: ScriptComponentOutputColumnConfig, field: FacetField, raw: string, min: number, max: number) => {
    const key = `${row.id}:${field}`
    setFacetDrafts(prev => ({ ...prev, [key]: raw }))
    const trimmed = raw.trim()
    if (trimmed === '') {
      if (field !== 'codePage') updateOutputColumn(row.id, { [field]: undefined })
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
      updateOutputColumn(row.id, { [field]: parsed })
    }
  }

  const handleFacetBlur = (row: ScriptComponentOutputColumnConfig, field: FacetField, min: number, max: number, emptyDefault?: number) => {
    const key = `${row.id}:${field}`
    const raw = facetDrafts[key]
    if (raw === undefined) return
    const trimmed = raw.trim()
    let nextVal: number | undefined
    if (trimmed === '') {
      nextVal = emptyDefault
    } else {
      const parsed = Number.parseInt(trimmed, 10)
      nextVal = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : (row[field] ?? emptyDefault)
    }
    updateOutputColumn(row.id, { [field]: nextVal })
    setFacetDrafts(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  // Connections tab handlers
  const addConnectionRow = () => {
    const firstConn = connections[0]
    const row: ScriptComponentConnectionConfig = {
      id: `sc-conn-${crypto.randomUUID()}`,
      name: uniqueName('Connection', config.connections.length + 1, config.connections.map(connection => connection.name)),
      connectionManagerId: firstConn && formatDfConnectionManagerId(firstConn),
      connectionManagerRefId: firstConn ? `${firstConn.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${firstConn.name}]` : ''
    }
    updateConfig(prev => ({ ...prev, connections: [...prev.connections, row] }))
  }

  const updateConnectionRow = (idx: number, patch: Partial<ScriptComponentConnectionConfig>) => {
    updateConfig(prev => ({
      ...prev,
      connections: prev.connections.map((c, i) => i === idx ? { ...c, ...patch } : c)
    }))
  }

  const removeConnectionRow = (idx: number) => {
    updateConfig(prev => ({
      ...prev,
      connections: prev.connections.filter((_, i) => i !== idx)
    }))
  }

  const buildUpdatedComponent = (): SsisDataFlowComponentDto => {
    const finalConfig: ScriptComponentConfig = {
      ...config,
      readOnlyVariables: parseScriptVariableCsv(roVarsText),
      readWriteVariables: parseScriptVariableCsv(rwVarsText)
    }
    return applyScriptComponentConfig(component, finalConfig)
  }

  // The fields stay open while the references are saved, so what is applied after that is read again.
  const latestRef = useRef({ build: buildUpdatedComponent, tier, packages, sharedLibraries, role: config.role })
  latestRef.current = { build: buildUpdatedComponent, tier, packages, sharedLibraries, role: config.role }

  const persistExternalizedRefsIfNeeded = async (): Promise<void> => {
    if (!isExternalized || !inspected?.sourcePath || !refsDirtyRef.current) return
    const api = window.varia?.ssisStudio?.updateScriptManifestReferences
    if (!api) return
    const saving = latestRef.current
    const res = await api({
      ...(projectId ? { projectId } : { packageId }),
      sourcePath: inspected.sourcePath,
      packages: [...saving.packages],
      sharedLibraries: [...saving.sharedLibraries]
    })
    if (!res.ok) {
      throw new Error(res.error || 'Could not save script reference changes.')
    }
    if (!aliveRef.current) return
    const latest = latestRef.current
    if (latest.packages !== saving.packages || latest.sharedLibraries !== saving.sharedLibraries) return persistExternalizedRefsIfNeeded()
    refsDirtyRef.current = false
  }

  const nameCheck = useObjectNameCheck(config.name, nameProblem, () => setTab('script'))
  const refuseChoice = (): boolean => {
    if (!chosenScript.refuse()) return false
    flushSync(() => setTab('script'))
    sourceRef.current?.focus()
    return true
  }
  const refuseRef = useRef((): boolean => false)
  refuseRef.current = () => nameCheck.refuse() || refuseChoice()

  /** Saves the references and links the chosen script. False when what was typed meanwhile keeps the editor from applying. */
  const prepareApply = async (): Promise<boolean> => {
    await persistExternalizedRefsIfNeeded()
    if (!goesOn() || refuseRef.current() || !mayApply()) return false
    if (chosenScriptRef.current.pending) await chosenScriptRef.current.link()
    return goesOn()
  }

  /** What an earlier attempt failed on may be settled by now, also when this one is refused for something else. */
  const startAttempt = () => setActionError('')

  const handleApplyOnly = async (): Promise<boolean> => {
    if (runs.busy()) return false
    startAttempt()
    if (!mayApply() || refuseRef.current()) return false
    return await runs.run(async () => {
      const linksFirst = chosenScript.pending
      setAction('apply')
      try {
        if (!await prepareApply()) return 'failed'
        const applied = onApply(latestRef.current.build()) !== false
        if (!applied && linksFirst) void refreshInspection()
        return applied ? 'applied' : 'failed'
      } catch (err) {
        if (goesOn()) {
          setActionError(err instanceof Error ? err.message : 'Could not save Script Component changes.')
        }
        return 'failed'
      } finally {
        if (aliveRef.current) setAction(null)
      }
    }) === 'applied'
  }
  const applyRef = useRef(handleApplyOnly)
  applyRef.current = handleApplyOnly
  useRegisterSsisEditorApply(() => runs.settle(() => applyRef.current()), buildUpdatedComponent, startAttempt, {
    leave: runs.leave,
    stay: () => {
      if (!linkedLeavingRef.current) return
      linkedLeavingRef.current = false
      void refreshInspection()
    }
  })

  const handleApplyAndEdit = async () => {
    if (runs.busy() || isVisualBasic || !onApplyAndEditScript) return
    startAttempt()
    if (!mayApply() || refuseRef.current()) return
    await runs.run(async () => {
      const linksFirst = chosenScript.pending
      let outcome: ScriptEditorOutcome = 'failed'
      setAction('edit')
      try {
        if (await prepareApply()) {
          const latest = latestRef.current
          // A shared script has its own tier and references.
          outcome = await onApplyAndEditScript(latest.build(), linksFirst ? { role: latest.role } : {
            tier: latest.tier,
            role: latest.role,
            initialPackages: latest.packages,
            initialSharedLibraries: latest.sharedLibraries
          })
        }
      } catch (err) {
        if (goesOn()) setActionError(err instanceof Error ? err.message : 'Could not open Script Editor.')
      }
      // The editor can stay open after the script was linked.
      if (goesOn() && linksFirst && outcome !== 'applied') await refreshInspection()
      // Drawn at once, as a save that waited goes on with it.
      if (aliveRef.current) flushSync(() => setAction(null))
      return outcome
    })
  }

  const handleLinkShared = async (sourcePath: string) => {
    if (!onLinkSharedScript || !sourcePath || runs.busy()) return
    await runs.run(async () => {
      setLinkingBusy(true)
      setActionError('')
      setActionNotice('')
      try {
        await chosenScript.link()
        if (!goesOn()) return 'failed'
        setActionNotice(`Linked to ${sourcePath}.`)
        await refreshInspection()
        return 'open'
      } catch (err) {
        if (!goesOn()) return 'failed'
        setActionError(err instanceof Error ? err.message : 'Could not link shared script.')
        return 'failed'
      } finally {
        if (aliveRef.current) flushSync(() => setLinkingBusy(false))
      }
    })
  }

  const totalOutColCount = config.outputs.reduce((acc, o) => acc + o.columns.length, 0)
  const totalRefCount = packages.length + sharedLibraries.length
  const displayFolder = inspected?.sourcePath || `scripts/<Package>/${config.name.trim() || component.name}/`

  const appendVarSuggestion = (which: 'ro' | 'rw', varName: string) => {
    if (!varName) return
    if (which === 'ro') {
      const current = parseScriptVariableCsv(roVarsText)
      if (current.some(v => v.toLowerCase() === varName.toLowerCase())) return
      setRoVarsText(formatVarCsv([...current, varName]))
      onDirtyChange?.(true)
    } else {
      const current = parseScriptVariableCsv(rwVarsText)
      if (current.some(v => v.toLowerCase() === varName.toLowerCase())) return
      setRwVarsText(formatVarCsv([...current, varName]))
      onDirtyChange?.(true)
    }
  }

  return <div className="ssis-ed-shell" {...chosenScript.editorProps}>
    <div className="ssis-ed-tabs" role="tablist" aria-label="Script Component sections">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'script'}
        className="page-tab"
        onClick={() => setTab('script')}
      >
        <Icon name="ssis-script" />
        <TabLabel text="Script & Role" />
      </button>
      {config.role !== 'Source' && <button
        type="button"
        role="tab"
        aria-selected={tab === 'inputColumns'}
        className="page-tab"
        onClick={() => setTab('inputColumns')}
      >
        <Icon name="list-flat" />
        <TabLabel text="Input Columns" />
        <span className="ssis-ed-badge">{config.inputColumns.length} / {allUpstreamRows.length}</span>
      </button>}
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'io'}
        className="page-tab"
        onClick={() => setTab('io')}
      >
        <Icon name="ssis-dataflow" />
        <TabLabel text="Inputs & Outputs" />
        {totalOutColCount > 0 && <span className="ssis-ed-badge">{totalOutColCount}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'connections'}
        className="page-tab"
        onClick={() => setTab('connections')}
      >
        <Icon name="database" />
        <TabLabel text="Connections" />
        {config.connections.length > 0 && <span className="ssis-ed-badge">{config.connections.length}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'references'}
        className="page-tab"
        onClick={() => setTab('references')}
      >
        <Icon name="package" />
        <TabLabel text="References" />
        {totalRefCount > 0 && <span className="ssis-ed-badge">{totalRefCount}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {isVisualBasic && <div className="ssis-ed-banner info" role="status">
        <Icon name="info" />
        <span>Visual Basic (.vb) Script Components are preserved losslessly on save and deploy; inline Roslyn editing requires C#.</span>
      </div>}

      {actionError && <div className="ssis-ed-banner err" role="alert">
        <Icon name="error" />
        <span>{actionError}</span>
      </div>}

      {actionNotice && <div className="ssis-ed-banner info" role="status">
        <Icon name="check" />
        <span>{actionNotice}</span>
      </div>}

      {tab === 'script' && <div className="ssis-ed-stack">
        <div className="ssis-script-ed-cta">
          <div className="ssis-script-ed-cta-copy">
            <div className="ssis-script-ed-cta-head">
              <strong>
                {isLinked
                  ? 'Linked shared component script'
                  : isExternalized
                    ? 'Externalized component script'
                    : 'Data Flow Script Component'}
              </strong>
              <span className="ssis-script-ed-path" title={displayFolder}>{displayFolder}</span>
              <span className="ssis-pill info">{config.role}</span>
              {inspectLoading && <span className="ssis-pill neutral">Loading…</span>}
            </div>
            <span className="ssis-ed-hint">
              Regenerates <code className="ssis-ed-mono">BufferWrapper.g.cs</code>, <code className="ssis-ed-mono">ComponentWrapper.g.cs</code>, and <code className="ssis-ed-mono">DtsVariables.g.cs</code> automatically.
            </span>
          </div>
          <button
            type="button"
            className="ui-button primary"
            disabled={isVisualBasic || linkingBusy || actionBusy || !onApplyAndEditScript}
            title={isVisualBasic
              ? 'Inline Roslyn editing requires C#'
              : 'Apply changes and open Script Component code in Monaco + Roslyn'}
            onClick={() => { void handleApplyAndEdit() }}
          >
            <Icon name={action === 'edit' ? 'loading' : 'ssis-script'} />
            <span>Edit Script…</span>
          </button>
        </div>

        <div className="ssis-ed-grid-2 ssis-script-ed-fields">
          <ObjectNameField label="Component Name" ariaLabel="Script Component Name" value={config.name} check={nameCheck} onChange={name => updateConfig(prev => ({ ...prev, name }))} />

          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">Pipeline Role</span>
              {config.vstaProjectName && <span className="ssis-ed-mono ssis-ed-muted">{config.vstaProjectName}</span>}
            </span>
            <select
              className="ui-field"
              aria-label="Pipeline Role"
              disabled={roleLocked}
              title={roleLockReason}
              value={config.role}
              onChange={event => handleRoleChange(event.target.value as SsisDataFlowRole)}
            >
              <option value="Source">Source (CreateNewOutputRows)</option>
              <option value="Transform">Transformation (ProcessInputRow)</option>
              <option value="Destination">Destination (Consume rows)</option>
            </select>
            {roleLocked && <span className="ssis-script-ed-lock-hint">
              <Icon name="lock" />
              <span>{roleLockReason}</span>
            </span>}
          </label>

          <div className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">Script Source</span>
              {chosenScript.hint && <span key={String(chosenScript.refused)} id={sourceHintId} className={`ssis-field-hint ssis-ed-label-hint${chosenScript.refused ? ' is-error' : ''}`} role={chosenScript.refused ? 'alert' : undefined} title={chosenScript.hint}>
                {chosenScript.hint}
              </span>}
            </span>
            <div className="ssis-ed-inline-add">
              <select
                ref={sourceRef}
                className="ui-field ssis-ed-mono"
                aria-label="Script Source"
                aria-describedby={chosenScript.hint ? sourceHintId : undefined}
                data-ssis-non-dirty="true"
                disabled={linkingBusy || actionBusy}
                value={selectedSharedPath}
                onChange={event => { chosenPathRef.current = true; setSelectedSharedPath(event.target.value) }}
              >
                <option value="" disabled={isLinked}>Package-Local · {isLinked ? 'detach the script to use one' : displayFolder}</option>
                {selectedSharedPath && !compSharedScripts.some(entry => entry.sourcePath === selectedSharedPath) && <option value={selectedSharedPath}>Shared · {selectedSharedPath}</option>}
                {compSharedScripts.map(entry => (
                  <option key={entry.sourcePath} value={entry.sourcePath}>
                    Shared · {entry.sourcePath} ({entry.usageSummary})
                  </option>
                ))}
              </select>
              {chosenScript.pending && onLinkSharedScript && <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={linkingBusy || actionBusy || isVisualBasic}
                onClick={() => { void handleLinkShared(selectedSharedPath) }}
              >
                <Icon name={linkingBusy ? 'loading' : 'link'} />
                <span>Link</span>
              </button>}
            </div>
          </div>

          <div className="ssis-ed-field">
            <span className="ssis-ed-label">Execution Tier</span>
            <Segmented id={tierId} label="Script Component Execution Tier" value={tier} disabled={isVisualBasic || isExternalized} onChange={next => { setTier(next as SsisScriptTier); onDirtyChange?.(true) }} segments={[
              { value: 'tierA', label: `Tier A · ${defaultTierATargetFramework}`, title: tierLock },
              { value: 'tierB', label: `Tier B · ${defaultTierBDisplayName}`, title: tierLock }
            ]} />
            {isExternalized && !isVisualBasic && <span className="ssis-script-ed-lock-hint">
              <Icon name="lock" />
              <span>Switch Execution Tier in the C# Script Editor (Edit Script…)</span>
            </span>}
          </div>

          <div className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">ReadOnlyVariables</span>
              {availableVariables.length > 0 && <select
                className="ui-field ssis-ed-mono"
                aria-label="Insert ReadOnly Variable"
                data-ssis-non-dirty="true"
                style={{ width: '140px', height: '22px', minHeight: '22px' }}
                value=""
                onChange={event => appendVarSuggestion('ro', event.target.value)}
              >
                <option value="">+ Insert Var…</option>
                {availableVariables.map(v => <option key={v.name} value={v.name}>{v.name}</option>)}
              </select>}
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="ReadOnlyVariables"
              placeholder="User::BatchId, $Project::Env"
              value={roVarsText}
              onChange={event => setRoVarsText(event.target.value)}
            />
          </div>

          <div className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">ReadWriteVariables</span>
              {availableVariables.some(v => !v.readOnly && !v.name.startsWith('$') && !/^System::/i.test(v.name)) && <select
                className="ui-field ssis-ed-mono"
                aria-label="Insert ReadWrite Variable"
                data-ssis-non-dirty="true"
                style={{ width: '140px', height: '22px', minHeight: '22px' }}
                value=""
                onChange={event => appendVarSuggestion('rw', event.target.value)}
              >
                <option value="">+ Insert Var…</option>
                {availableVariables
                  .filter(v => !v.readOnly && !v.name.startsWith('$') && !/^System::/i.test(v.name))
                  .map(v => <option key={v.name} value={v.name}>{v.name}</option>)}
              </select>}
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="ReadWriteVariables"
              placeholder="User::ProcessedRows"
              value={rwVarsText}
              onChange={event => setRwVarsText(event.target.value)}
            />
          </div>
        </div>

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">Description</span>
          <input
            type="text"
            className="ui-field"
            aria-label="Script Component Description"
            maxLength={4096}
            placeholder="Optional description"
            value={config.description}
            onChange={event => updateConfig(prev => ({ ...prev, description: event.target.value }))}
          />
        </label>
      </div>}

      {tab === 'inputColumns' && config.role !== 'Source' && <div className="ssis-ed-stack">
        <span className="ssis-ed-hint">
          Choose which upstream columns appear on <code className="ssis-ed-mono">Input0Buffer</code> and whether the script can modify them in place.
        </span>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table ssis-script-ed-table-fixed" aria-label="Script Component input columns">
            <colgroup>
              <col style={{ width: '48px' }} />
              <col style={{ width: '28%' }} />
              <col style={{ width: '18%' }} />
              <col style={{ width: '22%' }} />
              <col style={{ width: '24%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>Use</th>
                <th>Upstream Column</th>
                <th>SSIS Type</th>
                <th>Usage Type</th>
                <th>Buffer Property</th>
              </tr>
            </thead>
            <tbody>
              {allUpstreamRows.length === 0 ? <tr>
                <td colSpan={5} className="ssis-ed-empty-cell">
                  No upstream columns available yet. Connect an upstream component to Input 0 first.
                </td>
              </tr> : allUpstreamRows.map(row => {
                const selected = selectedInByLid.get(row.lineageId.toLowerCase())
                const checked = Boolean(selected)
                return <tr key={row.lineageId}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Include upstream column ${row.name}`}
                      checked={checked}
                      onChange={() => toggleInputColumn(row)}
                    />
                  </td>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title={row.name}>{row.name}</td>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title={row.formattedType}>{row.formattedType}</td>
                  <td>
                    <select
                      className="ui-field"
                      aria-label={`Usage Type for ${row.name}`}
                      disabled={!checked}
                      value={selected?.usageType ?? 'readOnly'}
                      onChange={event => setInputColumnUsage(row.lineageId, event.target.value as ScriptComponentInputUsage)}
                    >
                      <option value="readOnly">ReadOnly</option>
                      <option value="readWrite">ReadWrite</option>
                    </select>
                  </td>
                  <td className="ssis-ed-mono ssis-script-ed-trunc" title={checked ? `Row.${toRowIdentifier(row.name)}` : ''}>
                    {checked ? `Row.${toRowIdentifier(row.name)}` : <span className="ssis-ed-muted">—</span>}
                  </td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
      </div>}

      {tab === 'io' && <div className="ssis-ed-stack">
        {config.role === 'Destination' ? <div className="ssis-ed-banner info" role="note">
          <Icon name="info" />
          <span>Destination Script Components consume <code className="ssis-ed-mono">Input 0</code> and emit no downstream data outputs.</span>
        </div> : <>
          <div className="ssis-ed-section-head">
            <div className="ssis-script-ed-out-tabs">
              {config.outputs.map((out, idx) => <button
                key={out.id}
                type="button"
                className={`ui-button${idx === selectedOutputIdx ? ' primary' : ''}`}
                data-control-variant={idx === selectedOutputIdx ? undefined : 'secondary'}
                onClick={() => setSelectedOutputIdx(idx)}
              >
                <span>{out.name}</span>
              </button>)}
              {activeOutput && config.role === 'Transform' && <label className="ssis-ed-check">
                <input
                  type="checkbox"
                  aria-label="Synchronous (input 0)"
                  checked={activeOutput.isSynchronous}
                  onChange={event => updateOutputAt(selectedOutputIdx, o => ({
                    ...o,
                    isSynchronous: event.target.checked
                  }))}
                />
                <span>Synchronous (input 0)</span>
              </label>}
              {activeOutput && config.role === 'Source' && <span className="ssis-pill info">Asynchronous · Source</span>}
            </div>
            <div className="ssis-ed-row-actions">
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={addOutputColumn}>
                <Icon name="add" />
                <span>Add Output Column</span>
              </button>
              <button type="button" className="ui-button" data-control-variant="secondary" onClick={addAsyncOutput}>
                <Icon name="add" />
                <span>Add Async Output</span>
              </button>
              {config.outputs.length > 1 && <button
                type="button"
                className="ui-button icon-button"
                aria-label="Remove Selected Output"
                title="Remove Selected Output"
                onClick={() => removeOutputAt(selectedOutputIdx)}
              >
                <Icon name="trash" />
              </button>}
            </div>
          </div>

          <div className="ssis-ed-table-wrap">
            <table className="ssis-ed-table" aria-label="Script Component output columns">
              <thead>
                <tr>
                  <th>Output Column</th>
                  <th>SSIS Data Type</th>
                  <th>Len / Prec / Scale / CP</th>
                  <th aria-label="Remove" />
                </tr>
              </thead>
              <tbody>
                {!activeOutput || activeOutput.columns.length === 0 ? <tr>
                  <td colSpan={4} className="ssis-ed-empty-cell">
                    No output columns defined on {activeOutput?.name ?? 'Output 0'}. Click Add Output Column to add one.
                  </td>
                </tr> : activeOutput.columns.map(col => {
                  const dtMeta = ssisDataTypeFacetMeta(col.dataType)
                  const hasKnownType = ssisDataTypes.some(d => d.code === col.dataType)
                  const maxLen = dtMeta.maxLength ?? 4000
                  return <tr key={col.id}>
                    <td>
                      <input
                        type="text"
                        className="ui-field ssis-ed-mono ssis-ed-col-name"
                        aria-label="Output Column Name"
                        value={col.name}
                        onChange={event => updateOutputColumn(col.id, { name: event.target.value })}
                      />
                    </td>
                    <td>
                      <select
                        className="ui-field ssis-ed-type-select"
                        aria-label="Output Column Data Type"
                        value={col.dataType}
                        onChange={event => {
                          const nextType = event.target.value
                          const nextMeta = ssisDataTypeFacetMeta(nextType)
                          const facets = normalizeDerivedColumnFacets(nextType, col, true)
                          const clampedLen = facets.length !== undefined && nextMeta.maxLength !== undefined
                            ? Math.min(nextMeta.maxLength, facets.length)
                            : facets.length
                          updateOutputColumn(col.id, {
                            dataType: nextType,
                            length: clampedLen,
                            precision: facets.precision,
                            scale: facets.scale,
                            codePage: facets.codePage
                          })
                        }}
                      >
                        {ssisDataTypes.map(dt => <option key={dt.code} value={dt.code}>{dt.label}</option>)}
                        {!hasKnownType && col.dataType && <option value={col.dataType}>{formatSsisDataTypeOptionLabel(col.dataType)}</option>}
                      </select>
                    </td>
                    <td>
                      <div className="ssis-ed-type-nums">
                        {dtMeta.hasLength && <input
                          type="text"
                          inputMode="numeric"
                          className="ui-field ssis-ed-num-sm"
                          aria-label="Output Column Length"
                          placeholder="Len"
                          value={getFacetText(col, 'length')}
                          onChange={e => handleFacetChange(col, 'length', e.target.value, 0, maxLen)}
                          onBlur={() => handleFacetBlur(col, 'length', 0, maxLen)}
                        />}
                        {dtMeta.hasPrecision && <input
                          type="text"
                          inputMode="numeric"
                          className="ui-field ssis-ed-num-sm"
                          aria-label="Output Column Precision"
                          placeholder="Prec"
                          value={getFacetText(col, 'precision')}
                          onChange={e => handleFacetChange(col, 'precision', e.target.value, 1, 38)}
                          onBlur={() => handleFacetBlur(col, 'precision', 1, 38)}
                        />}
                        {dtMeta.hasScale && <input
                          type="text"
                          inputMode="numeric"
                          className="ui-field ssis-ed-num-sm"
                          aria-label="Output Column Scale"
                          placeholder="Scale"
                          value={getFacetText(col, 'scale')}
                          onChange={e => handleFacetChange(col, 'scale', e.target.value, 0, 38)}
                          onBlur={() => handleFacetBlur(col, 'scale', 0, 38)}
                        />}
                        {dtMeta.hasCodePage && <input
                          type="text"
                          inputMode="numeric"
                          className="ui-field ssis-ed-num-sm"
                          aria-label="Output Column Code Page"
                          placeholder="1252"
                          value={getFacetText(col, 'codePage')}
                          onChange={e => handleFacetChange(col, 'codePage', e.target.value, 0, 65001)}
                          onBlur={() => handleFacetBlur(col, 'codePage', 0, 65001, 1252)}
                        />}
                        {!dtMeta.hasLength && !dtMeta.hasPrecision && !dtMeta.hasScale && !dtMeta.hasCodePage && (
                          <span className="ssis-ed-muted">—</span>
                        )}
                      </div>
                    </td>
                    <td className="ssis-ed-actions-cell">
                      <button
                        type="button"
                        className="ui-button icon-button"
                        aria-label={`Remove Output Column ${col.name}`}
                        onClick={() => removeOutputColumn(col.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </td>
                  </tr>
                })}
              </tbody>
            </table>
          </div>
        </>}
      </div>}

      {tab === 'connections' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Script connection managers</strong>
            <span className="ssis-ed-hint">
              Expose package or project Connection Managers via <code className="ssis-ed-mono">this.Connections.&lt;Name&gt;</code>.
            </span>
          </div>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={addConnectionRow}>
            <Icon name="add" />
            <span>Add Connection</span>
          </button>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table ssis-script-ed-table-fixed" aria-label="Script Component connections">
            <colgroup>
              <col style={{ width: '36%' }} />
              <col />
              <col style={{ width: '54px' }} />
            </colgroup>
            <thead>
              <tr>
                <th>Script Connection Name</th>
                <th>Connection Manager</th>
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {config.connections.length === 0 ? <tr>
                <td colSpan={3} className="ssis-ed-empty-cell">
                  No Connection Managers bound. Click Add Connection to expose a Connection Manager to C# code.
                </td>
              </tr> : config.connections.map((row, idx) => {
                const matched = connections.find(c =>
                  c.dtsId.toLowerCase() === (row.connectionManagerId ?? '').toLowerCase()
                  || `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`.toLowerCase() === row.connectionManagerRefId.toLowerCase()
                  || c.name.toLowerCase() === row.connectionManagerRefId.toLowerCase()
                )
                const matchedRef = matched
                  ? `${matched.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${matched.name}]`
                  : row.connectionManagerRefId
                return <tr key={row.id || `conn-${idx}`}>
                  <td>
                    <input
                      type="text"
                      className="ui-field ssis-ed-mono"
                      aria-label="Script Connection Name"
                      value={row.name}
                      onChange={event => updateConnectionRow(idx, { name: event.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className="ui-field"
                      aria-label={`Connection Manager for ${row.name || 'connection'}`}
                      value={matchedRef}
                      onChange={event => {
                        const val = event.target.value
                        const hit = connections.find(c =>
                          `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]` === val
                        )
                        updateConnectionRow(idx, {
                          connectionManagerRefId: val,
                          connectionManagerId: hit ? formatDfConnectionManagerId(hit) : val
                        })
                      }}
                    >
                      <option value="">(Select Connection Manager)</option>
                      {connections.map(c => {
                        const refVal = `${c.scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`
                        return <option key={c.id} value={refVal}>
                          {c.name} ({c.scope === 'project' ? 'Project' : 'Package'} · {c.kind.toUpperCase()})
                        </option>
                      })}
                      {row.connectionManagerRefId && !matched && (
                        <option value={row.connectionManagerRefId}>{row.connectionManagerRefId} (Unresolved)</option>
                      )}
                    </select>
                  </td>
                  <td className="ssis-ed-actions-cell">
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Remove Connection ${row.name}`}
                      onClick={() => removeConnectionRow(idx)}
                    >
                      <Icon name="trash" />
                    </button>
                  </td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
      </div>}

      {tab === 'references' && <div className="ssis-ed-stack">
        {!isExternalized && <div className="ssis-ed-banner info" role="note">
          <Icon name="info" />
          <span>
            This component is not yet externalized. References configured here are drafted and written to <code className="ssis-ed-mono">varia.script.json</code> automatically when you click <strong>Apply &amp; Edit Script…</strong>
          </span>
        </div>}
        <ScriptReferencesEditor
          projectId={projectId}
          packageId={packageId}
          trusted={trusted}
          tier={tier}
          isLinked={isLinked}
          sharedUsageSummary={linkedEntry?.usageSummary}
          packages={packages}
          sharedLibraries={sharedLibraries}
          readOnly={isVisualBasic}
          onChangePackages={next => {
            refsDirtyRef.current = true
            setPackages(next)
            onDirtyChange?.(true)
          }}
          onChangeSharedLibraries={next => {
            refsDirtyRef.current = true
            setSharedLibraries(next)
            onDirtyChange?.(true)
          }}
        />
      </div>}
    </div>

    <DialogFooter className="ssis-ed-footer" wrap>
      {onPromoteScript && !isLinked && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={isVisualBasic || !isExternalized || actionBusy}
        title={!isExternalized
          ? 'Externalize the script first via Apply & Edit Script… before promoting to shared-scripts/'
          : 'Promote this package-local script into shared-scripts/'}
        onClick={onPromoteScript}
      >
        <Icon name="link-external" />
        <span>Promote to Shared…</span>
      </button>}
      <span className="dialog-footer-spacer" />
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={linkingBusy || actionBusy} onClick={() => { void handleApplyOnly() }}>
        <Icon name={action === 'apply' ? 'loading' : 'check'} />
        <span>Apply</span>
      </button>
      <button
        type="button"
        className="ui-button primary"
        disabled={isVisualBasic || linkingBusy || actionBusy || !onApplyAndEditScript}
        title={isVisualBasic
          ? 'Inline Roslyn editing requires C#'
          : 'Apply changes, ensure externalized C# project, and open Script Editor'}
        onClick={() => { void handleApplyAndEdit() }}
      >
        <Icon name={action === 'edit' ? 'loading' : 'ssis-script'} />
        <span>{action === 'edit' ? 'Opening…' : 'Apply & Edit Script…'}</span>
      </button>
      <button type="button" className="ui-button" data-control-variant="secondary" data-while-linking onClick={onCancel}>
        Cancel
      </button>
    </DialogFooter>
  </div>
}
