import type { SettingDef } from './types'

const page = 'textEditor.monacoAdvanced'

/** Text Editor › Monaco Advanced: fine-grained Monaco editor options applied live to every query editor. */
export const monacoAdvancedSettings = [
  // Highlights & Selection
  {
    key: 'textEditor.monaco.selectionHighlight', page, group: 'Highlights & Selection', label: 'Highlight matching selections', type: 'boolean', default: true,
    keywords: ['selection', 'highlight', 'occurrences', 'match', 'same text'],
    description: 'Highlights other occurrences of the currently selected text across the open file and marks their positions on the scrollbar overview ruler.'
  },
  {
    key: 'textEditor.monaco.selectedTextMatchMode', page, group: 'Highlights & Selection', label: 'Selection highlight & match mode', type: 'enum', presentation: 'radio', default: 'caseInsensitive',
    enabledBy: 'textEditor.monaco.selectionHighlight',
    values: [{ value: 'caseInsensitive', label: 'Case-insensitive' }, { value: 'caseSensitive', label: 'Case-sensitive' }, { value: 'findOptions', label: 'Follow Find' }],
    keywords: ['selection', 'highlight', 'case', 'insensitive', 'sensitive', 'match', 'sql'],
    description: 'Controls how matching selections and Add Selection To Next Find Match compare text. Case-insensitive is the default so SQL identifiers match regardless of casing.'
  },
  {
    key: 'textEditor.monaco.selectionHighlightMultiline', page, group: 'Highlights & Selection', label: 'Highlight multi-line selections', type: 'boolean', default: false,
    enabledBy: 'textEditor.monaco.selectionHighlight',
    keywords: ['selection', 'highlight', 'multiline', 'multi-line'],
    description: 'Also highlights matching occurrences when the current selection spans multiple lines.'
  },
  {
    key: 'textEditor.monaco.occurrencesHighlight', page, group: 'Highlights & Selection', label: 'Highlight symbol at cursor', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'singleFile', label: 'Single file' }],
    keywords: ['occurrences', 'word', 'highlight', 'symbol', 'caret', 'cursor'],
    description: 'Highlights other occurrences of the word at the caret even when nothing is selected.'
  },
  {
    key: 'textEditor.monaco.bracketPairColorization', page, group: 'Highlights & Selection', label: 'Colorize bracket pairs', type: 'boolean', default: true,
    keywords: ['brackets', 'parentheses', 'rainbow', 'color', 'pair'],
    description: 'Colors matching parentheses and square brackets by nesting depth using the active theme\'s bracket colors. Large values opened from results stay uncolored.'
  },
  {
    key: 'textEditor.monaco.matchBracketsMode', page, group: 'Highlights & Selection', label: 'Bracket matching trigger', type: 'enum', presentation: 'radio', default: 'always',
    values: [{ value: 'always', label: 'Always' }, { value: 'near', label: 'Near bracket' }],
    keywords: ['brackets', 'parentheses', 'delimiter', 'match'],
    description: 'When Automatic delimiter highlighting is on, highlights matching brackets anywhere inside them (Always) or only when the caret is beside a bracket (Near bracket).'
  },
  {
    key: 'textEditor.monaco.lineHighlightStyle', page, group: 'Highlights & Selection', label: 'Current line highlight scope', type: 'enum', presentation: 'radio', default: 'line',
    values: [{ value: 'line', label: 'Line' }, { value: 'gutter', label: 'Gutter' }, { value: 'all', label: 'Line + Gutter' }, { value: 'none', label: 'None' }],
    keywords: ['current line', 'highlight', 'gutter', 'active line'],
    description: 'Controls where the current-line highlight appears while Text Editor › General › Highlight current line is enabled.'
  },
  {
    key: 'textEditor.monaco.roundedSelection', page, group: 'Highlights & Selection', label: 'Rounded selection corners', type: 'boolean', default: true,
    keywords: ['selection', 'rounded', 'corners'],
    description: 'Draws text selections with softly rounded corners.'
  },

  // Cursor & Caret
  {
    key: 'textEditor.monaco.cursorStyle', page, group: 'Cursor & Caret', label: 'Cursor style', type: 'enum', default: 'line',
    values: [
      { value: 'line', label: 'Line' }, { value: 'line-thin', label: 'Line (thin)' },
      { value: 'block', label: 'Block' }, { value: 'block-outline', label: 'Block (outline)' },
      { value: 'underline', label: 'Underline' }, { value: 'underline-thin', label: 'Underline (thin)' }
    ],
    keywords: ['cursor', 'caret', 'block', 'underline', 'line'],
    description: 'Shape of the editor caret in Insert mode. Overtype mode continues to use a block caret.'
  },
  {
    key: 'textEditor.monaco.cursorBlinking', page, group: 'Cursor & Caret', label: 'Cursor blinking', type: 'enum', default: 'blink',
    values: [
      { value: 'blink', label: 'Blink' }, { value: 'smooth', label: 'Smooth' },
      { value: 'phase', label: 'Phase' }, { value: 'expand', label: 'Expand' }, { value: 'solid', label: 'Solid' }
    ],
    keywords: ['cursor', 'caret', 'blink', 'solid', 'animation'],
    description: 'Animation style of the editor caret.'
  },
  {
    key: 'textEditor.monaco.cursorSmoothCaretAnimation', page, group: 'Cursor & Caret', label: 'Smooth caret animation', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'explicit', label: 'Explicit' }, { value: 'on', label: 'On' }],
    keywords: ['cursor', 'caret', 'smooth', 'animation'],
    description: 'Animates the caret smoothly when moving between positions in the editor.'
  },
  {
    key: 'textEditor.monaco.cursorWidth', page, group: 'Cursor & Caret', label: 'Cursor line width', type: 'integer', min: 0, max: 8, default: 0, unit: 'px', hint: '0 = default',
    keywords: ['cursor', 'caret', 'width', 'thickness'],
    description: 'Width of the line caret in pixels when Cursor style is Line. Set to 0 to use Monaco\'s default width.'
  },
  {
    key: 'textEditor.monaco.cursorSurroundingLines', page, group: 'Cursor & Caret', label: 'Cursor surrounding lines', type: 'integer', min: 0, max: 20, default: 0, unit: 'lines',
    keywords: ['cursor', 'scrolloff', 'padding', 'margin', 'surrounding'],
    description: 'Minimum number of leading and trailing lines kept visible around the caret while scrolling.'
  },
  {
    key: 'textEditor.monaco.multiCursorPaste', page, group: 'Cursor & Caret', label: 'Multi-cursor paste mode', type: 'enum', presentation: 'radio', default: 'spread',
    values: [{ value: 'spread', label: 'Spread' }, { value: 'full', label: 'Full' }],
    keywords: ['multi-cursor', 'paste', 'clipboard', 'spread', 'full'],
    description: 'When pasting text whose line count matches the number of cursors, Spread inserts one line per cursor and Full pastes the entire clipboard at every cursor.'
  },

  // Display & Typography
  {
    key: 'textEditor.monaco.lineHeight', page, group: 'Display & Typography', label: 'Line height', type: 'integer', min: 0, max: 48, default: 0, unit: 'px', hint: '0 = automatic',
    keywords: ['line height', 'spacing', 'typography', 'leading'],
    description: 'Fixed line height in pixels for the query editor. Set to 0 to compute automatically from the editor font size.'
  },
  {
    key: 'textEditor.monaco.letterSpacing', page, group: 'Display & Typography', label: 'Letter spacing', type: 'integer', min: -2, max: 10, default: 0, unit: 'px',
    keywords: ['letter spacing', 'tracking', 'typography', 'font'],
    description: 'Extra horizontal spacing between characters in pixels.'
  },
  {
    key: 'textEditor.monaco.fontLigatures', page, group: 'Display & Typography', label: 'Enable font ligatures', type: 'boolean', default: false,
    keywords: ['ligatures', 'font', 'operators', 'cascadia'],
    description: 'Combines multi-character SQL operators such as <=, >=, <> and != into single glyphs when the editor font supports them.'
  },
  {
    key: 'textEditor.monaco.mouseWheelZoom', page, group: 'Display & Typography', label: 'Zoom font with wheel', type: 'boolean', default: true,
    keywords: ['zoom', 'wheel', 'scroll', 'font size'],
    description: 'Hold Ctrl (Command on macOS) and turn the scroll wheel to zoom the editor font size.'
  },
  {
    key: 'textEditor.monaco.renderWhitespace', page, group: 'Display & Typography', label: 'Render whitespace', type: 'enum', default: 'none',
    values: [
      { value: 'none', label: 'None (SSMS default)' }, { value: 'boundary', label: 'Boundary' },
      { value: 'selection', label: 'Selection' }, { value: 'trailing', label: 'Trailing' }, { value: 'all', label: 'All' }
    ],
    keywords: ['whitespace', 'spaces', 'tabs', 'dots', 'trailing'],
    description: 'Controls when spaces (dots) and tabs (arrows) are drawn. Edit › Advanced › View White Space overrides this to All while checked.'
  },
  {
    key: 'textEditor.monaco.renderControlCharacters', page, group: 'Display & Typography', label: 'Render control characters', type: 'boolean', default: false,
    keywords: ['control characters', 'invisible', 'non-printable'],
    description: 'Displays hidden non-printable control characters in query text.'
  },
  {
    key: 'textEditor.monaco.rulerColumn', page, group: 'Display & Typography', label: 'Vertical ruler column', type: 'integer', min: 0, max: 240, default: 0, unit: 'cols', hint: '0 = off',
    keywords: ['ruler', 'column', 'guide', '80', '120', 'margin'],
    description: 'Draws a vertical guide line at the given character column (for example 80 or 120). Set to 0 to hide.'
  },

  // Guides, Folding & Sticky Scroll
  {
    key: 'textEditor.monaco.indentGuides', page, group: 'Guides, Folding & Sticky Scroll', label: 'Show indentation guides', type: 'boolean', default: true,
    keywords: ['indent', 'guides', 'lines', 'vertical'],
    description: 'Draws subtle vertical lines at each indentation level.'
  },
  {
    key: 'textEditor.monaco.highlightActiveIndentGuide', page, group: 'Guides, Folding & Sticky Scroll', label: 'Highlight active indent guide', type: 'boolean', default: true,
    enabledBy: 'textEditor.monaco.indentGuides',
    keywords: ['indent', 'active', 'guide'],
    description: 'Emphasizes the indentation guide for the block holding the caret.'
  },
  {
    key: 'textEditor.monaco.bracketPairGuides', page, group: 'Guides, Folding & Sticky Scroll', label: 'Bracket pair guides', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'active', label: 'Active' }, { value: 'all', label: 'All' }],
    keywords: ['bracket', 'guides', 'parentheses', 'cte', 'subquery'],
    description: 'Draws guides connecting matching bracket pairs across indented blocks and subqueries.'
  },
  {
    key: 'textEditor.monaco.folding', page, group: 'Guides, Folding & Sticky Scroll', label: 'Enable code folding', type: 'boolean', default: true,
    keywords: ['folding', 'collapse', 'expand', 'regions', 'gutter'],
    description: 'Allows collapsing and expanding indented blocks and multi-line regions from the editor gutter.'
  },
  {
    key: 'textEditor.monaco.showFoldingControls', page, group: 'Guides, Folding & Sticky Scroll', label: 'Show folding controls', type: 'enum', presentation: 'radio', default: 'mouseover',
    enabledBy: 'textEditor.monaco.folding',
    values: [{ value: 'mouseover', label: 'On hover' }, { value: 'always', label: 'Always' }, { value: 'never', label: 'Never' }],
    keywords: ['folding', 'controls', 'chevrons', 'hover', 'gutter'],
    description: 'Controls when fold chevrons appear in the editor gutter.'
  },
  {
    key: 'textEditor.monaco.stickyScroll', page, group: 'Guides, Folding & Sticky Scroll', label: 'Enable sticky scroll', type: 'boolean', default: false,
    keywords: ['sticky', 'scroll', 'pin', 'header', 'scope', 'cte'],
    description: 'Pins enclosing indented blocks and scope headers at the top of the editor while scrolling long scripts.'
  },
  {
    key: 'textEditor.monaco.stickyScrollMaxLines', page, group: 'Guides, Folding & Sticky Scroll', label: 'Sticky scroll maximum lines', type: 'integer', min: 1, max: 10, default: 5, unit: 'lines',
    enabledBy: 'textEditor.monaco.stickyScroll',
    keywords: ['sticky', 'scroll', 'lines', 'max'],
    description: 'Maximum number of pinned scope header lines shown at the top of the editor.'
  },

  // Minimap & Scrolling
  {
    key: 'textEditor.monaco.minimapEnabled', page, group: 'Minimap & Scrolling', label: 'Show minimap', type: 'boolean', default: false,
    keywords: ['minimap', 'overview', 'scrollbar', 'map'],
    description: 'Shows a miniature overview of the script beside the vertical scrollbar.'
  },
  {
    key: 'textEditor.monaco.minimapSide', page, group: 'Minimap & Scrolling', label: 'Minimap side', type: 'enum', presentation: 'radio', default: 'right',
    enabledBy: 'textEditor.monaco.minimapEnabled',
    values: [{ value: 'right', label: 'Right' }, { value: 'left', label: 'Left' }],
    keywords: ['minimap', 'side', 'left', 'right'],
    description: 'Which side of the query editor displays the minimap.'
  },
  {
    key: 'textEditor.monaco.minimapRenderCharacters', page, group: 'Minimap & Scrolling', label: 'Render characters in minimap', type: 'boolean', default: true,
    enabledBy: 'textEditor.monaco.minimapEnabled',
    keywords: ['minimap', 'characters', 'blocks'],
    description: 'Draws tiny characters instead of solid color blocks in the minimap.'
  },
  {
    key: 'textEditor.monaco.minimapShowSlider', page, group: 'Minimap & Scrolling', label: 'Minimap viewport slider', type: 'enum', presentation: 'radio', default: 'mouseover',
    enabledBy: 'textEditor.monaco.minimapEnabled',
    values: [{ value: 'mouseover', label: 'On hover' }, { value: 'always', label: 'Always' }],
    keywords: ['minimap', 'slider', 'viewport'],
    description: 'Controls whether the minimap viewport slider shows only on hover or always.'
  },
  {
    key: 'textEditor.monaco.smoothScrolling', page, group: 'Minimap & Scrolling', label: 'Smooth scrolling', type: 'boolean', default: false,
    keywords: ['smooth', 'scroll', 'animation'],
    description: 'Animates scrolling smoothly instead of stepping line by line.'
  },
  {
    key: 'textEditor.monaco.scrollBeyondLastLine', page, group: 'Minimap & Scrolling', label: 'Scroll beyond last line', type: 'boolean', default: false,
    keywords: ['scroll', 'beyond', 'last line', 'bottom'],
    description: 'Allows scrolling past the final line of a script so the bottom lines can sit near the top of the viewport.'
  },
  {
    key: 'textEditor.monaco.fastScrollSensitivity', page, group: 'Minimap & Scrolling', label: 'Fast scroll multiplier', type: 'integer', min: 1, max: 10, default: 5, hint: 'Alt / Option + wheel',
    keywords: ['fast', 'scroll', 'speed', 'sensitivity', 'wheel'],
    description: 'Scrolling speed multiplier when holding Alt (Option on macOS) while turning the scroll wheel.'
  },

  // Line Numbers & Word Wrap
  {
    key: 'textEditor.monaco.lineNumbersStyle', page, group: 'Line Numbers & Word Wrap', label: 'Line number style', type: 'enum', presentation: 'radio', default: 'on',
    values: [{ value: 'on', label: 'Absolute' }, { value: 'relative', label: 'Relative' }, { value: 'interval', label: 'Interval' }],
    keywords: ['line numbers', 'relative', 'interval', 'gutter'],
    description: 'How line numbers are formatted when Line numbers is on (Text Editor › Transact-SQL › General). Relative shows distance from the current line; Interval numbers every tenth line.'
  },
  {
    key: 'textEditor.monaco.wordWrapMode', page, group: 'Line Numbers & Word Wrap', label: 'Word wrap mode', type: 'enum', default: 'on',
    values: [{ value: 'on', label: 'Viewport edge' }, { value: 'wordWrapColumn', label: 'At wrap column' }, { value: 'bounded', label: 'Bounded (min of both)' }],
    keywords: ['word wrap', 'wrap', 'column', 'viewport'],
    description: 'How long lines wrap when Word wrap is enabled (Text Editor › Transact-SQL › General, or Alt+Z on Windows and Linux).'
  },
  {
    key: 'textEditor.monaco.wordWrapColumn', page, group: 'Line Numbers & Word Wrap', label: 'Word wrap column', type: 'integer', min: 40, max: 240, default: 80, unit: 'chars',
    keywords: ['word wrap', 'column', 'width'],
    description: 'Column at which lines wrap when Word wrap mode is At wrap column or Bounded.'
  },
  {
    key: 'textEditor.monaco.wrappingIndent', page, group: 'Line Numbers & Word Wrap', label: 'Wrapped line indentation', type: 'enum', presentation: 'radio', default: 'same',
    values: [{ value: 'none', label: 'None' }, { value: 'same', label: 'Same' }, { value: 'indent', label: 'Indent' }, { value: 'deepIndent', label: 'Deep' }],
    keywords: ['word wrap', 'indent', 'wrapping'],
    description: 'Indentation applied to soft-wrapped continuation lines.'
  },

  // Editing, Auto-Closing & Find
  {
    key: 'textEditor.monaco.autoClosingBrackets', page, group: 'Editing, Auto-Closing & Find', label: 'Auto-closing brackets', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'always', label: 'Always' },
      { value: 'beforeWhitespace', label: 'Before whitespace' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto close', 'brackets', 'parentheses', 'typing'],
    description: 'Controls whether typing an opening bracket automatically inserts its matching closing bracket.'
  },
  {
    key: 'textEditor.monaco.autoClosingQuotes', page, group: 'Editing, Auto-Closing & Find', label: 'Auto-closing quotes', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'always', label: 'Always' },
      { value: 'beforeWhitespace', label: 'Before whitespace' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto close', 'quotes', 'strings', 'typing'],
    description: 'Controls whether typing an opening quote automatically inserts its matching closing quote.'
  },
  {
    key: 'textEditor.monaco.autoSurround', page, group: 'Editing, Auto-Closing & Find', label: 'Auto-surround selection', type: 'enum', default: 'languageDefined',
    values: [
      { value: 'languageDefined', label: 'Language defined' }, { value: 'quotes', label: 'Quotes only' },
      { value: 'brackets', label: 'Brackets only' }, { value: 'never', label: 'Never' }
    ],
    keywords: ['auto surround', 'wrap', 'selection', 'quotes', 'brackets'],
    description: 'Controls whether typing a quote or bracket while text is selected wraps the selection instead of replacing it.'
  },
  {
    key: 'textEditor.monaco.autoIndent', page, group: 'Editing, Auto-Closing & Find', label: 'Auto-indent', type: 'enum', default: 'advanced',
    values: [
      { value: 'none', label: 'None' }, { value: 'keep', label: 'Keep' },
      { value: 'brackets', label: 'Brackets' }, { value: 'advanced', label: 'Advanced' }, { value: 'full', label: 'Full' }
    ],
    keywords: ['auto indent', 'indentation', 'paste', 'enter'],
    description: 'Controls how Monaco adjusts indentation automatically as you type, paste, or move lines.'
  },
  {
    key: 'textEditor.monaco.emptySelectionClipboard', page, group: 'Editing, Auto-Closing & Find', label: 'Copy/cut current line when nothing is selected', type: 'boolean', default: true,
    keywords: ['clipboard', 'copy', 'cut', 'empty', 'line'],
    description: 'Pressing Ctrl+C or Ctrl+X (Command+C or Command+X on macOS) with nothing selected copies or cuts the entire current line.'
  },
  {
    key: 'textEditor.monaco.acceptSuggestionOnEnter', page, group: 'Editing, Auto-Closing & Find', label: 'Accept IntelliSense suggestion on Enter', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'smart', label: 'Smart' }, { value: 'on', label: 'On' }],
    keywords: ['intellisense', 'suggest', 'completion', 'enter', 'accept'],
    description: 'Whether pressing Enter accepts the highlighted IntelliSense suggestion (Tab always accepts). Off by default so Enter inserts newlines cleanly in SQL.'
  },
  {
    key: 'textEditor.monaco.wordBasedSuggestions', page, group: 'Editing, Auto-Closing & Find', label: 'Document word suggestions', type: 'enum', presentation: 'radio', default: 'off',
    values: [{ value: 'off', label: 'Off' }, { value: 'currentDocument', label: 'Current query' }, { value: 'matchingDocuments', label: 'Open queries' }],
    keywords: ['suggestions', 'words', 'autocomplete', 'intellisense'],
    description: 'Suggests plain words from your script alongside SQL IntelliSense. Off by default to keep SQL completions focused.'
  },
  {
    key: 'textEditor.monaco.findLoop', page, group: 'Editing, Auto-Closing & Find', label: 'Wrap Find around document ends', type: 'boolean', default: true,
    keywords: ['find', 'search', 'loop', 'wrap'],
    description: 'Wraps Find Next and Find Previous automatically when reaching the start or end of the file.'
  },
  {
    key: 'textEditor.monaco.autoFindInSelection', page, group: 'Editing, Auto-Closing & Find', label: 'Auto-scope Find to selection', type: 'enum', presentation: 'radio', default: 'multiline',
    values: [{ value: 'never', label: 'Never' }, { value: 'multiline', label: 'Multi-line' }, { value: 'always', label: 'Always' }],
    keywords: ['find', 'selection', 'multiline', 'search'],
    description: 'Automatically turns on Find in Selection when opening Find while text is selected.'
  }
] as const satisfies readonly SettingDef[]
