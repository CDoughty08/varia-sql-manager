import type { CSSProperties, ReactNode } from 'react'
import type { ThemeState } from '../../../shared/theme/types'
import { typeScale } from '../../../shared/theme/metrics'
import { editorFontFamily } from '../fonts'
import { previewLineHeight, sqlSyntaxCssVars, type OptionsDraft } from './options-form'

interface Props {
  readonly draft: OptionsDraft
  readonly theme?: ThemeState['active']
  readonly platform: string
}

/**
 * Live Transact-SQL preview on Tools › Options › Text Editor › Monaco Advanced: responds immediately to draft
 * changes (selection highlight & case sensitivity, minimap, sticky scroll, line number style, cursor shape/width/
 * blinking, whitespace, indent & bracket guides, folding controls, vertical ruler, ligatures, line height, and
 * letter spacing).
 */
export default function MonacoAdvancedPreview({ draft, theme, platform }: Props) {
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
  const cursorWidth = Number(draft['textEditor.monaco.cursorWidth']) || 0
  const lineHeight = Number(draft['textEditor.monaco.lineHeight']) || 0
  const letterSpacing = Number(draft['textEditor.monaco.letterSpacing']) || 0
  const ligatures = draft['textEditor.monaco.fontLigatures'] === true
  const viewWhitespace = draft['textEditor.sql.viewWhiteSpace'] === true
  const renderWhitespace = viewWhitespace ? 'all' : String(draft['textEditor.monaco.renderWhitespace'] ?? 'none')
  const rawRulerColumn = Number(draft['textEditor.monaco.rulerColumn'])
  const rulerColumn = Number.isFinite(rawRulerColumn) && rawRulerColumn > 0 ? Math.min(240, Math.trunc(rawRulerColumn)) : 0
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
    ...sqlSyntaxCssVars(theme),
    '--sql-b1': theme.colors['editorBracketHighlight.foreground1'],
    '--sql-b2': theme.colors['editorBracketHighlight.foreground2']
  } as CSSProperties : undefined

  // The preview's text has the small size of styles.css, not the editor's: its lines keep the editor's ratio to it.
  const surfaceStyle: CSSProperties = {
    fontFamily: editorFontFamily,
    lineHeight: `${previewLineHeight(typeScale.sm.size, lineHeight, platform)}px`,
    ...letterSpacing !== 0 ? { letterSpacing: `${Math.min(10, Math.max(-2, letterSpacing))}px` } : {}
  }

  const caretStyle: CSSProperties | undefined = cursorStyle === 'line' && cursorWidth > 0
    ? { width: `${Math.min(8, Math.max(1, cursorWidth))}px`, marginRight: `-${Math.min(8, Math.max(1, cursorWidth))}px` }
    : undefined

  const sp = (kind: 'mid' | 'trail'): ReactNode => {
    if (renderWhitespace === 'all' || ((renderWhitespace === 'trailing' || renderWhitespace === 'boundary') && kind === 'trail')) {
      return <span className="monaco-preview-ws">·</span>
    }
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

  // Number lines 9–13 with currentLine 11 so Interval clearly shows current (11), every 10th (10), and final (13).
  const currentLine = 11
  const lastLine = 13
  const formatLineNumber = (n: number): string => {
    if (!showLineNumbers) return ''
    if (lineNumbersStyle === 'relative') return n === currentLine ? String(n) : String(Math.abs(n - currentLine))
    if (lineNumbersStyle === 'interval') return n === currentLine || n % 10 === 0 || n === lastLine ? String(n) : ''
    return String(n)
  }

  const nestedCall = (inner: ReactNode): ReactNode => bracketGuides === 'all'
    ? <span className="monaco-preview-bguide-nested">{inner}</span>
    : inner

  const headerLine = {
    n: 9,
    fold: '▾',
    content: <><span className="sql-kw">WITH</span>{sp('mid')}ActiveOrders{sp('mid')}<span className="sql-kw">AS</span>{sp('mid')}{br('(', 1)}</>
  }
  const bodyLines: readonly { readonly n: number; readonly fold?: string; readonly current?: boolean; readonly content: ReactNode }[] = [
    ...stickyScroll ? [] : [headerLine],
    {
      n: 10,
      content: <>{indent(false)}<span className="sql-kw">SELECT</span>{sp('mid')}{whl('o')}<span className="sql-delimiter">.</span><span className={'monaco-preview-sel' + (roundedSelection ? '' : ' is-sharp')}>CustomerId</span><span className="sql-delimiter">,</span>{sp('mid')}<span className="sql-fn">SUM</span>{nestedCall(<>{br('(', 2)}{whl('o')}<span className="sql-delimiter">.</span>TotalAmount{br(')', 2)}</>)}{sp('mid')}<span className="sql-kw">AS</span>{sp('mid')}Revenue</>
    },
    {
      n: 11,
      current: true,
      content: <>{indent(true)}<span className="sql-kw">FROM</span>{sp('mid')}dbo<span className="sql-delimiter">.</span>Orders{sp('mid')}<span className="sql-kw">AS</span>{sp('mid')}{whl('o')}<span className={`monaco-preview-caret is-${cursorStyle} is-blink-${cursorBlinking}`} style={caretStyle} aria-hidden="true" />{sp('mid')}<span className="sql-kw">WHERE</span>{sp('mid')}{whl('o')}<span className="sql-delimiter">.</span>Status{sp('mid')}<span className="sql-op">{ligatures ? '≠' : '<>'}</span>{sp('mid')}<span className="sql-str">{'\'Void\''}</span>{sp('mid')}<span className="sql-kw sql-op">AND</span>{sp('mid')}{whl('o')}<span className="sql-delimiter">.</span>TotalAmount{sp('mid')}<span className="sql-op">{ligatures ? '≥' : '>='}</span>{sp('mid')}<span className="sql-num">100</span>{sp('trail')}{sp('trail')}</>
    },
    {
      n: 12,
      content: <>{indent(false)}{renderWhitespace === 'selection'
        ? <span className={'monaco-preview-sel' + (roundedSelection ? '' : ' is-sharp')}><span className="sql-kw">GROUP</span><span className="monaco-preview-ws">·</span><span className="sql-kw">BY</span></span>
        : <><span className="sql-kw">GROUP</span>{sp('mid')}<span className="sql-kw">BY</span></>}{sp('mid')}{whl('o')}<span className="sql-delimiter">.</span>{shl('customerid', false)}{sp('mid')}<span className="sql-cm">--{sp('mid')}case-insensitive{sp('mid')}match</span></>
    },
    {
      n: 13,
      content: <>{br(')', 1)}{sp('mid')}<span className="sql-kw">SELECT</span>{sp('mid')}a<span className="sql-delimiter">.</span>{shl('CustomerId', true)}<span className="sql-delimiter">,</span>{sp('mid')}a<span className="sql-delimiter">.</span>Revenue{sp('mid')}<span className="sql-kw">FROM</span>{sp('mid')}ActiveOrders{sp('mid')}a{sp('mid')}<span className="sql-kw">ORDER</span>{sp('mid')}<span className="sql-kw">BY</span>{sp('mid')}a<span className="sql-delimiter">.</span>{shl('CUSTOMERID', false)}<span className="sql-delimiter">;</span></>
    }
  ]

  const metaParts = [
    selectionHighlight ? `Selection Highlight (${caseSensitive ? 'Match case' : matchMode === 'findOptions' ? 'Like Find' : 'Ignore case'})` : 'Selection Highlight Off',
    minimapEnabled ? 'Minimap' : undefined,
    stickyScroll ? 'Sticky Scroll' : undefined,
    lineNumbersStyle !== 'on' && showLineNumbers ? `Lines: ${lineNumbersStyle}` : undefined,
    rulerColumn > 0 ? `Ruler: ${rulerColumn}` : undefined
  ].filter(Boolean)

  const gutterPx = (showLineNumbers ? 32 : 0) + (showFold ? 14 : 0) + 6
  const rulerLeft = rulerColumn > 0 ? `calc(${gutterPx}px + ${rulerColumn}ch)` : undefined

  return <section id="monaco-advanced-preview" className="options-sql-preview monaco-preview" style={syntaxVars} aria-label="Monaco Advanced live preview">
    <div className="options-sql-preview-head">
      <span className="monaco-preview-status"><span className="monaco-preview-live-dot" aria-hidden="true" />Live Editor Preview · {metaParts.join(' · ')}</span>
      <span className="monaco-preview-lang">Transact-SQL</span>
    </div>
    <div className="monaco-preview-body">
      {minimapEnabled && minimapSide === 'left' && <MinimapPreview characters={minimapCharacters} alwaysSlider={minimapSlider === 'always'} side="left" />}
      <div className="monaco-preview-main">
        {stickyScroll && <div className="monaco-preview-sticky" style={surfaceStyle}>
          <div className="monaco-preview-line">
            {showLineNumbers && <span className="monaco-preview-ln">{formatLineNumber(headerLine.n)}</span>}
            {showFold && <span className={'monaco-preview-fold' + (foldingControls === 'mouseover' ? ' is-muted' : '')}>{headerLine.fold}</span>}
            <span className="monaco-preview-code">{headerLine.content}</span>
          </div>
        </div>}
        <div className="monaco-preview-surface" style={surfaceStyle}>
          {rulerLeft && <span className="monaco-preview-ruler" style={{ left: rulerLeft }} aria-hidden="true" />}
          {bodyLines.map(line => {
            const activeLine = line.current && (lineHighlightStyle === 'line' || lineHighlightStyle === 'all')
            const activeGutter = line.current && (lineHighlightStyle === 'gutter' || lineHighlightStyle === 'all')
            const showBracketGuide = bracketGuides !== 'off' && line.n >= 10 && line.n <= 12
            return <div key={line.n} className={'monaco-preview-line' + (line.current ? ' is-current' : '') + (activeLine ? ' has-line-hl' : '') + (activeGutter ? ' has-gutter-hl' : '')}>
              {showLineNumbers && <span className="monaco-preview-ln">{formatLineNumber(line.n)}</span>}
              {showFold && <span className={'monaco-preview-fold' + (foldingControls === 'mouseover' ? ' is-muted' : '')}>{line.fold ?? ''}</span>}
              <span className={'monaco-preview-code' + (showBracketGuide ? (bracketGuides === 'all' ? ' has-bguide is-all' : ' has-bguide') : '')}>{line.content}</span>
            </div>
          })}
        </div>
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
  </section>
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
