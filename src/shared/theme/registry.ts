/** Where a key is applied: workbench CSS, Monaco, the native window (main process), or renderer code. */
export type ColorConsumer = 'css' | 'monaco' | 'native' | 'script'
/** `$slot`, `$slot/pct` or `@key` (never a literal); a `{dark, light}` pair when the types differ. */
export type ColorDefault = string | { readonly dark: string; readonly light: string }
export interface ColorKeyInfo {
  readonly default: ColorDefault
  readonly description: string
  /** `vscode` keys mean the same as the VS Code key of that name. */
  readonly origin: 'vscode' | 'varia'
  readonly group: string
  readonly consumers: readonly ColorConsumer[]
  /** Defined, resolved and contrast-checked now; applied by the named feature later. */
  readonly reserved?: string
  /** Composited to opaque #rrggbb over this key, or over black (Dark) / white (Light) when `base`. */
  readonly opaqueOver?: string
}

type Entry = readonly [origin: 'V' | 'X', fallback: ColorDefault, description: string, consumers: string, extra?: { reserved?: string; opaqueOver?: string }]
const pair = (dark: string, light: string) => ({ dark, light })
const searchable = 'the command palette and the Object Explorer tree'

const groups = {
  'Query hints': {
    'editorHint.outputType': ['X', '$hintOutputType', 'Output type label in a query editor.', 'script'],
    'editorHint.nullability': ['X', '$hintNullability', 'Nullability label in a query editor.', 'script'],
    'editorHint.insertTarget': ['X', '$hintInsertTarget', 'INSERT destination label in a query editor.', 'script'],
    'editorHint.implicitConversion': ['X', '$hintImplicitConversion', 'Implicit conversion label in a query editor.', 'script'],
    'editorHint.narrowing': ['X', '$hintNarrowing', 'Narrowing risk label in a query editor.', 'script'],
    'editorHint.lineage': ['X', '$hintLineage', 'Column source label in a query editor.', 'script'],
    'editorHint.ordinal': ['X', '$hintOrdinal', 'Ordinal column references label in a query editor.', 'script'],
    'editorHint.argument': ['X', '$hintArgument', 'Positional argument names label in a query editor.', 'script'],
    'editorHint.starCount': ['X', '$hintStarCount', 'Wildcard column count label in a query editor.', 'script'],
    'editorHint.starPreview': ['X', '$hintStarPreview', 'Wildcard column list label in a query editor.', 'script'],
    'editorHint.starAction': ['X', '$hintStarAction', 'Expand wildcard label in a query editor.', 'script'],
    'editorHint.relationship': ['X', '$hintRelationship', 'Join relationship label in a query editor.', 'script'],
    'editorHint.partialKey': ['X', '$hintPartialKey', 'Partial composite key label in a query editor.', 'script'],
    'editorHint.setMapping': ['X', '$hintSetMapping', 'Set operation mapping label in a query editor.', 'script'],
    'editorHint.run': ['X', '$hintRun', 'Run statement label in a query editor.', 'script'],
    'editorHint.describeSchema': ['X', '$hintDescribeSchema', 'Describe output schema label in a query editor.', 'script'],
    'editorHint.lastRun': ['X', '$hintLastRun', 'Last run label in a query editor.', 'script'],
    'editorHint.duration': ['X', '$hintDuration', 'Execution duration label in a query editor.', 'script'],
    'editorHint.rowCount': ['X', '$hintRowCount', 'Row count label in a query editor.', 'script'],
    'editorHint.viewResults': ['X', '$hintViewResults', 'View results label in a query editor.', 'script'],
    'editorHint.viewHistory': ['X', '$hintViewHistory', 'View query history label in a query editor.', 'script'],
    'editorHint.viewPlan': ['X', '$hintViewPlan', 'View execution plan label in a query editor.', 'script'],
    'editorHint.viewJob': ['X', '$hintViewJob', 'View BigQuery job label in a query editor.', 'script'],
    'editorHint.cteColumns': ['X', '$hintCteColumns', 'CTE column count label in a query editor.', 'script'],
    'editorHint.cteReferences': ['X', '$hintCteReferences', 'CTE references label in a query editor.', 'script'],
    'editorHint.cteSchema': ['X', '$hintCteSchema', 'CTE schema label in a query editor.', 'script'],
    'editorHint.ctePreview': ['X', '$hintCtePreview', 'Preview CTE data label in a query editor.', 'script'],
    'editorHint.tempColumns': ['X', '$hintTempColumns', 'Temporary table column count label in a query editor.', 'script'],
    'editorHint.tempReads': ['X', '$hintTempReads', 'Temporary table reads label in a query editor.', 'script'],
    'editorHint.tempWrites': ['X', '$hintTempWrites', 'Temporary table writes label in a query editor.', 'script'],
    'editorHint.tempSchema': ['X', '$hintTempSchema', 'Temporary table schema label in a query editor.', 'script'],
    'editorHint.objectKind': ['X', '$hintObjectKind', 'Object kind label in a query editor.', 'script'],
    'editorHint.objectColumns': ['X', '$hintObjectColumns', 'Object column count label in a query editor.', 'script'],
    'editorHint.objectIndexes': ['X', '$hintObjectIndexes', 'Object index count label in a query editor.', 'script'],
    'editorHint.objectPeek': ['X', '$hintObjectPeek', 'Peek at object label in a query editor.', 'script'],
    'editorHint.scanBytes': ['X', '$hintScanBytes', 'Estimated bytes scanned label in a query editor.', 'script'],
    'editorHint.scanCost': ['X', '$hintScanCost', 'Estimated scan cost label in a query editor.', 'script'],
    'editorHint.estimateDetails': ['X', '$hintEstimateDetails', 'Estimate details label in a query editor.', 'script']
  },
  'Base': {
    'foreground': ['V', '$text', 'Default text color of the workbench.', 'css'],
    'descriptionForeground': ['V', '$textMuted', 'Secondary text: hints, captions, and explanations.', 'css'],
    'disabledForeground': ['V', '$textMuted', 'Text of disabled controls, such as unavailable commands in the command palette, and dimmed Object Explorer labels.', 'css monaco'],
    'errorForeground': ['V', '$error', 'Error text.', 'css monaco'],
    'warningForeground': ['X', '$warning', 'Warning text, and the results head\'s icon for a run that completed with errors or was cancelled.', 'css'],
    'successForeground': ['X', '$success', 'Success text, such as the Execute button and confirmations.', 'css'],
    'infoForeground': ['X', '$info', 'Information text.', 'css'],
    'focusBorder': ['V', '$focus', 'Focus ring around the focused control.', 'css monaco'],
    'icon.foreground': ['V', '$icon', 'Default glyph color.', 'css monaco'],
    'widget.shadow': ['V', '$shadow', 'Shadow of dialogs and editor widgets.', 'css monaco'],
    'widget.border': ['V', '@editorWidget.border', 'Border of popovers and widgets.', 'css monaco'],
    'textLink.foreground': ['V', '$accent', 'Links in the editor\'s hovers and problem panel, such as View Problem.', 'monaco'],
    'textLink.activeForeground': ['V', '@textLink.foreground', 'Links in the editor\'s hovers and problem panel, when hovered.', 'monaco'],
    'textPreformat.foreground': ['V', '$textSecondary', 'Preformatted text in the editor.', 'monaco'],
    'sash.hoverBorder': ['V', '$focus', 'Dock splitter while it is hovered or dragged.', 'css'],
    'scrollbarSlider.background': ['V', '$textMuted/40', 'Scrollbar thumb.', 'css monaco'],
    'scrollbarSlider.hoverBackground': ['V', '$textMuted/55', 'Scrollbar thumb when hovered.', 'css monaco'],
    'scrollbarSlider.activeBackground': ['V', '$textMuted/70', 'Scrollbar thumb while it is dragged.', 'css monaco']
  },
  'Title bar, menus, and toolbar': {
    'titleBar.activeBackground': ['V', '$chrome', 'Title bar, and the native window-controls overlay on Windows and Linux.', 'css native', { opaqueOver: 'editor.background' }],
    'titleBar.activeForeground': ['V', '$textMuted', 'Window caption in the title bar.', 'css'],
    'titleBar.inactiveBackground': ['V', '@titleBar.activeBackground', 'Title bar, and the native window-controls overlay on Windows and Linux, while the window is inactive.', 'css native', { opaqueOver: 'editor.background' }],
    'titleBar.inactiveForeground': ['V', '@titleBar.activeForeground', 'Window caption and menubar labels while the window is inactive.', 'css'],
    'titleBar.border': ['V', '$border', 'Line below the title bar.', 'css'],
    'titleBar.iconForeground': ['X', '$accent', 'Application icon in the title bar.', 'css'],
    'titleBar.controlsForeground': ['X', '$text', 'Minimize, maximize, and close symbols on Windows and Linux. Replaced by black or white when it is unreadable.', 'native', { opaqueOver: 'titleBar.activeBackground' }],
    'commandCenter.background': ['V', '$raised', 'Search box in the title bar (the command centre).', 'css'],
    'commandCenter.foreground': ['V', '$textTertiary', 'Search box text, icon and key.', 'css'],
    'commandCenter.activeBackground': ['V', '$active', 'Search box while hovered.', 'css'],
    'commandCenter.border': ['V', '$controlBorder', 'Outline of the search box.', 'css'],
    'menubar.selectionBackground': ['V', '$active', 'Open title-bar menu.', 'css'],
    'menubar.selectionForeground': ['V', '$textStrong', 'Label of the open title-bar menu.', 'css'],
    'menubar.selectionBorder': ['V', '$accent/0', 'Outline of the open, hovered, or focused title-bar menu; none by default.', 'css'],
    'menu.background': ['V', '$overlay', 'Title-bar and context menus.', 'css monaco'],
    'menu.foreground': ['V', '$text', 'Title-bar and context menus.', 'css monaco'],
    'menu.selectionBackground': ['V', '$active', 'Highlighted item in title-bar and context menus.', 'css'],
    'menu.selectionForeground': ['V', '$textStrong', 'Highlighted item in title-bar and context menus.', 'css'],
    'menu.selectionBorder': ['V', '$accent/0', 'Outline of the highlighted menu item; none by default.', 'css'],
    'menu.separatorBackground': ['V', '$separator', 'Menu separators.', 'css monaco'],
    'menu.border': ['V', '@editorWidget.border', 'Menu border.', 'css monaco'],
    'toolbar.background': ['X', '@titleBar.activeBackground', 'Main toolbar.', 'css'],
    'toolbar.border': ['X', '@titleBar.border', 'Line below the main toolbar.', 'css'],
    'toolbar.hoverBackground': ['V', '$text/12', 'Icon actions when hovered, such as the close button of dock tabs. Translucent, so it shows on every tab color.', 'css monaco'],
    'toolbar.separatorBackground': ['X', '$separator', 'Dividers between toolbar groups.', 'css'],
    'toolbar.labelForeground': ['X', '$textTertiary', 'Not drawn (formerly classic toolbar field labels). Still accepted from themes.', ''],
    'keybindingLabel.foreground': ['V', '$textMuted', 'Keyboard shortcut hints.', 'css monaco'],
    'keybindingLabel.border': ['V', '$separator', 'Outline of keyboard shortcut hints.', 'css monaco']
  },
  'Buttons and inputs': {
    'button.background': ['V', '$accent', 'Primary button; also the checkbox accent.', 'css monaco'],
    'button.foreground': ['V', '$onAccent', 'Primary button text.', 'css monaco'],
    'button.hoverBackground': ['V', '$accentHover', 'Primary button when hovered.', 'css monaco'],
    'button.border': ['V', '$controlBorder', 'Outline of secondary buttons.', 'css monaco'],
    'button.secondaryForeground': ['V', '$textSecondary', 'Text of secondary and toolbar buttons.', 'css monaco'],
    'button.secondaryHoverBackground': ['V', '$hover', 'Secondary and toolbar buttons when hovered.', 'css monaco'],
    'button.secondaryHoverForeground': ['X', '$textStrong', 'Secondary button text when hovered.', 'css'],
    'input.background': ['V', '$input', 'Inputs and selects.', 'css monaco'],
    'input.foreground': ['V', '$text', 'Input and select text.', 'css monaco'],
    'input.border': ['V', '$inputBorder', 'Input and select border.', 'css monaco'],
    'input.placeholderForeground': ['V', '$textMuted', 'Placeholder text.', 'css monaco'],
    'inputValidation.errorBackground': ['V', '$errorSurface', 'Connection error message.', 'css monaco'],
    'inputValidation.errorForeground': ['V', '$errorSurfaceText', 'Connection error message text.', 'css monaco']
  },
  'Side bar, lists, and Object Explorer': {
    'sideBar.background': ['V', '$sideBar', 'Object Explorer.', 'css'],
    'sideBarTitle.foreground': ['V', '$textTertiary', 'Section titles of side panels, such as the Object Explorer header.', 'css'],
    'sideBarSectionHeader.border': ['V', '$borderSubtle', 'Lines around the Object Explorer toolbar and footer.', 'css'],
    'list.hoverBackground': ['V', '$hover', 'Hovered list row (command palette rows included).', 'css monaco'],
    'list.activeSelectionBackground': ['V', '$selectionStrong', 'Selected row of a focused list.', 'css monaco'],
    'list.activeSelectionForeground': ['V', '$text', 'Text of the selected row of a focused list.', 'css monaco'],
    'list.inactiveSelectionBackground': ['V', '$selection', 'Selected row of an unfocused list, the selected result set, and the selected view (Results, Messages, Execution plan) in the results head.', 'css monaco'],
    'list.inactiveSelectionForeground': ['V', '$text', 'Text of the selected row of an unfocused list.', 'css monaco'],
    'list.focusOutline': ['V', '@focusBorder', 'Outline of the focused list row, such as the selected Object Explorer row while the tree has focus.', 'css'],
    'list.highlightForeground': ['V', '$accent', 'Characters that match a filter, such as in the command palette.', 'css monaco'],
    'list.focusHighlightForeground': ['V', '@quickInputList.focusForeground', 'Matching characters on the focused row of the editor\'s suggestions. The row\'s own text color by default, as the command palette\'s active row does: the match color is faint on that fill.', 'monaco'],
    'list.filterMatchBackground': ['V', '$accent/20', 'Rows that match a filter.', '', { reserved: searchable }],
    'tree.indentGuidesStroke': ['V', '$borderSubtle', 'Tree indent guides in Object Explorer.', 'css'],
    'objectExplorer.activeConnectionBackground': ['X', '$sideBar', 'Row of the active query\'s server, under hover and selection; untinted by default, as its glyph marks it (a tint would read as a selection).', 'css'],
    'objectExplorer.activeConnectionForeground': ['X', '$accent', 'Glyph at the end of the active query\'s server row.', 'css'],
    'objectExplorer.headingForeground': ['X', '$text', 'Folder row labels.', 'css'],
    'objectExplorer.sublabelForeground': ['X', '$textSecondary', 'Text after a row\'s label, such as a column\'s type or a database\'s state.', 'css'],
    'objectExplorer.countForeground': ['X', '$textMuted', 'Item counts at the end of folder rows, the (filtered) marker and loading progress.', 'css'],
    'objectExplorer.chevronForeground': ['X', '$iconMuted', 'Expand and collapse chevrons.', 'css'],
    'objectExplorer.folderIconForeground': ['X', '$iconFolder', 'Folder glyphs.', 'css'],
    'objectExplorer.objectIconForeground': ['X', '$icon', 'Glyphs of tables and other objects.', 'css'],
    'objectExplorer.actionForeground': ['X', '$textTertiary', 'Object Explorer toolbar icons.', 'css'],
    'objectExplorer.connectedIndicator': ['X', '$success', 'Dot at the end of a connected server\'s row.', 'css'],
    'objectExplorer.connectionErrorIndicator': ['X', '@errorForeground', 'Ring at the end of a server\'s row while its connection fails to load.', 'css'],
    'objectExplorer.disconnectedIndicator': ['X', '$textMuted', 'Ring at the end of a server\'s row while it connects or disconnects, and once its connection was lost with the SQL backend.', 'css'],
    'searchKind.foreground': ['X', '$canvas', 'Letters on the kind badges of Search Objects results (T, V, P, F).', 'css'],
    'searchKind.tableBackground': ['X', '$blue', 'Kind badge of tables in Search Objects results.', 'css'],
    'searchKind.viewBackground': ['X', '$green', 'Kind badge of views in Search Objects results.', 'css'],
    'searchKind.procedureBackground': ['X', '$purple', 'Kind badge of procedures and triggers in Search Objects results.', 'css'],
    'searchKind.functionBackground': ['X', '$orange', 'Kind badge of functions in Search Objects results.', 'css'],
    'searchKind.columnBackground': ['X', '$iconMuted', 'Kind badge of columns and parameters in Search Objects results.', 'css'],
    'searchKind.keyBackground': ['X', '$neutral', 'Kind badge of keys, constraints, indexes and statistics in Search Objects results.', 'css'],
    'searchKind.securityBackground': ['X', '$yellow', 'Kind badge of logins, users, roles and other security objects in Search Objects results.', 'css'],
    'searchKind.databaseBackground': ['X', '$iconFolder', 'Kind badge of databases and schemas in Search Objects results.', 'css'],
    'searchKind.agentBackground': ['X', '$orange', 'Kind badge of SQL Server Agent jobs, steps, alerts, operators, proxies and categories in Search Objects results.', 'css'],
    'searchKind.scheduleBackground': ['X', '$yellow', 'Kind badge of SQL Server Agent schedules in Search Objects results.', 'css'],
    'searchKind.ssisBackground': ['X', '$teal', 'Kind badge of SSIS Catalog folders, projects, packages, environments, parameters and variables in Search Objects results.', 'css'],
    'searchKind.otherBackground': ['X', '$neutral', 'Kind badge of every other kind in Search Objects results.', 'css']
  },
  'Dock and docking compass': {
    'editorGroupHeader.tabsBackground': ['V', '$chrome', 'Tab strip of dock groups.', 'css'],
    'tab.activeBackground': ['V', '$canvas', 'Visible tab of the focused dock group.', 'css'],
    'tab.inactiveBackground': ['V', '@editorGroupHeader.tabsBackground', 'Hidden tabs of the focused dock group.', 'css'],
    'tab.unfocusedActiveBackground': ['V', '$canvas', 'Visible tab of an unfocused dock group.', 'css'],
    'tab.unfocusedInactiveBackground': ['V', '@tab.inactiveBackground', 'Hidden tabs of an unfocused dock group.', 'css'],
    'tab.activeForeground': ['V', '$textStrong', 'Label of the visible tab of the focused dock group, and the title in the header of a document.', 'css'],
    'tab.inactiveForeground': ['V', '$textMuted', 'Labels of hidden tabs of the focused dock group.', 'css'],
    'tab.unfocusedActiveForeground': ['V', '$textTertiary', 'Label of the visible tab of an unfocused dock group.', 'css'],
    'tab.unfocusedInactiveForeground': ['V', '$textMuted', 'Labels of hidden tabs of an unfocused dock group.', 'css'],
    'tab.border': ['V', '$border', 'Dividers between dock tabs.', 'css'],
    'tab.activeBorderTop': ['V', '$accent', 'Top border of the active query tab.', 'css'],
    'editorGroup.border': ['V', '$border', 'Dock splitters and group separators.', 'css'],
    'editorGroup.dropBackground': ['V', '$focus/30', 'Drop target while a panel is dragged.', 'css'],
    'dock.background': ['X', '@editor.background', 'Dock groups.', 'css'],
    'dock.guideBackground': ['X', '$overlay', 'Docking compass cells.', 'css'],
    'dock.guideForeground': ['X', '$accent', 'Docking compass arrows.', 'css'],
    'dock.guideBorder': ['X', '$controlBorder', 'Border of docking compass cells.', 'css'],
    'dock.guideShadow': ['X', '$shadow', 'Shadow of docking compass cells.', 'css'],
    'dock.guideActiveBackground': ['X', '$selectionStrong', 'Docking compass cell under the pointer.', 'css'],
    'dock.guideActiveBorder': ['X', '$accent', 'Border of the docking compass cell under the pointer.', 'css'],
    'dock.guideActiveRing': ['X', '$accent/60', 'Ring around the docking compass cell under the pointer.', 'css'],
    'dock.previewBackground': ['X', '$accent/18', 'Area a dragged panel will occupy.', 'css'],
    'dock.previewBorder': ['X', '$accent', 'Border of the docking preview.', 'css'],
    'dock.previewInnerBorder': ['X', '$accent/35', 'Inner line of the docking preview.', 'css']
  },
  'Query tabs and context': {
    'documentTabs.background': ['X', '@editorGroupHeader.tabsBackground', 'Query tab strip.', 'css'],
    'documentTabs.activeBackground': ['X', '@editor.background', 'Active query tab.', 'css'],
    'documentTabs.elevatedBackground': ['X', '$raised', 'Elevated background of active query tabs in raised emphasis styles.', 'css'],
    'documentTabs.activeForeground': ['X', '$text', 'Label of the active query tab.', 'css'],
    'documentTabs.inactiveForeground': ['X', '$textMuted', 'Labels of inactive query tabs.', 'css'],
    'documentTabs.border': ['X', '$border', 'Dividers between query tabs.', 'css'],
    'documentTabs.closeForeground': ['X', '$textMuted', 'Close buttons of query tabs.', 'css'],
    'documentTabs.iconForeground': ['X', '$textTertiary', 'SQL badge of query tabs.', 'css'],
    'documentTabs.tsqlIconForeground': ['X', '$blue', 'Dialect icon color of Transact-SQL query tabs.', 'css'],
    'documentTabs.bigqueryIconForeground': ['X', '$purple', 'Dialect icon color of GoogleSQL (BigQuery) query tabs.', 'css'],
    'documentTabs.crossEngineIconForeground': ['X', pair('$teal', '$successText'), 'Dialect icon color of Cross-Engine query tabs.', 'css script'],
    'documentTabs.modifiedIndicator': ['X', '$textMuted', 'Dot marking unsaved changes on document tabs and the Save button.', 'css'],
    'breadcrumb.foreground': ['V', '$textMuted', 'The location in a document header (the server, its folders and database), and the bar that names an XML, JSON or execution plan document opened from the results.', 'css'],
    'breadcrumb.separatorForeground': ['X', '@breadcrumb.foreground', 'The chevrons between the steps of the location in a document header.', 'css']
  },
  'Editor, widgets, and empty states': {
    'editor.background': ['V', '$canvas', 'Editor and application background; also the native window background.', 'css monaco native script', { opaqueOver: 'base' }],
    'editor.foreground': ['V', '$syntaxIdentifier', 'Default editor text.', 'monaco'],
    'editor.lineHighlightBackground': ['V', '$text/4', 'Highlight of the current line.', 'css monaco', { opaqueOver: 'editor.background' }],
    'editor.selectionBackground': ['V', '$textSelection', 'Selected text in the editor.', 'css monaco'],
    'editor.selectionHighlightBackground': ['V', '$selection/95', 'Other occurrences of the selected text in the editor.', 'css monaco'],
    'editor.selectionHighlightBorder': ['V', '$accent/0', 'Outline of other occurrences of the selected text in the editor; none by default.', 'css monaco'],
    'editorOverviewRuler.selectionHighlightForeground': ['V', '$accent/70', 'Overview ruler marks for other occurrences of the selected text.', 'css monaco'],
    'editor.wordHighlightBackground': ['V', pair('$hover/80', '$hover/65'), 'Other occurrences of the symbol at the caret.', 'css monaco'],
    'editor.wordHighlightBorder': ['V', '$accent/0', 'Outline of other occurrences of the symbol at the caret; none by default.', 'css monaco'],
    'editor.statementPreviewBg': ['X', pair('$accent/14', '$accent/12'), 'Soft highlight of the SQL statement at the caret while holding Ctrl+Shift (⌘⇧ on macOS), and the brief execution flash.', 'css'],
    'editor.statementPreviewPreambleBg': ['X', pair('$teal/12', '$teal/10'), 'Soft highlight of in-scope preamble statements (DECLARE, SET, USE, TEMP FUNCTION) included with Execute Current Statement.', 'css'],
    'editorLineNumber.foreground': ['V', '$textMuted', 'Line numbers.', 'monaco', { opaqueOver: 'editor.background' }],
    'editorLineNumber.activeForeground': ['V', '$textSecondary', 'Line number of the current line.', 'monaco'],
    'editorWhitespace.foreground': ['V', '$textMuted/50', 'Whitespace glyphs when View White Space is on.', 'monaco'],
    'editorBookmark.foreground': ['X', '$accent', 'Bookmark glyph in the editor\'s indicator margin.', 'css'],
    'editorLightBulb.foreground': ['V', '$warning', 'Quick Fix lightbulb glyph in the editor margin.', 'monaco'],
    'editorLightBulbAutoFix.foreground': ['V', '$accent', 'Auto-fix lightbulb glyph in the editor margin when a preferred Quick Fix is available.', 'monaco'],
    'editorLightBulbAi.foreground': ['V', '@editorLightBulb.foreground', 'AI Quick Fix lightbulb glyph in the editor margin.', 'monaco'],
    'editorBracketHighlight.foreground1': ['V', '$syntaxBracket1', 'Matched brackets at the outermost level: parentheses, braces, and square brackets, including those around identifiers. Deeper levels take the next color, cycling through all six.', 'monaco'],
    'editorBracketHighlight.foreground2': ['V', '$syntaxBracket2', 'Brackets one level in.', 'monaco'],
    'editorBracketHighlight.foreground3': ['V', '$syntaxBracket3', 'Brackets two levels in.', 'monaco'],
    'editorBracketHighlight.foreground4': ['V', '@editorBracketHighlight.foreground1', 'Brackets three levels in. The defaults repeat the first three colors; a transparent value leaves a level out of the cycle.', 'monaco'],
    'editorBracketHighlight.foreground5': ['V', '@editorBracketHighlight.foreground2', 'Brackets four levels in.', 'monaco'],
    'editorBracketHighlight.foreground6': ['V', '@editorBracketHighlight.foreground3', 'Brackets five levels in.', 'monaco'],
    'editorBracketHighlight.unexpectedBracket.foreground': ['V', '$error', 'A closing bracket without a matching opening one.', 'monaco'],
    'diffEditor.insertedLineBackground': ['V', '$green/4', 'An added or changed line on the new side of a text comparison. Faint, so comments stay readable on it.', 'monaco'],
    'diffEditor.insertedTextBackground': ['V', '$green/6', 'Added text in a text comparison, over the tint of its line.', 'monaco'],
    'diffEditor.removedLineBackground': ['V', '$red/4', 'A removed or changed line on the old side of a text comparison. Faint, as the added tint is.', 'monaco'],
    'diffEditor.removedTextBackground': ['V', '$red/6', 'Removed text in a text comparison, over the tint of its line.', 'monaco'],
    'diffEditorOverview.insertedForeground': ['V', '$success', 'Added lines in the overview ruler of a text comparison, the line under added text, and the mark where text was added between two characters.', 'css monaco'],
    'diffEditorOverview.removedForeground': ['V', '$error', 'Removed lines in the overview ruler of a text comparison, the line under removed text, and the mark where text was removed between two characters.', 'css monaco'],
    'editorWidget.background': ['V', '$overlay', 'Dialogs and editor widgets such as find, suggest, and hover.', 'css monaco'],
    'editorWidget.foreground': ['V', '$text', 'Text of dialogs and editor widgets.', 'css monaco'],
    'editorWidget.border': ['V', pair('$controlBorder', '$borderStrong'), 'Border of dialogs and editor widgets.', 'css monaco'],
    'emptyState.foreground': ['X', '$textMuted', 'Text of empty views (no query, no results, empty dock).', 'css'],
    'emptyState.titleForeground': ['X', '$textTertiary', 'Heading of empty views.', 'css'],
    'emptyState.iconForeground': ['X', '$iconMuted/60', 'Decorative glyph of empty views.', 'css']
  },
  'Output panel and results grid': {
    'panel.background': ['V', '$panel', 'Output panel.', 'css'],
    'panel.border': ['V', '$border', 'Lines inside the output panel.', 'css'],
    'panelTitle.background': ['X', '$panel', 'The results head: the bar with the Results, Messages and Execution plan views and the run summary.', 'css'],
    'panelTitle.activeForeground': ['V', '$textStrong', 'Text of the selected Results, Messages or Execution plan view, and of the selected tab of the connection dialog.', 'css'],
    'panelTitle.inactiveForeground': ['V', '$textMuted', 'Text of the views not selected in the results head.', 'css'],
    'panelTitle.activeBorder': ['V', '$accent', 'Underline of the selected tab of the connection dialog (History or Browse, Connection Properties or Connection String). The results head marks its selected view with list.inactiveSelectionBackground instead.', 'css'],
    'badge.background': ['V', '$active', 'Count badges on output tabs.', 'css'],
    'badge.foreground': ['V', '$textSecondary', 'Count badge text.', 'css'],
    'resultsGrid.background': ['X', '@panel.background', 'Results grid.', 'css'],
    'resultsGrid.foreground': ['X', '@foreground', 'Results grid cells.', 'css'],
    'resultsGrid.headerBackground': ['X', '$panel', 'Column headers.', 'css'],
    'resultsGrid.headerForeground': ['X', '$textTertiary', 'Column names.', 'css'],
    'resultsGrid.headerDescriptionForeground': ['X', '$textMuted', 'The (No column name) placeholder.', 'css'],
    'resultsGrid.gridlines': ['X', '$borderSubtle', 'Cell borders.', 'css'],
    'resultsGrid.alternateRowBackground': ['X', '$text/2', 'Tint of every other row.', 'css'],
    'resultsGrid.rowErrorBackground': ['X', '$error/12', 'Live grid rows toned error: a session blocked by another, a failed operation, an error message.', 'css'],
    'resultsGrid.rowErrorForeground': ['X', '@resultsGrid.foreground', 'Text of live grid rows toned error.', 'css'],
    'resultsGrid.rowWarningBackground': ['X', '$warning/12', 'Live grid rows toned warning: a session blocking others, a warning message.', 'css'],
    'resultsGrid.rowWarningForeground': ['X', '@resultsGrid.foreground', 'Text of live grid rows toned warning.', 'css'],
    'resultsGrid.rowRunningBackground': ['X', '$accent/10', 'Live grid rows toned running: a session rolling back, a running operation.', 'css'],
    'resultsGrid.rowRunningForeground': ['X', '@resultsGrid.foreground', 'Text of live grid rows toned running.', 'css'],
    'resultsGrid.rowMutedBackground': ['X', '@resultsGrid.background', 'Live grid rows toned muted: a row that left its source and stays one more sample, a system session.', 'css'],
    'resultsGrid.rowMutedForeground': ['X', '$textTertiary', 'Text of live grid rows toned muted.', 'css'],
    'resultsGrid.highlightYellowBackground': ['X', '$yellow/14', 'Rows highlighted yellow: the results grid menu, Highlight › Yellow.', 'css'],
    'resultsGrid.highlightGreenBackground': ['X', '$green/14', 'Rows highlighted green: the results grid menu, Highlight › Green.', 'css'],
    'resultsGrid.highlightBlueBackground': ['X', '$blue/14', 'Rows highlighted blue: the results grid menu, Highlight › Blue.', 'css'],
    'resultsGrid.highlightPurpleBackground': ['X', '$purple/14', 'Rows highlighted purple: the results grid menu, Highlight › Purple.', 'css'],
    'resultsGrid.highlightRedBackground': ['X', '$red/14', 'Rows highlighted red: the results grid menu, Highlight › Red.', 'css'],
    'resultsGrid.highlightYellowSwatch': ['X', pair('$yellow', '$yellowFill'), 'The chip beside Yellow in the results grid menu, Highlight.', 'css'],
    'resultsGrid.highlightYellowSwatchBorder': ['X', '$yellow', 'Outline of the chip beside Yellow, which a yellow light enough to read as yellow needs to stand out on a white menu.', 'css'],
    'resultsGrid.highlightGreenSwatch': ['X', '$green', 'The chip beside Green in the results grid menu, Highlight.', 'css'],
    'resultsGrid.highlightBlueSwatch': ['X', '$blue', 'The chip beside Blue in the results grid menu, Highlight.', 'css'],
    'resultsGrid.highlightPurpleSwatch': ['X', '$purple', 'The chip beside Purple in the results grid menu, Highlight.', 'css'],
    'resultsGrid.highlightRedSwatch': ['X', '$red', 'The chip beside Red in the results grid menu, Highlight.', 'css'],
    'resultsGrid.highlightRowNumberForeground': ['X', '$textStrong', 'Row numbers of highlighted rows, and in a transposed grid the headers of their columns, over their highlight colour.', 'css'],
    'resultsGrid.highlightYellowColumnBackground': ['X', '$yellow/12', 'Tint over the column a row highlighted yellow is drawn as in a transposed grid. It lies over the cells and the row stripe, so it is translucent and a little weaker than a highlighted row.', 'css'],
    'resultsGrid.highlightGreenColumnBackground': ['X', '$green/12', 'Tint over the column a row highlighted green is drawn as in a transposed grid. It lies over the cells and the row stripe, so it is translucent and a little weaker than a highlighted row.', 'css'],
    'resultsGrid.highlightBlueColumnBackground': ['X', '$blue/12', 'Tint over the column a row highlighted blue is drawn as in a transposed grid. It lies over the cells and the row stripe, so it is translucent and a little weaker than a highlighted row.', 'css'],
    'resultsGrid.highlightPurpleColumnBackground': ['X', '$purple/12', 'Tint over the column a row highlighted purple is drawn as in a transposed grid. It lies over the cells and the row stripe, so it is translucent and a little weaker than a highlighted row.', 'css'],
    'resultsGrid.highlightRedColumnBackground': ['X', '$red/12', 'Tint over the column a row highlighted red is drawn as in a transposed grid. It lies over the cells and the row stripe, so it is translucent and a little weaker than a highlighted row.', 'css'],
    'resultsGrid.diffAddedBackground': ['X', '$green/12', 'A faint wash over the cells and row number of a row a comparison adds (+), in place of the row stripe. Translucent: a highlight, a search match and the selection lie over it.', 'css'],
    'resultsGrid.diffRemovedBackground': ['X', '$red/12', 'A faint wash over the cells and row number of a row a comparison removes (−), in place of the row stripe. Translucent, as the added wash is.', 'css'],
    'resultsGrid.diffChangedAddedBackground': ['X', '$green/18', 'A changed value on the new (+) row of a changed row in a comparison, drawn bold; the row\'s other cells are not tinted. Also the kind bar on the row number of an added row and of a changed row\'s new half.', 'css'],
    'resultsGrid.diffChangedRemovedBackground': ['X', '$red/18', 'A changed value on the old (−) row of a changed row in a comparison, struck through; the row\'s other cells are not tinted. Also the kind bar on the row number of a removed row and of a changed row\'s old half.', 'css'],
    'resultsGrid.diffChangedBackground': ['X', '$blue/26', 'A changed value in a comparison that shows one row per entry, drawn as old → new. Translucent: a highlight, a search match and the selection lie over it.', 'css'],
    'resultsGrid.diffOldForeground': ['X', '$errorSurfaceText', 'The previous value in a changed cell of a comparison that shows one row per entry, struck through before the arrow and the new value.', 'css'],
    'resultsGrid.diffContextForeground': ['X', '$textSecondary', 'The unchanged values of a changed row in a comparison (one row per entry, or the old and new rows of a changed row in two rows), so its changed values stand out.', 'css'],
    'resultsGrid.diffSoftUnderline': ['X', '$warning', 'The dotted underline of a result diff value equal to the other only by collation (case or trailing spaces).', 'css'],
    'resultsGrid.rowNumberForeground': ['X', '$textMuted', 'Row numbers.', 'css'],
    'resultsGrid.nullForeground': ['X', '$textMuted', 'NULL values, which are drawn in italics.', 'css'],
    'resultsGrid.nullBackground': ['X', '$text/0', 'NULL cells; untinted by default, so NULL reads as muted italic text.', 'css'],
    'resultsGrid.truncationForeground': ['X', '@warningForeground', 'Truncation notices and the marker on truncated values.', 'css'],
    'resultsGrid.whitespaceForeground': ['X', '$textMuted', 'White space marks in cells (results toolbar › White space): the dots, arrows and the names of line breaks and invisible characters.', 'css'],
    'resultsGrid.selectionBackground': ['X', '@list.activeSelectionBackground', 'Selected Table Designer rows and Column Profile cards. Selected grid cells take resultsGrid.selectionOverlay instead.', 'css'],
    'resultsGrid.selectionForeground': ['X', '@list.activeSelectionForeground', 'Text of selected Table Designer rows. Selected grid cells keep their own text colour under resultsGrid.selectionOverlay.', 'css'],
    'resultsGrid.inactiveSelectionBackground': ['X', '@list.inactiveSelectionBackground', 'Not drawn: selected grid cells take resultsGrid.inactiveSelectionOverlay while the grid is not focused. Still accepted from themes.', ''],
    'resultsGrid.selectionOverlay': ['X', '$accent/14', 'Selected cells while the grid is focused: a translucent layer over the cell\'s own colour, so a comparison\'s colour, a highlight and a search match stay visible under it. Keep it translucent.', 'css'],
    'resultsGrid.inactiveSelectionOverlay': ['X', '$accent/10', 'Selected cells while the grid is not focused; a translucent layer, as resultsGrid.selectionOverlay is. Their text keeps its color.', 'css'],
    'resultsGrid.hitOverlay': ['X', '$warning/10', 'Search matches in the results grid: a translucent layer over the cell\'s own colour and highlight, under the selection. Keep it translucent.', 'css'],
    'resultsGrid.activeCellBorder': ['X', '@focusBorder', 'Outline of the active cell while the grid is focused.', 'css'],
    'resultsGrid.hoverBackground': ['X', '@list.hoverBackground', 'Hovered column or row header.', 'css'],
    'resultsGrid.headerSelectionBackground': ['X', '$selection', 'Column and row headers of selected cells.', 'css'],
    'resultsGrid.headerSelectionForeground': ['X', '$textAccent', 'Text of the headers of selected cells.', 'css'],
    'resultsGrid.linkForeground': ['X', '$accent', 'XML, JSON and plan values that open in a new tab.', 'css'],
    'resultsGrid.splitterBackground': ['X', '$iconMuted', 'Splitters between stacked result grids; hovered or dragged, they take sash.hoverBorder.', 'css'],
    'resultsMessages.foreground': ['X', '$text', 'Text of the Messages tab.', 'css']
  },
  'Status bar': {
    'statusBar.background': ['V', '$chrome', 'Status bar when connected and idle.', 'css'],
    'statusBar.foreground': ['V', '$textTertiary', 'Status bar text when connected and idle.', 'css'],
    'statusBar.border': ['V', '@titleBar.border', 'Line above the status bar; a connection color takes its place.', 'css'],
    'statusBar.separatorForeground': ['X', '$textMuted', 'Dividers between status bar items.', 'css'],
    'statusBar.onlineIndicator': ['X', '$success', 'Dot shown while connected.', 'css'],
    'statusBar.idleIndicator': ['X', '$textMuted', 'Dot shown while not connected.', 'css'],
    'statusBar.executingBackground': ['X', '$accentSurface', 'Status bar while a query runs.', 'css'],
    'statusBar.executingForeground': ['X', '$textAccent', 'Status bar text while a query runs.', 'css'],
    'statusBar.disconnectedBackground': ['X', '@statusBar.background', 'Status bar without a connection.', 'css'],
    'statusBar.disconnectedForeground': ['X', '@statusBar.foreground', 'Status bar text without a connection.', 'css'],
    'statusBar.errorBackground': ['X', '$errorSurface', 'Status bar when the backend is unavailable.', 'css'],
    'statusBar.errorForeground': ['X', '$errorSurfaceText', 'Status bar text when the backend is unavailable.', 'css'],
    'queryStatusBar.background': ['X', '$canvas', 'Status bar of the query window, below or above the query, while its query is idle.', 'css'],
    'queryStatusBar.foreground': ['X', '$textTertiary', 'Query status bar text.', 'css'],
    'queryStatusBar.executingBackground': ['X', '@statusBar.executingBackground', 'Query status bar while its query runs.', 'css'],
    'queryStatusBar.executingForeground': ['X', '@statusBar.executingForeground', 'Query status bar text while its query runs.', 'css'],
    'queryStatusBar.errorBackground': ['X', '@statusBar.errorBackground', 'Query status bar after a run failed, was cancelled or timed out, or lost its connection.', 'css'],
    'queryStatusBar.errorForeground': ['X', '@statusBar.errorForeground', 'Query status bar text after a run failed, was cancelled or timed out, or lost its connection.', 'css']
  },
  'Banners, dialogs, notifications, and quick input': {
    'banner.errorBackground': ['X', '$errorSurface', 'Error banner.', 'css'],
    'banner.errorForeground': ['X', '$errorSurfaceText', 'Error banner text.', 'css'],
    'banner.warningBackground': ['X', '$warningSurface', 'Warning banner, such as theme problems, and the status bar while the backend is not responding.', 'css'],
    'banner.warningForeground': ['X', '$warningSurfaceText', 'Text of warning banners and of the status bar while the backend is not responding.', 'css'],
    'dialog.backdropBackground': ['X', '$backdrop', 'Scrim behind modal dialogs.', 'css'],
    'dialog.separatorBackground': ['X', '$separator', 'Separators inside dialogs.', 'css'],
    'dialog.labelForeground': ['X', '$textSecondary', 'Field labels in dialogs.', 'css'],
    'dialog.descriptionForeground': ['X', '$textTertiary', 'Secondary text in dialogs.', 'css'],
    'settings.headerForeground': ['V', '$textStrong', 'Section headings in dialogs.', 'css'],
    'notifications.background': ['V', '@editorWidget.background', 'Notification toasts, above the status bar at the bottom right.', 'css'],
    'notifications.foreground': ['V', '@editorWidget.foreground', 'Notification text.', 'css'],
    'notifications.border': ['V', '@widget.border', 'Notification border.', 'css'],
    'notificationsErrorIcon.foreground': ['V', '@errorForeground', 'Error notification icon.', 'css'],
    'notificationsWarningIcon.foreground': ['V', '@warningForeground', 'Warning notification icon.', 'css'],
    'notificationsInfoIcon.foreground': ['V', '@infoForeground', 'Information notification icon.', 'css'],
    'notificationsSuccessIcon.foreground': ['X', '@successForeground', 'Success notification icon.', 'css'],
    'notificationsError.border': ['X', pair('$error/65', '$error/55'), 'Crisp 1 px border of error toasts, alert popovers, and inline validation callouts.', 'css'],
    'notificationsError.glow': ['X', pair('$error/22', '$error/16'), 'Mild soft outer glow paired with notificationsError.border.', 'css'],
    'notificationsWarning.border': ['X', pair('$warning/60', '$warning/50'), 'Crisp 1 px border of warning toasts and warning popovers.', 'css'],
    'notificationsWarning.glow': ['X', pair('$warning/20', '$warning/14'), 'Mild soft outer glow paired with notificationsWarning.border.', 'css'],
    'notificationsInfo.border': ['X', pair('$info/55', '$info/45'), 'Crisp 1 px border of informational toasts, grid cell badges, and floating canvas controls.', 'css'],
    'notificationsInfo.glow': ['X', pair('$info/18', '$info/14'), 'Mild soft outer glow paired with notificationsInfo.border.', 'css'],
    'notificationsSuccess.border': ['X', pair('$success/55', '$success/45'), 'Crisp 1 px border of success toasts.', 'css'],
    'notificationsSuccess.glow': ['X', pair('$success/18', '$success/14'), 'Mild soft outer glow paired with notificationsSuccess.border.', 'css'],
    'quickInput.background': ['V', '@editorWidget.background', 'Command palette and pickers (quick input).', 'css'],
    'quickInput.foreground': ['V', '@editorWidget.foreground', 'Command palette text.', 'css'],
    'quickInputTitle.background': ['V', '$raised', 'Title row of pickers.', 'css'],
    'quickInputList.focusBackground': ['V', '@list.activeSelectionBackground', 'Active command palette row.', 'css'],
    'quickInputList.focusForeground': ['V', '@list.activeSelectionForeground', 'Text of the active command palette row.', 'css'],
    'pickerGroup.foreground': ['V', '$textAccent', 'Command palette group labels, such as "Recently used".', 'css'],
    'pickerGroup.border': ['V', '$separator', 'Line above each command palette group.', 'css']
  },
  'Status pills, chips, live views, and tiles': {
    'statusPill.runningBackground': ['X', '$accentSurface', 'Status pills and tags of work in progress, such as a running execution or a restoring database.', 'css'],
    'statusPill.runningForeground': ['X', '$textAccent', 'Text and glyph of running pills.', 'css'],
    'statusPill.successBackground': ['X', '$success/14', 'Status pills of a good outcome, such as a succeeded execution or a healthy availability group.', 'css'],
    'statusPill.successForeground': ['X', '$successText', 'Text and glyph of success pills.', 'css'],
    'statusPill.warningBackground': ['X', '$warning/14', 'Status pills that need attention, such as a stopping execution or a read-only database.', 'css'],
    'statusPill.warningForeground': ['X', '$warningSurfaceText', 'Text and glyph of warning pills.', 'css'],
    'statusPill.criticalBackground': ['X', '$error/14', 'Status pills of a failure or a state at risk, and the Production environment tag.', 'css'],
    'statusPill.criticalForeground': ['X', '$errorSurfaceText', 'Text and glyph of critical pills and the Production tag.', 'css'],
    'statusPill.infoBackground': ['X', '$info/14', 'Status pills and tags that inform without alarming, such as a Staging environment.', 'css'],
    'statusPill.infoForeground': ['X', '$textAccent', 'Text and glyph of information pills.', 'css'],
    'statusPill.neutralBackground': ['X', '$active', 'Status pills and tags without a state color, such as a canceled execution or a Test environment.', 'css'],
    'statusPill.neutralForeground': ['X', '$textSecondary', 'Text and glyph of neutral pills.', 'css'],
    'memoryPanel.rawBackground': ['X', '$blue/14', 'The Raw state of a result in the Memory panel: pages kept uncompressed, the blue of raw pages in its bars.', 'css'],
    'memoryPanel.rawForeground': ['X', '$blue', 'Text of the Raw state in the Memory panel.', 'css'],
    'memoryPanel.packedBackground': ['X', '$purple/14', 'The Packed state of a result in the Memory panel: compressed pages, the purple of packed pages in its bars.', 'css'],
    'memoryPanel.packedForeground': ['X', '$purple', 'Text of the Packed state in the Memory panel.', 'css'],
    'chip.background': ['X', '$text/0', 'Filter chips (toggle buttons such as All, Active, Blocked) while off; transparent by default.', 'css'],
    'chip.foreground': ['X', '$textSecondary', 'Label of a filter chip while off.', 'css'],
    'chip.border': ['X', '$controlBorder', 'Outline of a filter chip while off.', 'css'],
    'chip.activeBackground': ['X', '$selection', 'A filter chip while on.', 'css'],
    'chip.activeForeground': ['X', '$textAccent', 'Label and check mark of a filter chip while on.', 'css'],
    'chip.activeBorder': ['X', '$accent', 'Outline of a filter chip while on; with the fill and the check mark, it shows the chip is on.', 'css'],
    'live.indicator': ['X', '$success', 'Dot of a live view that is collecting; it pulses unless reduced motion is on (Reduce motion when the system asks, while the system asks).', 'css'],
    'live.pausedForeground': ['X', '$textMuted', 'Text and glyph of a live view that is not collecting: starting, paused, stopped or ended.', 'css'],
    'live.staleForeground': ['X', '$warningSurfaceText', 'Text and glyph of live data that is out of date, as in "Stale since 22:44:03".', 'css'],
    'live.staleBackground': ['X', '$warning/14', 'Badge behind out-of-date live data.', 'css'],
    'tile.background': ['X', '$panel', 'Metric tiles of live documents.', 'css'],
    'tile.border': ['X', '$border', 'Outline of a metric tile.', 'css'],
    'tile.warningBorder': ['X', '$warning', 'Outline of a tile whose value crossed its warning threshold.', 'css'],
    'tile.criticalBorder': ['X', '$error', 'Outline of a tile whose value crossed its critical threshold.', 'css'],
    'skeleton.background': ['X', '$active', 'Placeholder bars shown while a first load takes longer than 300 ms.', 'css']
  },
  'Connection colors': {
    'connection.red': ['X', '$red', 'Red connection color.', 'css script'],
    'connection.orange': ['X', '$orange', 'Orange connection color.', 'script'],
    'connection.yellow': ['X', '$yellow', 'Yellow connection color.', 'script'],
    'connection.green': ['X', '$green', 'Green connection color.', 'script'],
    'connection.blue': ['X', '$blue', 'Blue connection color.', 'script'],
    'connection.purple': ['X', '$purple', 'Purple connection color.', 'css script'],
    'connection.default': ['X', '$neutral', 'Swatch of connections without a color.', 'script'],
    'connection.favoriteForeground': ['X', '$yellow', 'Favorite star in the connection dialog.', 'css']
  },
  'Charts': {
    'charts.foreground': ['V', '$textTertiary', 'Chart labels, legends, and the crosshair.', 'css script'],
    'charts.lines': ['V', '$border', 'Chart grid lines and baseline.', 'script'],
    'charts.canvasDots': ['X', '$borderStrong', 'Dot grid behind a graph you pan and zoom, such as the SQL Server Agent steps Flow view.', 'script'],
    'charts.blue': ['V', '$chart1', 'First series of a chart; series take blue, orange, green, yellow, then purple.', 'css script'],
    'charts.orange': ['V', '$chart2', 'Second series of a chart.', 'css script'],
    'charts.green': ['V', '$chart3', 'Third series of a chart; also the block cache of windowed BigQuery results in the Memory panel.', 'css script'],
    'charts.yellow': ['V', '$chart4', 'Fourth series of a chart; also the cache of unpacked pages in the Memory panel.', 'css script'],
    'charts.purple': ['V', '$chart5', 'Fifth series of a chart.', 'css script'],
    'charts.red': ['V', '$error', 'A status mark on a chart, such as a failed execution on a timeline; never the color of a series.', 'script'],
    'charts.succeeded': ['X', '@list.highlightForeground', 'A succeeded run in a run history, for SQL Server Agent jobs and SSIS packages alike, and the band of usual durations.', 'css script'],
    'charts.gray': ['X', '$neutral', '"Other" in a stacked chart: everything the named series leave out.', 'script']
  }
} as const satisfies Record<string, Record<string, Entry>>

