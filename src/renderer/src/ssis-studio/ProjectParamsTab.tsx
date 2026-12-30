import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ssisLeavesSecretsOut, type SsisProtectionLevel } from '../../../shared/ssis-studio/contracts'
import {
  ssisProjectParamTypes,
  type SsisProjectParamSaveItem,
  type SsisProjectParamsSnapshot
} from '../../../shared/ssis-studio/expressions'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import ReservedLabel from '../kit/ReservedLabel'
import ToolbarOverflow, { overflowItem } from './ToolbarOverflow'
import SearchField from '../kit/SearchField'
import { ssisProjectParamType } from '../../../shared/ssis-studio/data-types'
import {
  normalizeSsisBoolOption,
  validateProjectParamRows,
  validateSsisDesignValue
} from '../../../shared/ssis-studio/variable-validation'
import GridNameField from './GridNameField'
import { GridReadFailureRow, useGridReadFailure } from './GridReadFailure'
import { useSsisDocumentToasts } from './use-document-toasts'
import {
  ProjectParamsSessionStore,
  type EditableParamRow
} from './params/ProjectParamsSessionStore'
import { useRefusedField } from './refused-field'

export interface ProjectParamsTabProps {
  readonly projectId: string
  readonly projectName: string
  /** Whether the pane is the one in front, so that a field in it can take the focus. */
  readonly visible?: boolean
  readonly loadParams: (projectId: string) => Promise<SsisProjectParamsSnapshot>
  readonly saveParams: (input: {
    readonly projectId: string
    readonly protectionLevel?: SsisProtectionLevel
    readonly parameters: readonly SsisProjectParamSaveItem[]
  }) => Promise<SsisProjectParamsSnapshot>
  readonly setSecret: (input: {
    readonly projectId: string
    readonly slotKind: 'projectParam'
    readonly ownerId: string
    readonly secretName: string
    readonly value: string
  }) => Promise<boolean>
  readonly sessionStore?: ProjectParamsSessionStore
  readonly onDirtyChange?: (dirty: boolean, save: () => Promise<boolean>, revision?: number) => void
  readonly onConfirmDirtyReload?: () => Promise<boolean>
  readonly ssisdbEnvName?: string
  readonly ssisdbOverrides?: Readonly<Record<string, string>>
  readonly ssisdbOverrideStatuses?: Readonly<Record<string, { readonly status: string; readonly detail: string }>>
  readonly onOpenEnvMatrix?: () => void
  readonly onOpenProjectProperties?: () => void
}

function protectionBadge(level: SsisProtectionLevel): { readonly label: string; readonly tone: 'ok' | 'warn' | 'info' | 'neutral' } {
  switch (level) {
    case 'DontSaveSensitive': return { label: 'Clean Git', tone: 'ok' }
    case 'EncryptSensitiveWithPassword':
    case 'EncryptAllWithPassword': return { label: 'Password', tone: 'warn' }
    case 'EncryptSensitiveWithUserKey':
    case 'EncryptAllWithUserKey': return { label: 'DPAPI', tone: 'info' }
    default: return { label: 'Server', tone: 'neutral' }
  }
}

