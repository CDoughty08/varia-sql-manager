// Embedded Calm Pro Monaco T-SQL editor field for SSIS native editors (Execute SQL, Lookup, OLE DB Source).
// Matches Varia's active Dark/Light theme (`varia`), disposes cleanly on unmount, and falls back gracefully when Monaco is absent.
import { useEffect, useRef } from 'react'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { typeScale } from '../../../../shared/theme/metrics'
import { useWorkbench } from '../../core/WorkbenchContext'
import { editorFontFamily } from '../../fonts'

export interface MonacoSqlFieldProps {
  readonly value: string
  readonly onChange: (next: string) => void
  readonly ariaLabel: string
  readonly height?: number
  readonly readOnly?: boolean
  readonly placeholder?: string
}

export default function MonacoSqlField({
  value,
  onChange,
  ariaLabel,
  height = 176,
  readOnly = false,
  placeholder = 'SELECT ...'
}: MonacoSqlFieldProps) {
  let monacoApi: typeof Monaco | undefined
  try {
    monacoApi = useWorkbench().monaco
  } catch {
    monacoApi = undefined
  }

  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const suppressRef = useRef(false)
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  useEffect(() => {
    const container = hostRef.current
    if (!container || !monacoApi?.editor) return

    const overflow = container.ownerDocument.createElement('div')
    overflow.className = 'monaco-editor editor-overflow-widgets'
    container.ownerDocument.body.appendChild(overflow)

    const uri = monacoApi.Uri.parse(`inmemory://ssis-sql-editor/${crypto.randomUUID()}.sql`)
    const model = monacoApi.editor.createModel(latestValueRef.current, 'sql', uri)
    modelRef.current = model

    const instance = monacoApi.editor.create(container, {
      model,
      theme: 'varia',
      overflowWidgetsDomNode: overflow,
      fixedOverflowWidgets: true,
      fontFamily: editorFontFamily,
      fontSize: typeScale.sm.size,
      lineHeight: typeScale.sm.line,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      contextmenu: false,
      selectionClipboard: false,
      glyphMargin: false,
      folding: false,
      lineNumbersMinChars: 3,
      lineDecorationsWidth: 8,
      renderLineHighlight: 'line',
      wordWrap: 'on',
      tabSize: 2,
      readOnly,
      ariaLabel
    })
    editorRef.current = instance

    const sub = model.onDidChangeContent(() => {
      if (suppressRef.current) return
      onChangeRef.current(model.getValue())
    })

    return () => {
      sub.dispose()
      instance.dispose()
      editorRef.current = null
      if (!model.isDisposed()) model.dispose()
      modelRef.current = null
      overflow.remove()
    }
  }, [monacoApi, ariaLabel, readOnly])

  // Synchronize external value updates (e.g. expression or template apply) without resetting cursor during typing.
  useEffect(() => {
    const model = modelRef.current
    if (!model || model.isDisposed()) return
    if (model.getValue() === value) return
    suppressRef.current = true
    try {
      model.setValue(value)
    } finally {
      suppressRef.current = false
    }
  }, [value])

  if (!monacoApi?.editor) {
    return <textarea
      className="ssis-ed-sql-fallback"
      aria-label={ariaLabel}
      value={value}
      readOnly={readOnly}
      placeholder={placeholder}
      style={{ minHeight: `${height}px` }}
      spellCheck={false}
      onChange={event => onChange(event.target.value)}
    />
  }

  return <div
    className="ssis-ed-monaco-box"
    style={{ height: `${height}px` }}
    data-testid="ssis-monaco-sql-editor"
  >
    <div ref={hostRef} className="ssis-ed-monaco-host" />
  </div>
}