type Groups = typeof groups
export type ColorKey = { [G in keyof Groups]: keyof Groups[G] & string }[keyof Groups]

export const colorGroups: readonly { title: string; keys: readonly ColorKey[] }[] = Object.entries(groups).map(([title, entries]) => ({ title, keys: Object.keys(entries) as ColorKey[] }))
export const colorKeys: readonly ColorKey[] = colorGroups.flatMap(group => group.keys)
export const colorRegistry: Readonly<Record<ColorKey, ColorKeyInfo>> = Object.fromEntries(Object.entries(groups).flatMap(([group, entries]) =>
  Object.entries(entries as Record<string, Entry>).map(([key, [origin, fallback, description, consumers, extra]]): [string, ColorKeyInfo] => [key, {
    default: fallback, description, origin: origin === 'V' ? 'vscode' : 'varia', group,
    consumers: consumers ? consumers.split(' ') as ColorConsumer[] : [], ...extra
  }]))) as Record<string, ColorKeyInfo> as Record<ColorKey, ColorKeyInfo>
export const isColorKey = (key: string): key is ColorKey => Object.hasOwn(colorRegistry, key)
/** Renamed keys (old name to new); a renamed key still loads, with a warning. Empty in format 1. */
export const colorKeyAliases: ReadonlyMap<string, ColorKey> = new Map()

