import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import {
  ssisExtensionCodeLanguages,
  type SsisExtensionApplyDiagnostic,
  type SsisExtensionCodeLanguage,
  type SsisExtensionPropertyDescriptor
} from '../../../shared/ssis-host/methods'
import type { SsisRemoteExtensionInspectResponse } from '../../../shared/ssis-studio/remote-hosts'
import type { SsisRemoteWinFormsMode } from '../../../shared/ssis-studio/portability'
import { typeScale } from '../../../shared/theme/metrics'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import Switch from '../kit/Switch'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface RemoteExtensionEditorModalProps {
  readonly data: SsisRemoteExtensionInspectResponse
  readonly busy: boolean
  readonly onApply: (updates: readonly {
    readonly name: string
    readonly value?: string | number | boolean
    readonly isSensitive?: boolean
  }[]) => Promise<{
    readonly ok: boolean
    readonly message: string
    readonly diagnostics: readonly SsisExtensionApplyDiagnostic[]
  }>
  readonly onOpenNativeWinForms?: (mode: SsisRemoteWinFormsMode) => void
  readonly onClose: () => void
}

const LANGUAGE_LABELS: Readonly<Record<SsisExtensionCodeLanguage, string>> = {
  sql: 'T-SQL',
  googlesql: 'GoogleSQL',
  csharp: 'C#',
  powershell: 'PowerShell',
  json: 'JSON',
  xml: 'XML',
  expression: 'SSIS Expression',
  plaintext: 'Plain Text'
}

interface MonacoExtensionCodePaneProps {
  readonly property: SsisExtensionPropertyDescriptor
  readonly value: string
  readonly language: SsisExtensionCodeLanguage
  readonly onChange: (next: string) => void
  readonly onLanguageChange: (lang: SsisExtensionCodeLanguage) => void
}

