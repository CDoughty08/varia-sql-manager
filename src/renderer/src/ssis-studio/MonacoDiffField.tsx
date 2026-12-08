// Read-only embedded Calm Pro Monaco Diff Editor for Semantic SSIS Git Diff (PR 7E).
// Uses `monaco.editor.createDiffEditor` with clean disposal, live theme & editor-options sync,
// Side-by-Side / Inline toggle, and a 1-click manual language override pill.
import { useEffect, useRef, useState } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { ssisDiffLanguages, type SsisDiffLanguage } from '../../../shared/ssis-studio/diff'
import { typeScale } from '../../../shared/theme/metrics'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { editorFontFamily } from '../fonts'
import Icon from '../Icon'

const LANGUAGE_LABELS: Readonly<Record<SsisDiffLanguage, string>> = {
  googlesql: 'GoogleSQL (BigQuery)',
  sql: 'T-SQL',
  csharp: 'C#',
  powershell: 'PowerShell',
  json: 'JSON',
  xml: 'XML',
  plaintext: 'Plain Text'
}

export interface MonacoDiffFieldProps {
  readonly original: string
  readonly modified: string
  readonly detectedLanguage: SsisDiffLanguage
  readonly languageOverride?: SsisDiffLanguage
  readonly onLanguageOverrideChange?: (language: SsisDiffLanguage | undefined) => void
  readonly title?: string
  readonly beforeLabel?: string
  readonly afterLabel?: string
  readonly height?: number
  readonly ariaLabel?: string
  readonly visible?: boolean
  readonly onClose?: () => void
  readonly closeLabel?: string
}