/** `list.activeSelectionBackground` becomes `--varia-list-activeSelectionBackground`; keys never contain `-`. */
export function cssVariable(key: ColorKey): string { return '--varia-' + key.replaceAll('.', '-') }

/** The default expression of a key for one type. */
export function defaultFor(key: ColorKey, type: 'dark' | 'light'): string {
  const value = colorRegistry[key].default
  return typeof value === 'string' ? value : value[type]
}

/** Keys ordered so every `@key` reference and opaque base comes before the keys that depend on it. */
export const colorKeyOrder: readonly ColorKey[] = (() => {
  const order: ColorKey[] = [], state = new Map<ColorKey, 'visiting' | 'done'>()
  const dependencies = (key: ColorKey): ColorKey[] => {
    const info = colorRegistry[key]
    const refs = [defaultFor(key, 'dark'), defaultFor(key, 'light'), info.opaqueOver === 'base' ? undefined : info.opaqueOver && '@' + info.opaqueOver]
    return refs.filter((ref): ref is string => !!ref?.startsWith('@')).map(ref => {
      const target = ref.slice(1)
      if (!isColorKey(target)) throw new Error(`Color key ${key} refers to unknown key ${target}.`)
      return target
    })
  }
  const visit = (key: ColorKey) => {
    if (state.get(key) === 'done') return
    if (state.get(key) === 'visiting') throw new Error('Color key references form a cycle at ' + key + '.')
    state.set(key, 'visiting')
    dependencies(key).forEach(visit)
    state.set(key, 'done')
    order.push(key)
  }
  colorKeys.forEach(visit)
  return order
})()

