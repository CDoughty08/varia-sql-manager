import { chartSeriesColors, chartStatusColors, chartSurfaces } from './charts'
import { connectionColorNames } from './connection-colors'
import { sqlScopes, type ColorKey, type SqlScope } from './registry'
import { statusTones, toneKeys } from './tones'

/**
 * A foreground drawn on a stack of backgrounds (bottom first). Translucent layers are composited over the layer below;
 * a translucent bottom layer over `editor.background`.
 */
export interface ContrastPair { foreground: ColorKey | `syntax:${SqlScope}`; background: readonly ColorKey[]; minimum: number }

const editor: ColorKey[] = ['editor.background'], sideBar: ColorKey[] = ['sideBar.background'], panel: ColorKey[] = ['panel.background']
const widget: ColorKey[] = ['editorWidget.background'], toolbar: ColorKey[] = ['toolbar.background'], input: ColorKey[] = ['input.background']
const striped: ColorKey[] = ['panel.background', 'resultsGrid.alternateRowBackground']
const hover: ColorKey[] = ['toolbar.background', 'button.secondaryHoverBackground'], sideBarHover: ColorKey[] = ['sideBar.background', 'button.secondaryHoverBackground']
const activeSelection: ColorKey[] = ['editorWidget.background', 'list.activeSelectionBackground']
const inactiveSelection: ColorKey[] = ['sideBar.background', 'list.inactiveSelectionBackground']
const panelTitle: ColorKey[] = ['panelTitle.background'], titleBar: ColorKey[] = ['titleBar.activeBackground']
const quickInput: ColorKey[] = ['quickInput.background'], quickInputActive: ColorKey[] = ['quickInput.background', 'quickInputList.focusBackground']
const quickInputHover: ColorKey[] = ['quickInput.background', 'list.hoverBackground']
const treeActive: ColorKey[] = ['sideBar.background', 'list.activeSelectionBackground'], treeInactive: ColorKey[] = ['sideBar.background', 'list.inactiveSelectionBackground']
const treeHover: ColorKey[] = ['sideBar.background', 'list.hoverBackground'], treeServer: ColorKey[] = ['sideBar.background', 'objectExplorer.activeConnectionBackground']
const strip: ColorKey[] = ['documentTabs.background'], statusBar: ColorKey[] = ['statusBar.background']
const statusBarStates: ColorKey[][] = [['statusBar.executingBackground'], ['statusBar.disconnectedBackground'], ['statusBar.errorBackground'], ['banner.warningBackground']]
const statusBars: ColorKey[][] = [statusBar, ...statusBarStates, ['queryStatusBar.background'], ['queryStatusBar.executingBackground'], ['queryStatusBar.errorBackground']]
const dockTabs = (tab: ColorKey): ColorKey[] => ['editorGroupHeader.tabsBackground', tab]
/** A secondary button's hover fill over the surface it sits on. */
const hovered = (...surface: ColorKey[]): ColorKey[] => [...surface, 'button.secondaryHoverBackground']
const dock: ColorKey[] = ['dock.background'], grid: ColorKey[] = ['resultsGrid.background']
const widgetInactiveSelection: ColorKey[] = ['editorWidget.background', 'list.inactiveSelectionBackground']
const suggestFocus: ColorKey[] = ['editorWidget.background', 'quickInputList.focusBackground']
const headerHover: ColorKey[] = ['resultsGrid.headerBackground', 'resultsGrid.hoverBackground']
const surfacesOfCharts: ColorKey[][] = chartSurfaces.map(surface => [surface])
const dockTabBackgrounds: ColorKey[] = ['tab.activeBackground', 'tab.inactiveBackground', 'tab.unfocusedActiveBackground', 'tab.unfocusedInactiveBackground']
/** Monaco paints every matched bracket in these by depth, over the delimiter and identifier.quote scopes. */
const brackets: ColorKey[] = ['editorBracketHighlight.foreground1', 'editorBracketHighlight.foreground2', 'editorBracketHighlight.foreground3', 'editorBracketHighlight.foreground4',
  'editorBracketHighlight.foreground5', 'editorBracketHighlight.foreground6', 'editorBracketHighlight.unexpectedBracket.foreground']
const tile: ColorKey[] = ['tile.background']
/** A grid cell's colour under its translucent layers, without the selection: base, then highlight, then search match. */
function cellStacks(): ColorKey[][] {
  const highlights: ColorKey[] = ['resultsGrid.highlightYellowBackground', 'resultsGrid.highlightGreenBackground', 'resultsGrid.highlightBlueBackground', 'resultsGrid.highlightPurpleBackground', 'resultsGrid.highlightRedBackground']
  const washed: ColorKey[][] = [[...grid, 'resultsGrid.diffAddedBackground'], [...grid, 'resultsGrid.diffRemovedBackground']]
  const changed = (base: ColorKey[]): ColorKey[][] => [[...base, 'resultsGrid.diffChangedAddedBackground'], [...base, 'resultsGrid.diffChangedRemovedBackground']]
  // A highlighted row has no stripe; an unhighlighted changed half keeps it.
  const unhighlighted = [grid, striped, ...washed, ...changed(grid), ...changed(striped)]
  const highlighted = [grid, ...washed, ...changed(grid)].flatMap(base => highlights.map(color => [...base, color]))
  return [...unhighlighted, ...highlighted].flatMap(stack => [stack, [...stack, 'resultsGrid.hitOverlay' as ColorKey]])
}
/**
 * Where the states kit draws: documents, panels, dialogs, the tree on every row state, the tab strips, every status bar
 * state, tiles, and the query bar's connection pill (an input's surface), which holds the environment tag.
 */
