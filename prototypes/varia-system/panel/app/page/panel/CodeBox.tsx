// The editor of the app, small enough for a row. Tab leaves it, so nobody is caught in it.
import { useEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { typeScale } from '../../../../../../src/shared/theme/metrics'
import { editorFontFamily } from '../../../../../../src/renderer/src/fonts'
import { caretAfter } from './caret'

interface Props {
  readonly value: string
  readonly language: string
  readonly label: string
  readonly lines: number
  readonly describedBy?: string
  /** Parts of the text to mark. */
  readonly marks?: readonly string[]
  readonly onChange?: (text: string) => void
}
export default function CodeBox({ value, language, label, lines, describedBy, marks, onChange }: Props) {
  const host = useRef<HTMLDivElement>(null), editor = useRef<monaco.editor.IStandaloneCodeEditor>(undefined), change = useRef(onChange)
  const setting = useRef(false)
  change.current = onChange
  const height = lines * typeScale.md.line + 8
  useEffect(() => {
    const made = monaco.editor.create(host.current!, {
      value, language, ariaLabel: label, readOnly: !change.current, accessibilitySupport: 'on', tabFocusMode: true, automaticLayout: true, minimap: { enabled: false }, lineNumbers: lines > 3 ? 'on' : 'off', lineNumbersMinChars: 3,
      folding: false, glyphMargin: false, lineDecorationsWidth: 6, overviewRulerLanes: 0, scrollBeyondLastLine: false, renderLineHighlight: 'none', contextmenu: false, wordWrap: 'on', padding: { top: 3, bottom: 3 },
      fontSize: typeScale.md.size, lineHeight: typeScale.md.line, fontFamily: editorFontFamily, scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 8 }, fixedOverflowWidgets: true, quickSuggestions: false
    })
    // Drawn at once. Otherwise the next key can come first, and then the older text would be put back over it.
    made.onDidChangeModelContent(() => { if (!setting.current) flushSync(() => change.current?.(made.getValue())) })
    // Undo can bring a whole box back, and then the typing goes on behind the text, as in a plain field.
    if (change.current) made.setPosition(made.getModel()!.getFullModelRange().getEndPosition())
    // The editor takes over the caret from the text that it keeps for screen readers, whenever the browser reports a change of
    // the selection. It draws that text only with the next frame, and the report can come late, behind newer keys. The caret
    // would then jump back to where it was drawn last. So a newer caret is drawn before the editor hears the report. If there
    // is none, a screen reader moved it, and drawing would undo that.
    let newer = false
    made.onDidChangeCursorSelection(() => { if (!newer) { newer = true; requestAnimationFrame(() => { newer = false }) } })
    const report = () => { if (newer && made.hasTextFocus()) made.render() }
    window.addEventListener('selectionchange', report, true)
    editor.current = made
    return () => { window.removeEventListener('selectionchange', report, true); made.getModel()?.dispose(); made.dispose() }
  }, []) // eslint-disable-line

  useEffect(() => {
    const made = editor.current
    if (!made) return
    const model = made.getModel()!, old = made.getValue()
    if (old !== value) {
      const caret = model.getOffsetAt(made.getPosition()!)
      setting.current = true; made.setValue(value); setting.current = false
      // A new text puts the caret at its start, and the next key would land there.
      if (change.current) { const place = model.getPositionAt(caretAfter(old, made.getValue(), caret)); made.setPosition(place); made.revealPosition(place) }
    }
    const found = (marks ?? []).flatMap(mark => model.findMatches(mark, false, false, true, null, false)).map(match => ({ range: match.range, options: { inlineClassName: 'code-unknown' } }))
    const drawn = made.createDecorationsCollection(found)
    return () => drawn.clear()
  }, [value, marks])
  useEffect(() => { editor.current?.updateOptions({ ariaLabel: label }) }, [label])
  useEffect(() => { const box = host.current?.querySelector('[role="textbox"], textarea'); if (describedBy) box?.setAttribute('aria-describedby', describedBy); else box?.removeAttribute('aria-describedby') }, [describedBy])
  return <div ref={host} className="code-box" style={{ height }} />
}
