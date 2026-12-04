import type { CSSProperties, ReactNode } from 'react'
import type { ThemeState } from '../../../shared/theme/types'
import type { OptionsDraft } from './options-form'

interface Props {
  readonly draft: OptionsDraft
  readonly theme?: ThemeState['active']
}

/**
 * Live Transact-SQL preview on Tools › Options › Text Editor › Monaco Advanced: responds immediately to draft
 * changes (selection highlight & case sensitivity, minimap, sticky scroll, line number style, cursor shape/blinking,
 * whitespace, indent & bracket guides, folding controls, vertical ruler, ligatures, line height, and letter spacing).
 */
export default function MonacoAdvancedPreview({ draft, theme }: Props) {
  const selectionHighlight = draft['textEditor.monaco.selectionHighlight'] === true
  const matchMode = String(draft['textEditor.monaco.selectedTextMatchMode'] ?? 'caseInsensitive')
  const caseSensitive = matchMode === 'caseSensitive'
  const occurrencesHighlight = draft['textEditor.monaco.occurrencesHighlight'] === 'singleFile'
  const bracketColor = draft['textEditor.monaco.bracketPairColorization'] === true
  const highlightCurrentLine = draft['textEditor.highlightCurrentLine'] === true
  const lineHighlightStyle = highlightCurrentLine ? String(draft['textEditor.monaco.lineHighlightStyle'] ?? 'line') : 'none'
  const roundedSelection = draft['textEditor.monaco.roundedSelection'] === true
  const cursorStyle = String(draft['textEditor.monaco.cursorStyle'] ?? 'line')
  const cursorBlinking = String(draft['textEditor.monaco.cursorBlinking'] ?? 'blink')
  const lineHeight = Number(draft['textEditor.monaco.lineHeight']) || 0
  const letterSpacing = Number(draft['textEditor.monaco.letterSpacing']) || 0
  const ligatures = draft['textEditor.monaco.fontLigatures'] === true
  const viewWhitespace = draft['textEditor.sql.viewWhiteSpace'] === true
  const renderWhitespace = viewWhitespace ? 'all' : String(draft['textEditor.monaco.renderWhitespace'] ?? 'none')
  const rulerColumn = Number(draft['textEditor.monaco.rulerColumn']) || 0
  const indentGuides = draft['textEditor.monaco.indentGuides'] === true
  const activeIndentGuide = indentGuides && draft['textEditor.monaco.highlightActiveIndentGuide'] === true
  const bracketGuides = String(draft['textEditor.monaco.bracketPairGuides'] ?? 'off')
  const folding = draft['textEditor.monaco.folding'] === true
  const foldingControls = String(draft['textEditor.monaco.showFoldingControls'] ?? 'mouseover')
  const showFold = folding && foldingControls !== 'never'
  const stickyScroll = draft['textEditor.monaco.stickyScroll'] === true
  const minimapEnabled = draft['textEditor.monaco.minimapEnabled'] === true
  const minimapSide = String(draft['textEditor.monaco.minimapSide'] ?? 'right')
  const minimapCharacters = draft['textEditor.monaco.minimapRenderCharacters'] === true
  const minimapSlider = String(draft['textEditor.monaco.minimapShowSlider'] ?? 'mouseover')
  const showLineNumbers = draft['textEditor.sql.lineNumbers'] === true
  const lineNumbersStyle = String(draft['textEditor.monaco.lineNumbersStyle'] ?? 'on')

  const syntaxVars = theme ? {
    '--sql-kw': theme.syntax.keyword.foreground,
    '--sql-fn': theme.syntax.predefined.foreground,
    '--sql-str': theme.syntax.string.foreground,
    '--sql-num': theme.syntax.number.foreground,
    '--sql-cm': theme.syntax.comment.foreground,
    '--sql-b1': theme.colors['editorBracketHighlight.foreground1'],
    '--sql-b2': theme.colors['editorBracketHighlight.foreground2']
  } as CSSProperties : undefined

  const surfaceStyle: CSSProperties = {
    ...lineHeight > 0 ? { lineHeight: `${Math.min(48, Math.max(12, lineHeight))}px` } : {},
    ...letterSpacing !== 0 ? { letterSpacing: `${Math.min(10, Math.max(-2, letterSpacing))}px` } : {}
  }

  const sp = (kind: 'mid' | 'trail'): ReactNode => {
    if (renderWhitespace === 'all' || (renderWhitespace === 'trailing' && kind === 'trail')) return <span className="monaco-preview-ws">·</span>
    return ' '
  }
  const indent = (active: boolean): ReactNode => {
    const cls = 'monaco-preview-indent' + (!indentGuides ? ' is-off' : active && activeIndentGuide ? ' is-active' : '')
    const showDots = renderWhitespace === 'all' || renderWhitespace === 'boundary'
    return <span className={cls}>{showDots ? <span className="monaco-preview-ws">····</span> : '    '}</span>
  }
  const br = (ch: string, level: 1 | 2): ReactNode => bracketColor ? <span className={`sql-b${level}`}>{ch}</span> : ch
  const shl = (text: string, exact: boolean): ReactNode => selectionHighlight && (!caseSensitive || exact)
    ? <span className={'monaco-preview-shl' + (roundedSelection ? '' : ' is-sharp')}>{text}</span>
    : text
  const whl = (text: string): ReactNode => occurrencesHighlight ? <span className="monaco-preview-whl">{text}</span> : text

  const currentLine = 3
  const formatLineNumber = (n: number): string => {
    if (!showLineNumbers) return ''
    if (lineNumbersStyle === 'relative') return n === currentLine ? String(n) : String(Math.abs(n - currentLine))
    if (lineNumbersStyle === 'interval') return n === currentLine || n % 5 === 0 ? String(n) : ''
    return String(n)
  }

  const lines: readonly { readonly n: number; readonly fold?: string; readonly current?: boolean; readonly content: ReactNode }[] = [
    { n: 1, fold: '▾', content: <><span className="sql-kw">WITH</span> ActiveOrders <span className="sql-kw">AS</span> {br('(', 1)}</> },
    { n: 2, content: <>{indent(false)}<span className="sql-kw">SELECT</span>{sp('mid')}{whl('o')}.<span className={'monaco-preview-sel' + (roundedSelection ? '' : ' is-sharp')}>CustomerId</span>,{sp('mid')}<span className="sql-fn">SUM</span>{br('(', 2)}{whl('o')}.TotalAmount{br(')', 2)}{sp('mid')}<span className="sql-kw">AS</span>{sp('mid')}Revenue</> },
    { n: 3, current: true, content: <>{indent(true)}<span className="sql-kw">FROM</span>{sp('mid')}dbo.Orders{sp('mid')}<span className="sql-kw">AS</span>{sp('mid')}{whl('o')}<span className={`monaco-preview-caret is-${cursorStyle}` + (cursorBlinking === 'solid' ? ' is-solid' : '')} aria-hidden="true" />{sp('mid')}<span className="sql-kw">WHERE</span>{sp('mid')}{whl('o')}.Status{sp('mid')}{ligatures ? '≠' : '<>'}{sp('mid')}<span className="sql-str">{'\'Void\''}</span>{sp('mid')}<span className="sql-kw">AND</span>{sp('mid')}{whl('o')}.TotalAmount{sp('mid')}{ligatures ? '≥' : '>='}{sp('mid')}<span className="sql-num">100</span>{sp('trail')}{sp('trail')}</> },
    { n: 4, content: <>{indent(false)}<span className="sql-kw">GROUP BY</span>{sp('mid')}{whl('o')}.{shl('customerid', false)} <span className="sql-cm">-- case-insensitive match</span></> },
    { n: 5, content: <>{br(')', 1)} <span className="sql-kw">SELECT</span>{sp('mid')}a.{shl('CustomerId', true)},{sp('mid')}a.Revenue{sp('mid')}<span className="sql-kw">FROM</span>{sp('mid')}ActiveOrders{sp('mid')}a{sp('mid')}<span className="sql-kw">ORDER BY</span>{sp('mid')}a.{shl('CUSTOMERID', false)};</> }
  ]

  const metaParts = [
    selectionHighlight ? `Selection Highlight (${caseSensitive ? 'Case-Sensitive' : matchMode === 'findOptions' ? 'Follow Find' : 'Case-Insensitive'})` : 'Selection Highlight Off',
    minimapEnabled ? 'Minimap' : undefined,
    stickyScroll ? 'Sticky Scroll' : undefined,
    lineNumbersStyle !== 'on' && showLineNumbers ? `Lines: ${lineNumbersStyle}` : undefined,
    rulerColumn > 0 ? `Ruler: ${rulerColumn}` : undefined
  ].filter(Boolean)

  const rulerLeft = rulerColumn > 0 ? `${Math.min(580, 48 + Math.round(rulerColumn * 7))}px` : undefined

  return <div className="options-sql-preview monaco-preview" style={syntaxVars} aria-label="Monaco Advanced live preview">
    <div className="options-sql-preview-head">
      <span className="monaco-preview-status"><span className="monaco-preview-live-dot" aria-hidden="true" />Live Editor Preview · {metaParts.join(' · ')}</span>
      <span>Transact-SQL</span>
    </div>
    <div className="monaco-preview-body">
      {stickyScroll && <div className="monaco-preview-sticky"><span className="sql-kw">WITH</span> ActiveOrders <span className="sql-kw">AS</span> {br('(', 1)}</div>}
      {minimapEnabled && minimapSide === 'left' && <MinimapPreview characters={minimapCharacters} alwaysSlider={minimapSlider === 'always'} side="left" />}
      <div className="monaco-preview-surface" style={surfaceStyle}>
        {rulerLeft && <span className="monaco-preview-ruler" style={{ left: rulerLeft }} aria-hidden="true" />}
        {lines.map(line => {
          const activeLine = line.current && (lineHighlightStyle === 'line' || lineHighlightStyle === 'all')
          const activeGutter = line.current && (lineHighlightStyle === 'gutter' || lineHighlightStyle === 'all')
          const showBracketGuide = bracketGuides !== 'off' && line.n >= 2 && line.n <= 4
          return <div key={line.n} className={'monaco-preview-line' + (line.current ? ' is-current' : '') + (activeLine ? ' has-line-hl' : '') + (activeGutter ? ' has-gutter-hl' : '')}>
            {showLineNumbers && <span className="monaco-preview-ln">{formatLineNumber(line.n)}</span>}
            {showFold && <span className={'monaco-preview-fold' + (foldingControls === 'mouseover' ? ' is-muted' : '')}>{line.fold ?? ''}</span>}
            <span className={'monaco-preview-code' + (showBracketGuide ? ' has-bguide' : '')}>{line.content}</span>
          </div>
        })}
      </div>
      {minimapEnabled && minimapSide === 'right' && <MinimapPreview characters={minimapCharacters} alwaysSlider={minimapSlider === 'always'} side="right" />}
      <div className="monaco-preview-overview" aria-hidden="true">
        {selectionHighlight && <>
          <span className="monaco-preview-tick is-top" />
          {!caseSensitive && <span className="monaco-preview-tick is-mid" />}
          <span className="monaco-preview-tick is-bot" />
        </>}
      </div>
    </div>
  </div>
}

function MinimapPreview({ characters, alwaysSlider, side }: { readonly characters: boolean; readonly alwaysSlider: boolean; readonly side: 'left' | 'right' }) {
  return <div className={`monaco-preview-minimap is-${side}` + (characters ? '' : ' is-blocks')} aria-hidden="true">
    <span className={'monaco-preview-slider' + (alwaysSlider ? ' is-always' : '')} />
    <span className="monaco-preview-mm-bar is-kw is-w1" />
    <span className="monaco-preview-mm-bar is-hl is-w2" />
    <span className="monaco-preview-mm-bar is-w3" />
    <span className="monaco-preview-mm-bar is-hl is-w2" />
    <span className="monaco-preview-mm-bar is-kw is-w1" />
    <span className="monaco-preview-mm-bar is-hl is-w3" />
  </div>
}