/** The 16 SQL scopes, matching the `*.sql` tokens of Monaco's SQL tokenizer (`white` is not themed). */
export const sqlScopes = ['keyword', 'keyword.block', 'keyword.try', 'keyword.catch', 'keyword.choice', 'operator', 'predefined', 'string', 'number',
  'comment', 'comment.quote', 'identifier', 'identifier.quote', 'delimiter', 'delimiter.parenthesis', 'delimiter.square'] as const
export type SqlScope = typeof sqlScopes[number]
export const isSqlScope = (scope: string): scope is SqlScope => (sqlScopes as readonly string[]).includes(scope)
/** `keyword.block` inherits from `keyword` unless a rule names it. */
export function parentScope(scope: SqlScope): SqlScope | undefined {
  const dot = scope.lastIndexOf('.')
  return dot < 0 ? undefined : scope.slice(0, dot) as SqlScope
}
export const scopeDescriptions: Readonly<Record<SqlScope, string>> = {
  'keyword': 'Keywords.', 'keyword.block': 'BEGIN, END, and CASE.', 'keyword.try': 'BEGIN TRY and END TRY.', 'keyword.catch': 'BEGIN CATCH and END CATCH.',
  'keyword.choice': 'WHEN and THEN.', 'operator': 'Operators, including AND, OR, LIKE, and IN.', 'predefined': 'Built-in functions, @@ variables, and $ACTION-style pseudo columns.',
  'string': 'String literals.', 'number': 'Numeric and money literals.', 'comment': 'Comments.', 'comment.quote': 'The /* and */ of block comments.',
  'identifier': 'Names of objects, columns, and variables.', 'identifier.quote': 'Double quotes around identifiers; square brackets take the bracket colors (editorBracketHighlight.*).',
  'delimiter': 'Commas, semicolons, and dots.', 'delimiter.parenthesis': 'Parentheses. The editor draws brackets in the bracket colors (editorBracketHighlight.*) instead.',
  'delimiter.square': 'Square brackets. The editor draws brackets in the bracket colors (editorBracketHighlight.*) instead.'
}
/** Built-in syntax colors of the root scopes; sub-scopes inherit. */
export const syntaxDefaults: Readonly<Partial<Record<SqlScope, string>>> = {
  keyword: '$syntaxKeyword', operator: '$syntaxOperator', predefined: '$syntaxFunction', string: '$syntaxString',
  number: '$syntaxNumber', comment: '$syntaxComment', identifier: '$syntaxIdentifier', delimiter: '$syntaxDelimiter'
}
/** Built-in font styles of root scopes; other scopes default to `''`, and a rule's `fontStyle` replaces these. */
export const syntaxFontStyleDefaults: Readonly<Partial<Record<SqlScope, string>>> = { comment: 'italic' }
/** TextMate scope names accepted in `tokenColors` (exact match), so VS Code-style rules carry over. */
export const scopeAliases: ReadonlyMap<string, SqlScope> = new Map<string, SqlScope>([
  ['keyword.control', 'keyword'], ['keyword.other', 'keyword'], ['storage', 'keyword'], ['storage.type', 'keyword'], ['storage.modifier', 'keyword'],
  ['keyword.operator', 'operator'],
  ['support.function', 'predefined'], ['entity.name.function', 'predefined'], ['variable.language', 'predefined'], ['support.constant', 'predefined'],
  ['string.quoted', 'string'], ['string.quoted.single', 'string'], ['string.quoted.double', 'string'],
  ['constant.numeric', 'number'],
  ['comment.line', 'comment'], ['comment.block', 'comment'], ['punctuation.definition.comment', 'comment'],
  ['variable', 'identifier'], ['variable.other', 'identifier'], ['entity.name', 'identifier'],
  ['punctuation', 'delimiter'], ['punctuation.separator', 'delimiter'], ['meta.brace', 'delimiter']
])