function MonacoExtensionCodePane({
  property,
  value,
  language,
  onChange,
  onLanguageChange
}: MonacoExtensionCodePaneProps) {
  const workbench = useOptionalWorkbench()
  const monacoApi = workbench?.monaco
  const editorOptionsService = workbench?.editorOptions
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const applyingExternal = useRef(false)
  const latestOnChange = useRef(onChange)
  latestOnChange.current = onChange
  const latestValue = useRef(value)
  latestValue.current = value
  const latestLanguage = useRef(language)
  latestLanguage.current = language

  useEffect(() => {
    const container = hostRef.current
    if (!container || !monacoApi?.editor || typeof monacoApi.editor.create !== 'function') return

    const overflow = container.ownerDocument.createElement('div')
    overflow.className = 'monaco-editor editor-overflow-widgets ssis-modal-overflow-widgets'
    container.ownerDocument.body.appendChild(overflow)

    const uri = monacoApi.Uri.parse(`varia-ext://property/${encodeURIComponent(property.name)}/${crypto.randomUUID()}`)
    const monacoLang = latestLanguage.current === 'expression' ? 'plaintext' : latestLanguage.current
    const model = monacoApi.editor.createModel(latestValue.current, monacoLang, uri)
    modelRef.current = model

    const baseOpts = editorOptionsService?.monacoOptions
      ? editorOptionsService.monacoOptions()
      : { fontSize: typeScale.sm.size, lineHeight: typeScale.sm.line }

    const editor = monacoApi.editor.create(container, {
      ...baseOpts,
      model,
      theme: 'varia',
      overflowWidgetsDomNode: overflow,
      fixedOverflowWidgets: true,
      fontFamily: editorFontFamily,
      readOnly: property.readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      lineNumbers: 'on',
      renderLineHighlight: 'line',
      contextmenu: false
    })
    editorRef.current = editor

    const unsubscribeOptions = editorOptionsService?.subscribe
      ? editorOptionsService.subscribe(() => {
          editor.updateOptions({
            ...editorOptionsService.monacoOptions(),
            fontFamily: editorFontFamily,
            readOnly: property.readOnly,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            lineNumbers: 'on',
            renderLineHighlight: 'line',
            contextmenu: false
          })
        })
      : undefined

    const ownerWin = container.ownerDocument.defaultView
    const MutationObs = ownerWin?.MutationObserver ?? globalThis.MutationObserver
    const syncOverflowClasses = () => {
      overflow.className = `${editor.getDomNode?.()?.className ?? 'monaco-editor'} editor-overflow-widgets ssis-modal-overflow-widgets`
    }
    let classObserver: MutationObserver | undefined
    if (typeof MutationObs === 'function') {
      classObserver = new MutationObs(syncOverflowClasses)
      const view = editor.getDomNode?.()
      if (view) classObserver.observe(view, { attributes: true, attributeFilter: ['class'] })
    }
    syncOverflowClasses()

    const ResizeObs = ownerWin?.ResizeObserver ?? globalThis.ResizeObserver
    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObs === 'function') {
      resizeObserver = new ResizeObs(() => { editor.layout() })
      resizeObserver.observe(container)
    }

    const sub = model.onDidChangeContent(() => {
      if (applyingExternal.current) return
      latestOnChange.current(model.getValue())
    })

    return () => {
      unsubscribeOptions?.()
      classObserver?.disconnect()
      resizeObserver?.disconnect()
      sub.dispose()
      editor.dispose()
      model.dispose()
      overflow.remove()
      editorRef.current = null
      modelRef.current = null
    }
  }, [monacoApi, editorOptionsService, property.name, property.readOnly])

  useEffect(() => {
    const model = modelRef.current
    if (!model || !monacoApi?.editor) return
    const monacoLang = language === 'expression' ? 'plaintext' : language
    try { monacoApi.editor.setModelLanguage(model, monacoLang) } catch { /* ignore */ }
  }, [language, monacoApi])

  useEffect(() => {
    const model = modelRef.current
    if (!model) return
    if (model.getValue() !== value) {
      applyingExternal.current = true
      try { model.setValue(value) } finally { applyingExternal.current = false }
    }
  }, [value])

  const hasMonaco = Boolean(monacoApi?.editor && typeof monacoApi.editor.create === 'function')

  return <div className="ssis-ext-code-pane" data-testid="ssis-ext-monaco-pane">
    <div className="ssis-ext-code-head">
      <div className="ssis-ext-code-title">
        <Icon name="code" />
        <strong>{property.displayName}</strong>
        {property.layoutHint?.controlHint && <span className="options-badge">{property.layoutHint.controlHint}</span>}
      </div>
      <div className="ssis-ext-code-tools">
        <label className="ssis-ext-lang-picker">
          <span>Language</span>
          <select
            className="ui-field"
            aria-label={`Code language for ${property.displayName}`}
            value={language}
            onChange={e => onLanguageChange(e.target.value as SsisExtensionCodeLanguage)}
          >
            {ssisExtensionCodeLanguages.map(lang => <option key={lang} value={lang}>{LANGUAGE_LABELS[lang]}</option>)}
          </select>
        </label>
      </div>
    </div>
    {property.description && <p className="ssis-ext-code-desc">{property.description}</p>}
    {hasMonaco
      ? <div ref={hostRef} className="ssis-ext-monaco-host" aria-label={`Monaco editor for ${property.displayName}`} />
      : <textarea
          className="ui-field ssis-ext-code-fallback"
          aria-label={`Code editor for ${property.displayName}`}
          value={value}
          readOnly={property.readOnly}
          rows={10}
          onChange={e => onChange(e.target.value)}
        />}
  </div>
}

/**
 * Tier 1 Reflected Custom Extension Editor modal (`RemoteExtensionEditorModal`).
 * Renders reflected categories/tabs, typed property controls, Monaco code editor for query/script/expression
 * and `Ace.CodeEditor` fields, validation diagnostics, and the disabled Tier 2 WinForms escape hatch with tooltip.
 */
