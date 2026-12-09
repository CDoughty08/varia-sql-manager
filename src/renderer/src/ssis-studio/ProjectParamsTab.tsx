import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ssisProtectionLevels, type SsisProtectionLevel } from '../../../shared/ssis-studio/contracts'
import {
  ssisProjectParamTypes,
  type SsisProjectParamSaveItem,
  type SsisProjectParamsSnapshot,
  type SsisProjectParamView
} from '../../../shared/ssis-studio/expressions'
import Icon from '../Icon'

export interface ProjectParamsTabProps {
  readonly projectId: string
  readonly projectName: string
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
  readonly onDirtyChange?: (dirty: boolean, save: () => Promise<boolean>, revision?: number) => void
  readonly onConfirmDirtyReload?: () => Promise<boolean>
  readonly ssisdbEnvName?: string
  readonly ssisdbOverrides?: Readonly<Record<string, string>>
  readonly ssisdbOverrideStatuses?: Readonly<Record<string, { readonly status: string; readonly detail: string }>>
  readonly onOpenEnvMatrix?: () => void
}

interface EditableParamRow {
  readonly localKey: string
  readonly id?: string
  readonly originalName?: string
  readonly stagedSecretName?: string
  readonly persistedSensitive: boolean
  readonly persistedHasValue: boolean
  readonly name: string
  readonly dataType: number
  readonly sensitive: boolean
  readonly required: boolean
  readonly hasValue: boolean
  /** Always null when sensitive is true; non-sensitive values live here. */
  readonly value: string | null
  readonly secretStaged: boolean
  readonly clearSecret: boolean
  readonly description: string
}