const kitSurfaces: ColorKey[][] = [editor, panel, sideBar, widget, strip, ['documentTabs.background', 'documentTabs.activeBackground'], dock, treeHover, treeServer, treeActive, treeInactive, ...statusBars, tile, input]
/** Where a server's color mark (or the neutral one) is drawn. */
const serverMarkSurfaces: ColorKey[][] = [strip, ...(['documentTabs.activeBackground', 'documentTabs.elevatedBackground', 'list.hoverBackground', 'list.inactiveSelectionBackground'] as const).map(fill => [...strip, fill]),
  input, hovered('editor.background'), panel, editor, ['editor.background', 'list.hoverBackground'], ['menu.background'], ['menu.background', 'menu.selectionBackground'], widget, activeSelection]
/** Chips, live labels and tiles sit in documents, panels, side bars and dialogs. */
const contentSurfaces: ColorKey[][] = [editor, panel, sideBar, widget, dock, tile]
const pairs = (minimum: number, foregrounds: ContrastPair['foreground'][], ...backgrounds: ColorKey[][]): ContrastPair[] =>
  foregrounds.flatMap(foreground => backgrounds.map(background => ({ foreground, background, minimum })))
const text = (foregrounds: ContrastPair['foreground'][], ...backgrounds: ColorKey[][]) => pairs(4.5, foregrounds, ...backgrounds)
const graphic = (foregrounds: ContrastPair['foreground'][], ...backgrounds: ColorKey[][]) => pairs(3, foregrounds, ...backgrounds)
/** Resting 1 px control outlines (Approach B): calm at rest to avoid 1 px aliasing, while focusBorder and hover borders hold ≥ 3:1. */
const restingOutline = (foregrounds: ContrastPair['foreground'][], ...backgrounds: ColorKey[][]) => pairs(1.5, foregrounds, ...backgrounds)