export default function RemoteExtensionEditorModal({
  data,
  busy,
  onApply,
  onOpenNativeWinForms,
  onClose
}: RemoteExtensionEditorModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const { inspect } = data

  const codeProps = useMemo(
    () => inspect.properties.filter(p => p.editorKind === 'code'),
    [inspect.properties]
  )
  const nonCodeProps = useMemo(
    () => inspect.properties.filter(p => p.editorKind !== 'code'),
    [inspect.properties]
  )

  const tabs = useMemo(() => {
    const set = new Set<string>()
    if (codeProps.length > 0) set.add('Query & Script')
    for (const p of nonCodeProps) {
      set.add(p.layoutHint?.tab || p.category || 'Properties')
    }
    return [...set]
  }, [codeProps.length, nonCodeProps])

  const [activeTab, setActiveTab] = useState<string>(() => tabs[0] ?? 'Properties')
  const [activeCodePropName, setActiveCodePropName] = useState<string>(() => codeProps[0]?.name ?? '')
  const [filterText, setFilterText] = useState('')
  const [draftValues, setDraftValues] = useState<Record<string, string | number | boolean | undefined>>(() => {
    const initial: Record<string, string | number | boolean | undefined> = {}
    for (const p of inspect.properties) initial[p.name] = p.value
    return initial
  })
  const [dirtyNames, setDirtyNames] = useState<Set<string>>(() => new Set())
  const [langOverrides, setLangOverrides] = useState<Record<string, SsisExtensionCodeLanguage>>({})
  const [diagnostics, setDiagnostics] = useState<readonly SsisExtensionApplyDiagnostic[]>([])
  const [statusMessage, setStatusMessage] = useState('')
  const [statusTone, setStatusTone] = useState<'ok' | 'error' | null>(null)
  const [saving, setSaving] = useState(false)
  const [pendingAction, setPendingAction] = useState<null | 'close' | 'winforms'>(null)

  const dialogRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const dataRef = useRef(data)
  const [filterInputEl, setFilterInputEl] = useState<HTMLInputElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Focus safe filter input rather than destructive Save & Validate button.
  useEffect(() => {
    filterInputEl?.focus()
  }, [filterInputEl])

  // Resync drafts, tabs, and status whenever `data` changes (retarget or refresh).
  useEffect(() => {
    if (dataRef.current === data) return
    dataRef.current = data
    const nextDrafts: Record<string, string | number | boolean | undefined> = {}
    for (const p of data.inspect.properties) nextDrafts[p.name] = p.value
    setDraftValues(nextDrafts)
    setDirtyNames(new Set())
    setLangOverrides({})
    setDiagnostics([])
    setStatusMessage('')
    setStatusTone(null)
    setFilterText('')
    setPendingAction(null)
    setActiveTab(tabs[0] ?? 'Properties')
    setActiveCodePropName(codeProps[0]?.name ?? '')
  }, [data, tabs, codeProps])

  const scrubSensitiveDrafts = () => {
    setDraftValues(prev => {
      let changed = false
      const next = { ...prev }
      for (const p of inspect.properties) {
        if (p.isSensitive && next[p.name]) {
          next[p.name] = ''
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  const closeImmediate = () => {
    setPendingAction(null)
    scrubSensitiveDrafts()
    onClose()
    returnFocusTo(returnFocus)
  }

  const requestClose = () => {
    if (dirtyNames.size > 0) {
      setPendingAction('close')
      return
    }
    closeImmediate()
  }

  const requestOpenWinForms = () => {
    if (!preferredWinFormsMode || !onOpenNativeWinForms) return
    if (dirtyNames.size > 0) {
      setPendingAction('winforms')
      return
    }
    onOpenNativeWinForms(preferredWinFormsMode)
  }

  const confirmPendingAction = () => {
    const action = pendingAction
    setPendingAction(null)
    if (action === 'winforms' && preferredWinFormsMode && onOpenNativeWinForms) {
      scrubSensitiveDrafts()
      setDirtyNames(new Set())
      onOpenNativeWinForms(preferredWinFormsMode)
      return
    }
    closeImmediate()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !event.defaultPrevented && !busy && !saving) {
      event.preventDefault()
      event.stopPropagation()
      if (pendingAction) {
        setPendingAction(null)
        return
      }
      requestClose()
    }
  }

  const setPropValue = (name: string, nextVal: string | number | boolean | undefined) => {
    setDraftValues(prev => ({ ...prev, [name]: nextVal }))
    const meta = inspect.properties.find(p => p.name === name)
    setDirtyNames(prev => {
      const next = new Set(prev)
      if (meta?.isSensitive && meta.hasSecretValue && (nextVal === '' || nextVal === undefined)) {
        next.delete(name)
      } else {
        next.add(name)
      }
      return next
    })
    setStatusMessage('')
    setStatusTone(null)
  }

  const handleSave = async () => {
    const updates = [...dirtyNames]
      .map(name => {
        const meta = inspect.properties.find(p => p.name === name)
        if (!meta || meta.readOnly) return null
        return {
          name,
          ...(draftValues[name] !== undefined ? { value: draftValues[name] } : {}),
          ...(meta.isSensitive ? { isSensitive: true } : {})
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)

    if (updates.length === 0) {
      closeImmediate()
      return
    }

    setSaving(true)
    setDiagnostics([])
    setStatusMessage('')
    setStatusTone(null)
    try {
      const res = await onApply(updates)
      if (!mountedRef.current) return
      setDiagnostics(res.diagnostics)
      setStatusMessage(res.message)
      setStatusTone(res.ok ? 'ok' : 'error')
      if (res.ok) {
        setDirtyNames(new Set())
        setPendingAction(null)
        scrubSensitiveDrafts()
      }
    } catch (err) {
      if (!mountedRef.current) return
      setStatusMessage(err instanceof Error ? err.message : 'Failed to apply extension property updates.')
      setStatusTone('error')
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const normalizedFilter = filterText.trim().toLowerCase()
  const matchesFilter = (p: SsisExtensionPropertyDescriptor) => {
    if (!normalizedFilter) return true
    return p.name.toLowerCase().includes(normalizedFilter)
      || p.displayName.toLowerCase().includes(normalizedFilter)
      || (p.description?.toLowerCase().includes(normalizedFilter) ?? false)
      || (p.category?.toLowerCase().includes(normalizedFilter) ?? false)
      || (p.layoutHint?.tab?.toLowerCase().includes(normalizedFilter) ?? false)
  }

  const filteredCodeProps = useMemo(() => {
    if (!normalizedFilter) return activeTab === 'Query & Script' ? codeProps : []
    return codeProps.filter(matchesFilter)
  }, [activeTab, codeProps, normalizedFilter])

  const activeCodeProp = filteredCodeProps.find(p => p.name === activeCodePropName) ?? filteredCodeProps[0]

  const visibleTabProperties = useMemo(() => {
    if (normalizedFilter) {
      return nonCodeProps.filter(matchesFilter)
    }
    return activeTab === 'Query & Script'
      ? nonCodeProps.filter(p => p.category === 'Query & Script' || p.layoutHint?.tab === 'Query & Script')
      : nonCodeProps.filter(p => (p.layoutHint?.tab || p.category || 'Properties') === activeTab)
  }, [activeTab, nonCodeProps, normalizedFilter])

  // Group visible properties by category/section.
  const groupedProps = useMemo(() => {
    const map = new Map<string, SsisExtensionPropertyDescriptor[]>()
    for (const p of visibleTabProperties) {
      const sec = p.layoutHint?.section || p.category || 'General'
      const list = map.get(sec) ?? []
      list.push(p)
      map.set(sec, list)
    }
    return [...map.entries()]
  }, [visibleTabProperties])

  // Settled UX decision: enabled when host advertises interactive WinForms modes (User-Session or verified RDS RemoteApp);
  // disabled with exact explanatory tooltip on Session 0 / policy-disabled hosts.
  const preferredWinFormsMode: SsisRemoteWinFormsMode | undefined = data.remoteWinFormsModes.includes('embedded-stream')
    ? 'embedded-stream'
    : data.remoteWinFormsModes[0]
  const canOpenTier2WinForms = Boolean(preferredWinFormsMode && onOpenNativeWinForms)
  const tier2WinFormsTooltip = preferredWinFormsMode === 'embedded-stream'
    ? `Stream native WinForms UI from ${data.targetLabel} (User-Session)`
    : preferredWinFormsMode === 'rdp-remoteapp'
      ? `Launch native WinForms UI via Windows Server RDS RemoteApp on ${data.targetLabel}`
      : 'Requires User-Session mode or Windows Server RDS RemoteApp'

  const isBusy = busy || saving

  return <DialogWindow kind="ssisRemoteExtEditor" title={`Edit Extension: ${inspect.targetName}`} onClose={() => { if (!isBusy) requestClose() }}>
    <div
      ref={dialogRef}
      className="connection-modal ssis-modal ssis-ext-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-ext-title"
      data-testid="ssis-remote-ext-modal"
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-ext-title"
        title={inspect.targetName}
        icon="ssis-host"
        closeLabel="Close Custom Extension Editor"
        disabled={isBusy}
        onClose={requestClose}
      />

      <div className="ssis-ext-banner">
        <div className="ssis-ext-banner-meta">
          <span className="ssis-rhost-pill is-ok">{data.targetLabel}</span>
          <span className="options-badge">{inspect.reflectionMode === 'managedDts' ? 'ManagedDTS Reflection' : 'XML Reflection'}</span>
          {inspect.usesAceCodeEditor && <span className="options-badge">Ace.CodeEditor in Monaco</span>}
          {inspect.creationName && <code className="ssis-ext-creation">{inspect.creationName}</code>}
        </div>
        <div className="ssis-ext-banner-search">
          <Icon name="search" />
          <input
            ref={setFilterInputEl}
            type="search"
            className="ui-field"
            placeholder="Filter properties..."
            aria-label="Filter extension properties"
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
          />
        </div>
      </div>

      <div className="ssis-rhosts-tabs" role="tablist" aria-label="Extension property tabs">
        {tabs.map(tab => {
          const isSelected = !normalizedFilter && activeTab === tab
          return <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={isSelected}
            className={`ssis-rhosts-tab${isSelected ? ' is-active' : ''}`}
            title={normalizedFilter ? `Clear filter and switch to ${tab}` : tab}
            onClick={() => {
              if (normalizedFilter) setFilterText('')
              setActiveTab(tab)
            }}
          >
            <Icon name={tab === 'Query & Script' ? 'code' : tab === 'Security' ? 'shield' : 'settings-gear'} />
            <span>{tab}</span>
          </button>
        })}
        {normalizedFilter && <span className="ssis-rhost-pill is-info" data-testid="ssis-ext-cross-tab-badge">
          Filtering all tabs
        </span>}
      </div>

      <div className="connection-scroll ssis-modal-body ssis-ext-body">
        {pendingAction && <div className="ssis-ed-banner warn" role="alertdialog" aria-label="Unsaved extension property changes">
          <Icon name="warning" />
          <span>
            {pendingAction === 'winforms'
              ? `You have ${dirtyNames.size} unsaved ${dirtyNames.size === 1 ? 'change' : 'changes'}. Discard them and open Native WinForms Editor?`
              : `You have ${dirtyNames.size} unsaved ${dirtyNames.size === 1 ? 'change' : 'changes'}. Discard changes and close?`}
          </span>
          <div className="ssis-ed-spacer" />
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setPendingAction(null)}>
            Keep Editing
          </button>
          <button type="button" className="ui-button primary" onClick={confirmPendingAction}>
            {pendingAction === 'winforms' ? 'Discard & Open WinForms' : 'Discard & Close'}
          </button>
        </div>}
        {inspect.warnings && inspect.warnings.length > 0 && <div className="ssis-rhost-banner is-info" role="note">
          <Icon name="info" />
          <span>{inspect.warnings.join(' ')}</span>
        </div>}

        {diagnostics.length > 0 && <div className="ssis-ext-diags" role="alert">
          {diagnostics.map((d, i) => <div key={`${d.code}-${i}`} className={`ssis-ext-diag-row is-${d.severity}`}>
            <Icon name={d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info'} />
            <strong>{d.propertyName ? `${d.propertyName}: ` : ''}</strong>
            <span>{d.message}</span>
          </div>)}
        </div>}

        {statusMessage && diagnostics.length === 0 && (statusTone === 'error'
          ? <p className="connect-error" role="alert">{statusMessage}</p>
          : <div className="ssis-rhost-banner is-ok" role="status">
            <Icon name="pass" />
            <span>{statusMessage}</span>
          </div>)}

        {activeCodeProp && <div className="ssis-ext-code-section">
          {filteredCodeProps.length > 1 && <div className="ssis-ext-code-selector" role="group" aria-label="Code properties">
            {filteredCodeProps.map(cp => <button
              key={cp.name}
              type="button"
              className="chip"
              aria-pressed={activeCodeProp.name === cp.name}
              onClick={() => setActiveCodePropName(cp.name)}
            >
              {cp.displayName}
            </button>)}
          </div>}

          <MonacoExtensionCodePane
            property={activeCodeProp}
            value={String(draftValues[activeCodeProp.name] ?? '')}
            language={langOverrides[activeCodeProp.name] ?? activeCodeProp.codeLanguage ?? 'sql'}
            onChange={next => setPropValue(activeCodeProp.name, next)}
            onLanguageChange={lang => setLangOverrides(prev => ({ ...prev, [activeCodeProp.name]: lang }))}
          />
        </div>}

        {normalizedFilter && !activeCodeProp && groupedProps.length === 0 && <div className="ssis-ext-empty-filter" data-testid="ssis-ext-empty-filter" role="status">
          <Icon name="search" />
          <span>No properties match &ldquo;{filterText.trim()}&rdquo;.</span>
          <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setFilterText('')}>
            Clear filter
          </button>
        </div>}

        {groupedProps.map(([section, props]) => <section key={section} className="ssis-ext-section" role="group" aria-label={section}>
          <h4 className="options-category">{section}</h4>
          <div className="ssis-ext-prop-grid">
            {props.map(prop => {
              const val = draftValues[prop.name]
              const isDirty = dirtyNames.has(prop.name)
              const fieldId = `ssis-ext-prop-${prop.name}`
              return <div key={prop.name} className={`ssis-ext-prop-row${isDirty ? ' is-dirty' : ''}`}>
                <div className="ssis-ext-prop-meta">
                  <div className="ssis-ext-prop-title">
                    <label htmlFor={fieldId}>{prop.displayName}</label>
                    {prop.isSensitive && <span className="options-badge">Sensitive</span>}
                    {prop.expressionSupported && <span className="options-badge">fx</span>}
                    {prop.readOnly && <span className="options-badge">Read-Only</span>}
                  </div>
                  {prop.description && <p className="ssis-ext-prop-desc">{prop.description}</p>}
                </div>

                <div className="ssis-ext-prop-control">
                  {prop.editorKind === 'boolean' ? (
                    <Switch
                      id={fieldId}
                      checked={Boolean(val)}
                      disabled={isBusy || prop.readOnly}
                      onChange={checked => setPropValue(prop.name, checked)}
                    />
                  ) : prop.editorKind === 'enum' && prop.standardValues ? (() => {
                    const strVal = String(val ?? '')
                    const hasExactOpt = prop.standardValues.includes(strVal)
                    return <select
                      id={fieldId}
                      className="ui-field"
                      value={strVal}
                      disabled={isBusy || prop.readOnly}
                      onChange={e => setPropValue(prop.name, e.target.value)}
                    >
                      {!hasExactOpt && <option value={strVal}>{strVal ? `${strVal} (custom)` : '(Unset)'}</option>}
                      {prop.standardValues.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                    </select>
                  })() : prop.editorKind === 'number' ? (
                    <input
                      id={fieldId}
                      type="number"
                      className="ui-field"
                      value={val === null || val === undefined ? '' : String(val)}
                      disabled={isBusy || prop.readOnly}
                      onChange={e => {
                        const raw = e.target.value
                        if (raw === '') {
                          setPropValue(prop.name, undefined)
                          return
                        }
                        const parsed = Number(raw)
                        if (Number.isFinite(parsed)) setPropValue(prop.name, parsed)
                      }}
                    />
                  ) : prop.editorKind === 'password' ? (
                    <input
                      id={fieldId}
                      type="password"
                      className="ui-field"
                      placeholder={prop.hasSecretValue ? 'Secret stored (enter new value to replace)' : 'Enter secret value'}
                      value={typeof val === 'string' ? val : ''}
                      disabled={isBusy || prop.readOnly}
                      onChange={e => setPropValue(prop.name, e.target.value)}
                    />
                  ) : prop.editorKind === 'multiline' ? (
                    <textarea
                      id={fieldId}
                      className="ui-field"
                      rows={3}
                      value={String(val ?? '')}
                      disabled={isBusy || prop.readOnly}
                      onChange={e => setPropValue(prop.name, e.target.value)}
                    />
                  ) : (
                    <input
                      id={fieldId}
                      type="text"
                      className="ui-field"
                      value={String(val ?? '')}
                      disabled={isBusy || prop.readOnly}
                      onChange={e => setPropValue(prop.name, e.target.value)}
                    />
                  )}
                </div>
              </div>
            })}
          </div>
        </section>)}
      </div>

      <DialogFooter
        leading={<div className="ssis-ext-tier2-wrap" title={tier2WinFormsTooltip}>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={!canOpenTier2WinForms || isBusy}
            aria-disabled={!canOpenTier2WinForms || isBusy ? 'true' : undefined}
            title={tier2WinFormsTooltip}
            data-testid="ssis-ext-tier2-winforms-btn"
            onClick={requestOpenWinForms}
          >
            <Icon name="window" />
            <span>Open Native WinForms Editor…</span>
          </button>
          <span className="ssis-ext-tier2-note">{tier2WinFormsTooltip}</span>
        </div>}
        status={dirtyNames.size > 0 ? <span className="options-staged">{dirtyNames.size} unsaved {dirtyNames.size === 1 ? 'change' : 'changes'}</span> : undefined}
        trailing={<>
          <button
            type="button"
            className="ui-button primary"
            disabled={isBusy}
            data-testid="ssis-ext-save-btn"
            onClick={() => void handleSave()}
          >
            <Icon name={saving ? 'loading' : 'save'} spin={saving} />
            <span>{saving ? 'Validating...' : 'Save & Validate'}</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={isBusy} onClick={requestClose}>Close</button>
        </>}
      />
    </div>
  </DialogWindow>
}
