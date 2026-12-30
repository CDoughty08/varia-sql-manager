// Calm Pro native Control Flow Script Task Editor (Wave 2).
// Fixed-height 4-tab editor: Script & Source, Variables (dual searchable pickers),
// References (NuGet + Verify + Shared C# Libraries), and Expressions (<DTS:PropertyExpression>).
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  parseScriptTaskConfigResult,
  serializeScriptTaskConfig,
  type ScriptTaskConfig
} from '../../../../shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPropertyExpressionDto } from '../../../../shared/ssis-studio/graph'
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
import DialogFooter from '../../kit/DialogFooter'
import SearchField from '../../kit/SearchField'
import Segmented from '../../kit/Segmented'
import TabLabel from '../../kit/TabLabel'
import { useChosenSharedScript } from './chosen-shared-script'
import { useScriptEditorRuns, type ScriptEditorOutcome } from './script-editor-runs'
import ScriptReferencesEditor from './ScriptReferencesEditor'
import type { SsisEditScriptRequest, SsisScriptVariableOption } from './SsisEditorModal'
import { SsisEditorItemVersionContext, useExpressionOpener, useItemState, useRegisterSsisEditorApply } from './editor-apply-context'
import ObjectNameField, { useObjectNameCheck, type SsisNameProblem } from './ObjectNameField'

export interface ScriptTaskEditorProps {
  readonly executable: SsisExecutableDto
  readonly projectId?: string
  readonly packageId: string
  readonly trusted?: boolean
  readonly availableVariables?: readonly SsisScriptVariableOption[]
  readonly sharedScripts?: readonly SsisSharedScriptIndexEntry[]
  readonly initialTier?: SsisScriptTier
  readonly nameProblem?: SsisNameProblem
  /** False when the item could not take the changes. */
  readonly onApply: (updated: SsisExecutableDto) => boolean | void
  /** Asked before anything is written; false when something else has to be finished first. */
  readonly mayApply?: () => boolean
  readonly onApplyAndEditScript?: (updated: SsisExecutableDto, opts: SsisEditScriptRequest) => Promise<ScriptEditorOutcome>
  /** Links the script in the package and returns the task as it is afterwards. */
  readonly onLinkSharedScript?: (sharedSourcePath: string, isOpen: () => boolean) => Promise<SsisExecutableDto>
  readonly onPromoteScript?: () => void
  readonly onExtractProtectedScript?: () => Promise<boolean>
  readonly onCancel: () => void
  readonly onDirtyChange?: (dirty: boolean) => void
  readonly onLinkPendingChange?: (pending: boolean) => void
  readonly onOpenWinForms?: () => void
  readonly winFormsDisabledReason?: string
}

type ScriptTaskTab = 'script' | 'variables' | 'references' | 'expressions'

const commonScriptTaskExprProps = [
  'Disable',
  'Description',
  'DelayValidation',
  'ReadOnlyVariables',
  'ReadWriteVariables',
  'EntryPoint'
] as const

function isWritableVariable(v: SsisScriptVariableOption): boolean {
  if (v.readOnly) return false
  const name = v.name.trim()
  if (!name) return false
  if (name.startsWith('$')) return false
  if (/^System::/i.test(name)) return false
  return true
}