export default function ProjectParamsTab({
  projectId,
  projectName,
  visible = true,
  loadParams,
  saveParams,
  setSecret,
  sessionStore,
  onDirtyChange,
  onConfirmDirtyReload,
  ssisdbEnvName,
  ssisdbOverrides,
  ssisdbOverrideStatuses,
  onOpenEnvMatrix,
  onOpenProjectProperties
}: ProjectParamsTabProps) {
  const workbench = useOptionalWorkbench()
  const sectionRef = useRef<HTMLElement | null>(null)
  const loadParamsRef = useRef(loadParams)
  loadParamsRef.current = loadParams
  const saveParamsRef = useRef(saveParams)
  saveParamsRef.current = saveParams
  const setSecretRef = useRef(setSecret)
  setSecretRef.current = setSecret
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange

  const durableStore = sessionStore ?? workbench?.ssisDocuments?.projectParams
  const localStoreRef = useRef<ProjectParamsSessionStore | null>(null)
  if (!durableStore && !localStoreRef.current) {
    localStoreRef.current = new ProjectParamsSessionStore({
      loadParams: id => loadParamsRef.current(id),
      saveParams: input => saveParamsRef.current(input),
      setSecret: input => setSecretRef.current(input),
      registerDirtyDocument: () => ({ dispose: () => {} }),
      markDocumentClean: () => {}
    })
  }
  const activeStore = durableStore ?? localStoreRef.current!
  const isDurable = Boolean(durableStore)

  const [, setStoreTick] = useState(0)
  const defaultEnvPreset = ssisdbEnvName && ssisdbOverrides ? 'custom' : 'none'
  const session = activeStore.ensure(projectId, projectName, defaultEnvPreset)

  useEffect(() => {
    const unsub = activeStore.subscribe(projectId, () => setStoreTick(t => t + 1))
    return unsub
  }, [activeStore, projectId])

  // Ephemeral local-store cleanup ONLY for standalone renders without a durable store;
  // durable store sessions (and staged secrets) survive React unmount until explicit discard/close.
  useEffect(() => () => {
    if (!isDurable && localStoreRef.current) {
      localStoreRef.current.disposeAll()
    }
  }, [isDurable])

  const prevEnvNameRef = useRef<string | undefined>(ssisdbEnvName)
  useEffect(() => {
    if (ssisdbEnvName && ssisdbOverrides && ssisdbEnvName !== prevEnvNameRef.current) {
      activeStore.setEnvPreset(projectId, 'custom')
    } else if ((!ssisdbEnvName || !ssisdbOverrides) && session.envPreset === 'custom') {
      activeStore.setEnvPreset(projectId, 'none')
    }
    prevEnvNameRef.current = ssisdbEnvName
  }, [activeStore, projectId, session.envPreset, ssisdbEnvName, ssisdbOverrides])

  // Secret input draft stays strictly ephemeral in React local state and never enters the durable store.
  const [editingSecretKey, setEditingSecretKey] = useState<string | null>(null)
  const [secretDraft, setSecretDraft] = useState('')
  const secretInputRef = useRef<HTMLInputElement | null>(null)
  const secretReturnFocusKeyRef = useRef<string | null>(null)
  const secretRefusedRef = useRef(false)
  const overrideHeaderRef = useRef<HTMLTableCellElement | null>(null)
  const editSecretDraft = (draft: string) => {
    setSecretDraft(draft)
    activeStore.secretDraftChanged(projectId)
  }
  const [secretBusy, setSecretBusy] = useState(false)

  useEffect(() => () => {
    setSecretDraft('')
    setEditingSecretKey(null)
  }, [])

  // Focus the password field when Set Secret / Replace opens, and return focus to its row button when it closes.
  useEffect(() => {
    if (editingSecretKey) {
      secretInputRef.current?.focus()
      return
    }
    const returnKey = secretReturnFocusKeyRef.current
    if (!returnKey) return
    secretReturnFocusKeyRef.current = null
    const trigger = [...(sectionRef.current?.querySelectorAll<HTMLButtonElement>('tr[data-row-key] [data-secret-trigger]') ?? [])]
      .find(btn => btn.closest('tr')?.getAttribute('data-row-key') === returnKey)
    trigger?.focus()
  }, [editingSecretKey])

  // The field is disabled while the value is staged, which takes the focus from it; a refused value is there to correct.
  useEffect(() => {
    if (secretBusy || !secretRefusedRef.current) return
    secretRefusedRef.current = false
    const input = secretInputRef.current, focused = input?.ownerDocument.activeElement
    if (input && (!focused || focused === input.ownerDocument.body || input.parentElement?.contains(focused))) input.focus()
  }, [secretBusy])

  const refresh = useCallback(async (force = false) => {
    setEditingSecretKey(null)
    setSecretDraft('')
    await activeStore.load(projectId, projectName, {
      force,
      loadParams: id => loadParamsRef.current(id)
    })
  }, [activeStore, projectId, projectName])

  useEffect(() => {
    if (!activeStore.get(projectId)?.loaded) {
      void refresh(false)
    }
  }, [activeStore, projectId, refresh])

  const handleReloadClick = useCallback(async () => {
    const current = activeStore.get(projectId)
    if (current?.dirty) {
      if (onConfirmDirtyReload) {
        const ok = await onConfirmDirtyReload()
        if (!ok) return
      }
      // Only discard staged secrets on the Discard path; if the user chose Save in onConfirmDirtyReload,
      // handleSave already persisted them and cleared dirty synchronously in the store.
      if (activeStore.get(projectId)?.dirty) {
        activeStore.discardStagedSecrets(projectId, { setSecret: input => setSecretRef.current(input) })
      }
    }
    await refresh(true)
  }, [activeStore, onConfirmDirtyReload, projectId, refresh])

  const handleSave = useCallback(
    (): Promise<boolean> => activeStore.save(projectId, { saveParams: input => saveParamsRef.current(input) }),
    [activeStore, projectId]
  )

  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  const {
    snapshot,
    rows,
    protectionLevel,
    loaded,
    loading,
    saving,
    dirty,
    dirtyRevision,
    error,
    notice,
    filter,
    envPreset,
    showRefusal
  } = session
  const validation = useMemo(() => validateProjectParamRows(rows), [rows])

  // Nothing could be read: the grid itself says why. Retry there reads the file, so a failed save is never shown that way.
  const readFailed = error !== '' && !loaded && rows.length === 0
  const readFailure = useGridReadFailure(sectionRef, { id: projectId, failure: readFailed ? error : '', reading: loading && rows.length === 0, retry: () => { void refresh(true) } })
  useSsisDocumentToasts({
    id: `params:${projectId}`,
    error: readFailed ? '' : error,
    clearError: () => activeStore.setError(projectId, ''),
    notice,
    clearNotice: () => activeStore.setNotice(projectId, '')
  })
  const envPresets = [
    ...(ssisdbEnvName && ssisdbOverrides ? [{ value: 'custom', label: `SSISDB Ref: ${ssisdbEnvName}` }] : []),
    { value: 'none', label: 'Design Defaults (Local)' },
    { value: 'simulated', label: 'Preview Env Bindings (Simulated)' }
  ]

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty, () => handleSaveRef.current(), dirtyRevision)
  }, [dirty, dirtyRevision])

  // A new row's name takes the focus, selected, so what is typed next names it.
  const newRowRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const added = newRowRef.current ? rows.find(row => row.localKey === newRowRef.current) : undefined
    if (!added) return
    newRowRef.current = undefined
    const input = sectionRef.current?.querySelector<HTMLInputElement>(`tr[data-param-name="${added.name}"] input`)
    input?.focus()
    input?.select()
  }, [rows])

  const updateRow = (localKey: string, patch: Partial<EditableParamRow>) => {
    activeStore.updateRow(projectId, localKey, patch)
  }

  const addRow = () => {
    newRowRef.current = activeStore.addRow(projectId)
  }

  const removeRow = (localKey: string) => {
    activeStore.removeRow(projectId, localKey)
    if (editingSecretKey === localKey) {
      setEditingSecretKey(null)
      setSecretDraft('')
    }
  }

  // Once for each preview chosen, also for one that was pinned before the tab opened: then as soon as there are rows.
  const shownPresetRef = useRef('none')
  const hasRows = rows.length > 0
  useEffect(() => {
    if (envPreset !== 'none' && (!hasRows || shownPresetRef.current === envPreset)) return
    shownPresetRef.current = envPreset
    if (envPreset !== 'none') overrideHeaderRef.current?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [envPreset, hasRows])

  const commitSecretDraft = async (row: EditableParamRow) => {
    const draftToStage = secretDraft
    secretRefusedRef.current = true
    setSecretBusy(true)
    try {
      const ok = await activeStore.stageSecret(projectId, row.localKey, draftToStage, {
        setSecret: input => setSecretRef.current(input)
      })
      if (ok) {
        // Clear draft immediately from React state so secret never lingers in renderer memory.
        setSecretDraft('')
        secretRefusedRef.current = false
        secretReturnFocusKeyRef.current = row.localKey
        setEditingSecretKey(null)
      }
    } finally {
      setSecretBusy(false)
    }
  }

  const clearRowSecret = (row: EditableParamRow) => {
    setSecretDraft('')
    setEditingSecretKey(null)
    activeStore.clearRowSecret(projectId, row.localKey)
  }

  const resolveEnvOverride = useCallback((row: EditableParamRow): string | undefined => {
    if (envPreset === 'custom' && ssisdbOverrides) return ssisdbOverrides[row.name]
    if (envPreset === 'simulated') {
      return row.sensitive ? '[SSISDB Sensitive EnvVar]' : `Env::${row.name}`
    }
    return undefined
  }, [envPreset, ssisdbOverrides])

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(r => {
      // A row whose name was cleared stays, or the filter would hide the field that has to be filled in.
      if (r.name.trim() === '') return true
      const qualified = `$project::${r.name.toLowerCase()}`
      return r.name.toLowerCase().includes(q)
        || qualified.includes(q)
        || r.description.toLowerCase().includes(q)
        || (r.value && r.value.toLowerCase().includes(q))
    })
  }, [filter, rows])

  useRefusedField(sectionRef, visible, showRefusal, validation, () => activeStore.refusalShown(projectId))

  const sensitiveCount = rows.filter(r => r.sensitive).length
  const requiredCount = rows.filter(r => r.required).length
  const protBadge = protectionBadge(protectionLevel)
  const unreadable = !!snapshot?.unreadable
  const secretsLeftOut = ssisLeavesSecretsOut(protectionLevel)

  return <section ref={sectionRef} className="ssis-params-tab" aria-label={`Project Parameters — ${projectName}`}>
    <div className="ssis-studio-toolbar" role="toolbar" aria-label="Project Parameters toolbar">
      <button type="button" className="ui-button primary" disabled={loading || saving || !loaded || !!snapshot?.locked || unreadable} title="Add Parameter" onClick={addRow}>
        <Icon name="add" />
        <span className="ssis-params-add-label">Add Parameter</span>
      </button>
      <button
        type="button"
        className={`ui-button${dirty ? ' primary' : ''}`}
        data-control-variant={dirty ? undefined : 'secondary'}
        disabled={loading || saving || !dirty || !!snapshot?.locked || unreadable}
        title={dirty ? 'Save Project.params' : 'Project.params is saved'}
        onClick={() => { void handleSave() }}
      >
        <Icon name="save" />
        <ReservedLabel text={saving ? 'Saving…' : dirty ? 'Save Changes' : 'Saved'} options={['Saving…', 'Save Changes', 'Saved']} />
      </button>
      <button type="button" {...overflowItem} className="ui-button icon-button" title="Reload Project.params" aria-label="Reload Project.params" disabled={loading || saving} onClick={() => { void handleReloadClick() }}>
        <Icon name="refresh" />
      </button>

      <span className="ssis-toolbar-sep" aria-hidden="true" />

      <button
        type="button"
        className={`ssis-pill ${protBadge.tone} ssis-protection-pill-btn`}
        aria-label={`Protection Level: ${protectionLevel}. Open Project Properties`}
        title={`Protection Level: ${protectionLevel} — edit in Project Properties`}
        onClick={() => {
          if (onOpenProjectProperties) onOpenProjectProperties()
          else workbench?.ssisDocuments?.properties.open({ kind: 'project', projectId, projectName }, { focus: true })
        }}
      >
        <span>{protectionLevel}</span>
        <Icon name="link-external" />
      </button>
      <span className={`ssis-pill ${protBadge.tone} ssis-protection-kind`}>{protBadge.label}</span>

      <div className="ssis-toolbar-grow" />

      <label className="ssis-toolbar-field">
        <Icon name="ssis-environment" />
        <select
          className="ui-field ssis-compact-select"
          aria-label="SSISDB Environment Override Preview"
          title={envPresets.find(preset => preset.value === envPreset)?.label}
          value={envPreset}
          onChange={event => activeStore.setEnvPreset(projectId, event.target.value)}
        >
          {envPresets.map(preset => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
        </select>
      </label>

      {onOpenEnvMatrix && <button
        type="button"
        {...overflowItem}
        className="ui-button"
        data-control-variant="secondary"
        onClick={onOpenEnvMatrix}
      >
        <Icon name="ssis-environment" />
        <span>Env Matrix</span>
      </button>}

      <SearchField className="ssis-toolbar-search" label="Filter Project Parameters" placeholder="Filter parameters" value={filter} onChange={text => activeStore.setFilter(projectId, text)} />
      <ToolbarOverflow />
    </div>

    {snapshot?.locked ? <div className="ssis-empty-state">
      <Icon name="lock" />
      <div>
        <strong>Project.params is encrypted</strong>
        <p>Unlock {projectName} from Solution Explorer before viewing or editing project parameters.</p>
      </div>
    </div> : unreadable ? <div className="ssis-empty-state">
      <Icon name="lock" />
      <div>
        <strong>Project.params cannot be read</strong>
        <p>The whole file is encrypted and Varia cannot decrypt it, so its parameters are not shown and cannot be changed here. If it is encrypted with a user key, open the project in Visual Studio as the Windows user who encrypted it.</p>
      </div>
    </div> : <div className="ssis-grid-scroll">
      <table className={`ssis-studio-grid ssis-params-grid${envPreset !== 'none' ? ' has-env-preview' : ''}`} aria-label="Project Parameters grid">
        <colgroup>
          <col className="ssis-col-param-name" />
          <col className="ssis-col-param-type" />
          <col className="ssis-col-param-value" />
          <col className="ssis-col-param-flag" />
          <col className="ssis-col-param-flag" />
          <col className="ssis-col-param-override" />
          <col className="ssis-col-param-desc" />
          <col className="ssis-col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>Parameter Name</th>
            <th>Data Type</th>
            <th>Design Value</th>
            <th>Sensitive</th>
            <th>Required</th>
            <th ref={overrideHeaderRef}>SSISDB Override Preview</th>
            <th>Description</th>
            <th className="ssis-col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {readFailure ? <GridReadFailureRow failure={readFailure} loadingText="Loading Project.params…" colSpan={8} /> : loading && rows.length === 0 ? <tr>
            <td colSpan={8} className="ssis-grid-empty">Loading Project.params…</td>
          </tr> : filteredRows.length === 0 ? <tr>
            <td colSpan={8} className="ssis-grid-empty">
              {rows.length === 0
                ? 'No project parameters defined yet. Click Add Parameter to create one.'
                : 'No parameters match the current filter.'}
            </td>
          </tr> : filteredRows.map(row => {
            const envOverride = resolveEnvOverride(row)
            const isEditingSecret = editingSecretKey === row.localKey
            const rowValidation = validation.byKey.get(row.localKey)
            const nameError = rowValidation?.nameError ?? null
            const typeError = rowValidation?.typeError ?? null
            const valueError = rowValidation?.valueError ?? null
            const hasTypeOption = ssisProjectParamTypes.some(t => t.code === row.dataType)
            const fallbackTypeInfo = hasTypeOption ? null : ssisProjectParamType(row.dataType)
            const boolSelectValue = row.dataType === 3 ? normalizeSsisBoolOption(row.value) : null
            const secretValueError = isEditingSecret && secretDraft.length > 0
              ? validateSsisDesignValue(secretDraft, 'projectParam', row.dataType)
              : null
            return <tr key={row.localKey} data-row-key={row.localKey} data-param-name={row.name}>
              <td className="ssis-cell-mono">
                <div className="ssis-param-name-cell">
                  <span className="ssis-ns-prefix">$Project::</span>
                  <GridNameField label={`Parameter Name ${row.name}`} value={row.name} problem={nameError} onChange={name => updateRow(row.localKey, { name })} />
                </div>
              </td>
              <td>
                <select
                  className="ui-field ssis-grid-select"
                  data-row-field="type"
                  aria-label={`Data Type for ${row.name}`}
                  aria-invalid={typeError ? true : undefined}
                  title={typeError ?? undefined}
                  value={row.dataType}
                  onChange={event => updateRow(row.localKey, { dataType: Number(event.target.value) })}
                >
                  {fallbackTypeInfo && <option value={row.dataType}>{`${fallbackTypeInfo.name} (${fallbackTypeInfo.ssisType})`}</option>}
                  {ssisProjectParamTypes.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                </select>
              </td>
              <td className="ssis-cell-mono">
                {row.sensitive ? <div className="ssis-secret-cell">
                  {isEditingSecret ? <div
                    className="ssis-secret-editor"
                    onKeyDown={event => {
                      if (event.key === 'Escape' && !secretBusy) {
                        event.preventDefault()
                        event.stopPropagation()
                        secretReturnFocusKeyRef.current = row.localKey
                        setEditingSecretKey(null)
                        editSecretDraft('')
                      }
                    }}
                  >
                    <input
                      ref={secretInputRef}
                      type="password"
                      className="ui-field ssis-grid-input ssis-val-input"
                      aria-label={`New Secret Value for ${row.name}`}
                      aria-invalid={secretValueError ? true : undefined}
                      title={secretValueError ?? undefined}
                      placeholder="Write-only secret…"
                      autoComplete="new-password"
                      value={secretDraft}
                      disabled={secretBusy}
                      onChange={event => editSecretDraft(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          if (!secretBusy && secretDraft.length > 0) void commitSecretDraft(row)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ui-button primary ssis-mini-btn"
                      disabled={secretBusy || secretDraft.length === 0}
                      onClick={() => { void commitSecretDraft(row) }}
                    >
                      Set
                    </button>
                    <button
                      type="button"
                      className="ui-button ssis-mini-btn"
                      data-control-variant="secondary"
                      disabled={secretBusy}
                      onClick={() => {
                        secretReturnFocusKeyRef.current = row.localKey
                        setEditingSecretKey(null)
                        editSecretDraft('')
                      }}
                    >
                      Cancel
                    </button>
                  </div> : <>
                    <span className={`ssis-pill ${row.hasValue ? 'warn' : 'neutral'}`} title={row.hasValue && secretsLeftOut
                      ? `Kept only while the project is open. ${protectionLevel} does not write secrets to the file.`
                      : 'Sensitive values are never sent from backend to renderer'}>
                      <Icon name="lock" />
                      <span>{row.hasValue && secretsLeftOut ? 'Has value, not saved to file' : row.secretStaged ? 'Staged (write-only)' : row.hasValue ? 'Masked (has value)' : 'Unset'}</span>
                    </span>
                    <button
                      type="button"
                      data-secret-trigger=""
                      className="ui-button ssis-mini-btn"
                      data-control-variant="secondary"
                      onClick={() => { setEditingSecretKey(row.localKey); setSecretDraft('') }}
                    >
                      {row.hasValue ? 'Replace' : 'Set Secret'}
                    </button>
                    {row.hasValue && <button
                      type="button"
                      className="ui-button icon-button"
                      title="Clear Secret Value"
                      aria-label={`Clear Secret for ${row.name}`}
                      onClick={() => clearRowSecret(row)}
                    >
                      <Icon name="close" />
                    </button>}
                  </>}
                </div> : row.dataType === 3 ? <select
                  className="ui-field ssis-grid-select"
                  data-row-field="value"
                  aria-label={`Value for ${row.name}`}
                  aria-invalid={valueError ? true : undefined}
                  title={valueError ?? undefined}
                  value={boolSelectValue ?? (row.value ?? '')}
                  onChange={event => updateRow(row.localKey, { value: event.target.value, hasValue: true })}
                >
                  {boolSelectValue === null && <option value={row.value ?? ''} disabled>{`${row.value ?? ''} (invalid)`}</option>}
                  <option value="False">False</option>
                  <option value="True">True</option>
                </select> : <input
                  type="text"
                  className="ui-field ssis-grid-input ssis-val-input"
                  data-row-field="value"
                  aria-label={`Value for ${row.name}`}
                  aria-invalid={valueError ? true : undefined}
                  title={valueError ?? undefined}
                  value={row.value ?? ''}
                  onChange={event => updateRow(row.localKey, { value: event.target.value, hasValue: event.target.value.length > 0 })}
                />}
              </td>
              <td>
                <label className="ssis-toggle-cell">
                  <input
                    type="checkbox"
                    aria-label={`Sensitive toggle for ${row.name}`}
                    checked={row.sensitive}
                    onChange={event => {
                      const nextSensitive = event.target.checked
                      if (nextSensitive) {
                        const hasStaged = !!row.stagedSecretName
                        const hasPersisted = row.persistedSensitive && row.persistedHasValue
                        updateRow(row.localKey, {
                          sensitive: true,
                          value: null,
                          hasValue: hasStaged || hasPersisted,
                          secretStaged: hasStaged,
                          clearSecret: false
                        })
                      } else {
                        updateRow(row.localKey, {
                          sensitive: false,
                          value: '',
                          hasValue: false,
                          secretStaged: false,
                          clearSecret: row.persistedSensitive || !!row.stagedSecretName
                        })
                      }
                    }}
                  />
                  <span className={`ssis-pill ${row.sensitive ? 'warn' : 'neutral'}`}>{row.sensitive ? 'Sensitive' : 'No'}</span>
                </label>
              </td>
              <td>
                <label className="ssis-toggle-cell">
                  <input
                    type="checkbox"
                    aria-label={`Required toggle for ${row.name}`}
                    checked={row.required}
                    onChange={event => updateRow(row.localKey, { required: event.target.checked })}
                  />
                  <span className={`ssis-pill ${row.required ? 'accent' : 'neutral'}`}>{row.required ? 'Required' : 'Optional'}</span>
                </label>
              </td>
              <td className="ssis-cell-mono">
                {(() => {
                  const statusInfo = envPreset === 'custom' ? ssisdbOverrideStatuses?.[row.name] : undefined
                  if (envOverride) {
                    const tone = statusInfo?.status === 'Matched'
                      ? 'ok'
                      : statusInfo?.status === 'MissingRequired' || statusInfo?.status === 'TypeMismatch'
                        ? 'error'
                        : statusInfo?.status === 'SensitivityMismatch'
                          ? 'warn'
                          : 'accent'
                    return <span className={`ssis-env-override-val ssis-pill ${tone}`} title={statusInfo?.detail ? `${envOverride} — ${statusInfo.detail}` : envOverride}>
                      <Icon name="ssis-environment" />
                      <span>{envOverride}</span>
                    </span>
                  }
                  if (statusInfo && (statusInfo.status === 'MissingRequired' || statusInfo.status === 'TypeMismatch' || statusInfo.status === 'SensitivityMismatch')) {
                    const tone = statusInfo.status === 'SensitivityMismatch' ? 'warn' : 'error'
                    return <span className={`ssis-pill ${tone}`} title={statusInfo.detail}>
                      <Icon name={tone === 'warn' ? 'warning' : 'error'} />
                      <span>{statusInfo.status === 'MissingRequired' ? 'Missing req' : statusInfo.status === 'TypeMismatch' ? 'Type mismatch' : 'Sens. mismatch'}</span>
                    </span>
                  }
                  return <span className="ssis-muted-cell">(Design default)</span>
                })()}
              </td>
              <td>
                <input
                  type="text"
                  className="ui-field ssis-grid-input ssis-desc-input"
                  aria-label={`Description for ${row.name}`}
                  placeholder="Optional description…"
                  value={row.description}
                  onChange={event => updateRow(row.localKey, { description: event.target.value })}
                />
              </td>
              <td className="ssis-col-actions">
                <button
                  type="button"
                  className="ui-button icon-button"
                  title={`Delete ${row.name}`}
                  aria-label={`Delete Parameter ${row.name}`}
                  onClick={() => removeRow(row.localKey)}
                >
                  <Icon name="trash" />
                </button>
              </td>
            </tr>
          })}
        </tbody>
      </table>
    </div>}

    <footer className="ssis-studio-footer">
      {unreadable ? <span>Parameters unknown</span> : <>
        <span>{rows.length} {rows.length === 1 ? 'parameter' : 'parameters'}</span>
        <span className="ssis-footer-dot" aria-hidden="true">|</span>
        <span>{sensitiveCount} sensitive (masked in renderer)</span>
        <span className="ssis-footer-dot" aria-hidden="true">|</span>
        <span>{requiredCount} required</span>
      </>}
      <div className="ssis-toolbar-grow" />
      <span>{secretsLeftOut ? `${protectionLevel}: secrets are not saved to the file` : `Protection: ${protectionLevel}`}</span>
    </footer>
  </section>
}
