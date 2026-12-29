// Read-only embedded Calm Pro Monaco Diff Editor for Semantic SSIS Git Diff (PR 7E).
// Uses `monaco.editor.createDiffEditor` with clean disposal, live theme & editor-options sync,
// Side-by-Side / Inline toggle, and a 1-click manual language override pill.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { ssisDiffLanguages, type SsisDiffLanguage } from '../../../shared/ssis-studio/diff'
import { typeScale } from '../../../shared/theme/metrics'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { markWhenItFits, ownDiffEditor, updateDiffLayout } from '../diff/own-diff-editor'
import { editorFontFamily } from '../fonts'
import { observeResize, windowOf } from '../core/windows'
import Icon from '../Icon'
import ReservedLabel from '../kit/ReservedLabel'

const LANGUAGE_LABELS: Readonly<Record<SsisDiffLanguage, string>> = {
  googlesql: 'GoogleSQL (BigQuery)',
  sql: 'T-SQL',
  csharp: 'C#',
  powershell: 'PowerShell',
  json: 'JSON',
  xml: 'XML',
  plaintext: 'Plain Text'
}

/**
 * Sizes the editor to its host. Monaco's diff editor writes a pixel height on its own root and measures that root when
 * `layout()` gets no size, so one layout while the tab is hidden would keep it a few pixels tall for good.
 */
function layoutToHost(editor: Monaco.editor.IStandaloneDiffEditor | null, host: HTMLElement | null): void {
  if (!editor || !host || !host.clientWidth || !host.clientHeight) return
  editor.layout?.({ width: host.clientWidth, height: host.clientHeight })
}

/** The least width that starts side by side, Monaco's own limit for it: below it, wrapped columns break words apart. */
const sideBySideWidth = 900
/** Undefined while the host is hidden: it has no width then. */
const hasRoom = (host: HTMLElement) => host.clientWidth ? host.clientWidth >= sideBySideWidth : undefined

export interface MonacoDiffFieldProps {
  readonly original: string
  readonly modified: string
  readonly detectedLanguage: SsisDiffLanguage
  readonly languageOverride?: SsisDiffLanguage
  readonly onLanguageOverrideChange?: (language: SsisDiffLanguage | undefined) => void
  /** The layout the person chose, for a view that shows one comparison after another. Undefined lets the room decide. */
  readonly sideBySideChoice?: boolean
  readonly onSideBySideChoice?: (sideBySide: boolean) => void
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
  sideBySideChoice,
  onSideBySideChoice,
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
  // Until the person chooses a layout the room decides, and the switch says which one that is.
  const [localChoice, setLocalChoice] = useState<boolean>()
  const chosen = onSideBySideChoice ? sideBySideChoice : localChoice
  const [roomy, setRoomy] = useState(true)
  const sideBySide = chosen ?? roomy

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
    const view = hostRef.current ? windowOf(hostRef.current) : window
    const frame = typeof view.requestAnimationFrame === 'function'
      ? view.requestAnimationFrame(() => { layoutToHost(diffEditorRef.current, hostRef.current) })
      : null
    if (frame === null) layoutToHost(diffEditorRef.current, hostRef.current)
    return () => {
      if (frame !== null && typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(frame)
    }
  }, [visible])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const diffEditorRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null)
  const modelsRef = useRef<ReturnType<typeof ownDiffEditor> | null>(null)
  const latestOriginalRef = useRef(original)
  latestOriginalRef.current = original
  const latestModifiedRef = useRef(modified)
  latestModifiedRef.current = modified
  const latestLangRef = useRef<SsisDiffLanguage>(activeLanguage)
  latestLangRef.current = activeLanguage
  const sideBySideRef = useRef(sideBySide)
  sideBySideRef.current = sideBySide
  const chosenRef = useRef(chosen)
  chosenRef.current = chosen

  // Before the first paint, so the switch never names the other layout for a frame.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const measure = () => { setRoomy(before => hasRoom(host) ?? before) }
    measure()
    const observer = observeResize(host, measure)
    return () => observer.dispose()
  }, [monacoApi])

  useEffect(() => {
    const container = hostRef.current
    if (!container || !monacoApi?.editor || typeof monacoApi.editor.createDiffEditor !== 'function') return

    const id = crypto.randomUUID()
    const origUri = monacoApi.Uri.parse(`varia-diff://original/${id}`)
    const modUri = monacoApi.Uri.parse(`varia-diff://modified/${id}`)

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
      renderSideBySide: chosenRef.current ?? hasRoom(container) ?? sideBySideRef.current,
      // The switch says which view shows, so Monaco must not go inline by itself.
      useInlineViewWhenSpaceIsLimited: false,
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: false,
      automaticLayout: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      contextmenu: false,
      renderOverviewRuler: true
    })
    const models = ownDiffEditor(
      diffEditor,
      () => monacoApi.editor.createModel(latestOriginalRef.current, latestLangRef.current, origUri),
      () => monacoApi.editor.createModel(latestModifiedRef.current, latestLangRef.current, modUri)
    )
    modelsRef.current = models
    diffEditorRef.current = diffEditor
    const overview = markWhenItFits(diffEditor, container)

    const unsubscribeOptions = editorOptionsService?.subscribe
      ? editorOptionsService.subscribe(() => {
          updateDiffLayout(diffEditor, sideBySideRef.current, {
            ...editorOptionsService.monacoOptions(),
            fontFamily: editorFontFamily,
            readOnly: true,
            originalEditable: false,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            contextmenu: false
          })
        })
      : undefined

    const resizeObserver = observeResize(container, () => { layoutToHost(diffEditor, container) })

    return () => {
      unsubscribeOptions?.()
      resizeObserver.dispose()
      overview.dispose()
      models.dispose()
      diffEditorRef.current = null
      modelsRef.current = null
    }
  }, [monacoApi, editorOptionsService])

  useEffect(() => {
    modelsRef.current?.replaceContents(original, modified)
  }, [original, modified])

  useEffect(() => {
    if (!monacoApi?.editor?.setModelLanguage) return
    const orig = modelsRef.current?.original
    const mod = modelsRef.current?.modified
    if (orig && !orig.isDisposed?.()) monacoApi.editor.setModelLanguage(orig, activeLanguage)
    if (mod && !mod.isDisposed?.()) monacoApi.editor.setModelLanguage(mod, activeLanguage)
  }, [monacoApi, activeLanguage])

  useEffect(() => {
    if (diffEditorRef.current) updateDiffLayout(diffEditorRef.current, sideBySide)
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
          onClick={() => (onSideBySideChoice ?? setLocalChoice)(!sideBySide)}
        >
          <Icon name="split-horizontal" />
          <ReservedLabel text={sideBySide ? 'Side-by-Side' : 'Inline'} options={['Side-by-Side', 'Inline']} />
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