function dedupeVarNames(values: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export default function ScriptTaskEditor({
  executable,
  projectId,
  packageId,
  trusted = false,
  availableVariables = [],
  sharedScripts = [],
  initialTier = 'tierA',
  nameProblem,
  onApply,
  mayApply = () => true,
  onApplyAndEditScript,
  onLinkSharedScript,
  onPromoteScript,
  onExtractProtectedScript,
  onCancel,
  onDirtyChange,
  onLinkPendingChange,
  onOpenWinForms,
  winFormsDisabledReason
}: ScriptTaskEditorProps) {
  const [tab, setTab] = useState<ScriptTaskTab>('script')
  const openExpression = useExpressionOpener()
  const [objectName, setObjectName] = useItemState(() => executable.objectName)
  const nameCheck = useObjectNameCheck(objectName, nameProblem, () => setTab('script'))
  const [description, setDescription] = useItemState(() => executable.description ?? '')
  const [disabled, setDisabled] = useItemState(() => executable.disabled)
  const [delayValidation, setDelayValidation] = useItemState(() => executable.delayValidation)
  const [parseResult] = useItemState(() => parseScriptTaskConfigResult(executable.objectDataXml))
  const [config, setConfig] = useItemState<ScriptTaskConfig>(() => parseResult.config)
  const [propertyExpressions, setPropertyExpressions] = useItemState<readonly SsisPropertyExpressionDto[]>(() => executable.propertyExpressions)
  const [newExprProp, setNewExprProp] = useState<string>('Disable')

  // Live backend inspection state
  const [inspected, setInspected] = useState<SsisScriptInspectTargetView | null>(null)
  const [inspectLoading, setInspectLoading] = useState(false)
  const tierId = useId()
  const [tier, setTier] = useState<SsisScriptTier>(initialTier)
  const [packages, setPackages] = useState<readonly SsisScriptNuGetPackageRef[]>([])
  const [sharedLibraries, setSharedLibraries] = useState<readonly SsisScriptSharedLibraryRef[]>([])
  const [sourceMode, setSourceMode] = useState<'local' | 'shared'>('local')
  const [selectedSharedPath, setSelectedSharedPath] = useState('')
  const [linkingBusy, setLinkingBusy] = useState(false)
  const [extractBusy, setExtractBusy] = useState(false)
  const [extractedNow, setExtractedNow] = useState(false)
  const [action, setAction] = useState<'apply' | 'edit' | null>(null)
  const actionBusy = action !== null
  const runs = useScriptEditorRuns()
  /** Whether what runs may go on to link and apply: the editor is open, and a close has not let its changes go. */
  const goesOn = () => aliveRef.current && !runs.left()
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')

  // Variable picker search & manual-add states (non-dirty controls)
  const [roFilter, setRoFilter] = useState('')
  const [rwFilter, setRwFilter] = useState('')
  const [roCustomInput, setRoCustomInput] = useState('')
  const [rwCustomInput, setRwCustomInput] = useState('')

  // The answer about the saved script can arrive after the user has chosen another one.
  const chosenModeRef = useRef(false)
  const chosenPathRef = useRef(false)
  const sharedCardRef = useRef<HTMLButtonElement>(null)
  const sharedHintId = useId()

  const configDirtyRef = useRef(false)
  const refsDirtyRef = useRef(false)
  const aliveRef = useRef(true)

  // Its RefId changes with a name that is not saved yet, and the script is looked up in the saved package.
  const targetId = executable.dtsId || executable.refId || executable.id
  // Linking saves the package first, a new name included, and gives a task without a DTSID its first.
  const linkedIdRef = useRef<string>(undefined)
  // A link that was already being written when a close let the changes go. What is unsaved must stay as it was answered for, so it shows only if the editor stays.
  const linkedLeavingRef = useRef(false)

  const taskSharedScripts = useMemo(
    () => sharedScripts.filter(s => s.kind === 'scriptTask'),
    [sharedScripts]
  )

  const protectedRef = useRef(false)
  protectedRef.current = Boolean(executable.hasProtectedObjectData)
  // What the task itself does not tell, or not readably.
  const fillFromInspection = useCallback((data: SsisScriptInspectTargetView) => {
    const isProtected = protectedRef.current
    if (!data.initialized || (!isProtected && configDirtyRef.current)) return
    setConfig(prev => ({
      ...prev,
      projectName: prev.projectName || data.vstaProjectName,
      language: isProtected ? (data.language || prev.language) : prev.language,
      entryPoint: isProtected ? (data.entryPoint || prev.entryPoint) : prev.entryPoint,
      readOnlyVariables: isProtected && prev.readOnlyVariables.length === 0 ? data.readOnlyVariables : prev.readOnlyVariables,
      readWriteVariables: isProtected && prev.readWriteVariables.length === 0 ? data.readWriteVariables : prev.readWriteVariables
    }))
  }, [setConfig])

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
        if (data.isLinked || !chosenModeRef.current) setSourceMode(data.isLinked ? 'shared' : 'local')
        if (data.isLinked && data.sourcePath && !chosenPathRef.current) {
          setSelectedSharedPath(data.sourcePath)
        }
        fillFromInspection(data)
      }
    } catch {
      // Unsaved brand-new tasks may not exist on disk yet; local DTO state stays authoritative.
    } finally {
      if (aliveRef.current) setInspectLoading(false)
    }
  }, [projectId, packageId, targetId, fillFromInspection])

  useEffect(() => {
    aliveRef.current = true
    void refreshInspection()
    return () => { aliveRef.current = false }
  }, [refreshInspection, executable.hasProtectedObjectData])

  // The settings were read again from the task, which has changed elsewhere.
  const itemVersion = useContext(SsisEditorItemVersionContext)
  useLayoutEffect(() => {
    // It has the id that a link's save gave it, and any later one.
    linkedIdRef.current = undefined
    if (inspected) fillFromInspection(inspected)
  }, [itemVersion])

  useEffect(() => {
    if (!selectedSharedPath && taskSharedScripts.length > 0) {
      setSelectedSharedPath(taskSharedScripts[0]!.sourcePath)
    }
  }, [selectedSharedPath, taskSharedScripts])

  const effectiveProtected = Boolean(executable.hasProtectedObjectData) && !extractedNow
  const xmlReadOnly = !parseResult.ok || effectiveProtected
  const isVisualBasic = config.language.trim().toLowerCase() === 'visualbasic'
  const isLinked = Boolean(inspected?.isLinked)
  const isExternalized = Boolean(inspected?.externalized)
  const tierLock = isExternalized ? 'Switch Execution Tier in the C# Script Editor (Edit Script…)' : undefined

  const chosenScript = useChosenSharedScript({
    chosen: sourceMode === 'shared' ? selectedSharedPath : null,
    linkedPath: isLinked ? inspected?.sourcePath : undefined,
    isVisualBasic,
    onLink: onLinkSharedScript && (async sharedSourcePath => {
      const linked = await onLinkSharedScript(sharedSourcePath, goesOn)
      linkedIdRef.current = linked.dtsId || linked.refId || linked.id
      linkedLeavingRef.current = runs.left()
      return linked
    }),
    onPendingChange: onLinkPendingChange
  })

  const chosenScriptRef = useRef(chosenScript)
  chosenScriptRef.current = chosenScript

  const linkedEntry = useMemo(
    () => taskSharedScripts.find(s => s.sourcePath.toLowerCase() === (inspected?.sourcePath || selectedSharedPath).toLowerCase()),
    [taskSharedScripts, inspected?.sourcePath, selectedSharedPath]
  )

  const updateConfig = (updater: (prev: ScriptTaskConfig) => ScriptTaskConfig) => {
    configDirtyRef.current = true
    onDirtyChange?.(true)
    setConfig(updater)
  }

  const exprFor = (propName: string): string =>
    propertyExpressions.find(pe => pe.name.toLowerCase() === propName.toLowerCase())?.expression ?? ''

  const setExprFor = (propName: string, expression: string) => {
    const trimmed = expression.trim()
    onDirtyChange?.(true)
    setPropertyExpressions(prev => {
      const rest = prev.filter(pe => pe.name.toLowerCase() !== propName.toLowerCase())
      return trimmed ? [...rest, { name: propName, expression: trimmed }] : rest
    })
  }

  const handleOpenFx = async (propName: string) => {
    const res = await openExpression({
      projectId: projectId ?? packageId,
      packageId,
      scopeId: executable.refId,
      targetLabel: objectName.trim() || executable.objectName,
      propertyName: propName,
      initialExpression: exprFor(propName)
    })
    if (res.accepted) {
      setExprFor(propName, res.expression)
    }
  }

  // Merge package/project variables with any names already referenced on the task so nothing disappears.
  const allReadOnlyOptions = useMemo(() => {
    const byKey = new Map<string, SsisScriptVariableOption>()
    for (const v of availableVariables) {
      const key = v.name.trim().toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, v)
    }
    for (const existing of config.readOnlyVariables) {
      const key = existing.trim().toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, { name: existing })
    }
    return [...byKey.values()]
  }, [availableVariables, config.readOnlyVariables])

  const allReadWriteOptions = useMemo(() => {
    const byKey = new Map<string, SsisScriptVariableOption>()
    for (const v of availableVariables) {
      if (!isWritableVariable(v)) continue
      const key = v.name.trim().toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, v)
    }
    for (const existing of config.readWriteVariables) {
      const key = existing.trim().toLowerCase()
      if (key && !byKey.has(key)) byKey.set(key, { name: existing })
    }
    return [...byKey.values()]
  }, [availableVariables, config.readWriteVariables])

  const roSet = useMemo(() => new Set(config.readOnlyVariables.map(v => v.toLowerCase())), [config.readOnlyVariables])
  const rwSet = useMemo(() => new Set(config.readWriteVariables.map(v => v.toLowerCase())), [config.readWriteVariables])

  const filteredRoOptions = useMemo(() => {
    const q = roFilter.trim().toLowerCase()
    return q ? allReadOnlyOptions.filter(v => v.name.toLowerCase().includes(q)) : allReadOnlyOptions
  }, [allReadOnlyOptions, roFilter])

  const filteredRwOptions = useMemo(() => {
    const q = rwFilter.trim().toLowerCase()
    return q ? allReadWriteOptions.filter(v => v.name.toLowerCase().includes(q)) : allReadWriteOptions
  }, [allReadWriteOptions, rwFilter])

  const toggleReadOnlyVar = (name: string) => {
    if (xmlReadOnly) return
    const key = name.toLowerCase()
    updateConfig(prev => {
      const has = prev.readOnlyVariables.some(v => v.toLowerCase() === key)
      if (has) {
        return { ...prev, readOnlyVariables: prev.readOnlyVariables.filter(v => v.toLowerCase() !== key) }
      }
      return {
        ...prev,
        readOnlyVariables: dedupeVarNames([...prev.readOnlyVariables, name]),
        readWriteVariables: prev.readWriteVariables.filter(v => v.toLowerCase() !== key)
      }
    })
  }

  const toggleReadWriteVar = (name: string) => {
    if (xmlReadOnly) return
    const key = name.toLowerCase()
    updateConfig(prev => {
      const has = prev.readWriteVariables.some(v => v.toLowerCase() === key)
      if (has) {
        return { ...prev, readWriteVariables: prev.readWriteVariables.filter(v => v.toLowerCase() !== key) }
      }
      return {
        ...prev,
        readWriteVariables: dedupeVarNames([...prev.readWriteVariables, name]),
        readOnlyVariables: prev.readOnlyVariables.filter(v => v.toLowerCase() !== key)
      }
    })
  }

  const addCustomVariable = (mode: 'ro' | 'rw') => {
    if (xmlReadOnly) return
    const raw = (mode === 'ro' ? roCustomInput : rwCustomInput).trim()
    if (!raw) return
    if (mode === 'ro') {
      if (!roSet.has(raw.toLowerCase())) toggleReadOnlyVar(raw)
      setRoCustomInput('')
    } else {
      if (!rwSet.has(raw.toLowerCase())) toggleReadWriteVar(raw)
      setRwCustomInput('')
    }
  }

  const buildUpdatedExecutable = (): SsisExecutableDto => {
    const serialized = effectiveProtected
      ? undefined
      : (!parseResult.ok ? parseResult.rawXml : serializeScriptTaskConfig(config, executable.objectDataXml))
    return {
      ...executable,
      objectName: objectName.trim() || executable.objectName,
      ...(description ? { description } : { description: undefined }),
      disabled,
      delayValidation,
      propertyExpressions,
      ...(extractedNow ? { hasProtectedObjectData: false } : {}),
      ...(serialized !== undefined ? { objectDataXml: serialized } : {})
    }
  }

  // The fields stay open while the references are saved, so what is applied after that is read again.
  const latestRef = useRef({ build: buildUpdatedExecutable, tier, packages, sharedLibraries })
  latestRef.current = { build: buildUpdatedExecutable, tier, packages, sharedLibraries }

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

  const refuseChoice = (): boolean => {
    if (!chosenScript.refuse()) return false
    flushSync(() => setTab('script'))
    sharedCardRef.current?.focus()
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
          setActionError(err instanceof Error ? err.message : 'Could not save Script Task changes.')
        }
        return 'failed'
      } finally {
        if (aliveRef.current) setAction(null)
      }
    }) === 'applied'
  }
  const applyRef = useRef(handleApplyOnly)
  applyRef.current = handleApplyOnly
  useRegisterSsisEditorApply(() => runs.settle(() => applyRef.current()), buildUpdatedExecutable, startAttempt, {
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
          outcome = await onApplyAndEditScript(latest.build(), linksFirst ? {} : {
            tier: latest.tier,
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

  const handleLinkShared = async () => {
    if (!onLinkSharedScript || !selectedSharedPath || runs.busy()) return
    await runs.run(async () => {
      setLinkingBusy(true)
      setActionError('')
      setActionNotice('')
      try {
        await chosenScript.link()
        if (!goesOn()) return 'failed'
        setActionNotice(`Linked to ${selectedSharedPath}.`)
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

  const handleExtractProtected = async () => {
    if (!onExtractProtectedScript || extractBusy) return
    setExtractBusy(true)
    setActionError('')
    setActionNotice('')
    try {
      const ok = await onExtractProtectedScript()
      if (!aliveRef.current) return
      if (ok) {
        setExtractedNow(true)
        setActionNotice('Extracted script to Clean Git folder. Editing is now enabled.')
        await refreshInspection()
      }
    } catch (err) {
      if (!aliveRef.current) return
      setActionError(err instanceof Error ? err.message : 'Could not extract protected script.')
    } finally {
      if (aliveRef.current) setExtractBusy(false)
    }
  }

  const totalVarCount = config.readOnlyVariables.length + config.readWriteVariables.length
  const totalRefCount = packages.length + sharedLibraries.length
  const displayFolder = inspected?.sourcePath || `scripts/<Package>/${objectName.trim() || executable.objectName}/`

  return <div className="ssis-ed-shell" {...chosenScript.editorProps}>
    <div className="ssis-ed-tabs" role="tablist" aria-label="Script Task sections">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'script'}
        className="page-tab"
        onClick={() => setTab('script')}
      >
        <Icon name="ssis-script" />
        <TabLabel text="Script & Source" />
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'variables'}
        className="page-tab"
        onClick={() => setTab('variables')}
      >
        <Icon name="symbol-variable" />
        <TabLabel text="Variables" />
        {totalVarCount > 0 && <span className="ssis-ed-badge">{totalVarCount}</span>}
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
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'expressions'}
        className="page-tab"
        onClick={() => setTab('expressions')}
      >
        <Icon name="ssis-expression" />
        <TabLabel text="Expressions" />
        {propertyExpressions.length > 0 && <span className="ssis-ed-badge">{propertyExpressions.length}</span>}
      </button>
    </div>

    <div className="ssis-ed-body">
      {effectiveProtected && <div className="ssis-ed-banner warn" role="status">
        <Icon name="lock" />
        <span className="ssis-ed-grow">
          This Script Task contains a large or protected inline payload. Extract to Clean Git to inspect and edit C# source in Monaco.
        </span>
        {onExtractProtectedScript && <button
          type="button"
          className="ui-button primary"
          disabled={extractBusy}
          onClick={() => { void handleExtractProtected() }}
        >
          <Icon name={extractBusy ? 'loading' : 'export'} />
          <span>{extractBusy ? 'Extracting…' : 'Extract to Clean Git & enable editing'}</span>
        </button>}
      </div>}

      {isVisualBasic && <div className="ssis-ed-banner info" role="status">
        <Icon name="info" />
        <span>
          Visual Basic (.vb) scripts are preserved losslessly on save and deploy; inline Roslyn editing requires C#.
          {onOpenWinForms ? ' Use Open Windows SSIS Editor… on Windows to edit VB.NET code.' : ''}
        </span>
      </div>}

      {!parseResult.ok && <div className="ssis-ed-banner warn" role="alert">
        <Icon name="warning" />
        <span>Script Task XML could not be parsed ({parseResult.error}). Original &lt;DTS:ObjectData&gt; XML will be preserved untouched on save.</span>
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
                  ? 'Linked shared C# script'
                  : isExternalized
                    ? 'Externalized C# script'
                    : 'C# Script Task'}
              </strong>
              <span className="ssis-script-ed-path" title={displayFolder}>{displayFolder}</span>
              {inspectLoading && <span className="ssis-pill neutral">Loading…</span>}
            </div>
            <span className="ssis-ed-hint">
              {isExternalized
                ? 'Source files, typed DtsVariables.g.cs wrappers, and varia.script.json manifest are synced with this package.'
                : 'Auto-scaffolds starter C#, typed DtsVariables.g.cs wrappers, and varia.script.json on first open.'}
            </span>
          </div>
          <button
            type="button"
            className="ui-button primary"
            disabled={isVisualBasic || linkingBusy || actionBusy || !onApplyAndEditScript}
            title={isVisualBasic
              ? 'Inline Roslyn editing requires C# (Visual Basic scripts are read-only in Monaco)'
              : 'Save task settings and open C# code in Monaco + Roslyn'}
            onClick={() => { void handleApplyAndEdit() }}
          >
            <Icon name={action === 'edit' ? 'loading' : 'ssis-script'} />
            <span>Edit Script…</span>
          </button>
        </div>

        <div className="ssis-ed-field">
          <span className="ssis-ed-label">Script Source Mode</span>
          <div className="ssis-script-ed-mode-grid" role="radiogroup" aria-label="Script Source Mode">
            <button
              type="button"
              role="radio"
              aria-checked={sourceMode === 'local'}
              disabled={isLinked}
              title={isLinked
                ? 'This task is linked to a shared script. Use Detach to Local Copy from the Shared Script Binding Inspector to convert back to a local script.'
                : undefined}
              className={`ssis-script-ed-mode-card${sourceMode === 'local' ? ' is-active' : ''}`}
              onClick={() => { if (!isLinked) { chosenModeRef.current = true; setSourceMode('local') } }}
            >
              <div className="ssis-script-ed-mode-card-head">
                <span>Package-Local Script</span>
                {!isLinked && <span className="ssis-pill ok">Current</span>}
              </div>
              <div className="ssis-script-ed-mode-card-desc">
                Owned by this task. Edit independently in Monaco or promote to a shared script anytime.
              </div>
            </button>
            <button
              ref={sharedCardRef}
              type="button"
              role="radio"
              aria-checked={sourceMode === 'shared'}
              className={`ssis-script-ed-mode-card${sourceMode === 'shared' ? ' is-active' : ''}`}
              onClick={() => { chosenModeRef.current = true; setSourceMode('shared') }}
            >
              <div className="ssis-script-ed-mode-card-head">
                <span>Link Shared Script</span>
                <span className="ssis-pill info">{isLinked ? 'Linked' : 'Reusable'}</span>
              </div>
              <div className="ssis-script-ed-mode-card-desc">
                Reference a script from the Solution Library and bind variables per package without duplicating code.
              </div>
            </button>
          </div>
        </div>

        {sourceMode === 'shared' && <div className="ssis-script-ed-shared-panel">
          <div className="ssis-ed-label-row">
            <span className="ssis-ed-label">Solution Library Shared Script</span>
            {linkedEntry && <span className="ssis-pill info">{linkedEntry.usageSummary}</span>}
          </div>
          <div className="ssis-ed-inline-add">
            <select
              className="ui-field ssis-ed-mono"
              aria-label="Shared Script to Link"
              aria-describedby={sharedHintId}
              data-ssis-non-dirty="true"
              disabled={linkingBusy || actionBusy || (taskSharedScripts.length === 0 && !selectedSharedPath)}
              value={selectedSharedPath}
              onChange={event => { chosenPathRef.current = true; setSelectedSharedPath(event.target.value) }}
            >
              {taskSharedScripts.length === 0 && !selectedSharedPath && <option value="">No shared Script Tasks found in shared-scripts/</option>}
              {selectedSharedPath && !taskSharedScripts.some(entry => entry.sourcePath === selectedSharedPath) && <option value={selectedSharedPath}>{selectedSharedPath}</option>}
              {taskSharedScripts.map(entry => (
                <option key={entry.sourcePath} value={entry.sourcePath}>
                  {entry.sourcePath} · {entry.tier === 'tierB' ? 'Tier B' : 'Tier A'} ({entry.usageSummary})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={!onLinkSharedScript || !selectedSharedPath || linkingBusy || actionBusy || isVisualBasic}
              onClick={() => { void handleLinkShared() }}
            >
              <Icon name={linkingBusy ? 'loading' : 'link'} />
              <span>{linkingBusy ? 'Linking…' : 'Link Shared Script'}</span>
            </button>
          </div>
          <span key={String(chosenScript.refused)} id={sharedHintId} className={`ssis-field-hint${chosenScript.refused ? ' is-error' : ''}`} role={chosenScript.refused ? 'alert' : undefined}>
            {chosenScript.hint || 'This task runs the linked script.'}
          </span>
        </div>}

        <div className="ssis-ed-grid-2 ssis-script-ed-fields">
          <ObjectNameField label="Task Name" ariaLabel="Script Task Name" value={objectName} check={nameCheck} onChange={setObjectName} />
          <label className="ssis-ed-field">
            <span className="ssis-ed-label-row">
              <span className="ssis-ed-label">Entry Point</span>
              {config.projectName && <span className="ssis-ed-mono ssis-ed-muted">{config.projectName}</span>}
            </span>
            <input
              type="text"
              className="ui-field ssis-ed-mono"
              aria-label="Entry Point"
              disabled={xmlReadOnly}
              maxLength={128}
              value={config.entryPoint}
              onChange={event => updateConfig(prev => ({ ...prev, entryPoint: event.target.value }))}
            />
          </label>
          <label className="ssis-ed-field">
            <span className="ssis-ed-label">Script Language</span>
            <select
              className="ui-field"
              aria-label="Script Language"
              disabled={xmlReadOnly || isVisualBasic}
              value={isVisualBasic ? 'VisualBasic' : 'CSharp'}
              onChange={event => updateConfig(prev => ({ ...prev, language: event.target.value }))}
            >
              <option value="CSharp">C# (Microsoft Visual C#)</option>
              <option value="VisualBasic" disabled={!isVisualBasic}>Visual Basic (imported read-only)</option>
            </select>
          </label>
          <div className="ssis-ed-field">
            <span className="ssis-ed-label">Execution Tier</span>
            <Segmented id={tierId} label="Script Task Execution Tier" value={tier} disabled={isVisualBasic || isExternalized} onChange={next => { setTier(next as SsisScriptTier); onDirtyChange?.(true) }} segments={[
              { value: 'tierA', label: `Tier A · ${defaultTierATargetFramework}`, title: tierLock },
              { value: 'tierB', label: `Tier B · ${defaultTierBDisplayName} Proxy`, title: tierLock }
            ]} />
            {isExternalized && !isVisualBasic && <span className="ssis-script-ed-lock-hint">
              <Icon name="lock" />
              <span>Switch Execution Tier in the C# Script Editor (Edit Script…)</span>
            </span>}
          </div>
        </div>

        <label className="ssis-ed-field">
          <span className="ssis-ed-label">Description</span>
          <input
            type="text"
            className="ui-field"
            aria-label="Script Task Description"
            maxLength={4096}
            placeholder="Optional description"
            value={description}
            onChange={event => setDescription(event.target.value)}
          />
        </label>

        <div className="ssis-ed-options-strip" role="group" aria-label="Task execution options">
          <span className="ssis-ed-options-label">Options</span>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={delayValidation}
              onChange={event => setDelayValidation(event.target.checked)}
            />
            <span>DelayValidation</span>
          </label>
          <label className="ssis-ed-check">
            <input
              type="checkbox"
              checked={disabled}
              onChange={event => setDisabled(event.target.checked)}
            />
            <span>Disabled</span>
          </label>
        </div>
      </div>}

      {tab === 'variables' && <div className="ssis-ed-stack">
        <div className="ssis-ed-banner info" role="note">
          <Icon name="info" />
          <span>
            Selected variables sync to <code className="ssis-ed-mono">ReadOnlyVariables</code> / <code className="ssis-ed-mono">ReadWriteVariables</code> and regenerate <code className="ssis-ed-mono">DtsVariables.g.cs</code>.
          </span>
        </div>

        <div className="ssis-script-ed-var-grid">
          <div className="ssis-script-ed-var-box" aria-label="ReadOnlyVariables picker">
            <div className="ssis-script-ed-var-head">
              <strong>ReadOnlyVariables</strong>
              <span className="ssis-pill accent">{config.readOnlyVariables.length} selected</span>
            </div>
            <div className="ssis-script-ed-var-search">
              <SearchField label="Filter ReadOnlyVariables" placeholder="Filter package & project variables" value={roFilter} onChange={setRoFilter} data-ssis-non-dirty="true" />
            </div>
            {config.readOnlyVariables.length > 0 && <div className="ssis-script-ed-var-chips">
              {config.readOnlyVariables.map(name => <span key={name} className="ssis-script-ed-var-chip">
                <span className="ssis-script-ed-trunc" title={name}>{name}</span>
                {!xmlReadOnly && <button
                  type="button"
                  aria-label={`Remove ReadOnly Variable ${name}`}
                  onClick={() => toggleReadOnlyVar(name)}
                >
                  <Icon name="close" />
                </button>}
              </span>)}
            </div>}
            <div className="ssis-script-ed-var-list">
              {filteredRoOptions.length === 0 ? (
                <div className="ssis-ed-empty-cell">No matching variables.</div>
              ) : filteredRoOptions.map(v => {
                const checked = roSet.has(v.name.toLowerCase())
                return <label key={v.name} className="ssis-script-ed-var-opt">
                  <input
                    type="checkbox"
                    disabled={xmlReadOnly}
                    checked={checked}
                    onChange={() => toggleReadOnlyVar(v.name)}
                  />
                  <span className="ssis-ed-mono ssis-script-ed-trunc" title={v.name}>{v.name}</span>
                  {v.dataType && <span className="ssis-script-ed-var-type">{v.dataType}</span>}
                </label>
              })}
            </div>
            <div className="ssis-script-ed-var-search">
              <div className="ssis-ed-inline-add">
                <input
                  type="text"
                  className="ui-field ssis-ed-mono"
                  aria-label="Add Custom ReadOnly Variable"
                  data-ssis-non-dirty="true"
                  disabled={xmlReadOnly}
                  placeholder="Add e.g. User::SourcePath"
                  value={roCustomInput}
                  onChange={event => setRoCustomInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      addCustomVariable('ro')
                    }
                  }}
                />
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  disabled={xmlReadOnly || !roCustomInput.trim()}
                  onClick={() => addCustomVariable('ro')}
                >
                  Add
                </button>
              </div>
            </div>
          </div>

          <div className="ssis-script-ed-var-box" aria-label="ReadWriteVariables picker">
            <div className="ssis-script-ed-var-head">
              <strong>ReadWriteVariables</strong>
              <span className="ssis-pill warn">{config.readWriteVariables.length} selected</span>
            </div>
            <div className="ssis-script-ed-var-search">
              <SearchField label="Filter ReadWriteVariables" placeholder="Filter writable User:: variables" value={rwFilter} onChange={setRwFilter} data-ssis-non-dirty="true" />
            </div>
            {config.readWriteVariables.length > 0 && <div className="ssis-script-ed-var-chips">
              {config.readWriteVariables.map(name => <span key={name} className="ssis-script-ed-var-chip is-rw">
                <span className="ssis-script-ed-trunc" title={name}>{name}</span>
                {!xmlReadOnly && <button
                  type="button"
                  aria-label={`Remove ReadWrite Variable ${name}`}
                  onClick={() => toggleReadWriteVar(name)}
                >
                  <Icon name="close" />
                </button>}
              </span>)}
            </div>}
            <div className="ssis-script-ed-var-list">
              {filteredRwOptions.length === 0 ? (
                <div className="ssis-ed-empty-cell">No matching writable variables.</div>
              ) : filteredRwOptions.map(v => {
                const checked = rwSet.has(v.name.toLowerCase())
                return <label key={v.name} className="ssis-script-ed-var-opt">
                  <input
                    type="checkbox"
                    disabled={xmlReadOnly}
                    checked={checked}
                    onChange={() => toggleReadWriteVar(v.name)}
                  />
                  <span className="ssis-ed-mono ssis-script-ed-trunc" title={v.name}>{v.name}</span>
                  {v.dataType && <span className="ssis-script-ed-var-type">{v.dataType}</span>}
                </label>
              })}
            </div>
            <div className="ssis-script-ed-var-search">
              <div className="ssis-ed-inline-add">
                <input
                  type="text"
                  className="ui-field ssis-ed-mono"
                  aria-label="Add Custom ReadWrite Variable"
                  data-ssis-non-dirty="true"
                  disabled={xmlReadOnly}
                  placeholder="Add e.g. User::RowCount"
                  value={rwCustomInput}
                  onChange={event => setRwCustomInput(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      addCustomVariable('rw')
                    }
                  }}
                />
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  disabled={xmlReadOnly || !rwCustomInput.trim()}
                  onClick={() => addCustomVariable('rw')}
                >
                  Add
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>}

      {tab === 'references' && <div className="ssis-ed-stack">
        {!isExternalized && <div className="ssis-ed-banner info" role="note">
          <Icon name="info" />
          <span>
            This task is not yet externalized. References configured here are drafted and written to <code className="ssis-ed-mono">varia.script.json</code> automatically when you click <strong>Apply &amp; Edit Script…</strong>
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

      {tab === 'expressions' && <div className="ssis-ed-stack">
        <div className="ssis-ed-section-head">
          <div>
            <strong>Property expressions (&lt;DTS:PropertyExpression&gt;)</strong>
            <span className="ssis-ed-hint">Override Script Task attributes dynamically at runtime via SSIS expressions.</span>
          </div>
          <div className="ssis-ed-inline-add">
            <select
              className="ui-field"
              aria-label="Property to Add Expression For"
              data-ssis-non-dirty="true"
              value={newExprProp}
              onChange={event => setNewExprProp(event.target.value)}
            >
              {commonScriptTaskExprProps.map(prop => <option key={prop} value={prop}>{prop}</option>)}
            </select>
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { void handleOpenFx(newExprProp) }}>
              <Icon name="ssis-expression" />
              <span>Edit Expression…</span>
            </button>
          </div>
        </div>

        <div className="ssis-ed-table-wrap">
          <table className="ssis-ed-table ssis-script-ed-table-fixed">
            <colgroup>
              <col style={{ width: '30%' }} />
              <col style={{ width: '58%' }} />
              <col style={{ width: '12%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>Property</th>
                <th>SSIS Expression</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {propertyExpressions.length === 0 ? <tr>
                <td colSpan={3} className="ssis-ed-empty-cell">No property expressions defined on this Script Task.</td>
              </tr> : propertyExpressions.map(pe => <tr key={pe.name}>
                <td className="ssis-ed-mono ssis-script-ed-trunc" title={pe.name}>{pe.name}</td>
                <td className="ssis-ed-mono ssis-script-ed-trunc" title={pe.expression}>{pe.expression}</td>
                <td className="ssis-ed-actions-cell">
                  <div className="ssis-ed-row-actions">
                    <button
                      type="button"
                      className="ssis-ed-fx-btn has-expr"
                      aria-label={`Edit ${pe.name} Expression`}
                      title={`Edit ${pe.name} Expression`}
                      onClick={() => { void handleOpenFx(pe.name) }}
                    >
                      <Icon name="ssis-expression" />
                    </button>
                    <button
                      type="button"
                      className="ui-button icon-button"
                      aria-label={`Remove ${pe.name} Expression`}
                      onClick={() => setExprFor(pe.name, '')}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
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
      {onOpenWinForms && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        disabled={!!winFormsDisabledReason}
        title={winFormsDisabledReason ?? 'Open the Windows SSIS editor (IDtsTaskUI)'}
        onClick={onOpenWinForms}
      >
        <Icon name="ssis-host" />
        <span>Open Windows SSIS Editor…</span>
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
