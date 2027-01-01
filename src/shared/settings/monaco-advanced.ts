import type { SettingDef } from './types'

const base = { page: 'textEditor.monacoAdvanced' } as const

/** Text Editor › Monaco Advanced: fine-grained Monaco editor options applied live to every query editor. */
export const monacoAdvancedSettings = [
  // Highlights & Selection
  {
    ...base, key: 'textEditor.monaco.selectionHighlight', group: 'Highlights & selection', label: 'Highlight matching selections', type: 'boolean', default: true,
    keywords: ['selection', 'highlight', 'occurrences', 'match', 'same text'],
    description: 'Highlights other occurrences of the currently selected text across the open file and marks their positions on the scrollbar overview ruler.'
  },
  {
    ...base, key: 'textEditor.monaco.selectedTextMatchMode', group: 'Highlights & selection', label: 'Selection Highlight & Match Mode', type: 'enum', presentation: 'radio', default: 'caseInsensitive',
    values: [{ value: 'caseInsensitive', label: 'Ignore case' }, { value: 'caseSensitive', label: 'Match case' }, { value: 'findOptions', label: 'Like Find' }],
    keywords: ['selection', 'highlight', 'case', 'insensitive', 'sensitive', 'match', 'sql'],
    description: 'Controls how matching selections and Add Selection To Next Find Match compare text. Ignore case is the default so SQL identifiers match regardless of casing. Like Find follows Match Case and Match Whole Word in the Find box.'
  },
  {
    ...base, key: 'textEditor.monaco.selectionHighlightMultiline', group: 'Highlights & selection', label: 'Highlight multi-line selections', type: 'boolean', default: false,
    enabledBy: 'textEditor.monaco.selectionHighlight',
    keywords: ['selection', 'highlight', 'multiline', 'multi-line'],
    description: 'Also highlights matching occurrences when the current selection spans multiple lines.'
  },
  {
    ...base, key: 'textEditor.monaco.occurrencesHighlight', group: 'Highlights & selection', label: 'Highlight Symbol at Cursor', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'singleFile', label: 'Single file' }],
    keywords: ['occurrences', 'word', 'highlight', 'symbol', 'caret', 'cursor'],
    description: 'Highlights other occurrences of the word at the caret even when nothing is selected.'
  },
  {
    ...base, key: 'textEditor.monaco.bracketPairColorization', group: 'Highlights & selection', label: 'Colorize bracket pairs', type: 'boolean', default: true,
    keywords: ['brackets', 'parentheses', 'rainbow', 'color', 'pair'],
    description: 'Colors matching parentheses and square brackets by nesting depth using the active theme\'s bracket colors. Large values opened from results stay uncolored.'
  },
  {
    ...base, key: 'textEditor.monaco.matchBracketsMode', group: 'Highlights & selection', label: 'Bracket Matching Trigger', type: 'enum', presentation: 'radio', default: 'always',
    values: [{ value: 'always', label: 'Always' }, { value: 'near', label: 'Near bracket' }],
    keywords: ['brackets', 'parentheses', 'delimiter', 'match'],
    description: 'When Text Editor › General › Automatic delimiter highlighting is on, highlights matching brackets anywhere inside them (Always) or only when the caret is beside a bracket (Near bracket).'
  },
  {
    ...base, key: 'textEditor.monaco.lineHighlightStyle', group: 'Highlights & selection', label: 'Current Line Highlight Scope', type: 'enum', presentation: 'radio', default: 'line',
    values: [{ value: 'line', label: 'Line' }, { value: 'gutter', label: 'Gutter' }, { value: 'all', label: 'Both' }, { value: 'none', label: 'None' }],
    keywords: ['current line', 'highlight', 'gutter', 'active line'],
    description: 'Controls where the current-line highlight appears while Text Editor › General › Highlight current line is enabled.'
  },
  {
    ...base, key: 'textEditor.monaco.roundedSelection', group: 'Highlights & selection', label: 'Rounded selection corners', type: 'boolean', default: true,
    keywords: ['selection', 'rounded', 'corners'],
    description: 'Draws text selections with softly rounded corners.'
  },

  // Cursor & Caret
  {
    ...base, key: 'textEditor.monaco.cursorStyle', group: 'Cursor & caret', label: 'Cursor Style', type: 'enum', default: 'line',
    values: [
      { value: 'line', label: 'Line' }, { value: 'line-thin', label: 'Line (thin)' },
      { value: 'block', label: 'Block' }, { value: 'block-outline', label: 'Block (outline)' },
      { value: 'underline', label: 'Underline' }, { value: 'underline-thin', label: 'Underline (thin)' }
    ],
    keywords: ['cursor', 'caret', 'block', 'underline', 'line'],
    description: 'Shape of the editor caret in Insert mode. Overtype mode continues to use a block caret.'
  },
  {
    ...base, key: 'textEditor.monaco.cursorBlinking', group: 'Cursor & caret', label: 'Cursor Blinking', type: 'enum', default: 'blink',
    values: [
      { value: 'blink', label: 'Blink' }, { value: 'smooth', label: 'Smooth' },
      { value: 'phase', label: 'Phase' }, { value: 'expand', label: 'Expand' }, { value: 'solid', label: 'Solid' }
    ],
    keywords: ['cursor', 'caret', 'blink', 'solid', 'animation'],
    description: 'Animation style of the editor caret.'
  },
  {
    ...base, key: 'textEditor.monaco.cursorSmoothCaretAnimation', group: 'Cursor & caret', label: 'Smooth Caret Animation', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'explicit', label: 'Explicit' }, { value: 'on', label: 'On' }],
    keywords: ['cursor', 'caret', 'smooth', 'animation'],
    description: 'Animates the caret smoothly when moving between positions in the editor.'
  },
  {
    ...base, key: 'textEditor.monaco.cursorWidth', group: 'Cursor & caret', label: 'Cursor Line Width', type: 'integer', min: 0, max: 8, default: 0, unit: 'px', hint: '0 = default',
    keywords: ['cursor', 'caret', 'width', 'thickness'],
    description: 'Width of the line caret in pixels when Cursor Style is Line. Set to 0 to use Monaco\'s default width.'
  },
  {
    ...base, key: 'textEditor.monaco.cursorSurroundingLines', group: 'Cursor & caret', label: 'Cursor Surrounding Lines', type: 'integer', min: 0, max: 20, default: 0, unit: 'lines',
    keywords: ['cursor', 'scrolloff', 'padding', 'margin', 'surrounding'],
    description: 'Minimum number of leading and trailing lines kept visible around the caret while scrolling.'
  },
  {
    ...base, key: 'textEditor.monaco.multiCursorPaste', group: 'Cursor & caret', label: 'Multi-Cursor Paste Mode', type: 'enum', presentation: 'radio', default: 'spread',
    values: [{ value: 'spread', label: 'Spread' }, { value: 'full', label: 'Full' }],
    keywords: ['multi-cursor', 'paste', 'clipboard', 'spread', 'full'],
    description: 'When pasting text whose line count matches the number of cursors, Spread inserts one line per cursor and Full pastes the entire clipboard at every cursor.'
  },

  // Display & Typography
  {
    ...base, key: 'textEditor.monaco.lineHeight', group: 'Display & typography', label: 'Line Height', type: 'integer', min: 0, max: 48, default: 0, unit: 'px', hint: '0 = auto (8–48 px)',
    keywords: ['line height', 'spacing', 'typography', 'leading'],
    description: 'Fixed line height in pixels for the query editor (8–48 px; positive values below 8 clamp to 8 px). Set to 0 to compute automatically from the editor font size.'
  },
  {
    ...base, key: 'textEditor.monaco.letterSpacing', group: 'Display & typography', label: 'Letter Spacing', type: 'integer', min: -2, max: 10, default: 0, unit: 'px',
    keywords: ['letter spacing', 'tracking', 'typography', 'font'],
    description: 'Extra horizontal spacing between characters in pixels.'
  },
  {
    ...base, key: 'textEditor.monaco.fontLigatures', group: 'Display & typography', label: 'Enable font ligatures', type: 'boolean', default: false,
    keywords: ['ligatures', 'font', 'operators', 'cascadia'],
    description: 'Shows SQL operators such as >= and <> as single symbols in queries and both Options previews when the font supports them. The SQL text stays the same.'
  },
  {
    ...base, key: 'textEditor.monaco.mouseWheelZoom', group: 'Display & typography', label: 'Zoom font with wheel', type: 'boolean', default: true,
    keywords: ['zoom', 'wheel', 'scroll', 'font size'],
    description: 'Hold Ctrl (Command on macOS) and turn the scroll wheel to zoom the editor font size.'
  },
  {
    ...base, key: 'textEditor.monaco.renderWhitespace', group: 'Display & typography', label: 'Render Whitespace', type: 'enum', default: 'none',
    values: [
      { value: 'none', label: 'None' }, { value: 'boundary', label: 'Boundary' },
      { value: 'selection', label: 'Selection' }, { value: 'trailing', label: 'Trailing' }, { value: 'all', label: 'All' }
    ],
    keywords: ['whitespace', 'spaces', 'tabs', 'dots', 'trailing'],
    description: 'Controls when spaces (dots) and tabs (arrows) are drawn. Edit › Advanced › View White Space overrides this to All while checked.'
  },
  {
    ...base, key: 'textEditor.monaco.renderControlCharacters', group: 'Display & typography', label: 'Render control characters', type: 'boolean', default: false,
    keywords: ['control characters', 'invisible', 'non-printable'],
    description: 'Displays hidden non-printable control characters in query text.'
  },
  {
    ...base, key: 'textEditor.monaco.rulerColumn', group: 'Display & typography', label: 'Vertical Ruler Column', type: 'integer', min: 0, max: 240, default: 0, unit: 'cols', hint: '0 = off',
    keywords: ['ruler', 'column', 'guide', '80', '120', 'margin'],
    description: 'Draws a vertical guide line at the given character column (for example 80 or 120). Set to 0 to hide.'
  },

  // Guides, Folding & Sticky Scroll
  {
    ...base, key: 'textEditor.monaco.indentGuides', group: 'Guides, folding & sticky scroll', label: 'Show indentation guides', type: 'boolean', default: true,
    keywords: ['indent', 'guides', 'lines', 'vertical'],
    description: 'Draws subtle vertical lines at each indentation level.'
  },
  {
    ...base, key: 'textEditor.monaco.highlightActiveIndentGuide', group: 'Guides, folding & sticky scroll', label: 'Highlight active indent guide', type: 'boolean', default: true,
    enabledBy: 'textEditor.monaco.indentGuides',
    keywords: ['indent', 'active', 'guide'],
    description: 'Emphasizes the indentation guide for the block holding the caret.'
  },
  {
    ...base, key: 'textEditor.monaco.bracketPairGuides', group: 'Guides, folding & sticky scroll', label: 'Bracket Pair Guides', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'active', label: 'Active' }, { value: 'all', label: 'All' }],
    keywords: ['bracket', 'guides', 'parentheses', 'cte', 'subquery'],
    description: 'Draws guides connecting matching bracket pairs across indented blocks and subqueries.'
  },
  {
    ...base, key: 'textEditor.monaco.folding', group: 'Guides, folding & sticky scroll', label: 'Enable code folding', type: 'boolean', default: true,
    keywords: ['folding', 'collapse', 'expand', 'regions', 'gutter'],
    description: 'Allows collapsing and expanding indented blocks and multi-line regions from the editor gutter.'
  },
  {
    ...base, key: 'textEditor.monaco.showFoldingControls', group: 'Guides, folding & sticky scroll', label: 'Show Folding Controls', type: 'enum', presentation: 'radio', default: 'mouseover',
    enabledBy: 'textEditor.monaco.folding',
    values: [{ value: 'mouseover', label: 'On hover' }, { value: 'always', label: 'Always' }, { value: 'never', label: 'Never' }],
    keywords: ['folding', 'controls', 'chevrons', 'hover', 'gutter'],
    description: 'Controls when fold chevrons appear in the editor gutter.'
  },
  {
    ...base, key: 'textEditor.monaco.stickyScroll', group: 'Guides, folding & sticky scroll', label: 'Enable sticky scroll', type: 'boolean', default: false,
    keywords: ['sticky', 'scroll', 'pin', 'header', 'scope', 'cte'],
    description: 'Pins enclosing indented blocks and scope headers at the top of the editor while scrolling long scripts.'
  },
  {
    ...base, key: 'textEditor.monaco.stickyScrollMaxLines', group: 'Guides, folding & sticky scroll', label: 'Sticky Scroll Maximum Lines', type: 'integer', min: 1, max: 10, default: 5, unit: 'lines',
    enabledBy: 'textEditor.monaco.stickyScroll',
    keywords: ['sticky', 'scroll', 'lines', 'max'],
    description: 'Maximum number of pinned scope header lines shown at the top of the editor.'
  },

  // Minimap & Scrolling
  {
    ...base, key: 'textEditor.monaco.minimapEnabled', group: 'Minimap & scrolling', label: 'Show minimap', type: 'boolean', default: false,
    keywords: ['minimap', 'overview', 'scrollbar', 'map'],
    description: 'Shows a miniature overview of the script beside the vertical scrollbar.'
  },
  {
    ...base, key: 'textEditor.monaco.minimapSide', group: 'Minimap & scrolling', label: 'Minimap Side', type: 'enum', presentation: 'radio', default: 'right',
    enabledBy: 'textEditor.monaco.minimapEnabled',
    values: [{ value: 'right', label: 'Right' }, { value: 'left', label: 'Left' }],
    keywords: ['minimap', 'side', 'left', 'right'],
    description: 'Which side of the query editor displays the minimap.'
  },
  {
    ...base, key: 'textEditor.monaco.minimapRenderCharacters', group: 'Minimap & scrolling', label: 'Render characters in minimap', type: 'boolean', default: true,
    enabledBy: 'textEditor.monaco.minimapEnabled',
    keywords: ['minimap', 'characters', 'blocks'],
    description: 'Draws tiny characters instead of solid color blocks in the minimap.'
  },
  {
    ...base, key: 'textEditor.monaco.minimapShowSlider', group: 'Minimap & scrolling', label: 'Minimap Viewport Slider', type: 'enum', presentation: 'radio', default: 'mouseover',
    enabledBy: 'textEditor.monaco.minimapEnabled',
    values: [{ value: 'mouseover', label: 'On hover' }, { value: 'always', label: 'Always' }],
    keywords: ['minimap', 'slider', 'viewport'],
    description: 'Controls whether the minimap viewport slider shows only on hover or always.'
  },
  {
    ...base, key: 'textEditor.monaco.smoothScrolling', group: 'Minimap & scrolling', label: 'Smooth scrolling', type: 'boolean', default: false,
    keywords: ['smooth', 'scroll', 'animation'],
    description: 'Animates scrolling smoothly instead of stepping line by line.'
  },
  {
    ...base, key: 'textEditor.monaco.scrollBeyondLastLine', group: 'Minimap & scrolling', label: 'Scroll beyond last line', type: 'boolean', default: false,
    keywords: ['scroll', 'beyond', 'last line', 'bottom'],
    description: 'Allows scrolling past the final line of a script so the bottom lines can sit near the top of the viewport.'
  },
  {
    ...base, key: 'textEditor.monaco.fastScrollSensitivity', group: 'Minimap & scrolling', label: 'Fast Scroll Multiplier', type: 'integer', min: 1, max: 10, default: 5, hint: 'Alt / Option + wheel',
    keywords: ['fast', 'scroll', 'speed', 'sensitivity', 'wheel'],
    description: 'Scrolling speed multiplier when holding Alt (Option on macOS) while turning the scroll wheel.'
  },

  // Line Numbers & Word Wrap
  {
    ...base, key: 'textEditor.monaco.lineNumbersStyle', group: 'Line numbers & word wrap', label: 'Line Number Style', type: 'enum', presentation: 'radio', default: 'on',
    values: [{ value: 'on', label: 'Absolute' }, { value: 'relative', label: 'Relative' }, { value: 'interval', label: 'Interval' }],
    keywords: ['line numbers', 'relative', 'interval', 'gutter'],
    description: 'How line numbers are formatted when Line numbers is on (Text Editor › Transact-SQL › General). Relative shows distance from the current line; Interval numbers every tenth line.'
  },
  {
    ...base, key: 'textEditor.monaco.wordWrapMode', group: 'Line numbers & word wrap', label: 'Word Wrap Mode', type: 'enum', default: 'on',
    values: [{ value: 'on', label: 'Viewport edge' }, { value: 'wordWrapColumn', label: 'At wrap column' }, { value: 'bounded', label: 'Bounded (min of both)' }],
    keywords: ['word wrap', 'wrap', 'column', 'viewport'],
    description: 'How long lines wrap when Word wrap is enabled (Text Editor › Transact-SQL › General, or Alt+Z on Windows and Linux).'
  },
  {
    ...base, key: 'textEditor.monaco.wordWrapColumn', group: 'Line numbers & word wrap', label: 'Word Wrap Column', type: 'integer', min: 40, max: 240, default: 80, unit: 'chars',
    enabledBy: { key: 'textEditor.monaco.wordWrapMode', values: ['wordWrapColumn', 'bounded'] },
    keywords: ['word wrap', 'column', 'width'],
    description: 'Column at which lines wrap when Word wrap mode is At wrap column or Bounded.'
  },
  {
    ...base, key: 'textEditor.monaco.wrappingIndent', group: 'Line numbers & word wrap', label: 'Wrapped Line Indentation', type: 'enum', presentation: 'radio', default: 'same',
    values: [{ value: 'none', label: 'None' }, { value: 'same', label: 'Same' }, { value: 'indent', label: 'Indent' }, { value: 'deepIndent', label: 'Deep' }],
    keywords: ['word wrap', 'indent', 'wrapping'],
    description: 'Indentation applied to soft-wrapped continuation lines.'
  },

  // Editing, Auto-Closing & Find
  {
    ...base, key: 'textEditor.monaco.autoClosingBrackets', group: 'Editing, auto-closing & Find', label: 'Auto-Closing Brackets', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'always', label: 'Always' },
      { value: 'beforeWhitespace', label: 'Before whitespace' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto close', 'brackets', 'parentheses', 'typing'],
    description: 'Controls whether typing an opening bracket automatically inserts its matching closing bracket.'
  },
  {
    ...base, key: 'textEditor.monaco.autoClosingQuotes', group: 'Editing, auto-closing & Find', label: 'Auto-Closing Quotes', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'always', label: 'Always' },
      { value: 'beforeWhitespace', label: 'Before whitespace' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto close', 'quotes', 'strings', 'typing'],
    description: 'Controls whether typing an opening quote automatically inserts its matching closing quote.'
  },
  {
    ...base, key: 'textEditor.monaco.autoSurround', group: 'Editing, auto-closing & Find', label: 'Auto-Surround Selection', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'quotes', label: 'Quotes only' },
      { value: 'brackets', label: 'Brackets only' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto surround', 'wrap', 'selection', 'quotes', 'brackets'],
    description: 'Controls whether typing a quote or bracket while text is selected wraps the selection instead of replacing it.'
  },
  {
    ...base, key: 'textEditor.monaco.autoIndent', group: 'Editing, auto-closing & Find', label: 'Auto-indent', type: 'enum', default: 'advanced',
    values: [
      { value: 'none', label: 'None' }, { value: 'keep', label: 'Keep' },
      { value: 'brackets', label: 'Brackets' }, { value: 'advanced', label: 'Advanced' }, { value: 'full', label: 'Full' }
    ],
    keywords: ['auto indent', 'indentation', 'paste', 'enter'],
    description: 'Controls indentation as you type, paste, or move lines. Choose None to start a new line at column 1, even in a query that is already open.'
  },
  {
    ...base, key: 'textEditor.monaco.emptySelectionClipboard', group: 'Editing, auto-closing & Find', label: 'Copy/cut current line when nothing is selected', type: 'boolean', default: true,
    keywords: ['clipboard', 'copy', 'cut', 'empty', 'line'],
    description: 'Pressing Ctrl+C or Ctrl+X (Command+C or Command+X on macOS) with nothing selected copies or cuts the entire current line.'
  },
  {
    ...base, key: 'textEditor.monaco.acceptSuggestionOnEnter', group: 'Editing, auto-closing & Find', label: 'Accept IntelliSense Suggestion on Enter', type: 'enum', presentation: 'radio', default: 'smart',
    values: [{ value: 'off', label: 'Off' }, { value: 'smart', label: 'Smart' }, { value: 'on', label: 'On' }],
    keywords: ['intellisense', 'suggest', 'completion', 'enter', 'accept'],
    description: 'Whether pressing Enter accepts the highlighted IntelliSense suggestion (Tab always accepts). Smart accepts it unless the list opened as you typed and accepting would only keep what you typed: the suggestion is your word with different case or brackets, or your word may be a new name (such as the o in FROM dbo.Orders o) and you have not moved through the list. Enter then starts a new line. A list you open yourself (Trigger Suggest) always accepts. On always accepts; Off leaves Enter for new lines.'
  },
  {
    ...base, key: 'textEditor.monaco.wordBasedSuggestions', group: 'Editing, auto-closing & Find', label: 'Document Word Suggestions', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'currentDocument', label: 'Current query' }, { value: 'matchingDocuments', label: 'Open queries' }],
    keywords: ['suggestions', 'words', 'autocomplete', 'intellisense'],
    description: 'Suggests plain words from your script alongside SQL IntelliSense. Off by default to keep SQL completions focused.'
  },
  {
    ...base, key: 'textEditor.monaco.findLoop', group: 'Editing, auto-closing & Find', label: 'Wrap Find around document ends', type: 'boolean', default: true,
    keywords: ['find', 'search', 'loop', 'wrap'],
    description: 'Wraps Find Next and Find Previous automatically when reaching the start or end of the file.'
  },
  {
    ...base, key: 'textEditor.monaco.autoFindInSelection', group: 'Editing, auto-closing & Find', label: 'Auto-Scope Find to Selection', type: 'enum', presentation: 'radio', default: 'multiline',
    values: [{ value: 'never', label: 'Never' }, { value: 'multiline', label: 'Multi-line' }, { value: 'always', label: 'Always' }],
    keywords: ['find', 'selection', 'multiline', 'search'],
    description: 'Automatically turns on Find in Selection when opening Find while text is selected.'
  }
] as const satisfies readonly SettingDef[]