export default function MonacoDiffField({
  original,
  modified,
  detectedLanguage,
  languageOverride,
  onLanguageOverrideChange,
  title,
  beforeLabel,
  afterLabel,
  height = 280,
  ariaLabel = 'Semantic property diff',
  visible = true,
  onClose,
  closeLabel = 'Close Monaco diff'
}: MonacoDiffFieldProps) {
  const workbench = useOptionalWorkbench()
  const monacoApi = workbench?.monaco
  const editorOptionsService = workbench?.editorOptions

  const [localOverride, setLocalOverride] = useState<SsisDiffLanguage | undefined>(undefined)
  const [sideBySide, setSideBySide] = useState(true)

  const effectiveOverride = onLanguageOverrideChange ? languageOverride : localOverride
  const activeLanguage: SsisDiffLanguage = effectiveOverride ?? detectedLanguage

  const setLanguage = (next: SsisDiffLanguage) => {
    const resolved = next === detectedLanguage ? undefined : next
    if (onLanguageOverrideChange) {
      onLanguageOverrideChange(resolved)
    } else {
      setLocalOverride(resolved)
    }
  }

  // Reset local override when switching to a different property/language context
  useEffect(() => {
    setLocalOverride(undefined)
  }, [detectedLanguage, title])

  // Re-layout embedded Monaco diff editor when returning from an inactive tab or workspace layer.
  useEffect(() => {
    if (!visible) return
    const frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { diffEditorRef.current?.layout() })
      : null
    if (frame === null) diffEditorRef.current?.layout()
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    }
  }, [visible])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const diffEditorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null)
  const originalModelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const modifiedModelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const latestOriginalRef = useRef(original)
  latestOriginalRef.current = original
  const latestModifiedRef = useRef(modified)
  latestModifiedRef.current = modified
  const latestLangRef = useRef<SsisDiffLanguage>(activeLanguage)
  latestLangRef.current = activeLanguage
  const sideBySideRef = useRef(sideBySide)
  sideBySideRef.current = sideBySide

  useEffect(() => {
    const container = hostRef.current
    if (!container || !monacoApi?.editor || typeof monacoApi.editor.createDiffEditor !== 'function') return

    const id = crypto.randomUUID()
    const origUri = monacoApi.Uri.parse(`varia-diff://original/${id}`)
    const modUri = monacoApi.Uri.parse(`varia-diff://modified/${id}`)
    const origModel = monacoApi.editor.createModel(latestOriginalRef.current, latestLangRef.current, origUri)
    const modModel = monacoApi.editor.createModel(latestModifiedRef.current, latestLangRef.current, modUri)
    originalModelRef.current = origModel
    modifiedModelRef.current = modModel

    const baseOpts = editorOptionsService?.monacoOptions
      ? editorOptionsService.monacoOptions()
      : {
          fontSize: typeScale.sm.size,
          lineHeight: typeScale.sm.line
        }

    const diffEditor = monacoApi.editor.createDiffEditor(container, {
      ...baseOpts,
      theme: 'varia',
      fontFamily: editorFontFamily,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: sideBySideRef.current,
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: false,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      contextmenu: false,
      renderOverviewRuler: true
    })
    diffEditor.setModel({ original: origModel, modified: modModel })
    diffEditorRef.current = diffEditor

    const unsubscribeOptions = editorOptionsService?.subscribe
      ? editorOptionsService.subscribe(() => {
          diffEditor.updateOptions({
            ...editorOptionsService.monacoOptions(),
            fontFamily: editorFontFamily,
            readOnly: true,
            originalEditable: false,
            renderSideBySide: sideBySideRef.current,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            contextmenu: false
          })
        })
      : undefined

    const ownerWin = container.ownerDocument.defaultView
    const ResizeObs = ownerWin?.ResizeObserver ?? globalThis.ResizeObserver
    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObs === 'function') {
      resizeObserver = new ResizeObs(() => { diffEditor.layout() })
      resizeObserver.observe(container)
    }

    return () => {
      unsubscribeOptions?.()
      resizeObserver?.disconnect()
      try {
        diffEditor.setModel(null)
      } catch {
        // Ignore teardown races if models were already released.
      }
      diffEditor.dispose()
      diffEditorRef.current = null
      if (!origModel.isDisposed?.()) origModel.dispose()
      if (!modModel.isDisposed?.()) modModel.dispose()
      originalModelRef.current = null
      modifiedModelRef.current = null
    }
  }, [monacoApi, editorOptionsService])

  useEffect(() => {
    const model = originalModelRef.current
    if (model && !model.isDisposed?.() && model.getValue() !== original) {
      model.setValue(original)
    }
  }, [original])

  useEffect(() => {
    const model = modifiedModelRef.current
    if (model && !model.isDisposed?.() && model.getValue() !== modified) {
      model.setValue(modified)
    }
  }, [modified])

  useEffect(() => {
    if (!monacoApi?.editor?.setModelLanguage) return
    const orig = originalModelRef.current
    const mod = modifiedModelRef.current
    if (orig && !orig.isDisposed?.()) monacoApi.editor.setModelLanguage(orig, activeLanguage)
    if (mod && !mod.isDisposed?.()) monacoApi.editor.setModelLanguage(mod, activeLanguage)
  }, [monacoApi, activeLanguage])

  useEffect(() => {
    diffEditorRef.current?.updateOptions({ renderSideBySide: sideBySide })
  }, [sideBySide])

  const minHeight = Math.max(180, height)
  const hasMonacoDiff = !!monacoApi?.editor && typeof monacoApi.editor.createDiffEditor === 'function'

  return <div className="ssis-diff-monaco" style={{ minHeight: `${minHeight}px` }} data-testid="ssis-monaco-diff-field" aria-label={ariaLabel}>
    <div className="ssis-diff-monaco-bar">
      <div className="ssis-diff-monaco-meta">
        <Icon name="code" />
        <strong className="ssis-diff-monaco-title" title={title || 'Property Diff'}>{title || 'Property Diff'}</strong>
        {(beforeLabel || afterLabel) && <span className="ssis-diff-monaco-sides" title={`${beforeLabel || 'Before'} -> ${afterLabel || 'After'}`}>
          <span className="ssis-diff-monaco-side">{beforeLabel || 'Before'}</span>
          <Icon name="arrow-right" />
          <span className="ssis-diff-monaco-side">{afterLabel || 'After'}</span>
        </span>}
      </div>
      <div className="ssis-diff-monaco-controls">
        <label className="ssis-diff-lang-pill" title="Syntax language (auto-detected; click to override)">
          <span className="ssis-diff-lang-tag">{effectiveOverride ? 'Override' : 'Auto'}</span>
          <select
            className="ssis-diff-lang-select"
            aria-label="Diff syntax language"
            data-testid="ssis-diff-language-select"
            value={activeLanguage}
            onChange={event => setLanguage(event.target.value as SsisDiffLanguage)}
          >
            {ssisDiffLanguages.map(lang => (
              <option key={lang} value={lang}>{LANGUAGE_LABELS[lang]}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={`ui-button ssis-diff-mode-toggle${sideBySide ? ' is-active' : ''}`}
          data-control-variant="secondary"
          title={sideBySide ? 'Switch to inline diff' : 'Switch to side-by-side diff'}
          onClick={() => setSideBySide(prev => !prev)}
        >
          <Icon name="split-horizontal" />
          <span>{sideBySide ? 'Side-by-Side' : 'Inline'}</span>
        </button>
        {onClose && <button
          type="button"
          className="ui-button icon-button"
          title={closeLabel}
          aria-label={closeLabel}
          data-testid="ssis-monaco-diff-close-btn"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>}
      </div>
    </div>

    {hasMonacoDiff ? <div
      ref={hostRef}
      className="ssis-diff-monaco-host"
      style={{ minHeight: `${Math.max(140, minHeight - 34)}px` }}
    /> : <div className="ssis-diff-monaco-fallback" data-testid="ssis-monaco-diff-fallback" data-language={activeLanguage}>
      <div className="ssis-diff-fallback-pane is-before">
        <div className="ssis-diff-fallback-hdr">{beforeLabel || 'Before'}</div>
        <pre className="ssis-diff-fallback-pre">{original}</pre>
      </div>
      <div className="ssis-diff-fallback-pane is-after">
        <div className="ssis-diff-fallback-hdr">{afterLabel || 'After'}</div>
        <pre className="ssis-diff-fallback-pre">{modified}</pre>
      </div>
    </div>}
  </div>
}