/** WCAG 2.x AA pairs every built-in theme must pass: 4.5:1 for text, 3:1 for focus rings, glyphs, and indicators. */
export const contrastPairs: readonly ContrastPair[] = [
  ...text(['foreground'], editor, sideBar, panel, widget, striped),
  ...text(['button.secondaryForeground'], toolbar, widget, sideBar, panel, editor, inactiveSelection),
  ...text(['button.secondaryForeground'], ['editor.background', 'editor.lineHighlightBackground'], ['editor.background', 'editor.statementPreviewBg']),
  ...text(['button.secondaryHoverForeground'], hover),
  ...text(['button.foreground'], ['editorWidget.background', 'button.background'], ['editorWidget.background', 'button.hoverBackground']),
  ...text(['titleBar.activeForeground'], titleBar),
  ...text(['titleBar.inactiveForeground'], ['titleBar.inactiveBackground']),
  ...text(['sideBarTitle.foreground'], sideBar),
  ...text(['commandCenter.foreground'], ['titleBar.activeBackground', 'commandCenter.background'], ['titleBar.activeBackground', 'commandCenter.activeBackground']),
  ...text(['menubar.selectionForeground'], ['titleBar.activeBackground', 'menubar.selectionBackground']),
  ...text(['menu.foreground'], ['menu.background']),
  ...text(['menu.selectionForeground'], ['menu.background', 'menu.selectionBackground']),
  // Keybinding labels in menus; the highlighted item shows them in menu.selectionForeground.
  ...text(['descriptionForeground'], ['menu.background']),
  // The status bar Memory panel and IntelliSense popover (menu surfaces): raw/packed chips, status pills, action buttons, and budget progress bar.
  // The highlight chips in the results grid's menu, at rest and on the highlighted item; the yellow one is held by its outline.
  ...graphic(['resultsGrid.highlightYellowSwatchBorder', 'resultsGrid.highlightGreenSwatch', 'resultsGrid.highlightBlueSwatch', 'resultsGrid.highlightPurpleSwatch', 'resultsGrid.highlightRedSwatch'],
    ['menu.background'], ['menu.background', 'menu.selectionBackground']),
  ...text(['memoryPanel.rawForeground'], ['menu.background', 'memoryPanel.rawBackground']),
  ...text(['memoryPanel.packedForeground'], ['menu.background', 'memoryPanel.packedBackground']),
  ...statusTones.flatMap(tone => text([toneKeys(tone).foreground], ['menu.background', toneKeys(tone).background])),
  // The IntelliSense popover's count of the query's own errors or warnings.
  ...text(['errorForeground', 'warningForeground'], ['menu.background']),
  ...text(['button.foreground'], ['menu.background', 'button.background'], ['menu.background', 'button.hoverBackground']),
  ...text(['button.secondaryForeground'], ['menu.background']),
  ...text(['button.secondaryHoverForeground'], hovered('menu.background')),
  ...restingOutline(['button.border'], ['menu.background']),
  ...graphic(['focusBorder', 'warningForeground', 'errorForeground'], ['menu.background', 'badge.background']),
  ...text(['input.foreground', 'input.placeholderForeground'], input),
  // Selected text in a box, and the schema in front of a name being renamed in Object Explorer.
  ...text(['input.foreground'], [...input, 'editor.selectionBackground']),
  ...text(['descriptionForeground'], input),
  ...text(['badge.foreground', 'errorForeground'], ['panelTitle.background', 'badge.background']),
  // The kind badges of Search Objects results: the letters on each tone.
  ...text(['searchKind.foreground'], ['editor.background', 'searchKind.tableBackground'], ['editor.background', 'searchKind.viewBackground'], ['editor.background', 'searchKind.procedureBackground'], ['editor.background', 'searchKind.functionBackground'], ['editor.background', 'searchKind.columnBackground'], ['editor.background', 'searchKind.keyBackground'], ['editor.background', 'searchKind.securityBackground'], ['editor.background', 'searchKind.databaseBackground'], ['editor.background', 'searchKind.agentBackground'], ['editor.background', 'searchKind.scheduleBackground'], ['editor.background', 'searchKind.ssisBackground'], ['editor.background', 'searchKind.otherBackground']),
  ...text(['inputValidation.errorForeground'], ['editorWidget.background', 'inputValidation.errorBackground']),
  ...text(['banner.errorForeground'], ['editor.background', 'banner.errorBackground']),
  ...text(['banner.warningForeground'], ['editor.background', 'banner.warningBackground'], ['banner.warningBackground']),
  // A question on a warning banner (Stop Operation's) draws its destructive answer in the error colour, at rest and hovered.
  ...text(['errorForeground'], ['editor.background', 'banner.warningBackground'], hovered('editor.background', 'banner.warningBackground')),
  ...text(['statusBar.foreground'], statusBar),
  ...text(['statusBar.executingForeground'], ['statusBar.executingBackground']),
  ...text(['statusBar.disconnectedForeground'], ['statusBar.disconnectedBackground']),
  ...text(['statusBar.errorForeground'], ['statusBar.errorBackground']),
  ...text(['queryStatusBar.foreground'], ['queryStatusBar.background']),
  ...text(['queryStatusBar.executingForeground'], ['queryStatusBar.executingBackground']),
  ...text(['queryStatusBar.errorForeground'], ['queryStatusBar.errorBackground']),
  ...text(['tab.activeForeground'], dockTabs('tab.activeBackground')),
  ...text(['tab.inactiveForeground'], dockTabs('tab.inactiveBackground')),
  ...text(['tab.unfocusedActiveForeground'], dockTabs('tab.unfocusedActiveBackground')),
  ...text(['tab.unfocusedInactiveForeground'], dockTabs('tab.unfocusedInactiveBackground')),
  ...text(['list.activeSelectionForeground', 'dialog.descriptionForeground'], activeSelection),
  ...text(['list.inactiveSelectionForeground'], inactiveSelection),
  ...text(['list.highlightForeground'], widget, sideBar),
  ...text(['textLink.foreground', 'textLink.activeForeground'], widget),
  ...text(['quickInput.foreground'], quickInput),
  ...text(['quickInputList.focusForeground'], quickInputActive),
  // On the active row these parts take quickInputList.focusForeground (styles.css), as in VS Code: $textMuted and $accent
  // fall below 4.5:1 on the focused row's fill.
  ...text(['list.highlightForeground', 'descriptionForeground', 'keybindingLabel.foreground', 'pickerGroup.foreground'], quickInput),
  // A hovered row keeps its muted parts; its matches and group label take quickInput.foreground (styles.css).
  ...text(['quickInput.foreground', 'descriptionForeground', 'keybindingLabel.foreground'], quickInputHover),
  ...text(['banner.warningForeground'], ['quickInput.background', 'banner.warningBackground']),
  ...text(['banner.errorForeground'], ['quickInput.background', 'banner.errorBackground']),
  ...text(['resultsGrid.foreground'], ['resultsGrid.background'], ['resultsGrid.background', 'resultsGrid.alternateRowBackground']),
  // Selected Table Designer rows; selected grid cells are a translucent layer over the grid and the striped row.
  ...text(['resultsGrid.selectionForeground'], ['resultsGrid.background', 'resultsGrid.selectionBackground']),
  // Selected cells keep their text color while the grid is not focused (links and read errors too); NULL takes the grid's
  // foreground there and the truncation marker the cell's colour (styles.css).
  ...text(['foreground', 'resultsGrid.foreground', 'resultsGrid.linkForeground', 'errorForeground'],
    ['panel.background', 'resultsGrid.inactiveSelectionOverlay'], [...striped, 'resultsGrid.inactiveSelectionOverlay']),
  // On the focused selection a link takes the grid's foreground too (styles.css).
  ...text(['foreground', 'resultsGrid.foreground', 'errorForeground'], ['panel.background', 'resultsGrid.selectionOverlay'], [...striped, 'resultsGrid.selectionOverlay']),
  // A search match is a layer too, under the selection; a NULL and a link take the grid's foreground on it (styles.css).
  ...text(['resultsGrid.foreground'], [...grid, 'resultsGrid.hitOverlay'], [...striped, 'resultsGrid.hitOverlay']),
  ...text(['resultsGrid.foreground'], [...striped, 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay']),
  ...text(['errorForeground'], ['resultsGrid.background'], ['resultsGrid.background', 'resultsGrid.alternateRowBackground']),
  ...text(['editorWidget.foreground', 'dialog.descriptionForeground', 'dialog.labelForeground', 'settings.headerForeground', 'infoForeground', 'pickerGroup.foreground'], widget),
  // A toast: its sentence, a copy outcome or the count of waiting toasts, its buttons' labels at rest and hovered (Dismiss's
  // glyph too), their outline, and the focus ring. A theme can set notifications.background apart from editorWidget's.
  ...text(['notifications.foreground', 'descriptionForeground', 'button.secondaryForeground'], ['notifications.background']),
  ...text(['button.secondaryHoverForeground'], hovered('notifications.background')),
  ...restingOutline(['button.border'], ['notifications.background']),
  ...graphic(['focusBorder'], ['notifications.background']),
  ...text(['keybindingLabel.foreground'], toolbar, hover),
  ...text(['toolbar.labelForeground', 'titleBar.controlsForeground', 'successForeground'], toolbar),
  ...text(['descriptionForeground'], sideBar, widget, panelTitle, editor),
  // The failure screen's heading.
  ...text(['errorForeground'], editor),
  ...text(['sideBarTitle.foreground', 'objectExplorer.headingForeground', 'objectExplorer.countForeground', 'errorForeground'], sideBar),
  ...text(['objectExplorer.countForeground'], sideBarHover),
  // Object Explorer rows: labels and sublabels on hover, on the active query's server, and selected (labels then take
  // the selection's foreground; sublabels keep theirs).
  ...text(['foreground', 'objectExplorer.headingForeground', 'objectExplorer.countForeground', 'objectExplorer.sublabelForeground'], treeHover, treeServer),
  ...text(['objectExplorer.sublabelForeground'], sideBar, treeActive, treeInactive),
  ...text(['list.activeSelectionForeground'], treeActive),
  ...text(['list.inactiveSelectionForeground'], treeInactive),
  ...text(['documentTabs.activeForeground', 'tab.activeForeground', 'tab.unfocusedActiveForeground'], ['documentTabs.background', 'documentTabs.activeBackground'], ['documentTabs.background', 'documentTabs.elevatedBackground']),
  ...text(['documentTabs.inactiveForeground'], strip, ['documentTabs.background', 'documentTabs.elevatedBackground']),
  ...text(['documentTabs.iconForeground'], strip, ['documentTabs.background', 'documentTabs.activeBackground'], ['documentTabs.background', 'documentTabs.elevatedBackground']),
  // A query tab's "Waiting for cost confirmation" mark (SqlDocumentTab).
  ...graphic(['warningForeground'], strip, ['documentTabs.background', 'documentTabs.activeBackground'], ['documentTabs.background', 'documentTabs.elevatedBackground'], ['documentTabs.background', 'list.inactiveSelectionBackground']),
  ...graphic(['documentTabs.tsqlIconForeground', 'documentTabs.bigqueryIconForeground', 'documentTabs.crossEngineIconForeground'], strip, ['documentTabs.background', 'documentTabs.activeBackground'], ['documentTabs.background', 'documentTabs.elevatedBackground'], ['documentTabs.background', 'list.inactiveSelectionBackground']),
  ...text(['breadcrumb.foreground', 'breadcrumb.separatorForeground', 'editorLineNumber.foreground', 'editorLineNumber.activeForeground', 'emptyState.foreground'], editor),
  ...text(['editor.foreground'], editor, ['editor.background', 'editor.lineHighlightBackground'], ['editor.background', 'editor.selectionHighlightBackground'], ['editor.background', 'editor.wordHighlightBackground'], ['editor.background', 'editor.statementPreviewBg'], ['editor.background', 'editor.statementPreviewPreambleBg']),
  ...text(['emptyState.foreground', 'emptyState.titleForeground'], panel),
  ...text(['panelTitle.activeForeground', 'panelTitle.inactiveForeground'], panelTitle),
  ...text(['panelTitle.activeForeground'], widget),
  ...text(['resultsGrid.headerForeground', 'resultsGrid.headerDescriptionForeground', 'resultsGrid.rowNumberForeground'], ['resultsGrid.headerBackground']),
  ...text(['resultsGrid.headerSelectionForeground'], ['resultsGrid.headerBackground', 'resultsGrid.headerSelectionBackground']),
  // White space marks carry meaning (two values that look alike differ in them), so they are held to text contrast.
  ...text(['resultsGrid.rowNumberForeground', 'resultsGrid.nullForeground', 'resultsGrid.whitespaceForeground'], panel, striped),
  // NULL cells are tinted, over the grid and over a striped row.
  ...text(['resultsGrid.nullForeground'], [...panel, 'resultsGrid.nullBackground'], [...striped, 'resultsGrid.nullBackground']),
  ...text(['resultsGrid.linkForeground'], ['resultsGrid.background'], ['resultsGrid.background', 'resultsGrid.alternateRowBackground']),
  // A highlighted row's colour replaces the stripe and is a layer over its cells and a diff's colour, under a search
  // match and the selection; its row number is tinted with it over the header.
  ...(['Yellow', 'Green', 'Blue', 'Purple', 'Red'] as const).flatMap(color => [
    ...text(['resultsGrid.foreground'], ['resultsGrid.background', `resultsGrid.highlight${color}Background`]),
    // A NULL there keeps its tint under the highlight and takes the grid's text (styles.css).
    ...text(['resultsGrid.foreground'], ...[[], ['resultsGrid.hitOverlay'], ['resultsGrid.inactiveSelectionOverlay'], ['resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay']]
      .map(layers => [...grid, 'resultsGrid.nullBackground', `resultsGrid.highlight${color}Background`, ...layers] as ColorKey[])),
    ...text(['resultsGrid.foreground'], [...grid, `resultsGrid.highlight${color}Background`, 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay']),
    ...text(['resultsGrid.highlightRowNumberForeground'], ['resultsGrid.headerBackground', `resultsGrid.highlight${color}Background`]),
    // Transposed, the highlighted row is a column: its tint lies over each cell, on the grid and on a striped row.
    ...text(['resultsGrid.foreground', 'resultsGrid.nullForeground'], ['resultsGrid.background', `resultsGrid.highlight${color}ColumnBackground`], [...striped, `resultsGrid.highlight${color}ColumnBackground`])
  ]),
  // A diff's added and removed rows wash their cells instead of the stripe, and a changed half's changed value has a
  // stronger colour (struck through or bold) over the stripe, where even a NULL shows in the cells' own colour. Each can
  // lie under a highlight or a search match and the selection, focused or not.
  ...(['Added', 'Removed'] as const).flatMap(kind => [
    ...text(['resultsGrid.foreground', 'resultsGrid.nullForeground'], [...grid, `resultsGrid.diff${kind}Background`]),
    ...text(['resultsGrid.foreground'], [...grid, `resultsGrid.diff${kind}Background`, 'resultsGrid.inactiveSelectionOverlay'],
      [...grid, `resultsGrid.diffChanged${kind}Background`], [...striped, `resultsGrid.diffChanged${kind}Background`],
      [...striped, `resultsGrid.diffChanged${kind}Background`, 'resultsGrid.inactiveSelectionOverlay']),
    ...text(['resultsGrid.foreground'], [...grid, `resultsGrid.diff${kind}Background`, 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay'],
      [...striped, `resultsGrid.diffChanged${kind}Background`, 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay'],
      ...(['Yellow', 'Green', 'Blue', 'Purple', 'Red'] as const).map(color => [...grid, `resultsGrid.diffChanged${kind}Background`, `resultsGrid.highlight${color}Background`, 'resultsGrid.selectionOverlay'] as ColorKey[])),
    ...text(['resultsGrid.rowNumberForeground'], ['resultsGrid.headerBackground', `resultsGrid.diff${kind}Background`]),
    // A highlighted added or removed row's number: its highlight over its wash.
    ...text(['resultsGrid.highlightRowNumberForeground'], ...(['Yellow', 'Green', 'Blue', 'Purple', 'Red'] as const).map(color => ['resultsGrid.headerBackground', `resultsGrid.diff${kind}Background`, `resultsGrid.highlight${color}Background`] as ColorKey[]))
  ]),
  // A NULL keeps its own tint under a search match and the selection, where it takes the grid's or the selection's text.
  ...text(['resultsGrid.foreground'], [...grid, 'resultsGrid.nullBackground', 'resultsGrid.hitOverlay'], [...striped, 'resultsGrid.nullBackground', 'resultsGrid.hitOverlay'],
    [...grid, 'resultsGrid.nullBackground', 'resultsGrid.inactiveSelectionOverlay'], [...striped, 'resultsGrid.nullBackground', 'resultsGrid.inactiveSelectionOverlay']),
  ...text(['resultsGrid.foreground'], [...striped, 'resultsGrid.nullBackground', 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay']),
  // Every stack a cell can show (styles.css): its own colour (the grid, the stripe, a diff's wash or a changed value's
  // colour), the row's highlight (which replaces the stripe), a search match, then the unfocused selection with the grid's
  // text (NULL, links and read errors take it on all but the plain grid and stripe, where their own colours are checked) or the focused selection with its own.
  ...cellStacks().flatMap(stack => [...text(['resultsGrid.foreground'], stack, [...stack, 'resultsGrid.inactiveSelectionOverlay']), ...text(['resultsGrid.foreground'], [...stack, 'resultsGrid.selectionOverlay'])]),
  // The one-row layout's changed value (old struck through, then new), likewise under the selection.
  ...text(['resultsGrid.foreground'], [...grid, 'resultsGrid.diffChangedBackground'], [...striped, 'resultsGrid.diffChangedBackground']),
  ...text(['resultsGrid.foreground'], [...striped, 'resultsGrid.diffChangedBackground', 'resultsGrid.selectionOverlay']),
  // Its struck previous value, and the unchanged values of a changed row, on the grid and the stripe, unselected or not.
  ...text(['resultsGrid.diffOldForeground'], [...grid, 'resultsGrid.diffChangedBackground'], [...striped, 'resultsGrid.diffChangedBackground'], [...striped, 'resultsGrid.diffChangedBackground', 'resultsGrid.inactiveSelectionOverlay']),
  ...text(['resultsGrid.diffContextForeground'], grid, striped, [...grid, 'resultsGrid.inactiveSelectionOverlay'], [...striped, 'resultsGrid.inactiveSelectionOverlay']),
  // A toned live grid row has its own background instead of the stripe; its NULL cells drop their tint, keeping their colour.
  ...([['resultsGrid.rowErrorForeground', 'resultsGrid.rowErrorBackground'], ['resultsGrid.rowWarningForeground', 'resultsGrid.rowWarningBackground'],
    ['resultsGrid.rowRunningForeground', 'resultsGrid.rowRunningBackground'], ['resultsGrid.rowMutedForeground', 'resultsGrid.rowMutedBackground']] as const)
    .flatMap(([foreground, background]) => [
      ...text([foreground, 'errorForeground'], ['resultsGrid.background', background]),
      ...text(['resultsGrid.nullForeground'], ['resultsGrid.background', background]),
      // A selected cell keeps the row's text colour while the grid is not focused, and a departed (muted) row is the
      // selected one by construction.
      ...text([foreground], ['resultsGrid.background', background, 'resultsGrid.inactiveSelectionOverlay']),
      ...text([foreground], ['resultsGrid.background', background, 'resultsGrid.selectionOverlay'])
    ]),
  ...text(['resultsGrid.truncationForeground', 'resultsMessages.foreground', 'textPreformat.foreground', 'warningForeground'], panel),
  ...text([...sqlScopes.map(scope => `syntax:${scope}` as const), ...brackets], editor, ['editor.background', 'editor.lineHighlightBackground'], ['editor.background', 'editor.selectionHighlightBackground'], ['editor.background', 'editor.wordHighlightBackground']),
  // A text comparison: all of the editor's text on the tint of its line and on the added or removed text over it, line
  // numbers on the tinted margin, and the marks of the overview ruler, under changed text and where text went in or out.
  ...(['inserted', 'removed'] as const).flatMap(kind => [
    ...text([...sqlScopes.map(scope => `syntax:${scope}` as const), ...brackets, 'editor.foreground'], ['editor.background', `diffEditor.${kind}LineBackground`], ['editor.background', `diffEditor.${kind}LineBackground`, `diffEditor.${kind}TextBackground`]),
    ...text(['editorLineNumber.foreground'], ['editor.background', `diffEditor.${kind}LineBackground`]),
    ...text(['editorLineNumber.activeForeground'], ['editor.background', 'editor.lineHighlightBackground', `diffEditor.${kind}LineBackground`]),
    ...graphic([`diffEditorOverview.${kind}Foreground`], editor, ['editor.background', `diffEditor.${kind}LineBackground`, `diffEditor.${kind}TextBackground`])
  ]),
  // The readability audit: the remaining text each surface draws (styles.css and Monaco's widgets).
  // Title-bar menu labels at rest; a hovered button's text on every surface buttons sit on, banners and the status bar's
  // Script As buttons included.
  ...text(['button.secondaryForeground'], titleBar),
  ...text(['button.secondaryHoverForeground'], hovered(...widget), hovered(...sideBar), hovered(...panel), hovered(...panelTitle), hovered(...editor), hovered(...dock),
    hovered('editor.background', 'banner.errorBackground'), hovered('editor.background', 'banner.warningBackground'), hovered(...statusBar), hovered('statusBar.executingBackground'),
    hovered('statusBar.disconnectedBackground'), hovered('statusBar.errorBackground'), hovered(...activeSelection)),
  // A saved connection's row keeps its button text when selected; the dock's Move list sits on the tab strip.
  ...text(['button.secondaryForeground'], activeSelection),
  ...text(['input.foreground'], ['editorGroupHeader.tabsBackground']),
  // A query's own bar sits on the editor's background (its buttons are checked there above); the database glyph in its
  // connection pill sits on an input's.
  ...graphic(['icon.foreground'], input),
  // The query context bar, the empty workspace and the closed-panels note are drawn on the dock group.
  ...text(['breadcrumb.foreground', 'breadcrumb.separatorForeground', 'emptyState.foreground', 'button.secondaryForeground'], dock),
  // The Output title bar's Cancel; errors in Messages and the results strip; the grid's truncation marker and lost overlay.
  ...text(['foreground'], panelTitle),
  ...text(['errorForeground'], panel),
  ...text(['resultsGrid.truncationForeground', 'emptyState.foreground'], grid),
  // The results head's selected view, and the facts in set captions, the Messages strip and the Execution plan list.
  ...text(['panelTitle.activeForeground'], ['panelTitle.background', 'list.inactiveSelectionBackground']),
  ...text(['descriptionForeground', 'warningForeground', 'successForeground'], panel, panelTitle),
  // The results head's icon for a run that failed, timed out or was lost.
  ...text(['errorForeground'], panelTitle),
  // Hovered column and row headers.
  ...text(['resultsGrid.headerForeground', 'resultsGrid.headerDescriptionForeground', 'resultsGrid.rowNumberForeground'], headerHover),
  // Dialogs: the Filter dialog's problems, the layout notice, and Tools › Options' selected page and focused row.
  ...text(['inputValidation.errorForeground', 'successForeground'], widget),
  ...text(['list.inactiveSelectionForeground', 'editorWidget.foreground'], widgetInactiveSelection),
  // Monaco's widgets: suggestions (editor text; the focused row and its matches) and the find widget's No results.
  ...text(['editor.foreground', 'errorForeground'], widget),
  ...text(['quickInputList.focusForeground', 'list.focusHighlightForeground'], suggestFocus),
  // An object dialog's selected page tab, where the dialog is narrow: its text on the plain dialog, under its focusBorder bar.
  ...text(['list.inactiveSelectionForeground'], widget),
  // StepList (kit/StepList.tsx): a running step's progress fill on its track, in dialogs and in documents' and panels' run views.
  ...graphic(['focusBorder'], ...[widget, editor, panel].map(surface => [...surface, 'badge.background'] as ColorKey[])),

  // On the active quick input row it is the edge that marks the row.
  ...graphic(['focusBorder'], editor, sideBar, panel, toolbar, widget, hover, activeSelection, inactiveSelection, strip, input, quickInputActive, ...dockTabBackgrounds.map(dockTabs)),
  ...graphic(['icon.foreground', 'objectExplorer.chevronForeground', 'objectExplorer.folderIconForeground', 'objectExplorer.objectIconForeground', 'objectExplorer.actionForeground'], sideBar),
  ...graphic(['icon.foreground', 'objectExplorer.chevronForeground', 'objectExplorer.folderIconForeground', 'objectExplorer.objectIconForeground'], sideBarHover),
  ...graphic(['objectExplorer.chevronForeground', 'objectExplorer.folderIconForeground', 'objectExplorer.objectIconForeground'], treeHover, treeServer),
  // A row icon's status badge sits on a disc of the row's own fill: disabled and errors in red, no access in amber.
  ...graphic(['errorForeground', 'warningForeground', 'descriptionForeground'], sideBar, treeHover, treeServer, treeActive, treeInactive),
  // A server's connection dot keeps its color on every row state; its shape (dot or ring) and the row's words say the same.
  ...graphic(['objectExplorer.connectedIndicator', 'objectExplorer.connectionErrorIndicator', 'objectExplorer.disconnectedIndicator'], sideBar, treeHover, treeServer, treeActive, treeInactive),
  // A column's PK badge, on every row state.
  ...text(['statusPill.neutralForeground'], ...[sideBar, treeHover, treeServer, treeActive, treeInactive].map(row => [...row, 'statusPill.neutralBackground'] as ColorKey[])),
  // An SSIS Toolbox icon on its tile, both as on its card on the canvas.
  ...graphic(['focusBorder', 'charts.blue', 'charts.purple', 'charts.green', 'warningForeground', 'successForeground', 'statusPill.neutralForeground'], widget),
  // So does the active query's server glyph, which is all that marks that row.
  ...graphic(['objectExplorer.activeConnectionForeground'], sideBar, treeHover, treeServer, treeActive, treeInactive),
  // Characters a search hit marks, in bold: Object Explorer's search band sits on the side bar, its hovered hits on the tree's hover.
  ...text(['list.highlightForeground'], treeHover, treeServer),
  ...graphic(['list.focusOutline'], sideBar, treeActive),
  ...graphic(['titleBar.iconForeground', 'documentTabs.modifiedIndicator'], titleBar),
  // A connection's edge stays on both status bars, and the backend's dot on the main one, in every state.
  ...graphic(['connection.red', 'connection.orange', 'connection.yellow', 'connection.green', 'connection.blue', 'connection.purple'], sideBar, strip, editor, widget, ...statusBars),
  // A server's color mark: the query tab at rest, hovered, pinned and active (not the drop color, shown only during a drag), the target button at rest and hovered, target rows and chips,
  // Search Objects' server headings and list, and the dialogs' lists. The neutral mark is the only sign of a server without a color.
  ...graphic(['connection.default', ...connectionColorNames.map(name => `connection.${name}` as ColorKey)], ...serverMarkSurfaces),
  ...graphic(['connection.favoriteForeground'], widget),
  ...graphic(['tab.activeBorderTop', 'documentTabs.modifiedIndicator', 'documentTabs.closeForeground'], strip),
  // The same dot after the name of an edited schedule, on its row's every state.
  ...graphic(['documentTabs.modifiedIndicator'], editor, [...editor, 'list.hoverBackground'], [...editor, 'list.inactiveSelectionBackground']),
  ...graphic(['panelTitle.activeBorder'], panelTitle, widget),
  ...graphic(['resultsGrid.activeCellBorder'], panel, [...grid, 'resultsGrid.selectionOverlay'], [...striped, 'resultsGrid.hitOverlay', 'resultsGrid.selectionOverlay']),
  ...graphic(['resultsGrid.truncationForeground', 'resultsGrid.splitterBackground'], panel),
  ...graphic(['statusBar.onlineIndicator', 'statusBar.idleIndicator'], statusBar, ...statusBarStates),
  // The backend's dot in the state it warns about, on the bar and on its open chip.
  ...graphic(['warningForeground'], ['banner.warningBackground'], ['menu.selectionBackground']),
  ...graphic(['errorForeground'], ['statusBar.errorBackground'], ['menu.selectionBackground']),
  // A bookmark is the only sign of itself in the indicator margin, and overview ruler marks show matching selections.
  ...graphic(['editorBookmark.foreground', 'editorLightBulb.foreground', 'editorLightBulbAutoFix.foreground', 'editorLightBulbAi.foreground', 'editorOverviewRuler.selectionHighlightForeground'], editor),
  ...graphic(['button.background'], widget),
  // Resting control outlines (Approach B: calm ≥ 1.5:1 at rest; focusBorder and hover borders carry ≥ 3:1) on every surface
  // the controls sit on: fields and dialogs; the toolbar's server and database lists; Cancel on the Output toolbar; Object
  // Explorer's buttons; the results grid's Retry; the empty workspace's buttons; and the failure screen's details and Copy details.
  ...restingOutline(['input.border'], input, widget, toolbar, panel),
  ...restingOutline(['button.border'], input, widget, panelTitle, sideBar, panel, editor),
  ...graphic(['notificationsErrorIcon.foreground', 'notificationsWarningIcon.foreground', 'notificationsInfoIcon.foreground', 'notificationsSuccessIcon.foreground'], ['notifications.background']),
  ...graphic(['dock.guideForeground'], ['dock.guideBackground'], ['dock.guideActiveBackground']),
  // Charts sit on documents, cards and widgets: their labels and legends are text, their series and status marks are
  // graphics (WCAG 1.4.11).
  ...text(['charts.foreground'], ...surfacesOfCharts),
  ...graphic([...chartSeriesColors, ...chartStatusColors], ...surfacesOfCharts),

  // The states kit (src/renderer/src/kit). A pill or tag's text and glyph on its own fill, over every surface it may sit on.
  ...statusTones.flatMap(tone => text([toneKeys(tone).foreground], ...kitSurfaces.map(surface => [...surface, toneKeys(tone).background]))),
  // Environment tags (PROD, STAGING, TEST) also label the Connect dialog's history rows, the selected one included.
  ...(['critical', 'info', 'neutral'] as const).flatMap(tone => text([toneKeys(tone).foreground], [...activeSelection, toneKeys(tone).background])),
  // Empty states and inline errors: the title and line, the error glyph and message, and their outlined actions.
  ...text(['emptyState.titleForeground', 'emptyState.foreground', 'descriptionForeground', 'foreground', 'errorForeground', 'button.secondaryForeground'], ...contentSurfaces),
  ...restingOutline(['button.border'], ...contentSurfaces),
  // Filter chips, off and on; the outline of an on chip marks its state with the fill and the check mark.
  ...text(['chip.foreground'], ...contentSurfaces.map(surface => [...surface, 'chip.background'] as ColorKey[])),
  // The chosen card of a list of cards in Options and SSIS Studio keeps its title and description colors.
  ...text(['foreground', 'settings.headerForeground', 'descriptionForeground'], ['editorWidget.background', 'chip.activeBackground']),
  ...text(['chip.activeForeground'], ...contentSurfaces.map(surface => [...surface, 'chip.activeBackground'] as ColorKey[])),
  ...graphic(['chip.activeBorder'], ...contentSurfaces),
  ...text(['button.secondaryHoverForeground'], ...contentSurfaces.map(surface => hovered(...surface))),
  // Live views: the dot (also on document tabs), the paused label, and the stale badge.
  ...graphic(['live.indicator'], ...contentSurfaces, strip, ['documentTabs.background', 'documentTabs.activeBackground']),
  ...text(['live.pausedForeground'], ...contentSurfaces),
  // The stale badge also goes in the status bar (every state) and on Object Explorer rows.
  ...text(['live.staleForeground'], ...kitSurfaces.map(surface => [...surface, 'live.staleBackground'] as ColorKey[])),
  // A pressed tile (Operations' counts) has an on chip's fill under its own text, a count of failures and its glyph included.
  ...text(['foreground', 'descriptionForeground', 'errorForeground'], [...tile, 'chip.activeBackground']),
  ...graphic(['tile.criticalBorder'], [...tile, 'chip.activeBackground']),
  // A tile's threshold outline and glyph.
  ...graphic(['tile.warningBorder', 'tile.criticalBorder'], tile),

  // The document frame (src/renderer/src/kit): the current section in its list, its accent edge (beside it, or under it
  // in a narrow document), a section's problem glyph and the focus ring on it; the Script drawer's splitter, hovered or focused.
  // A pressed header verb takes the current section's colours; a danger verb keeps its words in the error colour when hovered.
  // The document's title is in the strong text of the focused tab, as Calm Pro draws it.
  ...text(['tab.activeForeground'], editor),
  ...text(['list.inactiveSelectionForeground'], [...editor, 'list.inactiveSelectionBackground']),
  ...text(['errorForeground'], hovered(...editor)),
  ...graphic(['panelTitle.activeBorder', 'errorForeground', 'focusBorder'], [...editor, 'list.inactiveSelectionBackground']),
  ...graphic(['sash.hoverBorder'], panel),
  // An inspector's section tabs: a problem's mark on a tab at rest or hovered, and on its row in the menu of the tabs that do not fit (at rest,
  // hovered or current); that menu's button while the current tab is one of them.
  ...graphic(['errorForeground', 'warningForeground'], panelTitle, [...panelTitle, 'list.hoverBackground'], ['menu.background'], ['menu.background', 'list.hoverBackground'], ['menu.background', 'list.inactiveSelectionBackground']),
  ...text(['chip.activeForeground'], [...panelTitle, 'chip.activeBackground']),
  // Property sheets in a document (Database Properties): a switch's outline and track, on and off, and its thumb in each
  // state; a segmented control's outline. The chosen segment is a chip's active state, checked with the chips above.
  ...restingOutline(['input.border'], editor),
  ...graphic(['button.background'], editor),
  ...graphic(['descriptionForeground'], input),
  ...graphic(['button.foreground'], [...editor, 'button.background']),

  // The Activity Monitor (src/renderer/src/activity): a count on a pane's tab strip (Blocking's blocked sessions), a tile's
  // pressed chart button, the focus rings on tiles' buttons and pane tabs, and the panes' splitter, which shows its focus
  // only by this fill, in the document.
  ...statusTones.flatMap(tone => text([toneKeys(tone).foreground], [...panelTitle, toneKeys(tone).background])),
  ...text(['list.inactiveSelectionForeground'], [...tile, 'list.inactiveSelectionBackground']),
  ...graphic(['panelTitle.activeBorder', 'focusBorder'], [...tile, 'list.inactiveSelectionBackground']),
  ...graphic(['focusBorder'], tile, panelTitle),
  ...graphic(['sash.hoverBorder'], editor)
]

/**
 * Hover fills carry no information (WCAG asks nothing of them) but must still be noticeable on every surface they
 * appear on; 1.2:1 is what the Dockview hover gave Varia Dark before themes. Text on a hovered button is gated above.
 */
export const hoverPairs: readonly ContrastPair[] = [
  ...pairs(1.2, ['toolbar.hoverBackground'], ['editorGroupHeader.tabsBackground'], ...dockTabBackgrounds.map(dockTabs)),
  ...pairs(1.2, ['button.secondaryHoverBackground'], toolbar, titleBar, panelTitle, ['editorGroupHeader.tabsBackground'], strip, sideBar, editor),
  // The highlighted menu item follows the pointer and the keyboard alike.
  ...pairs(1.2, ['menu.selectionBackground'], ['menu.background']),
  // The search box stands out from the title bar by its outline, and shows the pointer by a fill that changes from its own.
  ...pairs(1.2, ['commandCenter.border'], titleBar),
  ...pairs(1.2, ['commandCenter.activeBackground'], titleBar, ['titleBar.activeBackground', 'commandCenter.background']),
  // Loading placeholders say only that something is coming, so they are held to the same floor.
  ...pairs(1.2, ['skeleton.background'], ...contentSurfaces)
]

/** Foreground keys that are deliberately not checked, with the reason. */
export const contrastExemptions: Readonly<Partial<Record<ColorKey, string>>> = {
  'statusBar.separatorForeground': 'Decorative divider between status items; the items carry the meaning.',
  'emptyState.iconForeground': 'Decorative glyph beside text that says the same thing.',
  'editorWhitespace.foreground': 'Decorative glyph beside the text: View White Space marks spaces and tabs the text already has.',
  'disabledForeground': 'Disabled controls are exempt from WCAG 1.4.3 and 1.4.11.',
  'resultsGrid.highlightYellowSwatch': 'A yellow that reads as yellow cannot reach 3:1 on white; its outline (highlightYellowSwatchBorder) does.',
  'charts.lines': 'Decorative grid lines; the values are in the axis labels, the crosshair tooltip and the data table.'
}