function toEditableRow(p: SsisProjectParamView, index: number): EditableParamRow {
  return {
    localKey: p.id || `param-${index}-${p.name}`,
    id: p.id,
    originalName: p.name,
    persistedSensitive: p.sensitive,
    persistedHasValue: p.hasValue,
    name: p.name,
    dataType: p.dataType,
    sensitive: p.sensitive,
    required: p.required,
    hasValue: p.hasValue,
    value: p.sensitive ? null : (p.value ?? ''),
    secretStaged: false,
    clearSecret: false,
    description: p.description
  }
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
  loadParams,
  saveParams,
  setSecret,
  onDirtyChange,
  onConfirmDirtyReload,
  ssisdbEnvName,
  ssisdbOverrides,
  ssisdbOverrideStatuses,
  onOpenEnvMatrix
}: ProjectParamsTabProps) {
  const [snapshot, setSnapshot] = useState<SsisProjectParamsSnapshot | null>(null)
  const [rows, setRows] = useState<readonly EditableParamRow[]>([])
  const [protectionLevel, setProtectionLevel] = useState<SsisProtectionLevel>('DontSaveSensitive')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [dirtyRevision, setDirtyRevision] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [filter, setFilter] = useState('')
  const [envPreset, setEnvPreset] = useState<string>(ssisdbEnvName && ssisdbOverrides ? 'custom' : 'none')
  const prevEnvNameRef = useRef<string | undefined>(ssisdbEnvName)
  useEffect(() => {
    if (ssisdbEnvName && ssisdbOverrides && ssisdbEnvName !== prevEnvNameRef.current) {
      setEnvPreset('custom')
    } else if ((!ssisdbEnvName || !ssisdbOverrides) && envPreset === 'custom') {
      setEnvPreset('none')
    }
    prevEnvNameRef.current = ssisdbEnvName
  }, [envPreset, ssisdbEnvName, ssisdbOverrides])
  const [editingSecretKey, setEditingSecretKey] = useState<string | null>(null)
  const [secretDraft, setSecretDraft] = useState('')
  const [secretBusy, setSecretBusy] = useState(false)
  const counterRef = useRef(1)
  const loadSeqRef = useRef(0)
  const loadParamsRef = useRef(loadParams)
  loadParamsRef.current = loadParams
  const saveParamsRef = useRef(saveParams)
  saveParamsRef.current = saveParams
  const setSecretRef = useRef(setSecret)
  setSecretRef.current = setSecret
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  const discardStagedSecrets = useCallback((targetProjectId: string, list: readonly EditableParamRow[]) => {
    for (const row of list) {
      if (row.secretStaged && row.stagedSecretName) {
        void setSecretRef.current({
          projectId: targetProjectId,
          slotKind: 'projectParam',
          ownerId: 'Project.params',
          secretName: row.stagedSecretName,
          value: ''
        }).catch(() => {})
      }
    }
  }, [])

  // Discard any unsaved staged secrets if the tab unmounts while dirty (P2-29).
  useEffect(() => () => {
    if (dirtyRef.current) {
      discardStagedSecrets(projectIdRef.current, rowsRef.current)
    }
  }, [discardStagedSecrets])

  const markDirty = useCallback(() => {
    setDirty(true)
    setDirtyRevision(rev => rev + 1)
  }, [])

  const refresh = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')
    try {
      const loaded = await loadParamsRef.current(projectId)
      if (seq !== loadSeqRef.current) return
      setSnapshot(loaded)
      setProtectionLevel(loaded.protectionLevel)
      setRows(loaded.parameters.map(toEditableRow))
      setDirty(false)
      setDirtyRevision(0)
      setEditingSecretKey(null)
      setSecretDraft('')
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Failed to load Project.params.')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleReloadClick = useCallback(async () => {
    if (dirtyRef.current) {
      if (onConfirmDirtyReload) {
        const ok = await onConfirmDirtyReload()
        if (!ok) return
      }
      // Only discard staged secrets on the Discard path; if the user chose Save in onConfirmDirtyReload,
      // handleSave already persisted them and cleared dirtyRef.current synchronously.
      if (dirtyRef.current) {
        discardStagedSecrets(projectId, rowsRef.current)
      }
    }
    await refresh()
  }, [discardStagedSecrets, onConfirmDirtyReload, projectId, refresh])

  const handleSave = useCallback(async (): Promise<boolean> => {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const payload: SsisProjectParamSaveItem[] = rows.map(row => {
        const trimmedName = row.name.trim()
        const previousName = row.stagedSecretName && row.stagedSecretName !== trimmedName
          ? row.stagedSecretName
          : (row.originalName && row.originalName !== trimmedName ? row.originalName : undefined)
        return {
          ...(row.id ? { id: row.id } : {}),
          name: trimmedName,
          ...(previousName ? { previousName } : {}),
          dataType: row.dataType,
          sensitive: row.sensitive,
          required: row.required,
          // SECURITY: Sensitive parameters never carry plaintext in saveProjectParams; edits route through write-only setSecret.
          ...(row.sensitive ? {} : { value: row.value ?? '' }),
          clearSecret: row.clearSecret,
          description: row.description
        }
      })
      const saved = await saveParamsRef.current({
        projectId,
        protectionLevel,
        parameters: payload
      })
      const savedRows = saved.parameters.map(toEditableRow)
      // Synchronously update refs before React commits so immediate reload or tab-close unmount never discards just-saved secrets.
      dirtyRef.current = false
      rowsRef.current = savedRows
      setSnapshot(saved)
      setProtectionLevel(saved.protectionLevel)
      setRows(savedRows)
      setDirty(false)
      setDirtyRevision(0)
      setNotice(`Saved ${saved.parameters.length} ${saved.parameters.length === 1 ? 'parameter' : 'parameters'} to Project.params.`)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Project.params.')
      return false
    } finally {
      setSaving(false)
    }
  }, [projectId, protectionLevel, rows])

  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty, () => handleSaveRef.current(), dirtyRevision)
  }, [dirty, dirtyRevision])

  const updateRow = (localKey: string, patch: Partial<EditableParamRow>) => {
    setRows(prev => prev.map(row => row.localKey === localKey ? { ...row, ...patch } : row))
    markDirty()
  }

  const addRow = () => {
    const idx = counterRef.current++
    const existingNames = new Set(rows.map(r => r.name.toLowerCase()))
    let candidate = `NewParam_${idx}`
    while (existingNames.has(candidate.toLowerCase())) {
      candidate = `NewParam_${counterRef.current++}`
    }
    setRows(prev => [...prev, {
      localKey: `new-${Date.now()}-${idx}`,
      persistedSensitive: false,
      persistedHasValue: false,
      name: candidate,
      dataType: 18,
      sensitive: false,
      required: false,
      hasValue: false,
      value: '',
      secretStaged: false,
      clearSecret: false,
      description: ''
    }])
    markDirty()
  }

  const removeRow = (localKey: string) => {
    setRows(prev => prev.filter(row => row.localKey !== localKey))
    if (editingSecretKey === localKey) {
      setEditingSecretKey(null)
      setSecretDraft('')
    }
    markDirty()
  }

  const commitSecretDraft = async (row: EditableParamRow) => {
    const trimmedName = row.name.trim()
    if (!trimmedName) {
      setError('Enter a parameter name before setting its secret value.')
      return
    }
    setSecretBusy(true)
    setError('')
    try {
      await setSecretRef.current({
        projectId,
        slotKind: 'projectParam',
        ownerId: 'Project.params',
        secretName: trimmedName,
        value: secretDraft
      })
      // Clear draft immediately from React state so secret never lingers in renderer memory.
      setSecretDraft('')
      setEditingSecretKey(null)
      updateRow(row.localKey, {
        hasValue: true,
        secretStaged: true,
        stagedSecretName: trimmedName,
        clearSecret: false,
        value: null
      })
      setNotice(`Staged encrypted secret for $Project::${trimmedName}. Save Project.params to persist.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to store secret value.')
    } finally {
      setSecretBusy(false)
    }
  }

  const clearRowSecret = (row: EditableParamRow) => {
    setSecretDraft('')
    setEditingSecretKey(null)
    updateRow(row.localKey, {
      hasValue: false,
      secretStaged: false,
      stagedSecretName: undefined,
      clearSecret: true,
      value: null
    })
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
      const qualified = `$project::${r.name.toLowerCase()}`
      return r.name.toLowerCase().includes(q)
        || qualified.includes(q)
        || r.description.toLowerCase().includes(q)
        || (r.value && r.value.toLowerCase().includes(q))
    })
  }, [filter, rows])

  const sensitiveCount = rows.filter(r => r.sensitive).length
  const requiredCount = rows.filter(r => r.required).length
  const protBadge = protectionBadge(protectionLevel)

  return <section className="ssis-params-tab" aria-label={`Project Parameters — ${projectName}`}>
    <div className="ssis-studio-toolbar" role="toolbar" aria-label="Project Parameters toolbar">
      <button type="button" className="ui-button primary" disabled={loading || saving || !!snapshot?.locked} onClick={addRow}>
        <Icon name="add" />
        <span>Add Parameter</span>
      </button>
      <button
        type="button"
        className={`ui-button${dirty ? ' primary' : ''}`}
        data-control-variant={dirty ? undefined : 'secondary'}
        disabled={loading || saving || !dirty || !!snapshot?.locked}
        onClick={() => { void handleSave() }}
      >
        <Icon name="save" />
        <span>{saving ? 'Saving…' : dirty ? 'Save Changes' : 'Saved'}</span>
      </button>
      <button type="button" className="ui-button icon-button" title="Reload Project.params" aria-label="Reload Project.params" disabled={loading || saving} onClick={() => { void handleReloadClick() }}>
        <Icon name="refresh" />
      </button>

      <span className="ssis-toolbar-sep" aria-hidden="true" />

      <label className="ssis-toolbar-field">
        <span>Protection Level</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Project Protection Level"
          value={protectionLevel}
          disabled={loading || saving || !!snapshot?.locked}
          onChange={event => {
            setProtectionLevel(event.target.value as SsisProtectionLevel)
            markDirty()
          }}
        >
          {ssisProtectionLevels.map(level => <option key={level} value={level}>{level}</option>)}
        </select>
      </label>
      <span className={`ssis-pill ${protBadge.tone}`}>{protBadge.label}</span>

      <div className="ssis-toolbar-grow" />

      <label className="ssis-toolbar-field">
        <Icon name="ssis-environment" />
        <select
          className="ui-field ssis-compact-select"
          aria-label="SSISDB Environment Override Preview"
          value={envPreset}
          onChange={event => setEnvPreset(event.target.value)}
        >
          {ssisdbEnvName && ssisdbOverrides && <option value="custom">SSISDB Ref: {ssisdbEnvName}</option>}
          <option value="none">Design Defaults (Local)</option>
          <option value="simulated">Preview Env Bindings (Simulated)</option>
        </select>
      </label>

      {onOpenEnvMatrix && <button
        type="button"
        className="ui-button"
        data-control-variant="secondary"
        onClick={onOpenEnvMatrix}
      >
        <Icon name="ssis-environment" />
        <span>Env Matrix</span>
      </button>}

      <div className="ssis-search-box ssis-toolbar-search">
        <Icon name="search" />
        <input
          type="search"
          value={filter}
          aria-label="Filter project parameters"
          placeholder="Filter parameters…"
          onChange={event => setFilter(event.target.value)}
        />
      </div>
    </div>

    {error && <div className="ssis-inline-banner is-error" role="alert">
      <Icon name="error" />
      <span>{error}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss error" onClick={() => setError('')}>
        <Icon name="close" />
      </button>
    </div>}

    {notice && !error && <div className="ssis-inline-banner is-info" role="status">
      <Icon name="info" />
      <span>{notice}</span>
      <button type="button" className="ui-button icon-button" aria-label="Dismiss notice" onClick={() => setNotice('')}>
        <Icon name="close" />
      </button>
    </div>}

    {snapshot?.locked ? <div className="ssis-empty-state">
      <Icon name="lock" />
      <div>
        <strong>Project.params is encrypted</strong>
        <p>Unlock {projectName} from Solution Explorer before viewing or editing project parameters.</p>
      </div>
    </div> : <div className="ssis-grid-scroll">
      <table className="ssis-studio-grid ssis-params-grid" aria-label="Project Parameters grid">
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
            <th>SSISDB Override Preview</th>
            <th>Description</th>
            <th className="ssis-col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {loading && rows.length === 0 ? <tr>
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
            return <tr key={row.localKey} data-param-name={row.name}>
              <td className="ssis-cell-mono">
                <div className="ssis-param-name-cell">
                  <span className="ssis-ns-prefix">$Project::</span>
                  <input
                    type="text"
                    className="ui-field ssis-grid-input"
                    aria-label={`Parameter name ${row.name}`}
                    value={row.name}
                    onChange={event => updateRow(row.localKey, { name: event.target.value })}
                  />
                </div>
              </td>
              <td>
                <select
                  className="ui-field ssis-grid-select"
                  aria-label={`Data type for ${row.name}`}
                  value={row.dataType}
                  onChange={event => updateRow(row.localKey, { dataType: Number(event.target.value) })}
                >
                  {ssisProjectParamTypes.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                </select>
              </td>
              <td className="ssis-cell-mono">
                {row.sensitive ? <div className="ssis-secret-cell">
                  {isEditingSecret ? <div className="ssis-secret-editor">
                    <input
                      type="password"
                      className="ui-field ssis-grid-input ssis-val-input"
                      aria-label={`New secret value for ${row.name}`}
                      placeholder="Write-only secret…"
                      autoComplete="new-password"
                      value={secretDraft}
                      disabled={secretBusy}
                      onChange={event => setSecretDraft(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); void commitSecretDraft(row) }
                        if (event.key === 'Escape') { setEditingSecretKey(null); setSecretDraft('') }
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
                      onClick={() => { setEditingSecretKey(null); setSecretDraft('') }}
                    >
                      Cancel
                    </button>
                  </div> : <>
                    <span className={`ssis-pill ${row.hasValue ? 'warn' : 'neutral'}`} title="Sensitive values are never sent from backend to renderer">
                      <Icon name="lock" />
                      <span>{row.secretStaged ? 'Staged (write-only)' : row.hasValue ? 'Masked (has value)' : 'Unset'}</span>
                    </span>
                    <button
                      type="button"
                      className="ui-button ssis-mini-btn"
                      data-control-variant="secondary"
                      onClick={() => { setEditingSecretKey(row.localKey); setSecretDraft('') }}
                    >
                      {row.hasValue ? 'Replace' : 'Set Secret'}
                    </button>
                    {row.hasValue && <button
                      type="button"
                      className="ui-button icon-button"
                      title="Clear secret value"
                      aria-label={`Clear secret for ${row.name}`}
                      onClick={() => clearRowSecret(row)}
                    >
                      <Icon name="close" />
                    </button>}
                  </>}
                </div> : row.dataType === 3 ? <select
                  className="ui-field ssis-grid-select"
                  aria-label={`Value for ${row.name}`}
                  value={row.value?.toLowerCase() === 'true' ? 'True' : 'False'}
                  onChange={event => updateRow(row.localKey, { value: event.target.value, hasValue: true })}
                >
                  <option value="False">False</option>
                  <option value="True">True</option>
                </select> : <input
                  type="text"
                  className="ui-field ssis-grid-input ssis-val-input"
                  aria-label={`Value for ${row.name}`}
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
                    return <span className={`ssis-env-override-val ssis-pill ${tone}`} title={statusInfo?.detail || 'Preview of SSISDB Environment Variable binding'}>
                      <Icon name="ssis-environment" />
                      <span>{envOverride}</span>
                    </span>
                  }
                  if (statusInfo && (statusInfo.status === 'MissingRequired' || statusInfo.status === 'TypeMismatch' || statusInfo.status === 'SensitivityMismatch')) {
                    const tone = statusInfo.status === 'SensitivityMismatch' ? 'warn' : 'error'
                    return <span className={`ssis-pill ${tone}`} title={statusInfo.detail}>
                      <Icon name={tone === 'warn' ? 'warning' : 'error'} />
                      <span>{statusInfo.status === 'MissingRequired' ? 'Missing Req' : statusInfo.status === 'TypeMismatch' ? 'Type Mismatch' : 'Sens. Mismatch'}</span>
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
                  aria-label={`Delete parameter ${row.name}`}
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
      <span>{rows.length} {rows.length === 1 ? 'parameter' : 'parameters'}</span>
      <span className="ssis-footer-dot" aria-hidden="true">|</span>
      <span>{sensitiveCount} sensitive (masked in renderer)</span>
      <span className="ssis-footer-dot" aria-hidden="true">|</span>
      <span>{requiredCount} required</span>
      <div className="ssis-toolbar-grow" />
      <span>{protectionLevel === 'DontSaveSensitive' ? 'DontSaveSensitive: secrets omitted from Git XML' : `Protection: ${protectionLevel}`}</span>
    </footer>
  </section>
}
